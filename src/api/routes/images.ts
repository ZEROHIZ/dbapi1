/**
 * @file images.ts
 * @description 图像生成路由，处理文生图、图生图及多图融合的同步与流式生成，包含池化模型存在性校验、即梦生图、OpenAI 代理中转、失败重试及全流程请求日志落盘。
 */

import _ from 'lodash';
import axios from 'axios';
import Request from '@/lib/request/Request.ts';
import Response from '@/lib/response/Response.ts';
import SuccessfulBody from '@/lib/response/SuccessfulBody.ts';
import images from '@/api/controllers/images.ts';
import openaiProxy from '@/api/controllers/openai-proxy.ts';
import AccountManager from '@/lib/account-manager.ts';
import ModelManager from '@/lib/model-manager.ts';
import APIException from '@/lib/exceptions/APIException.ts';
import FailureBody from '@/lib/response/FailureBody.ts';
import mediaTaskManager from '@/lib/media-task-manager.ts';
import jimengImages from '@/jimeng/controllers/images.ts';
import JimengModelManager from '@/lib/jimeng-model-manager.ts';
import requestLogger from '@/lib/request-logger.ts';

// 将 size 解析并映射为标准比例
function parseSizeToRatio(size?: string): string | undefined {
    if (!size) return undefined;
    if (/^\d+:\d+$/.test(size)) {
        return size;
    }
    const match = size.match(/^(\d+)[xX](\d+)$/);
    if (match) {
        const width = parseInt(match[1], 10);
        const height = parseInt(match[2], 10);
        if (width > 0 && height > 0) {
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
    }
    return undefined;
}

// 下载图片并转换为 Base64 编码
async function getUrlAsBase64(url: string): Promise<string> {
    const response = await axios.get(url, { responseType: 'arraybuffer' });
    return Buffer.from(response.data).toString('base64');
}

// 定义图片生成请求体的类型（可选，增强类型提示）
interface ImageCompletionRequestBody {
    model: string;
    prompt: string;
    ratio?: string;
    style?: string;
    stream?: boolean;
    n?: number;
    size?: string;
    response_format?: string;
    auto_delete?: boolean;
}

export default {
    // 接口前缀
    prefix: '/v1/images',

    // POST请求路由
    post: {
        /**
         * 文生图生成接口
         * 路径：/v1/images/generations
         * 请求体：{model, prompt, ratio, style, stream}
         */
        '/generations': async (request: Request) => {
            const requestStartTime = Date.now();
            if (request.body?.model === "async-task-query") {
                request.validate('headers.authorization', _.isString);
                const taskId = request.body.task_id || request.body.prompt;
                if (!_.isString(taskId) || !taskId.trim()) {
                    return new Response({ 
                        code: 400, 
                        message: "task_id or prompt is required for model 'async-task-query'. Please ensure the initial request was successful and returned a valid task_id.", 
                        data: null 
                    }, { statusCode: 400 });
                }
                const task = await mediaTaskManager.getPublicTask(taskId.trim());
                if (!task) {
                    return new Response({ code: 404, message: "Task not found", data: null }, { statusCode: 404 });
                }
                return new SuccessfulBody(task);
            }

            // 处理 opendoubao 兼容模式
            const originalModel = request.body?.model;
            const isOpenDoubao = originalModel === 'opendoubao';
            let opendoubaoFormat = 'url';
            if (isOpenDoubao) {
                // 读取全局设置中配置的内部生图模型，未配置则默认 doubao-image
                const targetModel = AccountManager.getSettings().opendoubaoModel || 'doubao-image';
                request.body.model = targetModel;
                request.body.stream = false; // 强制非流式响应
                
                if (request.body.size) {
                    const mappedRatio = parseSizeToRatio(request.body.size);
                    if (mappedRatio) {
                        request.body.ratio = mappedRatio;
                    }
                    delete request.body.size; // 清理原有的 size 键，防止干扰后续的 size || ratio 解构
                }
                
                if (request.body.response_format) {
                    opendoubaoFormat = request.body.response_format;
                }
            }

            // 1. 扩展参数校验：image为可选字符串（URL/Base64）
            request
                .validate('body.model', _.isString)
                .validate('body.prompt', _.isString)
                .validate('body.ratio', (v) => _.isUndefined(v) || _.isString(v))
                .validate('body.style', (v) => _.isUndefined(v) || _.isString(v))
                .validate('body.stream', (v) => _.isUndefined(v) || _.isBoolean(v))
                .validate('headers.authorization', _.isString)
                .validate('body.image', (v) => _.isUndefined(v) || _.isString(v) || (_.isArray(v) && v.every(_.isString))); // 参考图为可选字符串或字符串数组

            // 2. 处理Token
            const authHeader = request.headers.authorization || "";
            let account: any;
            let isPooled = false;

            if (authHeader.includes("pooled") || authHeader.length < 20) {
                isPooled = true;
            } else {
                const tokens = images.tokenSplit(authHeader);
                account = _.sample(tokens) || "";
                if (!account) {
                    throw new Error('无效的Authorization Token');
                }
            }

            // 3. 解构参数：新增image字段
            const {
                model,
                prompt,
                ratio, // Keep ratio for backward compatibility if not using size
                style,
                stream,
                image: referenceImage,
                n, // Added
                size, // Added
                response_format, // Added
                auto_delete // Added
            } = request.body as ImageCompletionRequestBody & { image?: string | string[] };

            const autoDelete = _.isBoolean(auto_delete) ? auto_delete : true; // Determine autoDelete value
            let assistantId = model && /^[a-z0-9]{24,}$/.test(model) ? model : undefined;
            if (!assistantId && account) {
                const mapped = AccountManager.getMappedModel(account.id, model);
                if (mapped && /^[a-z0-9]{24,}$/.test(mapped)) {
                    assistantId = mapped;
                }
            }

            // 5. 组装参数：传递参考图 (This block is now partially redundant due to direct passing in createImageCompletion calls)
            const imageParams = {
                model,
                prompt,
                ratio: size || ratio || "1:1", // Prioritize size, then ratio, then default
                style: style || "auto", // Prioritize style, then default
                referenceImage,
                n,
                response_format
            };

            let matchedAccount: any = null;
            if (!isPooled && typeof account === 'string') {
                matchedAccount = AccountManager.getAccountByToken(account);
                if (matchedAccount) {
                    account = matchedAccount;
                }
            }

            const isJimeng = JimengModelManager.getEnabledModels().some(m => m.id === model) || 
                             (model && model.startsWith('jimeng-')) || 
                             model === 'nanobanana' || 
                             model === 'nanobananapro';

            if (isPooled && !isJimeng && !assistantId && model) {
                const modelConfig = ModelManager.getModelConfig(model);
                if (!modelConfig || !modelConfig.enabled) {
                    const duration = Number(((Date.now() - requestStartTime) / 1000).toFixed(2));
                    requestLogger.addLog({
                        action: 'generate_image',
                        model: model || 'doubao-image',
                        tokenSummary: '未分配渠道',
                        status: 'failed',
                        progress: '100%',
                        statusCode: 404,
                        summary: `模型 '${model}' 不存在或未启用，请检查模型管理配置。`,
                        duration,
                        requestData: { model, prompt, ratio: size || ratio, style, referenceImage },
                        responseData: { error: `模型 '${model}' 不存在或未启用` }
                    }).catch(() => {});
                    return new Response({ code: 404, msg: `模型 '${model}' 不存在或未启用，请检查模型管理配置。` }, { statusCode: 404 });
                }
            }

            if (isJimeng) {
                let targetAccount = account;
                if (isPooled) {
                    targetAccount = await AccountManager.acquireToken('jimeng', model);
                } else if (matchedAccount) {
                    AccountManager.lockAccount(matchedAccount, 'jimeng');
                }
                
                try {
                    const finalRatio = size || ratio || "1:1";
                    let resultImageUrls: string[] = [];
                    
                    if (referenceImage) {
                        const imagesList = Array.isArray(referenceImage) ? referenceImage : [referenceImage];
                        resultImageUrls = await jimengImages.generateImageComposition(
                            model,
                            prompt,
                            imagesList,
                            {
                                ratio: finalRatio,
                                sampleStrength: 0.5,
                                negativePrompt: "",
                                intelligentRatio: false
                            },
                            targetAccount.token
                        );
                    } else {
                        resultImageUrls = await jimengImages.generateImages(
                            model,
                            prompt,
                            {
                                ratio: finalRatio,
                                sampleStrength: 0.5,
                                negativePrompt: "",
                                intelligentRatio: false
                            },
                            targetAccount.token
                        );
                    }
                    
                    await AccountManager.updateAccountUsage(targetAccount.id, 'image');
                    
                    if (isPooled) AccountManager.releaseToken(targetAccount.token);
                    else if (matchedAccount) AccountManager.releaseToken(matchedAccount.token);
                    
                    const data = [];
                    if (response_format === 'b64_json' || opendoubaoFormat === 'b64_json') {
                        for (const url of resultImageUrls) {
                            const b64 = await getUrlAsBase64(url);
                            data.push({ b64_json: b64, revised_prompt: prompt });
                        }
                    } else {
                        for (const url of resultImageUrls) {
                            data.push({ url, revised_prompt: prompt });
                        }
                    }
                    
                    const duration = Number(((Date.now() - requestStartTime) / 1000).toFixed(2));
                    const tokenSummary = targetAccount ? AccountManager.getAccountDisplayName(targetAccount.id) : '即梦渠道';
                    requestLogger.addLog({
                        action: 'generate_image',
                        model: model || 'jimeng',
                        tokenSummary,
                        accountId: targetAccount?.id,
                        status: 'completed',
                        progress: '100%',
                        statusCode: 200,
                        summary: '即梦图片生成完成',
                        duration,
                        requestData: { model, prompt, ratio: finalRatio, response_format },
                        responseData: { created: Math.floor(Date.now() / 1000), count: data.length }
                    }).catch(() => {});

                    return {
                        created: Math.floor(Date.now() / 1000),
                        data: data
                    };
                } catch (err: any) {
                    if (isPooled && targetAccount) AccountManager.releaseToken(targetAccount.token);
                    else if (matchedAccount) AccountManager.releaseToken(matchedAccount.token);

                    const duration = Number(((Date.now() - requestStartTime) / 1000).toFixed(2));
                    const tokenSummary = targetAccount ? AccountManager.getAccountDisplayName(targetAccount.id) : '即梦渠道';
                    const statusCode = err?.httpStatusCode || err?.statusCode || err?.status || 500;
                    const errorMsg = err?.message || '即梦生图失败';

                    requestLogger.addLog({
                        action: 'generate_image',
                        model: model || 'jimeng',
                        tokenSummary,
                        accountId: targetAccount?.id,
                        status: 'failed',
                        progress: '100%',
                        statusCode: typeof statusCode === 'number' && statusCode >= 100 && statusCode < 600 ? statusCode : 500,
                        summary: errorMsg,
                        duration,
                        requestData: { model, prompt, ratio: size || ratio, response_format },
                        responseData: { error: errorMsg, stack: err?.stack }
                    }).catch(() => {});

                    if (err instanceof APIException) {
                        return new Response(new FailureBody(err), { statusCode: err.httpStatusCode });
                    }
                    throw err;
                }
            }

            const maxRetries = 3;
            let attempt = 0;
            let lastError: any;
            let streamLogged = false;

            while (attempt < maxRetries) {
                attempt++;
                try {
                    if (isPooled) {
                        account = await AccountManager.acquireToken('image', model);
                    } else if (matchedAccount) {
                        AccountManager.lockAccount(matchedAccount, 'image');
                    }
                    if (account && account.type === 'openai') {
                        const result = await openaiProxy.proxyImage(request.body, account);
                        if (isPooled) AccountManager.releaseToken(account.token);
                        else if (matchedAccount) AccountManager.releaseToken(matchedAccount.token);

                        const duration = Number(((Date.now() - requestStartTime) / 1000).toFixed(2));
                        const targetAcc = account || matchedAccount;
                        const accountId = targetAcc?.id;
                        const tokenSummary = targetAcc ? AccountManager.getAccountDisplayName(targetAcc.id) : 'OpenAI 渠道';

                        requestLogger.addLog({
                            action: 'generate_image',
                            model: model || 'openai',
                            tokenSummary,
                            accountId,
                            status: 'completed',
                            progress: '100%',
                            statusCode: 200,
                            summary: '图片生成完成 (OpenAI)',
                            duration,
                            requestData: { model, prompt, ratio: size || ratio, style, referenceImage },
                            responseData: result
                        }).catch(() => {});

                        return result;
                    }

                    if (stream) {
                        const startTime = Date.now();
                        const s = await images.createImageCompletionStream({
                            model,
                            prompt,
                            ratio: size || ratio, // 不设默认值，由 controller 根据参考图尺寸决定
                            style: style || "auto",
                            referenceImage
                        }, account, assistantId, 0, autoDelete);
                        const token = isPooled ? account.token : matchedAccount?.token;
                        let released = false;
                        let logged = false;

                        const handleFinish = (status: "completed" | "failed") => {
                            if (!logged) {
                                logged = true;
                                streamLogged = true;
                                const duration = Number(((Date.now() - startTime) / 1000).toFixed(2));
                                const targetAcc = account || matchedAccount;
                                const accountId = targetAcc?.id;
                                const tokenSummary = targetAcc ? AccountManager.getAccountDisplayName(targetAcc.id) : '匿名 Token';

                                requestLogger.addLog({
                                    action: 'generate_image',
                                    model: model || 'doubao-image',
                                    tokenSummary,
                                    accountId,
                                    status,
                                    progress: '100%',
                                    statusCode: status === 'completed' ? 200 : 500,
                                    summary: status === 'completed' ? '图片流式生成完成' : '图片流式生成失败',
                                    duration,
                                    requestData: { model, prompt, ratio: size || ratio, style, referenceImage },
                                    responseData: status === 'completed' ? '[流式图片响应]' : '[流式图片生成异常]'
                                }).catch(() => {});
                            }

                            if (!released && token) {
                                released = true;
                                AccountManager.releaseToken(token);
                            }
                        };

                        s.on('end', () => handleFinish('completed'));
                        s.on('error', () => handleFinish('failed'));
                        s.on('close', () => handleFinish('completed'));

                        return new Response(s, {
                            type: "text/event-stream",
                            headers: {
                                "Cache-Control": "no-cache, no-transform",
                                "Connection": "keep-alive",
                                "X-Accel-Buffering": "no"
                            }
                        });
                    } else {
                        const result = await images.createImageCompletion({
                            model,
                            prompt,
                            ratio: size || ratio, // 不设默认值，由 controller 根据参考图尺寸决定
                            style: style || "auto",
                            referenceImage
                        }, account, assistantId, 0, autoDelete);
                        if (isPooled) AccountManager.releaseToken(account.token);
                        else if (matchedAccount) AccountManager.releaseToken(matchedAccount.token);

                        if (isOpenDoubao) {
                            // 格式化输出为 OpenAI 标准格式
                            const imageUrls = result.choices?.[0]?.message?.images || [];
                            const data = [];
                            if (opendoubaoFormat === 'b64_json') {
                                for (const url of imageUrls) {
                                    try {
                                        const b64 = await getUrlAsBase64(url);
                                        data.push({ b64_json: b64 });
                                    } catch (err: any) {
                                        const l = require('@/lib/logger.ts').default;
                                        l.error(`[API] 转换图片为 Base64 失败: ${err.message}`);
                                        data.push({ url }); // 转换失败则回退为 url
                                    }
                                }
                            } else {
                                for (const url of imageUrls) {
                                    data.push({ url });
                                }
                            }
                            const resObj = {
                                created: result.created || Math.floor(Date.now() / 1000),
                                data: data
                            };

                            const targetAcc = account || matchedAccount;
                            const accountId = targetAcc?.id;
                            const tokenSummary = targetAcc ? AccountManager.getAccountDisplayName(targetAcc.id) : '匿名 Token';
                            requestLogger.addLog({
                                action: 'generate_image',
                                model: originalModel || model || 'opendoubao',
                                tokenSummary,
                                accountId,
                                status: 'completed',
                                progress: '100%',
                                statusCode: 200,
                                summary: 'OpenDoubao 图片结果已返回',
                                duration: Number(((Date.now() - requestStartTime) / 1000).toFixed(2)),
                                requestData: { model: originalModel, prompt, ratio: size || ratio, response_format },
                                responseData: resObj
                            }).catch(() => {});

                            return resObj;
                        }

                        const targetAcc = account || matchedAccount;
                        const accountId = targetAcc?.id;
                        const tokenSummary = targetAcc ? AccountManager.getAccountDisplayName(targetAcc.id) : '匿名 Token';

                        requestLogger.addLog({
                            action: 'generate_image',
                            model: model || 'doubao-image',
                            tokenSummary,
                            accountId,
                            status: 'completed',
                            progress: '100%',
                            statusCode: 200,
                            summary: '图片结果已返回',
                            duration: Number(((Date.now() - requestStartTime) / 1000).toFixed(2)),
                            requestData: { model, prompt, ratio: size || ratio, style, referenceImage },
                            responseData: result
                        }).catch(() => {});

                        return result;
                    }
                } catch (err: any) {
                    lastError = err;
                    let policyAction = 'error';
                    const statusCode = err.errcode || err.status || err.statusCode || err.response?.status;
                    
                    if (isPooled && account) {
                        if (statusCode) {
                            policyAction = AccountManager.applyResponsePolicy(account.id, statusCode);
                        }
                        AccountManager.releaseToken(account.token);
                    } else if (matchedAccount) {
                        AccountManager.releaseToken(matchedAccount.token);
                    }

                    if (err.message && err.message.includes('RETRY_GENERATION_EMPTY')) {
                        policyAction = 'retry';
                    }

                    if (err.message && (err.message.includes('RETRY_GENERATION_LIMIT') || err.message.includes('生成次数已经达到上限'))) {
                        policyAction = 'retry';
                        const targetAccount = isPooled ? account : matchedAccount;
                        if (targetAccount) {
                            targetAccount.usageImage = targetAccount.limitImage > 0 ? targetAccount.limitImage : 99999;
                            await AccountManager.saveAccounts();
                            const l = require('@/lib/logger.ts').default;
                            l.warn(`[API] 账号 [${targetAccount.name}] 达到图片生成次数上限，已更新用量并保存`);
                        }
                    }

                    if (policyAction === 'retry' && attempt < maxRetries) {
                        const l = require('@/lib/logger.ts').default;
                        l.warn(`[API] 策略触发重图试 (第 ${attempt}/${maxRetries} 次): ${statusCode || err.message}`);
                        continue;
                    }
                    break;
                }
            }

            const duration = Number(((Date.now() - requestStartTime) / 1000).toFixed(2));
            const targetAcc = account || matchedAccount;
            const accountId = targetAcc?.id;
            const tokenSummary = targetAcc ? AccountManager.getAccountDisplayName(targetAcc.id) : (isPooled ? '账号池' : '匿名 Token');
            const statusCode = lastError?.httpStatusCode || lastError?.errcode || lastError?.status || lastError?.statusCode || 500;
            const errorMsg = lastError?.message || '图片生成失败';

            if (!streamLogged) {
                requestLogger.addLog({
                    action: 'generate_image',
                    model: model || 'doubao-image',
                    tokenSummary,
                    accountId,
                    status: 'failed',
                    progress: '100%',
                    statusCode: typeof statusCode === 'number' && statusCode >= 100 && statusCode < 600 ? statusCode : 500,
                    summary: errorMsg,
                    duration,
                    requestData: { model, prompt, ratio: size || ratio, style, referenceImage },
                    responseData: { error: errorMsg, stack: lastError?.stack }
                }).catch(() => {});
            }

            if (lastError instanceof APIException) {
                return new Response(new FailureBody(lastError), { statusCode: lastError.httpStatusCode });
            }
            throw lastError;
        },
        '/compositions': async (request: Request) => {
            const compStartTime = Date.now();
            request
                .validate('body.model', _.isString)
                .validate('body.prompt', _.isString)
                .validate('body.images', _.isArray)
                .validate('headers.authorization', _.isString);
                
            const authHeader = request.headers.authorization || "";
            let account: any;
            let isPooled = false;

            if (authHeader.includes("pooled") || authHeader.length < 20) {
                isPooled = true;
            } else {
                const tokens = images.tokenSplit(authHeader);
                account = _.sample(tokens) || "";
                if (!account) {
                    throw new Error('无效的Authorization Token');
                }
            }

            const {
                model,
                prompt,
                images: compositionsImages,
                ratio = "1:1",
                resolution = "2k",
                sampleStrength = 0.5,
                negativePrompt = "",
                intelligentRatio = false,
                response_format = "url"
            } = request.body;

            let matchedAccount: any = null;
            if (!isPooled && typeof account === 'string') {
                matchedAccount = AccountManager.getAccountByToken(account);
                if (matchedAccount) {
                    account = matchedAccount;
                }
            }

            if (isPooled) {
                account = await AccountManager.acquireToken('jimeng', model);
            } else if (matchedAccount) {
                AccountManager.lockAccount(matchedAccount, 'jimeng');
            }

            try {
                const resultImageUrls = await jimengImages.generateImageComposition(
                    model,
                    prompt,
                    compositionsImages,
                    {
                        ratio,
                        resolution,
                        sampleStrength,
                        negativePrompt,
                        intelligentRatio
                    },
                    account.token
                );

                await AccountManager.updateAccountUsage(account.id, 'image');

                if (isPooled) AccountManager.releaseToken(account.token);
                else if (matchedAccount) AccountManager.releaseToken(matchedAccount.token);

                const data = [];
                if (response_format === 'b64_json') {
                    for (const url of resultImageUrls) {
                        const b64 = await getUrlAsBase64(url);
                        data.push({ b64_json: b64, revised_prompt: prompt });
                    }
                } else {
                    for (const url of resultImageUrls) {
                        data.push({ url, revised_prompt: prompt });
                    }
                }

                const duration = Number(((Date.now() - compStartTime) / 1000).toFixed(2));
                const targetAcc = account || matchedAccount;
                const accountId = targetAcc?.id;
                const tokenSummary = targetAcc ? AccountManager.getAccountDisplayName(targetAcc.id) : '即梦渠道';

                requestLogger.addLog({
                    action: 'generate_image',
                    model: model || 'jimeng',
                    tokenSummary,
                    accountId,
                    status: 'completed',
                    progress: '100%',
                    statusCode: 200,
                    summary: '多图融合图片已生成',
                    duration,
                    requestData: { model, prompt, images: compositionsImages, ratio, resolution },
                    responseData: { created: Math.floor(Date.now() / 1000), count: data.length }
                }).catch(() => {});

                return {
                    created: Math.floor(Date.now() / 1000),
                    data: data
                };
            } catch (err: any) {
                if (isPooled && account) AccountManager.releaseToken(account.token);
                else if (matchedAccount) AccountManager.releaseToken(matchedAccount.token);

                const duration = Number(((Date.now() - compStartTime) / 1000).toFixed(2));
                const targetAcc = account || matchedAccount;
                const accountId = targetAcc?.id;
                const tokenSummary = targetAcc ? AccountManager.getAccountDisplayName(targetAcc.id) : '即梦渠道';
                const statusCode = err?.httpStatusCode || err?.statusCode || err?.status || 500;
                const errorMsg = err?.message || '多图融合生成失败';

                requestLogger.addLog({
                    action: 'generate_image',
                    model: model || 'jimeng',
                    tokenSummary,
                    accountId,
                    status: 'failed',
                    progress: '100%',
                    statusCode: typeof statusCode === 'number' && statusCode >= 100 && statusCode < 600 ? statusCode : 500,
                    summary: errorMsg,
                    duration,
                    requestData: { model, prompt, images: compositionsImages, ratio, resolution },
                    responseData: { error: errorMsg, stack: err?.stack }
                }).catch(() => {});

                if (err instanceof APIException) {
                    return new Response(new FailureBody(err), { statusCode: err.httpStatusCode });
                }
                throw err;
            }
        }
    }
};
