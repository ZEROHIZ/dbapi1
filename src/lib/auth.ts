/**
 * @file auth.ts
 * @description 统一 API 鉴权、随机 API Key 生成与凭证解析纯逻辑模块，支持多 API Key 账号池模式与显式/兼容直传 sessionid 模式。
 */

import crypto from "crypto";

export interface ApiAuthConfig {
    apiKeys: string[];
    adminPassword?: string;
    allowDirectSession: boolean;
}

export type ApiAuthResult =
    | { ok: true; mode: "pooled" }
    | { ok: true; mode: "direct"; tokens: string[] }
    | { ok: false; statusCode: 401 | 403; message: string };

/**
 * 生成指定前缀的随机 API Key（默认 sk- + 48 位十六进制随机串）
 */
export function generateApiKey(prefix = "sk-"): string {
    return `${prefix}${crypto.randomBytes(24).toString("hex")}`;
}

/**
 * 解析逗号或换行分隔的 API Key 列表
 */
export function parseKeyList(raw?: string | string[]): string[] {
    if (!raw) return [];
    const items = Array.isArray(raw) ? raw : String(raw).split(/[,，\r\n]+/);
    return [...new Set(items.map((item) => item.trim()).filter((item) => item.length > 0))];
}

function splitDirectTokens(raw: string): string[] {
    return raw
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
}

/**
 * 根据全局配置解析并验证 Authorization 请求头
 */
export function resolveApiAuthPure(authHeader: string, config: ApiAuthConfig): ApiAuthResult {
    const rawToken = (authHeader || "").replace(/^Bearer\s+/i, "").trim();
    const apiKeys = parseKeyList(config.apiKeys);
    const adminPassword = (config.adminPassword || "").trim();
    const validKeys = new Set(apiKeys);
    if (adminPassword) {
        validKeys.add(adminPassword);
    }

    if (apiKeys.length > 0) {
        if (rawToken && validKeys.has(rawToken)) {
            return { ok: true, mode: "pooled" };
        }
        if (rawToken.startsWith("direct:")) {
            if (!config.allowDirectSession) {
                return { ok: false, statusCode: 403, message: "Forbidden: Direct sessionid passthrough is disabled" };
            }
            const tokens = splitDirectTokens(rawToken.slice("direct:".length));
            if (tokens.length === 0) {
                return { ok: false, statusCode: 401, message: "Unauthorized: Missing direct sessionid token" };
            }
            return { ok: true, mode: "direct", tokens };
        }
        return { ok: false, statusCode: 401, message: "Unauthorized: Invalid or missing API Key" };
    }

    // 兼容模式（未配置 API_KEYS）：短 token、pooled、sk-* 或管理密码走账号池；其余长字符串视为直传 sessionid
    if (
        !rawToken ||
        rawToken.includes("pooled") ||
        rawToken.length < 20 ||
        rawToken.startsWith("sk-") ||
        (adminPassword && rawToken === adminPassword)
    ) {
        return { ok: true, mode: "pooled" };
    }

    if (!config.allowDirectSession) {
        return { ok: false, statusCode: 403, message: "Forbidden: Direct sessionid passthrough is disabled" };
    }

    const tokenPayload = rawToken.startsWith("direct:") ? rawToken.slice("direct:".length) : rawToken;
    const tokens = splitDirectTokens(tokenPayload);
    if (tokens.length === 0) {
        return { ok: false, statusCode: 401, message: "Unauthorized: Missing sessionid token" };
    }
    return { ok: true, mode: "direct", tokens };
}

