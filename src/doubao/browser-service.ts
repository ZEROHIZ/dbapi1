/**
 * @file browser-service.ts
 * @description 豆包按需非驻留浏览器请求服务，仅在需要时懒启动无头 Chromium，在 www.doubao.com/chat/ 上下文内通过原生 fetch（由页面 bdms SDK 自动签名）发送普通/SSE 流式请求，并使用基于 Symbol 的拉取式缓冲桥回传 SSE 分片（避免 Playwright exposeFunction 在 fingerprint-chromium 144 下的 CDP binding 失效问题），空闲超时后自动关闭进程释放内存。
 */

import crypto from "crypto";
import { PassThrough } from "stream";
import { chromium, Browser, BrowserContext, Page } from "playwright-core";
import logger from "@/lib/logger.ts";
import type { AccountContext } from "@/doubao/client.ts";

const DEFAULT_DOUBAO_CHAT_URL = "https://www.doubao.com/chat/";
const DEFAULT_USER_AGENT =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const FORBIDDEN_BROWSER_HEADERS = new Set([
    "cookie",
    "origin",
    "referer",
    "user-agent",
    "accept-encoding",
    "host",
    "content-length",
    "priority",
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
    if (!headers || typeof headers !== "object") return result;
    for (const [k, v] of Object.entries(headers)) {
        if (v === undefined || v === null) continue;
        const lower = k.toLowerCase();
        if (FORBIDDEN_BROWSER_HEADERS.has(lower) || lower.startsWith("sec-")) {
            continue;
        }
        result[k] = String(v);
    }
    return result;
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

    private async getBrowser(executableHint?: string): Promise<Browser> {
        if (this.browser && this.browser.isConnected()) {
            return this.browser;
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

            logger.info(`[DoubaoBrowserService] 按需启动无头 Chromium: ${executablePath}`);
            const browser = await chromium.launch({
                executablePath,
                headless: true,
                args: [
                    "--disable-gpu",
                    "--disable-dev-shm-usage",
                    "--disable-blink-features=AutomationControlled",
                    ...(process.platform !== "win32" ? ["--no-sandbox", "--disable-setuid-sandbox"] : []),
                ],
            });
            browser.on("disconnected", () => {
                if (this.browser === browser) {
                    this.browser = null;
                }
                this.sessions.clear();
            });
            this.browser = browser;
            logger.success("[DoubaoBrowserService] 无头 Chromium 启动完成");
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
        const existing = this.sessions.get(key);

        if (existing && !existing.page.isClosed()) {
            if (existing.cookieSignature === cookieSignature || existing.activeRequests > 0) {
                existing.lastUsed = Date.now();
                return existing;
            }
            logger.info(`[DoubaoBrowserService] 检测到账号 [${key}] Cookie 已更新，重建上下文`);
            await this.closeSession(existing);
        } else if (existing) {
            this.sessions.delete(key);
        }

        const inflight = this.contextInitPromises.get(key);
        if (inflight) {
            return inflight;
        }

        const initPromise = (async () => {
            const browser = await this.getBrowser(context.browserExecutablePath);
            const browserContext = await browser.newContext({
                userAgent: context.userAgent || DEFAULT_USER_AGENT,
                viewport: { width: 1280, height: 720 },
                locale: "zh-CN",
                timezoneId: "Asia/Shanghai",
            });

            const localStorageSeed = context.browserStorageState?.localStorage || {};
            await browserContext.addInitScript((seed: Record<string, string>) => {
                try {
                    Object.defineProperty(navigator, "webdriver", {
                        get: () => undefined,
                    });
                } catch {
                    // ignore
                }
                try {
                    if (location.hostname.endsWith("doubao.com")) {
                        for (const [k, v] of Object.entries(seed || {})) {
                            if (v !== undefined && v !== null) {
                                localStorage.setItem(k, String(v));
                            }
                        }
                    }
                } catch {
                    // ignore
                }
            }, localStorageSeed);

            // 资源瘦身：阻止图片、媒体、字体、样式表加载，放行 document/script/xhr/fetch 供 bdms SDK 正常签名
            await browserContext.route("**/*", (route, req) => {
                const type = req.resourceType();
                if (type === "image" || type === "media" || type === "font" || type === "stylesheet") {
                    return route.abort();
                }
                return route.continue();
            });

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
                streams: new Map<string, ActiveStreamHandle>(),
            };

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

            try {
                logger.info(`[DoubaoBrowserService] 正在为账号 [${key}] 加载豆包页面环境...`);
                await page.goto(DEFAULT_DOUBAO_CHAT_URL, {
                    waitUntil: "domcontentloaded",
                    timeout: 30_000,
                });
                const startWait = Date.now();
                while (Date.now() - startWait < 2500) {
                    const ready = await page
                        .evaluate(() => {
                            const w = window as any;
                            return Boolean(w.bdms || w.byted_acrawler || document.readyState === "complete");
                        })
                        .catch(() => false);
                    if (ready) break;
                    await page.waitForTimeout(200);
                }
                logger.info(`[DoubaoBrowserService] 账号 [${key}] 页面环境已就绪`);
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
        const safeHeaders = sanitizeBrowserHeaders(options.headers);
        const bodyStr =
            options.data === undefined || options.data === null
                ? undefined
                : typeof options.data === "string"
                ? options.data
                : JSON.stringify(options.data);
        const upperMethod = (method || "GET").toUpperCase();
        const timeoutMs = Math.max(5000, Number(options.timeout || 60_000));

        if (options.responseType === "stream") {
            return this.executeStreamRequest(session, upperMethod, url, safeHeaders, bodyStr, timeoutMs);
        }

        session.activeRequests++;
        session.lastUsed = Date.now();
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
                { reqUrl: url, reqMethod: upperMethod, reqHeaders: safeHeaders, reqBody: bodyStr }
            );

            if ((response as any)?.error) {
                throw new Error(`[DoubaoBrowserService] Browser fetch failed: ${(response as any).error}`);
            }
            return response as BrowserResponse;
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
                        try {
                            state.controller?.abort();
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
                    const controller = new AbortController();
                    const state: any = {
                        chunks: [] as string[],
                        done: false,
                        error: null as string | null,
                        waiter: null as (() => void) | null,
                        controller,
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
                        controller.abort();
                    }, reqTimeoutMs);

                    try {
                        const res = await fetch(reqUrl, {
                            method: reqMethod,
                            headers: reqHeaders,
                            body: reqMethod === "GET" || reqMethod === "HEAD" ? undefined : reqBody,
                            credentials: "include",
                            signal: controller.signal,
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
                                const decoder = new TextDecoder("utf-8");
                                while (true) {
                                    const { done, value } = await reader.read();
                                    if (done) break;
                                    if (value && value.byteLength > 0) {
                                        const text = decoder.decode(value, { stream: true });
                                        if (text) {
                                            state.chunks.push(text);
                                            wake();
                                        }
                                    }
                                }
                                const tail = decoder.decode();
                                if (tail) {
                                    state.chunks.push(tail);
                                    wake();
                                }
                                state.done = true;
                                wake();
                            } catch (err: any) {
                                state.error = err?.message || String(err);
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
            logger.info("[DoubaoBrowserService] 无活跃请求，自动关闭 Chromium 进程释放内存");
            await browserToClose.close().catch((err: any) => {
                logger.warn(`[DoubaoBrowserService] 关闭 Chromium 进程失败: ${err?.message || err}`);
            });
        }
    }
}

export const doubaoBrowserService = new DoubaoBrowserService();
