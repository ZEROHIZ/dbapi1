/**
 * @file sse.test.ts
 * @description 豆包新版 /chat/completion SSE 事件解析器单元测试（基于脱敏真实抓包样本）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
    extractConversationId,
    isGenerationLimitText,
    parseNewSseEvent,
} from "../../src/doubao/sse.ts";

test("parseNewSseEvent 完整解析新版 Seedream 5.5 SSE 事件序列并正确去重", () => {
    const emittedKeys = new Set<string>();
    const rawUrl = "https://p11-flow-imagex-sign.byteimg.com/tos-cn-i-a9rns2rl98/rc_gen_image/sample.jpeg~tplv-a9rns2rl98-image_raw.png";
    const sampleEvents: Array<[string, any]> = [
        ["SSE_HEARTBEAT", {}],
        ["DOWNLINK_CMD", { cmd: 310 }],
        ["SSE_ACK", { ack_client_meta: { conversation_id: "38455841020291330", section_id: "38455841020291586" } }],
        ["FULL_MSG_NOTIFY", { message: { conversation_id: "38455841020291330" } }],
        ["STREAM_MSG_NOTIFY", { meta: { conversation_id: "38455841020291330" } }],
        [
            "STREAM_CHUNK",
            {
                patch_op: [
                    {
                        patch_value: {
                            content_block: [
                                {
                                    block_type: 2074,
                                    content: {
                                        creation_block: {
                                            creations: [{ image: { status: 1, placeholder: { description: "Seedream 5.5" } } }],
                                        },
                                    },
                                },
                            ],
                        },
                    },
                ],
            },
        ],
        [
            "STREAM_CHUNK",
            {
                patch_op: [
                    {
                        patch_value: {
                            content_block: [
                                {
                                    block_type: 2074,
                                    content: {
                                        creation_block: {
                                            creations: [
                                                {
                                                    image: {
                                                        key: "tos-cn-i-a9rns2rl98/rc_gen_image/sample.jpeg",
                                                        image_thumb: { url: "https://thumb.example/1.png" },
                                                        image_ori: { url: "https://ori.example/1.png" },
                                                        image_ori_raw: { url: rawUrl },
                                                        placeholder: { description: "Seedream 5.5" },
                                                    },
                                                },
                                            ],
                                        },
                                    },
                                },
                            ],
                        },
                    },
                ],
            },
        ],
        [
            "STREAM_CHUNK",
            {
                patch_op: [
                    {
                        patch_value: {
                            content_block: [
                                { block_type: 10000, content: { text_block: { text: "已生成" } } },
                            ],
                        },
                    },
                ],
            },
        ],
        ["CHUNK_DELTA", { text: "图片。" }],
        [
            "STREAM_CHUNK",
            {
                patch_op: [
                    {
                        patch_value: {
                            ext: {
                                ai_creation_tool_list: JSON.stringify([{ tool_name: "image_gen", req_key: "seedream_v55_flow" }]),
                                creation_full_content: JSON.stringify([
                                    {
                                        BlockInfo: {
                                            BlockType: 2074,
                                            BlockContent: {
                                                content: {
                                                    creation_block: {
                                                        creations: [
                                                            {
                                                                image: {
                                                                    key: "tos-cn-i-a9rns2rl98/rc_gen_image/sample.jpeg",
                                                                    image_ori_raw: { url: rawUrl },
                                                                },
                                                            },
                                                        ],
                                                    },
                                                },
                                            },
                                        },
                                    },
                                ]),
                            },
                        },
                    },
                ],
            },
        ],
        ["SSE_REPLY_END", { end_type: 1 }],
        ["SSE_REPLY_END", { end_type: 2 }],
        ["SSE_REPLY_END", { end_type: 3 }],
    ];

    let convId = "";
    let text = "";
    let placeholderModel = "";
    let reqKey = "";
    const urls: string[] = [];
    const endFlags: boolean[] = [];

    for (const [ev, data] of sampleEvents) {
        const res = parseNewSseEvent(ev, data, emittedKeys);
        assert.ok(res);
        if (res.ignore) continue;
        if (res.convId && !convId) convId = res.convId;
        if (res.text) text += res.text;
        if (res.placeholderModel) placeholderModel = res.placeholderModel;
        if (res.reqKey) reqKey = res.reqKey;
        if (res.imageUrls.length) urls.push(...res.imageUrls);
        if (ev === "SSE_REPLY_END") endFlags.push(Boolean(res.isEnd));
    }

    assert.equal(convId, "38455841020291330");
    assert.equal(text, "已生成图片。");
    assert.equal(placeholderModel, "Seedream 5.5");
    assert.equal(reqKey, "seedream_v55_flow");
    assert.deepEqual(urls, [rawUrl]);
    assert.deepEqual(endFlags, [false, false, true]);
});

test("parseNewSseEvent 识别推理块、错误事件、上限文本及 convId 正则提取", () => {
    const reasoning = parseNewSseEvent("STREAM_CHUNK", {
        patch_op: [
            {
                patch_value: {
                    content_block: [
                        { parent_id: "think-1", content: { text_block: { text: "思考中" } } },
                        { parent_id: "", content: { text_block: { text: "回答" } } },
                    ],
                },
            },
        ],
    });
    assert.equal(reasoning?.reasoningText, "思考中");
    assert.equal(reasoning?.text, "回答");

    const errEv = parseNewSseEvent("STREAM_ERROR", { error_code: 429, error_msg: "rate limited" });
    assert.equal(errEv?.error?.code, 429);
    assert.equal(errEv?.error?.message, "429-rate limited");

    const errWithDetail = parseNewSseEvent("STREAM_ERROR", {
        error_code: 710022004,
        error_msg: "rate limited",
        sub_error_code: 1002,
        verify_type: "slide",
    });
    assert.match(errWithDetail?.error?.message || "", /710022004-rate limited \| detail=/);
    assert.match(errWithDetail?.error?.message || "", /"verify_type":"slide"/);

    assert.equal(isGenerationLimitText("今天的生成次数已经达到上限，请明天再试"), true);
    assert.equal(isGenerationLimitText("正常生成中"), false);

    assert.equal(extractConversationId('{"conversation_id":"38457164659088130"}'), "38457164659088130");
});

test("parseNewSseEvent 兼容新版 3.51.0 block_type 10084 (rich_media_layout_block) 无水印原图提取与去重", () => {
    const emittedKeys = new Set<string>();
    const watermarkedUrl = "https://p26-flow-imagex-sign.byteimg.com/tos-cn-i-a9rns2rl98/rc_gen_image/cat.png~tplv-a9rns2rl98-downsize_watermark_1_5_b.png";
    const rawUrl = "https://p11-flow-imagex-sign.byteimg.com/tos-cn-i-a9rns2rl98/rc_gen_image/cat.png~tplv-a9rns2rl98-image_raw.png";

    // 1. 忽略控制事件 STREAM_TIMEOUT_CONTROL
    const timeoutCtrl = parseNewSseEvent("STREAM_TIMEOUT_CONTROL", { next_chunk_pending: 4201000 }, emittedKeys);
    assert.equal(timeoutCtrl?.ignore, true);

    // 2. 10010 (gen_image_block) 仅含带水印预览缩略图，不应被抢先提取
    const genImgChunk = parseNewSseEvent("STREAM_CHUNK", {
        patch_op: [
            {
                patch_value: {
                    content_block: [
                        {
                            block_type: 10010,
                            content: {
                                gen_image_block: {
                                    summary: "已完成图片生成",
                                    images: [{ uri: watermarkedUrl, thumb_url: watermarkedUrl }],
                                },
                            },
                        },
                    ],
                },
            },
        ],
    }, emittedKeys);
    assert.deepEqual(genImgChunk?.imageUrls, []);

    // 3. 10084 (rich_media_layout_block) 含无水印原图 image_ori_raw，应正确提取并跨多次块去重
    const richMediaPayload = {
        patch_op: [
            {
                patch_value: {
                    content_block: [
                        {
                            block_type: 10084,
                            content: {
                                rich_media_layout_block: {
                                    media: [
                                        {
                                            type: 6,
                                            creation: {
                                                type: 1,
                                                id: "40726479465871618",
                                                image: {
                                                    key: "tos-cn-i-a9rns2rl98/rc_gen_image/cat.png",
                                                    image_thumb: { url: "https://thumb.example/cat.png" },
                                                    image_ori: { url: "https://ori.example/cat.png" },
                                                    image_ori_raw: { url: rawUrl },
                                                    status: 2,
                                                },
                                            },
                                        },
                                    ],
                                },
                            },
                        },
                    ],
                },
            },
        ],
    };

    const first = parseNewSseEvent("STREAM_CHUNK", richMediaPayload, emittedKeys);
    assert.deepEqual(first?.imageUrls, [rawUrl]);

    const duplicate = parseNewSseEvent("STREAM_CHUNK", richMediaPayload, emittedKeys);
    assert.deepEqual(duplicate?.imageUrls, []);
});

test("parseNewSseEvent 对无 error_msg 的错误事件保留原始事件名、错误码与 JSON 片段", () => {
    const noMsgStreamErr = parseNewSseEvent("STREAM_ERROR", { error_code: 9999, foo: "bar" });
    assert.equal(noMsgStreamErr?.error?.code, 9999);
    assert.match(noMsgStreamErr?.error?.message || "", /^STREAM_ERROR\(code=9999\) raw=\{"error_code":9999,"foo":"bar"\}$/);
    assert.doesNotMatch(noMsgStreamErr?.error?.message || "", /人机验证/);

    const noMsgNonZeroCode = parseNewSseEvent("UNKNOWN_EVENT", { code: 1001, detail: "check" });
    assert.equal(noMsgNonZeroCode?.error?.code, 1001);
    assert.match(noMsgNonZeroCode?.error?.message || "", /^UNKNOWN_EVENT\(code=1001\) raw=\{"code":1001,"detail":"check"\}$/);
});

