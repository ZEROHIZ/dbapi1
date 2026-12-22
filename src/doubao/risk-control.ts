/**
 * @file risk-control.ts
 * @description 豆包请求模式标准化、完整 Cookie 合并、风控/人机验证错误识别（710022004 / shark_admin / verify）及 SSE 响应流前置嗅探纯工具模块。
 */

import { PassThrough } from "stream";

export type DoubaoRequestMode = "protocol" | "browser" | "auto";

const RISK_CONTROL_MARKERS = [
    "710022004",
    "shark_admin",
    "verify_scene",
    "doubao_message_web",
    "semantic_reasoning",
    '"type":"verify"',
    '\\"type\\":\\"verify\\"',
    "rate limited",
    "rate_limited",
];

const DEFAULT_PEEK_TIMEOUT_MS = 10000;
const MAX_PEEK_BYTES = 4096;

export interface CookieLike {
    name?: string;
    value?: string;
}

/**
 * 合并浏览器采集的完整 Cookie 与当前账号 token，按名称小写去重并强制以 token 覆盖 sessionid/sessionid_ss
 */
export function buildCookieHeader(token: string, browserCookies?: CookieLike[]): string {
    const map = new Map<string, { name: string; value: string }>();
    for (const cookie of browserCookies || []) {
        const name = String(cookie?.name || "").trim();
        if (!name) continue;
        map.set(name.toLowerCase(), {
            name,
            value: String(cookie?.value ?? ""),
        });
    }
    if (token) {
        map.set("sessionid", { name: "sessionid", value: token });
        map.set("sessionid_ss", { name: "sessionid_ss", value: token });
    }
    return [...map.values()].map((c) => `${c.name}=${c.value}`).join("; ");
}

/**
 * 规范化豆包请求模式配置，无效值回退为 "auto"
 */
export function normalizeDoubaoRequestMode(raw?: any): DoubaoRequestMode {
    const value = String(raw ?? "").trim().toLowerCase();
    if (value === "protocol" || value === "browser" || value === "auto") {
        return value;
    }
    return "auto";
}

/**
 * 判断 HTTP 状态码或响应体/SSE 文本是否命中豆包风控或人机验证拦截
 */
export function isDoubaoRiskControlError(payloadOrText: any, status?: number): boolean {
    if (status === 429) {
        return true;
    }
    if (payloadOrText === undefined || payloadOrText === null) {
        return false;
    }
    let text = "";
    if (typeof payloadOrText === "string") {
        text = payloadOrText;
    } else if (Buffer.isBuffer(payloadOrText)) {
        text = payloadOrText.toString("utf8");
    } else {
        try {
            text = JSON.stringify(payloadOrText);
        } catch {
            text = String(payloadOrText);
        }
    }
    const lower = text.toLowerCase();
    return RISK_CONTROL_MARKERS.some((marker) => lower.includes(marker));
}

function hasDecisiveNonRiskSseEvent(text: string): boolean {
    const normalized = text.replace(/\r\n/g, "\n");
    const lastSep = normalized.lastIndexOf("\n\n");
    if (lastSep === -1) return false;
    const blocks = normalized.slice(0, lastSep).split("\n\n");
    for (const block of blocks) {
        const trimmed = block.trim();
        if (!trimmed) continue;
        if (
            trimmed.includes("SSE_HEARTBEAT") ||
            trimmed.includes("DOWNLINK_CMD") ||
            trimmed.includes("STREAM_ERROR")
        ) {
            continue;
        }
        return true;
    }
    return false;
}

export interface DoubaoRiskControlDetail {
    status?: number;
    errorCode?: string | number;
    errorMsg?: string;
    from?: string;
    type?: string;
    subtype?: string;
    verifyScene?: string;
    logId?: string;
    rawSnippet?: string;
}

function payloadToString(payloadOrText: any): string {
    if (payloadOrText === undefined || payloadOrText === null) return "";
    if (typeof payloadOrText === "string") return payloadOrText;
    if (Buffer.isBuffer(payloadOrText)) return payloadOrText.toString("utf8");
    try {
        return JSON.stringify(payloadOrText);
    } catch {
        return String(payloadOrText);
    }
}

function extractRiskJsonObject(payloadOrText: any, rawText: string): any | null {
    if (payloadOrText && typeof payloadOrText === "object" && !Buffer.isBuffer(payloadOrText)) {
        return payloadOrText;
    }
    const trimmed = rawText.trim();
    if (!trimmed) return null;
    try {
        return JSON.parse(trimmed);
    } catch {
        // SSE text: scan data lines for risk-control payload
    }
    const lines = rawText.split(/\r?\n/);
    for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const jsonStr = line.slice(5).trim();
        if (!jsonStr) continue;
        if (!isDoubaoRiskControlError(jsonStr)) continue;
        try {
            return JSON.parse(jsonStr);
        } catch {
            // continue
        }
    }
    return null;
}

/**
 * 解析风控响应或 SSE 错误块中的结构化明细（含 extra.decision 嵌套字段）
 */
export function parseDoubaoRiskControlDetail(
    payloadOrText: any,
    status?: number
): DoubaoRiskControlDetail | null {
    if (!isDoubaoRiskControlError(payloadOrText, status)) {
        return null;
    }
    const rawText = payloadToString(payloadOrText);
    const detail: DoubaoRiskControlDetail = {
        status,
        rawSnippet: rawText ? rawText.replace(/\s+/g, " ").trim().slice(0, 240) : undefined,
    };

    const obj = extractRiskJsonObject(payloadOrText, rawText);
    if (obj && typeof obj === "object") {
        detail.errorCode = obj.error_code ?? obj.code;
        detail.errorMsg = obj.error_msg ?? obj.message ?? obj.msg;
        const rawDecision = obj?.extra?.decision;
        if (rawDecision) {
            let decision: any = rawDecision;
            if (typeof rawDecision === "string") {
                try {
                    decision = JSON.parse(rawDecision);
                } catch {
                    decision = null;
                }
            }
            if (decision && typeof decision === "object") {
                if (decision.from) detail.from = String(decision.from);
                if (decision.type) detail.type = String(decision.type);
                if (decision.subtype) detail.subtype = String(decision.subtype);
                if (decision.verify_scene) detail.verifyScene = String(decision.verify_scene);
                if (decision.log_id) detail.logId = String(decision.log_id);
            }
        }
    }
    return detail;
}

/**
 * 将结构化风控详情格式化为单行可读诊断日志
 */
export function formatRiskControlDetail(detail: DoubaoRiskControlDetail | null | undefined): string {
    if (!detail) return "";
    const parts: string[] = [];
    if (detail.errorCode !== undefined && detail.errorCode !== "") parts.push(`code=${detail.errorCode}`);
    if (detail.errorMsg) parts.push(`msg="${detail.errorMsg}"`);
    if (detail.from) parts.push(`from=${detail.from}`);
    if (detail.type) parts.push(`type=${detail.type}`);
    if (detail.subtype) parts.push(`subtype=${detail.subtype}`);
    if (detail.verifyScene) parts.push(`scene=${detail.verifyScene}`);
    if (detail.logId) parts.push(`log_id=${detail.logId}`);
    if (parts.length > 0) return parts.join(" ");
    if (detail.status === 429) return "HTTP 429";
    return detail.rawSnippet || "risk control detected";
}

export interface StreamPeekResult {
    isRiskControl: boolean;
    reason?: string;
    detail?: DoubaoRiskControlDetail;
    elapsedMs?: number;
    replayStream: PassThrough;
}

/**
 * 在不丢失字节的前提下嗅探上游响应流头部，识别是否命中风控事件；若未命中则返回完整重放流
 */
export async function peekStreamForRiskControl(
    rawStream: NodeJS.ReadableStream,
    _contentType: string,
    status: number,
    peekTimeoutMs: number = DEFAULT_PEEK_TIMEOUT_MS
): Promise<StreamPeekResult> {
    const startAt = Date.now();
    if (status === 429) {
        if (typeof (rawStream as any)?.destroy === "function") {
            (rawStream as any).destroy();
        }
        const detail = parseDoubaoRiskControlDetail("", status) || { status };
        return {
            isRiskControl: true,
            reason: formatRiskControlDetail(detail) || "HTTP 429",
            detail,
            elapsedMs: Date.now() - startAt,
            replayStream: new PassThrough(),
        };
    }

    return new Promise<StreamPeekResult>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let settled = false;
        let timer: NodeJS.Timeout | null = null;

        const clearTimer = () => {
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
        };

        const detach = () => {
            clearTimer();
            rawStream.removeListener("data", onData);
            rawStream.removeListener("end", onEnd);
            rawStream.removeListener("close", onClose);
            rawStream.removeListener("error", onError);
        };

        const finishAsNormal = (ended: boolean) => {
            if (settled) return;
            settled = true;
            detach();
            const replayStream = new PassThrough();
            for (const c of chunks) {
                replayStream.write(c);
            }
            if (ended) {
                replayStream.end();
            } else {
                rawStream.on("error", (streamErr) => {
                    replayStream.destroy(streamErr);
                });
                rawStream.pipe(replayStream);
            }
            resolve({
                isRiskControl: false,
                elapsedMs: Date.now() - startAt,
                replayStream,
            });
        };

        const finishAsRisk = (text: string) => {
            if (settled) return;
            settled = true;
            detach();
            if (typeof (rawStream as any)?.destroy === "function") {
                (rawStream as any).destroy();
            }
            const detail = parseDoubaoRiskControlDetail(text, status) || undefined;
            resolve({
                isRiskControl: true,
                reason: formatRiskControlDetail(detail) || "SSE/body risk control detected",
                detail,
                elapsedMs: Date.now() - startAt,
                replayStream: new PassThrough(),
            });
        };

        const onData = (chunk: Buffer | string) => {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
            chunks.push(buf);
            totalBytes += buf.length;
            const text = Buffer.concat(chunks).toString("utf8");

            if (isDoubaoRiskControlError(text)) {
                finishAsRisk(text);
                return;
            }
            if (hasDecisiveNonRiskSseEvent(text) || totalBytes > MAX_PEEK_BYTES) {
                finishAsNormal(false);
            }
        };

        const onEnd = () => {
            if (settled) return;
            const text = Buffer.concat(chunks).toString("utf8");
            if (isDoubaoRiskControlError(text)) {
                finishAsRisk(text);
            } else {
                finishAsNormal(true);
            }
        };

        const onClose = () => {
            onEnd();
        };

        const onError = (err: any) => {
            if (settled) return;
            settled = true;
            detach();
            reject(err);
        };

        timer = setTimeout(() => {
            finishAsNormal(false);
        }, Math.max(100, peekTimeoutMs));
        if (typeof timer.unref === "function") {
            timer.unref();
        }

        rawStream.on("data", onData);
        rawStream.on("end", onEnd);
        rawStream.on("close", onClose);
        rawStream.on("error", onError);
    });
}
