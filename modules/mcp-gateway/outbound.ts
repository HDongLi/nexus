import type { TimerHandle, Timers } from "@nexus/timers";
import http from "node:http";
import https from "node:https";
import { createSsrfSafeLookup, validateUpstreamUrl, type DnsLookupAllFn } from "./ssrf.ts";

/**
 * 免代理直连上游 MCP JSON-RPC 客户端（2026-12-11 T-0127，设计 §3.3 & §5.2）。
 *
 * - 每次请求新建独立 Agent({ keepAlive: false }) 并收场立即 destroy()，100% 绕过 HTTP_PROXY / HTTPS_PROXY / NODE_USE_ENV_PROXY=1；
 * - 挂载 createSsrfSafeLookup 在 TCP 建连前复核 DNS 解析出的全部 IP，阻断 DNS 重绑定至 169.254.169.254；
 * - 零重定向跟随：上游返回 3xx 直接按异常拒绝，绝不读取或跟随 Location 头；
 * - 15s 硬超时、1 MiB 有界收集，报错消息绝不回显上游内部地址或认证头密钥。
 */

export type McpOutboundErrorKind =
  | "timeout"
  | "too_large"
  | "ssrf_blocked"
  | "redirect_blocked"
  | "http_error"
  | "invalid_jsonrpc"
  | "refused";

export class McpOutboundError extends Error {
  readonly kind: McpOutboundErrorKind;
  readonly httpStatus: number | undefined;

  constructor(kind: McpOutboundErrorKind, message: string, httpStatus?: number) {
    super(message);
    this.name = "McpOutboundError";
    this.kind = kind;
    this.httpStatus = httpStatus;
  }
}

export interface UpstreamJsonRpcEnvelope {
  readonly jsonrpc: "2.0";
  readonly id?: string | number | null | undefined;
  readonly result?: unknown;
  readonly error?:
    | {
        readonly code: number;
        readonly message: string;
        readonly data?: unknown;
      }
    | undefined;
}

export interface McpUpstreamCallInput {
  readonly url: string;
  readonly payload: {
    readonly jsonrpc: "2.0";
    readonly id: string | number;
    readonly method: string;
    readonly params?: Record<string, unknown> | undefined;
  };
  readonly authHeader?: { readonly headerName: string; readonly headerValue: string } | undefined;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly allowLoopback: boolean;
  readonly timers: Timers;
  readonly dnsLookup?: DnsLookupAllFn | undefined;
}

function parseSseJsonPayload(rawText: string): unknown {
  let lastParsed: unknown;
  const blocks = rawText.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const joined = dataLines.join("\n").trim();
    if (joined === "") continue;
    try {
      const candidate = JSON.parse(joined) as unknown;
      if (
        typeof candidate === "object" &&
        candidate !== null &&
        (candidate as Record<string, unknown>).jsonrpc === "2.0" &&
        ("result" in candidate || "error" in candidate)
      ) {
        lastParsed = candidate;
      }
    } catch {
      // 忽略心跳或非 JSON 事件帧
    }
  }
  return lastParsed;
}

function parseUpstreamEnvelope(rawText: string, contentType: string): UpstreamJsonRpcEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch {
    if (contentType.toLowerCase().includes("text/event-stream")) {
      parsed = parseSseJsonPayload(rawText);
    }
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new McpOutboundError("invalid_jsonrpc", "上游 MCP 服务未返回合法的 JSON-RPC 2.0 对象");
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.jsonrpc !== "2.0" || (!("result" in obj) && !("error" in obj))) {
    throw new McpOutboundError(
      "invalid_jsonrpc",
      "上游 MCP 服务响应缺少 JSON-RPC 2.0 result 或 error",
    );
  }
  if (obj.error !== undefined) {
    const errObj =
      typeof obj.error === "object" && obj.error !== null
        ? (obj.error as Record<string, unknown>)
        : {};
    return {
      jsonrpc: "2.0",
      id: typeof obj.id === "string" || typeof obj.id === "number" ? obj.id : null,
      error: {
        code:
          typeof errObj.code === "number" && Number.isInteger(errObj.code) ? errObj.code : -32052,
        message: typeof errObj.message === "string" ? errObj.message : "上游 MCP 工具返回错误",
        ...(errObj.data === undefined ? {} : { data: errObj.data }),
      },
    };
  }
  return {
    jsonrpc: "2.0",
    id: typeof obj.id === "string" || typeof obj.id === "number" ? obj.id : null,
    result: obj.result,
  };
}

function classifyNetworkError(err: Error, timedOut: boolean): McpOutboundError {
  if (timedOut) {
    return new McpOutboundError("timeout", "等待上游 MCP 服务响应超时");
  }
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "ESSRFBLOCKED") {
    return new McpOutboundError("ssrf_blocked", "上游地址解析命中受限网段，已阻断连接");
  }
  return new McpOutboundError("refused", "无法连接上游 MCP 服务");
}

/** 向上游远端 HTTP MCP 服务发起单次免代理直连 JSON-RPC 请求。 */
export function callUpstreamMcpHttp(input: McpUpstreamCallInput): Promise<UpstreamJsonRpcEnvelope> {
  const staticCheck = validateUpstreamUrl(input.url, { allowLoopback: input.allowLoopback });
  if (staticCheck.kind !== "ok") {
    return Promise.reject(
      new McpOutboundError("ssrf_blocked", "上游 MCP 服务地址未通过安全策略校验"),
    );
  }

  return new Promise<UpstreamJsonRpcEnvelope>((resolve, reject) => {
    const target = new URL(staticCheck.url);
    const transport = target.protocol === "https:" ? https : http;
    const agent = new transport.Agent({ keepAlive: false });
    const lookup = createSsrfSafeLookup({ allowLoopback: input.allowLoopback }, input.dnsLookup);

    const bodyText = JSON.stringify(input.payload);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "content-length": String(Buffer.byteLength(bodyText, "utf8")),
    };
    if (input.authHeader !== undefined) {
      headers[input.authHeader.headerName] = input.authHeader.headerValue;
    }

    let settled = false;
    let timedOut = false;
    let timer: TimerHandle | undefined;
    let incoming: http.IncomingMessage | undefined;

    const cleanup = (): void => {
      if (timer !== undefined) {
        input.timers.clear(timer);
        timer = undefined;
      }
      agent.destroy();
    };

    const finishReject = (err: McpOutboundError): void => {
      if (settled) return;
      settled = true;
      if (!req.destroyed) req.destroy();
      if (incoming !== undefined && !incoming.destroyed) incoming.destroy();
      cleanup();
      reject(err);
    };

    const finishResolve = (envelope: UpstreamJsonRpcEnvelope): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(envelope);
    };

    const req = transport.request(
      target,
      {
        method: "POST",
        headers,
        agent,
        lookup: lookup as unknown as http.RequestOptions["lookup"],
      },
      (res) => {
        incoming = res;
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          finishReject(
            new McpOutboundError(
              "redirect_blocked",
              "上游 MCP 服务返回重定向响应，网关禁止跟随重定向",
              status,
            ),
          );
          return;
        }
        const rawCt = res.headers["content-type"];
        const contentType = Array.isArray(rawCt) ? (rawCt[0] ?? "") : (rawCt ?? "");
        const chunks: Buffer[] = [];
        let received = 0;

        res.on("data", (chunk: Buffer) => {
          received += chunk.length;
          if (received > input.maxResponseBytes) {
            finishReject(
              new McpOutboundError("too_large", "上游 MCP 服务响应体超出 1 MiB 安全上限", status),
            );
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", (err: Error) => {
          finishReject(classifyNetworkError(err, timedOut));
        });
        res.on("close", () => {
          if (!settled && !res.complete) {
            finishReject(classifyNetworkError(new Error("upstream closed prematurely"), timedOut));
          }
        });
        res.on("end", () => {
          if (settled) return;
          if (status < 200 || status >= 300) {
            finishReject(new McpOutboundError("http_error", "上游 MCP 服务返回异常状态码", status));
            return;
          }
          const rawText = Buffer.concat(chunks).toString("utf8");
          try {
            finishResolve(parseUpstreamEnvelope(rawText, contentType));
          } catch (err) {
            finishReject(
              err instanceof McpOutboundError
                ? err
                : new McpOutboundError("invalid_jsonrpc", "解析上游 MCP 响应失败", status),
            );
          }
        });
      },
    );

    req.on("error", (err: Error) => {
      finishReject(classifyNetworkError(err, timedOut));
    });

    timer = input.timers.set(() => {
      timedOut = true;
      finishReject(new McpOutboundError("timeout", "等待上游 MCP 服务响应超时"));
    }, input.timeoutMs);

    req.end(bodyText);
  });
}
