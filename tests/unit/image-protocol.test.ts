/**
 * @file image-protocol.test.ts
 * @description 豆包新版生图协议纯逻辑单元测试，覆盖比例拼接、ability_param 结构、尺寸映射与模型白名单校验。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
    buildImageAbilityParam,
    buildImageTextBlockText,
    detectRatio,
    normalizeImageRatio,
    resolveDoubaoImageModel,
} from "../../src/doubao/image-protocol.ts";

test("buildImageTextBlockText 按官方最新抓包格式在末尾拼接比例并避免重复拼接", () => {
    assert.equal(buildImageTextBlockText("狗", "9:16"), "生成图片：狗，9:16");
    assert.equal(buildImageTextBlockText("一只橘猫", "2:3"), "生成图片：一只橘猫，2:3");
    assert.equal(buildImageTextBlockText("狗", "auto"), "生成图片：狗");
    assert.equal(buildImageTextBlockText("狗"), "生成图片：狗");
    assert.equal(buildImageTextBlockText("狗，9:16", "9:16"), "生成图片：狗，9:16");
    assert.equal(buildImageTextBlockText("狗 比例：9:16", "9:16"), "生成图片：狗 比例：9:16");
});

test("buildImageAbilityParam 构造与官方网页端抓包一致的 JSON 结构且不含冗余 transparent", () => {
    const raw = buildImageAbilityParam({
        model: "Seedream 5.0 Pro",
        ratio: "9:16",
        userInputContent: "狗",
    });
    const parsed = JSON.parse(raw);
    assert.deepEqual(parsed, {
        ability_param: {
            model: "Seedream 5.0 Pro",
            ratio: "9:16",
            input_box_content: {
                user_input_content: "狗",
                reply_message_format: "生成图片：%s",
            },
        },
        ability_type: 1,
    });
    assert.equal("transparent" in parsed.ability_param, false);
});

test("normalizeImageRatio 与 detectRatio 正确标准化比例与像素尺寸", () => {
    assert.equal(normalizeImageRatio("9:16"), "9:16");
    assert.equal(normalizeImageRatio("2:3"), "2:3");
    assert.equal(normalizeImageRatio(" 9：16 "), "9:16");
    assert.equal(normalizeImageRatio("1024x1792"), "9:16");
    assert.equal(normalizeImageRatio("1024x1536"), "2:3");
    assert.equal(normalizeImageRatio("AUTO"), "auto");
    assert.equal(normalizeImageRatio(""), undefined);
    assert.equal(normalizeImageRatio(undefined), undefined);
    assert.equal(detectRatio(1920, 1080), "16:9");
});

test("resolveDoubaoImageModel 支持 Seedream 5.0 Pro 及常见变体并拒绝无效模型", () => {
    assert.equal(resolveDoubaoImageModel("Seedream 5.0 Pro"), "Seedream 5.0 Pro");
    assert.equal(resolveDoubaoImageModel("Seedream-5.0-Pro"), "Seedream 5.0 Pro");
    assert.equal(resolveDoubaoImageModel("Seedream-5.5"), "Seedream 5.5");
    assert.equal(resolveDoubaoImageModel("doubao-image"), "Seedream 5.5");
    assert.equal(resolveDoubaoImageModel("Seedream 65"), null);
});

