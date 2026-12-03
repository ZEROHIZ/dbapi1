/**
 * @file model-manager.ts
 * @description 模型管理器，负责加载/持久化 models.json、自动补齐内置模型（含 Seedream 5.0 Pro / 5.5 与妙响模型）、修正历史错误模型类型以及维护模型与渠道提供者的双向映射。
 */

import fs from "fs-extra";
import path from "path";
import logger from "./logger.ts";

const DATA_DIR = path.join(process.cwd(), "data");
const MODELS_FILE = path.join(DATA_DIR, "models.json");

export interface ModelConfig {
    id: string;
    object: "model";
    owned_by: string;
    backendModel?: string; // 默认对应的上游模型名称
    type: "chat" | "image" | "video" | "music";
    defaultParams?: Record<string, any>;
    enabled: boolean;
}

export const DEFAULT_MIAOXIANG_MODELS: ModelConfig[] = [
    { id: "Sway i5.0", object: "model", owned_by: "douyin-miaoxiang", backendModel: "Sway i5.0", type: "music", enabled: true },
    { id: "SeedMusic i4.0", object: "model", owned_by: "douyin-miaoxiang", backendModel: "SeedMusic i4.0", type: "music", enabled: true },
    { id: "TemPolor i3.5", object: "model", owned_by: "douyin-miaoxiang", backendModel: "TemPolor i3.5", type: "music", enabled: true },
    { id: "Sodance v2.0", object: "model", owned_by: "douyin-miaoxiang", backendModel: "Sodance v2.0", type: "music", enabled: true },
    { id: "MiniMax v2.6", object: "model", owned_by: "douyin-miaoxiang", backendModel: "MiniMax v2.6", type: "music", enabled: true },
    { id: "TemPolor v4.1a", object: "model", owned_by: "douyin-miaoxiang", backendModel: "TemPolor v4.1a", type: "music", enabled: true },
    { id: "音潮 v3.0", object: "model", owned_by: "douyin-miaoxiang", backendModel: "音潮 v3.0", type: "music", enabled: true },
    { id: "SeedMusic v4.3+", object: "model", owned_by: "douyin-miaoxiang", backendModel: "SeedMusic v4.3+", type: "music", enabled: true },
    { id: "TemPolor v4.0", object: "model", owned_by: "douyin-miaoxiang", backendModel: "TemPolor v4.0", type: "music", enabled: true },
    { id: "Sway v5.5", object: "model", owned_by: "douyin-miaoxiang", backendModel: "Sway v5.5", type: "music", enabled: true }
];

class ModelManager {
    private models: ModelConfig[] = [];

    constructor() {
        this.loadModels();
    }

    private async loadModels() {
        try {
            if (await fs.pathExists(MODELS_FILE)) {
                this.models = await fs.readJson(MODELS_FILE);
            } else {
                // 初始化默认模型
                this.models = [
                    { id: "doubao", object: "model", owned_by: "doubao-free-api", type: "chat", enabled: true },
                    { id: "doubao-pro", object: "model", owned_by: "doubao-free-api", type: "chat", enabled: true },
                    { id: "doubao-image", object: "model", owned_by: "doubao-free-api", backendModel: "Seedream 5.5", type: "image", enabled: true },
                    { id: "doubao-video", object: "model", owned_by: "doubao-free-api", type: "video", enabled: true },
                    { id: "doubao-music", object: "model", owned_by: "doubao-free-api", type: "music", enabled: true },
                    { id: "Seedream 4.0", object: "model", owned_by: "doubao-free-api", backendModel: "Seedream 4.0", type: "image", enabled: true },
                    { id: "Seedream 4.2", object: "model", owned_by: "doubao-free-api", backendModel: "Seedream 4.2", type: "image", enabled: true },
                    { id: "Seedream 4.5", object: "model", owned_by: "doubao-free-api", backendModel: "Seedream 4.5", type: "image", enabled: true },
                    { id: "Seedream 5.0 Lite", object: "model", owned_by: "doubao-free-api", backendModel: "Seedream 5.0 Lite", type: "image", enabled: true },
                    { id: "Seedream 5.0 Pro", object: "model", owned_by: "doubao-free-api", backendModel: "Seedream 5.0 Pro", type: "image", enabled: true },
                    { id: "Seedream 5.5", object: "model", owned_by: "doubao-free-api", backendModel: "Seedream 5.5", type: "image", enabled: true }
                ];
            }

            // 自动补齐预置的抖音妙响模型与修正错误类型
            let modified = false;
            for (const m of DEFAULT_MIAOXIANG_MODELS) {
                if (!this.models.some(item => item.id === m.id)) {
                    this.models.push(m);
                    modified = true;
                }
            }
            for (const preset of [
                { id: "Seedream 5.0 Pro", backendModel: "Seedream 5.0 Pro" },
                { id: "Seedream 5.5", backendModel: "Seedream 5.5" }
            ]) {
                if (!this.models.some(item => item.id === preset.id)) {
                    this.models.push({
                        id: preset.id,
                        object: "model",
                        owned_by: "doubao-free-api",
                        backendModel: preset.backendModel,
                        type: "image",
                        enabled: true
                    });
                    modified = true;
                }
            }
            for (const item of this.models) {
                if (item.id === "doubao-image" && item.type === "chat") {
                    item.type = "image";
                    modified = true;
                } else if ((item.id || "").toLowerCase().includes("seedream") && item.type === "chat") {
                    item.type = "image";
                    modified = true;
                } else if (item.id === "doubao-video" && item.type === "chat") {
                    item.type = "video";
                    modified = true;
                } else if (item.id === "doubao-music" && item.type === "chat") {
                    item.type = "music";
                    modified = true;
                }
            }
            if (modified || !(await fs.pathExists(MODELS_FILE))) {
                await this.saveModels();
            }
        } catch (e) {
            logger.error("加载模型配置文件失败:", e);
        }
    }

    public saveModels() {
        try {
            return fs.writeJson(MODELS_FILE, this.models, { spaces: 2 });
        } catch (e) {
            logger.error("保存模型配置文件失败:", e);
        }
    }

    public getEnabledModels() {
        return this.models.filter(m => m.enabled);
    }

    public getAllModels() {
        return this.models;
    }

    public getModelConfig(modelId: string) {
        return this.models.find(m => m.id === modelId);
    }

    public async addModel(config: ModelConfig) {
        this.models.push(config);
        await this.saveModels();
    }

    public async updateModel(id: string, updates: Partial<ModelConfig>) {
        const index = this.models.findIndex(m => m.id === id);
        if (index !== -1) {
            this.models[index] = { ...this.models[index], ...updates };
            await this.saveModels();
            return true;
        }
        return false;
    }

    public async addOrUpdateModel(config: ModelConfig, mergeProviders: boolean = true) {
        const index = this.models.findIndex(m => m.id === config.id);
        const prevOwnedBy = index !== -1 ? (this.models[index].owned_by || "") : "";

        if (index !== -1) {
            const existing = this.models[index];
            if (mergeProviders) {
                // 合并模式（如账号模型同步）：仅更新并去重 owned_by 关联提供者，强力保留用户设置的 type、backendModel、enabled、defaultParams 等核心字段！
                let newOwnedBy = existing.owned_by || "";
                if (config.owned_by) {
                    const providers = [
                        ...newOwnedBy.split(/[,，]/).map(p => p.trim()),
                        ...config.owned_by.split(/[,，]/).map(p => p.trim())
                    ].filter(p => p.length > 0);
                    newOwnedBy = [...new Set(providers)].join(', ');
                }
                this.models[index] = {
                    ...existing,
                    owned_by: newOwnedBy
                };
            } else {
                // 手动修改覆盖模式（如后台模型管理保存）
                this.models[index] = {
                    ...existing,
                    ...config
                };
            }
        } else {
            this.models.push(config);
        }
        await this.saveModels();

        // 仅在后台“模型管理”手动编辑时，按 owned_by 差异增量同步到对应渠道的账号，避免反向覆盖渠道删减的模型
        if (!mergeProviders) {
            const nextOwnedBy = (this.models.find(m => m.id === config.id)?.owned_by || "");
            const parseProviders = (s: string) => s.split(/[,，]/).map(p => p.trim()).filter(Boolean);
            const prevList = parseProviders(prevOwnedBy);
            const nextList = parseProviders(nextOwnedBy);
            const prevLower = new Set(prevList.map(p => p.toLowerCase()));
            const nextLower = new Set(nextList.map(p => p.toLowerCase()));
            const addedProviders = nextList.filter(p => !prevLower.has(p.toLowerCase()));
            const removedProviders = prevList.filter(p => !nextLower.has(p.toLowerCase()));

            if (addedProviders.length > 0 || removedProviders.length > 0) {
                import("./account-manager.ts").then(m => {
                    m.default.applyModelProviderDiff(config.id, addedProviders, removedProviders);
                }).catch(err => {
                    logger.error("[ModelManager] 触发账号模型差异同步失败:", err);
                });
            }
        }
    }

    public async deleteModel(id: string) {
        this.models = this.models.filter(m => m.id !== id);
        await this.saveModels();
        import("./account-manager.ts").then(m => {
            m.default.removeModelFromAllAccounts(id);
        }).catch(err => {
            logger.error("[ModelManager] 清理账号已删除模型失败:", err);
        });
    }

    /**
     * 从指定模型列表中移除特定的提供者名称（用于渠道编辑页删除支持模型时联动清理）
     */
    public async removeProviderFromModels(modelIds: string[], providerName: string) {
        if (!providerName || !modelIds || modelIds.length === 0) return;
        let modified = false;
        const targetProvider = providerName.toLowerCase();
        const targetModelSet = new Set(modelIds.map(m => m.trim()));

        this.models.forEach(model => {
            if (!model.owned_by) return;
            if (!targetModelSet.has(model.id) && (!model.backendModel || !targetModelSet.has(model.backendModel))) {
                return;
            }
            const providers = model.owned_by.split(/[,，]/).map(p => p.trim()).filter(Boolean);
            const filtered = providers.filter(p => p.toLowerCase() !== targetProvider);
            if (filtered.length !== providers.length) {
                model.owned_by = filtered.join(', ');
                modified = true;
            }
        });

        if (modified) {
            await this.saveModels();
            logger.info(`[ModelManager] 已从模型 [${modelIds.join(", ")}] 中移除提供者: ${providerName}`);
        }
    }

    /**
     * 从所有模型中移除特定的提供者名称
     * @param providerName 提供者名称（渠道名）
     */
    public async removeProviderFromAllModels(providerName: string) {
        if (!providerName) return;
        let modified = false;
        const target = providerName.toLowerCase();

        this.models.forEach(model => {
            if (!model.owned_by) return;
            const providers = model.owned_by.split(/[,，]/).map(p => p.trim());
            const filtered = providers.filter(p => p.toLowerCase() !== target);
            
            if (filtered.length !== providers.length) {
                model.owned_by = filtered.join(', ');
                modified = true;
            }
        });

        if (modified) {
            await this.saveModels();
            logger.info(`[ModelManager] 已从所有模型中移除提供者: ${providerName}`);
        }
    }

    /**
     * 获取指定提供者支持的所有模型 ID
     * @param providerName 提供者名称
     */
    public getModelsByProvider(providerName: string): string[] {
        if (!providerName) return [];
        const target = providerName.toLowerCase();
        return this.models
            .filter(m => {
                if (!m.owned_by) return false;
                return m.owned_by.split(/[,，]/).some(p => p.trim().toLowerCase() === target);
            })
            .map(m => m.id);
    }
}

export default new ModelManager();
