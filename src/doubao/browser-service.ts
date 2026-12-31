/**
 * @file browser-service.ts
 * @description 豆包浏览器请求服务：优先级 0 复用已在线的 Chrome 扩展 doubao-bridge（等待页面与输入框就绪稳定，等待期间掉线则立即中止并回退优先级 1 重拉）；优先级 1 针对绑定持久化档案且非 headless 模式，启动前按扩展哈希自动清理过期 MV3 Service Worker 缓存，按【打开浏览器】同款干净 spawn(chrome.exe) + --load-extension 按需拉起（零 Playwright、零 CDP、空闲自动结束进程）；支持异步等待进程彻底退出后再清理扩展连接以避免幽灵重连与 SingletonLock 撞锁，并防止空闲清理并发重入；hasActiveSession 同时覆盖扩展进程与在线连接；仅纯 sessionid 无绑定档案或 headless 模式才回退原有 Playwright 路径。
 */

import { spawn, execFile, ChildProcess } from "child_process";
import crypto from "crypto";
import path from "path";
import { PassThrough } from "stream";
import fs from "fs-extra";
import { chromium, Browser, BrowserContext, Page } from "playwright-core";
import logger from "@/lib/logger.ts";
import type { AccountContext } from "@/doubao/client.ts";
import { doubaoExtensionBridge } from "@/doubao/extension-bridge.ts";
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

type BrowserSessionMode = "cdp" | "persistent" | "ephemeral";

interface BrowserSession {
    key: string;
    mode: BrowserSessionMode;
    context: BrowserContext;
    cdpBrowser?: Browser;
    page: Page;
    windowMode: DoubaoBrowserWindowMode;
    lastUsed: number;
    activeRequests: number;
    cookieSignature: string;
    msToken: string;
    pageFp: string;
    pageWebId: string;
    pageDeviceId: string;
    streams: Map<string, ActiveStreamHandle>;
}

interface ManagedExtensionProcess {
    key: string;
    token: string;
    userDataDir: string;
    pid: number;
    child: ChildProcess;
    windowMode: DoubaoBrowserWindowMode;
    startedAt: number;
    lastUsed: number;
    exited: boolean;
    exitCode: number | null;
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

function resolveWindowArgs(wantMode: DoubaoBrowserWindowMode): string[] {
    if (wantMode === "headless") {
        return [
            "--headless=new",
            "--disable-dev-shm-usage",
            ...(process.platform !== "win32" ? ["--no-sandbox", "--disable-setuid-sandbox"] : []),
        ];
    }
    if (wantMode === "visible") {
        return ["--window-size=1280,800"];
    }
    return ["--window-position=-2400,-2400", "--window-size=1280,720"];
}

async function readDevToolsWsEndpoint(userDataDir: string): Promise<string | null> {
    const portFile = path.join(userDataDir, "DevToolsActivePort");
    try {
        if (!(await fs.pathExists(portFile))) {
            return null;
        }
        const content = await fs.readFile(portFile, "utf-8");
        const port = content.split(/\r?\n/)[0]?.trim() || "";
        if (!/^\d+$/.test(port)) {
            return null;
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1000);
        try {
            const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
                signal: controller.signal,
            });
            if (!res.ok) return null;
            const info: any = await res.json();
            const wsUrl = String(info?.webSocketDebuggerUrl || "").trim();
            return wsUrl || null;
        } finally {
            clearTimeout(timer);
        }
    } catch {
        return null;
    }
}

function extractDeviceIdFromLarkToken(token: string): string {
    if (!token) return "";
    try {
        const parts = token.split(".");
        if (parts.length < 2) return "";
        const payloadJson = Buffer.from(parts[1], "base64url").toString("utf8");
        const payload = JSON.parse(payloadJson);
        const raw = String(payload?.session_extra?.web_device_id || "").trim();
        return /^\d+$/.test(raw) ? raw : "";
    } catch {
        return "";
    }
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
    private managedExtProcesses = new Map<string, ManagedExtensionProcess>();
    private managedExtLaunchPromises = new Map<string, Promise<void>>();
    private pendingKillPromises = new Map<string, Promise<void>>();
    private cleaningIdle = false;
    private idleTimer: NodeJS.Timeout | null = null;
    private sweepInterval: NodeJS.Timeout;

    constructor() {
        this.sweepInterval = setInterval(() => {
            this.cleanupIdleSessions().catch(() => { });
        }, 15_000);
        if (typeof this.sweepInterval.unref === "function") {
            this.sweepInterval.unref();
        }
        process.once("exit", () => {
            for (const proc of this.managedExtProcesses.values()) {
                try {
                    if (!proc.exited && proc.pid > 0) {
                        proc.child.kill();
                    }
                } catch {
                    // ignore
                }
            }
        });
    }

    private async killManagedProcess(proc: ManagedExtensionProcess): Promise<void> {
        if (this.managedExtProcesses.get(proc.key) === proc) {
            this.managedExtProcesses.delete(proc.key);
        }
        if (proc.exited) {
            const existingKill = this.pendingKillPromises.get(proc.key);
            if (existingKill) {
                await existingKill;
            }
            doubaoExtensionBridge.disconnectClientByToken(proc.token);
            return;
        }
        proc.exited = true;

        const killPromise = (async () => {
            const exitWait = new Promise<void>((resolve) => {
                if (proc.child.exitCode !== null || proc.child.killed) {
                    resolve();
                    return;
                }
                const timer = setTimeout(resolve, 3_000);
                if (typeof timer.unref === "function") timer.unref();
                proc.child.once("exit", () => {
                    clearTimeout(timer);
                    resolve();
                });
            });

            const terminateWait = new Promise<void>((resolve) => {
                try {
                    if (process.platform === "win32" && proc.pid > 0) {
                        const timer = setTimeout(resolve, 3_000);
                        if (typeof timer.unref === "function") timer.unref();
                        execFile("taskkill", ["/PID", String(proc.pid), "/T", "/F"], () => {
                            clearTimeout(timer);
                            resolve();
                        });
                    } else {
                        proc.child.kill("SIGTERM");
                        resolve();
                    }
                } catch {
                    resolve();
                }
            });

            await Promise.all([terminateWait, exitWait]);
            if (process.platform === "win32") {
                await new Promise((resolve) => setTimeout(resolve, 250));
            }
            doubaoExtensionBridge.disconnectClientByToken(proc.token);
        })();

        this.pendingKillPromises.set(proc.key, killPromise);
        try {
            await killPromise;
        } finally {
            if (this.pendingKillPromises.get(proc.key) === killPromise) {
                this.pendingKillPromises.delete(proc.key);
            }
        }
    }

    public touchAccountActivity(context: AccountContext): void {
        const key = context.accountId || context.token || "default";
        const now = Date.now();
        const managed = this.managedExtProcesses.get(key);
        if (managed) managed.lastUsed = now;
        const session = this.sessions.get(key);
        if (session) session.lastUsed = now;
        doubaoExtensionBridge.touchClientActivity(context.token);
    }

    private async ensureCleanExtensionProcess(
        context: AccountContext,
        userDataDir: string,
        wantMode: DoubaoBrowserWindowMode
    ): Promise<void> {
        const key = context.accountId || context.token || "default";
        const pendingKill = this.pendingKillPromises.get(key);
        if (pendingKill) {
            await pendingKill;
        }
        if (doubaoExtensionBridge.hasConnectedClient(context.token)) {
            this.touchAccountActivity(context);
            return;
        }
        const existingProc = this.managedExtProcesses.get(key);
        if (existingProc && !existingProc.exited) {
            if (existingProc.windowMode !== wantMode && doubaoExtensionBridge.getClientActivity(existingProc.token).activeRequests === 0) {
                await this.killManagedProcess(existingProc);
            } else {
                existingProc.lastUsed = Date.now();
                doubaoExtensionBridge.touchClientActivity(context.token);
                await doubaoExtensionBridge.waitForClientReady(
                    context.token,
                    20_000,
                    () => existingProc.exited ? "按需拉起的浏览器进程已提前退出（档案可能被未加载插件的旧窗口占用）" : null
                );
                existingProc.lastUsed = Date.now();
                return;
            }
        }
        const inflight = this.managedExtLaunchPromises.get(key);
        if (inflight) {
            return await inflight;
        }

        const launchTask = (async () => {
            const [{ default: AccountManager }, { default: BrowserProfileManager }] = await Promise.all([
                import("@/lib/account-manager.ts"),
                import("@/lib/browser-profile-manager.ts"),
            ]);
            const extDir = await BrowserProfileManager.syncBridgeRuntimeConfig();
            if (!extDir) {
                throw new Error("未找到 doubao-bridge 扩展目录");
            }
            await BrowserProfileManager.refreshBridgeServiceWorkerCacheIfNeeded(userDataDir, extDir);
            const configuredPath =
                context.browserExecutablePath || AccountManager.getSettings().browserExecutablePath || "";
            const executablePath = BrowserProfileManager.resolveExecutablePath(configuredPath);
            const seed = deriveFingerprintSeed(key, context.browserFingerprintSeed);
            const windowArgs =
                wantMode === "visible"
                    ? ["--window-size=1280,800"]
                    : ["--window-position=-2400,-2400", "--window-size=1280,720"];
            const args = [
                `--user-data-dir=${userDataDir}`,
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-background-networking",
                "--disable-sync",
                "--disable-blink-features=AutomationControlled",
                `--fingerprint=${seed}`,
                "--fingerprint-platform=windows",
                "--fingerprint-brand=Chrome",
                `--load-extension=${extDir}`,
                ...windowArgs,
                "--new-window",
                DEFAULT_DOUBAO_CHAT_URL,
            ];

            logger.info(
                `[DoubaoBrowserService] 按需干净启动浏览器+扩展账号 [${key}] (mode=clean-ext/${wantMode}, seed=${seed}): ${userDataDir}`
            );
            const child = spawn(executablePath, args, {
                stdio: "ignore",
                windowsHide: false,
                cwd: path.dirname(executablePath),
            });
            await new Promise<void>((resolve, reject) => {
                child.once("spawn", () => resolve());
                child.once("error", (err) => reject(err));
            });

            const proc: ManagedExtensionProcess = {
                key,
                token: context.token,
                userDataDir,
                pid: child.pid || 0,
                child,
                windowMode: wantMode,
                startedAt: Date.now(),
                lastUsed: Date.now(),
                exited: false,
                exitCode: null,
            };
            this.managedExtProcesses.set(key, proc);

            child.once("exit", (code) => {
                proc.exited = true;
                proc.exitCode = code;
                if (this.managedExtProcesses.get(key) === proc) {
                    this.managedExtProcesses.delete(key);
                }
                doubaoExtensionBridge.disconnectClientByToken(proc.token);
            });

            try {
                await doubaoExtensionBridge.waitForClientReady(
                    context.token,
                    25_000,
                    () =>
                        proc.exited
                            ? "该账号绑定浏览器档案可能已被未加载插件的旧窗口占用，请先关闭旧窗口或点后台【打开浏览器】重新打开"
                            : null
                );
                proc.lastUsed = Date.now();
                logger.success(
                    `[DoubaoBrowserService] 干净浏览器+扩展账号 [${key}] 已就绪 (pid=${proc.pid}, +${Date.now() - proc.startedAt}ms)`
                );
            } catch (err) {
                await this.killManagedProcess(proc);
                throw err;
            }
        })();

        this.managedExtLaunchPromises.set(key, launchTask);
        try {
            await launchTask;
        } finally {
            this.managedExtLaunchPromises.delete(key);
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
                this.cleanupIdleSessions().catch(() => { });
            });
            return;
        }
        this.idleTimer = setTimeout(() => {
            this.idleTimer = null;
            this.cleanupIdleSessions().catch(() => { });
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
            await oldBrowser.close().catch(() => { });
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
            const windowArgs = resolveWindowArgs(wantMode);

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
        if (session.mode === "cdp") {
            // 仅断开 CDP 连接，不关闭用户已打开的持久化浏览器窗口
            try {
                await session.cdpBrowser?.close();
            } catch {
                // ignore
            }
            return;
        }
        try {
            await session.context.close();
        } catch (err: any) {
            logger.warn(`[DoubaoBrowserService] 关闭浏览器上下文失败: ${err?.message || err}`);
        }
    }

    private attachSessionListeners(session: BrowserSession, key: string) {
        // 自动捕获与轮换 mssdk 签发的真实 msToken（不拦截任何静态资源以保留完整环境指纹）
        session.page.on("response", (res) => {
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

        // 记录 /chat/completion 实际出站的查询参数长度（含 bdms 注入后的 msToken / a_bogus / device_id / web_id / fp）
        session.page.on("request", (req) => {
            try {
                const reqUrl = req.url();
                if (!reqUrl.includes("/chat/completion")) return;
                const u = new URL(reqUrl);
                const ms = u.searchParams.get("msToken") || "";
                const ab = u.searchParams.get("a_bogus") || "";
                const did = u.searchParams.get("device_id") || "none";
                const wid = u.searchParams.get("web_id") || "none";
                const fp = u.searchParams.get("fp") || "";
                logger.info(
                    `[DoubaoBrowserService] 出站签名检查 /chat/completion: msToken=${ms ? `len(${ms.length})` : "none"} | a_bogus=${ab ? `len(${ab.length})` : "none"} | device_id=${did} | web_id=${wid} | fp=${fp ? `${fp.slice(0, 18)}...` : "none"}`
                );
            } catch {
                // ignore
            }
        });

        session.page.once("close", () => {
            for (const handle of [...session.streams.values()]) {
                handle.cancel();
                if (!handle.stream.destroyed) {
                    handle.stream.destroy(new Error("浏览器页面已关闭"));
                }
            }
            session.streams.clear();
            if (this.sessions.get(key) === session) {
                this.sessions.delete(key);
            }
        });
    }

    private async prepareDoubaoPage(session: BrowserSession, key: string, modeLabel: string) {
        const page = session.page;
        try {
            const currentUrl = page.url() || "";
            const alreadyOnDoubao = currentUrl.includes("doubao.com");
            if (!alreadyOnDoubao) {
                logger.info(`[DoubaoBrowserService] 正在为账号 [${key}] 加载豆包完整页面环境 (${modeLabel})...`);
                await page.goto(DEFAULT_DOUBAO_CHAT_URL, {
                    waitUntil: "domcontentloaded",
                    timeout: 30_000,
                });
            } else {
                logger.info(`[DoubaoBrowserService] 账号 [${key}] 复用已打开的豆包页面 (${modeLabel})`);
            }

            const maxWaitMs = alreadyOnDoubao ? 5_000 : 18_000;
            const startWait = Date.now();
            while (Date.now() - startWait < maxWaitMs) {
                const hasBdms = await page
                    .evaluate(() => typeof (window as any).bdms !== "undefined")
                    .catch(() => false);
                if (hasBdms) {
                    if (alreadyOnDoubao || session.msToken.length >= 120) {
                        break;
                    }
                    const liveCookies = await session.context
                        .cookies(["https://www.doubao.com", "https://mssdk.bytedance.com"])
                        .catch(() => []);
                    const liveMs = liveCookies.find(
                        (c) => String(c.name || "").toLowerCase() === "mstoken" && String(c.value || "").length >= 120
                    );
                    if (liveMs?.value) {
                        session.msToken = liveMs.value;
                        break;
                    }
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
                    const msMatch = document.cookie.match(/(?:^|;\s*)msToken=([^;]+)/);
                    return {
                        webId,
                        fp: fpMatch ? decodeURIComponent(fpMatch[1]) : "",
                        msToken: msMatch ? decodeURIComponent(msMatch[1]) : "",
                    };
                })
                .catch(() => ({ webId: "", fp: "", msToken: "" }));
            const ctxCookies = await session.context
                .cookies(["https://www.doubao.com", "https://mssdk.bytedance.com"])
                .catch(() => []);
            const larkCookie = ctxCookies.find((c) => c.name === "LARK_SUITE_ACCESS_TOKEN");
            const liveMsCookie = ctxCookies.find(
                (c) => String(c.name || "").toLowerCase() === "mstoken" && String(c.value || "").length >= 120
            );
            session.pageFp = pageIds.fp || "";
            session.pageWebId = pageIds.webId || "";
            session.pageDeviceId = extractDeviceIdFromLarkToken(larkCookie?.value || "") || pageIds.webId || "";
            if (!session.msToken && liveMsCookie?.value) {
                session.msToken = liveMsCookie.value;
            } else if (!session.msToken && pageIds.msToken && pageIds.msToken.length >= 120) {
                session.msToken = pageIds.msToken;
            }
            if (!alreadyOnDoubao) {
                try {
                    await page.mouse.move(400, 400);
                    await page.mouse.move(620, 480, { steps: 5 });
                } catch {
                    // ignore
                }
            }
            logger.info(
                `[DoubaoBrowserService] 账号 [${key}] 页面环境已就绪 (${modeLabel}, msToken=${session.msToken ? `len(${session.msToken.length})` : "none"
                }, pageFp=${session.pageFp ? `${session.pageFp.slice(0, 18)}...` : "none"}, pageWebId=${session.pageWebId || "none"
                }, pageDeviceId=${session.pageDeviceId || "none"})`
            );
        } catch (err: any) {
            logger.warn(`[DoubaoBrowserService] 页面加载超时或异常，尝试继续执行 fetch: ${err?.message || err}`);
        }
    }

    private async resolveBoundUserDataDir(context: AccountContext): Promise<string> {
        const rawDir = String(context.browserUserDataDir || "").trim();
        if (!rawDir) return "";
        const resolved = path.resolve(rawDir);
        try {
            if (await fs.pathExists(resolved)) {
                return resolved;
            }
        } catch {
            // ignore
        }
        return "";
    }

    private async getOrCreateSession(context: AccountContext): Promise<BrowserSession> {
        const key = context.accountId || context.token || "default";
        const cookieSignature = buildCookieSignature(context);
        const wantMode = await this.getWindowMode();
        const existing = this.sessions.get(key);

        if (existing && !existing.page.isClosed()) {
            const cdpAlive = existing.mode !== "cdp" || Boolean(existing.cdpBrowser?.isConnected());
            if (!cdpAlive) {
                this.sessions.delete(key);
            } else {
                const modeMatches =
                    existing.mode === "cdp" ||
                    existing.windowMode === wantMode ||
                    this.getTotalActiveRequests() > 0;
                if (modeMatches && (existing.mode === "cdp" || existing.cookieSignature === cookieSignature || existing.activeRequests > 0)) {
                    existing.lastUsed = Date.now();
                    return existing;
                }
                if (modeMatches) {
                    logger.info(`[DoubaoBrowserService] 检测到账号 [${key}] Cookie 已更新，重建上下文`);
                    await this.closeSession(existing);
                } else {
                    logger.info(
                        `[DoubaoBrowserService] 检测到窗口模式变更 (${existing.windowMode} -> ${wantMode})，重建账号 [${key}] 上下文`
                    );
                    await this.closeSession(existing);
                }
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
            const userDataDir = await this.resolveBoundUserDataDir(context);

            // 路径 A：已绑定的持久化浏览器档案正在运行 -> 通过 DevToolsActivePort 附加 CDP（不抢锁、空闲不关窗）
            if (userDataDir) {
                const wsEndpoint = await readDevToolsWsEndpoint(userDataDir);
                if (wsEndpoint) {
                    try {
                        logger.info(`[DoubaoBrowserService] 检测到账号 [${key}] 绑定浏览器档案已在运行，附加 CDP: ${userDataDir}`);
                        const cdpBrowser = await chromium.connectOverCDP(wsEndpoint);
                        const browserContext = cdpBrowser.contexts()[0];
                        if (!browserContext) {
                            await cdpBrowser.close().catch(() => { });
                            throw new Error("CDP 上下文为空");
                        }
                        const existingPages = browserContext.pages();
                        const page =
                            existingPages.find((p) => !p.isClosed() && (p.url() || "").includes("doubao.com")) ||
                            (await browserContext.newPage());
                        const session: BrowserSession = {
                            key,
                            mode: "cdp",
                            context: browserContext,
                            cdpBrowser,
                            page,
                            windowMode: wantMode,
                            lastUsed: Date.now(),
                            activeRequests: 0,
                            cookieSignature,
                            msToken: "",
                            pageFp: "",
                            pageWebId: "",
                            pageDeviceId: "",
                            streams: new Map<string, ActiveStreamHandle>(),
                        };
                        cdpBrowser.on("disconnected", () => {
                            if (this.sessions.get(key) === session) {
                                this.sessions.delete(key);
                            }
                        });
                        this.attachSessionListeners(session, key);
                        await this.prepareDoubaoPage(session, key, "mode=cdp");
                        this.sessions.set(key, session);
                        return session;
                    } catch (err: any) {
                        logger.warn(
                            `[DoubaoBrowserService] CDP 附加账号 [${key}] 失败，回退启动检查: ${err?.message || err}`
                        );
                    }
                }
            }

            // 路径 B：已绑定的持久化浏览器档案未运行 -> 直接 launchPersistentContext 启动该档案
            if (userDataDir) {
                const [{ default: AccountManager }, { default: BrowserProfileManager }] = await Promise.all([
                    import("@/lib/account-manager.ts"),
                    import("@/lib/browser-profile-manager.ts"),
                ]);
                const configuredPath =
                    context.browserExecutablePath || AccountManager.getSettings().browserExecutablePath || "";
                const executablePath = BrowserProfileManager.resolveExecutablePath(configuredPath);
                const wantHeadless = wantMode === "headless";
                const args = [
                    "--no-first-run",
                    "--no-default-browser-check",
                    "--disable-blink-features=AutomationControlled",
                    "--remote-debugging-port=0",
                    `--fingerprint=${seed}`,
                    "--fingerprint-platform=windows",
                    "--fingerprint-brand=Chrome",
                    ...resolveWindowArgs(wantMode),
                ];

                logger.info(
                    `[DoubaoBrowserService] 复用持久化浏览器档案启动账号 [${key}] (mode=persistent/${wantMode}, seed=${seed}): ${userDataDir}`
                );
                const browserContext = await chromium.launchPersistentContext(userDataDir, {
                    executablePath,
                    headless: wantHeadless,
                    ignoreDefaultArgs: ["--enable-automation"],
                    viewport: { width: 1280, height: 720 },
                    locale: "zh-CN",
                    timezoneId: "Asia/Shanghai",
                    args,
                });
                const existingPages = browserContext.pages();
                const page =
                    existingPages.find((p) => !p.isClosed() && (p.url() || "").includes("doubao.com")) ||
                    existingPages.find((p) => !p.isClosed()) ||
                    (await browserContext.newPage());
                const session: BrowserSession = {
                    key,
                    mode: "persistent",
                    context: browserContext,
                    page,
                    windowMode: wantMode,
                    lastUsed: Date.now(),
                    activeRequests: 0,
                    cookieSignature,
                    msToken: "",
                    pageFp: "",
                    pageWebId: "",
                    pageDeviceId: "",
                    streams: new Map<string, ActiveStreamHandle>(),
                };
                browserContext.once("close", () => {
                    if (this.sessions.get(key) === session) {
                        this.sessions.delete(key);
                    }
                });
                this.attachSessionListeners(session, key);
                await this.prepareDoubaoPage(session, key, `mode=persistent/${wantMode}`);
                this.sessions.set(key, session);
                return session;
            }

            // 路径 C：无绑定档案的纯 sessionid 账号 -> 回退临时共享浏览器上下文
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
            const modeLabel = `mode=ephemeral/${this.currentWindowMode || wantMode}`;
            const session: BrowserSession = {
                key,
                mode: "ephemeral",
                context: browserContext,
                page,
                windowMode: this.currentWindowMode || wantMode,
                lastUsed: Date.now(),
                activeRequests: 0,
                cookieSignature,
                msToken: context.msToken || "",
                pageFp: "",
                pageWebId: "",
                pageDeviceId: "",
                streams: new Map<string, ActiveStreamHandle>(),
            };
            this.attachSessionListeners(session, key);
            await this.prepareDoubaoPage(session, key, modeLabel);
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
        const key = context.accountId || context.token || "default";
        const runViaExtension = async (): Promise<BrowserResponse> => {
            const managed = this.managedExtProcesses.get(key);
            if (managed) managed.lastUsed = Date.now();
            try {
                return await doubaoExtensionBridge.request(method, url, context, options);
            } finally {
                const currentManaged = this.managedExtProcesses.get(key);
                if (currentManaged) currentManaged.lastUsed = Date.now();
                this.getIdleCloseMs()
                    .then((idleMs) => this.scheduleIdleCleanup(idleMs))
                    .catch(() => { });
            }
        };

        // 优先级 0：已在线的 doubao-bridge 扩展（零 Playwright、零 CDP）
        const pendingKill = this.pendingKillPromises.get(key);
        if (pendingKill) {
            await pendingKill;
        }
        if (doubaoExtensionBridge.hasConnectedClient(context.token)) {
            let connected = true;
            try {
                await doubaoExtensionBridge.waitForClientReady(context.token, 20_000, () =>
                    !doubaoExtensionBridge.hasConnectedClient(context.token) ? "EXTENSION_DISCONNECTED" : null
                );
            } catch (err: any) {
                if (err?.message === "EXTENSION_DISCONNECTED") {
                    logger.warn(
                        `[DoubaoBrowserService] 等待就绪期间扩展连接断开 [${key}]，回退至按需拉起浏览器`
                    );
                    connected = false;
                } else {
                    throw err;
                }
            }
            if (connected) {
                return await runViaExtension();
            }
        }

        // 优先级 1：有绑定持久化档案且非 headless 模式时，按【打开浏览器】同款干净 spawn + --load-extension 按需拉起
        const wantMode = await this.getWindowMode();
        if (wantMode !== "headless") {
            const userDataDir = await this.resolveBoundUserDataDir(context);
            if (userDataDir) {
                const { default: BrowserProfileManager } = await import("@/lib/browser-profile-manager.ts");
                const extDir = await BrowserProfileManager.syncBridgeRuntimeConfig();
                if (extDir) {
                    await this.ensureCleanExtensionProcess(context, userDataDir, wantMode);
                    return await runViaExtension();
                }
            }
        }

        const session = await this.getOrCreateSession(context);
        let finalUrl = url;
        let finalDeviceId = "";
        const hasStoredCookies = (context.browserCookies || []).length > 0;
        try {
            const urlObj = new URL(url);
            // 先移除预填/过期的 a_bogus 与 msToken，若当前会话已拿到实时 mssdk msToken 则显式填入
            urlObj.searchParams.delete("msToken");
            urlObj.searchParams.delete("a_bogus");
            if (session.msToken && session.msToken.length >= 120) {
                urlObj.searchParams.set("msToken", session.msToken);
            }
            if (session.pageFp) {
                urlObj.searchParams.set("fp", session.pageFp);
            }
            if (session.pageWebId && (!hasStoredCookies || session.mode !== "ephemeral")) {
                urlObj.searchParams.set("web_id", session.pageWebId);
                urlObj.searchParams.set("tea_uuid", session.pageWebId);
            }
            if (session.pageDeviceId && (!hasStoredCookies || session.mode !== "ephemeral")) {
                urlObj.searchParams.set("device_id", session.pageDeviceId);
            }
            finalDeviceId = urlObj.searchParams.get("device_id") || "none";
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
        const modeLabel = session.mode === "cdp" ? "cdp" : `${session.mode}/${session.windowMode}`;
        const pathname = (() => {
            try {
                return new URL(finalUrl).pathname;
            } catch {
                return finalUrl;
            }
        })();

        logger.info(
            `[DoubaoBrowserService] 发起浏览器请求 ${upperMethod} ${pathname} (mode=${modeLabel}, msToken=${session.msToken ? `len(${session.msToken.length})` : "auto(bdms)"}, deviceId=${finalDeviceId})`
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
                        const finalHeaders: Record<string, string> = { ...(reqHeaders || {}) };
                        const hasCsrf = Object.keys(finalHeaders).some((k) => k.toLowerCase() === "x-tt-passport-csrf-token");
                        if (!hasCsrf) {
                            const csrfMatch = document.cookie.match(/(?:^|;\s*)passport_csrf_token=([^;]+)/);
                            if (csrfMatch && csrfMatch[1]) {
                                finalHeaders["x-tt-passport-csrf-token"] = decodeURIComponent(csrfMatch[1]);
                            }
                        }
                        const res = await fetch(reqUrl, {
                            method: reqMethod,
                            headers: finalHeaders,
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
                .catch(() => { });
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
                            state.reader?.cancel?.().catch(() => { });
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
                .catch(() => { });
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
                            state.reader?.cancel?.().catch(() => { });
                        } catch {
                            // ignore
                        }
                        state.error = "Browser stream timeout";
                        state.done = true;
                        wake();
                    }, reqTimeoutMs);

                    try {
                        const finalHeaders: Record<string, string> = { ...(reqHeaders || {}) };
                        const hasCsrf = Object.keys(finalHeaders).some((k) => k.toLowerCase() === "x-tt-passport-csrf-token");
                        if (!hasCsrf) {
                            const csrfMatch = document.cookie.match(/(?:^|;\s*)passport_csrf_token=([^;]+)/);
                            if (csrfMatch && csrfMatch[1]) {
                                finalHeaders["x-tt-passport-csrf-token"] = decodeURIComponent(csrfMatch[1]);
                            }
                        }
                        const res = await fetch(reqUrl, {
                            method: reqMethod,
                            headers: finalHeaders,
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

    public hasActiveSession(key?: string, token?: string): boolean {
        if (key) {
            const managed = this.managedExtProcesses.get(key);
            if (managed && !managed.exited) {
                return true;
            }
        }
        if (token && doubaoExtensionBridge.hasConnectedClient(token)) {
            return true;
        }
        if (!key) return false;
        const session = this.sessions.get(key);
        if (!session) return false;
        if (session.page.isClosed()) return false;
        if (session.mode === "cdp" && !session.cdpBrowser?.isConnected()) return false;
        return true;
    }

    public async cleanupIdleSessions(): Promise<void> {
        if (this.cleaningIdle) return;
        this.cleaningIdle = true;
        try {
            const idleMs = await this.getIdleCloseMs();
            const now = Date.now();
            for (const proc of [...this.managedExtProcesses.values()]) {
                const act = doubaoExtensionBridge.getClientActivity(proc.token);
                const lastActive = Math.max(proc.lastUsed, act.lastActivityAt);
                if (act.activeRequests === 0 && now - lastActive >= idleMs) {
                    logger.info(
                        `[DoubaoBrowserService] 空闲超时，自动关闭按需拉起的干净浏览器进程释放内存: ${proc.key} (pid=${proc.pid})`
                    );
                    await this.killManagedProcess(proc);
                }
            }
            for (const session of [...this.sessions.values()]) {
                if (session.activeRequests === 0 && now - session.lastUsed >= idleMs) {
                    if (session.mode === "cdp") {
                        logger.info(`[DoubaoBrowserService] 断开空闲 CDP 连接 (保留用户浏览器窗口): ${session.key}`);
                    } else {
                        logger.info(`[DoubaoBrowserService] 清理空闲浏览器上下文 (${session.mode}): ${session.key}`);
                    }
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
        } finally {
            this.cleaningIdle = false;
        }
    }
}

export const doubaoBrowserService = new DoubaoBrowserService();
