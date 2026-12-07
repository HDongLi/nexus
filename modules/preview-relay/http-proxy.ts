import { fail, requestProtocol, type AppEnv } from "@nexus/http-kit";
import type { Context } from "hono";
import { Agent as HttpAgent, request as httpRequest, type IncomingMessage } from "node:http";
import { previewRelayErrorCodes, previewRelayErrorMessages } from "./codes.ts";
import { pumpRequestBody, upstreamBodyToWebStream } from "./http-stream.ts";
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
      // 显式传入独立直连 Agent，100% 绕过 HTTP_PROXY / NODE_USE_ENV_PROXY=1（2026-12-07 审查修复）。
      const agent = new HttpAgent({ keepAlive: false });
      const upstreamReq = httpRequest({
        host: "127.0.0.1",
        port: active.port,
        method,
        path: parsed.upstreamPath,
        headers: upstreamHeaders,
        agent,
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

      let released = false;
      const releaseResources = (): void => {
        if (released) return;
        released = true;
        clearTimeout(headerTimer);
        reqAc.abort();
        signal.removeEventListener("abort", onClientAbort);
        agent.destroy();
      };

      type Outcome =
        | { kind: "res"; res: IncomingMessage }
        | { kind: "exceeded" }
        | { kind: "timeout" }
        | { kind: "error"; err: Error };
      let settled = false;
      let resolveOutcome!: (value: Outcome) => void;
      const outcomePromise = new Promise<Outcome>((resolve) => {
        resolveOutcome = (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(headerTimer);
          resolve(value);
        };
      });
      upstreamReq.once("response", (res) => resolveOutcome({ kind: "res", res }));
      upstreamReq.once("error", (err) =>
        resolveOutcome(timedOut ? { kind: "timeout" } : { kind: "error", err }),
      );
      upstreamReq.once("close", () =>
        resolveOutcome(
          timedOut ? { kind: "timeout" } : { kind: "error", err: new Error("upstream_closed") },
        ),
      );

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
            resolveOutcome({ kind: "exceeded" });
            upstreamReq.destroy();
          }
        });
      }

      const outcome = await outcomePromise;
      if (outcome.kind !== "res") {
        reqAc.abort();
        upstreamReq.destroy();
        await pumpPromise;
        releaseResources();
        if (outcome.kind === "exceeded") {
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
        deps.log.warn({ requestId, slug: parsed.slug, err: outcome.err }, "预览上游连接失败");
        return fail(
          c,
          502,
          previewRelayErrorCodes.upstreamFailed,
          previewRelayErrorMessages.preview_relay_upstream_failed,
        );
      }

      // 9. 出站头消毒与零缓冲流式透传（PR-13）；不等待慢请求体 pumpPromise，防上游早回响应死锁。
      const status = outcome.res.statusCode ?? 502;
      const responseHeaders = sanitizeUpstreamResponseHeaders(
        outcome.res.headers,
        parsed.slug,
        active.port,
        deps.sessionCookieName,
      );
      if (method === "HEAD" || NO_BODY_STATUS.has(status)) {
        reqAc.abort();
        outcome.res.once("end", releaseResources);
        outcome.res.once("close", releaseResources);
        outcome.res.resume();
        if (outcome.res.readableEnded || outcome.res.destroyed) releaseResources();
        return new Response(null, { status, headers: responseHeaders });
      }
      const stream = upstreamBodyToWebStream(
        outcome.res,
        upstreamReq,
        () => supervisor.touchActivity(project.id),
        releaseResources,
      );
      return new Response(stream, { status, headers: responseHeaders });
    },
  };
}
