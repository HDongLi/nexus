import type { TimerHandle, Timers } from "@nexus/timers";
import http from "node:http";
import https from "node:https";

/**
 * 出站客户端（设计 12「出站客户端」，2026-12-03 T-0095）：模块里唯一发网络请求的地方，探活和问一次都经它。
 *
 * **不读任何代理设置**（规格 IN-27）：用 `node:http`、`node:https` 的 `request`，每次都带一个模块自建的 Agent，
 * 不用全局那一个，也不走任何环境变量。为什么不是内置的 `fetch`：2026-12-03 在开发机上量过（Node v24.22.3）——
 * 只设 `HTTP_PROXY`、`HTTPS_PROXY` 时谁都不读它们；可一旦设了 Node 的开关 `NODE_USE_ENV_PROXY=1`（或 `--use-env-proxy`），
 * `fetch` 和带全局 Agent 的 `http.request` 都把回环地址的请求送去了那个代理（量到的是连代理被拒），恰恰是台账里那次实弹的样子；
 * 开关能从三处打开，进程里看不全，所以不靠「启动时拦」，靠「自己那份连接不走代理」（裁决 2 的 A）。
 * 日后要换法子只动这个文件。
 *
 * 超时和中止：每次调用一个到点的定时器，经构造参数 timers 设与清（测试拨表就收）；signal 已经中止的不再发。
 * 请求头里有凭据：这个文件不把请求头写进日志，报错只带状态码和错误的种类。
 */

export type OutboundErrorKind = "timeout" | "refused" | "aborted" | "too_large";

export class OutboundError extends Error {
  readonly kind: OutboundErrorKind;
  /** 远端回的状态码；连接层面的失败和超时没有。 */
  readonly status: number | undefined;

  constructor(kind: OutboundErrorKind, message: string, status?: number) {
    super(message);
    this.name = "OutboundError";
    this.kind = kind;
    this.status = status;
  }
}

export interface JsonRequest {
  url: string;
  method: "GET" | "POST";
  headers?: Record<string, string>;
  /** 已经序列化好的请求体；不带就是空体。 */
  body?: string;
  timeoutMs: number;
  /** 已经中止的不再发；中途中止的按 aborted 落定。 */
  signal?: AbortSignal | undefined;
  /** 到点的那只定时器经它设与清。 */
  timers: Timers;
  /** 回应体上限（字节），超了按 too_large 落定。 */
  maxBytes: number;
}

export interface JsonReply {
  status: number;
  /** 回应体是 JSON 时的值；不是 JSON（或空体）就是 undefined，由调用方决定算什么。 */
  json: unknown;
}

/** 连接被拒、域名解析不出、连接被重置……都算「连不上」。 */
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

/** 发一次请求、把回应当 JSON 收回来。失败抛 OutboundError（带种类）。 */
export function requestJson(request: JsonRequest): Promise<JsonReply> {
  return new Promise<JsonReply>((resolve, reject) => {
    if (request.signal?.aborted === true) {
      reject(new OutboundError("aborted", "调用之前就已经中止"));
      return;
    }
    const target = new URL(request.url);
    const transport = target.protocol === "https:" ? https : http;
    // 每次自建一个 Agent：不读任何代理设置（见头注）。收场时销毁，不留空闲连接。
    const agent = new transport.Agent({ keepAlive: false });
    let settled = false;
    let timedOut = false;
    let timer: TimerHandle | undefined;

    const onAbort = (): void => {
      req.destroy(new Error("aborted"));
    };
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) request.timers.clear(timer);
      request.signal?.removeEventListener("abort", onAbort);
      agent.destroy();
      settle();
    };

    const headers: Record<string, string> = { ...request.headers };
    if (request.body !== undefined) {
      headers["content-length"] = String(Buffer.byteLength(request.body, "utf8"));
    }
    const req = transport.request(target, { method: request.method, headers, agent }, (res) => {
      const status = res.statusCode ?? 0;
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size <= request.maxBytes) {
          chunks.push(chunk);
          return;
        }
        // 超过上限：当场断开，按 too_large 落定（剩下的正文不读）。
        res.destroy();
        finish(() => reject(new OutboundError("too_large", "回应体超过上限", status)));
      });
      res.on("error", (err: Error) =>
        finish(() => reject(toOutboundError(err, timedOut, request.signal))),
      );
      res.on("end", () =>
        finish(() => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: unknown;
          try {
            json = JSON.parse(text) as unknown;
          } catch {
            json = undefined;
          }
          resolve({ status, json });
        }),
      );
    });
    req.on("error", (err: Error) =>
      finish(() => reject(toOutboundError(err, timedOut, request.signal))),
    );
    request.signal?.addEventListener("abort", onAbort, { once: true });
    timer = request.timers.set(() => {
      timedOut = true;
      req.destroy(new Error("timeout"));
    }, request.timeoutMs);
    req.end(request.body);
  });
}

function toOutboundError(
  err: Error,
  timedOut: boolean,
  signal: AbortSignal | undefined,
): OutboundError {
  if (timedOut) return new OutboundError("timeout", "等回应超时");
  if (signal?.aborted === true) return new OutboundError("aborted", "调用被中止");
  const code = (err as NodeJS.ErrnoException).code;
  if (code !== undefined && REFUSED_CODES.has(code)) return new OutboundError("refused", "连不上");
  return new OutboundError("refused", err.message);
}
