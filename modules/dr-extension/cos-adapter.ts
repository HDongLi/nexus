import { createRealTimers, type TimerHandle, type Timers } from "@nexus/timers";
import { createHash } from "node:crypto";
import { classifyCosHttpFailure, sendCosHttpRequest, type CosHttpConfig } from "./cos-http.ts";
import {
  buildCompleteMultipartXml,
  extractXmlTag,
  type MultipartCompletedPart,
} from "./cos-signer.ts";
import {
  ObjectStoreError,
  targetFingerprintOf,
  type ObjectStoreAdapter,
  type ObjectStoreErrorKind,
  type ObjectStoreTarget,
  type RemoteHeadResult,
  type UploadFileInput,
} from "./object-store.ts";

/**
 * 零第三方 SDK 的 COS XML Auth v5 流式/分片适配器（规格 DR-04、DR-08、DR-12；设计 P6 §2.5）。
 * 单 PUT 与 8 MiB Multipart Upload 共享 cos-http.ts 底层异步传输；单片最多重试 2 次，失败尽力 Abort。
 */

export type CosStorageClass = "STANDARD" | "STANDARD_IA" | "ARCHIVE";

export interface CosAdapterOptions {
  secretId: string;
  secretKey: string;
  securityToken?: string | undefined;
  bucket: string;
  region: string;
  prefix: string;
  endpoint?: string | undefined;
  storageClass?: CosStorageClass | undefined;
  timeoutMs?: number | undefined;
  partSizeBytes?: number | undefined;
  multipartThresholdBytes?: number | undefined;
  bypassProxy?: boolean | undefined;
  maxPartRetries?: number | undefined;
  retryBaseDelayMs?: number | undefined;
  timers?: Timers | undefined;
  now?: (() => Date) | undefined;
}

const MAX_MULTIPART_PARTS = 10_000;

function md5Base64Of(data: string | Buffer): string {
  return createHash("md5").update(data).digest("base64");
}

function isRetryablePartError(err: unknown): boolean {
  if (!(err instanceof ObjectStoreError)) return false;
  if (err.kind === "network_error" || err.kind === "timed_out") return true;
  return err.kind === "remote_error" && err.status !== undefined && err.status >= 500;
}

function sleepWithAbort(delayMs: number, timers: Timers, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new ObjectStoreError("aborted", "对象存储请求已中止"));
      return;
    }
    let handle: TimerHandle | undefined;
    const onAbort = (): void => {
      if (handle !== undefined) timers.clear(handle);
      reject(new ObjectStoreError("aborted", "对象存储请求已中止"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    handle = timers.set(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
  });
}

export function createCosAdapter(options: CosAdapterOptions): ObjectStoreAdapter {
  const provider = "cos";
  const storageClass: CosStorageClass = options.storageClass ?? "STANDARD";
  const timeoutMs = options.timeoutMs ?? 120_000;
  const partSizeBytes = options.partSizeBytes ?? 8 * 1024 * 1024;
  const multipartThresholdBytes = options.multipartThresholdBytes ?? 16 * 1024 * 1024;
  const maxPartRetries = options.maxPartRetries ?? 2;
  const retryBaseDelayMs = options.retryBaseDelayMs ?? 200;
  const timers = options.timers ?? createRealTimers();
  const now = options.now ?? ((): Date => new Date());

  const baseUrl = new URL(
    options.endpoint ?? `https://${options.bucket}.cos.${options.region}.myqcloud.com`,
  );
  const httpConfig: CosHttpConfig = {
    secretId: options.secretId,
    secretKey: options.secretKey,
    securityToken: options.securityToken,
    baseUrl,
    basePath: baseUrl.pathname.replace(/\/+$/, ""),
    timeoutMs,
    bypassProxy: options.bypassProxy ?? true,
    timers,
    now,
  };

  const target: ObjectStoreTarget = {
    provider,
    bucket: options.bucket,
    region: options.region,
    prefix: options.prefix,
    fingerprint: targetFingerprintOf({
      provider,
      bucket: options.bucket,
      region: options.region,
      prefix: options.prefix,
    }),
  };

  async function abortMultipart(objectKey: string, uploadId: string): Promise<void> {
    await sendCosHttpRequest(httpConfig, {
      method: "DELETE",
      objectKey,
      query: { uploadId },
      requestTimeoutMs: Math.min(1_500, timeoutMs),
    }).catch(() => undefined);
  }

  async function uploadSingle(input: UploadFileInput): Promise<{ etag: string }> {
    const headers: Record<string, string> = {
      "content-type": input.contentType,
      "content-length": String(input.sizeBytes),
      "x-cos-meta-sha256": input.sha256,
      "x-cos-storage-class": storageClass,
    };
    if (input.md5Base64 !== undefined) headers["content-md5"] = input.md5Base64;
    const reply = await sendCosHttpRequest(httpConfig, {
      method: "PUT",
      objectKey: input.objectKey,
      headers,
      ...(input.sizeBytes === 0
        ? { bodyBuffer: Buffer.alloc(0) }
        : { streamSource: { path: input.localPath }, onStreamBytes: input.onProgress }),
      signal: input.signal,
    });
    if (reply.status < 200 || reply.status >= 300) {
      throw classifyCosHttpFailure(reply.status, reply.body);
    }
    input.onProgress?.(input.sizeBytes);
    return { etag: typeof reply.headers.etag === "string" ? reply.headers.etag : "" };
  }

  async function uploadMultipart(input: UploadFileInput): Promise<{ etag: string }> {
    const partCount = Math.ceil(input.sizeBytes / partSizeBytes);
    if (partCount > MAX_MULTIPART_PARTS) {
      throw new ObjectStoreError("remote_error", "待上传文件超出分片数量上限");
    }
    const initReply = await sendCosHttpRequest(httpConfig, {
      method: "POST",
      objectKey: input.objectKey,
      query: { uploads: "" },
      headers: {
        "content-type": input.contentType,
        "content-length": "0",
        "x-cos-meta-sha256": input.sha256,
        "x-cos-storage-class": storageClass,
      },
      signal: input.signal,
    });
    if (initReply.status < 200 || initReply.status >= 300) {
      throw classifyCosHttpFailure(initReply.status, initReply.body);
    }
    const uploadId = extractXmlTag(initReply.body, "UploadId");
    if (uploadId === undefined || uploadId === "") {
      throw new ObjectStoreError("remote_error", "对象存储未返回分片上传编号");
    }

    const completed: MultipartCompletedPart[] = [];
    let uploaded = 0;
    try {
      for (let partNumber = 1; partNumber <= partCount; partNumber += 1) {
        const start = (partNumber - 1) * partSizeBytes;
        const end = Math.min(input.sizeBytes, partNumber * partSizeBytes) - 1;
        const partLen = end - start + 1;

        let partEtag = "";
        for (let attempt = 0; attempt <= maxPartRetries; attempt += 1) {
          try {
            const reply = await sendCosHttpRequest(httpConfig, {
              method: "PUT",
              objectKey: input.objectKey,
              query: { partNumber: String(partNumber), uploadId },
              headers: { "content-length": String(partLen) },
              streamSource: { path: input.localPath, start, end },
              signal: input.signal,
            });
            if (reply.status < 200 || reply.status >= 300) {
              throw classifyCosHttpFailure(reply.status, reply.body);
            }
            partEtag = typeof reply.headers.etag === "string" ? reply.headers.etag : "";
            if (partEtag === "") {
              throw new ObjectStoreError("remote_error", "分片上传未返回 ETag");
            }
            break;
          } catch (err) {
            if (attempt >= maxPartRetries || !isRetryablePartError(err)) throw err;
            await sleepWithAbort(retryBaseDelayMs * 2 ** attempt, timers, input.signal);
          }
        }
        completed.push({ partNumber, etag: partEtag });
        uploaded += partLen;
        input.onProgress?.(uploaded);
      }

      const xmlBuf = Buffer.from(buildCompleteMultipartXml(completed), "utf8");
      const completeReply = await sendCosHttpRequest(httpConfig, {
        method: "POST",
        objectKey: input.objectKey,
        query: { uploadId },
        headers: {
          "content-type": "application/xml",
          "content-md5": md5Base64Of(xmlBuf),
        },
        bodyBuffer: xmlBuf,
        signal: input.signal,
      });
      if (completeReply.status < 200 || completeReply.status >= 300) {
        throw classifyCosHttpFailure(completeReply.status, completeReply.body);
      }
      if (extractXmlTag(completeReply.body, "Code") !== undefined) {
        throw classifyCosHttpFailure(500, completeReply.body);
      }
      const etag =
        extractXmlTag(completeReply.body, "ETag") ??
        (typeof completeReply.headers.etag === "string" ? completeReply.headers.etag : "");
      return { etag };
    } catch (err) {
      await abortMultipart(input.objectKey, uploadId);
      throw err;
    }
  }

  return {
    target,

    async headObject(objectKey, signal): Promise<RemoteHeadResult> {
      const reply = await sendCosHttpRequest(httpConfig, { method: "HEAD", objectKey, signal });
      if (reply.status === 404) return { exists: false, sizeBytes: 0, sha256: "" };
      if (reply.status < 200 || reply.status >= 300) {
        throw classifyCosHttpFailure(reply.status, reply.body);
      }
      const rawLen = Number(reply.headers["content-length"] ?? 0);
      const rawSha = reply.headers["x-cos-meta-sha256"];
      const shaText = Array.isArray(rawSha) ? (rawSha[0] ?? "") : (rawSha ?? "");
      return {
        exists: true,
        sizeBytes: Number.isFinite(rawLen) && rawLen >= 0 ? rawLen : 0,
        sha256: shaText.trim().toLowerCase(),
      };
    },

    uploadFile(input) {
      return input.sizeBytes > multipartThresholdBytes
        ? uploadMultipart(input)
        : uploadSingle(input);
    },

    async putJson(objectKey, body, signal) {
      const buf = Buffer.from(body, "utf8");
      const reply = await sendCosHttpRequest(httpConfig, {
        method: "PUT",
        objectKey,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "content-md5": md5Base64Of(buf),
          "x-cos-storage-class": storageClass,
        },
        bodyBuffer: buf,
        signal,
      });
      if (reply.status < 200 || reply.status >= 300) {
        throw classifyCosHttpFailure(reply.status, reply.body);
      }
    },

    async deleteObject(objectKey, signal) {
      const reply = await sendCosHttpRequest(httpConfig, { method: "DELETE", objectKey, signal });
      if (reply.status === 404 || (reply.status >= 200 && reply.status < 300)) return;
      throw classifyCosHttpFailure(reply.status, reply.body);
    },
  };
}

export type { ObjectStoreErrorKind };
