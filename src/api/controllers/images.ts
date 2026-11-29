/**
 * 图像生成控制器 (Image Generation Controller)
 * 核心职责：基于公共豆包客户端/上传器/SSE 解析器与新版 /chat/completion + chat_ability(ability_type:3) 协议处理文生图/图生图、严格模型白名单校验及上游真实模型追踪。
 */
import { PassThrough } from "stream";
import path from "path";
import _ from "lodash";

import APIException from "@/lib/exceptions/APIException.ts";
import EX from "@/api/consts/exceptions.ts";
import { createParser } from "eventsource-parser";
import logger from "@/lib/logger.ts";
import util from "@/lib/util.ts";
import TokenCounter from "@/lib/token-counter.ts";
import AccountManager from "@/lib/account-manager.ts";
import {
    AccountContext,
    DOUBAO_ASSISTANT_ID,
    DOUBAO_BOT_ID,
    doubaoRequest,
    getTokenLiveStatus,
    normalizeAccount,
    removeConversation,
    tokenSplit,
} from "@/doubao/client.ts";
import { uploadFile } from "@/doubao/uploader.ts";
import {
    extractConversationId,
    extractImageUrlsFromCreations,
    isGenerationLimitText,
    parseNewSseEvent,
} from "@/doubao/sse.ts";

// 模型名称
const MODEL_NAME = "doubao";
const DEFAULT_ASSISTANT_ID = DOUBAO_ASSISTANT_ID;

async function request(method: string, uri: string, context: AccountContext, options: any = {}) {
    return doubaoRequest(method, uri, context, options, "Image Request");
}

const SUPPORTED_DOUBAO_IMAGE_MODELS: Record<string, string> = {
    "doubao-image": "Seedream 5.5",
    "doubao image": "Seedream 5.5",
    "seedream 4.0": "Seedream 4.0",
    "seedream4.0": "Seedream 4.0",
    "seedream 4.2": "Seedream 4.2",
    "seedream4.2": "Seedream 4.2",
    "seedream 4.5": "Seedream 4.5",
    "seedream4.5": "Seedream 4.5",
    "seedream 5.0": "Seedream 5.0",
    "seedream5.0": "Seedream 5.0",
    "seedream 5.0 lite": "Seedream 5.0 Lite",
    "seedream5.0 lite": "Seedream 5.0 Lite",
    "seedream 5.5": "Seedream 5.5",
    "seedream5.5": "Seedream 5.5",
};

/**
 * 严格校验并映射豆包生图模型名，未命中白名单直接抛出异常，避免上游静默回退
 */
export function mapImageModelName(model?: string, accountId?: string): string {
    if (!model || !model.trim()) {
        throw new APIException(EX.API_REQUEST_FAILED, "model parameter is required");
    }
    const mapped = AccountManager.getMappedModel(accountId || "", model) || model;
    const normalized = mapped.trim().toLowerCase().replace(/[-_]+/g, " ").replace(/\s+/g, " ");
    const resolved = SUPPORTED_DOUBAO_IMAGE_MODELS[mapped.trim().toLowerCase()] || SUPPORTED_DOUBAO_IMAGE_MODELS[normalized];
    if (resolved) {
        return resolved;
    }
    throw new APIException(
        EX.API_REQUEST_FAILED,
        `Unsupported Doubao image model: ${model}${mapped !== model ? ` (mapped to: ${mapped})` : ""}. Supported models: doubao-image, Seedream 4.0, Seedream 4.2, Seedream 4.5, Seedream 5.0, Seedream 5.0 Lite, Seedream 5.5`
    );
}

/**
 * 根据图片宽高自动推断最接近的标准比例
 */
function detectRatio(width: number, height: number): string {
    const r = width / height;
    const ratios = [
        { ratio: "1:1", value: 1 },
        { ratio: "16:9", value: 16 / 9 },
        { ratio: "9:16", value: 9 / 16 },
        { ratio: "4:3", value: 4 / 3 },
        { ratio: "3:4", value: 3 / 4 },
        { ratio: "3:2", value: 3 / 2 },
        { ratio: "2:3", value: 2 / 3 },
    ];
    let closest = ratios[0];
    let minDiff = Math.abs(r - closest.value);
    for (const entry of ratios) {
        const diff = Math.abs(r - entry.value);
        if (diff < minDiff) {
            minDiff = diff;
            closest = entry;
        }
    }
    return closest.ratio;
}

function createRetryGenerationEmpty(reason: string) {
    return new APIException(EX.API_REQUEST_FAILED, `RETRY_GENERATION_EMPTY: ${reason}`);
}

function isReasonableImageDimension(value: number) {
    return Number.isInteger(value) && value > 0 && value <= 20000;
}

function normalizeImageSize(width?: number, height?: number): { width: number; height: number } | null {
    if (!isReasonableImageDimension(width || 0) || !isReasonableImageDimension(height || 0)) {
        return null;
    }
    return { width: width as number, height: height as number };
}

function getConfiguredImageGenerationDelayMs() {
    const rawDelay = AccountManager.getSettings().imageGenerationDelayMs;
    const delayMs = Number.isFinite(rawDelay) ? Number(rawDelay) : 0;
    return Math.max(0, delayMs);
}

async function waitBeforeImageGenerationIfNeeded() {
    const delayMs = getConfiguredImageGenerationDelayMs();
    if (delayMs <= 0) {
        return;
    }
    logger.info(`参考图已就绪，等待 ${delayMs}ms 后再发起图片生成`);
    await new Promise(resolve => setTimeout(resolve, delayMs));
}

interface UploadedImageAttachment {
    key: string;
    name: string;
    identifier: string;
    width: number;
    height: number;
}

async function prepareImageRequestPayload(
    imageParams: {
        model: string;
        prompt: string;
        ratio?: string;
        style: string;
        referenceImage?: string | string[];
        genModel?: string;
    },
    account: any,
    context: AccountContext
) {
    let { prompt, ratio, style, referenceImage, model, genModel } = imageParams;
    const resolvedModel = mapImageModelName(genModel || model, (account as any)?.id);

    const uploadedAttachments: UploadedImageAttachment[] = [];
    if (referenceImage) {
        const refImages = Array.isArray(referenceImage) ? referenceImage : [referenceImage];
        try {
            const uploadResults = await Promise.all(
                refImages.map(img => uploadFile(img, context))
            );
            for (const refImage of uploadResults) {
                if (refImage && refImage.file_url?.url) {
                    uploadedAttachments.push({
                        key: refImage.file_url.url,
                        name: refImage.name || path.basename(refImage.file_url.url) || "reference-image.png",
                        identifier: util.uuid(),
                        width: refImage.width || 1024,
                        height: refImage.height || 1024,
                    });
                    logger.info(`参考图上传成功：${refImage.file_url.url}`);
                }
            }
            if (!ratio && uploadResults.length > 0 && uploadResults[0]) {
                const firstImage = uploadResults[0];
                const size = normalizeImageSize(firstImage.width, firstImage.height);
                if (size) {
                    ratio = detectRatio(size.width, size.height);
                    logger.info(`根据参考图尺寸自动设置比例: ${ratio} (${size.width}x${size.height})`);
                } else {
                    logger.warn(`参考图尺寸异常，跳过自动比例推断: ${firstImage.width}x${firstImage.height}`);
                }
            }
        } catch (err: any) {
            logger.error(`参考图上传失败：${err.message}`);
            throw new APIException(EX.API_REQUEST_FAILED, `参考图上传失败: ${err.message || "未知错误"}`);
        }
    }
    if (!ratio) ratio = "1:1";

    if (uploadedAttachments.length > 0) {
        await waitBeforeImageGenerationIfNeeded();
    }

    const contentBlocks: any[] = [];
    if (uploadedAttachments.length > 0) {
        contentBlocks.push({
            block_type: 10052,
            content: {
                attachment_block: {
                    attachments: uploadedAttachments.map(att => ({
                        type: 1,
                        identifier: att.identifier,
                        image: {
                            name: att.name,
                            uri: att.key,
                            image_ori: {
                                url: "",
                                width: att.width,
                                height: att.height,
                                format: "",
                                url_formats: {}
                            }
                        },
                        parse_state: 0,
                        review_state: 1,
                        upload_status: 1,
                        progress: 100,
                        src: ""
                    }))
                },
                pc_event_block: ""
            },
            block_id: util.uuid(),
            parent_id: "",
            meta_info: [],
            extra_info: {},
            append_fields: []
        });
    }

    const trimmedStyle = (style || "").trim();
    const userInputContent = trimmedStyle && trimmedStyle.toLowerCase() !== "auto"
        ? `${trimmedStyle} ${prompt}`
        : prompt;

    contentBlocks.push({
        block_type: 10000,
        content: {
            text_block: {
                text: `生成图片：${userInputContent}`,
                icon_url: "",
                icon_url_dark: "",
                summary: ""
            },
            pc_event_block: ""
        },
        block_id: util.uuid(),
        parent_id: "",
        meta_info: [],
        extra_info: {},
        append_fields: []
    });

    const nowMs = Date.now();
    const localConvId = `local_${util.generateRandomString({ length: 16, charset: "numeric" })}`;
    const payload = {
        client_meta: {
            local_conversation_id: localConvId,
            conversation_id: "",
            bot_id: DOUBAO_BOT_ID,
            last_section_id: "",
            last_message_index: null,
            local_permissions: [
                { permission_name: "ACCESS_COARSE_LOCATION", status: 3 },
                { permission_name: "ACCESS_FINE_LOCATION", status: 3 },
                { permission_name: "ACCESS_BACKGROUND_LOCATION", status: 3 }
            ]
        },
        messages: [
            {
                local_message_id: util.uuid(),
                content_block: contentBlocks,
                message_status: 0
            }
        ],
        option: {
            send_message_scene: "",
            create_time_ms: nowMs,
            collect_id: "",
            is_audio: false,
            answer_with_suggest: false,
            tts_switch: false,
            need_deep_think: 0,
            click_clear_context: false,
            from_suggest: false,
            is_regen: false,
            is_replace: false,
            is_from_click_option: false,
            is_from_click_softlink: false,
            disable_sse_cache: false,
            select_text_action: "",
            is_select_text: false,
            resend_for_regen: false,
            scene_type: 0,
            unique_key: util.uuid(),
            start_seq: 0,
            need_create_conversation: true,
            conversation_init_option: {
                need_ack_conversation: true
            },
            regen_query_id: [],
            edit_query_id: [],
            regen_instruction: "",
            no_replace_for_regen: false,
            message_from: 0,
            shared_app_name: "",
            shared_app_id: "",
            sse_recv_event_options: {
                support_chunk_delta: true
            },
            support_lazy_fetch_stream: true,
            is_ai_playground: false,
            is_old_user: true,
            general_task_param: {
                server_do_compare: true
            },
            queue_client_state: {
                queue_enabled: true,
                queue_is_empty: true,
                queue_submit_mode: 2
            },
            recovery_option: {
                is_recovery: false,
                req_create_time_sec: Math.floor(nowMs / 1000),
                append_sse_event_scene: 0
            },
            message_storage_type: 0,
            related_deleted_message_ids: {},
            connector_info_list: [],
            model_config: {
                model_item_key: "",
                model_extra_params: {}
            },
            aggregate_params: {
                mention_skill_list: "[]",
                mention_plugin_list: "[]",
                mention_ext: "[{}]",
                conversation_mode: "1",
                mode_id: "",
                model_item_key: "",
                agent_mode: "",
                reasoning_effort: "",
                provider_id: ""
            },
            conversation_mode: 1
        },
        chat_ability: {
            ability_type: 3,
            ability_param: JSON.stringify({
                ability_param: {
                    model: resolvedModel,
                    ratio,
                    transparent: "false",
                    input_box_content: {
                        user_input_content: userInputContent,
                        reply_message_format: "生成图片：%s"
                    }
                },
                ability_type: 1
            })
        },
        user_context: [],
        ext: {
            answer_with_suggest: "0",
            sub_conv_firstmet_type: "1",
            general_task_param: "{\"server_do_compare\":true}",
            collection_id: "",
            is_finish: "1",
            conversation_init_option: "{\"need_ack_conversation\":true}",
            commerce_credit_config_enable: "0"
        }
    };

    return {
        resolvedModel,
        ratio,
        localConvId,
        payload
    };
}

/**
 * 同步图片生成补全（新版 /chat/completion + chat_ability 协议）
 * @param imageParams 图片生成参数 {model, prompt, ratio, style, referenceImage, genModel?: string}
 * @param account 账号信息对象或refreshToken字符串
 * @param assistantId 智能体ID
 * @param retryCount 重试次数
 */
async function createImageCompletion(
    imageParams: {
        model: string;
        prompt: string;
        ratio?: string;
        style: string;
        referenceImage?: string | string[];
        genModel?: string;
    },
    account: any,
    assistantId = DEFAULT_ASSISTANT_ID,
    retryCount = 0,
    autoDelete = true
) {
    return (async () => {
        const context = normalizeAccount(account);
        const { resolvedModel, ratio, localConvId, payload } = await prepareImageRequestPayload(imageParams, account, context);
        logger.info(`收到图片生成请求：prompt=${imageParams.prompt}, ratio=${ratio}, style=${imageParams.style}, 参考图=${!!imageParams.referenceImage}, 生图模型=${resolvedModel}`);

        const response = await request("post", "/chat/completion", context, {
            data: payload,
            headers: {
                Referer: `https://www.doubao.com/chat/${localConvId}`,
                "agw-js-conv": "str, str",
            },
            timeout: 300000,
            responseType: "stream"
        });

        if (response.status !== 200) {
            let errorMsg = `HTTP ${response.status} ${response.statusText}`;
            if (response.data && response.data.on) {
                const errData = await new Promise((resolve) => {
                    response.data.once("data", (chunk: Buffer) => resolve(chunk.toString()));
                    setTimeout(() => resolve("timeout"), 1000);
                });
                errorMsg += ` - ${errData}`;
            }
            throw new APIException(EX.API_REQUEST_FAILED, `[请求doubao失败]: ${errorMsg}`);
        }
        const contentType = response.headers["content-type"] || "";
        if (contentType.indexOf("text/event-stream") === -1) {
            response.data.on("data", (buffer) => logger.error(buffer.toString()));
            throw new APIException(
                EX.API_REQUEST_FAILED,
                `Stream response Content-Type invalid: ${response.headers["content-type"]}`
            );
        }

        const streamStartTime = util.timestamp();
        const answer = await receiveStream(response.data, resolvedModel);
        if (!answer.id) {
            logger.warn(`图片生成流提前结束，未获取到会话 ID，耗时 ${util.timestamp() - streamStartTime}ms`);
            throw createRetryGenerationEmpty("会话 ID 为空，说明生成失败需重试");
        }

        if (!Array.isArray(answer.choices[0].message.images) || answer.choices[0].message.images.length === 0) {
            const replyText = answer.choices[0]?.message?.content?.trim();
            const reason = replyText ? `图片生成流结束但未返回图片 (豆包提示: ${replyText})` : "图片生成流结束但未返回图片";
            logger.warn(`${reason}，convId=${answer.id}`);
            throw createRetryGenerationEmpty(reason);
        }

        logger.success(`图片生成完成 ${util.timestamp() - streamStartTime}ms，convId=${answer.id}，images=${answer.choices[0].message.images.length}`);

        const accountId = (account as any).id;
        if (accountId) {
            AccountManager.updateAccountUsage(accountId, 'image', 0, 0);
            TokenCounter.recordUsage(accountId, 0, 0);
        }
        answer.usage = {
            prompt_tokens: 0,
            completion_tokens: 0,
            total_tokens: 0
        };

        if (autoDelete) {
            removeConversation(answer.id, context).catch(
                (err) => console.error('移除图片生成会话失败：', err)
            );
        }

        return answer;
    })().catch((err) => {
        logger.error(`图片生成流响应错误: ${err.stack || String(err)}`);
        throw err;
    });
}

/**
 * 流式图片生成补全（新版 /chat/completion + chat_ability 协议）
 * @param imageParams 图片生成参数 {model, prompt, ratio, style, referenceImage}
 * @param account 账号信息对象或refreshToken字符串
 * @param assistantId 智能体ID
 * @param retryCount 重试次数
 */
async function createImageCompletionStream(
    imageParams: { model: string; prompt: string; ratio?: string; style: string; referenceImage?: string | string[]; genModel?: string },
    account: any,
    assistantId = DEFAULT_ASSISTANT_ID,
    retryCount = 0,
    autoDelete = true
) {
    return (async () => {
        const context = normalizeAccount(account);
        const { resolvedModel, ratio, localConvId, payload } = await prepareImageRequestPayload(imageParams, account, context);
        logger.info(`收到流式图片生成请求：prompt=${imageParams.prompt}, ratio=${ratio}, style=${imageParams.style}, 参考图=${!!imageParams.referenceImage}, 生图模型=${resolvedModel}`);

        const response = await request("post", "/chat/completion", context, {
            data: payload,
            headers: {
                Referer: `https://www.doubao.com/chat/${localConvId}`,
                "agw-js-conv": "str, str",
            },
            timeout: 300000,
            responseType: "stream"
        });

        const contentType = response.headers["content-type"] || "";
        if (contentType.indexOf("text/event-stream") === -1) {
            logger.error(`无效的响应Content-Type: ${response.headers["content-type"]}`);
            response.data.on("data", (buffer) => logger.error(buffer.toString()));
            const transStream = new PassThrough();
            transStream.end(
                `data: ${JSON.stringify({
                    id: "",
                    model: resolvedModel,
                    object: "image.completion.chunk",
                    choices: [
                        {
                            index: 0,
                            delta: {
                                content: "服务暂时不可用，第三方响应错误",
                            },
                            finish_reason: "stop",
                        },
                    ],
                    created: util.unixTimestamp(),
                })}\n\n`
            );
            return transStream;
        }

        const streamStartTime = util.timestamp();
        return createTransStream(response.data, context, ({ convId, imageCount, success, reason }) => {
            if (success) {
                logger.success(`流式图片生成完成 ${util.timestamp() - streamStartTime}ms，convId=${convId}，images=${imageCount}`);
                const accountId = (account as any).id;
                if (accountId) {
                    AccountManager.updateAccountUsage(accountId, 'image', 0, 0);
                    TokenCounter.recordUsage(accountId, 0, 0);
                }
                if (autoDelete) {
                    removeConversation(convId, context).catch(
                        (err) => console.error(err)
                    );
                }
                return;
            }
            logger.warn(`流式图片生成失败 ${util.timestamp() - streamStartTime}ms，convId=${convId || 'EMPTY'}，reason=${reason || 'unknown'}`);
        }, resolvedModel);
    })().catch((err) => {
        logger.error(`流式图片生成响应错误: ${err.stack || String(err)}`);
        throw err;
    });
}

function checkImageGenerationLimitText(text?: string) {
    if (isGenerationLimitText(text)) {
        throw new APIException(
            EX.API_REQUEST_FAILED,
            "RETRY_GENERATION_LIMIT: 今天的生成次数已经达到上限，请换个账号或明天再试。"
        );
    }
}

function parseNewImageSseEvent(
    eventName: string | undefined,
    rawResult: any,
    emittedImageKeys: Set<string>
) {
    const parsed = parseNewSseEvent(eventName, rawResult, emittedImageKeys);
    if (!parsed) return null;
    if (parsed.error) {
        throw new APIException(EX.API_REQUEST_FAILED, `[请求doubao失败]: ${parsed.error.message}`);
    }
    if (parsed.text) {
        checkImageGenerationLimitText(parsed.text);
    }
    return {
        ignore: parsed.ignore,
        convId: parsed.convId,
        text: parsed.text,
        urls: parsed.imageUrls,
        placeholderModel: parsed.placeholderModel,
        reqKey: parsed.reqKey,
        isEnd: parsed.isEnd,
    };
}

/**
 * 从流接收完整的消息内容
 *
 * @param stream 消息流
 */
async function receiveStream(stream: any, modelName: string = MODEL_NAME): Promise<any> {
    let temp = Buffer.from('');
    const imageUrls: string[] = [];
    const emittedImageKeys = new Set<string>();
    let actualModel = "";
    let actualReqKey = "";

    return new Promise((resolve, reject) => {
        const data = {
            id: "",
            model: modelName,
            object: "chat.completion",
            choices: [
                {
                    index: 0,
                    message: {
                        role: "assistant",
                        content: "",
                        images: [] as string[]
                    },
                    finish_reason: "stop",
                },
            ],
            created: util.unixTimestamp(),
        };
        let isEnd = false;
        const finalize = () => {
            data.choices[0].message.content = data.choices[0].message.content.replace(/\n$/, "");
            data.choices[0].message.images = imageUrls;
            if (actualModel || actualReqKey) {
                logger.info(`[Image] 上游实际执行模型: placeholder=${actualModel || "unknown"}, req_key=${actualReqKey || "unknown"}`);
            }
        };
        const parser = createParser((event) => {
            try {
                if (event.type !== "event" || isEnd) return;
                const eventName = (event as any).event as string | undefined;
                if (eventName === "SSE_HEARTBEAT" || eventName === "DOWNLINK_CMD") return;

                const rawResult = _.attempt(() => JSON.parse(event.data));
                if (_.isError(rawResult))
                    throw new Error(`Stream response invalid: ${event.data}`);

                const newDelta = parseNewImageSseEvent(eventName, rawResult, emittedImageKeys);
                if (newDelta) {
                    if (newDelta.ignore) return;
                    if (newDelta.convId && !data.id) data.id = newDelta.convId;
                    if (newDelta.placeholderModel) actualModel = newDelta.placeholderModel;
                    if (newDelta.reqKey) actualReqKey = newDelta.reqKey;
                    if (newDelta.text) data.choices[0].message.content += newDelta.text;
                    if (newDelta.urls.length > 0) imageUrls.push(...newDelta.urls);
                    if (newDelta.isEnd) {
                        isEnd = true;
                        finalize();
                        return resolve(data);
                    }
                    return;
                }

                if (rawResult.code)
                    throw new APIException(EX.API_REQUEST_FAILED, `[请求doubao失败]: ${rawResult.code}-${rawResult.message}`);
                if (rawResult.event_type == 2003) {
                    isEnd = true;
                    finalize();
                    return resolve(data);
                }
                if (rawResult.event_type != 2001)
                    return;
                const result = _.attempt(() => JSON.parse(rawResult.event_data));
                if (_.isError(result))
                    throw new Error(`Stream response invalid: ${rawResult.event_data}`);
                if (!data.id && result.conversation_id)
                    data.id = result.conversation_id;
                if (result.is_finish) {
                    isEnd = true;
                    finalize();
                    return resolve(data);
                }
                const message = result.message;
                if (!message || !message.content)
                    return;
                const contentStr = typeof message.content === 'string' ? message.content : JSON.stringify(message.content || "");
                checkImageGenerationLimitText(contentStr);
                let text = "";
                const parsed = _.attempt(() => JSON.parse(message.content));
                if (!_.isError(parsed)) {
                    if (typeof parsed === "string") text = parsed;
                    else if (typeof parsed.text === "string") text = parsed.text;
                    else if (parsed.delta && typeof parsed.delta.text === "string") text = parsed.delta.text;
                    else if (typeof parsed.content === "string") text = parsed.content;
                } else if (typeof message.content === "string") {
                    text = message.content;
                }
                if (text)
                    data.choices[0].message.content += text;
                const ctype = message.content_type;
                if (ctype === 2074) {
                    const payload = _.isError(parsed) ? _.attempt(() => JSON.parse(message.content)) : parsed;
                    if (!_.isError(payload)) {
                        imageUrls.push(...extractImageUrlsFromCreations(payload, emittedImageKeys, (meta) => {
                            if (meta.placeholderModel) actualModel = meta.placeholderModel;
                        }));
                    }
                }
            } catch (err) {
                logger.error(err);
                reject(err);
            }
        });
        stream.on("data", (buffer) => {
            const bufferStr = buffer.toString();
            if (!data.id) {
                const extractedId = extractConversationId(bufferStr);
                if (extractedId) data.id = extractedId;
            }
            if (bufferStr.indexOf('�') !== -1) {
                temp = Buffer.concat([temp, buffer]);
                return;
            }
            if (temp.length > 0) {
                buffer = Buffer.concat([temp, buffer]);
                temp = Buffer.from('');
            }
            parser.feed(buffer.toString());
        });
        stream.once("error", (err) => reject(err));
        stream.once("close", () => {
            if (isEnd) return;
            isEnd = true;
            finalize();
            if (!data.id) {
                reject(createRetryGenerationEmpty("会话 ID 为空，说明生成失败需重试"));
                return;
            }
            resolve(data);
        });
    });
}

/**
 * 创建转换流
 * 将流格式转换为gpt兼容流格式
 * @param stream 消息流
 * @param endCallback 传输结束回调
 */
type StreamImageEndCallback = (result: { convId: string; imageCount: number; success: boolean; reason?: string }) => void;

function createTransStream(stream: any, context: AccountContext, endCallback?: StreamImageEndCallback, modelName: string = MODEL_NAME) {
    let convId = "";
    let temp = Buffer.from('');
    const created = util.unixTimestamp();
    const emittedImageKeys = new Set<string>();
    const transStream = new PassThrough();
    let imageNoticeSent = false;
    let usageSent = false;
    let finishing = false;
    let pendingPoll: Promise<void> | null = null;
    let actualModel = "";
    let actualReqKey = "";

    const emitChunk = (content: string) => {
        if (!content || transStream.closed) return;
        transStream.write(`data: ${JSON.stringify({
            id: convId,
            model: modelName,
            object: "chat.completion.chunk",
            choices: [
                {
                    index: 0,
                    delta: { role: "assistant", content },
                    finish_reason: null,
                },
            ],
            created,
        })}\n\n`);
    };

    const finishSuccess = () => {
        if (usageSent || transStream.closed) return;
        if (actualModel || actualReqKey) {
            logger.info(`[Image Stream] 上游实际执行模型: placeholder=${actualModel || "unknown"}, req_key=${actualReqKey || "unknown"}`);
        }
        transStream.write(`data: ${JSON.stringify({
            id: convId,
            model: modelName,
            object: "chat.completion.chunk",
            choices: [
                {
                    index: 0,
                    delta: {},
                    finish_reason: "stop",
                },
            ],
            usage: {
                prompt_tokens: 0,
                completion_tokens: 0,
                total_tokens: 0
            },
            created,
        })}\n\n`);
        usageSent = true;
        !transStream.closed && transStream.end("data: [DONE]\n\n");
        endCallback && endCallback({ convId, imageCount: emittedImageKeys.size, success: true });
    };

    const finishFailure = (reason: string) => {
        if (transStream.closed) return;
        logger.warn(`[Image Stream] ${reason}`);
        transStream.write(`data: ${JSON.stringify({
            id: convId,
            model: modelName,
            object: "chat.completion.chunk",
            choices: [
                {
                    index: 0,
                    delta: { role: "assistant", content: `\n[图片生成失败] ${reason}\n` },
                    finish_reason: "stop",
                },
            ],
            created,
        })}\n\n`);
        !transStream.closed && transStream.end("data: [DONE]\n\n");
        endCallback && endCallback({ convId, imageCount: emittedImageKeys.size, success: false, reason });
    };

    const flushPolledImages = async () => {
        if (finishing) return;
        finishing = true;
        if (!convId) {
            finishFailure("会话 ID 为空，已终止并等待外层重试");
            return;
        }
        if (emittedImageKeys.size > 0) {
            finishSuccess();
            return;
        }
        finishFailure("图片生成流结束但未返回图片");
    };

    const scheduleFinalize = () => {
        if (pendingPoll) return;
        pendingPoll = flushPolledImages().finally(() => {
            pendingPoll = null;
        });
    };

    !transStream.closed &&
    transStream.write(
        `data: ${JSON.stringify({
            id: convId,
            model: modelName,
            object: "chat.completion.chunk",
            choices: [
                {
                    index: 0,
                    delta: {role: "assistant", content: ""},
                    finish_reason: null,
                },
            ],
            created,
        })}\n\n`
    );
    const parser = createParser((event) => {
        try {
            if (event.type !== "event") return;
            const eventName = (event as any).event as string | undefined;
            if (eventName === "SSE_HEARTBEAT" || eventName === "DOWNLINK_CMD") return;

            const rawResult = _.attempt(() => JSON.parse(event.data));
            if (_.isError(rawResult))
                throw new Error(`Stream response invalid: ${event.data}`);

            const newDelta = parseNewImageSseEvent(eventName, rawResult, emittedImageKeys);
            if (newDelta) {
                if (newDelta.ignore) return;
                if (newDelta.convId && !convId) convId = newDelta.convId;
                if (newDelta.placeholderModel) actualModel = newDelta.placeholderModel;
                if (newDelta.reqKey) actualReqKey = newDelta.reqKey;
                if (newDelta.urls.length > 0) {
                    if (!imageNoticeSent) {
                        emitChunk(`\n[图片生成中（共${newDelta.urls.length}张）...]\n`);
                        imageNoticeSent = true;
                    }
                    for (const url of newDelta.urls) {
                        emitChunk(`${url}\n`);
                    }
                }
                if (newDelta.text) {
                    emitChunk(newDelta.text);
                }
                if (newDelta.isEnd) {
                    scheduleFinalize();
                }
                return;
            }

            if (rawResult.code)
                throw new APIException(EX.API_REQUEST_FAILED, `[请求doubao失败]: ${rawResult.code}-${rawResult.message}`);
            if (rawResult.event_type == 2003) {
                scheduleFinalize();
                return;
            }
            if (rawResult.event_type != 2001) {
                return;
            }
            const result = _.attempt(() => JSON.parse(rawResult.event_data));
            if (_.isError(result))
                throw new Error(`Stream response invalid: ${rawResult.event_data}`);
            if (!convId)
                convId = result.conversation_id;
            if (result.is_finish) {
                scheduleFinalize();
                return;
            }
            const message = result.message;
            if (!message || !message.content)
                return;

            const content = _.attempt(() => JSON.parse(message.content));
            const ctype = message.content_type;
            if (ctype === 2074 && !_.isError(content)) {
                const creations = Array.isArray((content as any).creations) ? (content as any).creations : [];
                if (!imageNoticeSent && creations.length) {
                    emitChunk(`\n[图片生成中（共${creations.length}张）...]\n`);
                    imageNoticeSent = true;
                }
                const urls = extractImageUrlsFromCreations(content, emittedImageKeys, (meta) => {
                    if (meta.placeholderModel) actualModel = meta.placeholderModel;
                });
                for (const url of urls) {
                    emitChunk(`${url}\n`);
                }
            }

            let text = "";
            if (!_.isError(content)) {
                if (typeof content === "string") text = content;
                else if (typeof (content as any).text === "string") text = (content as any).text;
                else if ((content as any).delta && typeof (content as any).delta.text === "string") text = (content as any).delta.text;
                else if (typeof (content as any).content === "string") text = (content as any).content;
            } else if (typeof message.content === "string") {
                text = message.content;
            }
            if (text) {
                emitChunk(text);
            }
        } catch (err) {
            logger.error(err);
            finishFailure(err instanceof Error ? err.message : String(err));
        }
    });
    stream.on("data", (buffer) => {
        const bufferStr = buffer.toString();
        if (!convId) {
            const extractedId = extractConversationId(bufferStr);
            if (extractedId) convId = extractedId;
        }
        if (bufferStr.indexOf('�') != -1) {
            temp = Buffer.concat([temp, buffer]);
            return;
        }
        if (temp.length > 0) {
            buffer = Buffer.concat([temp, buffer]);
            temp = Buffer.from('');
        }
        parser.feed(buffer.toString());
    });
    stream.once("error", () => scheduleFinalize());
    stream.once("close", () => scheduleFinalize());
    return transStream;
}

export default {
    createImageCompletion,
    createImageCompletionStream,
    getTokenLiveStatus,
    mapImageModelName,
    tokenSplit,
    uploadFile,
};
