/**
 * @file auth.test.ts
 * @description API 鉴权与凭证解析纯逻辑单元测试。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { generateApiKey, parseKeyList, resolveApiAuthPure } from "../../src/lib/auth.ts";

test("generateApiKey 生成指定前缀与长度的唯一随机 Key", () => {
    const key1 = generateApiKey();
    const key2 = generateApiKey();
    assert.match(key1, /^sk-[a-f0-9]{48}$/);
    assert.match(key2, /^sk-[a-f0-9]{48}$/);
    assert.notEqual(key1, key2);
});

test("parseKeyList 支持逗号与换行去重解析", () => {
    assert.deepEqual(parseKeyList("sk-1, sk-2\nsk-1\n  sk-3 ，sk-4"), ["sk-1", "sk-2", "sk-3", "sk-4"]);
    assert.deepEqual(parseKeyList(""), []);
});

test("配置 API Keys 时严格校验 Bearer Key 与 direct: 直传模式", () => {
    const cfg = {
        apiKeys: ["sk-valid-key-123"],
        adminPassword: "admin-pass-xyz",
        allowDirectSession: true,
    };

    assert.deepEqual(resolveApiAuthPure("Bearer sk-valid-key-123", cfg), { ok: true, mode: "pooled" });
    assert.deepEqual(resolveApiAuthPure("Bearer admin-pass-xyz", cfg), { ok: true, mode: "pooled" });
    assert.equal(resolveApiAuthPure("Bearer wrong-key", cfg).ok, false);
    assert.equal(resolveApiAuthPure("Bearer pooled", cfg).ok, false);
    assert.equal(resolveApiAuthPure("", cfg).ok, false);

    assert.deepEqual(resolveApiAuthPure("Bearer direct:sess1,sess2", cfg), {
        ok: true,
        mode: "direct",
        tokens: ["sess1", "sess2"],
    });

    const disabledDirect = { ...cfg, allowDirectSession: false };
    const directDenied = resolveApiAuthPure("Bearer direct:sess1", disabledDirect);
    assert.equal(directDenied.ok, false);
    if (!directDenied.ok) {
        assert.equal(directDenied.statusCode, 403);
    }
});

test("未配置 API Keys 时进入兼容模式并防止 sk-* 被误判为 sessionid", () => {
    const cfg = {
        apiKeys: [],
        adminPassword: "",
        allowDirectSession: true,
    };

    assert.deepEqual(resolveApiAuthPure("Bearer pooled", cfg), { ok: true, mode: "pooled" });
    assert.deepEqual(resolveApiAuthPure("", cfg), { ok: true, mode: "pooled" });
    assert.deepEqual(resolveApiAuthPure("Bearer short", cfg), { ok: true, mode: "pooled" });
    assert.deepEqual(
        resolveApiAuthPure("Bearer sk-VdJ4DV8srDJVKYzbC1eWuokjohrWRfAqu5IQG29jptOoANUj", cfg),
        { ok: true, mode: "pooled" }
    );

    const session = "f92d478ce5e5c5d79c797ad0e2ec1e3d";
    assert.deepEqual(resolveApiAuthPure(`Bearer ${session}`, cfg), {
        ok: true,
        mode: "direct",
        tokens: [session],
    });

    const directDisabled = resolveApiAuthPure(`Bearer ${session}`, { ...cfg, allowDirectSession: false });
    assert.equal(directDisabled.ok, false);
    if (!directDisabled.ok) {
        assert.equal(directDisabled.statusCode, 403);
    }
});

