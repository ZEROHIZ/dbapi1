/**
 * @file chat-prepare.ts
 * @description 豆包对话消息预处理纯函数模块（零别名依赖，便于单元测试直接导入）：
 * 1. extractRefFileUrls：无状态多轮请求扫描全部消息提取附件 URL 并保序去重；续接已有会话仅扫描最后一条消息。
 * 2. messagesPrepare：拼装 system/user/assistant 上下文（含 tools 引导提示词与附件提示），带图请求保留完整上下文与 system 提示词，仅剥离大段 Base64 噪声。
 */

import { randomUUID } from "node:crypto";

export const TOOL_CALL_START = "<<<tool_call>>>";
export const TOOL_CALL_END = "<<<end_tool_call>>>";

const ATTACHMENT_TYPES = new Set(["file", "image_url", "input_image", "image"]);

function isUrl(value: unknown): value is string {
    return typeof value === "string" && /^(http|https)/.test(value);
}

function isBase64(value: unknown): value is string {
    return typeof value === "string" && /^[a-zA-Z0-9/+]+(=?)+$/.test(value);
}

function isBase64Data(value: unknown): value is string {
    return typeof value === "string" && /^data:/.test(value);
}

/**
 * 掩码字符串中的 Base64 数据，防止日志过长。支持 data:URI 格式。
 */
export function maskBase64InString(s: string): string {
    if (!s) return s;
    try {
        let t = s;
        t = t.replace(/data:[^;]+;base64,[A-Za-z0-9+/=]+/g, (m) => {
            return `data:...;base64,[OMITTED,len=${m.length}]`;
        });
        t = t.replace(/[A-Za-z0-9+/=]{500,}/g, (m) => `[[OMITTED_BASE64 len=${m.length}]]`);
        return t;
    } catch {
        return s;
    }
}

/**
 * 将 OpenAI 的 tools 格式转换为提示词，并注入到 system prompt 中。
 */
export function buildToolSystemPrompt(tools: any[]): string {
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

function stripBase64Noise(text: string): string {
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
        dataUriPattern.lastIndex = start;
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
}

/**
 * 从消息中提取引用的文件/图片 URL。
 *
 * @param messages 聊天消息列表
 * @param isRefConv 是否续接服务端已有会话；为 false（无状态 OpenAI 请求）时扫描全部消息并去重
 */
export function extractRefFileUrls(messages: any[], isRefConv = false): string[] {
    const urls: string[] = [];
    const seen = new Set<string>();
    if (!Array.isArray(messages) || !messages.length) return urls;

    const targetMessages = isRefConv ? [messages[messages.length - 1]] : messages;

    const pushUrl = (u: string | null) => {
        if (u && !seen.has(u)) {
            seen.add(u);
            urls.push(u);
        }
    };

    const normalizeCandidate = (maybe: any): string | null => {
        if (!maybe || typeof maybe !== "string") return null;
        if (isBase64Data(maybe)) return maybe;
        if (isBase64(maybe) && maybe.length > 500) {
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
            } catch {
                // ignore malformed base64
            }
        }
        return isUrl(maybe) ? maybe : null;
    };

    targetMessages.forEach((msg: any) => {
        if (!msg || !Array.isArray(msg.content)) return;
        msg.content.forEach((v: any) => {
            if (typeof v === "string") {
                pushUrl(normalizeCandidate(v));
                return;
            }
            if (!v || typeof v !== "object") return;
            const type = v["type"];
            if (type === "file" && v["file_url"] && typeof v["file_url"] === "object" && typeof v["file_url"]["url"] === "string") {
                pushUrl(normalizeCandidate(v["file_url"]["url"]));
                return;
            }
            if (type === "image_url" || type === "input_image" || type === "image") {
                const raw = v["image_url"] && typeof v["image_url"] === "object"
                    ? v["image_url"]["url"]
                    : v["image_url"];
                if (typeof raw === "string") {
                    pushUrl(normalizeCandidate(raw));
                }
            }
        });
    });

    return urls;
}

export interface PrepareOptions {
    logger?: {
        info: (msg: string) => void;
        warn: (msg: string) => void;
    };
}

/**
 * 豆包对话消息预处理：
 * 保留完整的 system 提示词与多轮对话文本（即便包含图片附件也绝不丢弃），仅剥离大段 Base64 噪声。
 */
export function messagesPrepare(
    messages: any[],
    refs: any[],
    isRefConv = false,
    tools?: any[],
    options: PrepareOptions = {},
) {
    const log = options.logger;

    let workingMessages = Array.isArray(messages) ? [...messages] : [];
    if (tools && tools.length > 0) {
        const toolPrompt = buildToolSystemPrompt(tools);
        if (toolPrompt) {
            workingMessages = [{ role: "system", content: toolPrompt }, ...workingMessages];
            log?.info("[工具调用] 已注入 tools 系统提示词到 system prompt");
        }
    }

    workingMessages = workingMessages.map((msg: any) => {
        if (msg.role === "tool") {
            return {
                role: "user",
                content: `[工具调用返回] 调用了函数 "${msg.name || "未知"}" 的结果如下:\n${msg.content}`,
            };
        }
        return msg;
    });

    let content: string;
    if (isRefConv || workingMessages.length < 2) {
        content = workingMessages.reduce((acc, message) => {
            if (Array.isArray(message.content)) {
                return message.content.reduce((_acc: string, v: any) => {
                    if (!v || typeof v !== "object" || v["type"] !== "text") return _acc;
                    return _acc + (v["text"] || "") + "\n";
                }, acc);
            }
            return acc + `${message.content}\n`;
        }, "");
        log?.info("\n构建的 Prompt 内容:\n" + maskBase64InString(content));
    } else {
        const hasFileOrImage =
            refs.length > 0 ||
            workingMessages.some(
                (msg) =>
                    Array.isArray(msg?.content) &&
                    msg.content.some(
                        (v: any) =>
                            typeof v === "object" &&
                            v !== null &&
                            ATTACHMENT_TYPES.has(v["type"])
                    )
            );
        if (hasFileOrImage) {
            const newFileMessage = {
                content: "已自动检测并上传对话中的文件/图片，请结合附件内容进行回答。",
                role: "system",
            };
            workingMessages.splice(workingMessages.length - 1, 0, newFileMessage);
            log?.info("已注入文件/图片引导 system prompt");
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
                    if (trimmed.length > 300 && isBase64(trimmed)) return false;
                    return true;
                })
                .join("\n");
            return t;
        };

        content = workingMessages
            .reduce((acc, message) => {
                const role = String(message.role || "user")
                    .replace("system", "<|im_start|>system")
                    .replace("assistant", "<|im_start|>assistant")
                    .replace("user", "<|im_start|>user");
                if (Array.isArray(message.content)) {
                    return message.content.reduce((_acc: string, v: any) => {
                        if (!v || typeof v !== "object" || v["type"] !== "text") return _acc;
                        const textPart = cleanTextContent(v["text"] || "");
                        return _acc + (`${role}\n` + textPart) + "\n";
                    }, acc);
                }
                const textPart = cleanTextContent(message.content || "");
                return (acc + `${role}\n${textPart}\n`) + "<|im_end|>\n";
            }, "")
            .replace(/\!\[.+\]\(.+\)/g, "")
            .replace(/\/mnt\/data\/.+/g, "");
        log?.info("\n最终 Prompt 预览:\n" + (content.length > 2000 ? content.slice(0, 2000) + `...[+${content.length - 2000} 字符]` : content));
    }

    const safeRefs = Array.isArray(refs) ? refs.filter(Boolean) : [];
    const fileRefs = safeRefs.filter((ref: any) => !(ref && (ref.width || ref.height)));
    const rawImageRefs = safeRefs.filter((ref: any) => ref && (ref.width || ref.height));
    const imageRefs = rawImageRefs.filter((ref: any) => {
        const key = ref?.file_url?.url || "";
        return typeof key === "string" && /^tos-cn-i-/.test(key);
    });
    if (rawImageRefs.length !== imageRefs.length) {
        log?.warn(`[附件管理] 跳过了 ${rawImageRefs.length - imageRefs.length} 张不支持的图片引用`);
    }
    const attachments = imageRefs.map((ref: any) => ({
        type: "vlm_image",
        identifier: randomUUID(),
        name: ref.name || (ref.file_url?.url?.split("/").pop() || `image.${ref.ext || "png"}`),
        key: ref.file_url?.url,
        file_review_state: 3,
        file_parse_state: 3,
        option: { width: ref.width || 1, height: ref.height || 1 },
    }));

    log?.info(`[附件管理] 数量=${attachments.length}`);

    const hasImages = attachments.length > 0;
    const finalContent = stripBase64Noise(content);
    const contentPreview = finalContent.length > 500 ? finalContent.slice(0, 500) + "..." : finalContent;
    log?.info(`[最终内容] hasImages=${hasImages}, 长度=${finalContent.length}, 预览: ${contentPreview}`);
    log?.info(`处理完成: 文件数=${fileRefs.length}, 图片数=${imageRefs.length}`);

    const result = [
        {
            content: JSON.stringify({ text: finalContent }),
            content_type: 2001,
            attachments,
            references: [],
        },
    ];
    log?.info("[messagesPrepare] 构建的消息结构 (已掩码 Base64): " + JSON.stringify(result).substring(0, 500));
    return result;
}

