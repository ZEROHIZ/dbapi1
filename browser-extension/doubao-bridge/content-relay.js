/**
 * @file content-relay.js
 * @description 豆包页面隔离世界内容脚本，负责在 background service worker 与 MAIN world 的 page-bridge.js 之间双向转发消息，并每 10 秒发送轻量心跳保持 service worker 在线。
 */

(() => {
    const RELAY_SOURCE = "doubao-ext-relay";
    const PAGE_SOURCE = "doubao-ext-page";
    const envWaiters = new Map();

    window.addEventListener("message", (event) => {
        if (event.source !== window) return;
        const msg = event.data;
        if (!msg || msg.source !== PAGE_SOURCE) return;

        if (msg.type === "DOUBAO_EXT_ENV_REPLY" && msg.reqId) {
            const waiter = envWaiters.get(msg.reqId);
            if (waiter) {
                envWaiters.delete(msg.reqId);
                clearTimeout(waiter.timer);
                waiter.resolve(msg.env || {});
            }
            return;
        }

        if (
            msg.type === "DOUBAO_EXT_META" ||
            msg.type === "DOUBAO_EXT_CHUNK" ||
            msg.type === "DOUBAO_EXT_DONE" ||
            msg.type === "DOUBAO_EXT_ERROR" ||
            msg.type === "DOUBAO_EXT_SELF_TEST_RESULT"
        ) {
            chrome.runtime.sendMessage(msg).catch(() => {});
        }
    });

    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
        if (!msg || !msg.type) return false;

        if (msg.type === "DOUBAO_EXT_ENV") {
            const reqId = `env_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
            const timer = setTimeout(() => {
                if (envWaiters.has(reqId)) {
                    envWaiters.delete(reqId);
                    sendResponse({});
                }
            }, 2500);
            envWaiters.set(reqId, { resolve: sendResponse, timer });
            window.postMessage({ source: RELAY_SOURCE, type: "DOUBAO_EXT_ENV", reqId }, "*");
            return true;
        }

        if (msg.type === "DOUBAO_EXT_FETCH" && msg.job) {
            window.postMessage({ source: RELAY_SOURCE, type: "DOUBAO_EXT_FETCH", job: msg.job }, "*");
            sendResponse({ ok: true });
            return false;
        }

        if (msg.type === "DOUBAO_EXT_SELF_TEST") {
            window.postMessage({ source: RELAY_SOURCE, ...msg }, "*");
            sendResponse({ ok: true });
            return false;
        }

        return false;
    });

    // 轻量保活心跳，防止 MV3 service worker 在豆包页打开期间休眠
    setInterval(() => {
        chrome.runtime.sendMessage({ type: "DOUBAO_EXT_PING" }).catch(() => {});
    }, 10000);
})();

