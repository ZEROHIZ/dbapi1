/**
 * @file account-manager.ts
 * @description 账号池与渠道管理器，负责账号的状态锁定/释放、队列并发调度与冷却到期唤醒、完整浏览器 Cookie/指纹持久化与关联同步、模型映射解析、额度控制及统一用量统计。
 */

import fs from "fs-extra";
import path from "path";
import util from "@/lib/util.ts";
import logger from "@/lib/logger.ts";
import cron from "cron";
import axios from "axios";
import { EventEmitter } from "events";
import ResponsePolicyManager, { PolicyAction } from "./response-policy.ts";
import ModelManager from "./model-manager.ts";
import JimengModelManager from "./jimeng-model-manager.ts";
import APIException from './exceptions/APIException.ts';
import { generateApiKey, parseKeyList } from "@/lib/auth.ts";
import { diffModelLists, parseModelList, selectAccountLruWeighted } from "@/lib/scheduler.ts";
import {
  DoubaoBrowserWindowMode,
  DoubaoRequestMode,
  normalizeDoubaoBrowserWindowMode,
  normalizeDoubaoRequestMode,
} from "@/doubao/risk-control.ts";


const DATA_DIR = path.join(process.cwd(), "data");
const ACCOUNTS_FILE = path.join(DATA_DIR, "accounts.json");
const SETTINGS_FILE = path.join(DATA_DIR, "settings.json");

export enum AccountStatus {
  IDLE = "idle",
  BUSY = "busy",
  COOLDOWN = "cooldown",
  CAPTCHA = "captcha"
}

export type AccountType = "doubao" | "openai" | "jimeng" | "miaoxiang" | string;
export type AccountCapability = "chat" | "image" | "video" | "music";
export type AccountAuthMode = "sessionid_only" | "manual_browser_login";

export interface BrowserCookieSnapshot {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: string;
}

export interface BrowserStorageSnapshot {
  localStorage?: Record<string, string>;
  sessionStorage?: Record<string, string>;
}

export interface BrowserFingerprintSnapshot {
  [key: string]: any;
}


export interface Account {
  id: string;
  token: string;
  name: string;
  enabled: boolean;

  // 类型与权重
  type: AccountType;
  weight: number;

  // 第三方 OpenAI 兼容 API 字段
  baseUrl?: string;
  apiKey?: string;
  capability?: AccountCapability;
  modelName?: string;

  // 设备信息与浏览器指纹
  deviceId?: string;
  webId?: string;
  userId?: string;
  authMode?: AccountAuthMode;
  browserProfileId?: string;
  browserUserDataDir?: string;
  browserExecutablePath?: string;
  browserType?: string;
  browserFingerprint?: BrowserFingerprintSnapshot;
  browserFingerprintSeed?: string;
  browserCookies?: BrowserCookieSnapshot[];
  browserStorageState?: BrowserStorageSnapshot;
  lastBrowserOpenAt?: number;
  lastSyncAt?: number;
  lastProbeAt?: number;
  lastProbeResult?: Record<string, any> | null;
  lastProbeError?: string;
  lastLoginDetectedAt?: number;
  sessionIdSource?: string;
  targetUrl?: string;
  enableProbe?: boolean;

  // 渠道支持的模型列表，例如 "doubao,doubao-pro"
  models?: string;
  // 模型重定向映射 JSON，例如 {"doubao-image": "Seedream 4.5"}
  modelMapping?: string;
  // 备注，用于区分同一渠道下的不同 Key
  remark?: string;
  // 关联的浏览器档案账号 ID（用于浏览器同步 Cookie 后自动回写渠道 Token）
  sourceBrowserAccountId?: string;
  // 模型合并策略
  mergePolicy?: "new" | "merge";

  // 描述该渠道支持的功能标志
  isChat?: boolean;
  isImage?: boolean;
  isVideo?: boolean;
  isMusic?: boolean;

  // 统计与限制
  limitChat: number;  // -1 表示不限
  limitImage: number;
  limitVideo: number;
  limitMusic: number;

  usageChat: number;
  usageImage: number;
  usageVideo: number;
  usageMusic: number;

  // 仅当上游返回「今日生成次数已达上限」时标记对应类型为当日已耗尽（次日零点自动清空）
  exhaustedToday?: Partial<Record<AccountCapability, boolean>>;

  totalUsage: number; // 总调用次数

  // Token 用量统计
  totalPromptTokens: number;
  totalCompletionTokens: number;

  // 运行时状态
  status?: AccountStatus;
  lastUsed?: number;
  cooldownUntil?: number;   // 状态码策略导致的长冷却
  cooldownReason?: string;
  needsCaptcha?: boolean;   // 触发 710022004 人机风控验证，暂停调度直至验证/解除
  captchaTriggeredAt?: number;
  captchaReason?: string;

  // 健康检查
  lastHealthCheck?: number;
  healthStatus?: "healthy" | "unhealthy";
  healthError?: string;
  skipHealthCheck?: boolean; // 是否跳过健康检查

  // 兼容旧字段（读取时转换，保存时废弃）
  dailyLimit?: number;
  dailyUsage?: number;
}


export interface ApiKeyItem {
  id: string;
  name: string;
  key: string;
  enabled: boolean;
  createdAt: number;
}

export interface Settings {
  cooldownTime: number; // ms
  defaultModel: string;
  opendoubaoModel?: string; // opendoubao 兼容模式内部实际调用的生图模型
  apiKeys?: string; // 允许调用 /v1/* 的 API Key 列表（逗号或换行分隔，兼容旧版）
  apiKeyItems?: ApiKeyItem[]; // 结构化 API Key 管理列表
  allowDirectSession?: boolean; // 是否允许客户端直传豆包 sessionid
  adminPassword?: string; // 管理后台密码（持久化覆盖）
  enableHealthCheck?: boolean;
  videoTimeout?: number;
  musicTimeout?: number;
  imageGenerationDelayMs?: number;
  browserExecutablePath?: string;
  browserProbeIntervalMinutes?: number;
  browserProbeIntervalHours?: number;
  browserProbeHeadless?: boolean;
  videoViolationKeywords?: string;
  doubaoRequestMode?: DoubaoRequestMode;
  doubaoBrowserIdleCloseSeconds?: number;
  doubaoBrowserHeadless?: boolean;
  doubaoBrowserWindowMode?: DoubaoBrowserWindowMode;
}

const STORED_BROWSER_COOKIE_NAMES = new Set([
  "sessionid",
  "sessionid_ss",
  "sid_tt",
  "sid_guard",
  "uid_tt",
  "uid_tt_ss",
  "ttwid",
  "s_v_web_id",
  "odin_tt",
  "passport_csrf_token",
  "passport_csrf_token_default",
  "x-web-secsdk-uid",
  "csrf_token",
  "msToken",
  "n_mh",
  "_bd_ticket_crypt_cookie",
  "x_tt_token",
  "sid_ucp_v1",
  "ssid_ucp_v1",
  "store-region",
  "store-region-src",
]);
const STORED_LOCAL_STORAGE_KEYS = new Set([
  "samantha_web_web_id",
  "flow_tea_user_id",
]);
const STORED_SESSION_STORAGE_KEYS = new Set<string>();
const MAX_STORED_BROWSER_VALUE_LENGTH = 4096;

function normalizeBrowserStringMap(
  source: Record<string, any> | undefined,
  allowedKeys: Set<string>
) {
  const normalized: Record<string, string> = {};
  if (!source || typeof source !== "object") return normalized;

  for (const [key, rawValue] of Object.entries(source)) {
    if (!allowedKeys.has(key)) continue;
    const value = String(rawValue ?? "");
    normalized[key] = value.length > MAX_STORED_BROWSER_VALUE_LENGTH
      ? value.slice(0, MAX_STORED_BROWSER_VALUE_LENGTH)
      : value;
  }

  return normalized;
}

function normalizeBrowserStorageState(
  source: BrowserStorageSnapshot | undefined
): BrowserStorageSnapshot {
  return {
    localStorage: normalizeBrowserStringMap(
      source?.localStorage,
      STORED_LOCAL_STORAGE_KEYS
    ),
    sessionStorage: normalizeBrowserStringMap(
      source?.sessionStorage,
      STORED_SESSION_STORAGE_KEYS
    ),
  };
}

function normalizeBrowserCookies(
  source: BrowserCookieSnapshot[] | undefined
): BrowserCookieSnapshot[] {
  if (!Array.isArray(source)) return [];
  return source
    .filter((cookie) => STORED_BROWSER_COOKIE_NAMES.has(String(cookie.name || "")))
    .map((cookie) => ({
      name: cookie.name,
      value: String(cookie.value || ""),
      domain: cookie.domain,
      path: cookie.path,
      expires: cookie.expires,
      httpOnly: cookie.httpOnly,
      secure: cookie.secure,
      sameSite: cookie.sameSite,
    }));
}

function browserStateNeedsPrune(raw: any) {
  const localStorage = raw?.browserStorageState?.localStorage || {};
  const sessionStorage = raw?.browserStorageState?.sessionStorage || {};
  const cookies = Array.isArray(raw?.browserCookies) ? raw.browserCookies : [];
  return (
    Object.entries(localStorage).some(
      ([key, value]) =>
        !STORED_LOCAL_STORAGE_KEYS.has(key) ||
        String(value ?? "").length > MAX_STORED_BROWSER_VALUE_LENGTH
    ) ||
    Object.entries(sessionStorage).some(
      ([key, value]) =>
        !STORED_SESSION_STORAGE_KEYS.has(key) ||
        String(value ?? "").length > MAX_STORED_BROWSER_VALUE_LENGTH
    ) ||
    cookies.some((cookie: BrowserCookieSnapshot) =>
      !STORED_BROWSER_COOKIE_NAMES.has(String(cookie.name || ""))
    )
  );
}


export type RequestType = "chat" | "image" | "video" | "music";

class AccountManager extends EventEmitter {
  private accounts: Account[] = [];
  private browserProbeJobRunning: boolean = false;
  private settings: Settings = {
    cooldownTime: 10000,
    defaultModel: "doubao-lite-4k",
    apiKeys: "",
    apiKeyItems: [],
    allowDirectSession: true,
    adminPassword: "",
    videoTimeout: 180000,
    musicTimeout: 180000,
    imageGenerationDelayMs: 3000,
    browserExecutablePath: process.env.FINGERPRINT_CHROMIUM_PATH || "",
    browserProbeIntervalMinutes: 720,
    browserProbeHeadless: true,
    videoViolationKeywords: "版权限制, 涉及版权, 可能涉及版权, 版权保护, 版权, 疑似包含侵权, 侵权 / 违规, 侵权, 违规, 换个主题再试试, 无法返回该内容, 生成额度未扣除, 出于肖像保护考虑, 不支持上传真实人脸, 真实人脸素材, 敏感内容, 涉及违规",
    doubaoRequestMode: "auto",
    doubaoBrowserIdleCloseSeconds: 60,
    doubaoBrowserHeadless: process.platform !== "win32",
    doubaoBrowserWindowMode: process.platform === "win32" ? "offscreen" : "headless",
  };

  private saveQueue: Promise<void> = Promise.resolve();
  private saveScheduled: Promise<void> | null = null;

  // 队列中需要记录请求类型与已排除的失败账号
  private queue: Array<{
    type: RequestType;
    modelId?: string;
    excludeAccountIds?: Set<string>;
    resolve: (account: Account) => void;
    reject: (err: any) => void
  }> = [];

  /**
   * 当模型管理页面手动修改某模型的提供者列表时，仅增量同步该单个模型到对应渠道的所有账号
   */
  public async applyModelProviderDiff(modelId: string, addedProviders: string[], removedProviders: string[]) {
    if (!modelId) return;
    let modified = false;
    const addedLower = new Set(addedProviders.map(p => p.toLowerCase()));
    const removedLower = new Set(removedProviders.map(p => p.toLowerCase()));

    this.accounts.forEach(acc => {
      if (this.isBrowserManagedAccount(acc)) return;
      const chLower = (acc.name || "").toLowerCase();
      if (!chLower) return;

      if (addedLower.has(chLower)) {
        const list = parseModelList(acc.models);
        if (!list.includes(modelId)) {
          list.push(modelId);
          acc.models = list.join(', ');
          modified = true;
        }
      } else if (removedLower.has(chLower)) {
        const list = parseModelList(acc.models);
        const filtered = list.filter(m => m !== modelId);
        if (filtered.length !== list.length) {
          acc.models = filtered.join(', ');
          modified = true;
        }
      }
    });

    if (modified) {
      await this.saveAccounts();
      logger.info(`[AccountManager] 已按模型 [${modelId}] 的提供者变更增量同步渠道模型列表`);
    }
  }

  /**
   * 当模型管理页面删除某个模型时，从所有账号的支持模型列表中一并清理
   */
  public async removeModelFromAllAccounts(modelId: string) {
    if (!modelId) return;
    let modified = false;

    this.accounts.forEach(acc => {
      if (this.isBrowserManagedAccount(acc)) return;
      const list = parseModelList(acc.models);
      const filtered = list.filter(m => m !== modelId);
      if (filtered.length !== list.length) {
        acc.models = filtered.join(', ');
        modified = true;
      }
    });

    if (modified) {
      await this.saveAccounts();
      logger.info(`[AccountManager] 已从所有账号中移除已删除模型: ${modelId}`);
    }
  }

  constructor() {
    super();
    this.init();
  }

  private async init() {
    await fs.ensureDir(DATA_DIR);
    await this.loadAccounts();
    await this.loadSettings();

    // 每天 0 点重置
    new cron.CronJob("0 0 0 * * *", () => {
      this.resetDailyUsage();
    }).start();

    // 账号健康检查：每 30 分钟执行一次
    new cron.CronJob('0 */30 * * * *', () => {
      if (this.settings.enableHealthCheck !== false) {
        this.checkAllAccountsHealth();
      }
    }, null, true);

    // 浏览器档案探活：每分钟检查一次是否到期
    new cron.CronJob("0 * * * * *", () => {
      const intervalMinutes = Number(this.settings.browserProbeIntervalMinutes || 0);
      if (intervalMinutes > 0) {
        this.probeBrowserAccountsIfDue().catch(err => {
          logger.error("[AccountManager] 浏览器档案定时探活失败:", err);
        });
      }
    }, null, true);

    logger.success("[AccountManager] 初始化完成，已启动定时任务");

    // 初始化运行时状态
    this.accounts.forEach((acc) => {
      acc.status = AccountStatus.IDLE;
    });

    const apiAccountsCount = this.accounts.filter(a => !this.isBrowserManagedAccount(a)).length;
    const browserAccountsCount = this.accounts.filter(a => this.isBrowserManagedAccount(a)).length;
    const browserProbeAccounts = this.getBrowserProbeAccounts();
    logger.info(
      "[AccountManager] 系统初始化完成，已加载 API 渠道账号 " +
      apiAccountsCount +
      " 个，浏览器档案账号 " +
      browserAccountsCount +
      " 个（其中参与探活 " +
      browserProbeAccounts.length +
      " 个），浏览器探活间隔：" +
      (this.settings.browserProbeIntervalMinutes || 0) +
      " 分钟"
    );
  }

  private async loadAccounts() {
    try {
      if (await fs.pathExists(ACCOUNTS_FILE)) {
        const stored = await fs.readJson(ACCOUNTS_FILE);
        const storedAccounts = Array.isArray(stored) ? stored : (stored.accounts || []);
        let prunedBrowserState = false;
        this.accounts = storedAccounts.map((s: any) => {
          const browserCookies = normalizeBrowserCookies(s.browserCookies);
          const browserStorageState = normalizeBrowserStorageState(s.browserStorageState);
          if (browserStateNeedsPrune(s)) prunedBrowserState = true;

          const accountId = s.id || util.uuid();
          return ({
            ...s,
            id: accountId,
            token: s.token || accountId,
            status: AccountStatus.IDLE,
            type: s.type || "doubao",
            weight: s.weight || 1,
            baseUrl: s.baseUrl || "",
            apiKey: s.apiKey || "",
            capability: s.capability || undefined,
            modelName: s.modelName || "",
            totalPromptTokens: s.totalPromptTokens || 0,
            totalCompletionTokens: s.totalCompletionTokens || 0,
            cooldownUntil: s.cooldownUntil || 0,
            userId: s.userId || "",
            authMode: s.authMode || "sessionid_only",
            targetUrl: s.targetUrl || "",
            enableProbe: s.enableProbe !== undefined ? s.enableProbe : true,
            browserProfileId: s.browserProfileId || "",
            browserUserDataDir: s.browserUserDataDir || "",
            browserExecutablePath: s.browserExecutablePath || "",
            browserType: s.browserType || "chromium",
            browserFingerprint: s.browserFingerprint || undefined,
            browserFingerprintSeed: s.browserFingerprintSeed || "",
            browserCookies,
            browserStorageState,
            lastBrowserOpenAt: s.lastBrowserOpenAt || 0,
            lastSyncAt: s.lastSyncAt || 0,
            lastProbeAt: s.lastProbeAt || 0,
            lastProbeResult: s.lastProbeResult || null,
            lastProbeError: s.lastProbeError || "",
            lastLoginDetectedAt: s.lastLoginDetectedAt || 0,
            sessionIdSource: s.sessionIdSource || "",
            models: s.models || "",
            modelMapping: s.modelMapping || "",
            mergePolicy: s.mergePolicy || "merge",
            // 兼容旧数据：默认不预设固定额度上限（-1），仅在上游触发上限时暂停当日调度
            limitChat: s.limitChat !== undefined ? s.limitChat : -1,
            limitImage: s.limitImage !== undefined ? s.limitImage : -1,
            limitVideo: s.limitVideo !== undefined ? s.limitVideo : -1,
            limitMusic: s.limitMusic !== undefined ? s.limitMusic : -1,
            usageChat: s.usageChat || 0,
            usageImage: s.usageImage || 0,
            usageVideo: s.usageVideo || 0,
            usageMusic: s.usageMusic || 0,
            exhaustedToday: s.exhaustedToday && typeof s.exhaustedToday === "object" ? { ...s.exhaustedToday } : {},
            needsCaptcha: Boolean(s.needsCaptcha),
            captchaTriggeredAt: Number(s.captchaTriggeredAt || 0),
            captchaReason: String(s.captchaReason || ""),
            totalUsage: s.totalUsage || 0
          });
        });
        if (prunedBrowserState) {
          logger.warn("[AccountManager] 已裁剪浏览器账号中过大的 cookie/localStorage 持久化字段");
          await this.saveAccounts();
        }
      }
    } catch (e) {
      logger.error("加载账号文件失败:", e);
    }
  }

  public saveAccounts(): Promise<void> {
    if (this.saveScheduled) {
      return this.saveScheduled;
    }

    this.saveScheduled = new Promise<void>((resolve) => {
      setImmediate(() => {
        this.saveScheduled = null;
        // 仅保存必要字段，清理旧字段（不包含运行时的 status/lastUsed）
        const toSave = this.accounts.map(a => ({
          id: a.id, token: a.token, name: a.name, enabled: a.enabled,
          type: a.type, weight: a.weight,
          baseUrl: a.baseUrl, apiKey: a.apiKey, capability: a.capability, modelName: a.modelName,
          models: a.models, modelMapping: a.modelMapping, mergePolicy: a.mergePolicy || "merge",
          remark: a.remark,
          sourceBrowserAccountId: a.sourceBrowserAccountId,
          deviceId: a.deviceId, webId: a.webId, userId: a.userId,
          targetUrl: a.targetUrl,
          enableProbe: a.enableProbe,
          authMode: a.authMode || "sessionid_only",
          browserProfileId: a.browserProfileId,
          browserUserDataDir: a.browserUserDataDir,
          browserExecutablePath: a.browserExecutablePath,
          browserType: a.browserType,
          browserFingerprint: a.browserFingerprint,
          browserFingerprintSeed: a.browserFingerprintSeed,
          browserCookies: normalizeBrowserCookies(a.browserCookies),
          browserStorageState: normalizeBrowserStorageState(a.browserStorageState),
          lastBrowserOpenAt: a.lastBrowserOpenAt,
          lastSyncAt: a.lastSyncAt,
          lastProbeAt: a.lastProbeAt,
          lastProbeResult: a.lastProbeResult,
          lastProbeError: a.lastProbeError,
          lastLoginDetectedAt: a.lastLoginDetectedAt,
          sessionIdSource: a.sessionIdSource,
          limitChat: a.limitChat, limitImage: a.limitImage, limitVideo: a.limitVideo, limitMusic: a.limitMusic,
          usageChat: a.usageChat, usageImage: a.usageImage, usageVideo: a.usageVideo, usageMusic: a.usageMusic,
          exhaustedToday: a.exhaustedToday && typeof a.exhaustedToday === "object" ? a.exhaustedToday : {},
          totalUsage: a.totalUsage,
          totalPromptTokens: a.totalPromptTokens,
          totalCompletionTokens: a.totalCompletionTokens,
          cooldownUntil: a.cooldownUntil,
          cooldownReason: a.cooldownReason,
          needsCaptcha: Boolean(a.needsCaptcha),
          captchaTriggeredAt: a.captchaTriggeredAt || 0,
          captchaReason: a.captchaReason || ""
        }));

        this.saveQueue = this.saveQueue.then(async () => {
          try {
            await fs.writeJson(ACCOUNTS_FILE, { accounts: toSave }, { spaces: 2 });
          } catch (e) {
            logger.error("保存账号文件失败:", e);
          }
        }).then(resolve, resolve);
      });
    });

    return this.saveScheduled;
  }

  private async loadSettings() {
    try {
      if (await fs.pathExists(SETTINGS_FILE)) {
        const loaded = await fs.readJson(SETTINGS_FILE);
        // 兼容旧的 videoPollingTimeout 字段
        if (loaded.videoPollingTimeout !== undefined && loaded.videoTimeout === undefined) {
          loaded.videoTimeout = loaded.videoPollingTimeout;
        }
        if (loaded.browserProbeIntervalMinutes === undefined && loaded.browserProbeIntervalHours !== undefined) {
          loaded.browserProbeIntervalMinutes = Number(loaded.browserProbeIntervalHours) * 60;
        }
        delete loaded.enableKeepAlive;
        delete loaded.keepAliveIntervalMinutes;
        this.settings = { ...this.settings, ...loaded };
        this.settings.doubaoRequestMode = normalizeDoubaoRequestMode(this.settings.doubaoRequestMode);
        const loadedIdleSeconds = Number(this.settings.doubaoBrowserIdleCloseSeconds);
        this.settings.doubaoBrowserIdleCloseSeconds = Number.isFinite(loadedIdleSeconds) && loadedIdleSeconds >= 0
          ? Math.floor(loadedIdleSeconds)
          : 60;
        this.settings.doubaoBrowserWindowMode = normalizeDoubaoBrowserWindowMode(
          this.settings.doubaoBrowserWindowMode,
          this.settings.doubaoBrowserHeadless
        );
        this.settings.doubaoBrowserHeadless = this.settings.doubaoBrowserWindowMode === "headless";
        const rawItems = Array.isArray(this.settings.apiKeyItems) ? this.settings.apiKeyItems : [];
        const normalizedItems: ApiKeyItem[] = rawItems
          .filter((item: any) => item && typeof item.key === "string" && item.key.trim().length > 0)
          .map((item: any, idx: number) => ({
            id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : util.uuid(),
            name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : `API Key ${idx + 1}`,
            key: item.key.trim(),
            enabled: item.enabled !== false,
            createdAt: typeof item.createdAt === "number" && Number.isFinite(item.createdAt) ? item.createdAt : Date.now(),
          }));

        if (normalizedItems.length === 0 && this.settings.apiKeys) {
          const legacyKeys = parseKeyList(this.settings.apiKeys);
          legacyKeys.forEach((key, idx) => {
            normalizedItems.push({
              id: util.uuid(),
              name: `Legacy Key ${idx + 1}`,
              key,
              enabled: true,
              createdAt: Date.now(),
            });
          });
        }
        this.settings.apiKeyItems = normalizedItems;
      }
    } catch (e) {
      logger.error("加载设置失败:", e);
    }
  }

  public async saveSettings(newSettings: Partial<Settings>) {
    const previousPassword = this.settings.adminPassword || "";
    const previousApiKeyItems = Array.isArray(this.settings.apiKeyItems) ? this.settings.apiKeyItems : [];
    const incomingPassword = typeof newSettings.adminPassword === "string" ? newSettings.adminPassword.trim() : "";
    const incomingIdleSeconds = newSettings.doubaoBrowserIdleCloseSeconds;
    const resolvedIdleSeconds = incomingIdleSeconds !== undefined
      ? (Number.isFinite(Number(incomingIdleSeconds)) && Number(incomingIdleSeconds) >= 0 ? Math.floor(Number(incomingIdleSeconds)) : 60)
      : (Number.isFinite(Number(this.settings.doubaoBrowserIdleCloseSeconds)) && Number(this.settings.doubaoBrowserIdleCloseSeconds) >= 0
        ? Math.floor(Number(this.settings.doubaoBrowserIdleCloseSeconds))
        : 60);
    this.settings = {
      ...this.settings,
      ...newSettings,
      apiKeyItems: newSettings.apiKeyItems !== undefined ? newSettings.apiKeyItems : previousApiKeyItems,
      adminPassword: incomingPassword || previousPassword,
      doubaoRequestMode: normalizeDoubaoRequestMode(newSettings.doubaoRequestMode ?? this.settings.doubaoRequestMode),
      doubaoBrowserIdleCloseSeconds: resolvedIdleSeconds,
      doubaoBrowserWindowMode: normalizeDoubaoBrowserWindowMode(
        newSettings.doubaoBrowserWindowMode,
        newSettings.doubaoBrowserHeadless !== undefined
          ? newSettings.doubaoBrowserHeadless
          : (this.settings.doubaoBrowserWindowMode ? undefined : this.settings.doubaoBrowserHeadless)
      ),
    };
    this.settings.doubaoBrowserHeadless = this.settings.doubaoBrowserWindowMode === "headless";
    try {
      const settingsToSave: Settings = {
        cooldownTime: this.settings.cooldownTime,
        defaultModel: this.settings.defaultModel,
        opendoubaoModel: this.settings.opendoubaoModel,
        apiKeys: this.settings.apiKeys,
        apiKeyItems: this.settings.apiKeyItems || [],
        allowDirectSession: this.settings.allowDirectSession !== false,
        adminPassword: this.settings.adminPassword,
        enableHealthCheck: this.settings.enableHealthCheck,
        videoTimeout: this.settings.videoTimeout,
        musicTimeout: this.settings.musicTimeout,
        imageGenerationDelayMs: this.settings.imageGenerationDelayMs,
        browserExecutablePath: this.settings.browserExecutablePath,
        browserProbeIntervalMinutes: this.settings.browserProbeIntervalMinutes,
        browserProbeIntervalHours: this.settings.browserProbeIntervalHours,
        browserProbeHeadless: this.settings.browserProbeHeadless,
        videoViolationKeywords: this.settings.videoViolationKeywords,
        doubaoRequestMode: this.settings.doubaoRequestMode,
        doubaoBrowserIdleCloseSeconds: this.settings.doubaoBrowserIdleCloseSeconds,
        doubaoBrowserHeadless: this.settings.doubaoBrowserHeadless,
        doubaoBrowserWindowMode: this.settings.doubaoBrowserWindowMode,
      };
      await fs.writeJson(SETTINGS_FILE, settingsToSave, { spaces: 2 });
    } catch (e) {
      logger.error("保存设置失败:", e);
    }
  }

  /**
   * 检查某个账号是否支持特定的请求类型与模型
   * 如果 models 字段留空，默认仅支持属于该账号渠道类型 (type) 的模型
   */
  public isAccountSupportingModel(a: Account, type: RequestType, modelId?: string): boolean {
    if (!a.enabled) return false;
    if (this.isBrowserManagedAccount(a)) return false;

    const isJimeng = (type as string) === "jimeng" || this.isJimengModel(modelId);
    if (isJimeng) {
      if (a.type !== "jimeng") return false;
    } else {
      if (a.type === "jimeng") return false;
    }

    // 检查能力标志
    if (type === 'chat' && a.isChat === false) return false;
    if (type === 'image' && a.isImage === false) return false;
    if (type === 'video' && a.isVideo === false) return false;
    if (type === 'music' && a.isMusic === false) return false;

    if (modelId) {
      // 1. 若账号配置了显式的模型列表 (models)，必须在列表中（支持原模型名、映射后的后端模型名或视频默认渠道名）
      if (a.models && a.models.trim().length > 0) {
        const supportedModels = a.models.split(/[,，]/).map(m => m.trim());
        const mappedModel = this.getMappedModel(a.id, modelId);
        const isVideoAlias = type === 'video' && ['sdmini', 'sdfast', 'seedance_v2.0_mini', 'seedance_v2.0', 'seedance_v2.0_std'].includes((mappedModel || modelId).toLowerCase());
        const matched = supportedModels.includes(modelId) ||
          (!!mappedModel && supportedModels.includes(mappedModel)) ||
          (isVideoAlias && supportedModels.includes('doubao-video'));
        if (!matched) return false;
      } else {
        // 2. 若账号 models 字段留空：默认仅匹配属于自己渠道 (owned_by / channelType) 的模型！
        const modelConfig = ModelManager.getModelConfig(modelId);
        const ownedBy = (modelConfig?.owned_by || "").toLowerCase();
        const channelType = (a.type || "doubao").toLowerCase();

        if (channelType === "douyin-miaoxiang") {
          if (!ownedBy.includes("douyin-miaoxiang") && !ownedBy.includes("miaoxiang")) return false;
        } else if (channelType === "jimeng") {
          if (!ownedBy.includes("jimeng") && !this.isJimengModel(modelId)) return false;
        } else if (channelType === "doubao") {
          if (ownedBy.includes("douyin-miaoxiang") || ownedBy.includes("miaoxiang") || ownedBy.includes("jimeng") || ownedBy.includes("openai")) {
            return false;
          }
        } else if (channelType === "openai") {
          if (a.capability && a.capability !== type) return false;
        }
      }
    }

    return true;
  }

  public isAccountTypeExhausted(account: Account, type: RequestType): boolean {
    if (!account?.exhaustedToday) return false;
    return Boolean((account.exhaustedToday as any)[type]);
  }

  // 计算某类服务或特定模型的可用额度；不设固定上限，仅在上游触发上限标记后排除对应账号
  public getTotalRemainingUsage(type: RequestType = 'chat', modelId?: string): number {
    const isJimeng = this.isJimengModel(modelId);
    if (isJimeng) {
      // 即梦模型的额度不受系统限制，直接返回极大值以绕过额度校验
      return 999999;
    }
    const availableCount = this.accounts.filter(
      a => this.isAccountSupportingModel(a, type, modelId) && !a.needsCaptcha && !this.isAccountTypeExhausted(a, type)
    ).length;
    return availableCount > 0 ? availableCount * 999999 : 0;
  }

  private tryGetAvailableAccount(type: RequestType, modelId?: string, excludeAccountIds?: Set<string>): Account | null {
    const total = this.accounts.length;
    if (total === 0) return null;

    const now = Date.now();
    const availableAccounts: Account[] = [];

    // 第一步：筛选出所有当前符合条件的账号
    for (const a of this.accounts) {
      if (excludeAccountIds && excludeAccountIds.has(a.id)) continue;
      if (!this.isAccountSupportingModel(a, type, modelId)) continue;

      // 触发 710022004 人机风控验证的账号暂停调度，等待手动验证并解除风控
      if (a.needsCaptcha) continue;

      // 仅在账号已触发上游当日上限标记时停止调度
      if (this.isAccountTypeExhausted(a, type)) continue;

      // 检查状态码策略或限流导致的冷却
      if (a.cooldownUntil && a.cooldownUntil > now) continue;

      // 检查运行时状态（BUSY/COOLDOWN）
      if (a.status !== AccountStatus.IDLE) continue;

      availableAccounts.push(a);
    }

    if (availableAccounts.length === 0) return null;

    // 第二步：按“最久未使用（LRU）× 权重”选择最冷/最均衡的账号，避免连续命中热号
    return selectAccountLruWeighted(availableAccounts, now);
  }


  public acquireToken(type: RequestType = 'chat', modelId?: string, excludeAccountIds?: Set<string>): Promise<Account> {
    return new Promise((resolve, reject) => {
      // 1. 统一复用 isAccountSupportingModel 检查是否有任何启用且支持该请求的账号
      const capableAccounts = this.accounts.filter(a => this.isAccountSupportingModel(a, type, modelId));

      if (capableAccounts.length === 0) {
        return reject(
          new APIException([-403, "暂无启用的渠道支持 [" + type + (modelId ? ":" + modelId : "") + "]"])
        );
      }

      const nonCaptchaCandidates = capableAccounts.filter(a => !a.needsCaptcha);
      if (nonCaptchaCandidates.length === 0) {
        return reject(
          new APIException([-429, "所有支持 [" + type + (modelId ? ":" + modelId : "") + "] 的账号均已触发人机风控验证，请先完成验证后解除风控"])
        );
      }

      if (excludeAccountIds && excludeAccountIds.size > 0) {
        const remainingCandidates = nonCaptchaCandidates.filter(a => !excludeAccountIds.has(a.id));
        if (remainingCandidates.length === 0) {
          return reject(
            new APIException([-429, "所有支持 [" + type + (modelId ? ":" + modelId : "") + "] 的账号均已在本轮重试中失败"])
          );
        }
      }

      // 2. 检查这些支持账号是否全部已触发当日上游上限
      const remaining = this.getTotalRemainingUsage(type, modelId);
      if (remaining <= 0) {
        return reject(
          new APIException([-403, "今日 [" + type + (modelId ? ":" + modelId : "") + "] 的可用账号额度均已触发上限"])
        );
      }

      // 3. 尝试获取空闲账号
      const account = this.tryGetAvailableAccount(type, modelId, excludeAccountIds);
      if (account) {
        this.lockAccount(account, type);
        resolve(account);
      } else {
        // 4. 进入队列：只有确认有未耗尽且非待验证账号、只是暂时无空闲时才排队
        this.queue.push({ type, modelId, excludeAccountIds, resolve: (account: Account) => resolve(account), reject });
        logger.info("[AccountManager] 暂无可用账号，请求进入队列 [" + type + ":" + (modelId || "any") + "]，当前队列长度: " + this.queue.length);
      }
    });
  }

  private scheduleQueueWakeupAt(timestampMs: number) {
    const MAX_TIMEOUT_MS = 24 * 3600 * 1000;
    const rawDelay = timestampMs - Date.now();
    if (!Number.isFinite(rawDelay) || rawDelay <= 0 || rawDelay > MAX_TIMEOUT_MS) return;
    const delay = Math.max(50, rawDelay + 50);
    const timer = setTimeout(() => this.processQueue(), delay);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
  }

  /**
   * 为触发上游 710022004 人机验证的账号标记 needsCaptcha，暂停调度直至手动完成验证并解除风控
   */
  public async markAccountNeedsCaptcha(accountId: string, reason: string = "710022004-rate limited") {
    const account = this.accounts.find(a => a.id === accountId);
    if (!account) return;
    account.needsCaptcha = true;
    account.captchaTriggeredAt = Date.now();
    account.captchaReason = reason;
    logger.warn(`[AccountManager] 账号 [${account.name}${account.remark ? ` (${account.remark})` : ""}] 触发人机风控验证，已标记为「需验证」并暂停调度: ${reason}`);
    await this.saveAccounts();
  }

  /**
   * 解除账号的人机风控验证状态并重新加入调度池
   */
  public async resetAccountCaptcha(accountId: string): Promise<Account | null> {
    const account = this.accounts.find(a => a.id === accountId);
    if (!account) return null;
    account.needsCaptcha = false;
    account.captchaTriggeredAt = 0;
    account.captchaReason = "";
    account.cooldownUntil = 0;
    account.cooldownReason = "";
    logger.info(`[AccountManager] 账号 [${account.name}${account.remark ? ` (${account.remark})` : ""}] 已解除风控验证状态，重新加入调度池`);
    await this.saveAccounts();
    this.processQueue();
    return account;
  }

  /**
   * 标记账号当日指定类型已触发上游「生成次数已达上限」，当日自动停止该类型调度（次日零点自动恢复）
   */
  public async markAccountTypeExhaustedToday(accountId: string, type: RequestType) {
    const account = this.accounts.find(a => a.id === accountId);
    if (!account) return;
    if (type !== "chat" && type !== "image" && type !== "video" && type !== "music") return;
    account.exhaustedToday = {
      ...(account.exhaustedToday || {}),
      [type]: true,
    };
    logger.warn(`[AccountManager] 账号 [${account.name}${account.remark ? ` (${account.remark})` : ""}] 今日 [${type}] 已触发上游额度上限，已停止今日该类型调度`);
    await this.saveAccounts();
  }

  /**
   * 为触发上游限流（如 710022004-rate limited）的账号施加短时冷却，防止后续请求立即再抽中
   */
  public async markAccountRateLimited(accountId: string, durationMs: number = 90_000, reason: string = "710022004-rate limited") {
    const account = this.accounts.find(a => a.id === accountId);
    if (!account) return;
    account.cooldownUntil = Math.max(account.cooldownUntil || 0, Date.now() + Math.max(1000, durationMs));
    account.cooldownReason = reason;
    this.scheduleQueueWakeupAt(account.cooldownUntil);
    logger.warn(`[AccountManager] 账号 [${account.name}${account.remark ? ` (${account.remark})` : ""}] 触发限流/风控，挂起冷却 ${Math.round(durationMs / 1000)}s: ${reason}`);
    await this.saveAccounts();
  }

  public lockAccount(account: Account, type: RequestType) {
    const oldStatus = account.status;
    account.status = AccountStatus.BUSY;
    account.lastUsed = Date.now();
    // 所有类型的请求统一采用“后扣费”机制，在任务/请求成功完成后由 updateAccountUsage 统一扣减及记录用量，此处不做预扣费与无效写盘
    logger.info(`[STATUS_CHANGE] [AccountManager] 账号 [${account.name}] (ID: ${account.id}, Token: ${this.maskValue(account.token)}) 【明确进入繁忙 (BUSY) 状态】, 旧状态: ${oldStatus}, 新状态: ${account.status} (请求类型: ${type})`);
  }

  public releaseToken(token: string) {
    if (!token) return;
    let account = this.accounts.find(a => a.id === token && !this.isBrowserManagedAccount(a));
    if (!account) {
      account = this.accounts.find(a => a.token === token && !this.isBrowserManagedAccount(a));
    }
    if (!account) {
      logger.warn(`[STATUS_CHANGE] [AccountManager] releaseToken 未找到对应的账号, 无法解除繁忙. Token: ${this.maskValue(token)}`);
      return;
    }

    const oldStatus = account.status;
    account.status = AccountStatus.COOLDOWN;
    logger.info(`[STATUS_CHANGE] [AccountManager] 账号 [${account.name}] (ID: ${account.id}) 【明确解除繁忙 (BUSY) 状态】, 旧状态: ${oldStatus}, 新状态: ${account.status}，开始进入冷却 ${this.settings.cooldownTime / 1000} 秒`);

    setTimeout(() => {
      let currentInArray = this.accounts.find(a => a.id === token && !this.isBrowserManagedAccount(a));
      if (!currentInArray) {
        currentInArray = this.accounts.find(a => a.token === token && !this.isBrowserManagedAccount(a));
      }
      const isSameRef = currentInArray === account;
      const oldCooldownStatus = currentInArray ? currentInArray.status : 'unknown';

      account.status = AccountStatus.IDLE;
      if (currentInArray) {
        currentInArray.status = AccountStatus.IDLE;
      }

      logger.info(`[STATUS_CHANGE] [AccountManager] 账号 [${account.name}] (ID: ${account.id}) 【冷却结束，恢复 IDLE 状态】, 数组中旧状态: ${oldCooldownStatus}, 数组中新状态: ${currentInArray?.status}. 是否同一个对象引用: ${isSameRef}`);
      this.processQueue();
    }, this.settings.cooldownTime);
  }

  private processQueue() {
    if (this.queue.length === 0) return;

    // 遍历队列，尽可能多地派发当前可满足的所有等待请求
    for (let i = 0; i < this.queue.length; i++) {
      const req = this.queue[i];
      const account = this.tryGetAvailableAccount(req.type, req.modelId, req.excludeAccountIds);

      if (account) {
        this.queue.splice(i, 1);
        i--;
        this.lockAccount(account, req.type);
        req.resolve(account);
        logger.info("[AccountManager] 队列请求 [" + req.type + "] 已分配给账号 [" + account.name + "]");
      }
    }
  }

  private getEffectiveAccountStatus(account: Account, now: number = Date.now()): AccountStatus {
    if (account.status === AccountStatus.BUSY) {
      return AccountStatus.BUSY;
    }
    if (account.needsCaptcha) {
      return AccountStatus.CAPTCHA;
    }
    if (account.status === AccountStatus.IDLE && account.cooldownUntil && account.cooldownUntil > now) {
      return AccountStatus.COOLDOWN;
    }
    return account.status || AccountStatus.IDLE;
  }

  public getAccountsData() {
    const now = Date.now();
    // 为前端补充剩余额度与真实状态（含 needsCaptcha / cooldownUntil）
    return this.accounts
      .filter(a => !this.isBrowserManagedAccount(a))
      .map(a => ({
        ...a,
        exhaustedToday: a.exhaustedToday || {},
        remainingChat: this.isAccountTypeExhausted(a, 'chat') ? 0 : "unlimited",
        remainingImage: this.isAccountTypeExhausted(a, 'image') ? 0 : "unlimited",
        remainingVideo: this.isAccountTypeExhausted(a, 'video') ? 0 : "unlimited",
        remainingMusic: this.isAccountTypeExhausted(a, 'music') ? 0 : "unlimited",
        status: this.getEffectiveAccountStatus(a, now)
      }));
  }

  public getBrowserAccountsData() {
    return this.accounts
      .filter(a => this.isBrowserManagedAccount(a))
      .map(a => ({
        id: a.id,
        name: a.name,
        remark: a.remark,
        enabled: a.enabled,
        type: a.type,
        targetUrl: a.targetUrl,
        enableProbe: a.enableProbe !== false,
        authMode: a.authMode,
        browserProfileId: a.browserProfileId,
        browserUserDataDir: a.browserUserDataDir,
        browserExecutablePath: a.browserExecutablePath,
        browserType: a.browserType,
        browserFingerprintSeed: a.browserFingerprintSeed,
        limitChat: a.limitChat,
        limitImage: a.limitImage,
        limitVideo: a.limitVideo,
        limitMusic: a.limitMusic,
        usageChat: a.usageChat,
        usageImage: a.usageImage,
        usageVideo: a.usageVideo,
        usageMusic: a.usageMusic,
        lastBrowserOpenAt: a.lastBrowserOpenAt,
        lastSyncAt: a.lastSyncAt,
        lastProbeAt: a.lastProbeAt,
        lastProbeResult: a.lastProbeResult,
        lastProbeError: a.lastProbeError,
        lastLoginDetectedAt: a.lastLoginDetectedAt,
        sessionIdSource: a.sessionIdSource,
        status: a.status,
        tokenSummary: this.maskValue(a.token),
        ttwidSummary: this.maskCookieValue(a, ["ttwid"]),
        sidGuardSummary: this.maskCookieValue(a, ["sid_guard"]),
        uidTtSummary: this.maskCookieValue(a, ["uid_tt"]),
        webIdSummary: this.maskValue(a.webId),
        deviceIdSummary: this.maskValue(a.deviceId),
        browserFingerprintSummary: this.summarizeBrowserFingerprint(a),
        storageKeyCount: Object.keys(a.browserStorageState?.localStorage || {}).length,
      }));
  }

  public getSettings() {
    return this.settings;
  }

  public getApiKeyItems(): ApiKeyItem[] {
    return Array.isArray(this.settings.apiKeyItems) ? this.settings.apiKeyItems : [];
  }

  public getActiveApiKeys(): string[] {
    const itemKeys = this.getApiKeyItems()
      .filter((item) => item.enabled !== false && item.key && item.key.trim().length > 0)
      .map((item) => item.key.trim());
    const legacyKeys = parseKeyList(this.settings.apiKeys);
    return [...new Set([...itemKeys, ...legacyKeys])];
  }

  public async createApiKey(name?: string): Promise<ApiKeyItem> {
    const current = [...this.getApiKeyItems()];
    const item: ApiKeyItem = {
      id: util.uuid(),
      name: (name || "").trim() || `API Key ${current.length + 1}`,
      key: generateApiKey("sk-"),
      enabled: true,
      createdAt: Date.now(),
    };
    current.push(item);
    await this.saveSettings({ apiKeyItems: current });
    return item;
  }

  public async updateApiKey(
    id: string,
    updates: { name?: string; enabled?: boolean; regenerate?: boolean }
  ): Promise<ApiKeyItem | null> {
    const current = [...this.getApiKeyItems()];
    const idx = current.findIndex((item) => item.id === id);
    if (idx === -1) return null;

    const existing = current[idx];
    const updated: ApiKeyItem = {
      ...existing,
      name: typeof updates.name === "string" && updates.name.trim() ? updates.name.trim() : existing.name,
      enabled: typeof updates.enabled === "boolean" ? updates.enabled : existing.enabled,
      key: updates.regenerate === true ? generateApiKey("sk-") : existing.key,
    };
    current[idx] = updated;
    await this.saveSettings({ apiKeyItems: current });
    return updated;
  }

  public async deleteApiKey(id: string): Promise<boolean> {
    const current = this.getApiKeyItems();
    const filtered = current.filter((item) => item.id !== id);
    if (filtered.length === current.length) return false;
    // 若与旧版字符串存在重叠，同步清理避免删不干净
    const removed = current.find((item) => item.id === id);
    let nextLegacyKeys = this.settings.apiKeys;
    if (removed && this.settings.apiKeys) {
      nextLegacyKeys = parseKeyList(this.settings.apiKeys)
        .filter((k) => k !== removed.key)
        .join(", ");
    }
    await this.saveSettings({ apiKeyItems: filtered, apiKeys: nextLegacyKeys });
    return true;
  }

  public getAccountByIdOrToken(idOrToken: string): Account | undefined {
    if (!idOrToken) return undefined;
    return this.accounts.find(a => a.id === idOrToken || a.token === idOrToken || a.name === idOrToken);
  }

  public getAccountDisplayName(idOrToken: string): string {
    const account = this.getAccountByIdOrToken(idOrToken);
    if (!account) return idOrToken || '未知渠道';
    const name = account.name || (account.type ? account.type.toUpperCase() : account.id);
    const remark = (account.remark && account.remark.trim());
    if (remark) {
      if (remark.toLowerCase() === name.toLowerCase()) return remark;
      return `${name} (${remark})`;
    }
    return name;
  }

  public getStats() {
    const statsAccounts = this.accounts.filter(a => !this.isBrowserManagedAccount(a));
    const browserAccounts = this.accounts.filter(a => this.isBrowserManagedAccount(a));
    const usage = statsAccounts.reduce((sums, a) => ({
      chat: sums.chat + (a.usageChat || 0),
      image: sums.image + (a.usageImage || 0),
      video: sums.video + (a.usageVideo || 0),
      music: sums.music + (a.usageMusic || 0)
    }), { chat: 0, image: 0, video: 0, music: 0 });

    const now = Date.now();
    return {
      totalAccounts: statsAccounts.length,
      enabledAccounts: statsAccounts.filter(a => a.enabled).length,
      totalBrowserAccounts: browserAccounts.length,
      enabledBrowserAccounts: browserAccounts.filter(a => a.enabled).length,
      statusCounts: {
        idle: statsAccounts.filter(a => a.enabled && !a.needsCaptcha && this.getEffectiveAccountStatus(a, now) === AccountStatus.IDLE).length,
        busy: statsAccounts.filter(a => this.getEffectiveAccountStatus(a, now) === AccountStatus.BUSY).length,
        cooldown: statsAccounts.filter(a => this.getEffectiveAccountStatus(a, now) === AccountStatus.COOLDOWN).length,
        captcha: statsAccounts.filter(a => a.enabled && this.getEffectiveAccountStatus(a, now) === AccountStatus.CAPTCHA).length,
      },
      queue: this.queue.length,
      totalRemainingChat: statsAccounts.some(a => a.enabled && !a.needsCaptcha && !this.isAccountTypeExhausted(a, 'chat')) ? 999999 : 0,
      totalRemainingImage: statsAccounts.some(a => a.enabled && !a.needsCaptcha && !this.isAccountTypeExhausted(a, 'image')) ? 999999 : 0,
      totalRemainingVideo: statsAccounts.some(a => a.enabled && !a.needsCaptcha && !this.isAccountTypeExhausted(a, 'video')) ? 999999 : 0,
      totalRemainingMusic: statsAccounts.some(a => a.enabled && !a.needsCaptcha && !this.isAccountTypeExhausted(a, 'music')) ? 999999 : 0,
      totalTokens: statsAccounts.reduce((sum, a) => sum + (a.totalPromptTokens || 0) + (a.totalCompletionTokens || 0), 0),
      usage: usage
    };
  }

  /**
   * 将账号支持的模型同步到 ModelManager
   * @param modelsStr 支持模型字符串
   * @param provider 提供者名称
   * @param mergePolicy 合并策略: 'new' | 'merge'
   */
  private async syncModels(modelsStr: string, provider: string, mergePolicy: 'new' | 'merge' = 'merge') {
    if (!modelsStr || modelsStr.trim().length === 0) return;
    const modelIds = modelsStr.split(/[,，]/).map((m) => m.trim()).filter(m => m.length > 0);

    for (const id of modelIds) {
      // merge 模式下，检查是否已经存在相同 backendModel 的模型
      let targetModelId = id;
      if (mergePolicy === 'merge') {
        const existing = ModelManager.getAllModels().find(m => m.backendModel === id || m.id === id);
        if (existing) {
          targetModelId = existing.id;
        }
      }

      // 智能安全推断类型，防硬编码 chat 覆盖
      let inferredType: "chat" | "image" | "video" | "music" = "chat";
      const lower = id.toLowerCase();
      if (lower.includes("image") || lower.includes("seedream") || lower.includes("img") || lower.includes("draw")) {
        inferredType = "image";
      } else if (lower.includes("music") || lower.includes("sway") || lower.includes("seedmusic") || lower.includes("tempolor") || lower.includes("sodance") || lower.includes("音潮")) {
        inferredType = "music";
      } else if (lower.includes("video") || lower.includes("seedance") || lower.includes("sdmini") || lower.includes("sdfast")) {
        inferredType = "video";
      }

      await ModelManager.addOrUpdateModel({
        id: targetModelId,
        backendModel: targetModelId === id ? id : undefined, // 新创建时设置 backendModel
        object: "model",
        owned_by: provider || "doubao-free-api",
        type: inferredType,
        enabled: true
      }, true);
    }
  }

  public async addAccount(token: string, name: string, limits: any = {}, extra: any = {}) {
    // 支持批量添加：如果 token 包含换行，则拆分为多个
    const tokens = token.split(/\r?\n/).map(t => t.trim()).filter(t => t.length > 0);

    // 如果 token 为空，但属于兼容 API 或浏览器档案账号，也按单个处理
    if (tokens.length === 0 && (extra.apiKey || extra.authMode === "manual_browser_login")) {
      tokens.push("");
    }

    if (tokens.length === 0) {
      if (extra.type === "openai") {
        throw new Error("API Key is required");
      }
      if (extra.authMode === "manual_browser_login") {
        throw new Error("Browser profile account initialization failed");
      }
      throw new Error("sessionid is required");
    }

    const channelName = name || `渠道 ${this.accounts.length + 1}`;
    const createdAccounts: Account[] = [];

    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      const accountId = util.uuid();
      const newAccount: Account = {
        id: accountId,
        token: t || accountId,
        name: channelName,
        remark: tokens.length > 1 ? `Key ${i + 1}` : (extra.remark || ''),
        sourceBrowserAccountId: extra.sourceBrowserAccountId || "",
        enabled: extra.enabled !== undefined ? !!extra.enabled : true,
        type: extra.type || "doubao",
        weight: extra.weight || 1,
        baseUrl: extra.baseUrl || "",
        apiKey: extra.apiKey || "",
        capability: extra.capability || undefined,
        modelName: extra.modelName || "",
        models: extra.models || "",
        modelMapping: extra.modelMapping || "",
        mergePolicy: extra.mergePolicy || "merge",
        authMode: extra.authMode || "sessionid_only",
        targetUrl: extra.targetUrl || "",
        enableProbe: extra.enableProbe !== undefined ? !!extra.enableProbe : true,
        browserProfileId: extra.browserProfileId || "",
        browserUserDataDir: extra.browserUserDataDir || "",
        browserExecutablePath: extra.browserExecutablePath || "",
        browserType: extra.browserType || "chromium",
        browserFingerprint: extra.browserFingerprint || undefined,
        browserFingerprintSeed: extra.browserFingerprintSeed || "",
        browserCookies: normalizeBrowserCookies(extra.browserCookies),
        browserStorageState: normalizeBrowserStorageState(extra.browserStorageState),
        lastBrowserOpenAt: extra.lastBrowserOpenAt || 0,
        lastSyncAt: extra.lastSyncAt || 0,
        lastProbeAt: extra.lastProbeAt || 0,
        lastProbeResult: extra.lastProbeResult || null,
        lastProbeError: extra.lastProbeError || "",
        lastLoginDetectedAt: extra.lastLoginDetectedAt || 0,
        sessionIdSource: extra.sessionIdSource || "",
        deviceId: String(extra.deviceId || "").trim() || `7${util.generateRandomString({ length: 18, charset: "numeric" })}`,
        webId: String(extra.webId || "").trim() || `7${util.generateRandomString({ length: 18, charset: "numeric" })}`,
        userId: String(extra.userId || "").trim() || util.uuid(false),
        limitChat: limits.chat !== undefined ? limits.chat : -1,
        limitImage: limits.image !== undefined ? limits.image : -1,
        limitVideo: limits.video !== undefined ? limits.video : -1,
        limitMusic: limits.music !== undefined ? limits.music : -1,
        usageChat: 0,
        usageImage: 0,
        usageVideo: 0,
        usageMusic: 0,
        exhaustedToday: {},
        totalUsage: 0,
        totalPromptTokens: 0,
        totalCompletionTokens: 0,
        skipHealthCheck: !!extra.skipHealthCheck,
        status: AccountStatus.IDLE,
        lastUsed: 0,
        cooldownUntil: 0,
        cooldownReason: "",
        needsCaptcha: false,
        captchaTriggeredAt: 0,
        captchaReason: ""
      };

      this.accounts.push(newAccount);
      createdAccounts.push(newAccount);

      // 同步模型
      if (extra.models) {
        await this.syncModels(extra.models, newAccount.name, extra.mergePolicy);
      }
    }

    await this.saveAccounts();
    this.processQueue();
    return createdAccounts.length === 1 ? createdAccounts[0] : createdAccounts;
  }

  public async addBrowserAccount(payload: any = {}) {
    const profileId = payload.browserProfileId ||
      `profile-${util.generateRandomString({ length: 10, charset: "alphanumeric" }).toLowerCase()}`;
    const fingerprintSeed = payload.browserFingerprintSeed ||
      `${Math.floor(100000 + Math.random() * 2147383647)}`;

    const account = await this.addAccount("", payload.name || `浏览器档案 ${profileId}`, {
      chat: payload.limitChat !== undefined ? payload.limitChat : -1,
      image: payload.limitImage !== undefined ? payload.limitImage : -1,
      video: payload.limitVideo !== undefined ? payload.limitVideo : -1,
      music: payload.limitMusic !== undefined ? payload.limitMusic : -1,
    }, {
      ...payload,
      type: "doubao",
      authMode: "manual_browser_login",
      browserProfileId: profileId,
      browserFingerprintSeed: fingerprintSeed,
      browserUserDataDir: payload.browserUserDataDir || path.join("data", "browser-profiles", profileId),
      browserType: payload.browserType || "chromium",
      enabled: payload.enabled === true,
      sessionIdSource: "browser_profile"
    });

    return account;
  }

  public async updateAccount(id: string, updates: Partial<Account> & { mergePolicy?: 'new' | 'merge' }) {
    const index = this.accounts.findIndex((a) => a.id === id);
    if (index !== -1) {
      const wasEnabled = this.accounts[index].enabled;
      // 确保数值字段被正确转换
      if (updates.weight !== undefined) updates.weight = Number(updates.weight);
      if (updates.limitChat !== undefined) updates.limitChat = Number(updates.limitChat);
      if (updates.limitImage !== undefined) updates.limitImage = Number(updates.limitImage);
      if (updates.limitVideo !== undefined) updates.limitVideo = Number(updates.limitVideo);
      if (updates.limitMusic !== undefined) updates.limitMusic = Number(updates.limitMusic);
      if (updates.enableProbe !== undefined) updates.enableProbe = !!updates.enableProbe;
      if (updates.targetUrl !== undefined) updates.targetUrl = String(updates.targetUrl).trim();
      if (updates.browserCookies !== undefined) {
        updates.browserCookies = normalizeBrowserCookies(updates.browserCookies);
      }
      if (updates.browserStorageState !== undefined) {
        updates.browserStorageState = normalizeBrowserStorageState(updates.browserStorageState);
      }

      const { mergePolicy, ...rest } = updates;
      const targetChannelName = this.accounts[index].name;
      const isManagedAccount = this.isBrowserManagedAccount(this.accounts[index]);
      const hasModelsUpdate = updates.models !== undefined && !isManagedAccount;

      // 计算同名渠道更新前的全部支持模型并集（方案 2：同名渠道联动同步）
      let prevChannelModels: string[] = [];
      if (hasModelsUpdate) {
        const prevSet = new Set<string>();
        for (const acc of this.accounts) {
          if (acc.name === targetChannelName && !this.isBrowserManagedAccount(acc)) {
            for (const m of parseModelList(acc.models)) {
              prevSet.add(m);
            }
          }
        }
        prevChannelModels = [...prevSet];
      }

      this.accounts[index] = { ...this.accounts[index], ...rest, mergePolicy: mergePolicy || this.accounts[index].mergePolicy || "merge" };
      if (!wasEnabled && updates.enabled) this.processQueue();

      if (hasModelsUpdate) {
        const { nextStr, added, removed } = diffModelLists(prevChannelModels, updates.models);
        // 联动同步同名渠道下的所有非浏览器 Key
        this.accounts.forEach(acc => {
          if (acc.name === targetChannelName && !this.isBrowserManagedAccount(acc)) {
            acc.models = nextStr;
          }
        });
        if (added.length > 0) {
          await this.syncModels(added.join(", "), targetChannelName, mergePolicy);
        }
        if (removed.length > 0) {
          await ModelManager.removeProviderFromModels(removed, targetChannelName);
        }
      }

      await this.saveAccounts();
      return this.accounts[index];
    }
    return null;
  }

  public getAccountById(id: string) {
    return this.accounts.find((a) => a.id === id) || null;
  }

  public getAccountByToken(token: string) {
    if (!token) return null;
    return this.accounts.find((a) => a.token === token && !this.isBrowserManagedAccount(a)) || null;
  }

  public getBrowserAccountById(id: string) {
    const account = this.getAccountById(id);
    if (!account || !this.isBrowserManagedAccount(account)) return null;
    return account;
  }

  /**
   * 按名称一键启用/禁用整个渠道（包含多个 Key）
   */
  public async toggleChannel(name: string, enabled: boolean) {
    let updatedCount = 0;
    let wasEnabledCount = 0;

    this.accounts = this.accounts.map(a => {
      if (a.name === name) {
        if (a.enabled) wasEnabledCount++;
        updatedCount++;
        return { ...a, enabled };
      }
      return a;
    });

    if (updatedCount > 0) {
      if (wasEnabledCount === 0 && enabled) {
        this.processQueue(); // 有节点重新启用，唤醒队列
      }
      await this.saveAccounts();
    }
    return updatedCount;
  }

  /**
   * 按名称一键删除整个渠道（包含多个 Key）
   */
  public async deleteChannel(name: string) {
    const originalLength = this.accounts.length;
    this.accounts = this.accounts.filter((a) => a.name !== name);
    const deletedCount = originalLength - this.accounts.length;

    if (deletedCount > 0) {
      await this.saveAccounts();
      // 同时从模型管理中移除该提供者
      await ModelManager.removeProviderFromAllModels(name);
    }
    return deletedCount;
  }

  /**
   * 应用响应码策略
   * @param id 账号 ID
   * @param statusCode HTTP 状态码
   * @returns 处理动作 (retry | cooldown | etc)
   */
  public applyResponsePolicy(id: string, statusCode: number): PolicyAction | null {
    const account = this.accounts.find(a => a.id === id);
    if (!account) return null;

    const policy = ResponsePolicyManager.getPolicyForStatus(statusCode, account.type as any);
    if (!policy) return null;

    logger.warn("[AccountManager] 触发响应策略：账号 [" + account.name + "] 遇到状态码 [" + statusCode + "]，动作: " + policy.action + " (" + policy.description + ")");

    switch (policy.action) {
      case "disable":
        account.enabled = false;
        break;
      case "cooldown_1h":
        account.cooldownUntil = Date.now() + 3600 * 1000;
        account.cooldownReason = `Status ${statusCode}: ${policy.description}`;
        this.scheduleQueueWakeupAt(account.cooldownUntil);
        break;
      case "cooldown_24h":
        account.cooldownUntil = Date.now() + 24 * 3600 * 1000;
        account.cooldownReason = `Status ${statusCode}: ${policy.description}`;
        this.scheduleQueueWakeupAt(account.cooldownUntil);
        break;
    }

    this.saveAccounts();
    return policy.action;
  }



  /**
   * 更新账号用量和 Token 统计
   */
  public async updateAccountUsage(id: string, type: AccountCapability, promptTokens: number = 0, completionTokens: number = 0) {
    const account = this.accounts.find(a => a.id === id);
    if (!account) return;

    if (type === 'chat') {
      account.usageChat += 1;
    } else if (type === 'image') {
      account.usageImage += 1;
    } else if (type === 'video') {
      account.usageVideo += 1;
    } else if (type === 'music') {
      account.usageMusic += 1;
    }

    account.totalUsage += 1;
    account.totalPromptTokens += promptTokens;
    account.totalCompletionTokens += completionTokens;

    await this.saveAccounts();
  }

  /**
   * 获取所有可用的模型列表
   */
  public getAvailableModels() {
    return ModelManager.getEnabledModels();
  }

  /**
   * 获取账号对特定请求模型的映射（重定向）
   * @param accountId 账号 ID
   * @param modelId 请求模型 ID
   * @returns 映射后的后端模型名称
   */
  public getMappedModel(accountId: string, modelId: string): string {
    if (!modelId) return modelId;
    const account = accountId ? this.accounts.find(a => a.id === accountId) : undefined;

    // 1. 优先检查账号级别的映射
    if (account && account.modelMapping) {
      try {
        const mapping = JSON.parse(account.modelMapping);
        if (mapping[modelId]) return mapping[modelId];
      } catch (e) {
        const pairs = account.modelMapping.split(/[,，]/);
        for (const p of pairs) {
          const [k, v] = p.split(/[:=]/).map(s => s.trim());
          if (k === modelId && v) return v;
        }
      }
    }

    // 2. 其次检查全局模型默认映射（即使无 accountId 也可解析全局 backendModel）
    const globalConfig = ModelManager.getModelConfig(modelId);
    if (globalConfig && globalConfig.backendModel) {
      return globalConfig.backendModel;
    }

    // 3. 最后如果账号配置了默认模型名称且请求符合类型
    if (account && account.modelName) return account.modelName;

    return modelId;
  }

  /**
   * 检查所有账号健康状态
   */
  public async checkAllAccountsHealth() {
    logger.info("[AccountManager] 开始执行账号健康检查...");
    for (const account of this.accounts) {
      if (!account.enabled || account.skipHealthCheck || this.isBrowserManagedAccount(account)) continue;
      const isHealthy = await this.checkAccountHealth(account);
      account.lastHealthCheck = Date.now();
      account.healthStatus = isHealthy ? "healthy" : "unhealthy";
      if (!isHealthy) {
        logger.error("[AccountManager] 账号健康检查失败 [" + account.name + "] (" + account.type + ")");
        // 如果是豆包账号 session 失效，可以考虑自动禁用或仅标记
        // account.enabled = false; 
      }
    }
    await this.saveAccounts();
  }

  /**
   * 检查单个账号健康状态
   */
  public async checkAccountHealth(account: Account): Promise<boolean> {
    try {
      if (account.type === 'jimeng') {
        const { getTokenLiveStatus } = await import("@/jimeng/controllers/core.ts");
        const healthy = await getTokenLiveStatus(account.token);
        if (!healthy) account.healthError = "Cookie/sessionid token expired or invalid";
        else account.healthError = undefined;
        return healthy;
      } else if (account.type === 'douyin-miaoxiang') {
        const res = await axios.get("https://music.douyin.com/studio/", {
          headers: {
            "Cookie": `sessionid=${account.token}`,
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
          },
          timeout: 10000,
          validateStatus: () => true
        });
        const healthy = res.status === 200;
        if (!healthy) account.healthError = `HTTP ${res.status}: ${JSON.stringify(res.data)}`;
        else account.healthError = undefined;
        return healthy;
      } else if (account.type === 'doubao') {
        const res = await axios.get("https://www.doubao.com/im/conversation/info", {
          headers: {
            "Cookie": `sessionid=${account.token}`,
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
          },
          timeout: 10000,
          validateStatus: () => true
        });
        // 豆包接口非 200 或 code 异常通常意味着 session 已过期
        const healthy = res.status === 200 && (!res.data || res.data.code !== 401);
        if (!healthy) account.healthError = `HTTP ${res.status}: ${JSON.stringify(res.data)}`;
        else account.healthError = undefined;
        return healthy;
      } else {
        const url = (account.baseUrl || "").replace(/\/$/, "") + "/v1/models";
        const res = await axios.get(url, {
          headers: { "Authorization": `Bearer ${account.apiKey}` },
          timeout: 10000,
          validateStatus: () => true
        });
        const healthy = res.status === 200;
        if (!healthy) account.healthError = `HTTP ${res.status}`;
        else account.healthError = undefined;
        return healthy;
      }
    } catch (e: any) {
      account.healthError = e.message;
      return false;
    }
  }

  public async deleteAccount(id: string) {
    const account = this.accounts.find(a => a.id === id);
    if (!account) return;

    const channelName = account.name;
    this.accounts = this.accounts.filter((a) => a.id !== id);
    await this.saveAccounts();

    // 如果该渠道下没有其他账号了，则从模型管理中移除该提供者
    const hasRemaining = this.accounts.some(a => a.name === channelName);
    if (!hasRemaining) {
      await ModelManager.removeProviderFromAllModels(channelName);
    }
  }

  public async resetDailyUsage() {
    this.accounts.forEach(acc => {
      acc.usageChat = 0;
      acc.usageImage = 0;
      acc.usageVideo = 0;
      acc.usageMusic = 0;
      acc.exhaustedToday = {};
    });
    await this.saveAccounts();
    this.processQueue();
  }

  public async probeBrowserAccountsIfDue() {
    if (this.browserProbeJobRunning) {
      logger.warn("[AccountManager] 上一轮浏览器档案探活仍在执行，跳过本轮调度");
      return;
    }

    this.browserProbeJobRunning = true;

    try {
      const intervalMinutes = Math.max(1, Number(this.settings.browserProbeIntervalMinutes || 720));
      const dueAccounts = this.getBrowserProbeAccounts().filter(account => {
        const lastProbeAt = Number(account.lastProbeAt || 0);
        return !lastProbeAt || Date.now() - lastProbeAt >= intervalMinutes * 60 * 1000;
      });

      if (dueAccounts.length === 0) return;

      const { default: BrowserProfileManager } = await import("./browser-profile-manager.ts");
      logger.info("[AccountManager] 开始为 " + dueAccounts.length + " 个浏览器账号执行定时探活...");

      for (const account of dueAccounts) {
        try {
          const warmed = await BrowserProfileManager.warmupProfile(account, this.settings, {
            headless: this.settings.browserProbeHeadless !== false,
            stayMs: 8000
          });
          const warmedAccount = await this.updateAccount(account.id, {
            token: warmed.token || account.token,
            webId: warmed.webId || account.webId,
            deviceId: warmed.deviceId || account.deviceId,
            userId: warmed.userId || account.userId,
            browserExecutablePath: warmed.browserPath,
            browserUserDataDir: warmed.browserUserDataDir,
            browserCookies: warmed.browserCookies,
            browserStorageState: warmed.browserStorageState,
            lastBrowserOpenAt: Date.now(),
            lastSyncAt: Date.now(),
            sessionIdSource: warmed.token ? "browser_profile" : account.sessionIdSource
          });
          const probeResult = await BrowserProfileManager.probeAccountViaApi(warmedAccount || account);
          await this.updateAccount(account.id, {
            lastProbeAt: Date.now(),
            lastProbeResult: probeResult,
            lastProbeError: "",
            lastLoginDetectedAt: probeResult?.isLoginLikely ? Date.now() : (warmedAccount || account).lastLoginDetectedAt,
          });
          await this.syncBrowserAccountToLinkedChannels(account.id);
        } catch (err: any) {
          logger.error("[AccountManager] 浏览器档案探活失败 [" + account.name + "]:", err);
          await this.updateAccount(account.id, {
            lastProbeAt: Date.now(),
            lastProbeError: err?.message || String(err),
            lastProbeResult: {
              ok: false,
              error: err?.message || String(err)
            }
          });
        }
      }
    } finally {
      this.browserProbeJobRunning = false;
    }
  }

  /**
   * 将浏览器账号最新获取到的 sessionid / 指纹信息自动回写到“渠道管理”中对应的 API 渠道账号
   */
  public async syncBrowserAccountToLinkedChannels(browserAccountId: string): Promise<number> {
    const browserAcc = this.getBrowserAccountById(browserAccountId);
    if (!browserAcc || !browserAcc.token || browserAcc.token === browserAcc.id) {
      return 0;
    }

    const apiAccounts = this.accounts.filter((a) => !this.isBrowserManagedAccount(a));
    let linked = apiAccounts.filter((a) => a.sourceBrowserAccountId === browserAcc.id);

    // 兼容未显式绑定 sourceBrowserAccountId 的存量渠道：按同名 + 同备注精确匹配
    if (linked.length === 0 && browserAcc.name) {
      const bName = browserAcc.name.trim();
      const bRemark = (browserAcc.remark || "").trim();
      if (bRemark) {
        linked = apiAccounts.filter(
          (a) => (a.name || "").trim() === bName && (a.remark || "").trim() === bRemark
        );
      } else {
        const sameName = apiAccounts.filter((a) => (a.name || "").trim() === bName);
        if (sameName.length === 1) {
          linked = sameName;
        }
      }
    }

    if (linked.length === 0) {
      return 0;
    }

    let updatedCount = 0;
    const nextCookies = normalizeBrowserCookies(browserAcc.browserCookies);
    const nextStorage = normalizeBrowserStorageState(browserAcc.browserStorageState);
    const nextFingerprint = browserAcc.browserFingerprint;
    const nextExecPath = browserAcc.browserExecutablePath || "";
    const nextProfileId = browserAcc.browserProfileId || "";
    const nextUserDataDir = browserAcc.browserUserDataDir || "";
    const nextFingerprintSeed = browserAcc.browserFingerprintSeed || "";

    for (const target of linked) {
      const cookiesJsonChanged = JSON.stringify(normalizeBrowserCookies(target.browserCookies)) !== JSON.stringify(nextCookies);
      const storageJsonChanged = JSON.stringify(normalizeBrowserStorageState(target.browserStorageState)) !== JSON.stringify(nextStorage);
      const fingerprintChanged = !!nextFingerprint && JSON.stringify(target.browserFingerprint || null) !== JSON.stringify(nextFingerprint);
      const execPathChanged = !!nextExecPath && target.browserExecutablePath !== nextExecPath;
      const profileIdChanged = !!nextProfileId && target.browserProfileId !== nextProfileId;
      const userDataDirChanged = !!nextUserDataDir && target.browserUserDataDir !== nextUserDataDir;
      const fingerprintSeedChanged = !!nextFingerprintSeed && target.browserFingerprintSeed !== nextFingerprintSeed;

      const changed =
        target.token !== browserAcc.token ||
        (browserAcc.webId && target.webId !== browserAcc.webId) ||
        (browserAcc.deviceId && target.deviceId !== browserAcc.deviceId) ||
        (browserAcc.userId && target.userId !== browserAcc.userId) ||
        target.sourceBrowserAccountId !== browserAcc.id ||
        Boolean(target.needsCaptcha) ||
        cookiesJsonChanged ||
        storageJsonChanged ||
        fingerprintChanged ||
        execPathChanged ||
        profileIdChanged ||
        userDataDirChanged ||
        fingerprintSeedChanged;

      if (changed) {
        target.token = browserAcc.token;
        if (browserAcc.webId) target.webId = browserAcc.webId;
        if (browserAcc.deviceId) target.deviceId = browserAcc.deviceId;
        if (browserAcc.userId) target.userId = browserAcc.userId;
        target.sourceBrowserAccountId = browserAcc.id;
        if (nextCookies.length > 0) target.browserCookies = nextCookies;
        if (Object.keys(nextStorage.localStorage).length > 0 || Object.keys(nextStorage.sessionStorage).length > 0) {
          target.browserStorageState = nextStorage;
        }
        if (nextFingerprint) target.browserFingerprint = nextFingerprint;
        if (nextExecPath) target.browserExecutablePath = nextExecPath;
        if (nextProfileId) target.browserProfileId = nextProfileId;
        if (nextUserDataDir) target.browserUserDataDir = nextUserDataDir;
        if (nextFingerprintSeed) target.browserFingerprintSeed = nextFingerprintSeed;
        target.cooldownUntil = 0;
        target.cooldownReason = "";
        target.needsCaptcha = false;
        target.captchaTriggeredAt = 0;
        target.captchaReason = "";
        updatedCount++;
      }
    }

    if (updatedCount > 0) {
      await this.saveAccounts();
      logger.info(
        `[AccountManager] 已将浏览器账号 [${browserAcc.name}${browserAcc.remark ? ` (${browserAcc.remark})` : ""}] 的最新登录态与浏览器环境同步至 ${updatedCount} 个关联渠道账号`
      );
    }
    return updatedCount;
  }

  /**
   * 为指定渠道账号或 token 解析可用的完整浏览器认证与环境快照（缺失时自动回退至关联的浏览器登录账号）
   */
  public getResolvedBrowserAuth(accountOrToken: any): {
    browserCookies: BrowserCookieSnapshot[];
    browserStorageState: BrowserStorageSnapshot;
    browserFingerprint?: BrowserFingerprintSnapshot;
    browserFingerprintSeed: string;
    browserExecutablePath: string;
    browserProfileId: string;
    browserUserDataDir: string;
    webId: string;
    deviceId: string;
  } {
    const rawObj = accountOrToken && typeof accountOrToken === "object" ? accountOrToken : null;
    const rawToken = typeof accountOrToken === "string" ? accountOrToken : String(rawObj?.token || "");
    const channelAcc = rawObj?.id
      ? this.accounts.find((a) => a.id === rawObj.id) || rawObj
      : (rawToken ? this.accounts.find((a) => !this.isBrowserManagedAccount(a) && a.token === rawToken) : null);

    let linkedBrowserAcc: Account | undefined;
    if (channelAcc?.sourceBrowserAccountId) {
      linkedBrowserAcc = this.getBrowserAccountById(channelAcc.sourceBrowserAccountId);
    }
    if (!linkedBrowserAcc && rawToken) {
      linkedBrowserAcc = this.accounts.find(
        (a) => this.isBrowserManagedAccount(a) && a.token === rawToken
      );
    }

    const directCookies = normalizeBrowserCookies(channelAcc?.browserCookies);
    const linkedCookies = normalizeBrowserCookies(linkedBrowserAcc?.browserCookies);
    const browserCookies = directCookies.length > 0 ? directCookies : linkedCookies;

    const directStorage = normalizeBrowserStorageState(channelAcc?.browserStorageState);
    const linkedStorage = normalizeBrowserStorageState(linkedBrowserAcc?.browserStorageState);
    const browserStorageState: BrowserStorageSnapshot = {
      localStorage:
        Object.keys(directStorage.localStorage).length > 0
          ? directStorage.localStorage
          : linkedStorage.localStorage,
      sessionStorage:
        Object.keys(directStorage.sessionStorage).length > 0
          ? directStorage.sessionStorage
          : linkedStorage.sessionStorage,
    };

    return {
      browserCookies,
      browserStorageState,
      browserFingerprint: channelAcc?.browserFingerprint || linkedBrowserAcc?.browserFingerprint,
      browserFingerprintSeed: String(channelAcc?.browserFingerprintSeed || linkedBrowserAcc?.browserFingerprintSeed || ""),
      browserExecutablePath: String(channelAcc?.browserExecutablePath || linkedBrowserAcc?.browserExecutablePath || ""),
      browserProfileId: String(channelAcc?.browserProfileId || linkedBrowserAcc?.browserProfileId || ""),
      browserUserDataDir: String(channelAcc?.browserUserDataDir || linkedBrowserAcc?.browserUserDataDir || ""),
      webId: String(channelAcc?.webId || linkedBrowserAcc?.webId || ""),
      deviceId: String(channelAcc?.deviceId || linkedBrowserAcc?.deviceId || ""),
    };
  }

  private isBrowserManagedAccount(account: Account) {
    return account.authMode === "manual_browser_login";
  }

  private isJimengModel(modelId?: string): boolean {
    if (!modelId) return false;
    return JimengModelManager.getEnabledModels().some((m: any) => m.id === modelId) ||
      modelId.startsWith('jimeng-') ||
      modelId === 'nanobanana' ||
      modelId === 'nanobananapro';
  }

  private getBrowserProbeAccounts() {
    if (process.platform !== "win32") return [];
    return this.accounts.filter(
      (account) => this.isBrowserManagedAccount(account) && account.enabled
    );
  }

  private maskValue(value?: string) {
    if (!value) return "";
    if (value.length <= 10) return value;
    return `${value.slice(0, 4)}...${value.slice(-4)}`;
  }

  private maskCookieValue(account: Account, names: string[]) {
    const lowerNames = names.map((name) => name.toLowerCase());
    const cookie = (account.browserCookies || []).find((item) =>
      lowerNames.includes(String(item.name || "").toLowerCase())
    );
    return this.maskValue(cookie?.value || "");
  }

  private summarizeBrowserFingerprint(account: Account) {
    const raw = account.browserFingerprint || {};
    const ua = String(raw.userAgent?.value || "").trim();
    const timezone = String(raw.timezoneSupport?.timezone || "").trim();
    const webdriver = raw.automation?.webdriver;
    const width = raw.window?.screen?.width || raw.window?.viewport?.width;
    const height = raw.window?.screen?.height || raw.window?.viewport?.height;

    return {
      userAgent: ua ? this.maskValue(ua) : "",
      timezone,
      webdriver: webdriver === undefined ? null : webdriver,
      screen: width && height ? `${width}x${height}` : "",
    };
  }
}

export default new AccountManager();

