/**
 * @file miaoxiang-models.test.ts
 * @description 抖音妙响模型编号映射与前端自定义 defaultParams 解析单元测试。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
    isMiaoxiangModelConfig,
    MIAOXIANG_MODELS,
    resolveMiaoxiangModelSpec,
} from "../../src/doubao/miaoxiang-models.ts";

test("内置 9 号模型已更新为 Sodance v3.0 且保留 Sodance v2.0 兼容别名", () => {
    const model9 = MIAOXIANG_MODELS.find((m) => m.modelType === 9);
    assert.ok(model9);
    assert.equal(model9.modelName, "Sodance v3.0");
    assert.equal(model9.supportBGM, false);

    assert.equal(resolveMiaoxiangModelSpec("Sodance v3.0").modelType, 9);
    assert.equal(resolveMiaoxiangModelSpec("Sodance v2.0").modelType, 9);
    assert.equal(resolveMiaoxiangModelSpec("sodancev3.0").modelType, 9);
    assert.equal(resolveMiaoxiangModelSpec("SeedMusic v1.0 preview").modelType, 2);
    assert.equal(resolveMiaoxiangModelSpec("SeedMusic v4.3+").modelType, 2);
});

test("resolveMiaoxiangModelSpec 优先读取前端配置的 defaultParams.studioCreationModel", () => {
    const customSpec = resolveMiaoxiangModelSpec("Sodance v4.0", {
        id: "Sodance v4.0",
        backendModel: "Sodance v4.0",
        defaultParams: {
            studioCreationModel: 12,
            supportBGM: true,
        },
    });

    assert.equal(customSpec.modelType, 12);
    assert.equal(customSpec.supportBGM, true);
    assert.equal(customSpec.modelName, "Sodance v4.0");
});

test("resolveMiaoxiangModelSpec 支持纯数字编号与回退默认模型", () => {
    assert.equal(resolveMiaoxiangModelSpec("11").modelType, 11);
    assert.equal(resolveMiaoxiangModelSpec("9").modelName, "Sodance v3.0");
    assert.equal(resolveMiaoxiangModelSpec("unknown-model").modelName, "Sway i5.0");
});

test("isMiaoxiangModelConfig 正确区分妙响自定义模型与豆包音乐模型", () => {
    assert.equal(isMiaoxiangModelConfig("doubao-music"), false);
    assert.equal(isMiaoxiangModelConfig("default"), false);
    assert.equal(isMiaoxiangModelConfig("Sodance v3.0"), true);
    assert.equal(isMiaoxiangModelConfig("Sodance v2.0"), true);
    assert.equal(
        isMiaoxiangModelConfig("Custom Music 11", {
            defaultParams: { studioCreationModel: 11, supportBGM: false },
        }),
        true
    );
});

