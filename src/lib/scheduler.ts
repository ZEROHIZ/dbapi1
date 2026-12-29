/**
 * @file scheduler.ts
 * @description 纯逻辑调度与限流辅助工具，提供 LRU+加权账号选择、人机风控验证错误识别（710022004/shark_admin/verify）、上游限流识别与退避计算、以及模型列表去重与差异对比。
 */

export interface SchedulableAccount {
    id: string;
    weight?: number;
    lastUsed?: number;
}

/**
 * 解析逗号分隔的模型列表并去重保序
 */
export function parseModelList(modelsStr?: string): string[] {
    if (!modelsStr || !modelsStr.trim()) return [];
    const seen = new Set<string>();
    const result: string[] = [];
    for (const raw of modelsStr.split(/[,，]/)) {
        const trimmed = raw.trim();
        if (trimmed && !seen.has(trimmed)) {
            seen.add(trimmed);
            result.push(trimmed);
        }
    }
    return result;
}

/**
 * 对比更新前后模型列表，返回规范化列表及增删集合
 */
export function diffModelLists(
    prevListOrStr: string | string[] | undefined,
    nextStr: string | undefined
): { nextList: string[]; nextStr: string; added: string[]; removed: string[] } {
    const prevList = Array.isArray(prevListOrStr)
        ? parseModelList(prevListOrStr.join(","))
        : parseModelList(prevListOrStr);
    const nextList = parseModelList(nextStr);

    const prevSet = new Set(prevList);
    const nextSet = new Set(nextList);

    const added = nextList.filter((m) => !prevSet.has(m));
    const removed = prevList.filter((m) => !nextSet.has(m));

    return {
        nextList,
        nextStr: nextList.join(", "),
        added,
        removed,
    };
}

/**
 * 识别是否为需要人工过验证的人机风控错误（710022004 / shark_admin / verify）
 */
export function isCaptchaRiskError(err: any): boolean {
    if (!err) return false;
    const text = [err?.message, err?.msg, String(err)].filter(Boolean).join(" ").toLowerCase();
    return (
        text.includes("710022004") ||
        text.includes("shark_admin") ||
        text.includes("verify_scene") ||
        text.includes("doubao_message_web") ||
        text.includes("semantic_reasoning") ||
        text.includes('"type":"verify"') ||
        text.includes('\\"type\\":\\"verify\\"')
    );
}

/**
 * 识别是否为上游频率限制或人机风控错误（如 710022004 / rate limited / HTTP 429）
 */
export function isRateLimitError(err: any): boolean {
    if (!err) return false;
    if (isCaptchaRiskError(err)) return true;
    const status = err?.errcode || err?.status || err?.statusCode || err?.response?.status;
    if (status === 429) return true;

    const text = [err?.message, err?.msg, String(err)].filter(Boolean).join(" ").toLowerCase();
    return (
        text.includes("rate limited") ||
        text.includes("rate_limited") ||
        text.includes("too many requests") ||
        text.includes("频率限制")
    );
}

/**
 * 计算限流换号重试前的指数退避等待时间（ms）
 */
export function computeRateLimitBackoffMs(attempt: number): number {
    const safeAttempt = Math.max(1, Math.floor(attempt));
    const schedule = [1500, 3000, 5000];
    return schedule[Math.min(safeAttempt - 1, schedule.length - 1)];
}

/**
 * 基于“最久未使用（LRU）× 权重”从可用候选账号中选出最优账号：
 * - 同权重时严格选择距离上次使用最久的“最冷”账号，避免连续抽中同一账号
 * - 不同权重时按权重比例平滑分流（例如 weight=2 与 weight=1 约 2:1 分摊）
 */
export function selectAccountLruWeighted<T extends SchedulableAccount>(
    candidates: T[],
    now: number = Date.now()
): T | null {
    if (!candidates || candidates.length === 0) return null;

    let best: T = candidates[0];
    let bestScore = -1;

    for (const acc of candidates) {
        const lastUsed = typeof acc.lastUsed === "number" && acc.lastUsed > 0 ? acc.lastUsed : 0;
        const elapsed = lastUsed === 0 ? Math.max(now, 1) : Math.max(1, now - lastUsed);
        const weight = Math.max(1, Number(acc.weight || 1));
        const score = elapsed * weight;

        if (score > bestScore) {
            bestScore = score;
            best = acc;
        } else if (score === bestScore) {
            const bestWeight = Math.max(1, Number(best.weight || 1));
            const bestLast = typeof best.lastUsed === "number" ? best.lastUsed : 0;
            if (weight > bestWeight || (weight === bestWeight && lastUsed < bestLast)) {
                best = acc;
            }
        }
    }

    return best;
}
