import { fail, requestProtocol, type AppEnv } from "@nexus/http-kit";
import type { Context } from "hono";
import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import { previewRelayErrorCodes, previewRelayErrorMessages } from "./codes.ts";
import {
  buildUpstreamHttpHeaders,
  extractCookieValue,
  parsePreviewProxyTarget,
  sanitizeUpstreamResponseHeaders,
} from "./proxy-headers.ts";
import type { PreviewRelayContext } from "./shared.ts";
import type { PreviewSupervisor } from "./supervisor.ts";

/**
 * `/preview/{slug}` 与 `/preview/{slug}/*` 同源流式 HTTP/SSE 安全反向代理（PR-12、PR-13、PR-14，2026-12-07）。
 * 严格按 9 步顺序执行：路径防穿越 → 写方法 CSRF → Cookie 鉴权 → 工程可见性 404 → 尾斜杠 302 →
 * 运行态与端口池防 SSRF → 限体与续命 → 剥离 SESSION_COOKIE 并流式转发 → 出站头消毒。
 */

export interface PreviewHttpProxy {
  handle(c: Context<AppEnv>): Promise<Response>;
}

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const NO_BODY_STATUS = new Set([204, 205, 304]);
const NOT_FOUND_MESSAGE = "没有这个工程";

function declaredContentLength(header: string | undefined): number | undefined {
  if (header === undefined || header.trim() === "") return undefined;
  const num = Number(header);
  return Number.isSafeInteger(num) && num >= 0 ? num : undefined;
}

function writeChunk(req: ClientRequest, chunk: Uint8Array): Promise<void> {
  return new Promise((resolve, reject) => {
    if (req.destroyed) {
      reject(new Error("upstream_destroyed"));
      return;
    }
    const ok = req.write(chunk);
    if (ok) {
      resolve();
      return;
    }
    const onDrain = (): void => {
      cleanup();
      resolve();
    };
    const onError = (err: Error): void => {
      cleanup();
      reject(err);
    };
    const onClose = (): void => {
      cleanup();
      reject(new Error("upstream_closed"));
    };
    const cleanup = (): void => {
      req.off("drain", onDrain);
      req.off("error", onError);
      req.off("close", onClose);
    };
    req.once("drain", onDrain);
    req.once("error", onError);
    req.once("close", onClose);
  });
}

async function pumpRequestBody(
  body: ReadableStream<Uint8Array>,
  upstreamReq: ClientRequest,
  maxBytes: number,
  signal: AbortSignal,
): Promise<"ok" | "exceeded" | "aborted" | "upstream_error"> {
  const reader = body.getReader();
  let total = 0;
  try {
    for (;;) {
      if (signal.aborted) {
        await reader.cancel().catch(() => undefined);
        return "aborted";
      }
      const chunk = await reader.read();
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return "exceeded";
      }
      try {
        await writeChunk(upstreamReq, chunk.value);
      } catch {
        await reader.cancel().catch(() => undefined);
        return "upstream_error";
      }
    }
    upstreamReq.end();
    return "ok";
  } catch {
    await reader.cancel().catch(() => undefined);
    return signal.aborted ? "aborted" : "upstream_error";
  }
}

function upstreamBodyToWebStream(
  res: IncomingMessage,
  req: ClientRequest,
  onActivity: () => void,
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      res.on("data", (chunk: Buffer) => {
        onActivity();
        controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      });
      res.once("end", () => {
        try {
          controller.close();
        } catch {
          // 流已关闭。
        }
      });
      res.once("error", (err) => {
        try {
          controller.error(err);
        } catch {
          // 流已终止。
        }
      });
    },
    cancel() {
      res.destroy();
      req.destroy();
    },
  });
}

export function createPreviewHttpProxy(
  ctx: PreviewRelayContext,
  supervisor: PreviewSupervisor,
): PreviewHttpProxy {
  const { deps } = ctx;

  return {
    async handle(c) {
      const requestId = c.get("requestId");
      const method = c.req.method.toUpperCase();

      // 1. 路径解析与防穿越（零 IO，PR-12）：真 HTTP 服务器下优先读原始 incoming.url，
      // 防止 WHATWG new URL() 提前折叠 .. / %2e%2e 绕过穿越检查。
      const incoming = (c.env as { incoming?: { url?: unknown } } | undefined)?.incoming;
      const rawTarget = typeof incoming?.url === "string" ? incoming.url : c.req.raw.url;
      const parsed = parsePreviewProxyTarget(rawTarget);
      if (parsed.kind === "not_found") return fail(c, 404, "not_found", NOT_FOUND_MESSAGE);
      if (parsed.kind === "invalid") {
        return fail(c, 400, "invalid_request", "预览请求路径不合法");
      }

      // 2. 写方法 CSRF 来源校验（PR-14，零读体）
      const protocol = requestProtocol(c);
      const originalHost = c.req.header("host");
      if (!READ_METHODS.has(method)) {
        const ok = deps.originAllowed({
          method,
          origin: c.req.header("origin"),
          publicOrigin: deps.publicOrigin,
          protocol,
          host: originalHost,
        });
        if (!ok) {
          deps.log.warn(
            { requestId, method, slug: parsed.slug, origin: c.req.header("origin") },
            "预览代理写请求来源校验拒绝",
          );
          return fail(
            c,
            403,
            "csrf_origin_mismatch",
            "请求不是从这个系统自己的页面发出来的，已拒绝",
          );
        }
      }

      // 3. 平台会话 Cookie 鉴权（PR-03，零读体、零回环免鉴权）
      const token = extractCookieValue(c.req.header("cookie"), deps.sessionCookieName);
      if (!token) return fail(c, 401, "auth_required", "请先登录");
      const session = await deps.authenticateSession(token);
      if (session === undefined) return fail(c, 401, "auth_required", "请先登录");

      // 4. 工程存在性与可见性统一 404（防枚举，PR-03）
      const project = await deps.projects.bySlug(parsed.slug);
      if (project === undefined) return fail(c, 404, "not_found", NOT_FOUND_MESSAGE);
      const visible = await deps.projects.canSee(
        { id: session.user.id, isAdmin: session.user.isAdmin, groupIds: [...session.groupIds] },
        project.id,
      );
      if (!visible) return fail(c, 404, "not_found", NOT_FOUND_MESSAGE);

      // 5. 裸前缀 `/preview/<slug>` 规范化重定向 `/preview/<slug>/`（PR-12）
      if (parsed.needsTrailingSlash && (method === "GET" || method === "HEAD")) {
        const headers = new Headers({
          location: `/preview/${parsed.slug}/${parsed.rawQuery}`,
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
          "x-frame-options": "SAMEORIGIN",
        });
        return new Response(null, { status: 302, headers });
      }

      // 6. 运行态与端口池范围双重核验防 SSRF（PR-12）
      const active = supervisor.getActiveTarget(project.id);
      if (active === undefined || !deps.portPool.isInRange(active.port)) {
        return fail(
          c,
          503,
          previewRelayErrorCodes.notRunning,
          previewRelayErrorMessages.preview_relay_not_running,
        );
      }

      // 7. 请求体快门限体与活动续命（PR-12、PR-15）
      const declaredLen = declaredContentLength(c.req.header("content-length"));
      if (declaredLen !== undefined && declaredLen > deps.tuning.maxBodyBytes) {
        return fail(
          c,
          413,
          previewRelayErrorCodes.payloadTooLarge,
          previewRelayErrorMessages.preview_relay_payload_too_large,
        );
      }
      supervisor.touchActivity(project.id);

      // 8. 入站头消毒并流式转发至 127.0.0.1:<port>（PR-12、PR-13）
      const upstreamHeaders = buildUpstreamHttpHeaders({
        headers: c.req.raw.headers,
        slug: parsed.slug,
        port: active.port,
        sessionCookieName: deps.sessionCookieName,
        user: session.user,
        protocol,
        originalHost,
        requestId,
      });

      const signal = c.req.raw.signal;
      const reqAc = new AbortController();
      let timedOut = false;
      const upstreamReq = httpRequest({
        host: "127.0.0.1",
        port: active.port,
        method,
        path: parsed.upstreamPath,
        headers: upstreamHeaders,
      });

      const headerTimer = setTimeout(() => {
        timedOut = true;
        reqAc.abort();
        upstreamReq.destroy(new Error("upstream_header_timeout"));
      }, deps.tuning.upstreamHeaderTimeoutMs);
      headerTimer.unref();

      const onClientAbort = (): void => {
        reqAc.abort();
        upstreamReq.destroy();
      };
      if (signal.aborted) onClientAbort();
      else signal.addEventListener("abort", onClientAbort, { once: true });

      const responsePromise = new Promise<
        { kind: "res"; res: IncomingMessage } | { kind: "timeout" } | { kind: "error"; err: Error }
      >((resolve) => {
        upstreamReq.once("response", (res) => {
          clearTimeout(headerTimer);
          resolve({ kind: "res", res });
        });
        upstreamReq.once("error", (err) => {
          clearTimeout(headerTimer);
          resolve(timedOut ? { kind: "timeout" } : { kind: "error", err });
        });
      });

      let bodyExceeded = false;
      const rawBody = method === "GET" || method === "HEAD" ? null : c.req.raw.body;
      let pumpPromise: Promise<void>;
      if (rawBody === null) {
        upstreamReq.end();
        pumpPromise = Promise.resolve();
      } else {
        pumpPromise = pumpRequestBody(
          rawBody,
          upstreamReq,
          deps.tuning.maxBodyBytes,
          reqAc.signal,
        ).then((result) => {
          if (result === "exceeded") {
            bodyExceeded = true;
            clearTimeout(headerTimer);
            upstreamReq.destroy();
          }
        });
      }

      const outcome = await Promise.race([
        responsePromise,
        pumpPromise.then(() => responsePromise),
      ]);
      await pumpPromise;
      signal.removeEventListener("abort", onClientAbort);

      if (bodyExceeded) {
        if (outcome.kind === "res") outcome.res.destroy();
        return fail(
          c,
          413,
          previewRelayErrorCodes.payloadTooLarge,
          previewRelayErrorMessages.preview_relay_payload_too_large,
        );
      }
      if (outcome.kind === "timeout") {
        deps.log.warn({ requestId, slug: parsed.slug }, "预览上游响应头超时");
        return fail(
          c,
          504,
          previewRelayErrorCodes.upstreamTimeout,
          previewRelayErrorMessages.preview_relay_upstream_timeout,
        );
      }
      if (outcome.kind === "error") {
        deps.log.warn({ requestId, slug: parsed.slug, err: outcome.err }, "预览上游连接失败");
        return fail(
          c,
          502,
          previewRelayErrorCodes.upstreamFailed,
          previewRelayErrorMessages.preview_relay_upstream_failed,
        );
      }

      // 9. 出站头消毒与零缓冲流式透传（PR-13）
      const status = outcome.res.statusCode ?? 502;
      const responseHeaders = sanitizeUpstreamResponseHeaders(
        outcome.res.headers,
        parsed.slug,
        active.port,
        deps.sessionCookieName,
      );
      if (method === "HEAD" || NO_BODY_STATUS.has(status)) {
        outcome.res.resume();
        return new Response(null, { status, headers: responseHeaders });
      }
      const stream = upstreamBodyToWebStream(outcome.res, upstreamReq, () =>
        supervisor.touchActivity(project.id),
      );
      return new Response(stream, { status, headers: responseHeaders });
    },
  };
}
