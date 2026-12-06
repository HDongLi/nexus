import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "@nexus/http-kit";

/**
 * 兼容面写路由早拒前的有界排空（2026-12-06 T-0112，review-09b 观察 (一)/(二)）。
 *
 * 原因：@hono/node-server@2.1.11 在回应写完而请求体还没读完时，只排空 500 毫秒（DRAIN_TIMEOUT_MS 常量）就调
 * socket.destroySoon()。兼容面一片上限 1 MiB，边缘又关着请求体缓冲（proxy_request_buffering off）：
 * 大请求体（实测 768 KiB 起）带着错查询串（400）或错偏移（409）被早拒时，正文还在路上、连接就被复位，
 * 浏览器或代理拿到的是 ECONNRESET / 502 而不是那句人话，紧跟在同一条 keep-alive 连接上的回探 GET 也会撞断连。
 *
 * 做法：挂在 originGuard 和 accessGuard 之后（未登录 401、跨来源 403 绝不读正文，守住 I-35），
 * 只拦 POST /api/datajobs 与 POST /api/datajobs/chunk：下游（参数校验或路由处理函数）给出 4xx 且正文还没被读过时，
 * 在把响应交回 @hono/node-server 之前把剩余字节边读边丢；字节数和时长都有硬上限，防慢速或超大负载占住处理函数。
 */

/** 缺省最多排空 2 MiB：盖住 1 MiB 分片上限和常见错参整包，超大请求体不白排。 */
export const DEFAULT_COMPAT_DRAIN_MAX_BYTES = 2 * 1024 * 1024;
/** 缺省排空最长等 5 秒：慢速连接或中途卡死到点即停，不拖死处理函数。 */
export const DEFAULT_COMPAT_DRAIN_TIMEOUT_MS = 5_000;

const COMPAT_WRITE_PATHS = new Set(["/api/datajobs", "/api/datajobs/chunk"]);

export interface DrainOptions {
  /** 最多边读边丢多少字节；超过就取消流并停止。 */
  maxBytes?: number;
  /** 排空最多等多久（毫秒）；超时就取消流并停止。 */
  timeoutMs?: number;
}

export interface DrainOutcome {
  /** true 表示读到了流尾（或本就无正文），连接干净可复用。 */
  drained: boolean;
  /** 本次丢弃的字节数。 */
  bytes: number;
  /** 提前停止的原因：超字节上限、超时、流出错或未尝试。 */
  stoppedBy: "eof" | "max_bytes" | "timeout" | "error" | "skipped";
}

/** 解析 Content-Length；没有或非法时返回 undefined。 */
export function parseContentLength(header: string | undefined): number | undefined {
  if (header === undefined) return undefined;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : undefined;
}

/**
 * 边读边丢一个 Web ReadableStream，绝不把字节攒在内存里，也绝不把流错误抛出去盖掉原本的 4xx 回应。
 */
export async function drainBody(
  body: ReadableStream<Uint8Array> | null,
  options: DrainOptions = {},
): Promise<DrainOutcome> {
  if (body === null || body.locked) {
    return { drained: body === null, bytes: 0, stoppedBy: "skipped" };
  }
  const maxBytes = options.maxBytes ?? DEFAULT_COMPAT_DRAIN_MAX_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_COMPAT_DRAIN_TIMEOUT_MS;
  const reader = body.getReader();
  let bytes = 0;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancelQuietly = (): Promise<void> => reader.cancel().catch(() => undefined);

  const timeoutSignal: Promise<"timeout"> | undefined =
    timeoutMs > 0
      ? new Promise((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            void cancelQuietly();
            resolve("timeout");
          }, timeoutMs);
          timer.unref?.();
        })
      : undefined;

  try {
    for (;;) {
      const read = reader.read();
      const step =
        timeoutSignal === undefined ? await read : await Promise.race([read, timeoutSignal]);
      if (step === "timeout") {
        // 避免挂起的 read 后面拒绝时冒出未处理拒绝。
        read.catch(() => undefined);
        return { drained: false, bytes, stoppedBy: "timeout" };
      }
      if (step.done) {
        return {
          drained: !timedOut,
          bytes,
          stoppedBy: timedOut ? "timeout" : "eof",
        };
      }
      bytes += step.value.byteLength;
      if (bytes > maxBytes) {
        await cancelQuietly();
        return { drained: false, bytes, stoppedBy: "max_bytes" };
      }
    }
  } catch {
    return { drained: false, bytes, stoppedBy: timedOut ? "timeout" : "error" };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    try {
      reader.releaseLock();
    } catch {
      // 超时触发 cancel 时若底层仍在收尾，忽略释放锁的次生报错。
    }
  }
}

/**
 * 兼容面写路由早拒排空中件：只处理已过来源校验和登录闸的 POST /api/datajobs 与 POST /api/datajobs/chunk。
 */
export function compatDrainOnReject(options: DrainOptions = {}): MiddlewareHandler<AppEnv> {
  const maxBytes = options.maxBytes ?? DEFAULT_COMPAT_DRAIN_MAX_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_COMPAT_DRAIN_TIMEOUT_MS;
  return async (c, next) => {
    await next();
    if (c.req.method !== "POST" || !COMPAT_WRITE_PATHS.has(c.req.path)) return;
    if (c.res.status < 400 || c.res.status >= 500) return;
    // 先查申报长度再碰 c.req.raw.body / bodyUsed：明确大于排空上限的请求体（例如几百 MiB 整包写错查询串）
    // 直接跳过，避免触发 @hono/node-server 惰性构造 WHATWG Request / ReadableStream 包装（2026-12-06 T-0112 审查）。
    const declared = parseContentLength(c.req.header("content-length"));
    if (declared !== undefined && declared > maxBytes) return;
    if (c.req.raw.bodyUsed) return;
    const body = c.req.raw.body;
    if (body === null) return;
    await drainBody(body, { maxBytes, timeoutMs });
  };
}
