/**
 * @file browser-service.ts
 * @description 豆包按需非驻留浏览器请求服务，支持三档窗口模式（offscreen 屏幕外有头 / visible 可见窗口 / headless 纯无头），保持 fingerprint-chromium 原生指纹与 UA 一致（不覆写 webdriver/UA、白名单透传安全请求头并对齐页面 s_v_web_id/web_id），采集 mssdk 签发的 msToken 并由 bdms SDK 自动签名 a_bogus，使用基于 Symbol 的拉取式缓冲桥回传 SSE 分片并输出结构化风控诊断日志，空闲超时后自动关闭进程释放内存。
 */

import crypto from "crypto";
import { PassThrough } from "stream";
import { chromium, Browser, BrowserContext, Page } from "playwright-core";
import logger from "@/lib/logger.ts";
import type { AccountContext } from "@/doubao/client.ts";
import {
    DoubaoBrowserWindowMode,
    formatRiskControlDetail,
    isDoubaoRiskControlError,
    normalizeDoubaoBrowserWindowMode,
    parseDoubaoRiskControlDetail,
} from "@/doubao/risk-control.ts";

const DEFAULT_DOUBAO_CHAT_URL = "https://www.doubao.com/chat/";

const ALLOWED_BROWSER_HEADERS = new Set([
    "content-type",
    "accept",
    "agw-js-conv",
    "x-flow-trace",
]);

interface ActiveStreamHandle {
    stream: PassThrough;
    cancel: () => void;
}

interface BrowserSession {
    key: string;
    context: BrowserContext;
    page: Page;
    lastUsed: number;
    activeRequests: number;
    cookieSignature: string;
    msToken: string;
    pageFp: string;
    pageWebId: string;
    streams: Map<string, ActiveStreamHandle>;
}

export interface BrowserRequestOptions {
    headers?: Record<string, any>;
    data?: any;
    timeout?: number;
    responseType?: string;
}

export interface BrowserResponse {
    status: number;
    statusText: string;
    headers: Record<string, string>;
    data: any;
}

function deriveFingerprintSeed(key: string, explicitSeed?: string): string {
    const trimmed = String(explicitSeed || "").trim();
    if (/^\d+$/.test(trimmed)) return trimmed;
    const hash = crypto.createHash("sha256").update(key || "doubao").digest();
    const num = hash.readUInt32BE(0) % 2_000_000_000;
    return String(Math.max(100000, num));
}

function buildCookieSignature(context: AccountContext): string {
    const cookiePairs = (context.browserCookies || [])
        .map((c) => `${c.name}=${c.value}`)
        .sort()
        .join(";");
    const raw = `${context.token || ""}|${cookiePairs}`;
    return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

function sanitizeBrowserHeaders(headers?: Record<string, any>): Record<string, string> {
    const result: Record<string, string> = {};
    if (headers && typeof headers === "object") {
        for (const [k, v] of Object.entries(headers)) {
            if (v === undefined || v === null) continue;
            const lower = k.toLowerCase();
            if (!ALLOWED_BROWSER_HEADERS.has(lower)) {
                continue;
            }
            result[k] = String(v);
        }
    }
    if (!Object.keys(result).some((k) => k.toLowerCase() === "content-type")) {
        result["Content-Type"] = "application/json";
    }
    return result;
}

function alignBodyFp(data: any, fp: string): any {
    if (!fp || data === undefined || data === null || Buffer.isBuffer(data)) {
        return data;
    }
    if (typeof data === "string") {
        try {
            const parsed = JSON.parse(data);
            if (parsed && typeof parsed === "object" && parsed.ext && typeof parsed.ext === "object" && "fp" in parsed.ext) {
                parsed.ext.fp = fp;
                return JSON.stringify(parsed);
            }
        } catch {
            // keep original string
        }
        return data;
    }
    if (typeof data === "object" && data.ext && typeof data.ext === "object" && "fp" in data.ext) {
        return {
            ...data,
            ext: {
                ...data.ext,
                fp,
            },
        };
    }
    return data;
}

function buildCookiesForDoubao(context: AccountContext) {
    const map = new Map<string, { name: string; value: string; domain: string; path: string }>();
    for (const cookie of context.browserCookies || []) {
        const name = String(cookie?.name || "").trim();
        if (!name) continue;
        map.set(name.toLowerCase(), {
            name,
            value: String(cookie?.value ?? ""),
            domain: ".doubao.com",
            path: "/",
        });
    }
    if (context.token) {
        map.set("sessionid", {
            name: "sessionid",
            value: context.token,
            domain: ".doubao.com",
            path: "/",
        });
        map.set("sessionid_ss", {
            name: "sessionid_ss",
            value: context.token,
            domain: ".doubao.com",
            path: "/",
        });
    }
    return [...map.values()];
}

class DoubaoBrowserService {
    private browser: Browser | null = null;
    private currentWindowMode: DoubaoBrowserWindowMode | null = null;
    private launchPromise: Promise<Browser> | null = null;
    private sessions = new Map<string, BrowserSession>();
    private contextInitPromises = new Map<string, Promise<BrowserSession>>();
    private idleTimer: NodeJS.Timeout | null = null;
    private sweepInterval: NodeJS.Timeout;

    constructor() {
        this.sweepInterval = setInterval(() => {
            this.cleanupIdleSessions().catch(() => {});
        }, 15_000);
        if (typeof this.sweepInterval.unref === "function") {
            this.sweepInterval.unref();
        }
    }

    private getTotalActiveRequests(): number {
        let total = 0;
        for (const s of this.sessions.values()) {
            total += s.activeRequests;
        }
        return total;
    }

    private async getIdleCloseMs(): Promise<number> {
        try {
            const { default: AccountManager } = await import("@/lib/account-manager.ts");
            const raw = Number(AccountManager.getSettings().doubaoBrowserIdleCloseSeconds);
            const seconds = Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 60;
            return seconds * 1000;
        } catch {
            return 60_000;
        }
    }

    private async getWindowMode(): Promise<DoubaoBrowserWindowMode> {
        try {
            const { default: AccountManager } = await import("@/lib/account-manager.ts");
            const settings = AccountManager.getSettings();
            return normalizeDoubaoBrowserWindowMode(
                settings.doubaoBrowserWindowMode,
                settings.doubaoBrowserHeadless
            );
        } catch {
            return process.platform === "win32" ? "offscreen" : "headless";
        }
    }

    private scheduleIdleCleanup(delayMs: number) {
        if (this.idleTimer) {
            clearTimeout(this.idleTimer);
            this.idleTimer = null;
        }
        if (delayMs <= 0) {
            setImmediate(() => {
                this.cleanupIdleSessions().catch(() => {});
            });
            return;
        }
        this.idleTimer = setTimeout(() => {
            this.idleTimer = null;
            this.cleanupIdleSessions().catch(() => {});
        }, delayMs + 100);
        if (typeof this.idleTimer.unref === "function") {
            this.idleTimer.unref();
        }
    }

    private async getBrowser(executableHint?: string, fingerprintSeed?: string): Promise<Browser> {
        const wantMode = await this.getWindowMode();
        const wantHeadless = wantMode === "headless";
        if (this.browser && this.browser.isConnected()) {
            if (this.currentWindowMode === wantMode || this.getTotalActiveRequests() > 0) {
                return this.browser;
            }
            logger.info(
                `[DoubaoBrowserService] 检测到浏览器窗口模式配置变更 (${this.currentWindowMode} -> ${wantMode})，重启浏览器实例`
            );
            const oldBrowser = this.browser;
            this.browser = null;
            this.currentWindowMode = null;
            for (const s of [...this.sessions.values()]) {
                await this.closeSession(s);
            }
            await oldBrowser.close().catch(() => {});
        }
        if (this.launchPromise) {
            return this.launchPromise;
        }

        this.launchPromise = (async () => {
            const [{ default: AccountManager }, { default: BrowserProfileManager }] = await Promise.all([
                import("@/lib/account-manager.ts"),
                import("@/lib/browser-profile-manager.ts"),
            ]);
            const configuredPath = executableHint || AccountManager.getSettings().browserExecutablePath || "";
            const executablePath = BrowserProfileManager.resolveExecutablePath(configuredPath);
            const seed = deriveFingerprintSeed("doubao-browser", fingerprintSeed);
            const windowArgs =
                wantMode === "headless"
                    ? [
                          "--headless=new",
                          "--disable-dev-shm-usage",
                          ...(process.platform !== "win32" ? ["--no-sandbox", "--disable-setuid-sandbox"] : []),
                      ]
                    : wantMode === "visible"
                    ? ["--window-size=1280,800"]
                    : ["--window-position=-2400,-2400", "--window-size=1280,720"];

            const args = [
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-blink-features=AutomationControlled",
                `--fingerprint=${seed}`,
                "--fingerprint-platform=windows",
                "--fingerprint-brand=Chrome",
                ...windowArgs,
            ];

            logger.info(`[DoubaoBrowserService] 按需启动 fingerprint-chromium (mode=${wantMode}, seed=${seed}): ${executablePath}`);
            const browser = await chromium.launch({
                executablePath,
                headless: wantHeadless,
                ignoreDefaultArgs: ["--enable-automation"],
                args,
            });
            browser.on("disconnected", () => {
                if (this.browser === browser) {
                    this.browser = null;
                    this.currentWindowMode = null;
                }
                this.sessions.clear();
            });
            this.browser = browser;
            this.currentWindowMode = wantMode;
            logger.success(`[DoubaoBrowserService] fingerprint-chromium 启动完成 (mode=${wantMode})`);
            return browser;
        })();

        try {
            return await this.launchPromise;
        } finally {
            this.launchPromise = null;
        }
    }

    private async closeSession(session: BrowserSession) {
        this.sessions.delete(session.key);
        for (const handle of [...session.streams.values()]) {
            handle.cancel();
            if (!handle.stream.destroyed) {
                handle.stream.destroy();
            }
        }
        session.streams.clear();
        try {
            await session.context.close();
        } catch (err: any) {
            logger.warn(`[DoubaoBrowserService] 关闭浏览器上下文失败: ${err?.message || err}`);
        }
    }

    private async getOrCreateSession(context: AccountContext): Promise<BrowserSession> {
        const key = context.accountId || context.token || "default";
        const cookieSignature = buildCookieSignature(context);
        const wantMode = await this.getWindowMode();
        const existing = this.sessions.get(key);

        if (existing && !existing.page.isClosed()) {
            const modeMatches = this.currentWindowMode === wantMode || this.getTotalActiveRequests() > 0;
            if (modeMatches && (existing.cookieSignature === cookieSignature || existing.activeRequests > 0)) {
                existing.lastUsed = Date.now();
                return existing;
            }
            if (modeMatches) {
                logger.info(`[DoubaoBrowserService] 检测到账号 [${key}] Cookie 已更新，重建上下文`);
                await this.closeSession(existing);
            }
        } else if (existing) {
            this.sessions.delete(key);
        }

        const inflight = this.contextInitPromises.get(key);
        if (inflight) {
            return inflight;
        }

        const initPromise = (async () => {
            const seed = deriveFingerprintSeed(key, context.browserFingerprintSeed);
            const browser = await this.getBrowser(context.browserExecutablePath, seed);
            const browserContext = await browser.newContext({
                viewport: { width: 1280, height: 720 },
                locale: "zh-CN",
                timezoneId: "Asia/Shanghai",
            });

            const localStorageSeed = context.browserStorageState?.localStorage || {};
            if (Object.keys(localStorageSeed).length > 0) {
                await browserContext.addInitScript((lsSeed: Record<string, string>) => {
                    try {
                        if (location.hostname.endsWith("doubao.com")) {
                            for (const [k, v] of Object.entries(lsSeed || {})) {
                                if (v !== undefined && v !== null) {
                                    localStorage.setItem(k, String(v));
                                }
                            }
                        }
                    } catch {
                        // ignore
                    }
                }, localStorageSeed);
            }

            const cookiesToAdd = buildCookiesForDoubao(context);
            if (cookiesToAdd.length > 0) {
                await browserContext.addCookies(cookiesToAdd);
            }

            const page = await browserContext.newPage();
            const session: BrowserSession = {
                key,
                context: browserContext,
                page,
                lastUsed: Date.now(),
                activeRequests: 0,
                cookieSignature,
                msToken: context.msToken || "",
                pageFp: "",
                pageWebId: "",
                streams: new Map<string, ActiveStreamHandle>(),
            };

            // 自动捕获与轮换 mssdk 签发的真实 msToken（不拦截任何静态资源以保留完整环境指纹）
            page.on("response", (res) => {
                try {
                    const resUrl = res.url();
                    const xMsToken = res.headers()["x-ms-token"];
                    if (!xMsToken) return;
                    if (resUrl.includes("mssdk.bytedance.com") && xMsToken.length >= 120) {
                        session.msToken = xMsToken;
                    } else if (resUrl.includes("/chat/completion") && xMsToken.length >= 140) {
                        session.msToken = xMsToken;
                    }
                } catch {
                    // ignore
                }
            });

            page.once("close", () => {
                for (const handle of [...session.streams.values()]) {
                    handle.cancel();
                    if (!handle.stream.destroyed) {
                        handle.stream.destroy(new Error("浏览器页面已关闭"));
                    }
                }
                session.streams.clear();
                this.sessions.delete(key);
            });

            const modeLabel = this.currentWindowMode || wantMode;
            try {
                logger.info(`[DoubaoBrowserService] 正在为账号 [${key}] 加载豆包完整页面环境 (mode=${modeLabel})...`);
                await page.goto(DEFAULT_DOUBAO_CHAT_URL, {
                    waitUntil: "domcontentloaded",
                    timeout: 30_000,
                });
                const startWait = Date.now();
                while (Date.now() - startWait < 18_000) {
                    const hasBdms = await page
                        .evaluate(() => typeof (window as any).bdms !== "undefined")
                        .catch(() => false);
                    if (hasBdms && session.msToken) {
                        break;
                    }
                    await page.waitForTimeout(250);
                }
                const pageIds = await page
                    .evaluate(() => {
                        let webId = "";
                        try {
                            webId = String(JSON.parse(localStorage.getItem("samantha_web_web_id") || "{}").web_id || "");
                        } catch {
                            // ignore
                        }
                        const fpMatch = document.cookie.match(/(?:^|;\s*)s_v_web_id=([^;]+)/);
                        return {
                            webId,
                            fp: fpMatch ? decodeURIComponent(fpMatch[1]) : "",
                        };
                    })
                    .catch(() => ({ webId: "", fp: "" }));
                session.pageFp = pageIds.fp || "";
                session.pageWebId = pageIds.webId || "";
                try {
                    await page.mouse.move(400, 400);
                    await page.mouse.move(620, 480, { steps: 5 });
                } catch {
                    // ignore
                }
                logger.info(
                    `[DoubaoBrowserService] 账号 [${key}] 页面环境已就绪 (mode=${modeLabel}, msToken=${
                        session.msToken ? `len(${session.msToken.length})` : "none"
                    }, pageFp=${session.pageFp ? `${session.pageFp.slice(0, 18)}...` : "none"}, pageWebId=${
                        session.pageWebId || "none"
                    })`
                );
            } catch (err: any) {
                logger.warn(`[DoubaoBrowserService] 页面加载超时或异常，尝试继续执行 fetch: ${err?.message || err}`);
            }

            this.sessions.set(key, session);
            return session;
        })();

        this.contextInitPromises.set(key, initPromise);
        try {
            return await initPromise;
        } finally {
            this.contextInitPromises.delete(key);
        }
    }

    public async request(
        method: string,
        url: string,
        context: AccountContext,
        options: BrowserRequestOptions = {}
    ): Promise<BrowserResponse> {
        const session = await this.getOrCreateSession(context);
        let finalUrl = url;
        let msTokenLen = 0;
        const hasStoredCookies = (context.browserCookies || []).length > 0;
        try {
            const urlObj = new URL(url);
            const existingMs = urlObj.searchParams.get("msToken");
            if (!existingMs && session.msToken) {
                urlObj.searchParams.set("msToken", session.msToken);
                msTokenLen = session.msToken.length;
            } else if (existingMs) {
                msTokenLen = existingMs.length;
            }
            if (session.pageFp) {
                urlObj.searchParams.set("fp", session.pageFp);
            }
            if (session.pageWebId && !hasStoredCookies) {
                urlObj.searchParams.set("web_id", session.pageWebId);
                urlObj.searchParams.set("tea_uuid", session.pageWebId);
                urlObj.searchParams.set("device_id", session.pageWebId);
            }
            finalUrl = urlObj.toString();
        } catch {
            // keep original url
        }

        const safeHeaders = sanitizeBrowserHeaders(options.headers);
        const alignedData = alignBodyFp(options.data, session.pageFp);
        const bodyStr =
            alignedData === undefined || alignedData === null
                ? undefined
                : typeof alignedData === "string"
                ? alignedData
                : JSON.stringify(alignedData);
        const upperMethod = (method || "GET").toUpperCase();
        const timeoutMs = Math.max(5000, Number(options.timeout || 60_000));
        const modeLabel = this.currentWindowMode || "offscreen";
        const pathname = (() => {
            try {
                return new URL(finalUrl).pathname;
            } catch {
                return finalUrl;
            }
        })();

        logger.info(
            `[DoubaoBrowserService] 发起浏览器请求 ${upperMethod} ${pathname} (mode=${modeLabel}, msToken=${
                msTokenLen > 0 ? `len(${msTokenLen})` : "none"
            })`
        );

        if (options.responseType === "stream") {
            return this.executeStreamRequest(session, upperMethod, finalUrl, safeHeaders, bodyStr, timeoutMs);
        }

        session.activeRequests++;
        session.lastUsed = Date.now();
        const startedAt = Date.now();
        try {
            const response = await session.page.evaluate(
                async ({ reqUrl, reqMethod, reqHeaders, reqBody }) => {
                    try {
                        const res = await fetch(reqUrl, {
                            method: reqMethod,
                            headers: reqHeaders,
                            body: reqMethod === "GET" || reqMethod === "HEAD" ? undefined : reqBody,
                            credentials: "include",
                        });
                        const text = await res.text();
                        let data: any = text;
                        try {
                            data = JSON.parse(text);
                        } catch {
                            // keep raw text
                        }
                        return {
                            status: res.status,
                            statusText: res.statusText,
                            headers: Object.fromEntries(res.headers.entries()),
                            data,
                        };
                    } catch (err: any) {
                        return { error: err?.message || String(err) };
                    }
                },
                { reqUrl: finalUrl, reqMethod: upperMethod, reqHeaders: safeHeaders, reqBody: bodyStr }
            );

            if ((response as any)?.error) {
                throw new Error(`[DoubaoBrowserService] Browser fetch failed: ${(response as any).error}`);
            }
            const res = response as BrowserResponse;
            if (isDoubaoRiskControlError(res.data, res.status)) {
                const detail = parseDoubaoRiskControlDetail(res.data, res.status);
                logger.warn(
                    `[DoubaoBrowserService] 浏览器请求命中风控 (+${Date.now() - startedAt}ms): ${formatRiskControlDetail(detail)}`
                );
            }
            return res;
        } finally {
            session.activeRequests = Math.max(0, session.activeRequests - 1);
            session.lastUsed = Date.now();
            const idleMs = await this.getIdleCloseMs();
            this.scheduleIdleCleanup(idleMs);
        }
    }

    private async executeStreamRequest(
        session: BrowserSession,
        method: string,
        url: string,
        headers: Record<string, string>,
        bodyStr: string | undefined,
        timeoutMs: number
    ): Promise<BrowserResponse> {
        const reqId = `req_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;
        const stream = new PassThrough();
        const startedAt = Date.now();

        session.activeRequests++;
        session.lastUsed = Date.now();

        let cancelled = false;
        let finished = false;
        const finishRequest = () => {
            if (finished) return;
            finished = true;
            session.streams.delete(reqId);
            session.activeRequests = Math.max(0, session.activeRequests - 1);
            session.lastUsed = Date.now();
            this.getIdleCloseMs()
                .then((idleMs) => this.scheduleIdleCleanup(idleMs))
                .catch(() => {});
        };

        const cleanupRemoteStream = () => {
            if (session.page.isClosed()) return;
            session.page
                .evaluate((id: string) => {
                    const sym = Symbol.for("doubao.fetch.streams");
                    const store = (globalThis as any)[sym];
                    const state = store?.[id];
                    if (state) {
                        state.cancelled = true;
                        try {
                            state.reader?.cancel?.().catch(() => {});
                        } catch {
                            // ignore
                        }
                        if (state.waiter) {
                            const w = state.waiter;
                            state.waiter = null;
                            w();
                        }
                        delete store[id];
                    }
                }, reqId)
                .catch(() => {});
        };

        const cancel = () => {
            if (cancelled) return;
            cancelled = true;
            cleanupRemoteStream();
            finishRequest();
        };

        session.streams.set(reqId, { stream, cancel });
        stream.once("close", () => {
            cancel();
        });

        let meta: { status: number; statusText: string; headers: Record<string, string> };
        try {
            const initResult = await session.page.evaluate(
                async ({ id, reqUrl, reqMethod, reqHeaders, reqBody, reqTimeoutMs }) => {
                    const sym = Symbol.for("doubao.fetch.streams");
                    const store = ((globalThis as any)[sym] = (globalThis as any)[sym] || {});
                    const state: any = {
                        chunks: [] as string[],
                        done: false,
                        cancelled: false,
                        error: null as string | null,
                        waiter: null as (() => void) | null,
                        reader: null as ReadableStreamDefaultReader<Uint8Array> | null,
                    };
                    store[id] = state;

                    const wake = () => {
                        if (state.waiter) {
                            const w = state.waiter;
                            state.waiter = null;
                            w();
                        }
                    };

                    const abortTimer = setTimeout(() => {
                        state.cancelled = true;
                        try {
                            state.reader?.cancel?.().catch(() => {});
                        } catch {
                            // ignore
                        }
                        state.error = "Browser stream timeout";
                        state.done = true;
                        wake();
                    }, reqTimeoutMs);

                    try {
                        const res = await fetch(reqUrl, {
                            method: reqMethod,
                            headers: reqHeaders,
                            body: reqMethod === "GET" || reqMethod === "HEAD" ? undefined : reqBody,
                            credentials: "include",
                        });

                        const metaHeaders = Object.fromEntries(res.headers.entries());

                        // 后台持续读取 ReadableStream 到内存队列，不阻塞响应头返回
                        (async () => {
                            try {
                                if (!res.body) {
                                    const text = await res.text();
                                    if (text) {
                                        state.chunks.push(text);
                                        wake();
                                    }
                                    state.done = true;
                                    wake();
                                    return;
                                }
                                const reader = res.body.getReader();
                                state.reader = reader;
                                const decoder = new TextDecoder("utf-8");
                                while (!state.cancelled) {
                                    const { done, value } = await reader.read();
                                    if (done || state.cancelled) break;
                                    if (value && value.byteLength > 0) {
                                        const text = decoder.decode(value, { stream: true });
                                        if (text) {
                                            state.chunks.push(text);
                                            wake();
                                        }
                                    }
                                }
                                if (!state.cancelled) {
                                    const tail = decoder.decode();
                                    if (tail) {
                                        state.chunks.push(tail);
                                        wake();
                                    }
                                }
                                state.done = true;
                                wake();
                            } catch (err: any) {
                                if (!state.cancelled) {
                                    state.error = err?.message || String(err);
                                }
                                state.done = true;
                                wake();
                            } finally {
                                clearTimeout(abortTimer);
                            }
                        })();

                        return {
                            ok: true as const,
                            status: res.status,
                            statusText: res.statusText,
                            headers: metaHeaders,
                        };
                    } catch (err: any) {
                        clearTimeout(abortTimer);
                        delete store[id];
                        return {
                            ok: false as const,
                            error: err?.message || String(err),
                        };
                    }
                },
                {
                    id: reqId,
                    reqUrl: url,
                    reqMethod: method,
                    reqHeaders: headers,
                    reqBody: bodyStr,
                    reqTimeoutMs: timeoutMs,
                }
            );

            if (!initResult.ok) {
                throw new Error(`[DoubaoBrowserService] Browser stream fetch failed: ${initResult.error}`);
            }
            meta = {
                status: initResult.status,
                statusText: initResult.statusText,
                headers: initResult.headers,
            };
        } catch (err) {
            cancel();
            if (!stream.destroyed) {
                stream.destroy();
            }
            throw err;
        }

        // 异步事件驱动拉取浏览器内缓冲区（无 exposeFunction、零轮询延迟）
        const deadline = Date.now() + timeoutMs;
        let headBuffer = "";
        let headDecisionLogged = false;
        (async () => {
            try {
                while (!cancelled && !stream.destroyed) {
                    if (Date.now() > deadline) {
                        stream.destroy(new Error(`[DoubaoBrowserService] 浏览器流读取超时 (${timeoutMs}ms)`));
                        break;
                    }
                    if (session.page.isClosed()) {
                        stream.destroy(new Error("浏览器页面已关闭"));
                        break;
                    }
                    const batch = await session.page.evaluate((id: string) => {
                        const sym = Symbol.for("doubao.fetch.streams");
                        const store = (globalThis as any)[sym];
                        const state = store?.[id];
                        if (!state) {
                            return { chunks: [] as string[], done: true, error: null as string | null };
                        }
                        if (state.chunks.length > 0 || state.done || state.error) {
                            const chunks = state.chunks.splice(0);
                            return { chunks, done: Boolean(state.done), error: state.error as string | null };
                        }
                        return new Promise<{ chunks: string[]; done: boolean; error: string | null }>((resolve) => {
                            const timer = setTimeout(() => {
                                state.waiter = null;
                                resolve({ chunks: [], done: Boolean(state.done), error: state.error });
                            }, 5000);
                            state.waiter = () => {
                                clearTimeout(timer);
                                const chunks = state.chunks.splice(0);
                                resolve({ chunks, done: Boolean(state.done), error: state.error });
                            };
                        });
                    }, reqId);

                    for (const chunk of batch.chunks) {
                        if (!headDecisionLogged && chunk) {
                            headBuffer += chunk;
                            if (isDoubaoRiskControlError(headBuffer, meta.status)) {
                                headDecisionLogged = true;
                                const detail = parseDoubaoRiskControlDetail(headBuffer, meta.status);
                                logger.warn(
                                    `[DoubaoBrowserService] 浏览器请求命中风控 (+${Date.now() - startedAt}ms): ${formatRiskControlDetail(detail)}`
                                );
                            } else if (headBuffer.includes("SSE_ACK")) {
                                headDecisionLogged = true;
                                logger.info(
                                    `[DoubaoBrowserService] 浏览器请求已通过风控校验 (+${Date.now() - startedAt}ms, SSE_ACK)`
                                );
                            } else if (headBuffer.length > 4096) {
                                headDecisionLogged = true;
                            }
                        }
                        if (!stream.destroyed && chunk) {
                            stream.write(chunk);
                        }
                    }
                    if (batch.error) {
                        if (!stream.destroyed) {
                            stream.destroy(new Error(`[DoubaoBrowserService] ${batch.error}`));
                        }
                        break;
                    }
                    if (batch.done) {
                        if (!stream.destroyed) {
                            stream.end();
                        }
                        break;
                    }
                }
            } catch (err: any) {
                if (!cancelled && !stream.destroyed) {
                    stream.destroy(err instanceof Error ? err : new Error(String(err)));
                }
            } finally {
                cleanupRemoteStream();
                finishRequest();
            }
        })();

        return {
            status: meta.status,
            statusText: meta.statusText,
            headers: meta.headers,
            data: stream,
        };
    }

    public async cleanupIdleSessions(): Promise<void> {
        const idleMs = await this.getIdleCloseMs();
        const now = Date.now();
        for (const session of [...this.sessions.values()]) {
            if (session.activeRequests === 0 && now - session.lastUsed >= idleMs) {
                logger.info(`[DoubaoBrowserService] 清理空闲浏览器上下文: ${session.key}`);
                await this.closeSession(session);
            }
        }
        if (this.sessions.size === 0 && this.contextInitPromises.size === 0 && this.browser && !this.launchPromise) {
            const browserToClose = this.browser;
            this.browser = null;
            this.currentWindowMode = null;
            logger.info("[DoubaoBrowserService] 无活跃请求，自动关闭 Chromium 进程释放内存");
            await browserToClose.close().catch((err: any) => {
                logger.warn(`[DoubaoBrowserService] 关闭 Chromium 进程失败: ${err?.message || err}`);
            });
        }
    }
}

export const doubaoBrowserService = new DoubaoBrowserService();
