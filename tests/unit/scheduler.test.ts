/**
 * @file scheduler.test.ts
 * @description 账号池 LRU+加权调度、限流识别/退避计算以及渠道模型列表差异对比单元测试。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
    computeRateLimitBackoffMs,
    diffModelLists,
    isCaptchaRiskError,
    isRateLimitError,
    parseModelList,
    selectAccountLruWeighted,
} from "../../src/lib/scheduler.ts";

test("selectAccountLruWeighted 在同权重下严格选择最久未用账号并避免连续命中同一号", () => {
    const accounts = [
        { id: "acc-1", weight: 1, lastUsed: 0 },
        { id: "acc-2", weight: 1, lastUsed: 0 },
        { id: "acc-3", weight: 1, lastUsed: 0 },
    ];

    const pickedOrder: string[] = [];
    let now = 10_000;
    for (let i = 0; i < 6; i++) {
        const picked = selectAccountLruWeighted(accounts, now);
        assert.ok(picked);
        pickedOrder.push(picked.id);
        picked.lastUsed = now;
        now += 1000;
    }

    assert.deepEqual(pickedOrder, ["acc-1", "acc-2", "acc-3", "acc-1", "acc-2", "acc-3"]);
});

test("selectAccountLruWeighted 按权重比例平滑分流而非高权重永远赢家通吃", () => {
    const accounts = [
        { id: "heavy", weight: 2, lastUsed: 1000 },
        { id: "light", weight: 1, lastUsed: 1000 },
    ];

    const counts: Record<string, number> = { heavy: 0, light: 0 };
    let now = 2000;
    for (let i = 0; i < 12; i++) {
        const picked = selectAccountLruWeighted(accounts, now);
        assert.ok(picked);
        counts[picked.id]++;
        picked.lastUsed = now;
        now += 1000;
    }

    assert.ok(counts.heavy > counts.light);
    assert.ok(counts.light >= 3, `低权重账号也应获得按比例分配的机会，实际: ${JSON.stringify(counts)}`);
});

test("isRateLimitError 与 computeRateLimitBackoffMs 正确识别 710022004 与 429 并返回指数退避", () => {
    assert.equal(isRateLimitError(new Error("[请求doubao失败]: 710022004-rate limited")), true);
    assert.equal(isRateLimitError({ statusCode: 429, message: "Too Many Requests" }), true);
    assert.equal(isRateLimitError(new Error("正常业务错误")), false);

    assert.equal(computeRateLimitBackoffMs(1), 1500);
    assert.equal(computeRateLimitBackoffMs(2), 3000);
    assert.equal(computeRateLimitBackoffMs(3), 5000);
    assert.equal(computeRateLimitBackoffMs(5), 5000);
});

test("isCaptchaRiskError 准确识别 710022004/shark_admin/verify 并排除普通 429 与常规错误", () => {
    assert.equal(isCaptchaRiskError(new Error("[请求doubao失败]: 710022004-rate limited")), true);
    assert.equal(isCaptchaRiskError(new Error('from=shark_admin subtype=semantic_reasoning')), true);
    assert.equal(isCaptchaRiskError(new Error('verify_scene=doubao_message_web')), true);
    assert.equal(isCaptchaRiskError(new Error('{"type":"verify"}')), true);
    assert.equal(isCaptchaRiskError(new Error('{\"type\":\"verify\"}')), true);
    assert.equal(isCaptchaRiskError({ statusCode: 429, message: "Too Many Requests" }), false);
    assert.equal(isCaptchaRiskError(new Error("正常业务错误")), false);
});

test("parseModelList 与 diffModelLists 正确处理增删及全部清空场景", () => {
    assert.deepEqual(parseModelList("doubao, Seedream 5.5，doubao, Seedream 6.5"), [
        "doubao",
        "Seedream 5.5",
        "Seedream 6.5",
    ]);

    const diff1 = diffModelLists("doubao, Seedream 5.5, Seedream 6.5", "doubao, Seedream 5.5, Seedream 5.0 Pro");
    assert.equal(diff1.nextStr, "doubao, Seedream 5.5, Seedream 5.0 Pro");
    assert.deepEqual(diff1.added, ["Seedream 5.0 Pro"]);
    assert.deepEqual(diff1.removed, ["Seedream 6.5"]);

    const diffClear = diffModelLists("doubao, Seedream 5.5", "");
    assert.equal(diffClear.nextStr, "");
    assert.deepEqual(diffClear.added, []);
    assert.deepEqual(diffClear.removed, ["doubao", "Seedream 5.5"]);
});

