/**
 * @file admin.ts
 * @description 管理后台路由，包含带密码校验的仪表盘统计、账号/模型/安全配置管理（脱敏返回）以及系统操作接口。
 */

import _ from "lodash";
import AccountManager from "@/lib/account-manager.ts";
import SuccessfulBody from "@/lib/response/SuccessfulBody.ts";
import fs from "fs-extra";
import Response from "@/lib/response/Response.ts";
import path from "path";
import environment from "@/lib/environment.ts";
import ResponsePolicyManager from "@/lib/response-policy.ts";
import ModelManager from "@/lib/model-manager.ts";
import JimengModelManager from "@/lib/jimeng-model-manager.ts";
import providerRegistry from "@/lib/provider-registry.ts";
import TokenCounter from "@/lib/token-counter.ts";
import mediaTaskManager from "@/lib/media-task-manager.ts";
import BrowserProfileManager from "@/lib/browser-profile-manager.ts";
import requestLogger from "@/lib/request-logger.ts";

// 读取版本号
const getVersion = async () => {
    try {
        const packageJsonPath = path.join(process.cwd(), 'package.json');
        const packageJson = await fs.readJson(packageJsonPath);
        return packageJson.version || 'unknown';
    } catch {
        return 'unknown';
    }
};

/**
 * 验证管理权限
 * @param req 请求对象
 */
const checkAuth = (req: any) => {
    const password = environment.adminPassword || AccountManager.getSettings().adminPassword || "";
    if (!password) return true; // 未设置密码则不验证

    const auth = req.headers['authorization'] || '';
    const token = auth.replace(/^Bearer\s+/i, '').trim();
    return token === password;
};

/**
 * 认证包装器
 */
const withAuth = (fn: Function) => {
    return async (req: any) => {
        if (!checkAuth(req)) {
            return new Response({ code: 401, msg: "Unauthorized: Invalid or missing admin password" }, { statusCode: 401 });
        }
        return await fn(req);
    };
};

const getBrowserAccountOr404 = (id: string) => {
    const account = AccountManager.getBrowserAccountById(id);
    if (!account) {
        return new Response({ code: 404, msg: "Browser account not found" }, { statusCode: 404 });
    }
    return account;
};

const deleteBrowserAccountWithProfileCleanup = async (id: string) => {
    const account = getBrowserAccountOr404(id);
    if (account instanceof Response) return account;
    const cleanup = await BrowserProfileManager.deleteProfileDirectory(account);
    await AccountManager.deleteAccount(id);
    return new SuccessfulBody({ message: "Browser account deleted", cleanup });
};

const getAuthSummary = () => {
    const settings = AccountManager.getSettings();
    const items = AccountManager.getApiKeyItems();
    const activeKeys = new Set([...environment.apiKeys, ...AccountManager.getActiveApiKeys()]);
    const activeKeyCount = activeKeys.size;
    return {
        items,
        envKeyCount: environment.apiKeys.length,
        activeKeyCount,
        allowDirectSession: environment.allowDirectSession && settings.allowDirectSession !== false,
        envAllowDirectSession: environment.allowDirectSession,
        hasAdminPassword: Boolean(environment.adminPassword || settings.adminPassword),
        authMode: activeKeyCount > 0 ? "strict" : "compat"
    };
};

export default {
    get: {
        '/admin': async () => {
            // ... (同前，不保护页面本身以便加载登录逻辑)
            let filePath = 'public/admin.html';
            if (!await fs.pathExists(filePath)) filePath = path.join(process.cwd(), 'admin.html');
            if (!await fs.pathExists(filePath)) filePath = path.join(process.cwd(), 'public', 'admin.html');

            if (await fs.pathExists(filePath)) {
                const content = await fs.readFile(filePath);
                return new Response(content, { type: 'html', headers: { 'Content-Type': 'text/html; charset=utf-8', Expires: '-1' } });
            }
            return new Response("Admin page not found.", { statusCode: 404 });
        },
        '/admin/accounts': withAuth(async () => {
            const accounts = AccountManager.getAccountsData();
            return new SuccessfulBody(accounts);
        }),
        '/admin/browser-accounts': withAuth(async () => {
            const accounts = AccountManager.getBrowserAccountsData();
            return new SuccessfulBody(accounts);
        }),
        '/admin/stats': withAuth(async () => {
            const stats = AccountManager.getStats();
            return new SuccessfulBody(stats);
        }),
        '/admin/settings': withAuth(async () => {
            const settings = AccountManager.getSettings();
            return new SuccessfulBody(_.omit(settings, ['adminPassword']));
        }),
        '/admin/api-keys': withAuth(async () => {
            return new SuccessfulBody(getAuthSummary());
        }),
        '/admin/version': async () => { // 版本号允许公开查看
            const version = await getVersion();
            return new SuccessfulBody({ version });
        },
        '/admin/policies': withAuth(async () => {
            const policies = ResponsePolicyManager.getPolicies();
            return new SuccessfulBody(policies);
        }),
        '/admin/models': withAuth(async () => {
            const models = ModelManager.getAllModels();
            return new SuccessfulBody(models);
        }),
        '/admin/providers': withAuth(async () => {
            const providers = providerRegistry.getAllProvidersInfo();
            return new SuccessfulBody(providers);
        }),
        '/admin/jimeng-models': withAuth(async () => {
            const models = JimengModelManager.getAllModels();
            return new SuccessfulBody(models);
        }),
        '/admin/stats/history': withAuth(async () => {
            const stats = TokenCounter.getStats();
            return new SuccessfulBody({
                hourly: stats.hourly,
                daily: stats.daily
            });
        }),
        '/admin/browser-accounts/:id/fingerprint': withAuth(async (req: any) => {
            const { id } = req.params;
            const account = getBrowserAccountOr404(id);
            if (account instanceof Response) return account;
            let currentAccount: any = account;

            if (!currentAccount.browserFingerprint || Object.keys(currentAccount.browserFingerprint).length === 0) {
                try {
                    const snapshot = await BrowserProfileManager.captureProfileSnapshot(currentAccount, AccountManager.getSettings(), {
                        probeUpstream: false,
                        headless: true
                    });
                    currentAccount = await AccountManager.updateAccount(id, {
                        token: snapshot.token || currentAccount.token,
                        webId: snapshot.webId || currentAccount.webId,
                        deviceId: snapshot.deviceId || currentAccount.deviceId,
                        browserExecutablePath: snapshot.browserPath,
                        browserUserDataDir: snapshot.browserUserDataDir,
                        browserFingerprint: snapshot.browserFingerprint,
                        browserCookies: snapshot.browserCookies,
                        browserStorageState: snapshot.browserStorageState,
                        lastSyncAt: Date.now(),
                        lastLoginDetectedAt: snapshot.probeResult?.isLoginLikely ? Date.now() : currentAccount.lastLoginDetectedAt,
                        sessionIdSource: snapshot.token ? "browser_profile" : currentAccount.sessionIdSource
                    });
                } catch (err: any) {
                    currentAccount = {
                        ...currentAccount,
                        lastProbeError: err.message
                    };
                }
            }

            return new SuccessfulBody(BrowserProfileManager.getStoredFingerprintDetails(currentAccount));
        }),
        '/admin/request-logs': withAuth(async (req: any) => {
            const { page, pageSize, keyword, action, status, account } = req.query || {};
            const result = requestLogger.getLogs({
                page: page ? parseInt(page as string) : 1,
                pageSize: pageSize ? parseInt(pageSize as string) : 20,
                keyword: keyword as string,
                action: action as string,
                status: status as string,
                account: account as string
            });
            return new SuccessfulBody(result);
        }),
        '/admin/request-logs/:id': withAuth(async (req: any) => {
            const { id } = req.params;
            const logEntry = requestLogger.getLogById(parseInt(id));
            if (!logEntry) {
                return new Response({ code: 404, msg: "Log entry not found" }, { statusCode: 404 });
            }
            return new SuccessfulBody(logEntry);
        }),
        '/admin/media': withAuth(async () => {
            const data = await mediaTaskManager.listLocalMedia();
            return new SuccessfulBody(data);
        })
    },
    post: {
        '/admin/login': async (req: any) => {
            const { password } = req.body || {};
            const expectedPassword = environment.adminPassword || AccountManager.getSettings().adminPassword || "";
            if (expectedPassword && password !== expectedPassword) {
                return new Response({ code: 401, msg: "Invalid password" }, { statusCode: 401 });
            }
            return new SuccessfulBody({ message: "Login successful", token: expectedPassword || "" });
        },
        '/admin/api-keys': withAuth(async (req: any) => {
            const { name } = req.body || {};
            const item = await AccountManager.createApiKey(typeof name === "string" ? name : "");
            return new SuccessfulBody({ item, ...getAuthSummary() });
        }),
        '/admin/api-keys/:id': withAuth(async (req: any) => {
            const { id } = req.params;
            const { name, enabled, regenerate } = req.body || {};
            const item = await AccountManager.updateApiKey(id, {
                name: typeof name === "string" ? name : undefined,
                enabled: typeof enabled === "boolean" ? enabled : undefined,
                regenerate: regenerate === true
            });
            if (!item) {
                return new Response({ code: 404, msg: "API Key not found" }, { statusCode: 404 });
            }
            return new SuccessfulBody({ item, ...getAuthSummary() });
        }),
        '/admin/auth/config': withAuth(async (req: any) => {
            const { allowDirectSession, adminPassword } = req.body || {};
            const updates: Record<string, any> = {};
            if (typeof allowDirectSession === "boolean") {
                updates.allowDirectSession = allowDirectSession;
            }
            if (typeof adminPassword === "string" && adminPassword.trim()) {
                updates.adminPassword = adminPassword.trim();
            }
            await AccountManager.saveSettings(updates);
            return new SuccessfulBody(getAuthSummary());
        }),
        '/admin/accounts': withAuth(async (req: any) => {
            try {
                const body = req.body;
                if (!body) throw new Error("Request body is required");
                const { token, name, limitChat, limitImage, limitVideo, limitMusic, ...extra } = body;
                const parseLimit = (v: any) => {
                    if (v === undefined || v === null || v === "") return -1;
                    const n = parseInt(String(v), 10);
                    return Number.isFinite(n) ? n : -1;
                };
                const limits = {
                    chat: parseLimit(limitChat),
                    image: parseLimit(limitImage),
                    video: parseLimit(limitVideo),
                    music: parseLimit(limitMusic)
                };
                // 将 token 传入 addAccount，如果 type 为 openai，token 可能是空，由 extra 中的 apiKey 补充
                const newAccount = await AccountManager.addAccount(token || "", name, limits, extra);
                return new SuccessfulBody(newAccount);
            } catch (err: any) {
                return new Response({ code: 400, msg: err.message }, { statusCode: 400 });
            }
        }),
        '/admin/browser-accounts': withAuth(async (req: any) => {
            try {
                const body = req.body || {};
                const account = await AccountManager.addBrowserAccount(body);
                return new SuccessfulBody(account);
            } catch (err: any) {
                return new Response({ code: 400, msg: err.message }, { statusCode: 400 });
            }
        }),
        '/admin/accounts/:id': withAuth(async (req: any) => {
            const { id } = req.params;
            const updates = req.body;
            const updated = await AccountManager.updateAccount(id, updates);
            return new SuccessfulBody(updated);
        }),
        '/admin/accounts/:id/reset-captcha': withAuth(async (req: any) => {
            const { id } = req.params;
            const updated = await AccountManager.resetAccountCaptcha(id);
            if (!updated) {
                return new Response({ code: 404, msg: "账号不存在" }, { statusCode: 404 });
            }
            return new SuccessfulBody(updated);
        }),
        '/admin/browser-accounts/:id': withAuth(async (req: any) => {
            const { id } = req.params;
            const account = getBrowserAccountOr404(id);
            if (account instanceof Response) return account;
            const updated = await AccountManager.updateAccount(id, req.body || {});
            return new SuccessfulBody(updated);
        }),
        '/admin/browser-accounts/:id/open': withAuth(async (req: any) => {
            try {
                const { id } = req.params;
                const account = getBrowserAccountOr404(id);
                if (account instanceof Response) return account;
                const result = await BrowserProfileManager.openProfile(account, AccountManager.getSettings());
                await AccountManager.updateAccount(id, {
                    browserExecutablePath: result.browserPath,
                    browserUserDataDir: result.browserUserDataDir,
                    lastBrowserOpenAt: Date.now()
                });
                return new SuccessfulBody({ message: "Browser opened", ...result });
            } catch (err: any) {
                return new Response({ code: 400, msg: err.message }, { statusCode: 400 });
            }
        }),
        '/admin/browser-accounts/:id/sync-state': withAuth(async (req: any) => {
            try {
                const { id } = req.params;
                const account = getBrowserAccountOr404(id);
                if (account instanceof Response) return account;
                const snapshot = await BrowserProfileManager.captureProfileSnapshot(account, AccountManager.getSettings(), {
                    probeUpstream: false,
                    headless: true
                });
                await AccountManager.updateAccount(id, {
                    token: snapshot.token || account.token,
                    webId: snapshot.webId || account.webId,
                    deviceId: snapshot.deviceId || account.deviceId,
                    userId: snapshot.userId || account.userId,
                    browserExecutablePath: snapshot.browserPath,
                    browserUserDataDir: snapshot.browserUserDataDir,
                    browserFingerprint: snapshot.browserFingerprint,
                    browserCookies: snapshot.browserCookies,
                    browserStorageState: snapshot.browserStorageState,
                    lastSyncAt: Date.now(),
                    lastLoginDetectedAt: snapshot.probeResult?.isLoginLikely ? Date.now() : account.lastLoginDetectedAt,
                    sessionIdSource: snapshot.token ? "browser_profile" : account.sessionIdSource
                });
                const syncedChannelCount = await AccountManager.syncBrowserAccountToLinkedChannels(id);
                const mappedUpdated = AccountManager.getBrowserAccountsData().find(a => a.id === id);
                return new SuccessfulBody({ ...mappedUpdated, syncedChannelCount });
            } catch (err: any) {
                const mappedUpdated = AccountManager.getBrowserAccountsData().find(a => a.id === req.params.id);
                return new Response({ code: 400, msg: err.message, data: mappedUpdated }, { statusCode: 400 });
            }
        }),
        '/admin/browser-accounts/:id/probe': withAuth(async (req: any) => {
            try {
                const { id } = req.params;
                const account = getBrowserAccountOr404(id);
                if (account instanceof Response) return account;
                const warmed = await BrowserProfileManager.warmupProfile(account, AccountManager.getSettings(), {
                    headless: AccountManager.getSettings().browserProbeHeadless !== false,
                    stayMs: 8000
                });
                const warmedAccount = await AccountManager.updateAccount(id, {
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
                const shouldProbeApi = account.enableProbe !== false;
                const probeResult = shouldProbeApi
                    ? await BrowserProfileManager.probeAccountViaApi(warmedAccount || account)
                    : {
                        ok: true,
                        status: 200,
                        hasAccountInfo: true,
                        hasWebId: Boolean(warmedAccount?.webId || account.webId),
                        hasSessionToken: Boolean(warmedAccount?.token || account.token),
                        isLoginLikely: true,
                        probeCode: 0,
                        responseSummary: "已同步 Cookie (未开启 API 探活)",
                        responsePreview: "Cookie同步及指纹更新成功，已关闭 API 探活"
                    };

                await AccountManager.updateAccount(id, {
                    lastProbeAt: Date.now(),
                    lastProbeResult: probeResult,
                    lastProbeError: "",
                    lastLoginDetectedAt: probeResult?.isLoginLikely ? Date.now() : (warmedAccount || account).lastLoginDetectedAt,
                });
                const syncedChannelCount = await AccountManager.syncBrowserAccountToLinkedChannels(id);
                const mappedUpdated = AccountManager.getBrowserAccountsData().find(a => a.id === id);
                return new SuccessfulBody({ ...mappedUpdated, syncedChannelCount });
            } catch (err: any) {
                await AccountManager.updateAccount(req.params.id, {
                    lastProbeAt: Date.now(),
                    lastProbeError: err.message,
                    lastProbeResult: { ok: false, error: err.message }
                });
                const mappedUpdated = AccountManager.getBrowserAccountsData().find(a => a.id === req.params.id);
                return new Response({ code: 400, msg: err.message, data: mappedUpdated }, { statusCode: 400 });
            }
        }),
        '/admin/browser-accounts/:id/delete': withAuth(async (req: any) => {
            const { id } = req.params;
            return await deleteBrowserAccountWithProfileCleanup(id);
        }),
        '/admin/settings': withAuth(async (req: any) => {
            const settings = req.body;
            await AccountManager.saveSettings(settings);
            return new SuccessfulBody({ message: "Settings saved" });
        }),
        '/admin/reset-all': withAuth(async () => {
            await AccountManager.resetDailyUsage();
            return new SuccessfulBody({ message: "All daily usage reset" });
        }),
        '/admin/policies': withAuth(async (req: any) => {
            const policies = req.body;
            if (!Array.isArray(policies)) {
                return new Response({ code: 400, msg: "Body must be an array of policies" }, { statusCode: 400 });
            }
            await ResponsePolicyManager.savePolicies(policies);
            return new SuccessfulBody({ message: "Policies saved" });
        }),
        '/admin/models': withAuth(async (req: any) => {
            const model = req.body;
            const { oldId } = req.query;

            if (!model || !model.id) {
                return new Response({ code: 400, msg: "Model ID is required" }, { statusCode: 400 });
            }

            // 处理重命名：如果提供了原 ID 且与新 ID 不同，则删除旧 ID 记录
            if (oldId && oldId !== model.id) {
                const decodedOldId = decodeURIComponent(oldId as string);
                await ModelManager.deleteModel(decodedOldId);
            }

            await ModelManager.addOrUpdateModel(model, false);
            return new SuccessfulBody({ message: "Model saved" });
        }),
        '/admin/jimeng-models': withAuth(async (req: any) => {
            const model = req.body;
            const { oldId } = req.query;

            if (!model || !model.id) {
                return new Response({ code: 400, msg: "Model ID is required" }, { statusCode: 400 });
            }

            if (oldId && oldId !== model.id) {
                const decodedOldId = decodeURIComponent(oldId as string);
                await JimengModelManager.deleteModel(decodedOldId);
            }

            await JimengModelManager.addOrUpdateModel(model);
            return new SuccessfulBody({ message: "Jimeng model saved" });
        }),
        '/admin/channels/:name/toggle': withAuth(async (req: any) => {
            const { name } = req.params;
            const { enabled } = req.body;
            const decodedName = decodeURIComponent(name);
            const updatedCount = await AccountManager.toggleChannel(decodedName, enabled);
            return new SuccessfulBody({ message: `Toggled ${updatedCount} keys for channel ${decodedName}` });
        }),
        '/admin/restart': withAuth(async () => {
            // Delay exit slightly to allow the response to return
            setTimeout(() => {
                // Exit with code 3 so the process watchdog (daemon.ts) knows to restart the process
                process.exit(3);
            }, 1000);
            return new SuccessfulBody({ message: "Restarting service..." });
        }),
        '/admin/media/clear': withAuth(async () => {
            const paths = await mediaTaskManager.clearLocalMedia();
            return new SuccessfulBody({ message: "Local media files cleared", paths });
        })
    },
    delete: {
        '/admin/media': withAuth(async () => {
            const paths = await mediaTaskManager.clearLocalMedia();
            return new SuccessfulBody({ message: "Local media files cleared", paths });
        }),
        '/admin/media/:folder/:filename': withAuth(async (req: any) => {
            const { folder, filename } = req.params;
            const result = await mediaTaskManager.deleteMediaItem(folder, filename);
            return new SuccessfulBody(result);
        }),
        '/admin/request-logs': withAuth(async () => {
            await requestLogger.clearLogs();
            return new SuccessfulBody({ message: "Request logs cleared" });
        }),
        '/admin/channels/:name': withAuth(async (req: any) => {
            const { name } = req.params;
            const decodedName = decodeURIComponent(name);
            const deletedCount = await AccountManager.deleteChannel(decodedName);
            return new SuccessfulBody({ message: `Deleted ${deletedCount} keys for channel ${decodedName}` });
        }),
        '/admin/accounts/:id': withAuth(async (req: any) => {
            const { id } = req.params;
            await AccountManager.deleteAccount(id);
            return new SuccessfulBody({ message: "Account deleted" });
        }),
        '/admin/browser-accounts/:id': withAuth(async (req: any) => {
            const { id } = req.params;
            return await deleteBrowserAccountWithProfileCleanup(id);
        }),
        '/admin/models/:id': withAuth(async (req: any) => {
            const { id } = req.params;
            ModelManager.deleteModel(id);
            return new SuccessfulBody({ message: "Model deleted" });
        }),
        '/admin/jimeng-models/:id': withAuth(async (req: any) => {
            const { id } = req.params;
            await JimengModelManager.deleteModel(id);
            return new SuccessfulBody({ message: "Jimeng model deleted" });
        }),
        '/admin/api-keys/:id': withAuth(async (req: any) => {
            const { id } = req.params;
            const deleted = await AccountManager.deleteApiKey(id);
            if (!deleted) {
                return new Response({ code: 404, msg: "API Key not found" }, { statusCode: 404 });
            }
            return new SuccessfulBody(getAuthSummary());
        })
    }
};
