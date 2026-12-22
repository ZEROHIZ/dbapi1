/**
 * @file browser-service.ts
 * @description 豆包按需非驻留浏览器请求服务，仅在需要时懒启动无头 Chromium，在 www.doubao.com/chat/ 上下文内通过原生 fetch（由页面 bdms SDK 自动签名）发送普通/SSE 流式请求，并在空闲超时后自动关闭进程释放内存。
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

interface StreamBridgeEntry {
    stream: PassThrough;
    resolveMeta: (meta: { status: number; statusText: string; headers: Record<string, string> }) => void;
    rejectMeta: (err: Error) => void;
    metaSettled: boolean;
    finished: boolean;
    metaTimer: NodeJS.Timeout;
    finishRequest: () => void;
}

interface BrowserSession {
    key: string;
    context: BrowserContext;
    page: Page;
    lastUsed: number;
    activeRequests: number;
    cookieSignature: string;
    streams: Map<string, StreamBridgeEntry>;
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
        for (const entry of session.streams.values()) {
            clearTimeout(entry.metaTimer);
            if (!entry.metaSettled) {
                entry.metaSettled = true;
                entry.rejectMeta(new Error("浏览器会话已关闭"));
            }
            if (!entry.stream.destroyed) {
                entry.stream.destroy();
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
            const streams = new Map<string, StreamBridgeEntry>();
            const session: BrowserSession = {
                key,
                context: browserContext,
                page,
                lastUsed: Date.now(),
                activeRequests: 0,
                cookieSignature,
                streams,
            };

            await page.exposeFunction("__doubaoStreamBridge", (reqId: string, event: string, payload: any) => {
                const entry = session.streams.get(reqId);
                if (!entry) return;
                if (event === "meta") {
                    if (!entry.metaSettled) {
                        entry.metaSettled = true;
                        clearTimeout(entry.metaTimer);
                        entry.resolveMeta(payload);
                    }
                } else if (event === "chunk") {
                    if (!entry.stream.destroyed && typeof payload === "string" && payload.length > 0) {
                        entry.stream.write(payload);
                    }
                } else if (event === "end") {
                    if (!entry.metaSettled) {
                        entry.metaSettled = true;
                        clearTimeout(entry.metaTimer);
                        entry.resolveMeta({ status: 200, statusText: "OK", headers: {} });
                    }
                    if (!entry.stream.destroyed) {
                        entry.stream.end();
                    }
                    entry.finishRequest();
                } else if (event === "error") {
                    const err = new Error(String(payload || "浏览器流式请求失败"));
                    if (!entry.metaSettled) {
                        entry.metaSettled = true;
                        clearTimeout(entry.metaTimer);
                        entry.rejectMeta(err);
                    } else if (!entry.stream.destroyed) {
                        entry.stream.destroy(err);
                    }
                    entry.finishRequest();
                }
            });

            page.once("close", () => {
                for (const entry of [...session.streams.values()]) {
                    if (!entry.metaSettled) {
                        entry.metaSettled = true;
                        clearTimeout(entry.metaTimer);
                        entry.rejectMeta(new Error("浏览器页面已关闭"));
                    } else if (!entry.stream.destroyed) {
                        entry.stream.destroy(new Error("浏览器页面已关闭"));
                    }
                    entry.finishRequest();
                }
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

        let metaResolve!: (meta: { status: number; statusText: string; headers: Record<string, string> }) => void;
        let metaReject!: (err: Error) => void;
        const metaPromise = new Promise<{ status: number; statusText: string; headers: Record<string, string> }>(
            (resolve, reject) => {
                metaResolve = resolve;
                metaReject = reject;
            }
        );

        const finishRequest = () => {
            const entry = session.streams.get(reqId);
            if (!entry || entry.finished) return;
            entry.finished = true;
            clearTimeout(entry.metaTimer);
            session.streams.delete(reqId);
            session.activeRequests = Math.max(0, session.activeRequests - 1);
            session.lastUsed = Date.now();
            this.getIdleCloseMs()
                .then((idleMs) => this.scheduleIdleCleanup(idleMs))
                .catch(() => {});
        };

        const metaTimer = setTimeout(() => {
            const entry = session.streams.get(reqId);
            if (entry && !entry.metaSettled) {
                entry.metaSettled = true;
                metaReject(new Error(`[DoubaoBrowserService] 等待浏览器响应头超时 (${timeoutMs}ms)`));
                if (!stream.destroyed) {
                    stream.destroy();
                }
                finishRequest();
            }
        }, Math.min(timeoutMs, 60_000));
        if (typeof metaTimer.unref === "function") {
            metaTimer.unref();
        }

        const entry: StreamBridgeEntry = {
            stream,
            resolveMeta: metaResolve,
            rejectMeta: metaReject,
            metaSettled: false,
            finished: false,
            metaTimer,
            finishRequest,
        };
        session.streams.set(reqId, entry);

        stream.once("close", () => {
            finishRequest();
        });

        // 不等待完整流结束，仅等待 meta 响应头；后续分片通过 __doubaoStreamBridge 持续推送
        session.page
            .evaluate(
                async ({ id, reqUrl, reqMethod, reqHeaders, reqBody }) => {
                    const bridge = (window as any).__doubaoStreamBridge;
                    try {
                        const res = await fetch(reqUrl, {
                            method: reqMethod,
                            headers: reqHeaders,
                            body: reqMethod === "GET" || reqMethod === "HEAD" ? undefined : reqBody,
                            credentials: "include",
                        });
                        await bridge(id, "meta", {
                            status: res.status,
                            statusText: res.statusText,
                            headers: Object.fromEntries(res.headers.entries()),
                        });
                        if (!res.body) {
                            const text = await res.text();
                            if (text) await bridge(id, "chunk", text);
                            await bridge(id, "end", null);
                            return;
                        }
                        const reader = res.body.getReader();
                        const decoder = new TextDecoder("utf-8");
                        while (true) {
                            const { done, value } = await reader.read();
                            if (done) break;
                            if (value && value.byteLength > 0) {
                                const text = decoder.decode(value, { stream: true });
                                if (text) await bridge(id, "chunk", text);
                            }
                        }
                        const tail = decoder.decode();
                        if (tail) await bridge(id, "chunk", tail);
                        await bridge(id, "end", null);
                    } catch (err: any) {
                        await bridge(id, "error", err?.message || String(err));
                    }
                },
                { id: reqId, reqUrl: url, reqMethod: method, reqHeaders: headers, reqBody: bodyStr }
            )
            .catch((err) => {
                if (!entry.metaSettled) {
                    entry.metaSettled = true;
                    clearTimeout(entry.metaTimer);
                    entry.rejectMeta(new Error(err?.message || String(err)));
                } else if (!stream.destroyed) {
                    stream.destroy(err);
                }
                entry.finishRequest();
            });

        const meta = await metaPromise;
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

