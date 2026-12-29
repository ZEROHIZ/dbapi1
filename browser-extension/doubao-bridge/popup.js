/**
 * @file popup.js
 * @description Doubao API Bridge 弹窗交互脚本，负责读取实时连接与豆包环境状态、保存本地服务地址、以及触发原生 Chrome MAIN world fetch() 生图自测。
 */

const connBadge = document.getElementById("connBadge");
const serverUrlInput = document.getElementById("serverUrl");
const saveBtn = document.getElementById("saveBtn");
const errHint = document.getElementById("errHint");
const envTab = document.getElementById("envTab");
const envSession = document.getElementById("envSession");
const envDeviceId = document.getElementById("envDeviceId");
const envWebId = document.getElementById("envWebId");
const envMsToken = document.getElementById("envMsToken");
const envBdms = document.getElementById("envBdms");
const testBtn = document.getElementById("testBtn");
const testResult = document.getElementById("testResult");

function renderState(state) {
    if (!state) return;
    if (document.activeElement !== serverUrlInput && state.serverUrl) {
        serverUrlInput.value = state.serverUrl;
    }

    if (state.connected) {
        connBadge.textContent = "已连接";
        connBadge.className = "badge ok";
    } else {
        connBadge.textContent = "未连接";
        connBadge.className = "badge err";
    }

    if (state.lastError) {
        errHint.style.display = "block";
        errHint.textContent = state.lastError;
    } else {
        errHint.style.display = "none";
    }

    const env = state.env || {};
    envTab.textContent = env.hasTab ? "已检测到" : "未打开";
    envSession.textContent = env.sessionMasked || "none";
    envDeviceId.textContent = env.deviceId || "none";
    envWebId.textContent = env.webId || "none";
    envMsToken.textContent = env.msTokenLen ? `len(${env.msTokenLen})` : "none";
    envBdms.textContent = env.hasBdms ? "就绪" : "未就绪";
}

function refreshState() {
    chrome.runtime.sendMessage({ type: "GET_STATE" }, (res) => {
        if (!chrome.runtime.lastError && res) {
            renderState(res);
        }
    });
}

saveBtn.addEventListener("click", () => {
    const serverUrl = serverUrlInput.value.trim();
    saveBtn.textContent = "重连中...";
    chrome.runtime.sendMessage({ type: "SAVE_CONFIG", serverUrl, enabled: true }, () => {
        setTimeout(() => {
            saveBtn.textContent = "保存并重连";
            refreshState();
        }, 400);
    });
});

testBtn.addEventListener("click", () => {
    testBtn.disabled = true;
    testBtn.textContent = "正在通过本页 fetch() 发送生图测试...";
    testResult.className = "result";
    testResult.textContent = "";

    chrome.runtime.sendMessage({ type: "RUN_SELF_TEST" }, (res) => {
        testBtn.disabled = false;
        testBtn.textContent = "本页直发测试生图 (原生 fetch)";
        if (chrome.runtime.lastError || !res) {
            testResult.className = "result err";
            testResult.textContent = `测试失败: ${chrome.runtime.lastError?.message || "无响应"}`;
            return;
        }
        testResult.className = res.ok ? "result ok" : "result err";
        testResult.textContent = `[${res.status}] (${res.elapsedMs || 0}ms) ${res.detail || ""}`;
    });
});

refreshState();
setInterval(refreshState, 2500);

