import type { IncomingMessage } from "node:http";
import { connect as netConnect } from "node:net";
import type { Duplex } from "node:stream";
import {
  buildUpstreamWsRequest,
  extractCookieValue,
  parsePreviewProxyTarget,
  rewriteLocationHeader,
  rewriteSetCookieHeader,
} from "./proxy-headers.ts";
import type { PreviewRelayContext } from "./shared.ts";
import type { PreviewSupervisor } from "./supervisor.ts";

/**
 * 零外部依赖 `node:net` WebSocket 同源双向隧道（PR-12、PR-13、PR-14，设计 D2，2026-12-07）。
 * 强同源 Origin 校验防 CSWSH；Cookie 鉴权 + 工程可见性统一 404；端口池锁定防 SSRF；
 * 剥离 SESSION_COOKIE 并覆写 X-Nexus-* 身份头；双向 pipe 前有界解析并消毒上游升级响应头
 * （防 101/3xx Set-Cookie 会话固定与 Location 端口泄露，2026-12-07 审查修复）；
 * 实例停机或平台关停时立即销毁全部活跃连接。
 */

export type PreviewWsUpgradeHandler = (req: IncomingMessage, socket: Duplex, head: Buffer) => void;

const MAX_WS_RESPONSE_HEAD_BYTES = 32 * 1024;
const HEADER_TERMINATOR = Buffer.from("\r\n\r\n", "latin1");
const HTTP_STATUS_LINE = /^HTTP\/1\.[01] (\d{3})(?: [^\r\n]*)?$/u;
const HEADER_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;

export type SanitizedWsResponseHead =
  | { ok: true; statusCode: number; head: string }
  | { ok: false };

/**
 * 消毒上游 WebSocket 升级 HTTP/1.1 响应头（PR-04、PR-13，2026-12-07 审查修复）：
 * 无论 101 升级还是 3xx/4xx 拒连，均逐条剔除平台 SESSION_COOKIE、收窄其余 Set-Cookie 路径并剥离 Domain、
 * 改写 Location 消除回环端口泄露；响应头畸形或含控制字符时返回 ok=false 触发 502 销毁。
 */
export function sanitizeUpstreamWsResponseHead(
  rawHead: string,
  slug: string,
  port: number,
  sessionCookieName: string,
): SanitizedWsResponseHead {
  if (rawHead.includes("\0")) return { ok: false };
  const lines = rawHead.split("\r\n");
  const statusLine = lines[0] ?? "";
  const match = HTTP_STATUS_LINE.exec(statusLine);
  if (match === null) return { ok: false };
  const statusCode = Number(match[1]);

  const out: string[] = [statusLine];
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(":");
    if (colon <= 0) return { ok: false };
    const rawName = line.slice(0, colon);
    const rawValue = line.slice(colon + 1).trim();
    if (
      !HEADER_TOKEN.test(rawName) ||
      rawValue.includes("\0") ||
      rawValue.includes("\r") ||
      rawValue.includes("\n")
    ) {
      return { ok: false };
    }
    const lower = rawName.toLowerCase();
    if (lower === "set-cookie") {
      const rewritten = rewriteSetCookieHeader(rawValue, slug, sessionCookieName);
      if (rewritten !== undefined) out.push(`Set-Cookie: ${rewritten}`);
      continue;
    }
    if (lower === "location") {
      out.push(`Location: ${rewriteLocationHeader(rawValue, slug, port)}`);
      continue;
    }
    if (statusCode !== 101 && lower === "connection") continue;
    out.push(`${rawName}: ${rawValue}`);
  }
  if (statusCode !== 101) out.push("Connection: close");
  return { ok: true, statusCode, head: `${out.join("\r\n")}\r\n\r\n` };
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  if (!socket.destroyed && socket.writable) {
    socket.write(`HTTP/1.1 ${String(status)} ${reason}\r\nConnection: close\r\n\r\n`);
  }
  socket.destroy();
}

function headerString(value: string | string[] | undefined): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value[0];
  return undefined;
}

function requestProtoOf(req: IncomingMessage): "http" | "https" {
  const raw = headerString(req.headers["x-forwarded-proto"]);
  const lastHop = raw?.split(",").pop()?.trim().toLowerCase();
  return lastHop === "https" ? "https" : "http";
}

export function createPreviewWsProxy(
  ctx: PreviewRelayContext,
  supervisor: PreviewSupervisor,
): PreviewWsUpgradeHandler {
  const { deps } = ctx;

  const handleAsync = async (req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> => {
    const rawUrl = req.url ?? "";
    const parsed = parsePreviewProxyTarget(rawUrl);
    if (parsed.kind === "not_found") {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }
    if (parsed.kind === "invalid") {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }

    // 1. 强同源 Origin 校验防跨站 WebSocket 劫持（CSWSH，PR-14）：缺失或异源一律 403。
    const origin = headerString(req.headers.origin)?.trim();
    const protocol = requestProtoOf(req);
    const host = headerString(req.headers.host);
    if (
      origin === undefined ||
      origin === "" ||
      !deps.originAllowed({
        method: "POST",
        origin,
        publicOrigin: deps.publicOrigin,
        protocol,
        host,
      })
    ) {
      deps.log.warn({ slug: parsed.slug, origin }, "预览 WebSocket 升级来源校验拒绝");
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }

    // 2. 会话 Cookie 鉴权（零回环免鉴权，PR-03）
    const token = extractCookieValue(headerString(req.headers.cookie), deps.sessionCookieName);
    if (!token) {
      rejectUpgrade(socket, 401, "Unauthorized");
      return;
    }
    const session = await deps.authenticateSession(token);
    if (session === undefined) {
      rejectUpgrade(socket, 401, "Unauthorized");
      return;
    }

    // 3. 工程存在性与可见性统一 404（防枚举，PR-03）
    const project = await deps.projects.bySlug(parsed.slug);
    if (project === undefined) {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }
    const visible = await deps.projects.canSee(
      { id: session.user.id, isAdmin: session.user.isAdmin, groupIds: [...session.groupIds] },
      project.id,
    );
    if (!visible) {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }

    // 4. 运行态与端口池范围双重核验防 SSRF（PR-12）
    const active = supervisor.getActiveTarget(project.id);
    if (active === undefined || !deps.portPool.isInRange(active.port)) {
      rejectUpgrade(socket, 503, "Service Unavailable");
      return;
    }
    if (socket.destroyed) return;

    // 5. 建回环 TCP 原始隧道并登记活跃连接，停机/关停立即销毁（PR-14、PR-16）
    const upstream = netConnect({ host: "127.0.0.1", port: active.port });
    let handshakeDone = false;
    let unregister: () => void = () => undefined;

    const cleanup = (): void => {
      handshakeDone = true;
      clearTimeout(connectTimer);
      unregister();
      if (!socket.destroyed) socket.destroy();
      if (!upstream.destroyed) upstream.destroy();
    };

    const failOnce = (status: number, reason: string): void => {
      if (handshakeDone) return;
      handshakeDone = true;
      clearTimeout(connectTimer);
      unregister();
      rejectUpgrade(socket, status, reason);
      if (!upstream.destroyed) upstream.destroy();
    };

    const connectTimer = setTimeout(() => {
      failOnce(504, "Gateway Timeout");
    }, deps.tuning.wsConnectTimeoutMs);
    connectTimer.unref();

    upstream.once("error", () => {
      if (!handshakeDone) failOnce(502, "Bad Gateway");
      else cleanup();
    });

    socket.once("error", cleanup);
    socket.once("close", cleanup);
    upstream.once("close", cleanup);

    upstream.once("connect", () => {
      if (socket.destroyed || handshakeDone) {
        cleanup();
        return;
      }
      const current = supervisor.getActiveTarget(project.id);
      if (current === undefined || current.port !== active.port) {
        failOnce(503, "Service Unavailable");
        return;
      }
      unregister = supervisor.registerWsSocket(project.id, cleanup);
      supervisor.touchActivity(project.id);

      const upgradeReq = buildUpstreamWsRequest({
        rawHeaders: req.rawHeaders,
        upstreamPath: parsed.upstreamPath,
        slug: parsed.slug,
        port: active.port,
        sessionCookieName: deps.sessionCookieName,
        user: session.user,
        protocol,
        originalHost: host,
      });

      let headBuf: Buffer = Buffer.alloc(0);
      const onPrematureEnd = (): void => {
        failOnce(502, "Bad Gateway");
      };
      const onHeadData = (chunk: Buffer): void => {
        if (handshakeDone) return;
        headBuf = headBuf.length === 0 ? chunk : Buffer.concat([headBuf, chunk]);
        const headerEnd = headBuf.indexOf(HEADER_TERMINATOR);
        if (headerEnd < 0) {
          if (headBuf.length > MAX_WS_RESPONSE_HEAD_BYTES) failOnce(502, "Bad Gateway");
          return;
        }
        if (headerEnd > MAX_WS_RESPONSE_HEAD_BYTES) {
          failOnce(502, "Bad Gateway");
          return;
        }

        upstream.off("data", onHeadData);
        upstream.off("end", onPrematureEnd);
        clearTimeout(connectTimer);

        const rawHead = headBuf.subarray(0, headerEnd).toString("latin1");
        const trailing = headBuf.subarray(headerEnd + HEADER_TERMINATOR.length);
        const sanitized = sanitizeUpstreamWsResponseHead(
          rawHead,
          parsed.slug,
          active.port,
          deps.sessionCookieName,
        );
        if (!sanitized.ok) {
          failOnce(502, "Bad Gateway");
          return;
        }
        handshakeDone = true;
        if (socket.destroyed) {
          cleanup();
          return;
        }
        socket.write(sanitized.head, "latin1");
        if (trailing.length > 0) socket.write(trailing);

        supervisor.touchActivity(project.id);
        upstream.on("data", () => supervisor.touchActivity(project.id));
        upstream.pipe(socket);
        if (sanitized.statusCode === 101) {
          socket.on("data", () => supervisor.touchActivity(project.id));
          socket.pipe(upstream);
        } else {
          upstream.end();
        }
      };

      upstream.on("data", onHeadData);
      upstream.once("end", onPrematureEnd);
      upstream.write(upgradeReq);
      if (head.length > 0) upstream.write(head);
    });
  };

  return (req, socket, head) => {
    void handleAsync(req, socket, head).catch((err: unknown) => {
      deps.log.error({ err }, "预览 WebSocket 升级处理异常");
      rejectUpgrade(socket, 500, "Internal Server Error");
    });
  };
}
