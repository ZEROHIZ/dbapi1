/**
 * @file extension.ts
 * @description 浏览器扩展桥接路由（/_ext/*），供 doubao-bridge Chrome 插件执行长轮询领取请求、回传响应头/SSE 分片/完成/错误状态以及查询在线插件列表。
 */

import Response from "@/lib/response/Response.ts";
import { doubaoExtensionBridge } from "@/doubao/extension-bridge.ts";
import { getProtocolWarmupStats } from "@/doubao/client.ts";

export default {
    prefix: "/_ext",
    get: {
        "/status": async () => {
            return new Response({
                ok: true,
                clients: doubaoExtensionBridge.getStatus(),
                protocolWarmups: getProtocolWarmupStats(),
            });
        },
    },
    post: {
        "/poll": async (req: any) => {
            const result = await doubaoExtensionBridge.poll(req.body || {});
            return new Response({ ok: true, job: result.job });
        },
        "/meta": async (req: any) => {
            doubaoExtensionBridge.handleMeta(req.body || {});
            return new Response({ ok: true });
        },
        "/chunk": async (req: any) => {
            doubaoExtensionBridge.handleChunk(req.body || {});
            return new Response({ ok: true });
        },
        "/done": async (req: any) => {
            doubaoExtensionBridge.handleDone(req.body || {});
            return new Response({ ok: true });
        },
        "/error": async (req: any) => {
            doubaoExtensionBridge.handleError(req.body || {});
            return new Response({ ok: true });
        },
    },
};

