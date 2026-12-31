/**
 * @file page-bridge.js
 * @description 注入到 https://www.doubao.com MAIN world 的桥接脚本，在真实浏览器页面环境中执行原生 window.fetch()（自动携带 Cookie / bdms 签名 / x-tt-passport-csrf-token）并流式回传响应分片，统一复用 findVisibleInputBox() 上报可见输入框就绪状态并触发页面交互预热，支持 config/pull 显式预热同步与首次预热间隔缓冲，同时提供一键生图自测能力。
 */

(() => {
    if (window.__doubaoExtBridgeLoaded) return;
    window.__doubaoExtBridgeLoaded = true;

    const RELAY_SOURCE = "doubao-ext-relay";
    const PAGE_SOURCE = "doubao-ext-page";
    const DOUBAO_PC_VERSION = "3.51.5";

    let pageWarmedAt = 0;
    let pageWarmupRequests = 0;
    let lastPageWarmupInfo = "";
    let pageWarmupPromise = null;

    function postToRelay(msg) {
        window.postMessage({ source: PAGE_SOURCE, ...msg }, "*");
    }

    function simulatePageInteraction() {
        try {
            const target = findVisibleInputBox() || document.body;
            if (!target) return;
            const rect = target.getBoundingClientRect ? target.getBoundingClientRect() : { left: 400, top: 400, width: 100, height: 40 };
            const x = Math.round(rect.left + Math.max(10, (rect.width || 60) / 2));
            const y = Math.round(rect.top + Math.max(10, (rect.height || 30) / 2));
            const baseOpts = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y };
            if (typeof PointerEvent === "function") {
                target.dispatchEvent(new PointerEvent("pointermove", baseOpts));
                target.dispatchEvent(new PointerEvent("pointerdown", { ...baseOpts, button: 0, buttons: 1 }));
                target.dispatchEvent(new PointerEvent("pointerup", { ...baseOpts, button: 0, buttons: 0 }));
            }
            target.dispatchEvent(new MouseEvent("mousemove", baseOpts));
            target.dispatchEvent(new MouseEvent("mousedown", { ...baseOpts, button: 0, buttons: 1 }));
            target.dispatchEvent(new MouseEvent("mouseup", { ...baseOpts, button: 0, buttons: 0 }));
            target.dispatchEvent(new MouseEvent("click", { ...baseOpts, button: 0 }));
            if (typeof target.focus === "function") {
                target.focus({ preventScroll: true });
            }
        } catch {
            // ignore
        }
    }

    async function ensurePageWarmup(meta, settleDelayMs = 600) {
        if (pageWarmedAt > 0) {
            pageWarmupRequests++;
            return false;
        }
        if (pageWarmupPromise) {
            await pageWarmupPromise;
            pageWarmupRequests++;
            return false;
        }

        pageWarmupPromise = (async () => {
            simulatePageInteraction();
            const env = readPageEnv();
            const webId = (meta && meta.webId) || env.webId || "";
            const deviceId = (meta && meta.deviceId) || webId;
            const fp = (meta && meta.fp) || env.fp || "";
            const msToken = (meta && meta.msToken) || "";
            const url = new URL("https://www.doubao.com/alice/user/config/pull");
            url.searchParams.set("version_code", "20800");
            url.searchParams.set("language", "zh");
            url.searchParams.set("device_platform", "web");
            url.searchParams.set("doubao_device_platform", "web");
            url.searchParams.set("aid", "497858");
            url.searchParams.set("os", "windows");
            url.searchParams.set("real_aid", "497858");
            url.searchParams.set("pkg_type", "release_version");
            if (deviceId) url.searchParams.set("device_id", deviceId);
            url.searchParams.set("pc_version", DOUBAO_PC_VERSION);
            url.searchParams.set("doubao_pc_version", DOUBAO_PC_VERSION);
            if (webId) {
                url.searchParams.set("web_id", webId);
                url.searchParams.set("tea_uuid", webId);
            }
            url.searchParams.set("region", "CN");
            url.searchParams.set("sys_region", "CN");
            url.searchParams.set("samantha_web", "1");
            url.searchParams.set("web_platform", "browser");
            url.searchParams.set("use-olympus-account", "1");
            url.searchParams.set("web_tab_id", randomUuid());
            if (fp) url.searchParams.set("fp", fp);
            if (msToken && msToken.length >= 120) url.searchParams.set("msToken", msToken);

            try {
                const res = await window.fetch(url.toString(), {
                    method: "POST",
                    headers: attachCsrfHeader({
                        "Content-Type": "application/json",
                        Accept: "application/json, text/plain, */*",
                        "agw-js-conv": "str",
                    }),
                    body: JSON.stringify({ objects: [145], reason: 2 }),
                    credentials: "include",
                });
                lastPageWarmupInfo = `config/pull HTTP ${res.status}`;
            } catch (err) {
                lastPageWarmupInfo = `config/pull 异常: ${err && err.message ? err.message : String(err)}`;
            }
            pageWarmedAt = Date.now();
            pageWarmupRequests = 1;
            if (settleDelayMs > 0) {
                await new Promise((r) => setTimeout(r, settleDelayMs));
            }
        })();

        try {
            await pageWarmupPromise;
        } finally {
            pageWarmupPromise = null;
        }
        return true;
    }

    function resetPageWarmupOnRisk() {
        if (pageWarmedAt <= 0) return "";
        const lifespanSec = ((Date.now() - pageWarmedAt) / 1000).toFixed(1);
        const reqs = pageWarmupRequests;
        pageWarmedAt = 0;
        pageWarmupRequests = 0;
        return `预热持续 ${lifespanSec}s（${reqs} 次请求）后失效，下次将重新预热`;
    }

    function readCookieValue(name) {
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const m = document.cookie.match(new RegExp("(?:^|;\\s*)" + escaped + "=([^;]+)"));
        return m && m[1] ? decodeURIComponent(m[1]) : "";
    }

    function findVisibleInputBox() {
        try {
            const nodes = document.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"]');
            for (const el of nodes) {
                const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
                if (!rect || rect.width <= 0 || rect.height <= 0) continue;
                const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
                if (style && (style.display === "none" || style.visibility === "hidden")) continue;
                return el;
            }
        } catch {
            // ignore
        }
        return null;
    }

    function hasVisibleInputBox() {
        return Boolean(findVisibleInputBox());
    }

    function readPageEnv() {
        let webId = "";
        try {
            webId = String(JSON.parse(localStorage.getItem("samantha_web_web_id") || "{}").web_id || "");
        } catch {
            // ignore
        }
        return {
            webId,
            fp: readCookieValue("s_v_web_id"),
            hasBdms: typeof window.bdms !== "undefined",
            pageLoaded: document.readyState === "complete",
            hasInputBox: hasVisibleInputBox(),
            tabUrl: location.href,
        };
    }

    function attachCsrfHeader(headers) {
        const out = { ...(headers || {}) };
        const hasCsrf = Object.keys(out).some((k) => k.toLowerCase() === "x-tt-passport-csrf-token");
        if (!hasCsrf) {
            const csrf = readCookieValue("passport_csrf_token");
            if (csrf) out["x-tt-passport-csrf-token"] = csrf;
        }
        return out;
    }

    function randomUuid() {
        if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
            return crypto.randomUUID();
        }
        return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
            const r = (Math.random() * 16) | 0;
            const v = c === "x" ? r : (r & 0x3) | 0x8;
            return v.toString(16);
        });
    }

    async function handleFetchJob(job) {
        const requestId = job.requestId;
        const headers = attachCsrfHeader(job.headers);
        const controller = new AbortController();
        const timeoutMs = Math.max(5000, Number(job.timeout || 60000));
        const timer = setTimeout(() => controller.abort(), timeoutMs);

        const isExplicitWarmup = typeof job.url === "string" && job.url.includes("/alice/user/config/pull");
        try {
            if (isExplicitWarmup) {
                simulatePageInteraction();
            } else if (typeof job.url === "string" && job.url.includes("/chat/completion")) {
                let meta = {};
                try {
                    const u = new URL(job.url);
                    meta = {
                        webId: u.searchParams.get("web_id") || "",
                        deviceId: u.searchParams.get("device_id") || "",
                        fp: u.searchParams.get("fp") || "",
                        msToken: u.searchParams.get("msToken") || "",
                    };
                } catch {
                    // ignore
                }
                await ensurePageWarmup(meta);
            }

            const res = await window.fetch(job.url, {
                method: job.method || "GET",
                headers,
                body: job.method === "GET" || job.method === "HEAD" ? undefined : job.body,
                credentials: "include",
                signal: controller.signal,
            });

            if (isExplicitWarmup) {
                pageWarmedAt = Date.now();
                pageWarmupRequests = 0;
                lastPageWarmupInfo = `config/pull HTTP ${res.status}`;
            }

            const metaHeaders = {};
            res.headers.forEach((v, k) => {
                metaHeaders[k] = v;
            });

            postToRelay({
                type: "DOUBAO_EXT_META",
                requestId,
                status: res.status,
                statusText: res.statusText || "",
                headers: metaHeaders,
            });

            if (!res.body) {
                const text = await res.text();
                if (text) {
                    postToRelay({ type: "DOUBAO_EXT_CHUNK", requestId, chunk: text });
                }
                postToRelay({ type: "DOUBAO_EXT_DONE", requestId });
                return;
            }

            const reader = res.body.getReader();
            const decoder = new TextDecoder("utf-8");
            let headBuf = "";
            let riskChecked = false;
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (value && value.byteLength > 0) {
                    const chunk = decoder.decode(value, { stream: true });
                    if (chunk) {
                        if (!riskChecked && typeof job.url === "string" && job.url.includes("/chat/completion")) {
                            headBuf += chunk;
                            if (headBuf.includes("710022004") || headBuf.includes("shark_admin")) {
                                riskChecked = true;
                                resetPageWarmupOnRisk();
                            } else if (headBuf.includes("SSE_ACK") || headBuf.length > 4096) {
                                riskChecked = true;
                            }
                        }
                        postToRelay({ type: "DOUBAO_EXT_CHUNK", requestId, chunk });
                    }
                }
            }
            const tail = decoder.decode();
            if (tail) {
                postToRelay({ type: "DOUBAO_EXT_CHUNK", requestId, chunk: tail });
            }
            postToRelay({ type: "DOUBAO_EXT_DONE", requestId });
        } catch (err) {
            postToRelay({
                type: "DOUBAO_EXT_ERROR",
                requestId,
                error: err && err.message ? err.message : String(err),
            });
        } finally {
            clearTimeout(timer);
        }
    }

    async function handleSelfTest(payload) {
        const testId = payload.testId;
        const startedAt = Date.now();
        const env = readPageEnv();
        const webId = payload.webId || env.webId || "";
        const deviceId = payload.deviceId || webId;
        const fp = payload.fp || env.fp || "";
        const msToken = payload.msToken || "";

        if (!env.hasBdms) {
            postToRelay({
                type: "DOUBAO_EXT_SELF_TEST_RESULT",
                testId,
                ok: false,
                status: "NO_BDMS",
                elapsedMs: Date.now() - startedAt,
                detail: "当前页面未检测到 window.bdms，请刷新豆包页面后重试",
            });
            return;
        }

        const warmedNow = await ensurePageWarmup({ webId, deviceId, fp, msToken });

        const nowMs = Date.now();
        const localConvId = `local_${nowMs}${Math.floor(Math.random() * 10000)}`;
        const url = new URL("https://www.doubao.com/chat/completion");
        url.searchParams.set("aid", "497858");
        if (deviceId) url.searchParams.set("device_id", deviceId);
        url.searchParams.set("device_platform", "web");
        url.searchParams.set("doubao_device_platform", "web");
        url.searchParams.set("doubao_pc_version", DOUBAO_PC_VERSION);
        if (fp) url.searchParams.set("fp", fp);
        url.searchParams.set("language", "zh");
        url.searchParams.set("os", "windows");
        url.searchParams.set("pc_version", DOUBAO_PC_VERSION);
        url.searchParams.set("pkg_type", "release_version");
        url.searchParams.set("real_aid", "497858");
        url.searchParams.set("region", "CN");
        url.searchParams.set("samantha_web", "1");
        url.searchParams.set("sys_region", "CN");
        if (webId) url.searchParams.set("tea_uuid", webId);
        url.searchParams.set("tz_name", "Asia/Shanghai");
        url.searchParams.set("use-olympus-account", "1");
        url.searchParams.set("version_code", "20800");
        if (webId) url.searchParams.set("web_id", webId);
        url.searchParams.set("web_platform", "browser");
        url.searchParams.set("web_tab_id", randomUuid());
        if (msToken && msToken.length >= 120) {
            url.searchParams.set("msToken", msToken);
        }

        const body = {
            client_meta: {
                local_conversation_id: localConvId,
                conversation_id: "",
                bot_id: "7338286299411103781",
                last_section_id: "",
                last_message_index: null,
                local_permissions: [
                    { permission_name: "ACCESS_COARSE_LOCATION", status: 3 },
                    { permission_name: "ACCESS_FINE_LOCATION", status: 3 },
                    { permission_name: "ACCESS_BACKGROUND_LOCATION", status: 3 },
                ],
            },
            messages: [
                {
                    local_message_id: randomUuid(),
                    content_block: [
                        {
                            block_type: 10000,
                            content: {
                                text_block: {
                                    text: "生成图片：一只橘猫在窗台晒太阳，比例 1:1",
                                    icon_url: "",
                                    icon_url_dark: "",
                                    summary: "",
                                },
                                pc_event_block: "",
                            },
                            block_id: randomUuid(),
                            parent_id: "",
                            meta_info: [],
                            extra_info: {},
                            append_fields: [],
                        },
                    ],
                    message_status: 0,
                },
            ],
            option: {
                send_message_scene: "",
                create_time_ms: nowMs,
                collect_id: "",
                is_audio: false,
                answer_with_suggest: false,
                tts_switch: false,
                need_deep_think: 0,
                click_clear_context: false,
                from_suggest: false,
                is_regen: false,
                is_replace: false,
                is_from_click_option: false,
                is_from_click_softlink: false,
                disable_sse_cache: false,
                select_text_action: "",
                is_select_text: false,
                resend_for_regen: false,
                scene_type: 0,
                unique_key: randomUuid(),
                start_seq: 0,
                need_create_conversation: true,
                conversation_init_option: { need_ack_conversation: true },
                regen_query_id: [],
                edit_query_id: [],
                regen_instruction: "",
                no_replace_for_regen: false,
                message_from: 0,
                shared_app_name: "",
                shared_app_id: "",
                sse_recv_event_options: { support_chunk_delta: true },
                support_lazy_fetch_stream: true,
                is_ai_playground: false,
                is_old_user: true,
                general_task_param: { server_do_compare: true },
                queue_client_state: { queue_enabled: true, queue_is_empty: true, queue_submit_mode: 2 },
                recovery_option: {
                    is_recovery: false,
                    req_create_time_sec: Math.floor(nowMs / 1000),
                    append_sse_event_scene: 0,
                },
                message_storage_type: 0,
                related_deleted_message_ids: {},
                connector_info_list: [],
                model_config: { model_item_key: "", model_extra_params: {} },
                aggregate_params: {
                    mention_skill_list: "[]",
                    mention_plugin_list: "[]",
                    mention_ext: "[{}]",
                    conversation_mode: "1",
                    mode_id: "",
                    model_item_key: "",
                    agent_mode: "",
                    reasoning_effort: "",
                    provider_id: "",
                },
                conversation_mode: 1,
            },
            chat_ability: {
                ability_type: 3,
                ability_param: JSON.stringify({
                    ability_param: {
                        model: "Seedream 5.5",
                        ratio: "1:1",
                        input_box_content: {
                            user_input_content: "一只橘猫在窗台晒太阳",
                            reply_message_format: "生成图片：%s",
                        },
                    },
                    ability_type: 1,
                }),
            },
            user_context: [],
            ext: {
                answer_with_suggest: "0",
                sub_conv_firstmet_type: "1",
                general_task_param: '{"server_do_compare":true}',
                collection_id: "",
                is_finish: "1",
                conversation_init_option: '{"need_ack_conversation":true}',
                commerce_credit_config_enable: "0",
                fp,
            },
        };

        const headers = attachCsrfHeader({
            "Content-Type": "application/json",
            Accept: "*/*",
            "agw-js-conv": "str, str",
            "x-flow-trace": `04-${randomUuid()}-${randomUuid().slice(0, 16)}-01`,
        });

        try {
            const res = await window.fetch(url.toString(), {
                method: "POST",
                headers,
                body: JSON.stringify(body),
                credentials: "include",
            });

            if (!res.body) {
                const text = await res.text();
                postToRelay({
                    type: "DOUBAO_EXT_SELF_TEST_RESULT",
                    testId,
                    ok: false,
                    status: `HTTP_${res.status}`,
                    elapsedMs: Date.now() - startedAt,
                    detail: text.slice(0, 240),
                });
                return;
            }

            const reader = res.body.getReader();
            const decoder = new TextDecoder("utf-8");
            let buf = "";
            let result = null;
            while (buf.length < 4096 && Date.now() - startedAt < 15000) {
                const { done, value } = await reader.read();
                if (done) break;
                buf += decoder.decode(value, { stream: true });
                if (buf.includes("710022004") || buf.includes("shark_admin")) {
                    const warmupNote = resetPageWarmupOnRisk();
                    result = {
                        ok: false,
                        status: "RISK_CONTROL_710022004",
                        detail: `插件原生 fetch() 仍命中 710022004 风控${warmedNow ? `（刚执行预热: ${lastPageWarmupInfo}）` : ""}${warmupNote ? ` | ${warmupNote}` : ""}`,
                    };
                    break;
                }
                if (buf.includes("SSE_ACK")) {
                    const aliveSec = pageWarmedAt > 0 ? ((Date.now() - pageWarmedAt) / 1000).toFixed(1) : "0";
                    result = {
                        ok: true,
                        status: "SSE_ACK_PASSED",
                        detail: `通过风控校验！${warmedNow ? `本次已自动预热(${lastPageWarmupInfo})` : `复用预热中(已持续 ${aliveSec}s / 第 ${pageWarmupRequests} 次)`}`,
                    };
                    break;
                }
            }
            try {
                await reader.cancel();
            } catch {
                // ignore
            }

            postToRelay({
                type: "DOUBAO_EXT_SELF_TEST_RESULT",
                testId,
                ...(result || {
                    ok: false,
                    status: `HTTP_${res.status}`,
                    detail: buf.replace(/\s+/g, " ").slice(0, 240) || "未收到 SSE_ACK 或风控信号",
                }),
                elapsedMs: Date.now() - startedAt,
            });
        } catch (err) {
            postToRelay({
                type: "DOUBAO_EXT_SELF_TEST_RESULT",
                testId,
                ok: false,
                status: "FETCH_ERROR",
                elapsedMs: Date.now() - startedAt,
                detail: err && err.message ? err.message : String(err),
            });
        }
    }

    window.addEventListener("message", (event) => {
        if (event.source !== window) return;
        const msg = event.data;
        if (!msg || msg.source !== RELAY_SOURCE) return;

        if (msg.type === "DOUBAO_EXT_ENV") {
            postToRelay({ type: "DOUBAO_EXT_ENV_REPLY", reqId: msg.reqId, env: readPageEnv() });
        } else if (msg.type === "DOUBAO_EXT_FETCH" && msg.job) {
            handleFetchJob(msg.job);
        } else if (msg.type === "DOUBAO_EXT_SELF_TEST") {
            handleSelfTest(msg);
        }
    });
})();

