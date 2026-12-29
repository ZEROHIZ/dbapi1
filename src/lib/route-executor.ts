/**
 * @file route-executor.ts
 * @description 路由层公共执行器，统一封装 /v1/* API 鉴权解析、账号池获取/锁定/释放、流式生命周期挂钩、策略重试及失败请求日志落盘。
 */

import _ from "lodash";
import AccountManager, { RequestType } from "@/lib/account-manager.ts";
import { resolveApiAuthPure } from "@/lib/auth.ts";
import environment from "@/lib/environment.ts";
import APIException from "@/lib/exceptions/APIException.ts";
import logger from "@/lib/logger.ts";
import requestLogger from "@/lib/request-logger.ts";
import { computeRateLimitBackoffMs, isCaptchaRiskError, isRateLimitError } from "@/lib/scheduler.ts";
import FailureBody from "@/lib/response/FailureBody.ts";
import Response from "@/lib/response/Response.ts";

export type RouteAuthResolution =
    | { ok: true; isPooled: boolean; account: any; matchedAccount: any }
    | { ok: false; response: Response };

/**
 * 解析请求头中的 Authorization，支持 API_KEYS 账号池模式与 direct: / 兼容模式直传 sessionid
 */
export function resolveRouteAuth(authHeader: string): RouteAuthResolution {
    const settings = AccountManager.getSettings();
    const mergedKeys = [...new Set([...environment.apiKeys, ...AccountManager.getActiveApiKeys()])];
    const adminPassword = environment.adminPassword || settings.adminPassword || "";
    const allowDirectSession = environment.allowDirectSession && settings.allowDirectSession !== false;

    const authResult = resolveApiAuthPure(authHeader || "", {
        apiKeys: mergedKeys,
        adminPassword,
        allowDirectSession,
    });

    if (!authResult.ok) {
        return {
            ok: false,
            response: new Response(
                { code: authResult.statusCode, msg: authResult.message, data: null },
                { statusCode: authResult.statusCode }
            ),
        };
    }

    if (authResult.mode === "pooled") {
        return {
            ok: true,
            isPooled: true,
            account: undefined,
            matchedAccount: null,
        };
    }

    const rawToken = _.sample(authResult.tokens) || "";
    if (!rawToken) {
        return {
            ok: false,
            response: new Response(
                { code: 401, msg: "Unauthorized: Invalid Authorization Token", data: null },
                { statusCode: 401 }
            ),
        };
    }

    const matchedAccount = AccountManager.getAccountByToken(rawToken);
    return {
        ok: true,
        isPooled: false,
        account: matchedAccount || rawToken,
        matchedAccount,
    };
}

export interface StreamLifecycleOptions {
    stream: any;
    tokenToRelease?: string;
    action: string;
    model: string;
    account: any;
    matchedAccount: any;
    startTime: number;
    requestData: any;
    completedSummary: string;
    failedSummary: string;
    getResponseData?: (status: "completed" | "failed") => any;
    onLogged?: () => void;
}

/**
 * 统一绑定流式响应的结束/异常/关闭事件，保证账号释放与请求日志只执行一次
 */
export function attachStreamLifecycle(opts: StreamLifecycleOptions) {
    let released = false;
    let logged = false;

    const handleFinish = (status: "completed" | "failed") => {
        if (!logged) {
            logged = true;
            opts.onLogged?.();
            const duration = Number(((Date.now() - opts.startTime) / 1000).toFixed(2));
            const targetAcc = opts.account || opts.matchedAccount;
            const accountId = targetAcc?.id;
            const tokenSummary = targetAcc ? AccountManager.getAccountDisplayName(targetAcc.id) : "匿名 Token";

            requestLogger
                .addLog({
                    action: opts.action,
                    model: opts.model,
                    tokenSummary,
                    accountId,
                    status,
                    progress: "100%",
                    statusCode: status === "completed" ? 200 : 500,
                    summary: status === "completed" ? opts.completedSummary : opts.failedSummary,
                    duration,
                    requestData: opts.requestData,
                    responseData: opts.getResponseData
                        ? opts.getResponseData(status)
                        : status === "completed"
                            ? "[流式响应]"
                            : "[流式生成异常]",
                })
                .catch(() => { });
        }

        if (!released && opts.tokenToRelease) {
            released = true;
            AccountManager.releaseToken(opts.tokenToRelease);
        }
    };

    opts.stream.on("end", () => handleFinish("completed"));
    opts.stream.on("error", () => handleFinish("failed"));
    opts.stream.on("close", () => handleFinish("completed"));
}

function markAccountTypeLimitReached(account: any, requestType: RequestType) {
    if (!account) return;
    if (requestType === "chat" || requestType === "image" || requestType === "video" || requestType === "music") {
        account.exhaustedToday = {
            ...(account.exhaustedToday || {}),
            [requestType]: true,
        };
    }
}

export interface ExecuteWithRetryOptions {
    requestType: RequestType;
    routeModel?: string;
    isPooled: boolean;
    initialAccount: any;
    matchedAccount: any;
    maxRetries?: number;
    action: string;
    logModel: string;
    requestData: any;
    requestStartTime: number;
    defaultErrorMessage: string;
    run: (ctx: {
        account: any;
        releaseAccount: () => void;
        markStreamLogged: () => void;
    }) => Promise<any>;
}

/**
 * 统一执行带账号池获取、锁定、释放、响应策略重试与失败日志落盘的路由业务
 */
export async function executeWithAccountRetry(opts: ExecuteWithRetryOptions): Promise<any> {
    const maxRetries = opts.maxRetries ?? 3;
    const excludeAccountIds = new Set<string>();
    let attempt = 0;
    let lastError: any;
    let lastAccount: any = opts.initialAccount;
    let streamLogged = false;

    while (attempt < maxRetries) {
        attempt++;
        const attemptStartTime = Date.now();
        let currentAccount = opts.initialAccount;
        let releasedThisAttempt = false;

        const releaseAccount = () => {
            if (releasedThisAttempt) return;
            releasedThisAttempt = true;
            if (opts.isPooled && currentAccount?.token) {
                AccountManager.releaseToken(currentAccount.token);
            } else if (opts.matchedAccount?.token) {
                AccountManager.releaseToken(opts.matchedAccount.token);
            }
        };

        try {
            if (opts.isPooled) {
                try {
                    currentAccount = await AccountManager.acquireToken(opts.requestType, opts.routeModel, excludeAccountIds);
                } catch (acquireErr: any) {
                    // 若排除已失败账号后无其他可用账号，保留真实的业务异常（如 710022004-rate limited）返回
                    if (lastError && attempt > 1) {
                        break;
                    }
                    throw acquireErr;
                }
            } else if (opts.matchedAccount) {
                AccountManager.lockAccount(opts.matchedAccount, opts.requestType);
                currentAccount = opts.matchedAccount;
            }
            lastAccount = currentAccount;

            const result = await opts.run({
                account: currentAccount,
                releaseAccount,
                markStreamLogged: () => {
                    streamLogged = true;
                },
            });

            if (!(result instanceof Response)) {
                releaseAccount();
            }
            return result;
        } catch (err: any) {
            lastError = err;
            let policyAction: string = "error";
            const statusCode = err?.errcode || err?.status || err?.statusCode || err?.response?.status;

            if (opts.isPooled && currentAccount && statusCode) {
                policyAction = AccountManager.applyResponsePolicy(currentAccount.id, statusCode) || "error";
            }
            releaseAccount();

            const captchaRequired = isCaptchaRiskError(err);
            const rateLimited = captchaRequired || isRateLimitError(err);
            if (captchaRequired) {
                policyAction = "retry";
                const targetAccount = opts.isPooled ? currentAccount : opts.matchedAccount;
                if (targetAccount?.id) {
                    if (opts.isPooled) {
                        excludeAccountIds.add(targetAccount.id);
                    }
                    await AccountManager.markAccountNeedsCaptcha(targetAccount.id, err?.message || "710022004-rate limited");
                }
            } else if (rateLimited) {
                policyAction = "retry";
                if (opts.isPooled && currentAccount?.id) {
                    excludeAccountIds.add(currentAccount.id);
                    await AccountManager.markAccountRateLimited(currentAccount.id, 90_000, err?.message || "rate limited");
                }
            }

            if (err?.message && err.message.includes("RETRY_GENERATION_EMPTY")) {
                policyAction = "retry";
                if (opts.isPooled && currentAccount?.id) {
                    excludeAccountIds.add(currentAccount.id);
                }
            }

            if (err?.message && (err.message.includes("RETRY_GENERATION_LIMIT") || err.message.includes("生成次数已经达到上限"))) {
                policyAction = "retry";
                const targetAccount = opts.isPooled ? currentAccount : opts.matchedAccount;
                if (targetAccount) {
                    if (opts.isPooled && targetAccount.id) {
                        excludeAccountIds.add(targetAccount.id);
                    }
                    if (targetAccount.id) {
                        await AccountManager.markAccountTypeExhaustedToday(targetAccount.id, opts.requestType);
                    } else {
                        markAccountTypeLimitReached(targetAccount, opts.requestType);
                        await AccountManager.saveAccounts();
                    }
                    logger.warn(`[API] 账号 [${targetAccount.name}] 达到 ${opts.requestType} 今日生成次数上限，已停止今日该类型调度`);
                }
            }

            if (policyAction === "retry" && attempt < maxRetries) {
                const attemptDuration = Number(((Date.now() - attemptStartTime) / 1000).toFixed(2));
                const attemptStatusCode = rateLimited
                    ? 429
                    : typeof statusCode === "number" && statusCode >= 100 && statusCode < 600
                        ? statusCode
                        : 500;
                const attemptErrorMsg = err?.message || opts.defaultErrorMessage;
                const attemptTokenSummary = currentAccount
                    ? AccountManager.getAccountDisplayName(currentAccount.id)
                    : opts.isPooled
                        ? "账号池"
                        : "匿名 Token";
                const retryTag = captchaRequired
                    ? `[重试 ${attempt}/${maxRetries}] [需验证] `
                    : rateLimited
                        ? `[重试 ${attempt}/${maxRetries}] [风控/限流] `
                        : `[重试 ${attempt}/${maxRetries}] `;

                requestLogger
                    .addLog({
                        action: opts.action,
                        model: opts.logModel,
                        tokenSummary: attemptTokenSummary,
                        accountId: currentAccount?.id,
                        status: "failed",
                        progress: "100%",
                        statusCode: attemptStatusCode,
                        summary: `${retryTag}${attemptErrorMsg}`,
                        duration: attemptDuration,
                        requestData: opts.requestData,
                        responseData: {
                            error: attemptErrorMsg,
                            retried: true,
                            attempt,
                            maxRetries,
                            rateLimited,
                            policyAction,
                            rawStatusCode: statusCode,
                            stack: err?.stack,
                        },
                    })
                    .catch(() => { });

                if (rateLimited) {
                    const backoffMs = computeRateLimitBackoffMs(attempt);
                    logger.warn(`[API] 触发限流/风控重试 (第 ${attempt}/${maxRetries} 次)，退避 ${backoffMs}ms 后换号: ${err?.message}`);
                    await new Promise((resolve) => setTimeout(resolve, backoffMs));
                } else {
                    logger.warn(`[API] 策略触发重试 (第 ${attempt}/${maxRetries} 次): ${statusCode || err?.message}`);
                }
                continue;
            }
            break;
        }
    }

    const duration = Number(((Date.now() - opts.requestStartTime) / 1000).toFixed(2));
    const targetAcc = lastAccount || opts.matchedAccount;
    const accountId = targetAcc?.id;
    const tokenSummary = targetAcc
        ? AccountManager.getAccountDisplayName(targetAcc.id)
        : opts.isPooled
            ? "账号池"
            : "匿名 Token";
    const statusCode = lastError?.httpStatusCode || lastError?.errcode || lastError?.status || lastError?.statusCode || 500;
    const errorMsg = lastError?.message || opts.defaultErrorMessage;

    if (!streamLogged) {
        requestLogger
            .addLog({
                action: opts.action,
                model: opts.logModel,
                tokenSummary,
                accountId,
                status: "failed",
                progress: "100%",
                statusCode: typeof statusCode === "number" && statusCode >= 100 && statusCode < 600 ? statusCode : 500,
                summary: errorMsg,
                duration,
                requestData: opts.requestData,
                responseData: { error: errorMsg, stack: lastError?.stack },
            })
            .catch(() => { });
    }

    if (lastError instanceof APIException) {
        return new Response(new FailureBody(lastError), { statusCode: lastError.httpStatusCode });
    }
    throw lastError;
}

