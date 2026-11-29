/**
 * @file client.ts
 * @description 豆包上游 HTTP 公共客户端，统一管理请求指纹、默认版本常量、Cookie 构造、会话清理及基础校验逻辑。
 */

import crypto from "crypto";
import _ from "lodash";
import axios, { AxiosRequestConfig, AxiosResponse } from "axios";

import APIException from "@/lib/exceptions/APIException.ts";
import EX from "@/api/consts/exceptions.ts";
import logger from "@/lib/logger.ts";
import util from "@/lib/util.ts";
import { logRequest } from "@/lib/debug-logger.ts";

export const DOUBAO_ASSISTANT_ID = "497858";
export const DOUBAO_BOT_ID = "7338286299411103781";
export const DOUBAO_VERSION_CODE = "20800";
export const DOUBAO_PC_VERSION = "3.47.4";
export const DOUBAO_DEFAULT_FP = "verify_mo74hegl_65XSbmNq_VzEk_4xVN_82vA_eSxvgTxd2Jbb";

export const DOUBAO_FAKE_HEADERS = {
    Accept: "*/*",
    "Accept-Encoding": "gzip, deflate, br, zstd",
    "Accept-language": "zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7",
    "Cache-control": "no-cache",
    "Last-event-id": "undefined",
    Origin: "https://www.doubao.com",
    Pragma: "no-cache",
    Priority: "u=1, i",
    Referer: "https://www.doubao.com",
    "Sec-Ch-Ua": '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
    "Sec-Ch-Ua-Mobile": "?0",
    "Sec-Ch-Ua-Platform": '"Windows"',
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "same-origin",
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
};

export interface AccountContext {
    token: string;
    deviceId: string;
    webId: string;
    userId: string;
}

export function normalizeAccount(account: string | any): AccountContext {
    if (typeof account === "string") {
        return {
            token: account,
            deviceId: `7${util.generateRandomString({ length: 18, charset: "numeric" })}`,
            webId: `7${util.generateRandomString({ length: 18, charset: "numeric" })}`,
            userId: util.uuid(false),
        };
    }
    return {
        token: account.token,
        deviceId: account.deviceId || `7${util.generateRandomString({ length: 18, charset: "numeric" })}`,
        webId: account.webId || `7${util.generateRandomString({ length: 18, charset: "numeric" })}`,
        userId: account.userId || util.uuid(false),
    };
}

export async function acquireToken(refreshToken: string): Promise<string> {
    return refreshToken;
}

export function generateFakeMsToken() {
    return crypto
        .randomBytes(96)
        .toString("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=/g, "");
}

export function generateFakeABogus() {
    return `mf-${util.generateRandomString({ length: 34 })}-${util.generateRandomString({ length: 6 })}`;
}

export function generateCookie(refreshToken: string) {
    return [
        `sessionid=${refreshToken}`,
        `sessionid_ss=${refreshToken}`,
    ].join("; ");
}

export function checkDoubaoResult(result: AxiosResponse) {
    if (!result.data) return null;
    const { code, msg, data } = result.data;
    if (!_.isFinite(code)) return result.data;
    if (code === 0) return data;
    throw new APIException(EX.API_REQUEST_FAILED, `[请求doubao失败]: ${msg || "未知错误"}`);
}

export async function doubaoRequest(
    method: string,
    uri: string,
    context: AccountContext,
    options: AxiosRequestConfig = {},
    logTag: string = "Doubao Request"
) {
    const token = await acquireToken(context.token);
    const requestConfig: AxiosRequestConfig = {
        method,
        url: `https://www.doubao.com${uri}`,
        params: {
            aid: DOUBAO_ASSISTANT_ID,
            device_id: context.deviceId,
            device_platform: "web",
            doubao_device_platform: "web",
            doubao_pc_version: DOUBAO_PC_VERSION,
            language: "zh",
            os: "windows",
            pc_version: DOUBAO_PC_VERSION,
            pkg_type: "release_version",
            real_aid: DOUBAO_ASSISTANT_ID,
            region: "CN",
            samantha_web: 1,
            sys_region: "CN",
            tea_uuid: context.webId,
            tz_name: "Asia/Shanghai",
            "use-olympus-account": 1,
            version_code: DOUBAO_VERSION_CODE,
            web_id: context.webId,
            web_platform: "browser",
            web_tab_id: util.uuid(),
            ...(options.params || {}),
        },
        headers: {
            ...DOUBAO_FAKE_HEADERS,
            Cookie: generateCookie(token),
            "X-Flow-Trace": `04-${util.uuid()}-${util.uuid().substring(0, 16)}-01`,
            ...(options.headers || {}),
        },
        timeout: 15000,
        validateStatus: () => true,
        ..._.omit(options, "params", "headers"),
    };

    logger.info(`[${logTag}] DeviceID: ${context.deviceId} | WebID: ${context.webId}`);
    logRequest(
        requestConfig.method || method,
        requestConfig.url || uri,
        requestConfig.params,
        requestConfig.headers,
        requestConfig.data
    );

    const response = await axios.request(requestConfig);
    if (options.responseType === "stream") {
        return response;
    }
    return checkDoubaoResult(response);
}

export async function removeConversation(convId: string, context: AccountContext, logTag: string = "Doubao") {
    if (!convId || convId === "0") {
        logger.warn(`[${logTag}] 会话 ID 为空，跳过删除逻辑。`);
        return;
    }
    try {
        await doubaoRequest(
            "POST",
            "/samantha/thread/delete",
            context,
            {
                data: {
                    conversation_id: convId,
                },
                params: {
                    msToken: generateFakeMsToken(),
                    a_bogus: generateFakeABogus(),
                },
                headers: {
                    Referer: `https://www.doubao.com/chat/${convId}`,
                    "Agw-js-conv": "str",
                    "Sec-Ch-Ua": '"Not;A=Brand";v="99", "Google Chrome";v="139", "Chromium";v="139"',
                },
            },
            logTag
        );
        logger.success(`[${logTag}] 会话 ${convId} 删除成功`);
    } catch (err) {
        logger.error(`[${logTag}] 删除会话 ${convId} 失败:`, err);
    }
}

export function tokenSplit(authorization: string) {
    return authorization.replace(/^Bearer\s+/i, "").split(",");
}

export async function getTokenLiveStatus(refreshToken: string) {
    const context = normalizeAccount(refreshToken);
    const result = await doubaoRequest(
        "POST",
        "/passport/account/info/v2",
        context,
        {
            params: {
                account_sdk_source: "web",
            },
        },
        "Doubao AuthCheck"
    );
    try {
        return !!(result && (result as any).user_id);
    } catch {
        return false;
    }
}

