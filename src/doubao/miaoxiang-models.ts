/**
 * @file miaoxiang-models.ts
 * @description 抖音妙响 (Music Astra) 模型编号映射与动态解析纯逻辑模块，支持内置默认表及后台 ModelManager defaultParams 自定义覆盖。
 */

export interface MiaoxiangModelSpec {
    modelName: string;
    modelType: number;
    supportBGM: boolean;
    modelVersion?: string;
    aliases?: string[];
}

export interface MiaoxiangModelConfigLike {
    id?: string;
    backendModel?: string;
    owned_by?: string;
    defaultParams?: Record<string, any>;
}

/**
 * 妙响内置模型映射表（纯音乐 BGM 为 3 个：Sway i5.0、SeedMusic i4.0、TemPolor i3.5；9 号已更新为 Sodance v3.0）
 */
export const MIAOXIANG_MODELS: MiaoxiangModelSpec[] = [
    { modelName: "Sway i5.0", modelType: 8, supportBGM: true, modelVersion: "V5" },
    { modelName: "SeedMusic i4.0", modelType: 3, supportBGM: true, modelVersion: "v5.0" },
    { modelName: "TemPolor i3.5", modelType: 6, supportBGM: true, modelVersion: "TemPolor i3.5" },
    { modelName: "Sodance v3.0", modelType: 9, supportBGM: false, modelVersion: "v3.0", aliases: ["Sodance v2.0"] },
    { modelName: "MiniMax v2.6", modelType: 10, supportBGM: false, modelVersion: "music-2.6" },
    { modelName: "TemPolor v4.1a", modelType: 5, supportBGM: false, modelVersion: "TemPolor v4.1a" },
    { modelName: "音潮 v3.0", modelType: 1, supportBGM: false, modelVersion: "v3.0" },
    { modelName: "SeedMusic v1.0 preview", modelType: 2, supportBGM: false, modelVersion: "v5.3", aliases: ["SeedMusic v4.3+"] },
    { modelName: "TemPolor v4.0", modelType: 4, supportBGM: false, modelVersion: "TemPolor v4.0" },
    { modelName: "Sway v5.5", modelType: 7, supportBGM: false, modelVersion: "V5_5" },
];

function normalizeName(name: string): string {
    return name.trim().toLowerCase().replace(/\s+/g, "");
}

function findBuiltinByName(name?: string): MiaoxiangModelSpec | undefined {
    if (!name) return undefined;
    const target = normalizeName(name);
    return MIAOXIANG_MODELS.find(
        (m) =>
            normalizeName(m.modelName) === target ||
            (m.aliases || []).some((alias) => normalizeName(alias) === target)
    );
}

/**
 * 解析妙响模型 Spec：优先读取前端模型管理配置的 defaultParams.studioCreationModel，其次匹配纯数字或内置映射表
 */
export function resolveMiaoxiangModelSpec(
    modelName?: string,
    modelConfig?: MiaoxiangModelConfigLike | null
): MiaoxiangModelSpec {
    const customNum = Number(modelConfig?.defaultParams?.studioCreationModel);
    if (Number.isInteger(customNum) && customNum > 0) {
        const builtinSameId = MIAOXIANG_MODELS.find((m) => m.modelType === customNum);
        const hasBgmFlag = typeof modelConfig?.defaultParams?.supportBGM === "boolean";
        return {
            modelName: modelConfig?.backendModel || modelConfig?.id || modelName || builtinSameId?.modelName || `Model #${customNum}`,
            modelType: customNum,
            supportBGM: hasBgmFlag ? Boolean(modelConfig?.defaultParams?.supportBGM) : (builtinSameId?.supportBGM ?? false),
            modelVersion: builtinSameId?.modelVersion,
        };
    }

    const candidateName = modelName?.trim() || "";
    if (/^\d+$/.test(candidateName)) {
        const num = Number(candidateName);
        if (num > 0) {
            const builtinByNum = MIAOXIANG_MODELS.find((m) => m.modelType === num);
            return builtinByNum || { modelName: `Model #${num}`, modelType: num, supportBGM: false };
        }
    }

    if (!candidateName || candidateName === "doubao-music" || candidateName === "default") {
        return MIAOXIANG_MODELS[0];
    }

    return findBuiltinByName(candidateName) || MIAOXIANG_MODELS[0];
}

/**
 * 判断某个模型是否应路由到抖音妙响控制器
 */
export function isMiaoxiangModelConfig(
    resolvedName: string,
    modelConfig?: MiaoxiangModelConfigLike | null
): boolean {
    if (!resolvedName || resolvedName === "doubao-music" || resolvedName === "default") {
        return false;
    }
    const customNum = Number(modelConfig?.defaultParams?.studioCreationModel);
    if (Number.isInteger(customNum) && customNum > 0) {
        return true;
    }
    const lower = resolvedName.toLowerCase();
    if (lower.includes("miaoxiang")) {
        return true;
    }
    const ownedBy = (modelConfig?.owned_by || "").toLowerCase();
    if (ownedBy.includes("douyin-miaoxiang") || ownedBy.includes("miaoxiang")) {
        return true;
    }
    return Boolean(findBuiltinByName(resolvedName));
}

