/**
 * @file music.ts
 * @description 音乐生成路由，通过 route-executor 统一鉴权、账号池调度与日志落盘，支持抖音妙响与豆包音乐生成。
 */

import _ from "lodash";

import Request from "@/lib/request/Request.ts";
import Response from "@/lib/response/Response.ts";
import music from "@/api/controllers/music.ts";
import miaoxiangmusic from "@/api/controllers/miaoxiangmusic.ts";
import AccountManager from "@/lib/account-manager.ts";
import requestLogger from "@/lib/request-logger.ts";
import { attachStreamLifecycle, executeWithAccountRetry, resolveRouteAuth } from "@/lib/route-executor.ts";

function isMiaoxiangModel(model?: string, accountId?: string): boolean {
    if (!model) return false;
    const resolved = AccountManager.getMappedModel(accountId || "", model) || model;
    if (resolved === "doubao-music" || resolved === "default") return false;
    if (resolved.includes("miaoxiang")) return true;
    const normalized = resolved.trim().toLowerCase().replace(/\s+/g, "");
    return miaoxiangmusic.MIAOXIANG_MODELS.some(m => m.modelName.toLowerCase().replace(/\s+/g, "") === normalized);
}

interface MusicCompletionRequestBody {
    model?: string;
    prompt: string;
    lyric?: string;
    theme?: string;
    mood?: string;
    genre?: string;
    gender?: string;
    generation_type?: string;
    stream?: boolean;
    auto_delete?: boolean;
}

export default {
    prefix: "/v1/music",

    post: {
        "/generations": async (request: Request) => {
            const requestStartTime = Date.now();
            request
                .validate("body.prompt", _.isString)
                .validate("body.model", (v) => _.isUndefined(v) || _.isString(v))
                .validate("body.lyric", (v) => _.isUndefined(v) || _.isString(v))
                .validate("body.theme", (v) => _.isUndefined(v) || _.isString(v))
                .validate("body.mood", (v) => _.isUndefined(v) || _.isString(v))
                .validate("body.genre", (v) => _.isUndefined(v) || _.isString(v))
                .validate("body.gender", (v) => _.isUndefined(v) || _.isString(v))
                .validate("body.generation_type", (v) => _.isUndefined(v) || _.isString(v))
                .validate("body.stream", (v) => _.isUndefined(v) || _.isBoolean(v))
                .validate("headers.authorization", _.isString);

            const auth = resolveRouteAuth(request.headers.authorization || "");
            if (!auth.ok) return auth.response;
            const { isPooled, account, matchedAccount } = auth;

            const body = request.body as MusicCompletionRequestBody;
            const model = body.model || "doubao-music";
            const autoDelete = _.isBoolean(body.auto_delete) ? body.auto_delete : true;
            const useMiaoxiang = isMiaoxiangModel(model);
            const targetController = useMiaoxiang ? miaoxiangmusic : music;

            const requestParams = {
                model,
                prompt: body.prompt,
                lyric: body.lyric,
                theme: body.theme,
                mood: body.mood,
                genre: body.genre,
                gender: body.gender,
                generation_type: body.generation_type
            };

            return executeWithAccountRetry({
                requestType: "music",
                routeModel: model,
                isPooled,
                initialAccount: account,
                matchedAccount,
                action: "generate_music",
                logModel: model || "doubao-music",
                requestData: requestParams,
                requestStartTime,
                defaultErrorMessage: "音乐生成失败",
                run: async ({ account: activeAcc, releaseAccount, markStreamLogged }) => {
                    const resolvedModel = AccountManager.getMappedModel(activeAcc?.id || "", model);
                    const activeController = isMiaoxiangModel(resolvedModel, activeAcc?.id) ? miaoxiangmusic : targetController;
                    const resolvedRequestParams = {
                        ...requestParams,
                        model: resolvedModel
                    };

                    if (body.stream) {
                        const startTime = Date.now();
                        const s = await activeController.createMusicCompletionStream(resolvedRequestParams, activeAcc, undefined, 0, autoDelete);
                        attachStreamLifecycle({
                            stream: s,
                            tokenToRelease: isPooled ? activeAcc?.token : matchedAccount?.token,
                            action: "generate_music",
                            model: model || "doubao-music",
                            account: activeAcc,
                            matchedAccount,
                            startTime,
                            requestData: requestParams,
                            completedSummary: "音乐流式生成完成",
                            failedSummary: "音乐流式生成失败",
                            getResponseData: (status) => status === "completed" ? "[流式音乐响应]" : "[流式音乐生成异常]",
                            onLogged: markStreamLogged,
                        });

                        return new Response(s, {
                            type: "text/event-stream",
                            headers: {
                                "Cache-Control": "no-cache, no-transform",
                                "Connection": "keep-alive",
                                "X-Accel-Buffering": "no"
                            }
                        });
                    }

                    const result = await activeController.createMusicCompletion(resolvedRequestParams, activeAcc, undefined, 0, autoDelete);
                    releaseAccount();

                    const targetAcc = activeAcc || matchedAccount;
                    if (targetAcc?.id) {
                        await AccountManager.updateAccountUsage(targetAcc.id, "music");
                    }

                    requestLogger.addLog({
                        action: "generate_music",
                        model: model || "doubao-music",
                        tokenSummary: targetAcc ? AccountManager.getAccountDisplayName(targetAcc.id) : "匿名 Token",
                        accountId: targetAcc?.id,
                        status: "completed",
                        progress: "100%",
                        statusCode: 200,
                        summary: "音乐结果已返回",
                        duration: Number(((Date.now() - requestStartTime) / 1000).toFixed(2)),
                        requestData: requestParams,
                        responseData: result
                    }).catch(() => {});

                    return result;
                },
            });
        }
    }
};
