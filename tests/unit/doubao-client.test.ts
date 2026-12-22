/**
 * @file doubao-client.test.ts
 * @description 豆包风控识别、完整 Cookie 合并、请求模式标准化及 SSE 响应流前置嗅探纯函数单元测试。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "stream";
import {
    buildCookieHeader,
    formatRiskControlDetail,
    isDoubaoRiskControlError,
    normalizeDoubaoBrowserWindowMode,
    normalizeDoubaoRequestMode,
    parseDoubaoRiskControlDetail,
    peekStreamForRiskControl,
    refreshDoubaoReplayFields,
} from "../../src/doubao/risk-control.ts";

async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8"));
    }
    return Buffer.concat(chunks).toString("utf8");
}

test("buildCookieHeader 合并浏览器 Cookie、按小写去重并强制以 token 覆盖 sessionid", () => {
    const header = buildCookieHeader("new-token-123", [
        { name: "ttwid", value: "abc" },
        { name: "s_v_web_id", value: "verify_123" },
        { name: "SessionId", value: "old-token" },
        { name: "SESSIONID_SS", value: "old-ss" },
        { name: "odin_tt", value: "odin-val" },
    ]);

    const pairs = header.split("; ");
    const map = new Map(pairs.map((p) => {
        const idx = p.indexOf("=");
        return [p.slice(0, idx).toLowerCase(), p.slice(idx + 1)];
    }));

    assert.equal(map.get("ttwid"), "abc");
    assert.equal(map.get("s_v_web_id"), "verify_123");
    assert.equal(map.get("odin_tt"), "odin-val");
    assert.equal(map.get("sessionid"), "new-token-123");
    assert.equal(map.get("sessionid_ss"), "new-token-123");
    assert.equal(pairs.filter((p) => p.toLowerCase().startsWith("sessionid=")).length, 1);
    assert.equal(pairs.filter((p) => p.toLowerCase().startsWith("sessionid_ss=")).length, 1);
});

test("normalizeDoubaoRequestMode 规范化三档模式并默认回退为 auto", () => {
    assert.equal(normalizeDoubaoRequestMode("protocol"), "protocol");
    assert.equal(normalizeDoubaoRequestMode("BROWSER"), "browser");
    assert.equal(normalizeDoubaoRequestMode(" auto "), "auto");
    assert.equal(normalizeDoubaoRequestMode("unknown"), "auto");
    assert.equal(normalizeDoubaoRequestMode(undefined), "auto");
});

test("isDoubaoRiskControlError 准确识别 710022004/shark_admin/verify 与 429 并排除无关错误", () => {
    const realRiskPayload = {
        error_code: 710022004,
        error_msg: "rate limited",
        extra: {
            decision: JSON.stringify({
                code: "10000",
                from: "shark_admin",
                type: "verify",
                subtype: "semantic_reasoning",
                verify_scene: "doubao_message_web",
            }),
        },
    };
    assert.equal(isDoubaoRiskControlError(realRiskPayload), true);
    assert.equal(isDoubaoRiskControlError("ok", 429), true);
    assert.equal(
        isDoubaoRiskControlError('Internal-ErrorX:code=710012000 message=[user invalid] Invalid User ID', 200),
        false
    );
    assert.equal(
        isDoubaoRiskControlError('event: SSE_ACK\ndata: {"ack_client_meta":{"conversation_id":"123"}}\n\n', 200),
        false
    );
});

test("peekStreamForRiskControl 拦截含 STREAM_ERROR 710022004 的风控流", async () => {
    const raw = new PassThrough();
    const peekPromise = peekStreamForRiskControl(raw, "text/event-stream", 200, 1000);
    raw.write(
        'event: STREAM_ERROR\ndata: {"error_code":710022004,"error_msg":"rate limited","extra":{"decision":"{\\"from\\":\\"shark_admin\\",\\"type\\":\\"verify\\"}"}}\n\n'
    );

    const res = await peekPromise;
    assert.equal(res.isRiskControl, true);
});

test("peekStreamForRiskControl 对正常 SSE 流零字节丢失重放", async () => {
    const raw = new PassThrough();
    const part1 = "event: SSE_HEARTBEAT\ndata: {}\n\n";
    const part2 = 'event: SSE_ACK\ndata: {"ack_client_meta":{"conversation_id":"999"}}\n\n';
    const part3 = 'event: STREAM_MSG_NOTIFY\ndata: {"content":"hello"}\n\n';

    const peekPromise = peekStreamForRiskControl(raw, "text/event-stream", 200, 1000);
    raw.write(part1);
    raw.write(part2);

    const res = await peekPromise;
    assert.equal(res.isRiskControl, false);

    // 后续分片仍应完整流向 replayStream
    setImmediate(() => {
        raw.write(part3);
        raw.end();
    });

    const full = await readAll(res.replayStream);
    assert.equal(full, part1 + part2 + part3);
});

test("parseDoubaoRiskControlDetail 与 formatRiskControlDetail 解析 extra.decision 嵌套明细", async () => {
    const ssePayload =
        'event: STREAM_ERROR\ndata: {"error_code":710022004,"error_msg":"rate limited","extra":{"decision":"{\\"from\\":\\"shark_admin\\",\\"type\\":\\"verify\\",\\"subtype\\":\\"semantic_reasoning\\",\\"verify_scene\\":\\"doubao_message_web\\",\\"log_id\\":\\"20261222ABC\\"}"}}\n\n';
    const detail = parseDoubaoRiskControlDetail(ssePayload, 200);
    assert.ok(detail);
    assert.equal(detail.errorCode, 710022004);
    assert.equal(detail.errorMsg, "rate limited");
    assert.equal(detail.from, "shark_admin");
    assert.equal(detail.type, "verify");
    assert.equal(detail.subtype, "semantic_reasoning");
    assert.equal(detail.verifyScene, "doubao_message_web");
    assert.equal(detail.logId, "20261222ABC");

    const formatted = formatRiskControlDetail(detail);
    assert.match(formatted, /code=710022004/);
    assert.match(formatted, /from=shark_admin/);
    assert.match(formatted, /type=verify/);
    assert.match(formatted, /subtype=semantic_reasoning/);
    assert.match(formatted, /scene=doubao_message_web/);
    assert.match(formatted, /log_id=20261222ABC/);

    const raw = new PassThrough();
    const peekPromise = peekStreamForRiskControl(raw, "text/event-stream", 200, 1000);
    raw.write(ssePayload);
    const res = await peekPromise;
    assert.equal(res.isRiskControl, true);
    assert.equal(res.detail?.verifyScene, "doubao_message_web");
    assert.match(res.reason || "", /subtype=semantic_reasoning/);
});

test("refreshDoubaoReplayFields 刷新幂等标识且不修改原对象与已有会话 ID", () => {
    const original = {
        client_meta: {
            local_conversation_id: "local_123456",
            conversation_id: "38461509777053954",
            bot_id: "7338286299411103781",
        },
        messages: [
            {
                local_message_id: "orig-msg-id",
                content_block: [
                    { block_type: 10000, block_id: "orig-block-1", parent_id: "" },
                    { block_type: 10001, block_id: "orig-block-2", parent_id: "orig-block-1" },
                ],
            },
        ],
        option: {
            unique_key: "orig-unique-key",
            create_time_ms: 1700000000000,
            recovery_option: {
                req_create_time_sec: 1700000000,
            },
        },
    };

    const refreshed = refreshDoubaoReplayFields(original);
    assert.notEqual(refreshed.client_meta.local_conversation_id, "local_123456");
    assert.match(refreshed.client_meta.local_conversation_id, /^local_\d+$/);
    assert.equal(refreshed.client_meta.conversation_id, "38461509777053954");
    assert.notEqual(refreshed.messages[0].local_message_id, "orig-msg-id");
    assert.notEqual(refreshed.messages[0].content_block[0].block_id, "orig-block-1");
    assert.notEqual(refreshed.messages[0].content_block[1].block_id, "orig-block-2");
    assert.equal(
        refreshed.messages[0].content_block[1].parent_id,
        refreshed.messages[0].content_block[0].block_id
    );
    assert.notEqual(refreshed.option.unique_key, "orig-unique-key");
    assert.notEqual(refreshed.option.create_time_ms, 1700000000000);
    assert.notEqual(refreshed.option.recovery_option.req_create_time_sec, 1700000000);

    // 原对象不得被原地修改
    assert.equal(original.client_meta.local_conversation_id, "local_123456");
    assert.equal(original.messages[0].local_message_id, "orig-msg-id");
    assert.equal(original.messages[0].content_block[0].block_id, "orig-block-1");
    assert.equal(original.option.unique_key, "orig-unique-key");
});

test("normalizeDoubaoBrowserWindowMode 兼容显式三档模式、旧版布尔值与平台默认", () => {
    assert.equal(normalizeDoubaoBrowserWindowMode("visible", true, "linux"), "visible");
    assert.equal(normalizeDoubaoBrowserWindowMode("OFFSCREEN", true, "linux"), "offscreen");
    assert.equal(normalizeDoubaoBrowserWindowMode("headless", false, "win32"), "headless");
    assert.equal(normalizeDoubaoBrowserWindowMode(undefined, true, "win32"), "headless");
    assert.equal(normalizeDoubaoBrowserWindowMode(undefined, false, "linux"), "offscreen");
    assert.equal(normalizeDoubaoBrowserWindowMode(undefined, undefined, "win32"), "offscreen");
    assert.equal(normalizeDoubaoBrowserWindowMode(undefined, undefined, "linux"), "headless");
});

