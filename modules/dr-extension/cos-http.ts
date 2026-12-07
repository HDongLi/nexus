import type { TimerHandle, Timers } from "@nexus/timers";
import { createReadStream, type ReadStream } from "node:fs";
import http from "node:http";
import https from "node:https";
import { extractXmlTag, signCosRequest } from "./cos-signer.ts";
import { ObjectStoreError } from "./object-store.ts";

/**
 * COS XML API 底层异步 HTTP/HTTPS 传输与错误归类（规格 DR-04、DR-12；2026-12-07 拆出以守 ≤ 400 行）。
 * 支持独立 Agent({ keepAlive: false }) 绕代理、流式文件上传、超时与 AbortSignal 硬中止；绝不外泄密钥或 URL。
 */

export interface CosHttpConfig {
  secretId: string;
  secretKey: string;
  securityToken?: string | undefined;
  baseUrl: URL;
  basePath: string;
  timeoutMs: number;
  bypassProxy: boolean;
  timers: Timers;
  now: () => Date;
}

export interface CosHttpRequest {
  method: "HEAD" | "PUT" | "POST" | "DELETE";
  objectKey: string;
  query?: Record<string, string> | undefined;
  headers?: Record<string, string> | undefined;
  bodyBuffer?: Buffer | undefined;
  streamSource?: { path: string; start?: number; end?: number } | undefined;
  onStreamBytes?: ((bytes: number) => void) | undefined;
  requestTimeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

export interface CosHttpReply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

const MAX_RESPONSE_BYTES = 1_048_576;
const SAFE_CODE = /^[A-Za-z0-9._-]{1,64}$/;
const AUTH_CODES = new Set([
  "AccessDenied",
  "SignatureDoesNotMatch",
  "InvalidAccessKeyId",
  "ExpiredToken",
  "InvalidToken",
]);

function queryStringOf(query: Record<string, string> | undefined): string {
  if (query === undefined) return "";
  const parts = Object.entries(query)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) =>
      v === "" ? encodeURIComponent(k) : `${encodeURIComponent(k)}=${encodeURIComponent(v)}`,
    );
  return parts.length === 0 ? "" : `?${parts.join("&")}`;
}

function pickSignedHeaders(headers: Record<string, string>): Record<string, string> {
  const signed: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (
      lower === "host" ||
      lower === "content-length" ||
      lower === "content-md5" ||
      lower.startsWith("x-cos-")
    ) {
      signed[lower] = value;
    }
  }
  return signed;
}

export function classifyCosHttpFailure(status: number, body: string): ObjectStoreError {
  const rawCode = extractXmlTag(body, "Code");
  const code = rawCode !== undefined && SAFE_CODE.test(rawCode) ? rawCode : undefined;
  if (status === 401 || status === 403 || (code !== undefined && AUTH_CODES.has(code))) {
    return new ObjectStoreError("auth_failed", "对象存储鉴权失败", { status, code });
  }
  if (status === 404 && code === "NoSuchBucket") {
    return new ObjectStoreError("bucket_not_found", "目标存储桶不存在", { status, code });
  }
  return new ObjectStoreError("remote_error", "对象存储请求返回异常状态", { status, code });
}

function classifyNetworkFailure(
  timedOut: boolean,
  signal: AbortSignal | undefined,
): ObjectStoreError {
  if (timedOut) return new ObjectStoreError("timed_out", "对象存储请求超时");
  if (signal?.aborted === true) return new ObjectStoreError("aborted", "对象存储请求已中止");
  return new ObjectStoreError("network_error", "无法连接到对象存储服务");
}

export function sendCosHttpRequest(
  config: CosHttpConfig,
  params: CosHttpRequest,
): Promise<CosHttpReply> {
  const transport = config.baseUrl.protocol === "https:" ? https : http;
  return new Promise<CosHttpReply>((resolve, reject) => {
    if (params.signal?.aborted === true) {
      reject(new ObjectStoreError("aborted", "对象存储请求已中止"));
      return;
    }
    const pathname = `${config.basePath}/${params.objectKey}`;
    const headers: Record<string, string> = {
      host: config.baseUrl.host,
      ...params.headers,
    };
    if (config.securityToken !== undefined) {
      headers["x-cos-security-token"] = config.securityToken;
    }
    if (params.bodyBuffer !== undefined) {
      headers["content-length"] = String(params.bodyBuffer.length);
    }
    const signed = signCosRequest({
      method: params.method,
      pathname,
      query: params.query,
      headers: pickSignedHeaders(headers),
      secretId: config.secretId,
      secretKey: config.secretKey,
      now: config.now(),
    });
    headers.authorization = signed.authorization;

    const agent = config.bypassProxy ? new transport.Agent({ keepAlive: false }) : undefined;
    let settled = false;
    let timedOut = false;
    let timer: TimerHandle | undefined;
    let fileStream: ReadStream | undefined;

    const finish = (cb: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) config.timers.clear(timer);
      params.signal?.removeEventListener("abort", onAbort);
      fileStream?.destroy();
      agent?.destroy();
      cb();
    };

    const req = transport.request(
      {
        protocol: config.baseUrl.protocol,
        hostname: config.baseUrl.hostname,
        port: config.baseUrl.port === "" ? undefined : Number(config.baseUrl.port),
        path: `${pathname}${queryStringOf(params.query)}`,
        method: params.method,
        headers,
        ...(agent === undefined ? {} : { agent }),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total <= MAX_RESPONSE_BYTES) {
            chunks.push(chunk);
            return;
          }
          res.destroy();
          finish(() =>
            reject(new ObjectStoreError("remote_error", "对象存储响应体超过上限", { status })),
          );
        });
        res.on("error", () =>
          finish(() => reject(classifyNetworkFailure(timedOut, params.signal))),
        );
        res.on("end", () =>
          finish(() =>
            resolve({
              status,
              headers: res.headers,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          ),
        );
      },
    );

    const onAbort = (): void => {
      req.destroy(new Error("aborted"));
    };

    req.on("error", () => finish(() => reject(classifyNetworkFailure(timedOut, params.signal))));
    params.signal?.addEventListener("abort", onAbort, { once: true });
    timer = config.timers.set(() => {
      timedOut = true;
      req.destroy(new Error("timeout"));
    }, params.requestTimeoutMs ?? config.timeoutMs);

    if (params.streamSource !== undefined) {
      const range =
        params.streamSource.start === undefined
          ? undefined
          : { start: params.streamSource.start, end: params.streamSource.end };
      fileStream = createReadStream(params.streamSource.path, range);
      fileStream.on("error", (err) => {
        req.destroy(err);
        finish(() =>
          reject(new ObjectStoreError("remote_error", "读取本地暂存文件失败", { cause: err })),
        );
      });
      fileStream.pipe(req);
      if (params.onStreamBytes !== undefined) {
        let sent = 0;
        fileStream.on("data", (chunk: string | Buffer) => {
          sent += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
          params.onStreamBytes?.(sent);
        });
      }
    } else if (params.bodyBuffer !== undefined) {
      req.end(params.bodyBuffer);
    } else {
      req.end();
    }
  });
}
