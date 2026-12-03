/**
 * @file media.ts
 * @description 异步多媒体生成路由（图片、视频、音乐），通过 route-executor 统一鉴权，负责异步任务创建、模型校验、账号池调度与任务状态查询。
 */

import _ from "lodash";
import fs from "fs-extra";

import Request from "@/lib/request/Request.ts";
import Response from "@/lib/response/Response.ts";
import SuccessfulBody from "@/lib/response/SuccessfulBody.ts";
import mediaTaskManager from "@/lib/media-task-manager.ts";
import images from "@/api/controllers/images.ts";
import video from "@/api/controllers/video.ts";
import music from "@/api/controllers/music.ts";
import miaoxiangmusic from "@/api/controllers/miaoxiangmusic.ts";
import openaiProxy from "@/api/controllers/openai-proxy.ts";
import AccountManager, { RequestType } from "@/lib/account-manager.ts";
import ModelManager from "@/lib/model-manager.ts";
import JimengModelManager from "@/lib/jimeng-model-manager.ts";
import requestLogger from "@/lib/request-logger.ts";
import logger from "@/lib/logger.ts";
import { resolveRouteAuth } from "@/lib/route-executor.ts";
import { computeRateLimitBackoffMs, isRateLimitError } from "@/lib/scheduler.ts";

function isMiaoxiangModel(model?: string, accountId?: string): boolean {
    if (!model) return false;
    const resolved = AccountManager.getMappedModel(accountId || "", model) || model;
    if (resolved === "doubao-music" || resolved === "default") return false;
    if (resolved.includes("miaoxiang")) return true;
    const normalized = resolved.trim().toLowerCase().replace(/\s+/g, "");
    return miaoxiangmusic.MIAOXIANG_MODELS.some(m => m.modelName.toLowerCase().replace(/\s+/g, "") === normalized);
}

async function acquireAccountByAuth(
    authHeader: string,
    type: RequestType,
    model?: string,
    excludeAccountIds?: Set<string>
): Promise<{ account: any; pooled: boolean }> {
    const auth = resolveRouteAuth(authHeader);
    if (!auth.ok) {
        throw new Error((auth.response.body as any)?.msg || "Unauthorized");
    }
    if (auth.isPooled) {
        return {
            account: await AccountManager.acquireToken(type, model, excludeAccountIds),
            pooled: true
        };
    }
    return { account: auth.account, pooled: false };
}

function getAssistantId(account: any, model?: string) {
    let assistantId = model && /^[a-z0-9]{24,}$/.test(model) ? model : undefined;
    if (!assistantId && account && typeof account !== "string") {
        const mapped = AccountManager.getMappedModel(account.id, model || "");
        if (mapped && /^[a-z0-9]{24,}$/.test(mapped)) assistantId = mapped;
    }
    return assistantId;
}

function shouldRetryGeneration(err: any) {
    const text = [err?.message, err?.stack, String(err || "")].filter(Boolean).join("\n");
    return (
        text.includes("RETRY_GENERATION_EMPTY") ||
        text.includes("RETRY_GENERATION_LIMIT") ||
        isRateLimitError(err)
    );
}

async function runWithRetries(
    executor: (excludeAccountIds: Set<string>) => Promise<any>,
    maxRetries = 3
) {
    const excludeAccountIds = new Set<string>();
    let lastError: any;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            return await executor(excludeAccountIds);
        } catch (err: any) {
            // 若排除账号后 acquireToken 报无其他可用号，保留真实业务错误返回
            const finalErr = lastError && attempt > 1 && err?.errcode === -429 ? lastError : err;
            lastError = finalErr;
            if (err?.errcode === -429 && attempt > 1) {
                break;
            }
            if (attempt < maxRetries && shouldRetryGeneration(err)) {
                if (isRateLimitError(err)) {
                    const backoffMs = computeRateLimitBackoffMs(attempt);
                    logger.warn(`[AsyncMedia] 触发限流/风控重试 (第 ${attempt}/${maxRetries} 次)，退避 ${backoffMs}ms 后换号`);
                    await new Promise((resolve) => setTimeout(resolve, backoffMs));
                }
                continue;
            }
            throw finalErr;
        }
    }
    throw lastError;
}

export default {
    prefix: "/v1",
    post: {
        "/generations/tasks/query": async (request: Request) => {
            request.validate("headers.authorization", _.isString);
            const auth = resolveRouteAuth(request.headers.authorization || "");
            if (!auth.ok) return auth.response;
            const taskId = request.body?.task_id || request.body?.id || request.body?.prompt;
            if (!_.isString(taskId) || !taskId.trim()) {
                return new Response({ code: 400, message: "task_id is required", data: null }, { statusCode: 400 });
            }
            const task = await mediaTaskManager.getPublicTask(taskId.trim());
            if (!task) {
                return new Response({ code: 404, message: "Task not found", data: null }, { statusCode: 404 });
            }
            return new SuccessfulBody(task);
        },
        "/images/generations/async": async (request: Request) => {
            request
                .validate("body.model", _.isString)
                .validate("body.prompt", _.isString)
                .validate("body.ratio", (v) => _.isUndefined(v) || _.isString(v))
                .validate("body.size", (v) => _.isUndefined(v) || _.isString(v))
                .validate("body.style", (v) => _.isUndefined(v) || _.isString(v))
                .validate("body.image", (v) => _.isUndefined(v) || _.isString(v) || (_.isArray(v) && v.every(_.isString)))
                .validate("headers.authorization", _.isString);

            const authHeader = request.headers.authorization || "";
            const auth = resolveRouteAuth(authHeader);
            if (!auth.ok) return auth.response;

            const reqModel = request.body.model;
            const isPooledReq = auth.isPooled;
            const isJimengReq = JimengModelManager.getEnabledModels().some(m => m.id === reqModel) ||
                                (reqModel && reqModel.startsWith("jimeng-")) ||
                                reqModel === "nanobanana" ||
                                reqModel === "nanobananapro";
            const isAssistantIdReq = !!(reqModel && /^[a-z0-9]{24,}$/.test(reqModel));

            if (isPooledReq && !isJimengReq && !isAssistantIdReq && reqModel) {
                const modelConfig = ModelManager.getModelConfig(reqModel);
                if (!modelConfig || !modelConfig.enabled) {
                    requestLogger.addLog({
                        action: "generate_image",
                        model: reqModel,
                        tokenSummary: "未分配渠道",
                        status: "failed",
                        progress: "100%",
                        statusCode: 404,
                        summary: `模型 '${reqModel}' 不存在或未启用，请检查模型管理配置。`,
                        duration: 0,
                        requestData: request.body,
                        responseData: { error: `模型 '${reqModel}' 不存在或未启用` }
                    }).catch(() => {});
                    return new Response({
                        code: 404,
                        msg: `模型 '${reqModel}' 不存在或未启用，请检查模型管理配置。`,
                        data: null
                    }, { statusCode: 404 });
                }
            }

            const remaining = AccountManager.getTotalRemainingUsage("image", reqModel);
            if (remaining <= 0) {
                requestLogger.addLog({
                    action: "generate_image",
                    model: request.body.model,
                    tokenSummary: "系统额度已尽",
                    status: "failed",
                    progress: "100%",
                    statusCode: 403,
                    summary: `[异步生图 403] 今日系统额度已耗尽，或无活跃渠道支持 [image:${request.body.model}]`,
                    duration: 0,
                    requestData: request.body,
                    responseData: { error: `今日系统额度已耗尽，或无活跃渠道支持模型 [image:${request.body.model}]` }
                }).catch(() => {});
                return new Response({ 
                    code: 403, 
                    message: `今日系统额度已耗尽，或无活跃渠道支持模型 [image:${request.body.model}]`, 
                    data: null 
                }, { statusCode: 403 });
            }

            const body = { ...request.body, stream: false };
            const startTime = Date.now();
            const logEntry = await requestLogger.addLog({
                action: "generate_image",
                model: body.model,
                tokenSummary: "调度排队中...",
                status: "running",
                progress: "0%",
                statusCode: 200,
                summary: `[异步生图-提交] ${body.prompt?.substring(0, 60) || ""}`,
                duration: 0,
                requestData: body,
                responseData: { status: "queued" }
            });

            const task = await mediaTaskManager.createTask("image", body, async () => {
                return runWithRetries(async (excludeAccountIds) => {
                    const authHeader = request.headers.authorization || "";
                    const { account, pooled } = await acquireAccountByAuth(authHeader, "image", body.model, excludeAccountIds);
                    const matchedAccount = (!pooled && typeof account !== 'string') ? account : null;
                    const accountDisplay = AccountManager.getAccountDisplayName(matchedAccount?.id || account?.id || "") || (account?.name || (pooled ? "公共渠道池" : "自选渠道"));
                    try {
                        if (matchedAccount) {
                            AccountManager.lockAccount(matchedAccount, "image");
                        }
                        let result: any;
                        if (pooled && account.type === "openai") {
                            result = await openaiProxy.proxyImage(body, account);
                        } else {
                            const assistantId = getAssistantId(account, body.model);
                            result = await images.createImageCompletion({
                                model: body.model,
                                prompt: body.prompt,
                                ratio: body.size || body.ratio,
                                style: body.style || "auto",
                                referenceImage: body.image
                            }, account, assistantId, 0, _.isBoolean(body.auto_delete) ? body.auto_delete : true);
                        }

                        const duration = Number(((Date.now() - startTime) / 1000).toFixed(2));
                        requestLogger.updateLog(logEntry.id, {
                            status: "completed",
                            progress: "100%",
                            duration,
                            accountId: matchedAccount?.id || account?.id,
                            tokenSummary: accountDisplay,
                            summary: `[异步生图-完成] ${body.prompt?.substring(0, 60) || ""}`,
                            responseData: result
                        }).catch(() => {});

                        return result;
                    } catch (err: any) {
                        const duration = Number(((Date.now() - startTime) / 1000).toFixed(2));
                        requestLogger.updateLog(logEntry.id, {
                            status: "failed",
                            progress: "100%",
                            duration,
                            statusCode: 500,
                            accountId: matchedAccount?.id || account?.id,
                            tokenSummary: accountDisplay,
                            summary: `[异步生图-失败] ${err.message || String(err)}`,
                            responseData: { error: err.message || String(err) }
                        }).catch(() => {});

                        if (pooled && account?.id && (isRateLimitError(err) || err?.message?.includes("RETRY_GENERATION_EMPTY"))) {
                            excludeAccountIds.add(account.id);
                            if (isRateLimitError(err)) {
                                await AccountManager.markAccountRateLimited(account.id, 90_000, err?.message || "710022004-rate limited");
                            }
                        }
                        if (err.message && (err.message.includes("RETRY_GENERATION_LIMIT") || err.message.includes("生成次数已经达到上限"))) {
                            const targetAccount = pooled ? account : matchedAccount;
                            if (targetAccount) {
                                if (pooled && targetAccount.id) excludeAccountIds.add(targetAccount.id);
                                targetAccount.usageImage = targetAccount.limitImage > 0 ? targetAccount.limitImage : 99999;
                                await AccountManager.saveAccounts();
                                logger.warn(`[API] 账号 [${targetAccount.name}] 达到图片生成次数上限，已更新用量并保存`);
                            }
                        }
                        throw err;
                    } finally {
                        if (pooled && account?.token) AccountManager.releaseToken(account.token);
                        else if (matchedAccount) AccountManager.releaseToken(matchedAccount.token);
                    }
                });
            });

            requestLogger.updateLog(logEntry.id, {
                responseData: {
                    task_id: task.id,
                    status: task.status,
                    query_url: `/v1/generations/tasks/${task.id}`
                }
            }).catch(() => {});

            return new SuccessfulBody({
                task_id: task.id,
                status: task.status,
                query_url: `/v1/generations/tasks/${task.id}`
            });
        },
        "/video/generations/async": async (request: Request) => {
            request
                .validate("body.prompt", _.isString)
                .validate("body.ratio", (v) => _.isUndefined(v) || _.isString(v))
                .validate("body.model", _.isString)
                .validate("body.duration", _.isNumber)
                .validate("body.image", (v) => _.isUndefined(v) || _.isString(v) || (_.isArray(v) && v.every(_.isString)))
                .validate("headers.authorization", _.isString);

            const videoAuth = resolveRouteAuth(request.headers.authorization || "");
            if (!videoAuth.ok) return videoAuth.response;

            const body = { ...request.body, stream: false };
            const model = body.model;
            const routeModel = (model === "sdmini" || model === "sdfast") ? "doubao-video" : model;

            const remaining = AccountManager.getTotalRemainingUsage("video", routeModel);
            if (remaining <= 0) {
                requestLogger.addLog({
                    action: "generate_video",
                    model: model,
                    tokenSummary: "系统额度已尽",
                    status: "failed",
                    progress: "100%",
                    statusCode: 403,
                    summary: `[异步视频 403] 今日系统额度已耗尽，或无活跃渠道支持 [video:${model}]`,
                    duration: 0,
                    requestData: request.body,
                    responseData: { error: `今日系统额度已耗尽，或无活跃渠道支持模型 [video:${model}]` }
                }).catch(() => {});
                return new Response({ 
                    code: 403, 
                    message: `今日系统额度已耗尽，或无活跃渠道支持模型 [video:${model}]`, 
                    data: null 
                }, { statusCode: 403 });
            }

            const startTime = Date.now();
            const logEntry = await requestLogger.addLog({
                action: "generate_video",
                model: model,
                tokenSummary: "调度排队中...",
                status: "running",
                progress: "0%",
                statusCode: 200,
                summary: `[异步视频-提交] ${body.prompt?.substring(0, 60) || ""}`,
                duration: 0,
                requestData: body,
                responseData: { status: "queued" }
            });

            const task = await mediaTaskManager.createTask("video", body, async () => {
                return runWithRetries(async (excludeAccountIds) => {
                    const authHeader = request.headers.authorization || "";
                    const { account, pooled } = await acquireAccountByAuth(authHeader, "video", routeModel, excludeAccountIds);
                    const matchedAccount = (!pooled && typeof account !== 'string') ? account : null;
                    const accountDisplay = AccountManager.getAccountDisplayName(matchedAccount?.id || account?.id || "") || (account?.name || (pooled ? "公共渠道池" : "自选渠道"));
                    try {
                        if (matchedAccount) {
                            AccountManager.lockAccount(matchedAccount, "video");
                        }
                        let result: any;
                        if (pooled && account.type === "openai") {
                            result = await openaiProxy.proxyVideo(body, account);
                        } else {
                            const assistantId = getAssistantId(account, routeModel);
                            const resolvedModel = AccountManager.getMappedModel(account?.id || "", model);
                            result = await video.createVideoCompletion({
                                model: resolvedModel,
                                prompt: body.prompt,
                                ratio: body.ratio || "16:9",
                                image: body.image,
                                duration: body.duration
                            }, account, assistantId, 0, _.isBoolean(body.auto_delete) ? body.auto_delete : false);
                        }

                        const duration = Number(((Date.now() - startTime) / 1000).toFixed(2));
                        requestLogger.updateLog(logEntry.id, {
                            status: "completed",
                            progress: "100%",
                            duration,
                            accountId: matchedAccount?.id || account?.id,
                            tokenSummary: accountDisplay,
                            summary: `[异步视频-完成] ${body.prompt?.substring(0, 60) || ""}`,
                            responseData: result
                        }).catch(() => {});

                        return result;
                    } catch (err: any) {
                        const duration = Number(((Date.now() - startTime) / 1000).toFixed(2));
                        requestLogger.updateLog(logEntry.id, {
                            status: "failed",
                            progress: "100%",
                            duration,
                            statusCode: 500,
                            accountId: matchedAccount?.id || account?.id,
                            tokenSummary: accountDisplay,
                            summary: `[异步视频-失败] ${err.message || String(err)}`,
                            responseData: { error: err.message || String(err) }
                        }).catch(() => {});

                        if (pooled && account?.id && (isRateLimitError(err) || err?.message?.includes("RETRY_GENERATION_EMPTY"))) {
                            excludeAccountIds.add(account.id);
                            if (isRateLimitError(err)) {
                                await AccountManager.markAccountRateLimited(account.id, 90_000, err?.message || "710022004-rate limited");
                            }
                        }
                        if (err.message && (err.message.includes("RETRY_GENERATION_LIMIT") || err.message.includes("生成次数已经达到上限"))) {
                            const targetAccount = pooled ? account : matchedAccount;
                            if (targetAccount) {
                                if (pooled && targetAccount.id) excludeAccountIds.add(targetAccount.id);
                                targetAccount.usageVideo = targetAccount.limitVideo > 0 ? targetAccount.limitVideo : 99999;
                                await AccountManager.saveAccounts();
                                logger.warn(`[API] 账号 [${targetAccount.name}] 达到视频生成次数上限，已更新用量并保存`);
                            }
                        }
                        throw err;
                    } finally {
                        if (pooled && account?.token) AccountManager.releaseToken(account.token);
                        else if (matchedAccount) AccountManager.releaseToken(matchedAccount.token);
                    }
                });
            });

            requestLogger.updateLog(logEntry.id, {
                responseData: {
                    task_id: task.id,
                    status: task.status,
                    query_url: `/v1/generations/tasks/${task.id}`
                }
            }).catch(() => {});

            return new SuccessfulBody({
                task_id: task.id,
                status: task.status,
                query_url: `/v1/generations/tasks/${task.id}`
            });
        },
        "/music/generations/async": async (request: Request) => {
            request
                .validate("body.prompt", _.isString)
                .validate("body.model", (v) => _.isUndefined(v) || _.isString(v))
                .validate("body.lyric", (v) => _.isUndefined(v) || _.isString(v))
                .validate("body.theme", (v) => _.isUndefined(v) || _.isString(v))
                .validate("body.mood", (v) => _.isUndefined(v) || _.isString(v))
                .validate("body.genre", (v) => _.isUndefined(v) || _.isString(v))
                .validate("body.gender", (v) => _.isUndefined(v) || _.isString(v))
                .validate("body.generation_type", (v) => _.isUndefined(v) || _.isString(v))
                .validate("headers.authorization", _.isString);

            const musicAuth = resolveRouteAuth(request.headers.authorization || "");
            if (!musicAuth.ok) return musicAuth.response;

            const body = { ...request.body, stream: false };
            const model = body.model || "doubao-music";

            const remaining = AccountManager.getTotalRemainingUsage("music", model);
            if (remaining <= 0) {
                requestLogger.addLog({
                    action: "generate_music",
                    model: model,
                    tokenSummary: "系统额度已尽",
                    status: "failed",
                    progress: "100%",
                    statusCode: 403,
                    summary: `[异步音乐 403] 今日系统额度已耗尽，或无活跃渠道支持 [music:${model}]`,
                    duration: 0,
                    requestData: request.body,
                    responseData: { error: `今日系统额度已耗尽，或无活跃渠道支持模型 [music:${model}]` }
                }).catch(() => {});
                return new Response({ 
                    code: 403, 
                    message: `今日系统额度已耗尽，或无活跃渠道支持模型 [music:${model}]`, 
                    data: null 
                }, { statusCode: 403 });
            }

            const startTime = Date.now();
            const logEntry = await requestLogger.addLog({
                action: "generate_music",
                model: model,
                tokenSummary: "调度排队中...",
                status: "running",
                progress: "0%",
                statusCode: 200,
                summary: `[异步音乐-提交] ${body.prompt?.substring(0, 60) || ""}`,
                duration: 0,
                requestData: body,
                responseData: { status: "queued" }
            });

            const task = await mediaTaskManager.createTask("music", body, async () => {
                return runWithRetries(async (excludeAccountIds) => {
                    const authHeader = request.headers.authorization || "";
                    const { account, pooled } = await acquireAccountByAuth(authHeader, "music", model, excludeAccountIds);
                    const matchedAccount = (!pooled && typeof account !== 'string') ? account : null;
                    const accountDisplay = AccountManager.getAccountDisplayName(matchedAccount?.id || account?.id || "") || (account?.name || (pooled ? "公共渠道池" : "自选渠道"));
                    try {
                        if (matchedAccount) {
                            AccountManager.lockAccount(matchedAccount, "music");
                        }
                        const resolvedModel = AccountManager.getMappedModel(account?.id || "", model);
                        const targetController = isMiaoxiangModel(resolvedModel, account?.id) ? miaoxiangmusic : music;
                        const result = await targetController.createMusicCompletion({
                            model: resolvedModel,
                            prompt: body.prompt,
                            lyric: body.lyric,
                            theme: body.theme,
                            mood: body.mood,
                            genre: body.genre,
                            gender: body.gender,
                            generation_type: body.generation_type
                        }, account, undefined, 0, _.isBoolean(body.auto_delete) ? body.auto_delete : true);

                        const duration = Number(((Date.now() - startTime) / 1000).toFixed(2));
                        requestLogger.updateLog(logEntry.id, {
                            status: "completed",
                            progress: "100%",
                            duration,
                            accountId: matchedAccount?.id || account?.id,
                            tokenSummary: accountDisplay,
                            summary: `[异步音乐-完成] ${body.prompt?.substring(0, 60) || ""}`,
                            responseData: result
                        }).catch(() => {});

                        return result;
                    } catch (err: any) {
                        const duration = Number(((Date.now() - startTime) / 1000).toFixed(2));
                        requestLogger.updateLog(logEntry.id, {
                            status: "failed",
                            progress: "100%",
                            duration,
                            statusCode: 500,
                            accountId: matchedAccount?.id || account?.id,
                            tokenSummary: accountDisplay,
                            summary: `[异步音乐-失败] ${err.message || String(err)}`,
                            responseData: { error: err.message || String(err) }
                        }).catch(() => {});

                        if (pooled && account?.id && (isRateLimitError(err) || err?.message?.includes("RETRY_GENERATION_EMPTY"))) {
                            excludeAccountIds.add(account.id);
                            if (isRateLimitError(err)) {
                                await AccountManager.markAccountRateLimited(account.id, 90_000, err?.message || "710022004-rate limited");
                            }
                        }
                        if (err.message && (err.message.includes("RETRY_GENERATION_LIMIT") || err.message.includes("生成次数已经达到上限"))) {
                            const targetAccount = pooled ? account : matchedAccount;
                            if (targetAccount) {
                                if (pooled && targetAccount.id) excludeAccountIds.add(targetAccount.id);
                                targetAccount.usageMusic = targetAccount.limitMusic > 0 ? targetAccount.limitMusic : 99999;
                                await AccountManager.saveAccounts();
                                logger.warn(`[API] 账号 [${targetAccount.name}] 达到音乐生成次数上限，已更新用量并保存`);
                            }
                        }
                        throw err;
                    } finally {
                        if (pooled && account?.token) AccountManager.releaseToken(account.token);
                        else if (matchedAccount) AccountManager.releaseToken(matchedAccount.token);
                    }
                });
            });

            requestLogger.updateLog(logEntry.id, {
                responseData: {
                    task_id: task.id,
                    status: task.status,
                    query_url: `/v1/generations/tasks/${task.id}`
                }
            }).catch(() => {});

            return new SuccessfulBody({
                task_id: task.id,
                status: task.status,
                query_url: `/v1/generations/tasks/${task.id}`
            });
        }
    },
    get: {
        "/generations/tasks/:task_id": async (request: Request) => {
            const task = await mediaTaskManager.getPublicTask(request.params.task_id);
            if (!task) {
                return new Response({ code: 404, message: "Task not found", data: null }, { statusCode: 404 });
            }
            return new SuccessfulBody(task);
        },
        "/generations/media/:folder/:filename": async (request: Request) => {
            const file = await mediaTaskManager.getMediaFile(request.params.folder, request.params.filename);
            if (!file) {
                return new Response({ code: 404, message: "Media file not found", data: null }, { statusCode: 404 });
            }
            return new Response(fs.createReadStream(file.path), {
                type: file.mime_type,
                size: file.size,
                headers: {
                    "Content-Disposition": `inline; filename="${request.params.filename.replace(/"/g, "")}"`
                }
            });
        }
    }
};
