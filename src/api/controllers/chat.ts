/**
 * @file chat.ts
 * @description 处理豆包 AI 对话的核心逻辑控制器，基于公共豆包客户端、上传器与 SSE 解析器实现消息预处理、流式/非流式响应转换与会话管理。
 */

import {PassThrough} from "stream";
import _ from "lodash";

import APIException from "@/lib/exceptions/APIException.ts";
import EX from "@/api/consts/exceptions.ts";
import {createParser} from "eventsource-parser";
import logger from "@/lib/logger.ts";
import util from "@/lib/util.ts";
import AccountManager from "@/lib/account-manager.ts";
import TokenCounter from "@/lib/token-counter.ts";
import {
    AccountContext,
    DOUBAO_ASSISTANT_ID,
    DOUBAO_BOT_ID,
    DOUBAO_DEFAULT_FP,
    doubaoRequest,
    getTokenLiveStatus,
    normalizeAccount,
    removeConversation,
    tokenSplit,
} from "@/doubao/client.ts";
import { uploadFile } from "@/doubao/uploader.ts";
import { isGenerationLimitText, parseNewSseEvent } from "@/doubao/sse.ts";

// 豆包模型名称
const MODEL_NAME = "doubao";
// 默认助手 ID
const DEFAULT_ASSISTANT_ID = DOUBAO_ASSISTANT_ID;

async function request(method: string, uri: string, context: AccountContext, options: any = {}) {
    return doubaoRequest(method, uri, context, options, "Chat Request");
}

// ===== 工具调用 (Tool Calling) 逻辑支持 =====

const TOOL_CALL_START = "<<<tool_call>>>";
const TOOL_CALL_END = "<<<end_tool_call>>>";

/**
 * 将 OpenAI 的 tools 格式转换为提示词，并注入到 system prompt 中
 */
function buildToolSystemPrompt(tools: any[]): string {
    if (!tools || !tools.length) return "";
    const toolDescriptions = tools
        .filter((t: any) => t?.type === "function" && t?.function)
        .map((t: any) => {
            const fn = t.function;
            let desc = `- **${fn.name}**`;
            if (fn.description) desc += `: ${fn.description}`;
            if (fn.parameters?.properties) {
                const params = Object.entries(fn.parameters.properties)
                    .map(([k, v]: [string, any]) => {
                        const required = fn.parameters.required?.includes(k) ? "(required)" : "(optional)";
                        return `    - ${k} (${v.type || "any"}) ${required}: ${v.description || ""}`;
                    })
                    .join("\n");
                desc += "\n  Params:\n" + params;
            }
            return desc;
        })
        .join("\n\n");

    return `You are an action-oriented assistant with tool-calling capability. Use tools when they are the most direct way to complete the user request.

Tool call format:
${TOOL_CALL_START}
{"name":"tool_name","arguments":{"key":"value"}}
${TOOL_CALL_END}

Available tools:
${toolDescriptions}

Rules:
1. Prefer tool calls for concrete actions.
2. Keep normal text concise when a tool call is needed.
3. Arguments must be valid JSON.
4. If no tool fits, reply normally.`;
}

/**
 * 解析文本中的工具调用 tool_call
 * 返回 null 如果未解析到工具调用则返回 null，此时应按普通对话处理
 */
function parseToolCalls(text: string): { toolCalls: any[]; textContent: string } | null {
    if (!text || !text.includes(TOOL_CALL_START)) return null;

    const toolCalls: any[] = [];
    let textContent = text;
    const regex = new RegExp(
        `${escapeRegex(TOOL_CALL_START)}\\s*([\\s\\S]*?)\\s*${escapeRegex(TOOL_CALL_END)}`,
        "g"
    );
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
        try {
            const parsed = JSON.parse(match[1].trim());
            toolCalls.push({
                id: `call_${crypto.randomBytes(12).toString("hex")}`,
                type: "function",
                function: {
                    name: parsed.name,
                    arguments: typeof parsed.arguments === "string"
                        ? parsed.arguments
                        : JSON.stringify(parsed.arguments || {}),
                },
            });
        } catch (e) {
            logger.warn(`[工具调用] 解析 JSON 失败: ${match[1]}`);
        }
        // 移除已经成功解析的工具调用文本，避免在最终输出中重复显示内容
        textContent = textContent.replace(match[0], "");
    }

    if (!toolCalls.length) return null;

    textContent = textContent.trim();
    return { toolCalls, textContent };
}

function escapeRegex(str: string): string {
    return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 清理文本中的 Base64 图片数据，避免日志过长
 */
function cleanBase64(text: string): string {
    if (!text) return "";
    let t = text;
    while (true) {
        const start = t.indexOf("data:image/");
        if (start === -1) break;
        const end = t.indexOf(",", start);
        if (end === -1) break;
        // 检测并获取会话中的图片引用信息
        let nextQuote = t.indexOf('"', end);
        if (nextQuote === -1) nextQuote = t.length;
        t = t.slice(0, start) + "[BASE64_IMAGE]" + t.slice(nextQuote);
    }
    return t;
}

/**
 * 创建非流式响应
 *
 * @param messages 聊天消息列表
 * @param account 账户上下文 (包含 refreshToken 等)
 * @param assistantId 助手 ID (默认为豆包)
 * @param retryCount 重试次数
 */
async function createCompletion(
    messages: any[],
    account: any,
    assistantId = DEFAULT_ASSISTANT_ID,
    refConvId = "",
    retryCount = 0,
    tools?: any[],
    autoDelete = true,
    modelId = MODEL_NAME
) {
    return (async () => {
        logger.info(`收到 ${messages.length} 条消息`);
        const context = normalizeAccount(account);

        const refFileUrls = extractRefFileUrls(messages);
        const refs = refFileUrls.length
            ? await Promise.all(
                refFileUrls.map((fileUrl) => uploadFile(fileUrl, context))
            )
            : [];

        if (!/[0-9a-zA-Z]{24}/.test(refConvId)) refConvId = "";

        let response;
        if (modelId === "doubao-pro") {
            const prepared = messagesPrepare(messages, refs, !!refConvId, tools);
            let finalContent = "";
            try {
                const parsed = JSON.parse(prepared[0].content);
                finalContent = parsed.text || "";
            } catch {
                finalContent = prepared[0].content || "";
            }

            const localMsgId = util.uuid();
            const blockId = util.uuid();
            const uniqueKey = util.uuid();
            const timeMs = Date.now();
            const timeSec = Math.floor(timeMs / 1000);

            const proData = {
                client_meta: {
                    local_conversation_id: `local_16${util.generateRandomString({length: 14, charset: "numeric"})}`,
                    conversation_id: "0",
                    bot_id: DOUBAO_BOT_ID,
                    last_section_id: "",
                    last_message_index: null
                },
                messages: [
                    {
                        local_message_id: localMsgId,
                        content_block: [
                            {
                                block_type: 10000,
                                content: {
                                    text_block: {
                                        text: finalContent,
                                        icon_url: "",
                                        icon_url_dark: "",
                                        summary: ""
                                    },
                                    pc_event_block: ""
                                },
                                block_id: blockId,
                                parent_id: "",
                                meta_info: [],
                                append_fields: []
                            }
                        ],
                        message_status: 0
                    }
                ],
                option: {
                    send_message_scene: "",
                    create_time_ms: timeMs,
                    collect_id: "",
                    is_audio: false,
                    answer_with_suggest: false,
                    tts_switch: false,
                    need_deep_think: 3,
                    click_clear_context: false,
                    from_suggest: false,
                    is_regen: false,
                    is_replace: false,
                    disable_sse_cache: false,
                    select_text_action: "",
                    resend_for_regen: false,
                    scene_type: 0,
                    unique_key: uniqueKey,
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
                    is_ai_playground: false,
                    recovery_option: {
                        is_recovery: false,
                        req_create_time_sec: timeSec,
                        append_sse_event_scene: 0
                    },
                    message_storage_type: 0
                },
                ext: {
                    use_deep_think: "3",
                    fp: context.fp || DOUBAO_DEFAULT_FP,
                    collection_id: "",
                    conversation_init_option: "{\"need_ack_conversation\":true}",
                    commerce_credit_config_enable: "0",
                    sub_conv_firstmet_type: "1"
                }
            };

            response = await request("post", "/chat/completion", context, {
                data: proData,
                headers: {
                    Referer: "https://www.doubao.com/chat/",
                    "agw-js-conv": "str, str",
                },
                timeout: 300000,
                responseType: "stream"
            });
        } else {
            response = await request("post", "/samantha/chat/completion", context, {
                data: {
                    messages: messagesPrepare(messages, refs, !!refConvId, tools),
                    completion_option: {
                        is_regen: false,
                        with_suggest: true,
                        need_create_conversation: true,
                        launch_stage: 1,
                        is_replace: false,
                        is_delete: false,
                        message_from: 0,
                        action_bar_skill_id: 0,
                        use_deep_think: false,
                        use_auto_cot: false,
                        resend_for_regen: false,
                        enable_commerce_credit: false,
                        event_id: "0"
                    },
                    evaluate_option: {web_ab_params: ""},
                    section_id: `26${util.generateRandomString({length: 16, charset: "numeric"})}`,
                    conversation_id: "0",
                    local_conversation_id: `local_16${util.generateRandomString({length: 14, charset: "numeric"})}`,
                    local_message_id: util.uuid()
                },
                headers: {
                    Referer: "https://www.doubao.com/chat/",
                    "agw-js-conv": "str, str",
                },
                timeout: 300000,
                responseType: "stream"
            });
        }
        const contentType = response.headers["content-type"] || "";
        if (contentType.indexOf("text/event-stream") == -1) {
            response.data.on("data", (buffer) => logger.error(buffer.toString()));
            throw new APIException(
                EX.API_REQUEST_FAILED,
                `Stream response Content-Type invalid: ${response.headers["content-type"]}`
            );
        }

        const streamStartTime = util.timestamp();
        const answer = await receiveStream(response.data, modelId);
        logger.success(
            `Stream has completed transfer ${util.timestamp() - streamStartTime}ms`
        );

        // 处理消息中的附件 (如图片 Base64 等)，并注入文件引用信息
        const cleanPromptText = cleanBase64(messages.map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join(""));
        const promptTokens = TokenCounter.estimateTokens(cleanPromptText);
        const completionText = answer.choices[0].message.content;
        const completionTokens = TokenCounter.estimateTokens(completionText);
        
        answer.usage = {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: promptTokens + completionTokens
        };

        if (account && account.id) {
            AccountManager.updateAccountUsage(account.id, "chat", promptTokens, completionTokens);
            TokenCounter.recordUsage(account.id, promptTokens, completionTokens);
        }

        if (autoDelete) {
            removeConversation(answer.id, context).catch(
                (err) => !refConvId && console.error("删除会话失败", err)
            );
        }

        return answer;
    })().catch((err) => {
        logger.error(`响应错误: ${err.message || String(err)}`);
        throw err;
    });
}

async function probeCompletion(
    account: any,
    prompt = "1",
    modelId = MODEL_NAME
) {
    const context = normalizeAccount(account);
    const response = await request("post", "/samantha/chat/completion", context, {
        data: {
            messages: messagesPrepare([{ role: "user", content: prompt }], [], false),
            completion_option: {
                is_regen: false,
                with_suggest: false,
                need_create_conversation: true,
                launch_stage: 1,
                is_replace: false,
                is_delete: false,
                message_from: 0,
                action_bar_skill_id: 0,
                use_deep_think: false,
                use_auto_cot: false,
                resend_for_regen: false,
                enable_commerce_credit: false,
                event_id: "0"
            },
            evaluate_option: { web_ab_params: "" },
            section_id: `26${util.generateRandomString({ length: 16, charset: "numeric" })}`,
            conversation_id: "0",
            local_conversation_id: `local_16${util.generateRandomString({ length: 14, charset: "numeric" })}`,
            local_message_id: util.uuid()
        },
        headers: {
            Referer: "https://www.doubao.com/chat/",
            "agw-js-conv": "str, str",
        },
        timeout: 45000,
        responseType: "stream"
    });

    const contentType = response.headers["content-type"] || "";
    if (contentType.indexOf("text/event-stream") === -1) {
        try {
            if (response.data && typeof response.data.destroy === "function") {
                response.data.destroy();
            }
        } catch {}
        throw new APIException(
            EX.API_REQUEST_FAILED,
            `流响应 Content-Type 异常: ${response.headers["content-type"]}`
        );
    }

    const result = await receiveProbeStream(response.data, modelId);
    if (result.id) {
        removeConversation(result.id, context).catch(
            (err) => logger.error(`探测会话删除失败: ${err?.message || err}`)
        );
    }
    return result;
}

/**
 * 创建流式响应
 *
 * @param messages 聊天消息列表
 * @param account 账户上下文 (包含 refreshToken 等)
 * @param assistantId 助手 ID (默认为豆包)
 * @param retryCount 重试次数
 */
async function createCompletionStream(
    messages: any[],
    account: any,
    assistantId = DEFAULT_ASSISTANT_ID,
    refConvId = "",
    retryCount = 0,
    tools?: any[],
    autoDelete = true,
    modelId = MODEL_NAME
) {
    return (async () => {
        logger.info(`收到 ${messages.length} 条消息 (流式)`);
        const context = normalizeAccount(account);

        const refFileUrls = extractRefFileUrls(messages);
        const refs = refFileUrls.length
            ? await Promise.all(
                refFileUrls.map((fileUrl) => uploadFile(fileUrl, context))
            )
            : [];

        if (!/[0-9a-zA-Z]{24}/.test(refConvId)) refConvId = "";

        let response;
        if (modelId === "doubao-pro") {
            const prepared = messagesPrepare(messages, refs, !!refConvId, tools);
            let finalContent = "";
            try {
                const parsed = JSON.parse(prepared[0].content);
                finalContent = parsed.text || "";
            } catch {
                finalContent = prepared[0].content || "";
            }

            const localMsgId = util.uuid();
            const blockId = util.uuid();
            const uniqueKey = util.uuid();
            const timeMs = Date.now();
            const timeSec = Math.floor(timeMs / 1000);

            const proData = {
                client_meta: {
                    local_conversation_id: `local_16${util.generateRandomString({length: 14, charset: "numeric"})}`,
                    conversation_id: "0",
                    bot_id: DOUBAO_BOT_ID,
                    last_section_id: "",
                    last_message_index: null
                },
                messages: [
                    {
                        local_message_id: localMsgId,
                        content_block: [
                            {
                                block_type: 10000,
                                content: {
                                    text_block: {
                                        text: finalContent,
                                        icon_url: "",
                                        icon_url_dark: "",
                                        summary: ""
                                    },
                                    pc_event_block: ""
                                },
                                block_id: blockId,
                                parent_id: "",
                                meta_info: [],
                                append_fields: []
                            }
                        ],
                        message_status: 0
                    }
                ],
                option: {
                    send_message_scene: "",
                    create_time_ms: timeMs,
                    collect_id: "",
                    is_audio: false,
                    answer_with_suggest: false,
                    tts_switch: false,
                    need_deep_think: 3,
                    click_clear_context: false,
                    from_suggest: false,
                    is_regen: false,
                    is_replace: false,
                    disable_sse_cache: false,
                    select_text_action: "",
                    resend_for_regen: false,
                    scene_type: 0,
                    unique_key: uniqueKey,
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
                    is_ai_playground: false,
                    recovery_option: {
                        is_recovery: false,
                        req_create_time_sec: timeSec,
                        append_sse_event_scene: 0
                    },
                    message_storage_type: 0
                },
                ext: {
                    use_deep_think: "3",
                    fp: context.fp || DOUBAO_DEFAULT_FP,
                    collection_id: "",
                    conversation_init_option: "{\"need_ack_conversation\":true}",
                    commerce_credit_config_enable: "0",
                    sub_conv_firstmet_type: "1"
                }
            };

            response = await request("post", "/chat/completion", context, {
                data: proData,
                headers: {
                    Referer: "https://www.doubao.com/chat/",
                    "agw-js-conv": "str, str",
                },
                timeout: 300000,
                responseType: "stream"
            });
        } else {
            response = await request("post", "/samantha/chat/completion", context, {
                data: {
                    messages: messagesPrepare(messages, refs, !!refConvId, tools),
                    completion_option: {
                        is_regen: false,
                        with_suggest: true,
                        need_create_conversation: true,
                        launch_stage: 1,
                        is_replace: false,
                        is_delete: false,
                        message_from: 0,
                        action_bar_skill_id: 0,
                        use_deep_think: false,
                        use_auto_cot: false,
                        resend_for_regen: false,
                        enable_commerce_credit: false,
                        event_id: "0"
                    },
                    evaluate_option: {web_ab_params: ""},
                    section_id: `26${util.generateRandomString({length: 16, charset: "numeric"})}`,
                    conversation_id: "0",
                    local_conversation_id: `local_16${util.generateRandomString({length: 14, charset: "numeric"})}`,
                    local_message_id: util.uuid()
                },
                headers: {
                    Referer: "https://www.doubao.com/chat/",
                    "agw-js-conv": "str, str",
                },
                timeout: 300000,
                responseType: "stream"
            });
        }

        if (response.status !== 200) {
            let errorMsg = `HTTP ${response.status} ${response.statusText}`;
            if (response.data && response.data.on) {
                // 尝试从响应流中读取错误信息 (如果存在)
                const errData = await new Promise((resolve) => {
                    response.data.once("data", (chunk: Buffer) => resolve(chunk.toString()));
                    setTimeout(() => resolve("timeout"), 1000);
                });
                errorMsg += ` - ${errData}`;
            }
            throw new APIException(EX.API_REQUEST_FAILED, `[豆包请求失败]: ${errorMsg}`);
        }
        const contentType = response.headers["content-type"] || "";
        if (contentType.indexOf("text/event-stream") == -1) {
            logger.error(
                `Invalid response Content-Type:`,
                response.headers["content-type"]
            );
            response.data.on("data", (buffer) => logger.error(buffer.toString()));
            const transStream = new PassThrough();
            transStream.end(
                `data: ${JSON.stringify({
                    id: "",
                    model: MODEL_NAME,
                    object: "chat.completion.chunk",
                    choices: [
                        {
                            index: 0,
                            delta: {
                                role: "assistant",
                                content: "流式响应已结束，但未收到任何内容。",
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
        const promptText = messages.map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join("");
        return createTransStream(response.data, (convId: string) => {

            logger.success(
                `Stream has completed transfer ${util.timestamp() - streamStartTime}ms`
            );
            removeConversation(convId, context).catch(
                (err) => !refConvId && console.error(err)
            );
        }, !!(tools && tools.length), account, promptText, autoDelete, modelId);
    })().catch((err) => {
        logger.error(`流响应错误: ${err.message || String(err)}`);
        throw err;
    });
}

async function receiveProbeStream(stream: any, modelId?: string): Promise<any> {
    return new Promise((resolve, reject) => {
        const data = {
            id: "",
            model: modelId || MODEL_NAME,
            object: "chat.completion",
            choices: [
                {
                    index: 0,
                    message: { role: "assistant", content: "" },
                    finish_reason: "stop",
                },
            ],
            created: util.unixTimestamp(),
        };
        let settled = false;
        const timeout = setTimeout(() => {
            settle(
                reject,
                new APIException(EX.API_REQUEST_FAILED, "探测流请求超时")
            );
        }, 45000);

        const cleanup = () => {
            clearTimeout(timeout);
            stream.removeListener("data", onData);
            stream.removeListener("error", onError);
            stream.removeListener("close", onClose);
            stream.removeListener("end", onClose);
            try {
                if (!stream.destroyed && typeof stream.destroy === "function") {
                    stream.destroy();
                }
            } catch {}
        };

        const settle = (fn: (value?: any) => void, value?: any) => {
            if (settled) return;
            settled = true;
            cleanup();
            fn(value);
        };

        const parser = createParser((event) => {
            try {
                if (event.type !== "event" || settled) return;
                const rawResult = _.attempt(() => JSON.parse(event.data));
                if (_.isError(rawResult)) {
                    throw new Error(`流响应格式异常: ${event.data}`);
                }
                if (rawResult.code) {
                    throw new APIException(EX.API_REQUEST_FAILED, `[豆包请求失败]: ${rawResult.code}-${rawResult.message}`);
                }
                if (rawResult.event_type === 2005 && rawResult.conversation_id && !data.id) {
                    data.id = rawResult.conversation_id;
                    return;
                }
                if (rawResult.event_type === 2003) {
                    if (rawResult.conversation_id && !data.id) {
                        data.id = rawResult.conversation_id;
                    }
                    settle(resolve, data);
                    return;
                }
                if (rawResult.event_type !== 2001) return;
                const result = _.attempt(() => JSON.parse(rawResult.event_data));
                if (_.isError(result)) {
                    throw new Error(`流响应数据解析异常: ${rawResult.event_data}`);
                }
                if (!data.id && result.conversation_id) {
                    data.id = result.conversation_id;
                }
                const message = result.message;
                if (!message?.content) {
                    if (result.is_finish) settle(resolve, data);
                    return;
                }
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
                if (text) {
                    data.choices[0].message.content += text;
                    settle(resolve, data);
                    return;
                }
                if (result.is_finish) {
                    settle(resolve, data);
                }
            } catch (err) {
                logger.error(err);
                settle(reject, err);
            }
        });

        const onData = (buffer: Buffer) => {
            parser.feed(buffer.toString());
        };
        const onError = (err: any) => settle(reject, err);
        const onClose = () => settle(resolve, data);

        stream.on("data", onData);
        stream.once("error", onError);
        stream.once("close", onClose);
        stream.once("end", onClose);
    });
}

/**
 * 从消息中提取引用的文件/图片 URL
 *
 * @param messages 聊天消息列表
 */
function extractRefFileUrls(messages: any[]) {
    const urls: string[] = [];
    if (!messages.length) return urls;

    const lastMessage = messages[messages.length - 1];

    const normalizeCandidate = (maybe: any): string | null => {
        if (!maybe || typeof maybe !== "string") return null;
        if (util.isBASE64Data(maybe)) return maybe;
        if (util.isBASE64(maybe) && maybe.length > 500) {
            try {
                const buf = Buffer.from(maybe, "base64");
                if (buf && buf.length > 4) {
                    const png = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
                    const jpg = buf[0] === 0xff && buf[1] === 0xd8;
                    const gif = buf.slice(0, 6).toString() === "GIF87a" || buf.slice(0, 6).toString() === "GIF89a";
                    const webp = buf.slice(0, 4).toString() === "RIFF" && buf.slice(8, 12).toString() === "WEBP";
                    const mime = png ? "image/png" : jpg ? "image/jpeg" : gif ? "image/gif" : webp ? "image/webp" : "application/octet-stream";
                    return `data:${mime};base64,${maybe}`;
                }
            } catch (_) { /* ignore */
            }
        }
        return util.isURL(maybe) ? maybe : null;
    };

    if (Array.isArray(lastMessage.content)) {
        lastMessage.content.forEach((v: any) => {
            if (typeof v === "string") {
                const u = normalizeCandidate(v);
                if (u) urls.push(u);
                return;
            }
            if (!_.isObject(v)) return;
            const type = v["type"];
            if (type === "file" && _.isObject(v["file_url"]) && _.isString(v["file_url"]["url"])) {
                const u = normalizeCandidate(v["file_url"]["url"]);
                if (u) urls.push(u);
                return;
            }
            if (["image_url", "input_image", "image"].includes(type)) {
                const raw = _.get(v, ["image_url", "url"]) || v["image_url"];
                if (_.isString(raw)) {
                    const u = normalizeCandidate(raw);
                    if (u) urls.push(u);
                }
            }
        });
    }

    logger.info("找到 " + urls.length + " 个引用文件 URL");
    return urls;
}

/**
 * 掩码字符串中的 Base64 数据，防止日志过长。支持 data:URI 格式。
 * @param s
 */
function maskBase64InString(s: string): string {
    if (!s) return s;
    try {
        let t = s;
        // 处理 data:xxx;base64, 格式的内容掩码
        t = t.replace(/data:[^;]+;base64,[A-Za-z0-9+/=]+/g, (m) => {
            return `data:...;base64,[OMITTED,len=${m.length}]`;
        });
        // 掩码超长 base64-like 字符串
        t = t.replace(/[A-Za-z0-9+/=]{500,}/g, (m) => `[[OMITTED_BASE64 len=${m.length}]]`);
        return t;
    } catch {
        return s;
    }
}

function truncateForLog(s: string, max = 200): string {
    if (!s) return "";
    if (s.length <= max) return s;
    return s.slice(0, max) + `...[剩余 ${s.length - max} 字符]`;
}

/**
 * 消息预处理逻辑
 *
 * 豆包的对话 API 需要将消息转换为其特定的格式，包括处理 Base64 图片/文件、
 * 注入工具调用的系统提示词、以及构造符合其接口要求的 JSON 结构。
 *
 * @param messages 原始消息列表 (OpenAI 格式)
 * @param refs 已经上传的文件/图片引用列表
 * @param isRefConv 是否是引用对话
 * @param tools 工具定义列表
 */
function messagesPrepare(messages: any[], refs: any[], isRefConv = false, tools?: any[]) {
    // 注入工具定义的系统提示词 (Tool system prompt)
    if (tools && tools.length > 0) {
        const toolPrompt = buildToolSystemPrompt(tools);
        if (toolPrompt) {
            messages = [{ role: "system", content: toolPrompt }, ...messages];
            logger.info("[工具调用] 已注入 tools 系统提示词到 system prompt");
        }
    }

    // 将 tool 角色消息转换为 user 消息，并提示是工具返回结果
    messages = messages.map((msg: any) => {
        if (msg.role === "tool") {
            return {
                role: "user",
                content: `[工具调用返回] 调用了函数 "${msg.name || "未知"}" 的结果如下:\n${msg.content}`,
            };
        }
        return msg;
    });

    let content;
    if (isRefConv || messages.length < 2) {
        content = messages.reduce((content, message) => {
            if (_.isArray(message.content)) {
                return message.content.reduce((_content, v) => {
                    if (!_.isObject(v) || v["type"] != "text") return _content;
                    return _content + (v["text"] || "") + "\n";
                }, content);
            }
            return content + `${message.content}\n`;
        }, "");
        logger.info("\n构建的 Prompt 内容:\n" + maskBase64InString(content));
    } else {
        let latestMessage = messages[messages.length - 1];
        let hasFileOrImage =
            Array.isArray(latestMessage.content) &&
            latestMessage.content.some(
                (v) =>
                    typeof v === "object" && ["file", "image_url"].includes(v["type"])
            );
        if (hasFileOrImage) {
            let newFileMessage = {
                content: "已自动检测并上传对话中的文件/图片，请结合附件内容进行回答。",
                role: "system",
            };
            messages.splice(messages.length - 1, 0, newFileMessage);
            logger.info("已注入文件/图片引导 system prompt");
        } else {
            // 如果需要注入纯文本引导提示词，可以在这里处理
            // let newTextMessage = {
            //   content: "[系统提示词] 自动处理上传附件相关的引导内容",
            //   role: "system",
            // };
            // messages.splice(messages.length - 1, 0, newTextMessage);
            // logger.info("已自动注入文件/图片引导 system prompt");
        }
        const cleanTextContent = (text: string): string => {
            if (!text) return "";
            let t = text;
            t = t.replace(/data:[^;]+;base64,[A-Za-z0-9+/=]+/g, "");
            t = t.replace(/[A-Za-z0-9+/=]{500,}/g, "");
            t = t
                .split(/\r?\n/)
                .filter((line) => {
                    const trimmed = (line || "").trim();
                    if (trimmed.length > 300 && util.isBASE64(trimmed)) return false;
                    return true;
                })
                .join("\n");
            return t;
        };

        content = (
            messages.reduce((content, message) => {
                const role = message.role
                    .replace("system", "<|im_start|>system")
                    .replace("assistant", "<|im_start|>assistant")
                    .replace("user", "<|im_start|>user");
                if (_.isArray(message.content)) {
                    return message.content.reduce((_content, v) => {
                        if (!_.isObject(v) || v["type"] != "text") return _content;
                        const textPart = cleanTextContent(v["text"] || "");
                        return _content + (`${role}\n` + textPart) + "\n";
                    }, content);
                }
                const textPart = cleanTextContent(message.content || "");
                return (content += `${role}\n${textPart}\n`) + '<|im_end|>\n';
            }, "")
        )
            .replace(/\!\[.+\]\(.+\)/g, "")
            .replace(/\/mnt\/data\/.+/g, "");
        logger.info("\n最终 Prompt 预览:\n" + (content.length > 2000 ? content.slice(0, 2000) + `...[+${content.length - 2000} 字符]` : content));
    }

    const safeRefs = Array.isArray(refs) ? refs.filter(Boolean) : [];
    const fileRefs = safeRefs.filter((ref: any) => !(ref && (ref.width || ref.height)));
    const rawImageRefs = safeRefs.filter((ref: any) => ref && (ref.width || ref.height));
    const imageRefs = rawImageRefs.filter((ref: any) => {
        const key = ref?.file_url?.url || "";
        return typeof key === "string" && /^tos-cn-i-/.test(key);
    });
    if (rawImageRefs.length !== imageRefs.length) {
        logger.warn(`[附件管理] 跳过了 ${rawImageRefs.length - imageRefs.length} 张不支持的图片引用`);
    }
    const attachments = imageRefs.map((ref: any) => ({
        type: "vlm_image",
        identifier: util.uuid(),
        name: ref.name || (ref.file_url?.url?.split("/").pop() || `image.${ref.ext || "png"}`),
        key: ref.file_url?.url,
        file_review_state: 3,
        file_parse_state: 3,
        option: {width: ref.width || 1, height: ref.height || 1},
    }));

    logger.info(`[附件管理] 数量=${attachments.length}`);


    const lastMsg = messages[messages.length - 1] || {};
    let lastText = "";
    if (Array.isArray(lastMsg.content)) {
        lastText = lastMsg.content
            .filter((v: any) => v && v.type === "text")
            .map((v: any) => v.text || "")
            .join("\n");
    } else if (typeof lastMsg.content === "string") {
        lastText = lastMsg.content;
    }

    const cleanBase64 = (text: string): string => {
        if (!text) return "";
        let t = text;

        const dataUriPattern = /data:[^;]+;base64,/g;
        let match;
        while ((match = dataUriPattern.exec(t)) !== null) {
            const start = match.index;
            const prefix = match[0];
            let end = start + prefix.length;
            while (end < t.length && /[A-Za-z0-9+/=]/.test(t[end])) {
                end++;
            }
            t = t.slice(0, start) + t.slice(end);
            dataUriPattern.lastIndex = start; // 重新搜索，避免漏掉连续的 DataURI
        }

        const lines = t.split(/\r?\n/);
        const cleanedLines = lines.filter((line) => {
            const trimmed = line.trim();
            if (trimmed.length > 200) {
                const base64Chars = (trimmed.match(/[A-Za-z0-9+/=]/g) || []).length;
                if (base64Chars > trimmed.length * 0.9) {
                    return false;
                }
            }
            return true;
        });

        return cleanedLines.join("\n").trim();
    };

    const hasImages = attachments.length > 0;

    const cleanedLastText = cleanBase64(lastText);
    let finalContent: string;
    if (hasImages) {
        finalContent = cleanedLastText;
        logger.info(`[内容处理] 检测到图片，清理 Base64 后的文本长度为: len=${finalContent.length}`);
    } else {
        finalContent = cleanBase64(content);
        const contentPreview = finalContent.length > 500 ? finalContent.slice(0, 500) + "..." : finalContent;
        logger.info(`[最终内容] 长度=${finalContent.length}, 预览: ${contentPreview}`);
    }

    logger.info(`处理完成: 文件数=${fileRefs.length}, 图片数=${imageRefs.length}`);

    const result = [
        {
            content: JSON.stringify({text: finalContent}),
            content_type: 2001,
            attachments,
            references: [],
        },
    ];
    logger.info("[messagesPrepare] 构建的消息结构 (已掩码 Base64): " + JSON.stringify(result).substring(0, 500));
    return result;
}

/**
 * 接收非流式响应，并在其中检测并提取图片信息
 *
 * @param stream 响应数据流
 */
async function receiveStream(stream: any, modelId?: string): Promise<any> {
    let temp = Buffer.from('');
    const images: Array<{ key?: string; preview?: string; ori?: string; thumb?: string }> = [];
    const emittedImageKeys = new Set<string>();
    return new Promise((resolve, reject) => {
        const data = {
            id: "",
            model: modelId || MODEL_NAME,
            object: "chat.completion",
            choices: [
                {
                    index: 0,
                    message: {role: "assistant", content: ""},
                    finish_reason: "stop",
                },
            ],
            created: util.unixTimestamp(),
        };
        let isEnd = false;
        const finalize = () => {
            data.choices[0].message.content = data.choices[0].message.content.replace(/\n$/, "");
            const imgs = images.filter(Boolean);
            if (imgs.length) {
                const md = imgs
                    .map((img, i) => {
                        const url = img.preview || img.ori || img.thumb;
                        const ori = img.ori || url;
                        return `![生成图片${i + 1}](${url})\n原图地址: ${ori}`;
                    })
                    .join("\n\n");
                data.choices[0].message.content += (data.choices[0].message.content ? "\n\n" : "") + `[内容处理] 检测到豆包生成了 ${imgs.length} 张图片:\n` + md;
            }

            // 检测并提取工具调用 (tool_call) 结构
            const toolResult = parseToolCalls(data.choices[0].message.content);
            if (toolResult) {
                logger.info(`[工具调用] 检测到 ${toolResult.toolCalls.length} 个工具调用`);
                (data.choices[0].message as any).tool_calls = toolResult.toolCalls;
                data.choices[0].message.content = toolResult.textContent || null as any;
                data.choices[0].finish_reason = "tool_calls";
            }
        };
        const parser = createParser((event) => {
            try {
                if (event.type !== "event" || isEnd) return;

                // --- 适配 doubao-pro 新版 SSE 格式 ---
                const eventName = (event as any).event as string | undefined;
                if (eventName === "CHUNK_DELTA" || eventName === "STREAM_MSG_NOTIFY" || eventName === "FULL_MSG_NOTIFY" || eventName === "STREAM_CHUNK") {
                    const rawParsed = _.attempt(() => JSON.parse(event.data));
                    const delta = !_.isError(rawParsed) ? parseNewSseEvent(eventName, rawParsed) : null;
                    if (delta) {
                        if (delta.convId && !data.id) data.id = delta.convId;
                        if (delta.text) data.choices[0].message.content += delta.text;
                        if (delta.reasoningText) {
                            const messageRef: any = data.choices[0].message;
                            messageRef.reasoning_content = (messageRef.reasoning_content || "") + delta.reasoningText;
                        }
                    }
                    return;
                }
                // ------------------------------------

                const rawResult = _.attempt(() => JSON.parse(event.data));
                if (_.isError(rawResult))
                    throw new Error(`流响应无效: ${event.data}`);
                
                if (rawResult.code)
                    throw new APIException(EX.API_REQUEST_FAILED, `[豆包请求失败]: ${rawResult.code}-${rawResult.message}`);
                if (rawResult.event_type == 2003) {
                    isEnd = true;
                    if (rawResult.conversation_id && !data.id) {
                        data.id = rawResult.conversation_id;
                    }
                    finalize();
                    return resolve(data);
                }
                if (rawResult.event_type == 2005) {
                    if (rawResult.conversation_id) {
                        data.id = rawResult.conversation_id;
                    }
                    return;
                }
                if (rawResult.event_type != 2001)
                    return;
                const result = _.attempt(() => JSON.parse(rawResult.event_data));
                if (_.isError(result))
                    throw new Error(`流响应无效: ${rawResult.event_data}`);
                if (result.is_finish) {
                    isEnd = true;
                    finalize();
                    return resolve(data);
                }
                if (!data.id && result.conversation_id)
                    data.id = result.conversation_id;
                const message = result.message;
                if (!message || !message.content)
                    return;
                const contentStr = typeof message.content === 'string' ? message.content : JSON.stringify(message.content || "");
                if (contentStr.includes("今天的生成次数已经达到上限") || contentStr.includes("生成次数已经达到上限")) {
                    throw new APIException(
                        EX.API_REQUEST_FAILED,
                        "RETRY_GENERATION_LIMIT: 今天的生成次数已经达到上限，请换个账号或明天再试。"
                    );
                }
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
                    if (!_.isError(payload) && payload && Array.isArray(payload.creations)) {
                        payload.creations.forEach((c: any) => {
                            const img = c?.image || {};
                            const key = img?.key as string | undefined;
                            const preview = img?.image_preview?.url || img?.image_thumb?.url;
                            const ori = img?.image_ori?.url;
                            if (key && !emittedImageKeys.has(key)) {
                                emittedImageKeys.add(key);
                                images.push({key, preview, ori, thumb: img?.image_thumb?.url});
                            }
                        });
                    }
                }
            } catch (err) {
                logger.error(err);
                reject(err);
            }
        });
        stream.on("data", (buffer) => {
            if (buffer.toString().indexOf("�") != -1) {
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
            finalize();
            if (!data.id && !data.choices[0].message.content && images.length === 0) {
                reject(new APIException(EX.API_REQUEST_FAILED, "豆包返回内容为空，可能需要重试"));
                return;
            }
            resolve(data);
        });
    });
}

/**
 * 创建转换流 (SSE 格式)
 *
 * 豆包的原始 SSE 流格式与 OpenAI 不同，需要将其解析并重新封装为标准的 OpenAI 格式流输出。
 *
 * @param stream 原始响应流
 * @param endCallback 完成后的回调函数
 */
function createTransStream(
    stream: any,
    endCallback?: Function,
    hasTools = false,
    account?: any,
    promptText = "",
    autoDelete = true,
    modelId?: string
) {
    const finalModelName = modelId || MODEL_NAME;
    let convId = "";
    let temp = Buffer.from('');
    const created = util.unixTimestamp();
    let imageNoticeSent = false;
    const emittedImageKeys = new Set<string>();
    const transStream = new PassThrough();
    // 针对 tools 开启缓存：因为工具调用的 JSON 可能会被拆分成多个 SSE chunk 发送，
    // 需要缓存完整的文本内容后再检测是否包含完整的 tool_call 结构。
    let toolBuffer = "";
    let completionText = "";
    const isBuffering = hasTools;

    !transStream.closed &&
    transStream.write(
        `data: ${JSON.stringify({
            id: convId,
            model: MODEL_NAME,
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

    let hasFlushed = false;
    const isStreamWritable = (stream: any) => {
        return stream && !stream.closed && !stream.writableEnded && !stream.destroyed;
    };

    // 将缓存的工具调用结果写入流并计算 Token 使用量
    const flushToolBuffer = () => {
        if (hasFlushed) return;
        hasFlushed = true;

        if (!isStreamWritable(transStream)) return;

        let finalCompletionText = completionText;
        if (isBuffering && toolBuffer) {
            finalCompletionText = toolBuffer; // 缓存模式下，最终文本为完整缓存内容
            const toolResult = parseToolCalls(toolBuffer);
            if (toolResult) {
                // 成功解析出工具调用，发送对应的 tool_calls chunk
                logger.info(`[工具调用][流] 检测到 ${toolResult.toolCalls.length} 个工具调用`);
                if (toolResult.textContent && isStreamWritable(transStream)) {
                    transStream.write(`data: ${JSON.stringify({
                        id: convId,
                        model: MODEL_NAME,
                        object: "chat.completion.chunk",
                        choices: [{
                            index: 0,
                            delta: {role: "assistant", content: toolResult.textContent},
                            finish_reason: null,
                        }],
                        created,
                    })}\n\n`);
                }
                // 遍历并发送每个 tool_call
                for (const tc of toolResult.toolCalls) {
                    if (!isStreamWritable(transStream)) break;
                    transStream.write(`data: ${JSON.stringify({
                        id: convId,
                        model: MODEL_NAME,
                        object: "chat.completion.chunk",
                        choices: [{
                            index: 0,
                            delta: {
                                role: "assistant",
                                tool_calls: [tc],
                            },
                            finish_reason: null,
                        }],
                        created,
                    })}\n\n`);
                }
                
                // 记录并统计 Token 使用量 (usage)
                const promptTokens = TokenCounter.estimateTokens(promptText);
                const completionTokens = TokenCounter.estimateTokens(finalCompletionText);
                if (account && account.id) {
                    AccountManager.updateAccountUsage(account.id, "chat", promptTokens, completionTokens);
                    TokenCounter.recordUsage(account.id, promptTokens, completionTokens);
                }

                // 发送结束 chunk，带上 finish_reason 和 usage
                if (isStreamWritable(transStream)) {
                    transStream.write(`data: ${JSON.stringify({
                        id: convId,
                        model: MODEL_NAME,
                        object: "chat.completion.chunk",
                        choices: [{
                            index: 0,
                            delta: {},
                            finish_reason: "tool_calls",
                        }],
                        usage: {
                            prompt_tokens: promptTokens,
                            completion_tokens: completionTokens,
                            total_tokens: promptTokens + completionTokens
                        },
                        created,
                    })}\n\n`);
                    transStream.end("data: [DONE]\n\n");
                }
                endCallback && endCallback(convId);
                return;
            } else {
                // 未解析出工具调用，将缓存内容作为普通文本发送
                if (isStreamWritable(transStream)) {
                    transStream.write(`data: ${JSON.stringify({
                        id: convId,
                        model: MODEL_NAME,
                        object: "chat.completion.chunk",
                        choices: [{
                            index: 0,
                            delta: {role: "assistant", content: toolBuffer},
                            finish_reason: null,
                        }],
                        created,
                    })}\n\n`);
                }
            }
        }
        
        // 记录 Token 使用量
        const promptTokens = TokenCounter.estimateTokens(promptText);
        const completionTokens = TokenCounter.estimateTokens(finalCompletionText);
        if (account && account.id) {
            AccountManager.updateAccountUsage(account.id, "chat", promptTokens, completionTokens);
            TokenCounter.recordUsage(account.id, promptTokens, completionTokens);
        }

        // 发送最终的结束 chunk 和 usage
        if (isStreamWritable(transStream)) {
            transStream.write(`data: ${JSON.stringify({
                id: convId,
                model: finalModelName,
                object: "chat.completion.chunk",
                choices: [{
                    index: 0,
                    delta: {role: "assistant", content: ""},
                    finish_reason: "stop",
                }],
                usage: {
                    prompt_tokens: promptTokens,
                    completion_tokens: completionTokens,
                    total_tokens: promptTokens + completionTokens
                },
                created,
            })}\n\n`);
            transStream.end("data: [DONE]\n\n");
        }
        endCallback && endCallback(convId);
    };
    const parser = createParser((event) => {
        try {
            if (event.type !== "event") return;
            
            logger.info(`[SSE Debug] Type: ${event.type}, Event: ${event.event}, Data length: ${event.data.length}`);

            // --- 适配 doubao-pro 新版 SSE 格式 ---
            const eventName = (event as any).event as string | undefined;
            if (eventName === "CHUNK_DELTA" || eventName === "STREAM_CHUNK" || eventName === "FULL_MSG_NOTIFY" || eventName === "STREAM_MSG_NOTIFY") {
                const rawParsed = _.attempt(() => JSON.parse(event.data));
                const parsedDelta = !_.isError(rawParsed) ? parseNewSseEvent(eventName, rawParsed) : null;
                if (!parsedDelta) {
                    if (eventName === "CHUNK_DELTA") {
                        logger.error(`[SSE Debug] Failed to parse CHUNK_DELTA: ${event.data}`);
                    }
                    return;
                }
                if (parsedDelta.convId && !convId) {
                    convId = parsedDelta.convId;
                }
                if (parsedDelta.text || parsedDelta.reasoningText) {
                    const text = parsedDelta.text || "";
                    const reasoningText = parsedDelta.reasoningText || "";
                    if (eventName === "CHUNK_DELTA" && text) {
                        logger.info(`[SSE Debug] Extracted text: ${text}`);
                    }
                    completionText += text;
                    if (isBuffering) {
                        toolBuffer += text;
                    } else {
                        const delta: any = { role: "assistant" };
                        if (text) delta.content = text;
                        if (reasoningText) delta.reasoning_content = reasoningText;
                        if (!text && reasoningText) {
                            delta.content = null;
                        }
                        transStream.write(`data: ${JSON.stringify({
                            id: convId,
                            model: finalModelName,
                            object: "chat.completion.chunk",
                            choices: [{ index: 0, delta, finish_reason: null }],
                            created,
                        })}\n\n`);
                    }
                }
                return;
            }
            // ------------------------------------

            const rawResult = _.attempt(() => JSON.parse(event.data));
            if (_.isError(rawResult))
                throw new Error(`流响应无效: ${event.data}`);

            if (rawResult.code)
                throw new APIException(EX.API_REQUEST_FAILED, `[豆包请求失败]: ${rawResult.code}-${rawResult.message}`);
            if (rawResult.event_type == 2003) {
                if (rawResult.conversation_id && !convId) {
                    convId = rawResult.conversation_id;
                }
                flushToolBuffer();
                return;
            }
            if (rawResult.event_type == 2005) {
                if (rawResult.conversation_id && !convId) {
                    convId = rawResult.conversation_id;
                }
                return;
            }
            if (rawResult.event_type != 2001) {
                return;
            }
            const result = _.attempt(() => JSON.parse(rawResult.event_data));
            if (_.isError(result))
                throw new Error(`流响应无效: ${rawResult.event_data}`);
            if (!convId)
                convId = result.conversation_id;
            if (result.is_finish) {
                flushToolBuffer();
                return;
            }
            const message = result.message;
            if (!message || !message.content)
                return;

            const contentStr = typeof message.content === 'string' ? message.content : JSON.stringify(message.content || "");
            if (contentStr.includes("今天的生成次数已经达到上限") || contentStr.includes("生成次数已经达到上限")) {
                throw new APIException(
                    EX.API_REQUEST_FAILED,
                    "RETRY_GENERATION_LIMIT: 今天的生成次数已经达到上限，请换个账号或明天再试。"
                );
            }

            const content = _.attempt(() => JSON.parse(message.content));

            const ctype = message.content_type;
            if (ctype === 2074 && !_.isError(content)) {
                const creations = Array.isArray((content as any).creations) ? (content as any).creations : [];
                if (!imageNoticeSent && creations.length) {
                    const notice = `\n[正在生成图片，检测到 ${creations.length} 张...]\n`;
                    transStream.write(`data: ${JSON.stringify({
                        id: convId,
                        model: MODEL_NAME,
                        object: "chat.completion.chunk",
                        choices: [
                            {
                                index: 0,
                                delta: {role: "assistant", content: notice},
                                finish_reason: null,
                            },
                        ],
                        created,
                    })}\n\n`);
                    imageNoticeSent = true;
                }
                for (const c of creations) {
                    const img = c?.image || {};
                    const key = img?.key as string | undefined;
                    const url = img?.image_preview?.url || img?.image_thumb?.url || img?.image_ori?.url;
                    const ori = img?.image_ori?.url || url;
                    if (key && url && !emittedImageKeys.has(key)) {
                        emittedImageKeys.add(key);
                        const idx = emittedImageKeys.size;
                        const md = `![生成图片${idx}](${url})\n原图地址: ${ori}\n`;
                        transStream.write(`data: ${JSON.stringify({
                            id: convId,
                            model: finalModelName,
                            object: "chat.completion.chunk",
                            choices: [
                                {
                                    index: 0,
                                    delta: {role: "assistant", content: md},
                                    finish_reason: null,
                                },
                            ],
                            created,
                        })}\n\n`);
                    }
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
                completionText += text;
                if (isBuffering) {

                    // 如果开启了 tools 缓存，将文本累加到 toolBuffer 中用于后续解析工具调用 JSON
                    toolBuffer += text;
                } else {
                    transStream.write(`data: ${JSON.stringify({
                        id: convId,
                        model: MODEL_NAME,
                        object: "chat.completion.chunk",
                        choices: [
                            {
                                index: 0,
                                delta: {role: "assistant", content: text},
                                finish_reason: null,
                            },
                        ],
                        created,
                    })}\n\n`);
                }
            }
        } catch (err) {
            logger.error(err);
            !transStream.closed && transStream.end("\n\n");
        }
    });
    stream.on("data", (buffer) => {
        if (buffer.toString().indexOf("�") != -1) {
            temp = Buffer.concat([temp, buffer]);
            return;
        }
        if (temp.length > 0) {
            buffer = Buffer.concat([temp, buffer]);
            temp = Buffer.from('');
        }
        parser.feed(buffer.toString());
    });
    stream.once(
        "error",
        () => !transStream.closed && transStream.end("data: [DONE]\n\n")
    );
    stream.once(
        "close",
        () => !transStream.closed && transStream.end("data: [DONE]\n\n")
    );
    return transStream;
}

export default {
    createCompletion,
    createCompletionStream,
    probeCompletion,
    getTokenLiveStatus,
    tokenSplit,
};
