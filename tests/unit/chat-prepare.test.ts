/**
 * @file chat-prepare.test.ts
 * @description 豆包对话控制器 extractRefFileUrls 与 messagesPrepare 单元测试，覆盖带图保留 system 提示词及多轮重试提取历史图片附件与去重。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
    extractRefFileUrls,
    messagesPrepare,
} from "../../src/doubao/chat-prepare.ts";

const SAMPLE_BASE64 = "data:image/png;base64," + "A".repeat(600);
const SAMPLE_REF = {
    name: "screen.png",
    ext: "png",
    width: 1920,
    height: 1080,
    file_url: { url: "tos-cn-i-a9rns2rl98/sample-screen.png" },
};

test("单轮带图请求同时保留 system 提示词（含 <seed:tool_call>）与 vlm_image 附件且剥离 Base64", () => {
    const messages = [
        {
            role: "system",
            content:
                'Return XML: <seed:tool_call><function name="extract_data"><parameter name="data" string="true">{}</parameter></function></seed:tool_call>',
        },
        {
            role: "user",
            content: [
                { type: "image_url", image_url: { url: SAMPLE_BASE64 } },
                { type: "text", text: "<DATA_DEMAND>描述当前桌面窗口</DATA_DEMAND>" },
            ],
        },
    ];

    const prepared = messagesPrepare(messages, [SAMPLE_REF], false);
    assert.equal(prepared.length, 1);
    assert.equal(prepared[0].attachments.length, 1);
    assert.equal(prepared[0].attachments[0].type, "vlm_image");
    assert.equal(prepared[0].attachments[0].key, SAMPLE_REF.file_url.url);

    const parsed = JSON.parse(prepared[0].content);
    assert.match(parsed.text, /<seed:tool_call>/);
    assert.match(parsed.text, /extract_data/);
    assert.match(parsed.text, /<DATA_DEMAND>描述当前桌面窗口<\/DATA_DEMAND>/);
    assert.match(parsed.text, /已自动检测并上传对话中的文件\/图片/);
    assert.ok(!parsed.text.includes("A".repeat(100)), "不应残留 Base64 原文");
});

test("无状态多轮重试请求可提取前序消息中的图片 URL 并保留完整上下文", () => {
    const messages = [
        {
            role: "system",
            content: "Return <seed:tool_call> strictly.",
        },
        {
            role: "user",
            content: [
                { type: "image_url", image_url: { url: SAMPLE_BASE64 } },
                { type: "text", text: "<DATA_DEMAND>提取标题</DATA_DEMAND>" },
            ],
        },
        {
            role: "user",
            content: "The previous response was invalid: Missing required Seed extract_data tool call",
        },
    ];

    const urls = extractRefFileUrls(messages, false);
    assert.deepEqual(urls, [SAMPLE_BASE64]);

    const prepared = messagesPrepare(messages, [SAMPLE_REF], false);
    assert.equal(prepared[0].attachments.length, 1);
    const parsed = JSON.parse(prepared[0].content);
    assert.match(parsed.text, /<seed:tool_call>/);
    assert.match(parsed.text, /<DATA_DEMAND>提取标题<\/DATA_DEMAND>/);
    assert.match(parsed.text, /Missing required Seed extract_data tool call/);
});

test("续接服务端已有会话（isRefConv=true）时仅提取最后一条消息的附件", () => {
    const olderImg = "https://example.com/older.png";
    const latestImg = "https://example.com/latest.png";
    const messages = [
        {
            role: "user",
            content: [{ type: "image_url", image_url: { url: olderImg } }],
        },
        {
            role: "user",
            content: [{ type: "image_url", image_url: { url: latestImg } }],
        },
    ];

    assert.deepEqual(extractRefFileUrls(messages, true), [latestImg]);
    assert.deepEqual(
        extractRefFileUrls(
            [...messages, { role: "user", content: "纯文本追问" }],
            true
        ),
        []
    );
});

test("多条消息包含重复图片 URL 时自动保序去重", () => {
    const urlA = "https://example.com/a.png";
    const urlB = "https://example.com/b.png";
    const messages = [
        {
            role: "user",
            content: [
                { type: "image_url", image_url: { url: urlA } },
                { type: "image_url", image_url: { url: urlB } },
            ],
        },
        {
            role: "user",
            content: [
                { type: "image_url", image_url: { url: urlA } },
                { type: "text", text: "请再确认一次" },
            ],
        },
    ];

    assert.deepEqual(extractRefFileUrls(messages, false), [urlA, urlB]);
});
