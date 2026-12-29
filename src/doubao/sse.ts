/**
 * @file sse.ts
 * @description 豆包新版 SSE（/chat/completion）事件流纯函数解析器，提供会话 ID 提取、上限提示检测、旧版 2074 (creation_block) 与新版 10084 (rich_media_layout_block) 无水印原图去重提取及统一事件解包（无消息错误事件原样透出事件名与 JSON 片段，避免误导性文案）。
 */

import _ from "lodash";

export interface ParsedNewSseEvent {
    ignore?: boolean;
    error?: { code?: string | number; message: string };
    convId?: string;
    sectionId?: string;
    text?: string;
    reasoningText?: string;
    brief?: string;
    imageUrls: string[];
    placeholderModel?: string;
    reqKey?: string;
    isEnd?: boolean;
}

/**
 * 从原始 SSE 文本片段中提取 conversation_id
 */
export function extractConversationId(raw: string): string {
    if (!raw) return "";
    const match = raw.match(/\\?"conversation_id\\?":\\?"(\d+)\\?"/);
    return match?.[1] || "";
}

/**
 * 判断文本是否命中豆包每日生成次数上限提示
 */
export function isGenerationLimitText(text?: string): boolean {
    if (!text) return false;
    return text.includes("今天的生成次数已经达到上限") || text.includes("生成次数已经达到上限");
}

/**
 * 从 creations 数组中按 key 去重提取无水印图片地址
 */
export function extractImageUrlsFromCreations(
    payload: any,
    emittedImageKeys: Set<string>,
    onMeta?: (meta: { placeholderModel?: string }) => void
): string[] {
    const imageUrls: string[] = [];
    if (!payload || !Array.isArray(payload.creations)) {
        return imageUrls;
    }
    for (const creation of payload.creations) {
        const img = creation?.image || {};
        const placeholderModel = img?.placeholder?.description;
        if (placeholderModel && onMeta) {
            onMeta({ placeholderModel: String(placeholderModel) });
        }
        const key = img?.key as string | undefined;
        // 优先使用 image_ori_raw (原图无水印)，依次降级
        const finalUrl =
            img?.image_ori_raw?.url ||
            img?.image_ori?.url ||
            img?.image_preview?.url ||
            img?.image_thumb?.url;
        if (key && finalUrl && !emittedImageKeys.has(key)) {
            emittedImageKeys.add(key);
            imageUrls.push(finalUrl);
        }
    }
    return imageUrls;
}

/**
 * 从 rich_media_layout_block (block_type: 10084) 中提取无水印原图地址并按 key 去重
 */
export function extractImageUrlsFromRichMedia(
    richMediaBlock: any,
    emittedImageKeys: Set<string>,
    onMeta?: (meta: { placeholderModel?: string }) => void
): string[] {
    if (!richMediaBlock || !Array.isArray(richMediaBlock.media)) {
        return [];
    }
    const creations = richMediaBlock.media
        .map((item: any) => item?.creation)
        .filter(Boolean);
    return extractImageUrlsFromCreations({ creations }, emittedImageKeys, onMeta);
}

/**
 * 解析豆包新版 /chat/completion SSE 事件；若非新版事件名则返回 null 交由旧版协议分支处理
 */
export function parseNewSseEvent(
    eventName: string | undefined,
    rawResult: any,
    emittedImageKeys: Set<string> = new Set<string>()
): ParsedNewSseEvent | null {
    if (eventName === "SSE_HEARTBEAT" || eventName === "DOWNLINK_CMD" || eventName === "STREAM_TIMEOUT_CONTROL") {
        return { ignore: true, imageUrls: [] };
    }

    const errCode = rawResult?.error_code || rawResult?.code;
    const errMsg = rawResult?.error_msg || rawResult?.message || rawResult?.msg;
    if (eventName === "STREAM_ERROR" || (errCode && errCode !== 0)) {
        if (errMsg) {
            const extra = rawResult && typeof rawResult === "object"
                ? _.omit(rawResult, ["error_code", "error_msg", "code", "message", "msg"])
                : {};
            const extraSuffix = Object.keys(extra).length > 0 ? ` | detail=${JSON.stringify(extra)}` : "";
            return {
                error: {
                    code: errCode,
                    message: `${errCode || ""}-${errMsg}${extraSuffix}`,
                },
                imageUrls: [],
            };
        }
        const rawPreview = (() => {
            try {
                return JSON.stringify(rawResult ?? null).slice(0, 240);
            } catch {
                return String(rawResult ?? "");
            }
        })();
        return {
            error: {
                code: errCode,
                message: `${eventName || "SSE_ERR"}(code=${errCode ?? "none"}) raw=${rawPreview}`,
            },
            imageUrls: [],
        };
    }

    if (eventName === "SSE_ACK") {
        return {
            convId: rawResult?.ack_client_meta?.conversation_id || "",
            sectionId: rawResult?.ack_client_meta?.section_id || "",
            imageUrls: [],
        };
    }

    if (eventName === "FULL_MSG_NOTIFY") {
        return {
            convId: rawResult?.message?.conversation_id || "",
            sectionId: rawResult?.message?.section_id || "",
            imageUrls: [],
        };
    }

    if (eventName === "STREAM_MSG_NOTIFY") {
        return {
            convId: rawResult?.meta?.conversation_id || "",
            sectionId: rawResult?.meta?.section_id || "",
            imageUrls: [],
        };
    }

    if (eventName === "SSE_REPLY_END") {
        return {
            imageUrls: [],
            isEnd: rawResult?.end_type === 3,
        };
    }

    if (eventName === "CHUNK_DELTA") {
        return {
            text: typeof rawResult?.text === "string" ? rawResult.text : "",
            imageUrls: [],
        };
    }

    if (eventName === "STREAM_CHUNK") {
        let text = "";
        let reasoningText = "";
        let brief = "";
        let placeholderModel = "";
        let reqKey = "";
        const imageUrls: string[] = [];

        if (Array.isArray(rawResult?.patch_op)) {
            for (const op of rawResult.patch_op) {
                const val = op?.patch_value;
                if (!val) continue;

                if (Array.isArray(val.content_block)) {
                    for (const block of val.content_block) {
                        const blockType = block?.block_type;
                        if (blockType === 2074) {
                            const creationsPayload = block?.content?.creation_block || block?.content;
                            imageUrls.push(
                                ...extractImageUrlsFromCreations(creationsPayload, emittedImageKeys, (meta) => {
                                    if (meta.placeholderModel) placeholderModel = meta.placeholderModel;
                                })
                            );
                        } else if (blockType === 10084) {
                            const richMediaBlock = block?.content?.rich_media_layout_block || block?.content;
                            imageUrls.push(
                                ...extractImageUrlsFromRichMedia(richMediaBlock, emittedImageKeys, (meta) => {
                                    if (meta.placeholderModel) placeholderModel = meta.placeholderModel;
                                })
                            );
                        } else {
                            const chunkText = block?.content?.text_block?.text;
                            if (typeof chunkText === "string" && chunkText) {
                                if (block?.parent_id) {
                                    reasoningText += chunkText;
                                } else {
                                    text += chunkText;
                                }
                            }
                        }
                    }
                }

                if (typeof val?.ext?.brief === "string" && val.ext.brief) {
                    brief = val.ext.brief;
                }

                const toolListRaw = val?.ext?.ai_creation_tool_list;
                if (typeof toolListRaw === "string" && toolListRaw) {
                    const toolList = _.attempt(() => JSON.parse(toolListRaw));
                    if (!_.isError(toolList) && Array.isArray(toolList)) {
                        for (const item of toolList) {
                            if (item?.req_key) {
                                reqKey = String(item.req_key);
                            }
                        }
                    }
                }

                const fullContentRaw = val?.ext?.creation_full_content;
                if (typeof fullContentRaw === "string" && fullContentRaw) {
                    const fullBlocks = _.attempt(() => JSON.parse(fullContentRaw));
                    if (!_.isError(fullBlocks) && Array.isArray(fullBlocks)) {
                        for (const entry of fullBlocks) {
                            const blockInfo = entry?.BlockInfo;
                            if (blockInfo?.BlockType === 2074) {
                                const creationsPayload =
                                    blockInfo?.BlockContent?.content?.creation_block || blockInfo?.BlockContent?.content;
                                imageUrls.push(
                                    ...extractImageUrlsFromCreations(creationsPayload, emittedImageKeys, (meta) => {
                                        if (!placeholderModel && meta.placeholderModel) {
                                            placeholderModel = meta.placeholderModel;
                                        }
                                    })
                                );
                            } else if (blockInfo?.BlockType === 10084) {
                                const richMediaBlock =
                                    blockInfo?.BlockContent?.content?.rich_media_layout_block || blockInfo?.BlockContent?.content;
                                imageUrls.push(
                                    ...extractImageUrlsFromRichMedia(richMediaBlock, emittedImageKeys, (meta) => {
                                        if (!placeholderModel && meta.placeholderModel) {
                                            placeholderModel = meta.placeholderModel;
                                        }
                                    })
                                );
                            }
                        }
                    }
                }
            }
        }

        return {
            text,
            reasoningText: reasoningText || undefined,
            brief: brief || undefined,
            imageUrls,
            placeholderModel: placeholderModel || undefined,
            reqKey: reqKey || undefined,
        };
    }

    return null;
}

