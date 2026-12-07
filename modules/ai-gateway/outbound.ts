import type { TimerHandle, Timers } from "@nexus/timers";
import http from "node:http";
import https from "node:https";

/**
 * AI 网关直连出站客户端（GW-39，设计 P5「直连出站客户端」，2026-12-06）。
 *
 * 沿用 modules/inspection/outbound.ts 已实证的防代理劫持方案（IN-27、B-049）：
 * - 统一使用 node:http / node:https 的 request，每次请求构造独立 Agent({ keepAlive: false })，
 *   收场立即 agent.destroy()，绝不使用全局 Agent 或内置 fetch，从而 100% 绕过 HTTP_PROXY / HTTPS_PROXY /
 *   ALL_PROXY 及 NODE_USE_ENV_PROXY=1。
 * - 提供两个原语：
 *   1. requestJson：用于后台巡检（5s/64KiB）、模型清单拉取（10s/1MiB）、单令牌探针（30s/64KiB）。
 *   2. openUpstream：用于中继流式 SSE 与非流式透传，响应头到达即交付 IncomingMessage 与清理句柄，
 *      总超时贯穿整条流生命周期直到读完或中止。
 */

export type OutboundErrorKind = "timeout" | "refused" | "aborted" | "too_large";

export class OutboundError extends Error {
  readonly kind: OutboundErrorKind;
  readonly status: number | undefined;

  constructor(kind: OutboundErrorKind, message: string, status?: number) {
    super(message);
    this.name = "OutboundError";
    this.kind = kind;
    this.status = status;
  }
}

export interface OutboundRequest {
  url: string;
  method: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  timers: Timers;
}

export interface JsonRequest extends OutboundRequest {
  maxBytes: number;
}

export interface JsonReply {
  status: number;
  contentType: string;
  text: string;
  json: unknown;
}

export interface UpstreamResponseHandle {
  readonly status: number;
  readonly contentType: string;
  readonly headers: http.IncomingHttpHeaders;
  readonly stream: http.IncomingMessage;
  readonly timedOut: () => boolean;
  readonly aborted: () => boolean;
  /** 立即销毁上游请求与连接、清理定时器与 Agent（幂等）。 */
  destroy(): void;
  /** 正常读完流后清理定时器与 Agent（幂等）。 */
  cleanup(): void;
  /** 有界收集非流式响应体，超限抛 OutboundError("too_large")。 */
  collectText(maxBytes: number): Promise<string>;
}

const REFUSED_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ETIMEDOUT",
  "EADDRNOTAVAIL",
]);

function toOutboundError(
  err: Error,
  timedOut: boolean,
  signal: AbortSignal | undefined,
): OutboundError {
  if (timedOut) return new OutboundError("timeout", "等待上游响应超时");
  if (signal?.aborted === true) return new OutboundError("aborted", "上游请求已中止");
  const code = (err as NodeJS.ErrnoException).code;
  if (code !== undefined && REFUSED_CODES.has(code)) {
    return new OutboundError("refused", "无法连接上游服务");
  }
  return new OutboundError("refused", err.message || "无法连接上游服务");
}

/** 向上游发起直连请求，收到响应头即返回流句柄；收场必须调用 cleanup() 或 destroy()。 */
export function openUpstream(request: OutboundRequest): Promise<UpstreamResponseHandle> {
  return new Promise<UpstreamResponseHandle>((resolve, reject) => {
    if (request.signal?.aborted === true) {
      reject(new OutboundError("aborted", "发起上游请求前已中止"));
      return;
    }
    const target = new URL(request.url);
    const transport = target.protocol === "https:" ? https : http;
    const agent = new transport.Agent({ keepAlive: false });

    let headersResolved = false;
    let cleaned = false;
    let timedOut = false;
    let aborted = false;
    let timer: TimerHandle | undefined;
    let incoming: http.IncomingMessage | undefined;

    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      if (timer !== undefined) {
        request.timers.clear(timer);
        timer = undefined;
      }
      request.signal?.removeEventListener("abort", onAbort);
      agent.destroy();
    };

    const destroy = (): void => {
      if (!req.destroyed) req.destroy();
      if (incoming !== undefined && !incoming.destroyed) incoming.destroy();
      cleanup();
    };

    const onAbort = (): void => {
      aborted = true;
      req.destroy(new Error("aborted"));
      if (incoming !== undefined && !incoming.destroyed) {
        incoming.destroy(new Error("aborted"));
      }
      cleanup();
    };

    const headers: Record<string, string> = { ...request.headers };
    if (request.body !== undefined) {
      headers["content-length"] = String(Buffer.byteLength(request.body, "utf8"));
    }

    const req = transport.request(target, { method: request.method, headers, agent }, (res) => {
      incoming = res;
      headersResolved = true;
      const status = res.statusCode ?? 0;
      const rawCt = res.headers["content-type"];
      const contentType = Array.isArray(rawCt) ? (rawCt[0] ?? "") : (rawCt ?? "");
      const handle: UpstreamResponseHandle = {
        status,
        contentType,
        headers: res.headers,
        stream: res,
        timedOut: () => timedOut,
        aborted: () => aborted || request.signal?.aborted === true,
        destroy,
        cleanup,
        collectText(maxBytes: number): Promise<string> {
          return new Promise<string>((resolveBody, rejectBody) => {
            let done = false;
            const chunks: Buffer[] = [];
            let size = 0;

            const finishBody = (fn: () => void): void => {
              if (done) return;
              done = true;
              cleanup();
              fn();
            };

            res.on("data", (chunk: Buffer) => {
              size += chunk.length;
              if (size <= maxBytes) {
                chunks.push(chunk);
                return;
              }
              res.destroy();
              req.destroy();
              finishBody(() =>
                rejectBody(new OutboundError("too_large", "上游响应体超过上限", status)),
              );
            });
            res.on("error", (err: Error) => {
              finishBody(() => rejectBody(toOutboundError(err, timedOut, request.signal)));
            });
            res.on("close", () => {
              if (!done && !res.complete) {
                finishBody(() =>
                  rejectBody(
                    toOutboundError(new Error("premature close"), timedOut, request.signal),
                  ),
                );
              }
            });
            res.on("end", () => {
              finishBody(() => resolveBody(Buffer.concat(chunks).toString("utf8")));
            });
          });
        },
      };
      resolve(handle);
    });

    req.on("error", (err: Error) => {
      if (!headersResolved) {
        cleanup();
        reject(toOutboundError(err, timedOut, request.signal));
      }
    });

    request.signal?.addEventListener("abort", onAbort, { once: true });
    timer = request.timers.set(() => {
      timedOut = true;
      req.destroy(new Error("timeout"));
      if (incoming !== undefined && !incoming.destroyed) {
        incoming.destroy(new Error("timeout"));
      }
      cleanup();
    }, request.timeoutMs);

    req.end(request.body);
  });
}

/** 向上游发起直连请求并有界收集 JSON 响应（用于巡检、模型拉取与单令牌探针）。 */
export async function requestJson(request: JsonRequest): Promise<JsonReply> {
  const handle = await openUpstream(request);
  try {
    const text = await handle.collectText(request.maxBytes);
    let json: unknown;
    try {
      json = JSON.parse(text) as unknown;
    } catch {
      json = undefined;
    }
    return { status: handle.status, contentType: handle.contentType, text, json };
  } catch (err) {
    handle.destroy();
    throw err;
  }
}
