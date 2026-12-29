/**
 * @file extension-bridge.ts
 * @description 豆包浏览器扩展 HTTP 长轮询与流式分片桥接器，允许普通 Chrome（零 Playwright、零 CDP）安装 doubao-bridge 插件后直接把匹配账号的 API 请求路由至真实豆包页面 MAIN world 原生 window.fetch() 执行并流式回传 SSE。就绪判定等待页面完整加载、可见输入框渲染并稳定 2.5s（兼容未上报 UI 状态的旧扩展，12s 兜底放行后记忆以免重复阻塞），记录并输出 extVersion 便于核对浏览器加载的扩展版本，保活窗口 90s。
 */

import crypto from "crypto";
import { PassThrough } from "stream";
import logger from "@/lib/logger.ts";
import type { AccountContext } from "@/doubao/client.ts";
import type { BrowserRequestOptions, BrowserResponse } from "@/doubao/browser-service.ts";
import {
    formatRiskControlDetail,
    isDoubaoRiskControlError,
    parseDoubaoRiskControlDetail,
} from "@/doubao/risk-control.ts";

const CLIENT_STALE_MS = 90_000;
const PAGE_SETTLE_MS = 2_500;
const ALLOWED_EXTENSION_HEADERS = new Set([
    "content-type",
    "accept",
    "agw-js-conv",
    "x-flow-trace",
]);

export interface ExtensionClientMeta {
    clientId: string;
    sessionId: string;
    deviceId?: string;
    webId?: string;
    fp?: string;
    msToken?: string;
    hasBdms?: boolean;
    pageLoaded?: boolean;
    hasInputBox?: boolean;
    extVersion?: string;
    tabUrl?: string;
}

export interface ExtensionFetchJob {
    requestId: string;
    method: string;
    url: string;
    headers: Record<string, string>;
    body?: string;
    responseType: "stream" | "text";
    timeout: number;
}

interface PollWaiter {
    resolve: (job: ExtensionFetchJob | null) => void;
    timer: NodeJS.Timeout;
}

interface ExtensionClientState {
    clientId: string;
    sessionId: string;
    deviceId: string;
    webId: string;
    fp: string;
    msToken: string;
    hasBdms: boolean;
    pageLoaded: boolean;
    hasInputBox: boolean;
    inputReadyAt: number;
    connectedAt: number;
    reportsPageState: boolean;
    fallbackReady: boolean;
    extVersion: string;
    tabUrl: string;
    lastSeen: number;
    lastActivityAt: number;
    activeRequests: number;
    pendingJobs: ExtensionFetchJob[];
    waiter: PollWaiter | null;
}

interface PendingExtensionRequest {
    requestId: string;
    clientId: string;
    token: string;
    responseType: "stream" | "text";
    startedAt: number;
    timeoutTimer: NodeJS.Timeout;
    metaResolved: boolean;
    status: number;
    statusText: string;
    headers: Record<string, string>;
    resolveMeta: (meta: { status: number; statusText: string; headers: Record<string, string> }) => void;
    rejectMeta: (err: Error) => void;
    stream?: PassThrough;
    textChunks: string[];
    resolveText?: (res: BrowserResponse) => void;
    rejectText?: (err: Error) => void;
    headBuffer: string;
    headDecisionLogged: boolean;
    finished: boolean;
}

function maskToken(token: string): string {
    const t = String(token || "");
    if (!t) return "";
    if (t.length <= 8) return `${t.slice(0, 2)}...${t.slice(-2)}`;
    return `${t.slice(0, 4)}...${t.slice(-4)}`;
}

function sanitizeHeaders(headers?: Record<string, any>): Record<string, string> {
    const result: Record<string, string> = {};
    if (headers && typeof headers === "object") {
        for (const [k, v] of Object.entries(headers)) {
            if (v === undefined || v === null) continue;
            if (!ALLOWED_EXTENSION_HEADERS.has(k.toLowerCase())) continue;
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

class DoubaoExtensionBridge {
    private clients = new Map<string, ExtensionClientState>();
    private pendingRequests = new Map<string, PendingExtensionRequest>();
    private readyWaiters = new Set<{ token: string; resolve: () => void }>();

    private hasBaseReady(client: ExtensionClientState): boolean {
        return Boolean(client.sessionId && client.hasBdms && (client.webId || client.fp));
    }

    private isPageUiReady(client: ExtensionClientState): boolean {
        return Boolean(this.hasBaseReady(client) && client.pageLoaded && client.hasInputBox);
    }

    private isClientReady(client: ExtensionClientState): boolean {
        if (!this.hasBaseReady(client)) return false;
        if (client.fallbackReady) return true;
        if (!client.reportsPageState) {
            return Date.now() - client.connectedAt >= 4_000;
        }
        return this.isPageUiReady(client) && client.inputReadyAt > 0 && Date.now() - client.inputReadyAt >= PAGE_SETTLE_MS;
    }

    private notifyReadyWaiters(client: ExtensionClientState) {
        if (!this.isClientReady(client)) return;
        for (const waiter of [...this.readyWaiters]) {
            if (waiter.token === client.sessionId) {
                this.readyWaiters.delete(waiter);
                waiter.resolve();
            }
        }
    }

    public touchClientActivity(token?: string): void {
        const client = this.findClientByToken(token);
        if (!client) return;
        const now = Date.now();
        client.lastActivityAt = now;
        client.lastSeen = now;
    }

    private finishPending(pending: PendingExtensionRequest) {
        this.pendingRequests.delete(pending.requestId);
        const client = this.clients.get(pending.clientId);
        if (client) {
            client.activeRequests = Math.max(0, client.activeRequests - 1);
            client.lastActivityAt = Date.now();
        }
    }

    public getClientActivity(token?: string): { connected: boolean; activeRequests: number; lastActivityAt: number } {
        const client = this.findClientByToken(token);
        if (!client) {
            return { connected: false, activeRequests: 0, lastActivityAt: 0 };
        }
        return {
            connected: true,
            activeRequests: client.activeRequests,
            lastActivityAt: client.lastActivityAt,
        };
    }

    public disconnectClientByToken(token?: string) {
        if (!token) return;
        for (const [id, client] of [...this.clients.entries()]) {
            if (client.sessionId !== token) continue;
            if (client.waiter) {
                const w = client.waiter;
                client.waiter = null;
                clearTimeout(w.timer);
                w.resolve(null);
            }
            this.clients.delete(id);
        }
    }

    public async waitForClientReady(
        token: string,
        timeoutMs: number = 25_000,
        checkAbort?: () => string | null
    ): Promise<void> {
        const startedAt = Date.now();
        while (Date.now() - startedAt < timeoutMs) {
            const abortReason = checkAbort?.();
            if (abortReason) {
                throw new Error(abortReason);
            }
            const client = this.findClientByToken(token);
            if (client && this.isClientReady(client)) {
                return;
            }
            if (client && this.hasBaseReady(client) && Date.now() - startedAt >= 12_000) {
                client.fallbackReady = true;
                return;
            }
            await new Promise<void>((resolve) => {
                const waiter = {
                    token,
                    resolve: () => {
                        clearTimeout(timer);
                        resolve();
                    },
                };
                const timer = setTimeout(() => {
                    this.readyWaiters.delete(waiter);
                    resolve();
                }, 300);
                this.readyWaiters.add(waiter);
            });
        }
        this.pruneStaleClients();
        const now = Date.now();
        const onlineSummary = [...this.clients.values()]
            .map((c) => {
                const readyAgeMs = c.inputReadyAt > 0 ? now - c.inputReadyAt : 0;
                return `${c.clientId}(ext=${c.extVersion || "unknown"}, session=${maskToken(c.sessionId) || "none"}, hasBdms=${c.hasBdms}, pageLoaded=${c.pageLoaded}, hasInputBox=${c.hasInputBox}, readyAgeMs=${readyAgeMs}, webId=${c.webId || "none"}, fp=${c.fp ? `${c.fp.slice(0, 12)}...` : "none"})`;
            })
            .join(", ");
        logger.warn(
            `[DoubaoExtensionBridge] 等待目标账号 [${maskToken(token) || "none"}] 扩展就绪超时 (${timeoutMs}ms)，当前在线客户端: ${onlineSummary || "无"}`
        );
        throw new Error("[DoubaoExtensionBridge] 等待干净浏览器扩展上线就绪超时（请确认档案未开启旧窗口且网络正常）");
    }

    private pruneStaleClients() {
        const now = Date.now();
        for (const [id, client] of this.clients.entries()) {
            if (!client.waiter && now - client.lastSeen > CLIENT_STALE_MS) {
                this.clients.delete(id);
            }
        }
    }

    private findClientByToken(token?: string): ExtensionClientState | null {
        this.pruneStaleClients();
        if (!token) return null;
        let best: ExtensionClientState | null = null;
        for (const client of this.clients.values()) {
            if (client.sessionId !== token) continue;
            if (!best || client.lastSeen > best.lastSeen) {
                best = client;
            }
        }
        return best;
    }

    public hasConnectedClient(token?: string): boolean {
        return Boolean(this.findClientByToken(token));
    }

    public getStatus() {
        this.pruneStaleClients();
        const now = Date.now();
        return [...this.clients.values()].map((c) => ({
            clientId: c.clientId,
            sessionId: maskToken(c.sessionId),
            deviceId: c.deviceId || "none",
            webId: c.webId || "none",
            fp: c.fp ? `${c.fp.slice(0, 18)}...` : "none",
            msTokenLen: c.msToken ? c.msToken.length : 0,
            hasBdms: c.hasBdms,
            pageLoaded: c.pageLoaded,
            hasInputBox: c.hasInputBox,
            readyAgeMs: c.inputReadyAt > 0 ? now - c.inputReadyAt : 0,
            extVersion: c.extVersion || "unknown",
            tabUrl: c.tabUrl,
            online: Boolean(c.waiter) || now - c.lastSeen <= CLIENT_STALE_MS,
            lastSeenAgoMs: now - c.lastSeen,
        }));
    }

    public async poll(meta: Partial<ExtensionClientMeta>, waitMs: number = 25_000): Promise<{ job: ExtensionFetchJob | null }> {
        const clientId = String(meta?.clientId || "").trim();
        const sessionId = String(meta?.sessionId || "").trim();
        if (!clientId) {
            return { job: null };
        }

        const now = Date.now();
        let client = this.clients.get(clientId);
        if (!client) {
            client = {
                clientId,
                sessionId,
                deviceId: String(meta?.deviceId || "").trim(),
                webId: String(meta?.webId || "").trim(),
                fp: String(meta?.fp || "").trim(),
                msToken: String(meta?.msToken || "").trim(),
                hasBdms: Boolean(meta?.hasBdms),
                pageLoaded: Boolean(meta?.pageLoaded),
                hasInputBox: Boolean(meta?.hasInputBox),
                inputReadyAt: 0,
                connectedAt: now,
                reportsPageState: typeof meta?.pageLoaded === "boolean" || typeof meta?.hasInputBox === "boolean",
                fallbackReady: false,
                extVersion: String(meta?.extVersion || "").trim(),
                tabUrl: String(meta?.tabUrl || "").trim(),
                lastSeen: now,
                lastActivityAt: now,
                activeRequests: 0,
                pendingJobs: [],
                waiter: null,
            };
            if (this.isPageUiReady(client)) {
                client.inputReadyAt = now;
            }
            this.clients.set(clientId, client);
            logger.info(
                `[DoubaoExtensionBridge] 插件已连接 client=${clientId} | ext=${client.extVersion || "unknown"} | session=${maskToken(sessionId) || "none"} | deviceId=${client.deviceId || "none"} | pageLoaded=${client.pageLoaded} | hasInputBox=${client.hasInputBox} | msToken=${client.msToken ? `len(${client.msToken.length})` : "none"}`
            );
        } else {
            if (sessionId && sessionId !== client.sessionId) {
                logger.info(
                    `[DoubaoExtensionBridge] 插件会话已更新 client=${clientId} | ${maskToken(client.sessionId) || "none"} -> ${maskToken(sessionId)}`
                );
                client.sessionId = sessionId;
            }
            if (meta?.deviceId) client.deviceId = String(meta.deviceId).trim();
            if (meta?.webId) client.webId = String(meta.webId).trim();
            if (meta?.fp) client.fp = String(meta.fp).trim();
            if (meta?.msToken && String(meta.msToken).trim().length >= 120) {
                client.msToken = String(meta.msToken).trim();
            }
            const prevUiReady = client.pageLoaded && client.hasInputBox;
            if (typeof meta?.hasBdms === "boolean") client.hasBdms = meta.hasBdms;
            if (typeof meta?.pageLoaded === "boolean") {
                client.reportsPageState = true;
                client.pageLoaded = meta.pageLoaded;
            }
            if (typeof meta?.hasInputBox === "boolean") {
                client.reportsPageState = true;
                client.hasInputBox = meta.hasInputBox;
            }
            if (meta?.extVersion) client.extVersion = String(meta.extVersion).trim();
            if (meta?.tabUrl) client.tabUrl = String(meta.tabUrl).trim();
            if (client.reportsPageState && (!client.hasInputBox || !client.pageLoaded)) {
                client.inputReadyAt = 0;
                if (prevUiReady || meta?.pageLoaded === false) {
                    client.fallbackReady = false;
                }
            } else if (this.isPageUiReady(client) && client.inputReadyAt === 0) {
                client.inputReadyAt = now;
            }
            client.lastSeen = now;
        }

        this.notifyReadyWaiters(client);

        if (client.pendingJobs.length > 0) {
            return { job: client.pendingJobs.shift() || null };
        }

        // 取消同一客户端上一次未结束的挂起轮询，避免旧连接占住 waiter
        if (client.waiter) {
            const oldWaiter = client.waiter;
            client.waiter = null;
            clearTimeout(oldWaiter.timer);
            oldWaiter.resolve(null);
        }

        const isInitializing = !this.isClientReady(client);
        const maxWait = isInitializing ? 1500 : 30_000;
        const safeWaitMs = Math.max(500, Math.min(maxWait, Number(waitMs) || 25_000));
        return await new Promise<{ job: ExtensionFetchJob | null }>((resolve) => {
            const timer = setTimeout(() => {
                if (client && client.waiter?.resolve === doneResolve) {
                    client.waiter = null;
                    client.lastSeen = Date.now();
                }
                resolve({ job: null });
            }, safeWaitMs);
            if (typeof timer.unref === "function") timer.unref();

            const doneResolve = (job: ExtensionFetchJob | null) => {
                if (client) {
                    client.lastSeen = Date.now();
                }
                resolve({ job });
            };

            client!.waiter = { resolve: doneResolve, timer };
        });
    }

    private dispatchJob(client: ExtensionClientState, job: ExtensionFetchJob) {
        if (client.waiter) {
            const waiter = client.waiter;
            client.waiter = null;
            clearTimeout(waiter.timer);
            waiter.resolve(job);
            return;
        }
        client.pendingJobs.push(job);
    }

    public async request(
        method: string,
        url: string,
        context: AccountContext,
        options: BrowserRequestOptions = {}
    ): Promise<BrowserResponse> {
        const client = this.findClientByToken(context.token);
        if (!client) {
            throw new Error("[DoubaoExtensionBridge] 未找到匹配当前账号的在线浏览器插件");
        }

        let finalUrl = url;
        let finalDeviceId = "";
        let msTokenLen = 0;
        try {
            const urlObj = new URL(url);
            urlObj.searchParams.delete("msToken");
            urlObj.searchParams.delete("a_bogus");
            if (client.msToken && client.msToken.length >= 120) {
                urlObj.searchParams.set("msToken", client.msToken);
                msTokenLen = client.msToken.length;
            }
            if (client.fp) {
                urlObj.searchParams.set("fp", client.fp);
            }
            if (client.webId) {
                urlObj.searchParams.set("web_id", client.webId);
                urlObj.searchParams.set("tea_uuid", client.webId);
            }
            const realDeviceId = client.deviceId || client.webId;
            if (realDeviceId) {
                urlObj.searchParams.set("device_id", realDeviceId);
            }
            finalDeviceId = urlObj.searchParams.get("device_id") || "none";
            finalUrl = urlObj.toString();
        } catch {
            // keep original url
        }

        const safeHeaders = sanitizeHeaders(options.headers);
        const alignedData = alignBodyFp(options.data, client.fp);
        const bodyStr =
            alignedData === undefined || alignedData === null
                ? undefined
                : typeof alignedData === "string"
                    ? alignedData
                    : JSON.stringify(alignedData);
        const upperMethod = (method || "GET").toUpperCase();
        const timeoutMs = Math.max(5000, Number(options.timeout || 60_000));
        const responseType: "stream" | "text" = options.responseType === "stream" ? "stream" : "text";
        const requestId = `ext_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;
        const pathname = (() => {
            try {
                return new URL(finalUrl).pathname;
            } catch {
                return finalUrl;
            }
        })();

        logger.info(
            `[DoubaoExtensionBridge] 发起插件请求 ${upperMethod} ${pathname} (client=${client.clientId}, msToken=${msTokenLen > 0 ? `len(${msTokenLen})` : "auto(bdms)"}, deviceId=${finalDeviceId}, fp=${client.fp ? `${client.fp.slice(0, 18)}...` : "none"})`
        );

        const job: ExtensionFetchJob = {
            requestId,
            method: upperMethod,
            url: finalUrl,
            headers: safeHeaders,
            body: upperMethod === "GET" || upperMethod === "HEAD" ? undefined : bodyStr,
            responseType,
            timeout: timeoutMs,
        };

        const startedAt = Date.now();
        client.activeRequests++;
        client.lastActivityAt = startedAt;
        if (responseType === "stream") {
            const stream = new PassThrough();
            return await new Promise<BrowserResponse>((resolveMeta, rejectMeta) => {
                const timeoutTimer = setTimeout(() => {
                    this.handleError({ requestId, error: "Extension bridge stream timeout" });
                }, timeoutMs);
                if (typeof timeoutTimer.unref === "function") timeoutTimer.unref();

                const pending: PendingExtensionRequest = {
                    requestId,
                    clientId: client.clientId,
                    token: context.token,
                    responseType: "stream",
                    startedAt,
                    timeoutTimer,
                    metaResolved: false,
                    status: 200,
                    statusText: "OK",
                    headers: {},
                    resolveMeta: (meta) => {
                        resolveMeta({
                            status: meta.status,
                            statusText: meta.statusText,
                            headers: meta.headers,
                            data: stream,
                        });
                    },
                    rejectMeta,
                    stream,
                    textChunks: [],
                    headBuffer: "",
                    headDecisionLogged: false,
                    finished: false,
                };
                this.pendingRequests.set(requestId, pending);
                this.dispatchJob(client, job);
            });
        }

        return await new Promise<BrowserResponse>((resolveText, rejectText) => {
            const timeoutTimer = setTimeout(() => {
                this.handleError({ requestId, error: "Extension bridge request timeout" });
            }, timeoutMs);
            if (typeof timeoutTimer.unref === "function") timeoutTimer.unref();

            const pending: PendingExtensionRequest = {
                requestId,
                clientId: client.clientId,
                token: context.token,
                responseType: "text",
                startedAt,
                timeoutTimer,
                metaResolved: false,
                status: 200,
                statusText: "OK",
                headers: {},
                resolveMeta: () => { },
                rejectMeta: rejectText,
                textChunks: [],
                resolveText,
                rejectText,
                headBuffer: "",
                headDecisionLogged: false,
                finished: false,
            };
            this.pendingRequests.set(requestId, pending);
            this.dispatchJob(client, job);
        });
    }

    public handleMeta(payload: { requestId?: string; status?: number; statusText?: string; headers?: Record<string, string> }) {
        const requestId = String(payload?.requestId || "");
        const pending = this.pendingRequests.get(requestId);
        if (!pending || pending.finished) return;

        pending.status = Number(payload?.status || 200);
        pending.statusText = String(payload?.statusText || "");
        pending.headers = payload?.headers && typeof payload.headers === "object" ? payload.headers : {};
        if (!pending.metaResolved) {
            pending.metaResolved = true;
            if (pending.responseType === "stream") {
                pending.resolveMeta({
                    status: pending.status,
                    statusText: pending.statusText,
                    headers: pending.headers,
                });
            }
        }
    }

    public handleChunk(payload: { requestId?: string; chunk?: string }) {
        const requestId = String(payload?.requestId || "");
        const pending = this.pendingRequests.get(requestId);
        if (!pending || pending.finished) return;
        const chunk = typeof payload?.chunk === "string" ? payload.chunk : "";
        if (!chunk) return;

        if (!pending.headDecisionLogged) {
            pending.headBuffer += chunk;
            if (isDoubaoRiskControlError(pending.headBuffer, pending.status)) {
                pending.headDecisionLogged = true;
                const detail = parseDoubaoRiskControlDetail(pending.headBuffer, pending.status);
                logger.warn(
                    `[DoubaoExtensionBridge] 插件请求命中风控 (+${Date.now() - pending.startedAt}ms): ${formatRiskControlDetail(detail)}`
                );
            } else if (pending.headBuffer.includes("SSE_ACK")) {
                pending.headDecisionLogged = true;
                logger.info(
                    `[DoubaoExtensionBridge] 插件请求已通过风控校验 (+${Date.now() - pending.startedAt}ms, SSE_ACK)`
                );
            } else if (pending.headBuffer.length > 4096) {
                pending.headDecisionLogged = true;
            }
        }

        if (pending.responseType === "stream") {
            if (!pending.metaResolved) {
                this.handleMeta({ requestId, status: pending.status, statusText: pending.statusText, headers: pending.headers });
            }
            if (pending.stream && !pending.stream.destroyed) {
                pending.stream.write(chunk);
            }
        } else {
            pending.textChunks.push(chunk);
        }
    }

    public handleDone(payload: { requestId?: string }) {
        const requestId = String(payload?.requestId || "");
        const pending = this.pendingRequests.get(requestId);
        if (!pending || pending.finished) return;

        pending.finished = true;
        clearTimeout(pending.timeoutTimer);
        this.finishPending(pending);

        if (pending.responseType === "stream") {
            if (!pending.metaResolved) {
                pending.metaResolved = true;
                pending.resolveMeta({
                    status: pending.status,
                    statusText: pending.statusText,
                    headers: pending.headers,
                });
            }
            if (pending.stream && !pending.stream.destroyed) {
                pending.stream.end();
            }
        } else {
            const rawText = pending.textChunks.join("");
            let data: any = rawText;
            try {
                data = JSON.parse(rawText);
            } catch {
                // keep raw text
            }
            if (!pending.headDecisionLogged && isDoubaoRiskControlError(data, pending.status)) {
                pending.headDecisionLogged = true;
                const detail = parseDoubaoRiskControlDetail(data, pending.status);
                logger.warn(
                    `[DoubaoExtensionBridge] 插件请求命中风控 (+${Date.now() - pending.startedAt}ms): ${formatRiskControlDetail(detail)}`
                );
            }
            pending.resolveText?.({
                status: pending.status,
                statusText: pending.statusText,
                headers: pending.headers,
                data,
            });
        }
    }

    public handleError(payload: { requestId?: string; error?: string }) {
        const requestId = String(payload?.requestId || "");
        const pending = this.pendingRequests.get(requestId);
        if (!pending || pending.finished) return;

        pending.finished = true;
        clearTimeout(pending.timeoutTimer);
        this.finishPending(pending);

        const err = new Error(`[DoubaoExtensionBridge] ${payload?.error || "Unknown extension error"}`);
        if (pending.responseType === "stream") {
            if (!pending.metaResolved) {
                pending.metaResolved = true;
                pending.rejectMeta(err);
            }
            if (pending.stream && !pending.stream.destroyed) {
                pending.stream.destroy(err);
            }
        } else {
            pending.rejectText?.(err);
        }
    }
}

export const doubaoExtensionBridge = new DoubaoExtensionBridge();

