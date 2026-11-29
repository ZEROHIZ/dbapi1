/**
 * @file video.ts
 * @description 视频生成路由，通过 route-executor 统一鉴权、账号池调度与日志落盘，支持豆包视频、即梦视频、OpenAI 代理及风控安全拦截。
 */

import _ from 'lodash';

import Request from '@/lib/request/Request.ts';
import Response from '@/lib/response/Response.ts';
import video from '@/api/controllers/video.ts';
import openaiProxy from '@/api/controllers/openai-proxy.ts';
import AccountManager from '@/lib/account-manager.ts';
import APIException from '@/lib/exceptions/APIException.ts';
import FailureBody from '@/lib/response/FailureBody.ts';
import EX from '@/lib/consts/exceptions.ts';
import jimengVideos from '@/jimeng/controllers/videos.ts';
import JimengModelManager from '@/lib/jimeng-model-manager.ts';
import util from '@/lib/util.ts';
import requestLogger from '@/lib/request-logger.ts';
import { attachStreamLifecycle, executeWithAccountRetry, resolveRouteAuth } from '@/lib/route-executor.ts';


interface VideoCompletionRequestBody {
    prompt: string;
    ratio?: string;
    model: string;
    image?: string | string[];
    stream: boolean;
    auto_delete?: boolean;
    duration: number;
}

export default {
    prefix: '/v1/video',

    post: {
        /**
         * 视频生成接口
         * 路径：/v1/video/generations
         */
        '/generations': async (request: Request) => {
            const requestStartTime = Date.now();
            request
                .validate('body.prompt', _.isString)
                .validate('body.ratio', (v) => _.isUndefined(v) || _.isString(v))
                .validate('body.model', _.isString)
                .validate('body.duration', _.isNumber)
                .validate('body.image', (v) => _.isUndefined(v) || _.isString(v) || (_.isArray(v) && v.every(_.isString)))
                .validate('body.stream', _.isBoolean)
                .validate('headers.authorization', _.isString);

            const auth = resolveRouteAuth(request.headers.authorization || "");
            if (!auth.ok) return auth.response;
            const { isPooled, matchedAccount } = auth;
            let account = auth.account;

            const {
                prompt,
                ratio,
                model,
                stream,
                image,
                auto_delete,
                duration
            } = request.body as VideoCompletionRequestBody;
            const autoDelete = _.isBoolean(auto_delete) ? auto_delete : false;

            const routeModel = (model === "sdmini" || model === "sdfast") ? "doubao-video" : model;

            let assistantId = routeModel && /^[a-z0-9]{24,}$/.test(routeModel) ? routeModel : undefined;
            if (!assistantId && account) {
                const mapped = AccountManager.getMappedModel(account.id, routeModel);
                if (mapped && /^[a-z0-9]{24,}$/.test(mapped)) {
                    assistantId = mapped;
                }
            }

            const videoParams = {
                prompt,
                ratio: ratio || "16:9",
                model,
                image,
                duration
            };

            const globalMappedModel = AccountManager.getMappedModel(matchedAccount?.id || "", model || "");
            const isJimeng = JimengModelManager.getEnabledModels().some(m => m.id === model || m.id === globalMappedModel) || 
                             (model && model.startsWith('jimeng-')) || 
                             (model && model.startsWith('jimeng-video-')) ||
                             (globalMappedModel && globalMappedModel.startsWith('jimeng-')) ||
                             (globalMappedModel && globalMappedModel.startsWith('jimeng-video-'));

            if (isJimeng) {
                let targetAccount = account;
                if (isPooled) {
                    targetAccount = await AccountManager.acquireToken('jimeng' as any, model);
                } else if (matchedAccount) {
                    AccountManager.lockAccount(matchedAccount, 'jimeng' as any);
                }
                
                try {
                    const resolvedJimengModel = AccountManager.getMappedModel(targetAccount?.id || "", model || "");
                    const filePaths = Array.isArray(image) ? image : (image ? [image] : []);
                    const generatedVideoUrl = await jimengVideos.generateVideo(
                        resolvedJimengModel || model || "",
                        prompt,
                        {
                            ratio: ratio || "1:1",
                            resolution: "720p",
                            duration: 5,
                            filePaths,
                            files: request.files,
                            httpRequest: request,
                            functionMode: request.body.functionMode || "first_last_frames"
                        },
                        targetAccount.token
                    );
                    
                    await AccountManager.updateAccountUsage(targetAccount.id, 'video');
                    
                    if (isPooled) AccountManager.releaseToken(targetAccount.token);
                    else if (matchedAccount) AccountManager.releaseToken(matchedAccount.token);
                    
                    const durationSec = Number(((Date.now() - requestStartTime) / 1000).toFixed(2));
                    const tokenSummary = targetAccount ? AccountManager.getAccountDisplayName(targetAccount.id) : '即梦视频渠道';
                    requestLogger.addLog({
                        action: 'generate_video',
                        model: model || 'jimeng',
                        tokenSummary,
                        accountId: targetAccount?.id,
                        status: 'completed',
                        progress: '100%',
                        statusCode: 200,
                        summary: '即梦视频生成完成',
                        duration: durationSec,
                        requestData: { model, prompt, ratio: request.body.ratio, duration: request.body.duration },
                        responseData: { url: generatedVideoUrl }
                    }).catch(() => {});

                    const response_format = request.body.response_format || "url";
                    if (response_format === "b64_json") {
                        const videoBase64 = await util.fetchFileBASE64(generatedVideoUrl);
                        return {
                            created: util.unixTimestamp(),
                            data: [{
                                b64_json: videoBase64,
                                revised_prompt: prompt
                            }]
                        };
                    } else {
                        return {
                            created: util.unixTimestamp(),
                            data: [{
                                url: generatedVideoUrl,
                                revised_prompt: prompt
                            }]
                        };
                    }
                } catch (err: any) {
                    if (isPooled && targetAccount) AccountManager.releaseToken(targetAccount.token);
                    else if (matchedAccount) AccountManager.releaseToken(matchedAccount.token);

                    const durationSec = Number(((Date.now() - requestStartTime) / 1000).toFixed(2));
                    const tokenSummary = targetAccount ? AccountManager.getAccountDisplayName(targetAccount.id) : '即梦视频渠道';
                    const statusCode = err?.httpStatusCode || err?.statusCode || err?.status || 500;
                    const errorMsg = err?.message || '即梦视频生成失败';

                    requestLogger.addLog({
                        action: 'generate_video',
                        model: model || 'jimeng',
                        tokenSummary,
                        accountId: targetAccount?.id,
                        status: 'failed',
                        progress: '100%',
                        statusCode: typeof statusCode === 'number' && statusCode >= 100 && statusCode < 600 ? statusCode : 500,
                        summary: errorMsg,
                        duration: durationSec,
                        requestData: { model, prompt, ratio: request.body.ratio, duration: request.body.duration },
                        responseData: { error: errorMsg, stack: err?.stack }
                    }).catch(() => {});

                    if (err instanceof APIException) {
                        return new Response(new FailureBody(err), { statusCode: err.httpStatusCode });
                    }
                    throw err;
                }
            }

            return executeWithAccountRetry({
                requestType: 'video',
                routeModel,
                isPooled,
                initialAccount: account,
                matchedAccount,
                action: 'generate_video',
                logModel: model || 'doubao-video',
                requestData: videoParams,
                requestStartTime,
                defaultErrorMessage: '视频生成失败',
                run: async ({ account: activeAcc, releaseAccount, markStreamLogged }) => {
                    try {
                        if (activeAcc && activeAcc.type === 'openai') {
                            const result = await openaiProxy.proxyVideo(request.body, activeAcc);
                            releaseAccount();

                            const durationSec = Number(((Date.now() - requestStartTime) / 1000).toFixed(2));
                            const targetAcc = activeAcc || matchedAccount;
                            requestLogger.addLog({
                                action: 'generate_video',
                                model: model || 'openai',
                                tokenSummary: targetAcc ? AccountManager.getAccountDisplayName(targetAcc.id) : 'OpenAI 渠道',
                                accountId: targetAcc?.id,
                                status: 'completed',
                                progress: '100%',
                                statusCode: 200,
                                summary: '视频生成完成 (OpenAI)',
                                duration: durationSec,
                                requestData: videoParams,
                                responseData: result
                            }).catch(() => {});

                            return result;
                        }

                        const resolvedVideoParams = {
                            ...videoParams,
                            model: AccountManager.getMappedModel(activeAcc?.id || "", model || "")
                        };

                        if (stream) {
                            const startTime = Date.now();
                            const s = await video.createVideoCompletionStream(resolvedVideoParams, activeAcc, assistantId, 0, autoDelete);
                            attachStreamLifecycle({
                                stream: s,
                                tokenToRelease: isPooled ? activeAcc?.token : matchedAccount?.token,
                                action: 'generate_video',
                                model: model || 'doubao-video',
                                account: activeAcc,
                                matchedAccount,
                                startTime,
                                requestData: videoParams,
                                completedSummary: '视频流式生成完成',
                                failedSummary: '视频流式生成失败',
                                getResponseData: (status) => status === 'completed' ? '[流式视频响应]' : '[流式视频生成异常]',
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

                        const result = await video.createVideoCompletion(resolvedVideoParams, activeAcc, assistantId, 0, autoDelete);
                        releaseAccount();

                        const targetAcc = activeAcc || matchedAccount;
                        requestLogger.addLog({
                            action: 'generate_video',
                            model: model || 'doubao-video',
                            tokenSummary: targetAcc ? AccountManager.getAccountDisplayName(targetAcc.id) : '匿名 Token',
                            accountId: targetAcc?.id,
                            status: 'completed',
                            progress: '100%',
                            statusCode: 200,
                            summary: '视频结果已返回',
                            duration: Number(((Date.now() - requestStartTime) / 1000).toFixed(2)),
                            requestData: videoParams,
                            responseData: result
                        }).catch(() => {});

                        return result;
                    } catch (err: any) {
                        if (
                            !(err instanceof APIException) &&
                            err?.message &&
                            (
                                err.message.includes("侵权") ||
                                err.message.includes("违规") ||
                                err.message.includes("内容安全") ||
                                err.message.includes("肖像保护") ||
                                err.message.includes("版权限制") ||
                                err.message.includes("无法返回该内容")
                            )
                        ) {
                            throw new APIException(EX.API_REQUEST_FAILED, err.message);
                        }
                        throw err;
                    }
                },
            });
        }
    }
};
