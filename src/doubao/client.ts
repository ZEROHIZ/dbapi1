/**
 * @file client.ts
 * @description 豆包上游 HTTP 公共客户端，统一管理请求指纹、协议层干净 sessionid-only 请求、三档请求模式（protocol / browser / auto）、forceBrowserMode 路由、主动会话预热（warmupDoubaoSession，支持 /alice/user/config/pull）、删除会话优先复用活跃浏览器/扩展连接及异常自动切换浏览器/扩展上下文重试。
 */

import crypto from "crypto";
import _ from "lodash";
import axios, { AxiosRequestConfig, AxiosResponse } from "axios";

import APIException from "@/lib/exceptions/APIException.ts";
import EX from "@/api/consts/exceptions.ts";
import logger from "@/lib/logger.ts";
import util from "@/lib/util.ts";
import { logRequest } from "@/lib/debug-logger.ts";
import AccountManager, {
    BrowserCookieSnapshot,
    BrowserStorageSnapshot,
} from "@/lib/account-manager.ts";
import {
    buildCookieHeader,
    formatRiskControlDetail,
    isDoubaoRiskControlError,
    normalizeDoubaoRequestMode,
    parseDoubaoRiskControlDetail,
    peekStreamForRiskControl,
    refreshDoubaoReplayFields,
} from "@/doubao/risk-control.ts";
import { doubaoBrowserService } from "@/doubao/browser-service.ts";

export { buildCookieHeader };

export const DOUBAO_ASSISTANT_ID = "497858";
export const DOUBAO_BOT_ID = "7338286299411103781";
export const DOUBAO_VERSION_CODE = "20800";
export const DOUBAO_PC_VERSION = "3.51.5";
export const DOUBAO_DEFAULT_FP = "verify_mo74hegl_65XSbmNq_VzEk_4xVN_82vA_eSxvgTxd2Jbb";

export const DOUBAO_FAKE_HEADERS = {
    Accept: "*/*",
    "Accept-Encoding": "gzip, deflate, br, zstd",
    "Accept-language": "zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7",
    "Cache-control": "no-cache",
    "Content-Type": "application/json",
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
    accountId?: string;
    sourceBrowserAccountId?: string;
    browserCookies?: BrowserCookieSnapshot[];
    browserStorageState?: BrowserStorageSnapshot;
    browserFingerprintSeed?: string;
    browserProfileId?: string;
    browserUserDataDir?: string;
    msToken?: string;
    fp?: string;
    userAgent?: string;
    browserExecutablePath?: string;
}

export type DoubaoRequestOptions = AxiosRequestConfig & {
    skipBrowserMode?: boolean;
    forceBrowserMode?: boolean;
};

function extractCookieValue(cookies: BrowserCookieSnapshot[] | undefined, name: string): string {
    if (!Array.isArray(cookies)) return "";
    const target = name.toLowerCase();
    const found = cookies.find((c) => String(c?.name || "").toLowerCase() === target);
    return found?.value ? String(found.value).trim() : "";
}

export function normalizeAccount(account: string | any): AccountContext {
    const resolved = AccountManager.getResolvedBrowserAuth(account);
    const browserCookies = resolved.browserCookies || [];
    const fp = extractCookieValue(browserCookies, "s_v_web_id");
    const rawMsToken = extractCookieValue(browserCookies, "msToken");
    const msToken = rawMsToken.length >= 100 ? rawMsToken : "";
    const userAgent = String(resolved.browserFingerprint?.userAgent?.value || "").trim() || undefined;

    if (typeof account === "string") {
        return {
            token: account,
            deviceId: resolved.deviceId || `7${util.generateRandomString({ length: 18, charset: "numeric" })}`,
            webId: resolved.webId || `7${util.generateRandomString({ length: 18, charset: "numeric" })}`,
            userId: util.uuid(false),
            browserCookies,
            browserStorageState: resolved.browserStorageState,
            browserFingerprintSeed: resolved.browserFingerprintSeed || undefined,
            browserProfileId: resolved.browserProfileId || undefined,
            browserUserDataDir: resolved.browserUserDataDir || undefined,
            msToken: msToken || undefined,
            fp: fp || undefined,
            userAgent,
            browserExecutablePath: resolved.browserExecutablePath || undefined,
        };
    }
    return {
        token: account.token,
        deviceId: account.deviceId || resolved.deviceId || `7${util.generateRandomString({ length: 18, charset: "numeric" })}`,
        webId: account.webId || resolved.webId || `7${util.generateRandomString({ length: 18, charset: "numeric" })}`,
        userId: account.userId || util.uuid(false),
        accountId: account.id || undefined,
        sourceBrowserAccountId: account.sourceBrowserAccountId || undefined,
        browserCookies,
        browserStorageState: resolved.browserStorageState,
        browserFingerprintSeed: account.browserFingerprintSeed || resolved.browserFingerprintSeed || undefined,
        browserProfileId: account.browserProfileId || resolved.browserProfileId || undefined,
        browserUserDataDir: account.browserUserDataDir || resolved.browserUserDataDir || undefined,
        msToken: msToken || undefined,
        fp: fp || undefined,
        userAgent,
        browserExecutablePath: account.browserExecutablePath || resolved.browserExecutablePath || undefined,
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
    return buildCookieHeader(refreshToken);
}

function buildFullUrl(baseUrl: string, params: Record<string, any>): string {
    const urlObj = new URL(baseUrl);
    for (const [k, v] of Object.entries(params || {})) {
        if (v === undefined || v === null) continue;
        urlObj.searchParams.set(k, String(v));
    }
    return urlObj.toString();
}

interface ProtocolWarmupHistoryItem {
    warmedAt: number;
    riskAt: number;
    lifespanSec: number;
    requests: number;
}

interface ProtocolWarmupState {
    warmedAt: number;
    requestCount: number;
    lastLifespanSec?: number;
    lastLifespanRequests?: number;
    lastRiskAt?: number;
    history: ProtocolWarmupHistoryItem[];
}

const protocolWarmupStates = new Map<string, ProtocolWarmupState>();
const inFlightWarmups = new Map<string, Promise<void>>();
const MAX_WARMUP_HISTORY = 20;

function getWarmupAccountKey(context: AccountContext, token: string): string {
    return context.accountId || token || "default";
}

function getWarmupDisplayLabel(accountKey: string): string {
    try {
        return AccountManager.getAccountDisplayName(accountKey) || accountKey.slice(0, 8);
    } catch {
        return accountKey.slice(0, 8);
    }
}

function isProtocolWarmupTargetUri(uri: string): boolean {
    const clean = String(uri || "").split("?")[0];
    return clean === "/chat/completion" || clean === "/samantha/chat/completion";
}

function getOrCreateWarmupState(accountKey: string): ProtocolWarmupState {
    let state = protocolWarmupStates.get(accountKey);
    if (!state) {
        state = {
            warmedAt: 0,
            requestCount: 0,
            history: [],
        };
        protocolWarmupStates.set(accountKey, state);
    }
    return state;
}

/**
 * 获取各账号协议预热（/alice/user/config/pull）的当前有效态与历史持续时长记录
 */
export function getProtocolWarmupStats() {
    const now = Date.now();
    return [...protocolWarmupStates.entries()].map(([accountKey, s]) => ({
        accountKey,
        accountLabel: getWarmupDisplayLabel(accountKey),
        isWarmed: s.warmedAt > 0,
        warmedAt: s.warmedAt,
        currentAliveSec: s.warmedAt > 0 ? Number(((now - s.warmedAt) / 1000).toFixed(1)) : 0,
        requestCount: s.requestCount,
        lastLifespanSec: s.lastLifespanSec ?? null,
        lastLifespanRequests: s.lastLifespanRequests ?? null,
        lastRiskAt: s.lastRiskAt ?? null,
        history: s.history,
    }));
}

async function warmupDoubaoProtocol(context: AccountContext, token: string, logTag: string): Promise<void> {
    const accountKey = getWarmupAccountKey(context, token);
    const inflight = inFlightWarmups.get(accountKey);
    if (inflight) {
        await inflight;
        return;
    }

    const label = getWarmupDisplayLabel(accountKey);
    const task = (async () => {
        const startedAt = Date.now();
        try {
            const res = await axios.post(
                "https://www.doubao.com/alice/user/config/pull",
                { objects: [145], reason: 2 },
                {
                    params: {
                        version_code: DOUBAO_VERSION_CODE,
                        language: "zh",
                        device_platform: "web",
                        doubao_device_platform: "web",
                        aid: DOUBAO_ASSISTANT_ID,
                        os: "windows",
                        real_aid: DOUBAO_ASSISTANT_ID,
                        pkg_type: "release_version",
                        device_id: context.deviceId,
                        pc_version: DOUBAO_PC_VERSION,
                        doubao_pc_version: DOUBAO_PC_VERSION,
                        web_id: context.webId,
                        tea_uuid: context.webId,
                        region: "CN",
                        sys_region: "CN",
                        samantha_web: 1,
                        web_platform: "browser",
                        "use-olympus-account": 1,
                        web_tab_id: util.uuid(),
                    },
                    headers: {
                        ...DOUBAO_FAKE_HEADERS,
                        Accept: "application/json, text/plain, */*",
                        "agw-js-conv": "str",
                        Cookie: `sessionid=${token}`,
                    },
                    timeout: 8000,
                    validateStatus: () => true,
                }
            );
            const state = getOrCreateWarmupState(accountKey);
            state.warmedAt = Date.now();
            state.requestCount = 0;
            logger.info(
                `[Doubao Warmup] 账号 [${label}] 协议预热完成 (status=${res.status}, +${Date.now() - startedAt}ms, /alice/user/config/pull)`
            );
        } catch (err: any) {
            const state = getOrCreateWarmupState(accountKey);
            state.warmedAt = Date.now();
            state.requestCount = 0;
            logger.warn(
                `[Doubao Warmup] 账号 [${label}] 协议预热请求异常 (+${Date.now() - startedAt}ms): ${err?.message || err} (tag=${logTag})`
            );
        }
    })();

    inFlightWarmups.set(accountKey, task);
    try {
        await task;
    } finally {
        inFlightWarmups.delete(accountKey);
    }
}

/**
 * 主动执行一次会话预热（POST /alice/user/config/pull），在 browser 模式下走浏览器/扩展上下文，否则走协议上下文。
 * 预热异常仅记警告日志，不阻断后续主请求。
 */
export async function warmupDoubaoSession(
    context: AccountContext,
    logTag: string = "Doubao Warmup"
): Promise<void> {
    const token = await acquireToken(context.token);
    const mode = normalizeDoubaoRequestMode(AccountManager.getSettings().doubaoRequestMode);
    if (mode === "browser") {
        const startedAt = Date.now();
        const url = buildFullUrl("https://www.doubao.com/alice/user/config/pull", {
            version_code: DOUBAO_VERSION_CODE,
            language: "zh",
            device_platform: "web",
            doubao_device_platform: "web",
            aid: DOUBAO_ASSISTANT_ID,
            os: "windows",
            real_aid: DOUBAO_ASSISTANT_ID,
            pkg_type: "release_version",
            device_id: context.deviceId,
            pc_version: DOUBAO_PC_VERSION,
            doubao_pc_version: DOUBAO_PC_VERSION,
            web_id: context.webId,
            tea_uuid: context.webId,
            region: "CN",
            sys_region: "CN",
            samantha_web: 1,
            web_platform: "browser",
            "use-olympus-account": 1,
            web_tab_id: util.uuid(),
        });
        try {
            const res = await doubaoBrowserService.request("post", url, context, {
                data: { objects: [145], reason: 2 },
                headers: {
                    Accept: "application/json, text/plain, */*",
                    "agw-js-conv": "str",
                    "Content-Type": "application/json",
                },
                timeout: 30000,
            });
            doubaoBrowserService.touchAccountActivity(context);
            logger.info(
                `[${logTag}] 浏览器/扩展预热完成 (status=${res.status}, +${Date.now() - startedAt}ms, /alice/user/config/pull)`
            );
        } catch (err: any) {
            logger.warn(
                `[${logTag}] 浏览器/扩展预热异常 (+${Date.now() - startedAt}ms): ${err?.message || err}`
            );
        }
        return;
    }
    await warmupDoubaoProtocol(context, token, logTag);
}

function recordProtocolWarmupRiskHit(accountKey: string, logTag: string): void {
    const state = protocolWarmupStates.get(accountKey);
    if (!state || state.warmedAt <= 0) return;

    const riskAt = Date.now();
    const lifespanSec = Number(((riskAt - state.warmedAt) / 1000).toFixed(1));
    const requests = state.requestCount;
    const label = getWarmupDisplayLabel(accountKey);

    state.lastLifespanSec = lifespanSec;
    state.lastLifespanRequests = requests;
    state.lastRiskAt = riskAt;
    state.history.unshift({
        warmedAt: state.warmedAt,
        riskAt,
        lifespanSec,
        requests,
    });
    if (state.history.length > MAX_WARMUP_HISTORY) {
        state.history = state.history.slice(0, MAX_WARMUP_HISTORY);
    }

    state.warmedAt = 0;
    state.requestCount = 0;
    logger.warn(
        `[Doubao Warmup] 账号 [${label}] 协议命中风控！本次预热持续 ${lifespanSec}s（约 ${(lifespanSec / 60).toFixed(1)} 分钟），期间共请求 ${requests} 次，已失效预热标记以便下次重新预热 (tag=${logTag})`
    );
}

function prepareBrowserRetryRequest(
    baseUrl: string,
    mergedParams: Record<string, any>,
    mergedHeaders: Record<string, any>,
    rawData: any
): { retryUrl: string; retryHeaders: Record<string, any>; retryData: any } {
    const retryData = refreshDoubaoReplayFields(rawData);
    const retryParams = { ...mergedParams, web_tab_id: util.uuid() };
    const retryUrl = buildFullUrl(baseUrl, retryParams);
    const retryHeaders: Record<string, any> = {
        ...mergedHeaders,
        "X-Flow-Trace": `04-${util.uuid()}-${util.uuid().substring(0, 16)}-01`,
    };
    const nextLocalConvId =
        retryData && typeof retryData === "object"
            ? retryData?.client_meta?.local_conversation_id || retryData?.local_conversation_id
            : undefined;
    if (
        typeof nextLocalConvId === "string" &&
        nextLocalConvId.startsWith("local_") &&
        typeof retryHeaders.Referer === "string" &&
        /^https:\/\/www\.doubao\.com\/chat\/local_/i.test(retryHeaders.Referer)
    ) {
        retryHeaders.Referer = `https://www.doubao.com/chat/${nextLocalConvId}`;
    }
    return { retryUrl, retryHeaders, retryData };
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
    options: DoubaoRequestOptions = {},
    logTag: string = "Doubao Request"
) {
    const token = await acquireToken(context.token);
    const baseUrl = `https://www.doubao.com${uri}`;
    const mergedParams = {
        aid: DOUBAO_ASSISTANT_ID,
        device_id: context.deviceId,
        device_platform: "web",
        doubao_device_platform: "web",
        doubao_pc_version: DOUBAO_PC_VERSION,
        fp: DOUBAO_DEFAULT_FP,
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
    };
    const mergedHeaders: Record<string, any> = {
        ...DOUBAO_FAKE_HEADERS,
        Cookie: `sessionid=${token}`,
        "X-Flow-Trace": `04-${util.uuid()}-${util.uuid().substring(0, 16)}-01`,
        ...(options.headers || {}),
    };
    const { skipBrowserMode, forceBrowserMode, ...axiosOptions } = options;
    const requestConfig: AxiosRequestConfig = {
        method,
        url: baseUrl,
        params: mergedParams,
        headers: mergedHeaders,
        timeout: 15000,
        validateStatus: () => true,
        ..._.omit(axiosOptions, "params", "headers"),
    };

    const mode = normalizeDoubaoRequestMode(AccountManager.getSettings().doubaoRequestMode);
    const fullUrl = buildFullUrl(baseUrl, mergedParams);
    const fpVal = String(mergedParams.fp || DOUBAO_DEFAULT_FP);
    const msTokenVal = String((mergedParams as any).msToken || "");
    const willUseBrowser = (!skipBrowserMode && mode === "browser") || (!skipBrowserMode && Boolean(forceBrowserMode));

    logger.info(
        `[${logTag}] Mode=${mode}${skipBrowserMode ? "(skipBrowser)" : ""} | URI=${uri} | DeviceID=${context.deviceId} | WebID=${context.webId} | FP=${fpVal.slice(0, 22)}... | ${willUseBrowser ? `BrowserCookies=${(context.browserCookies || []).length}` : "Cookies=0(protocol-clean)"} | msToken=${msTokenVal ? `len(${msTokenVal.length})` : "none"}`
    );
    logRequest(
        requestConfig.method || method,
        requestConfig.url || uri,
        requestConfig.params,
        requestConfig.headers,
        requestConfig.data
    );

    if ((!skipBrowserMode && mode === "browser") || (!skipBrowserMode && forceBrowserMode)) {
        const browserRes = await doubaoBrowserService.request(method, fullUrl, context, {
            headers: mergedHeaders,
            data: options.data,
            timeout: options.timeout,
            responseType: options.responseType,
        });
        if (options.responseType === "stream") {
            return browserRes;
        }
        return checkDoubaoResult(browserRes as any);
    }

    const accountKey = getWarmupAccountKey(context, token);
    const shouldProtocolWarmup = !willUseBrowser && !skipBrowserMode && isProtocolWarmupTargetUri(uri);
    let warmedJustNow = false;
    if (shouldProtocolWarmup) {
        const warmupState = getOrCreateWarmupState(accountKey);
        if (warmupState.warmedAt <= 0) {
            warmedJustNow = true;
            await warmupDoubaoProtocol(context, token, logTag);
        }
        warmupState.requestCount++;
    }

    const reqStartAt = Date.now();
    let response = await axios.request(requestConfig);

    if (!skipBrowserMode && mode === "auto") {
        if (options.responseType === "stream") {
            const peek = await peekStreamForRiskControl(
                response.data,
                String(response.headers?.["content-type"] || ""),
                response.status
            );
            if (peek.isRiskControl) {
                if (shouldProtocolWarmup) recordProtocolWarmupRiskHit(accountKey, logTag);
                const { retryUrl, retryHeaders, retryData } = prepareBrowserRetryRequest(
                    baseUrl,
                    mergedParams,
                    mergedHeaders,
                    options.data
                );
                logger.warn(
                    `[${logTag}] 协议层命中风控 (+${Date.now() - reqStartAt}ms) [${peek.reason}]，已刷新重放标识并自动切换浏览器上下文重试 ${uri}`
                );
                return await doubaoBrowserService.request(method, retryUrl, context, {
                    headers: retryHeaders,
                    data: retryData,
                    timeout: options.timeout,
                    responseType: options.responseType,
                });
            }
            return {
                ...response,
                data: peek.replayStream,
            };
        }
        if (isDoubaoRiskControlError(response.data, response.status)) {
            if (shouldProtocolWarmup) recordProtocolWarmupRiskHit(accountKey, logTag);
            const detail = parseDoubaoRiskControlDetail(response.data, response.status);
            const { retryUrl, retryHeaders, retryData } = prepareBrowserRetryRequest(
                baseUrl,
                mergedParams,
                mergedHeaders,
                options.data
            );
            logger.warn(
                `[${logTag}] 协议层命中风控 (+${Date.now() - reqStartAt}ms) [${formatRiskControlDetail(detail)}]，已刷新重放标识并自动切换浏览器上下文重试 ${uri}`
            );
            const browserRes = await doubaoBrowserService.request(method, retryUrl, context, {
                headers: retryHeaders,
                data: retryData,
                timeout: options.timeout,
                responseType: options.responseType,
            });
            return checkDoubaoResult(browserRes as any);
        }
    } else if (shouldProtocolWarmup && mode === "protocol") {
        if (options.responseType === "stream") {
            const peek = await peekStreamForRiskControl(
                response.data,
                String(response.headers?.["content-type"] || ""),
                response.status
            );
            if (peek.isRiskControl) {
                recordProtocolWarmupRiskHit(accountKey, logTag);
                if (!warmedJustNow) {
                    logger.warn(
                        `[${logTag}] 协议层命中风控 (+${Date.now() - reqStartAt}ms) [${peek.reason}]，正在重新预热并重试 1 次`
                    );
                    await warmupDoubaoProtocol(context, token, logTag);
                    const warmupState = getOrCreateWarmupState(accountKey);
                    warmupState.requestCount++;
                    const retryParams = { ...mergedParams, web_tab_id: util.uuid() };
                    const retryHeaders = {
                        ...mergedHeaders,
                        "X-Flow-Trace": `04-${util.uuid()}-${util.uuid().substring(0, 16)}-01`,
                    };
                    const retryData = refreshDoubaoReplayFields(options.data);
                    response = await axios.request({
                        ...requestConfig,
                        params: retryParams,
                        headers: retryHeaders,
                        data: retryData,
                    });
                    const retryPeek = await peekStreamForRiskControl(
                        response.data,
                        String(response.headers?.["content-type"] || ""),
                        response.status
                    );
                    if (retryPeek.isRiskControl) {
                        recordProtocolWarmupRiskHit(accountKey, logTag);
                    }
                    return {
                        ...response,
                        data: retryPeek.replayStream,
                    };
                }
            }
            return {
                ...response,
                data: peek.replayStream,
            };
        }
        if (isDoubaoRiskControlError(response.data, response.status)) {
            recordProtocolWarmupRiskHit(accountKey, logTag);
            if (!warmedJustNow) {
                const detail = parseDoubaoRiskControlDetail(response.data, response.status);
                logger.warn(
                    `[${logTag}] 协议层命中风控 (+${Date.now() - reqStartAt}ms) [${formatRiskControlDetail(detail)}]，正在重新预热并重试 1 次`
                );
                await warmupDoubaoProtocol(context, token, logTag);
                const warmupState = getOrCreateWarmupState(accountKey);
                warmupState.requestCount++;
                const retryParams = { ...mergedParams, web_tab_id: util.uuid() };
                const retryHeaders = {
                    ...mergedHeaders,
                    "X-Flow-Trace": `04-${util.uuid()}-${util.uuid().substring(0, 16)}-01`,
                };
                const retryData = refreshDoubaoReplayFields(options.data);
                response = await axios.request({
                    ...requestConfig,
                    params: retryParams,
                    headers: retryHeaders,
                    data: retryData,
                });
                if (isDoubaoRiskControlError(response.data, response.status)) {
                    recordProtocolWarmupRiskHit(accountKey, logTag);
                }
            }
        }
    } else if (options.responseType !== "stream" && isDoubaoRiskControlError(response.data, response.status)) {
        const detail = parseDoubaoRiskControlDetail(response.data, response.status);
        logger.warn(`[${logTag}] 协议层命中风控 (+${Date.now() - reqStartAt}ms) [${formatRiskControlDetail(detail)}]`);
    }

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
        const mode = normalizeDoubaoRequestMode(AccountManager.getSettings().doubaoRequestMode);
        const sessionKey = context.accountId || context.token;
        const useBrowser = mode === "browser" || (mode === "auto" && doubaoBrowserService.hasActiveSession(sessionKey, context.token));

        if (useBrowser) {
            await doubaoRequest(
                "POST",
                "/samantha/thread/delete",
                context,
                {
                    data: {
                        conversation_id: convId,
                    },
                    headers: {
                        Referer: `https://www.doubao.com/chat/${convId}`,
                        "agw-js-conv": "str",
                    },
                    forceBrowserMode: true,
                },
                logTag
            );
        } else {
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
                    skipBrowserMode: true,
                },
                logTag
            );
        }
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
            skipBrowserMode: true,
        },
        "Doubao AuthCheck"
    );
    try {
        return !!(result && (result as any).user_id);
    } catch {
        return false;
    }
}

