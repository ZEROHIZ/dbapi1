/**
 * @file chat.ts
 * @description 对话生成路由 (Chat Completions)，通过 route-executor 统一鉴权、账号池调度与日志落盘，支持非流式/流式 SSE 对话生成及 OpenAI 代理转发。
 */

import _ from 'lodash';

import Request from '@/lib/request/Request.ts';
import Response from '@/lib/response/Response.ts';
import chat from '@/api/controllers/chat.ts';
import openaiProxy from '@/api/controllers/openai-proxy.ts';
import logger from '@/lib/logger.ts';
import AccountManager from '@/lib/account-manager.ts';
import ModelManager from '@/lib/model-manager.ts';
import requestLogger from '@/lib/request-logger.ts';
import { attachStreamLifecycle, executeWithAccountRetry, resolveRouteAuth } from '@/lib/route-executor.ts';


export default {

    prefix: '/v1/chat',

    post: {

        '/completions': async (request: Request) => {
            const requestStartTime = Date.now();
            request
                .validate('body.conversation_id', v => _.isUndefined(v) || _.isString(v))
                .validate('body.messages', _.isArray)
                .validate('headers.authorization', _.isString);

            const auth = resolveRouteAuth(request.headers.authorization || "");
            if (!auth.ok) return auth.response;
            const { isPooled, account, matchedAccount } = auth;

            const {model, conversation_id: convId, messages, stream, tools, auto_delete} = request.body;
            const autoDelete = _.isBoolean(auto_delete) ? auto_delete : true;

            // 如果是池化模式，提前验证模型是否存在，若不存在则立即返回错误，不进入排队
            if (isPooled && model) {
                const modelConfig = ModelManager.getModelConfig(model);
                if (!modelConfig) {
                    const duration = Number(((Date.now() - requestStartTime) / 1000).toFixed(2));
                    requestLogger.addLog({
                        action: 'chat_completion',
                        model: model || 'doubao',
                        tokenSummary: '未分配渠道',
                        status: 'failed',
                        progress: '100%',
                        statusCode: 404,
                        summary: `模型 '${model}' 不存在，请检查模型管理配置。`,
                        duration,
                        requestData: { model, messages, stream, tools },
                        responseData: { error: `模型 '${model}' 不存在` }
                    }).catch(() => {});
                    return new Response({ code: 404, msg: `模型 '${model}' 不存在，请检查模型管理配置。` }, { statusCode: 404 });
                }
            }

            // 解析 backendModel，如果模型有后端映射名，则用于实际API调用
            let resolvedBackendModel = model;
            if (model) {
                const modelConfig = ModelManager.getModelConfig(model);
                if (modelConfig && modelConfig.backendModel) {
                    resolvedBackendModel = modelConfig.backendModel;
                    logger.info(`[ModelRouter] 模型映射: ${model} -> ${resolvedBackendModel}`);
                }
            }

            let assistantId = resolvedBackendModel && /^[a-z0-9]{24,}$/.test(resolvedBackendModel) ? resolvedBackendModel : undefined;
            if (!assistantId && account) {
                const mapped = AccountManager.getMappedModel(account.id, resolvedBackendModel);
                if (mapped && /^[a-z0-9]{24,}$/.test(mapped)) {
                    assistantId = mapped;
                }
            }

            return executeWithAccountRetry({
                requestType: 'chat',
                routeModel: resolvedBackendModel,
                isPooled,
                initialAccount: account,
                matchedAccount,
                action: 'chat_completion',
                logModel: model || 'doubao',
                requestData: { model, messages, stream, tools },
                requestStartTime,
                defaultErrorMessage: '对话生成失败',
                run: async ({ account: activeAcc, releaseAccount, markStreamLogged }) => {
                    if (activeAcc && activeAcc.type === 'openai') {
                        const result = await openaiProxy.proxyChat(request.body, activeAcc);
                        releaseAccount();

                        const duration = Number(((Date.now() - requestStartTime) / 1000).toFixed(2));
                        const targetAcc = activeAcc || matchedAccount;
                        requestLogger.addLog({
                            action: 'chat_completion',
                            model: model || 'openai',
                            tokenSummary: targetAcc ? AccountManager.getAccountDisplayName(targetAcc.id) : 'OpenAI 渠道',
                            accountId: targetAcc?.id,
                            status: 'completed',
                            progress: '100%',
                            statusCode: 200,
                            summary: '对话生成完成 (OpenAI)',
                            duration,
                            requestData: { model, messages, stream, tools },
                            responseData: result
                        }).catch(() => {});

                        return result;
                    }

                    if (stream) {
                        const startTime = Date.now();
                        let streamContent = '';
                        const s = await chat.createCompletionStream(messages, activeAcc, assistantId, convId, 0, tools, autoDelete, model);
                        s.on('data', (chunk: any) => {
                            try {
                                streamContent += chunk.toString();
                            } catch {}
                        });

                        attachStreamLifecycle({
                            stream: s,
                            tokenToRelease: isPooled ? activeAcc?.token : matchedAccount?.token,
                            action: 'chat_completion',
                            model: model || 'doubao',
                            account: activeAcc,
                            matchedAccount,
                            startTime,
                            requestData: { model, messages, stream, tools },
                            completedSummary: '对话生成完成',
                            failedSummary: '对话生成失败',
                            getResponseData: (status) => streamContent || (status === 'completed' ? '[流式打字机响应]' : '[流式对话异常中断]'),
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

                    const startTime = Date.now();
                    const res = await chat.createCompletion(messages, activeAcc, assistantId, convId, 0, tools, autoDelete, model);
                    releaseAccount();

                    const duration = Number(((Date.now() - startTime) / 1000).toFixed(2));
                    const targetAcc = activeAcc || matchedAccount;
                    requestLogger.addLog({
                        action: 'chat_completion',
                        model: model || 'doubao',
                        tokenSummary: targetAcc ? AccountManager.getAccountDisplayName(targetAcc.id) : '匿名 Token',
                        accountId: targetAcc?.id,
                        status: 'completed',
                        progress: '100%',
                        statusCode: 200,
                        summary: '对话生成完成',
                        duration,
                        requestData: { model, messages, stream, tools },
                        responseData: res
                    }).catch(() => {});

                    return res;
                },
            });
        }

    }

}