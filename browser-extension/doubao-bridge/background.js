/**
 * @file background.js
 * @description 扩展后台 Service Worker，负责采集当前 Chrome 豆包登录态（sessionid / LARK_SUITE_ACCESS_TOKEN 真实 web_device_id / s_v_web_id / 全局兜底 msToken）、扩展版本号与页面/可见输入框就绪状态、维持对本地 Doubao Free API 服务的 HTTP 长轮询（旧自定义端口连不上时带 3s 超时探测自动回退 runtime-config.json）、将任务分发至豆包标签页执行，同时向弹窗提供状态与一键自测接口。
 */

const DEFAULT_SERVER_URL = "http://127.0.0.1:5566";
let pollLoopRunning = false;
let pollAbortController = null;
let lastState = {
    connected: false,
    serverUrl: DEFAULT_SERVER_URL,
    enabled: true,
    clientId: "",
    lastError: "",
    lastPollAt: 0,
    env: null,
};
const selfTestWaiters = new Map();

function maskToken(token) {
    const t = String(token || "");
    if (!t) return "none";
    if (t.length <= 8) return `${t.slice(0, 2)}...${t.slice(-2)}`;
    return `${t.slice(0, 4)}...${t.slice(-4)}`;
}

function decodeDeviceIdFromLarkToken(token) {
    if (!token) return "";
    try {
        const parts = token.split(".");
        if (parts.length < 2) return "";
        const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
        const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
        const json = atob(padded);
        const payload = JSON.parse(json);
        const raw = String(payload?.session_extra?.web_device_id || "").trim();
        return /^\d+$/.test(raw) ? raw : "";
    } catch {
        return "";
    }
}

let cachedRuntimeServerUrl = "";

async function loadRuntimeDefaultServerUrl() {
    if (cachedRuntimeServerUrl) return cachedRuntimeServerUrl;
    try {
        const res = await fetch(chrome.runtime.getURL("runtime-config.json"));
        if (res.ok) {
            const data = await res.json();
            const url = String(data?.serverUrl || "").trim().replace(/\/+$/, "");
            if (url) {
                cachedRuntimeServerUrl = url;
                return url;
            }
        }
    } catch {
        // ignore
    }
    return DEFAULT_SERVER_URL;
}

async function getConfig() {
    const stored = await chrome.storage.local.get(["customServerUrl", "enabled", "clientId"]);
    let clientId = stored.clientId;
    if (!clientId) {
        clientId = `chrome_${Math.random().toString(36).slice(2, 10)}`;
        await chrome.storage.local.set({ clientId });
    }
    const defaultUrl = await loadRuntimeDefaultServerUrl();
    const serverUrl = String(stored.customServerUrl || defaultUrl).trim().replace(/\/+$/, "");
    const enabled = stored.enabled !== false;
    return { serverUrl, runtimeDefaultUrl: defaultUrl, enabled, clientId };
}

async function findDoubaoTab() {
    const tabs = await chrome.tabs.query({ url: "https://www.doubao.com/*" });
    if (!tabs || tabs.length === 0) return null;
    const active = tabs.find((t) => t.active);
    return active || tabs[0];
}

async function readAllDoubaoCookies() {
    const [dUrl, dDomain, bUrl, bDomain, msGlobal] = await Promise.all([
        chrome.cookies.getAll({ url: "https://www.doubao.com/" }).catch(() => []),
        chrome.cookies.getAll({ domain: "doubao.com" }).catch(() => []),
        chrome.cookies.getAll({ url: "https://mssdk.bytedance.com/" }).catch(() => []),
        chrome.cookies.getAll({ domain: "bytedance.com" }).catch(() => []),
        chrome.cookies.getAll({ name: "msToken" }).catch(() => []),
    ]);
    const dedupe = (list) => {
        const map = new Map();
        for (const c of list || []) {
            if (!c || !c.name) continue;
            map.set(`${c.domain || ""}|${c.path || ""}|${c.name}`, c);
        }
        return [...map.values()];
    };
    return {
        doubaoCookies: dedupe([...dUrl, ...dDomain]),
        bytedanceCookies: dedupe([...bUrl, ...bDomain, ...msGlobal]),
    };
}

async function collectLiveEnv() {
    const tab = await findDoubaoTab();
    const { doubaoCookies, bytedanceCookies } = await readAllDoubaoCookies();

    const sessionCookie =
        doubaoCookies.find((c) => c.name === "sessionid") ||
        doubaoCookies.find((c) => c.name === "sessionid_ss") ||
        doubaoCookies.find((c) => c.name === "sid_tt");
    const fpCookie = doubaoCookies.find((c) => c.name === "s_v_web_id");
    const larkCookie = doubaoCookies.find((c) => c.name === "LARK_SUITE_ACCESS_TOKEN");
    const liveMsCookie = [...doubaoCookies, ...bytedanceCookies].find(
        (c) => String(c.name || "").toLowerCase() === "mstoken" && String(c.value || "").length >= 120
    );

    let pageEnv = {};
    if (tab && tab.id) {
        pageEnv = await chrome.tabs.sendMessage(tab.id, { type: "DOUBAO_EXT_ENV" }).catch(() => ({}));
    }

    const webId = String(pageEnv?.webId || "").trim();
    const deviceId = decodeDeviceIdFromLarkToken(larkCookie?.value || "") || webId;
    const fp = String(pageEnv?.fp || fpCookie?.value || "").trim();
    const msToken = String(liveMsCookie?.value || "").trim();

    return {
        tabId: tab?.id || null,
        tabUrl: String(pageEnv?.tabUrl || tab?.url || ""),
        sessionId: String(sessionCookie?.value || "").trim(),
        deviceId,
        webId,
        fp,
        msToken,
        hasBdms: Boolean(pageEnv?.hasBdms),
        pageLoaded: Boolean(pageEnv?.pageLoaded),
        hasInputBox: Boolean(pageEnv?.hasInputBox),
    };
}

async function postBridge(serverUrl, endpoint, payload) {
    try {
        await fetch(`${serverUrl}${endpoint}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
        });
    } catch {
        // ignore transient errors
    }
}

async function runPollLoop() {
    if (pollLoopRunning) return;
    pollLoopRunning = true;

    try {
        while (true) {
            const cfg = await getConfig();
            lastState.serverUrl = cfg.serverUrl;
            lastState.enabled = cfg.enabled;
            lastState.clientId = cfg.clientId;

            if (!cfg.enabled) {
                lastState.connected = false;
                await new Promise((r) => setTimeout(r, 2000));
                continue;
            }

            const env = await collectLiveEnv();
            lastState.env = {
                hasTab: Boolean(env.tabId),
                tabUrl: env.tabUrl,
                sessionMasked: maskToken(env.sessionId),
                deviceId: env.deviceId || "none",
                webId: env.webId || "none",
                fp: env.fp ? `${env.fp.slice(0, 18)}...` : "none",
                msTokenLen: env.msToken ? env.msToken.length : 0,
                hasBdms: env.hasBdms,
                pageLoaded: env.pageLoaded,
                hasInputBox: env.hasInputBox,
            };

            if (!env.tabId) {
                lastState.connected = false;
                lastState.lastError = "请先打开一个 https://www.doubao.com 标签页";
                await new Promise((r) => setTimeout(r, 800));
                continue;
            }
            if (!env.sessionId) {
                lastState.lastError = "未检测到豆包登录态 (sessionid)";
            }

            pollAbortController = new AbortController();
            try {
                const res = await fetch(`${cfg.serverUrl}/_ext/poll`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        clientId: cfg.clientId,
                        sessionId: env.sessionId,
                        deviceId: env.deviceId,
                        webId: env.webId,
                        fp: env.fp,
                        msToken: env.msToken,
                        hasBdms: env.hasBdms,
                        pageLoaded: env.pageLoaded,
                        hasInputBox: env.hasInputBox,
                        extVersion: chrome.runtime.getManifest?.()?.version || "",
                        tabUrl: env.tabUrl,
                    }),
                    signal: pollAbortController.signal,
                });

                if (!res.ok) {
                    throw new Error(`HTTP ${res.status}`);
                }

                const data = await res.json();
                lastState.connected = true;
                if (env.sessionId) lastState.lastError = "";
                lastState.lastPollAt = Date.now();

                if (data && data.job) {
                    const targetTab = await findDoubaoTab();
                    if (targetTab && targetTab.id) {
                        chrome.tabs.sendMessage(targetTab.id, { type: "DOUBAO_EXT_FETCH", job: data.job }).catch((err) => {
                            postBridge(cfg.serverUrl, "/_ext/error", {
                                requestId: data.job.requestId,
                                error: err?.message || "无法向豆包标签页投递任务",
                            });
                        });
                    } else {
                        await postBridge(cfg.serverUrl, "/_ext/error", {
                            requestId: data.job.requestId,
                            error: "未找到打开的豆包标签页",
                        });
                    }
                } else {
                    await new Promise((r) => setTimeout(r, 300));
                }
            } catch (err) {
                if (err && err.name === "AbortError") {
                    continue;
                }
                if (cfg.runtimeDefaultUrl && cfg.serverUrl !== cfg.runtimeDefaultUrl) {
                    const probeController = new AbortController();
                    const probeTimer = setTimeout(() => probeController.abort(), 3000);
                    try {
                        const probe = await fetch(`${cfg.runtimeDefaultUrl}/ping`, {
                            method: "GET",
                            signal: probeController.signal,
                        });
                        if (probe.ok) {
                            await chrome.storage.local.remove("customServerUrl");
                            lastState.serverUrl = cfg.runtimeDefaultUrl;
                            lastState.lastError = "";
                            continue;
                        }
                    } catch {
                        // ignore probe failure
                    } finally {
                        clearTimeout(probeTimer);
                    }
                }
                lastState.connected = false;
                lastState.lastError = err && err.message ? err.message : String(err);
                await new Promise((r) => setTimeout(r, 3000));
            } finally {
                pollAbortController = null;
            }
        }
    } finally {
        pollLoopRunning = false;
    }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.type) return false;

    if (msg.type === "DOUBAO_EXT_PING") {
        runPollLoop();
        sendResponse({ ok: true });
        return false;
    }

    if (
        msg.type === "DOUBAO_EXT_META" ||
        msg.type === "DOUBAO_EXT_CHUNK" ||
        msg.type === "DOUBAO_EXT_DONE" ||
        msg.type === "DOUBAO_EXT_ERROR"
    ) {
        const map = {
            DOUBAO_EXT_META: "/_ext/meta",
            DOUBAO_EXT_CHUNK: "/_ext/chunk",
            DOUBAO_EXT_DONE: "/_ext/done",
            DOUBAO_EXT_ERROR: "/_ext/error",
        };
        getConfig().then((cfg) => {
            postBridge(cfg.serverUrl, map[msg.type], msg);
        });
        sendResponse({ ok: true });
        return false;
    }

    if (msg.type === "DOUBAO_EXT_SELF_TEST_RESULT" && msg.testId) {
        const waiter = selfTestWaiters.get(msg.testId);
        if (waiter) {
            selfTestWaiters.delete(msg.testId);
            clearTimeout(waiter.timer);
            waiter.resolve(msg);
        }
        sendResponse({ ok: true });
        return false;
    }

    if (msg.type === "GET_STATE") {
        (async () => {
            const cfg = await getConfig();
            const env = await collectLiveEnv();
            lastState.serverUrl = cfg.serverUrl;
            lastState.enabled = cfg.enabled;
            lastState.clientId = cfg.clientId;
            lastState.env = {
                hasTab: Boolean(env.tabId),
                tabUrl: env.tabUrl,
                sessionMasked: maskToken(env.sessionId),
                deviceId: env.deviceId || "none",
                webId: env.webId || "none",
                fp: env.fp ? `${env.fp.slice(0, 18)}...` : "none",
                msTokenLen: env.msToken ? env.msToken.length : 0,
                hasBdms: env.hasBdms,
            };
            runPollLoop();
            sendResponse(lastState);
        })();
        return true;
    }

    if (msg.type === "SAVE_CONFIG") {
        (async () => {
            const serverUrl = String(msg.serverUrl || DEFAULT_SERVER_URL).trim().replace(/\/+$/, "");
            const enabled = msg.enabled !== false;
            await chrome.storage.local.set({ serverUrl, customServerUrl: serverUrl, enabled });
            if (pollAbortController) pollAbortController.abort();
            runPollLoop();
            sendResponse({ ok: true, serverUrl, enabled });
        })();
        return true;
    }

    if (msg.type === "RUN_SELF_TEST") {
        (async () => {
            const env = await collectLiveEnv();
            if (!env.tabId) {
                sendResponse({ ok: false, status: "NO_TAB", detail: "请先打开一个 https://www.doubao.com/chat/ 标签页并刷新" });
                return;
            }
            const testId = `test_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
            const result = await new Promise((resolve) => {
                const timer = setTimeout(() => {
                    selfTestWaiters.delete(testId);
                    resolve({ ok: false, status: "TIMEOUT", detail: "等待页面自测响应超时（请确认已刷新豆包页面）" });
                }, 18000);
                selfTestWaiters.set(testId, { resolve, timer });
                chrome.tabs
                    .sendMessage(env.tabId, {
                        type: "DOUBAO_EXT_SELF_TEST",
                        testId,
                        webId: env.webId,
                        deviceId: env.deviceId,
                        fp: env.fp,
                        msToken: env.msToken,
                    })
                    .catch((err) => {
                        clearTimeout(timer);
                        selfTestWaiters.delete(testId);
                        resolve({ ok: false, status: "SEND_ERROR", detail: err?.message || "请先刷新豆包页面以注入脚本" });
                    });
            });
            sendResponse(result);
        })();
        return true;
    }

    return false;
});

chrome.runtime.onInstalled.addListener(() => runPollLoop());
chrome.runtime.onStartup.addListener(() => runPollLoop());
runPollLoop();

