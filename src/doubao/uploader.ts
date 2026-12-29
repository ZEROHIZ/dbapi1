/**
 * @file uploader.ts
 * @description 豆包 ImageX / TOS 公共文件与参考图上传模块，统一提供 URL 校验、STS 授权（走干净协议避免提前拉起浏览器）、AWS4 签名、图片尺寸嗅探及上传提交。
 */

import crypto from "crypto";
import path from "path";
import axios from "axios";
import mime from "mime";

import APIException from "@/lib/exceptions/APIException.ts";
import EX from "@/api/consts/exceptions.ts";
import logger from "@/lib/logger.ts";
import util from "@/lib/util.ts";
import {
    AccountContext,
    DOUBAO_FAKE_HEADERS,
    doubaoRequest,
    normalizeAccount,
} from "./client.ts";

const FILE_MAX_SIZE = 100 * 1024 * 1024;
const IMAGEX_REGION = "cn-north-1";
const IMAGEX_SERVICE = "imagex";

export function maskBase64InString(s: string): string {
    if (!s) return s;
    try {
        let t = s;
        t = t.replace(/data:[^;]+;base64,[A-Za-z0-9+/=]+/g, (m) => {
            return `data:...;base64,[OMITTED,len=${m.length}]`;
        });
        t = t.replace(/[A-Za-z0-9+/=]{500,}/g, (m) => `[[OMITTED_BASE64 len=${m.length}]]`);
        return t;
    } catch {
        return s;
    }
}

export function safeUrl(url: string) {
    if (util.isBASE64Data(url) || (util.isBASE64(url) && url.length > 300)) {
        return "[base64 data omitted]";
    }
    return url.length > 200 ? url.slice(0, 200) + "..." : url;
}

export async function checkFileUrl(fileUrl: string) {
    if (util.isBASE64Data(fileUrl)) return;

    try {
        const result = await axios.head(fileUrl, {
            timeout: 15000,
            validateStatus: () => true,
            headers: {
                "User-Agent": DOUBAO_FAKE_HEADERS["User-Agent"],
                Accept: "*/*",
            },
        });
        // 忽略 405 Method Not Allowed，部分字节 CDN 禁用 HEAD 请求
        if (result.status >= 400 && result.status !== 405) {
            throw new APIException(
                EX.API_FILE_URL_INVALID,
                `File ${safeUrl(fileUrl)} is not valid: [${result.status}] ${result.statusText}`
            );
        }
        if (result.headers && result.headers["content-length"]) {
            const fileSize = parseInt(result.headers["content-length"], 10);
            if (fileSize > FILE_MAX_SIZE) {
                throw new APIException(EX.API_FILE_EXECEEDS_SIZE, `File ${safeUrl(fileUrl)} is not valid`);
            }
        }
    } catch (err: any) {
        if (err instanceof APIException) throw err;
        logger.warn(`[checkFileUrl] HEAD request failed: ${err.message}, will try GET download anyway.`);
    }
}

function rfc3986Encode(str: string) {
    return encodeURIComponent(str).replace(/[!*'()]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

function sha256Hex(data: any) {
    return crypto.createHash("sha256").update(data).digest("hex");
}

function hmac(key: any, data: string) {
    return crypto.createHmac("sha256", key).update(data, "utf8").digest();
}

function amzDates(date = new Date()) {
    const pad = (n: number) => (n < 10 ? "0" + n : String(n));
    const yyyy = date.getUTCFullYear();
    const mm = pad(date.getUTCMonth() + 1);
    const dd = pad(date.getUTCDate());
    const HH = pad(date.getUTCHours());
    const MM = pad(date.getUTCMinutes());
    const SS = pad(date.getUTCSeconds());
    const dateStamp = `${yyyy}${mm}${dd}`;
    const amzDate = `${dateStamp}T${HH}${MM}${SS}Z`;
    return { amzDate, dateStamp };
}

function canonicalQuery(params: Record<string, string>) {
    return Object.keys(params)
        .sort()
        .map((k) => `${rfc3986Encode(k)}=${rfc3986Encode(params[k] ?? "")}`)
        .join("&");
}

function buildAuthorization(
    method: "GET" | "POST",
    host: string,
    reqPath: string,
    params: Record<string, string>,
    sessionToken: string,
    accessKey: string,
    secretKey: string,
    region = IMAGEX_REGION,
    service = IMAGEX_SERVICE,
    opts?: { payloadHash?: string; signContentSha256?: boolean }
) {
    const { amzDate, dateStamp } = amzDates();
    const canonicalQS = canonicalQuery(params);

    const headersMap: Record<string, string> = {
        host,
        "x-amz-date": amzDate,
    };
    if (sessionToken) headersMap["x-amz-security-token"] = sessionToken;
    const payloadHash = opts?.payloadHash ?? sha256Hex("");
    if (opts?.signContentSha256) headersMap["x-amz-content-sha256"] = payloadHash;

    const headerNames = Object.keys(headersMap).sort();
    const canonicalHeaders = headerNames.map((k) => `${k}:${headersMap[k]}\n`).join("");
    const signedHeaders = headerNames.join(";");

    const canonicalRequest = [method, reqPath, canonicalQS, canonicalHeaders, signedHeaders, payloadHash].join("\n");

    const algorithm = "AWS4-HMAC-SHA256";
    const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
    const stringToSign = [algorithm, amzDate, credentialScope, sha256Hex(canonicalRequest)].join("\n");

    const kDate = hmac("AWS4" + secretKey, dateStamp);
    const kRegion = hmac(kDate, region);
    const kService = hmac(kRegion, service);
    const kSigning = hmac(kService, "aws4_request");
    const signature = crypto
        .createHmac("sha256", kSigning as any)
        .update(stringToSign, "utf8")
        .digest("hex");
    const credential = `${accessKey}/${credentialScope}`;
    const authorization = `${algorithm} Credential=${credential}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    return { authorization, amzDate, payloadHash };
}

async function acquireUploadAuth(context: AccountContext, resourceType: number) {
    const data: any = await doubaoRequest(
        "post",
        "/alice/resource/prepare_upload",
        context,
        {
            data: { tenant_id: "5", scene_id: "5", resource_type: resourceType },
            headers: { "agw-js-conv": "str" },
            skipBrowserMode: true,
        },
        "UploadAuth"
    );
    logger.info(`[UploadAuth] serviceId=${data?.service_id}, upload_host=${data?.upload_host}`);
    if (!data || !data.upload_auth_token) {
        throw new APIException(EX.API_REQUEST_FAILED, "无法获取上传凭证");
    }
    return {
        serviceId: data.service_id as string,
        uploadHost: data.upload_host as string,
        accessKey: data.upload_auth_token.access_key as string,
        secretKey: data.upload_auth_token.secret_key as string,
        sessionToken: data.upload_auth_token.session_token as string,
    };
}

async function applyImageUpload(
    serviceId: string,
    uploadHost: string,
    accessKey: string,
    secretKey: string,
    sessionToken: string,
    fileSize: number,
    fileExtension: string
) {
    const params = {
        Action: "ApplyImageUpload",
        Version: "2018-08-01",
        ServiceId: serviceId,
        NeedFallback: "true",
        UploadNum: "1",
        FileSize: String(fileSize),
        FileExtension: fileExtension.startsWith(".") ? fileExtension : `.${fileExtension}`,
    } as Record<string, string>;
    const { authorization, amzDate } = buildAuthorization(
        "GET",
        uploadHost,
        "/",
        params,
        sessionToken,
        accessKey,
        secretKey
    );
    const url = `https://${uploadHost}/?${canonicalQuery(params)}`;
    logger.info(`[ImageX.Apply] host=${uploadHost}, serviceId=${serviceId}, params=${JSON.stringify(params)}`);
    const res = await axios.get(url, {
        headers: {
            "x-amz-date": amzDate,
            "x-amz-security-token": sessionToken,
            "X-Security-Token": sessionToken,
            authorization,
        },
        timeout: 30000,
    });
    const body = res.data || {};
    const hasResult = !!body.Result;
    const hasUA = !!(body.Result && body.Result.UploadAddress);
    logger.info(`[ImageX.Apply] status=${res.status}, hasResult=${hasResult}, hasUploadAddress=${hasUA}`);
    if (!hasResult || !hasUA) {
        logger.warn(`[ImageX.Apply] response body: ${JSON.stringify(body).slice(0, 1000)}`);
        throw new APIException(EX.API_REQUEST_FAILED, "ImageX ApplyImageUpload 失败");
    }
    const uploadAddress = body.Result.UploadAddress;
    const storeInfo = Array.isArray(uploadAddress.StoreInfos) ? uploadAddress.StoreInfos[0] : null;
    const tosHost = Array.isArray(uploadAddress.UploadHosts) && uploadAddress.UploadHosts[0];
    const sessionKey =
        uploadAddress?.SessionKey ||
        body.Result?.SessionKey ||
        body.Result?.InnerUploadAddress?.UploadNodes?.[0]?.SessionKey ||
        "";
    if (!storeInfo || !storeInfo.StoreUri || !storeInfo.Auth || !tosHost) {
        logger.warn(`[ImageX.Apply] invalid fields: storeInfo=${!!storeInfo}, tosHost=${!!tosHost}`);
        throw new APIException(EX.API_REQUEST_FAILED, "ImageX ApplyImageUpload 响应缺少必要字段");
    }
    logger.info(`[ImageX.Apply] parsed ok: storeUri=${storeInfo.StoreUri}, tosHost=${tosHost}, sessionKey_len=${sessionKey.length}`);
    return {
        storeUri: storeInfo.StoreUri as string,
        auth: storeInfo.Auth as string,
        tosHost: tosHost as string,
        sessionKey,
    };
}

async function uploadToTos(tosHost: string, storeUri: string, auth: string, fileData: Buffer, mimeType: string) {
    const crc = (util.crc32(fileData) >>> 0).toString(16).padStart(8, "0");
    const url = `https://${tosHost}/upload/v1/${storeUri}`;
    try {
        const res = await axios.post(url, fileData, {
            headers: {
                Authorization: auth,
                "Content-CRC32": crc,
                "Content-Type": mimeType || "application/octet-stream",
            },
            timeout: 60000,
            maxContentLength: FILE_MAX_SIZE,
        });
        const body = res.data || {};
        const code = body?.code;
        logger.info(`[TOS.Upload] 响应: status=${res.status}, code=${code}, body=${JSON.stringify(body).slice(0, 200)}`);
        if (res.status >= 300 || (code !== 2000 && String(code) !== "2000")) {
            throw new APIException(EX.API_REQUEST_FAILED, `TOS 上传失败: status=${res.status}, code=${code}`);
        }
    } catch (err: any) {
        if (err instanceof APIException) throw err;
        const status = err?.response?.status;
        const data = err?.response?.data;
        logger.warn(`[TOS.Upload] 失败 status=${status}, body=${typeof data === "string" ? data.slice(0, 500) : JSON.stringify(data || {}).slice(0, 500)}`);
        throw err;
    }
}

export function sniffImageSize(buf: Buffer, mimeType?: string): { width: number; height: number } | null {
    try {
        if (!buf || buf.length < 16) return null;
        if ((mimeType && /png/i.test(mimeType)) || (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)) {
            if (buf.length >= 24) {
                const width = buf.readUInt32BE(16);
                const height = buf.readUInt32BE(20);
                if (width > 0 && height > 0) return { width, height };
            }
        }
        if ((mimeType && /jpe?g/i.test(mimeType)) || (buf[0] === 0xff && buf[1] === 0xd8)) {
            let i = 2;
            while (i + 9 < buf.length) {
                if (buf[i] !== 0xff) {
                    i++;
                    continue;
                }
                const marker = buf[i + 1];
                const len = buf.readUInt16BE(i + 2);
                if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
                    if (i + 9 <= buf.length) {
                        const height = buf.readUInt16BE(i + 5);
                        const width = buf.readUInt16BE(i + 7);
                        if (width > 0 && height > 0) return { width, height };
                    }
                    break;
                }
                i += 2 + len;
            }
        }
        if (
            (mimeType && /webp/i.test(mimeType)) ||
            (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf.slice(8, 12).toString("ascii") === "WEBP")
        ) {
            let p = 12;
            while (p + 8 <= buf.length) {
                const chunk = buf.slice(p, p + 4).toString("ascii");
                const size = buf.readUInt32LE(p + 4);
                if (chunk === "VP8X" && p + 18 <= buf.length) {
                    const wMinus1 = (buf[p + 12] | (buf[p + 13] << 8) | (buf[p + 14] << 16)) >>> 0;
                    const hMinus1 = (buf[p + 15] | (buf[p + 16] << 8) | (buf[p + 17] << 16)) >>> 0;
                    const width = wMinus1 + 1;
                    const height = hMinus1 + 1;
                    if (width > 0 && height > 0) return { width, height };
                }
                p += 8 + size + (size % 2);
            }
        }
    } catch {
    }
    return null;
}

async function commitImageUpload(
    serviceId: string,
    uploadHost: string,
    accessKey: string,
    secretKey: string,
    sessionToken: string,
    storeUri: string,
    auth: string,
    tosHost: string
) {
    const params = {
        Action: "CommitImageUpload",
        Version: "2018-08-01",
        ServiceId: serviceId,
    } as Record<string, string>;

    const sessionKeyObj = {
        accountType: "ImageX",
        appId: "",
        bizType: "",
        fileType: "image",
        legal: "",
        storeInfos: JSON.stringify([
            {
                StoreUri: storeUri,
                Auth: auth,
                UploadID: "",
                UploadHeader: null,
                StorageHeader: null,
            },
        ]),
        uploadHost: tosHost,
        uri: storeUri,
        userId: "",
    };
    const sessionKey = Buffer.from(JSON.stringify(sessionKeyObj)).toString("base64");
    const bodyStr = JSON.stringify({ SessionKey: sessionKey });
    const payloadHash = sha256Hex(bodyStr);

    const { authorization, amzDate } = buildAuthorization(
        "POST",
        uploadHost,
        "/",
        params,
        sessionToken,
        accessKey,
        secretKey,
        IMAGEX_REGION,
        IMAGEX_SERVICE,
        { payloadHash, signContentSha256: true }
    );
    const url = `https://${uploadHost}/?${canonicalQuery(params)}`;
    const res = await axios.post(url, bodyStr, {
        headers: {
            "x-amz-date": amzDate,
            "x-amz-security-token": sessionToken,
            "x-amz-content-sha256": payloadHash,
            "content-type": "application/json",
            authorization,
        },
        timeout: 30000,
    });
    const body = res.data || {};
    const uriStatus = body?.Result?.Results?.[0]?.UriStatus;
    logger.info(`[ImageX.Commit] 响应: status=${res.status}, uriStatus=${uriStatus}`);
    if (res.status >= 300 || (uriStatus !== 2000 && String(uriStatus) !== "2000")) {
        throw new APIException(EX.API_REQUEST_FAILED, `ImageX CommitImageUpload 失败: status=${res.status}, uriStatus=${uriStatus}`);
    }
    return body;
}

/**
 * 上传文件或参考图到豆包 ImageX / TOS
 */
export async function uploadFile(
    fileUrl: string,
    context: AccountContext | string,
    _isVideoImage: boolean = false
) {
    const ctx: AccountContext = typeof context === "string" ? normalizeAccount(context) : context;
    await checkFileUrl(fileUrl);

    let filename: string;
    let fileData: Buffer;
    let mimeType: string | undefined;
    let extFromMime: string | undefined;

    if (util.isBASE64Data(fileUrl)) {
        mimeType = util.extractBASE64DataFormat(fileUrl);
        extFromMime = mime.getExtension(mimeType || "") || undefined;
        filename = `${util.uuid()}.${extFromMime || "bin"}`;
        fileData = Buffer.from(util.removeBASE64DataHeader(fileUrl), "base64");
    } else {
        const ALLOWED_IMAGE_EXTENSIONS = ["jpg", "jpeg", "png", "webp", "gif", "bmp", "tiff", "svg"];
        try {
            const urlObj = new URL(fileUrl);
            filename = path.basename(urlObj.pathname);
            const formatParam = urlObj.searchParams.get("format");
            if (formatParam) {
                const formatExt = formatParam.replace(/^\./, "").toLowerCase();
                if (ALLOWED_IMAGE_EXTENSIONS.includes(formatExt)) {
                    extFromMime = formatExt;
                    logger.info(`[uploadFile] 从 URL format 参数推断扩展名: ${formatExt}`);
                }
            }
        } catch {
            filename = path.basename(fileUrl.split("?")[0]);
        }

        let resp;
        try {
            resp = await axios.get(fileUrl, {
                responseType: "arraybuffer",
                maxContentLength: FILE_MAX_SIZE,
                timeout: 60000,
                headers: {
                    "User-Agent": DOUBAO_FAKE_HEADERS["User-Agent"],
                    Accept: "image/webp,image/apng,image/*,*/*;q=0.8",
                    "Accept-Encoding": "gzip, deflate, br",
                    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
                },
            });
        } catch (err: any) {
            const status = err.response?.status;
            const statusText = status ? `[${status} ${err.response?.statusText || ""}]` : "";
            throw new APIException(
                EX.API_FILE_URL_INVALID,
                `下载远程参考图失败 ${statusText}: ${safeUrl(fileUrl)} (${err.message})`
            );
        }
        fileData = resp.data as Buffer;

        const respContentType = resp.headers?.["content-type"];
        if (respContentType && /^image\//.test(respContentType)) {
            mimeType = respContentType.split(";")[0].trim();
            const inferredExt = mime.getExtension(mimeType);
            if (inferredExt && ALLOWED_IMAGE_EXTENSIONS.includes(inferredExt)) {
                extFromMime = extFromMime || inferredExt;
                logger.info(`[uploadFile] 从响应 Content-Type 推断: mime=${mimeType}, ext=${extFromMime}`);
            }
        }
    }

    mimeType = mimeType || mime.getType(filename) || "application/octet-stream";
    const isImage = /^image\//.test(mimeType);
    const ext = (extFromMime || path.extname(filename).replace(/^\./, "") || mime.getExtension(mimeType) || "bin").toLowerCase();

    try {
        const auth = await acquireUploadAuth(ctx, isImage ? 2 : 1);
        logger.info(`STS acquired for ${isImage ? "image" : "file"}`);

        const apply = await applyImageUpload(
            auth.serviceId,
            auth.uploadHost,
            auth.accessKey,
            auth.secretKey,
            auth.sessionToken,
            fileData.length,
            `.${ext}`
        );

        await uploadToTos(apply.tosHost, apply.storeUri, apply.auth, fileData, mimeType);
        logger.info(`上传完成: ${apply.storeUri}`);

        if (isImage) {
            try {
                const commitRes = await commitImageUpload(
                    auth.serviceId,
                    auth.uploadHost,
                    auth.accessKey,
                    auth.secretKey,
                    auth.sessionToken,
                    apply.storeUri,
                    apply.auth,
                    apply.tosHost
                );
                const uriStatus = commitRes?.Result?.Results?.[0]?.UriStatus;
                logger.info(`[ImageX.Commit] 完成: ${apply.storeUri}, status=${uriStatus}`);
            } catch (err: any) {
                const msg = err?.message || String(err || "");
                logger.warn(`[ImageX.Commit] 失败，但继续: ${msg}`);
            }
        }

        const size = isImage ? sniffImageSize(fileData, mimeType) : null;

        return {
            file_url: { url: apply.storeUri },
            name: filename,
            ext,
            kind: isImage ? "image" : "file",
            ...(isImage ? { width: size?.width || 1, height: size?.height || 1 } : {}),
        };
    } catch (e: any) {
        const msg = e && e.message ? e.message : String(e || "");
        logger.warn(`上传失败，已忽略该文件: ${maskBase64InString(msg)}`);
        if (isImage) return null as any;
        return {
            file_url: { url: "upload-failed://placeholder" },
            name: filename,
            ext,
            kind: "file",
        };
    }
}

