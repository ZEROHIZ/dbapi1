/**
 * @file request-logger.ts
 * @description 结构化 API 请求与响应日志管理器，负责收集、存储及持久化每次 API 调用的操作（含成功与失败错误）、耗时、分配账号、请求体与响应结果。
 */

import fs from "fs-extra";
import path from "path";
import util from "@/lib/util.ts";
import logger from "@/lib/logger.ts";
import AccountManager from "@/lib/account-manager.ts";
import { format as dateFormat } from "date-fns";

const DATA_DIR = path.join(process.cwd(), "data");
const REQUEST_LOGS_FILE = path.join(DATA_DIR, "request-logs.json");
const MAX_LOG_ENTRIES = 1000;

export interface RequestLogEntry {
    id: number;
    action: string;
    model: string;
    tokenSummary: string;
    accountId?: string;
    status: "completed" | "failed" | "running";
    progress: string;
    statusCode: number;
    summary: string;
    duration: number; // 秒，保留两位小数
    timestamp: string;
    requestData: any;
    responseData: any;
}

class RequestLoggerManager {
    private logs: RequestLogEntry[] = [];
    private nextId: number = 1;
    private saveQueue: Promise<void> = Promise.resolve();

    constructor() {
        this.loadSync();
    }

    private loadSync() {
        try {
            fs.ensureDirSync(DATA_DIR);
            if (fs.pathExistsSync(REQUEST_LOGS_FILE)) {
                const stored = fs.readJsonSync(REQUEST_LOGS_FILE);
                if (Array.isArray(stored)) {
                    // 仅保留包含标准 action 属性的结构化日志，过滤掉旧版系统底层自动记录的格式不符条目
                    this.logs = stored.filter(l => l && typeof l === 'object' && typeof l.action === 'string' && l.action.length > 0);
                    if (this.logs.length > 0) {
                        const maxId = Math.max(...this.logs.map(l => Number(l.id) || 0));
                        this.nextId = maxId + 1;
                    }
                }
            }
        } catch (e) {
            logger.error("[RequestLogger] 加载请求日志文件失败:", e);
            this.logs = [];
        }
    }

    private async saveLogs(): Promise<void> {
        this.saveQueue = this.saveQueue.then(async () => {
            try {
                await fs.writeJson(REQUEST_LOGS_FILE, this.logs, { spaces: 2 });
            } catch (e) {
                logger.error("[RequestLogger] 保存请求日志文件失败:", e);
            }
        });
        return this.saveQueue;
    }

    /**
     * 清理敏感或超长 Base64 字符串，并支持 Error 对象的属性完整序列化
     */
    private sanitizePayload(data: any): any {
        if (!data) return data;
        if (data instanceof Error) {
            data = {
                name: data.name,
                message: data.message,
                code: (data as any).code || (data as any).errcode || (data as any).statusCode,
                stack: data.stack
            };
        } else if (typeof data === "object" && data.error instanceof Error) {
            data = {
                ...data,
                error: {
                    name: data.error.name,
                    message: data.error.message,
                    code: (data.error as any).code || (data.error as any).errcode,
                    stack: data.error.stack
                }
            };
        }
        try {
            const str = JSON.stringify(data);
            if (!str) return data;

            // 替换 base64
            const cleaned = str.replace(/data:image\/[^;]+;base64,[A-Za-z0-9+/=]+/g, "[BASE64_IMAGE_DATA]")
                               .replace(/"b64_json":\s*"[A-Za-z0-9+/=]{100,}"/g, '"b64_json": "[BASE64_OMITTED]"');
            
            return JSON.parse(cleaned);
        } catch {
            return data;
        }
    }

    /**
     * 添加新的 API 请求调用日志
     */
    public async addLog(entry: Omit<RequestLogEntry, "id" | "timestamp">): Promise<RequestLogEntry> {
        const id = this.nextId++;
        const timestamp = dateFormat(new Date(), "yyyy/MM/dd HH:mm:ss");

        const newEntry: RequestLogEntry = {
            ...entry,
            id,
            timestamp,
            requestData: this.sanitizePayload(entry.requestData),
            responseData: this.sanitizePayload(entry.responseData)
        };

        // 插到列表最前面
        this.logs.unshift(newEntry);

        // 控制保留上限
        if (this.logs.length > MAX_LOG_ENTRIES) {
            this.logs = this.logs.slice(0, MAX_LOG_ENTRIES);
        }

        await this.saveLogs();
        return newEntry;
    }

    /**
     * 更新已有请求日志（用于异步生成任务状态更新）
     */
    public async updateLog(id: number, patch: Partial<Omit<RequestLogEntry, "id" | "timestamp">>): Promise<RequestLogEntry | null> {
        const target = this.logs.find(l => l.id === id);
        if (!target) return null;

        if (patch.status !== undefined) target.status = patch.status;
        if (patch.progress !== undefined) target.progress = patch.progress;
        if (patch.statusCode !== undefined) target.statusCode = patch.statusCode;
        if (patch.summary !== undefined) target.summary = patch.summary;
        if (patch.duration !== undefined) target.duration = patch.duration;
        if (patch.accountId !== undefined) target.accountId = patch.accountId;
        if (patch.tokenSummary !== undefined) target.tokenSummary = patch.tokenSummary;
        if (patch.model !== undefined) target.model = patch.model;
        if (patch.requestData !== undefined) target.requestData = this.sanitizePayload(patch.requestData);
        if (patch.responseData !== undefined) target.responseData = this.sanitizePayload(patch.responseData);

        await this.saveLogs();
        return target;
    }

    private resolveLogTokenSummary(item: RequestLogEntry): string {
        const dynamicSummary = item.accountId ? AccountManager.getAccountDisplayName(item.accountId) : item.tokenSummary;
        return dynamicSummary || item.tokenSummary || "未知";
    }

    /**
     * 获取日志列表（支持分页、Token渠道筛选、操作类型/状态筛选及关键词搜索）
     */
    public getLogs(query: {
        page?: number;
        pageSize?: number;
        keyword?: string;
        action?: string;
        status?: string;
        account?: string;
    } = {}) {
        // 汇总所有可选 Token/渠道（合并当前已配置账号 + 历史日志出现过的账号/渠道）
        const optionMap = new Map<string, { value: string; label: string; count: number }>();
        for (const acc of AccountManager.getAccountsData()) {
            const label = AccountManager.getAccountDisplayName(acc.id);
            optionMap.set(acc.id, { value: acc.id, label, count: 0 });
        }
        for (const l of this.logs) {
            const label = this.resolveLogTokenSummary(l);
            const key = l.accountId || `summary:${label}`;
            const existing = optionMap.get(key);
            if (existing) {
                existing.count += 1;
                existing.label = label;
            } else {
                optionMap.set(key, { value: key, label, count: 1 });
            }
        }
        const accounts = [...optionMap.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, "zh-CN"));

        let result = [...this.logs];

        if (query.account && query.account !== "all") {
            const accFilter = query.account;
            result = result.filter(l => {
                const label = this.resolveLogTokenSummary(l);
                const key = l.accountId || `summary:${label}`;
                return key === accFilter || l.accountId === accFilter || label === accFilter;
            });
        }

        if (query.action && query.action !== "all") {
            result = result.filter(l =>
                l.action === query.action ||
                (query.action === "chat" && (l.action === "chat" || l.action === "chat_completion"))
            );
        }

        if (query.status && query.status !== "all") {
            result = result.filter(l => l.status === query.status);
        }

        if (query.keyword) {
            const kw = query.keyword.toLowerCase();
            result = result.filter(l => {
                const label = this.resolveLogTokenSummary(l);
                return (
                    l.model?.toLowerCase().includes(kw) ||
                    label.toLowerCase().includes(kw) ||
                    l.tokenSummary?.toLowerCase().includes(kw) ||
                    l.summary?.toLowerCase().includes(kw) ||
                    l.action?.toLowerCase().includes(kw)
                );
            });
        }

        let completedCount = 0;
        let failedCount = 0;
        let rateLimitedCount = 0;
        for (const l of result) {
            if (l.status === "completed") completedCount++;
            else if (l.status === "failed") {
                failedCount++;
                const s = (l.summary || "").toLowerCase();
                if (s.includes("710022004") || s.includes("rate limited") || l.statusCode === 429) {
                    rateLimitedCount++;
                }
            }
        }

        const page = Math.max(1, Number(query.page || 1));
        const pageSize = Math.max(1, Math.min(100, Number(query.pageSize || 20)));
        const total = result.length;
        const totalPages = Math.ceil(total / pageSize);
        const startIndex = (page - 1) * pageSize;

        // 动态读取最新的账号备注/名称，确保改了备注后历史日志同步展示最新的备注
        const items = result.slice(startIndex, startIndex + pageSize).map(item => {
            const resolvedLabel = this.resolveLogTokenSummary(item);
            return {
                ...item,
                tokenSummary: resolvedLabel,
                accountKey: item.accountId || `summary:${resolvedLabel}`
            };
        });

        return {
            items,
            total,
            page,
            pageSize,
            totalPages,
            accounts,
            stats: {
                completed: completedCount,
                failed: failedCount,
                rateLimited: rateLimitedCount
            }
        };
    }

    /**
     * 获取单条日志详情
     */
    public getLogById(id: number): RequestLogEntry | null {
        const item = this.logs.find(l => l.id === id);
        if (!item) return null;
        const dynamicSummary = item.accountId ? AccountManager.getAccountDisplayName(item.accountId) : item.tokenSummary;
        return {
            ...item,
            tokenSummary: dynamicSummary || item.tokenSummary
        };
    }

    /**
     * 清空所有请求日志
     */
    public async clearLogs(): Promise<void> {
        this.logs = [];
        await this.saveLogs();
    }
}

export default new RequestLoggerManager();
