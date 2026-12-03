/**
 * @file image-protocol.ts
 * @description 豆包新版生图（/chat/completion + chat_ability）纯逻辑协议工具，负责模型白名单归一化、画幅比例标准化/推断以及文本块与 ability_param 构造。
 */

export const SUPPORTED_DOUBAO_IMAGE_MODELS: Record<string, string> = {
    "doubao-image": "Seedream 5.5",
    "doubao image": "Seedream 5.5",
    "seedream 4.0": "Seedream 4.0",
    "seedream4.0": "Seedream 4.0",
    "seedream 4.2": "Seedream 4.2",
    "seedream4.2": "Seedream 4.2",
    "seedream 4.5": "Seedream 4.5",
    "seedream4.5": "Seedream 4.5",
    "seedream 5.0": "Seedream 5.0",
    "seedream5.0": "Seedream 5.0",
    "seedream 5.0 lite": "Seedream 5.0 Lite",
    "seedream5.0 lite": "Seedream 5.0 Lite",
    "seedream 5.0 pro": "Seedream 5.0 Pro",
    "seedream5.0 pro": "Seedream 5.0 Pro",
    "seedream 5.5": "Seedream 5.5",
    "seedream5.5": "Seedream 5.5",
};

/**
 * 校验并归一化豆包生图模型名，未命中白名单返回 null
 */
export function resolveDoubaoImageModel(mappedModel: string): string | null {
    const trimmed = mappedModel.trim().toLowerCase();
    if (!trimmed) return null;
    const normalized = trimmed.replace(/[-_]+/g, " ").replace(/\s+/g, " ");
    return SUPPORTED_DOUBAO_IMAGE_MODELS[trimmed] || SUPPORTED_DOUBAO_IMAGE_MODELS[normalized] || null;
}

/**
 * 根据图片宽高自动推断最接近的标准比例
 */
export function detectRatio(width: number, height: number): string {
    const r = width / height;
    const ratios = [
        { ratio: "1:1", value: 1 },
        { ratio: "16:9", value: 16 / 9 },
        { ratio: "9:16", value: 9 / 16 },
        { ratio: "4:3", value: 4 / 3 },
        { ratio: "3:4", value: 3 / 4 },
        { ratio: "3:2", value: 3 / 2 },
        { ratio: "2:3", value: 2 / 3 },
    ];
    let closest = ratios[0];
    let minDiff = Math.abs(r - closest.value);
    for (const entry of ratios) {
        const diff = Math.abs(r - entry.value);
        if (diff < minDiff) {
            minDiff = diff;
            closest = entry;
        }
    }
    return closest.ratio;
}

/**
 * 标准化生图画幅比例参数，支持标准比例、全角冒号、WxH 像素尺寸及 auto
 */
export function normalizeImageRatio(rawRatio?: string): string | undefined {
    if (!rawRatio) return undefined;
    const cleaned = rawRatio.trim().replace(/：/g, ":");
    if (!cleaned) return undefined;
    if (/^\d+:\d+$/.test(cleaned)) {
        return cleaned;
    }
    const sizeMatch = cleaned.match(/^(\d+)[xX](\d+)$/);
    if (sizeMatch) {
        const width = parseInt(sizeMatch[1], 10);
        const height = parseInt(sizeMatch[2], 10);
        if (width > 0 && height > 0) {
            return detectRatio(width, height);
        }
        return undefined;
    }
    if (cleaned.toLowerCase() === "auto") {
        return "auto";
    }
    return undefined;
}

function escapeRegExp(str: string): string {
    return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 构造符合新版网页端抓包的 text_block.text：当指定具体比例时在末尾拼接 "，${ratio}"
 */
export function buildImageTextBlockText(userInputContent: string, ratio?: string): string {
    const trimmedContent = userInputContent.trim();
    const normalizedRatio = normalizeImageRatio(ratio);
    if (!normalizedRatio || !/^\d+:\d+$/.test(normalizedRatio)) {
        return `生成图片：${trimmedContent}`;
    }
    const alreadyHasRatio = new RegExp(`(?:[,，\\s]|比例[：:\\s「]*)${escapeRegExp(normalizedRatio)}[」]?$`).test(trimmedContent);
    if (alreadyHasRatio) {
        return `生成图片：${trimmedContent}`;
    }
    return `生成图片：${trimmedContent}，${normalizedRatio}`;
}

/**
 * 构造新版生图 chat_ability.ability_param JSON 字符串
 */
export function buildImageAbilityParam(params: {
    model: string;
    ratio: string;
    userInputContent: string;
}): string {
    return JSON.stringify({
        ability_param: {
            model: params.model,
            ratio: params.ratio,
            input_box_content: {
                user_input_content: params.userInputContent,
                reply_message_format: "生成图片：%s",
            },
        },
        ability_type: 1,
    });
}

