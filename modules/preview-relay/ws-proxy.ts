import type { IncomingMessage } from "node:http";
import { connect as netConnect } from "node:net";
import type { Duplex } from "node:stream";
import {
  buildUpstreamWsRequest,
  extractCookieValue,
  parsePreviewProxyTarget,
} from "./proxy-headers.ts";
import type { PreviewRelayContext } from "./shared.ts";
import type { PreviewSupervisor } from "./supervisor.ts";

/**
 * 零外部依赖 `node:net` WebSocket 同源双向隧道（PR-12、PR-13、PR-14，设计 D2，2026-12-07）。
 * 强同源 Origin 校验防 CSWSH；Cookie 鉴权 + 工程可见性统一 404；端口池锁定防 SSRF；
 * 剥离 SESSION_COOKIE 并覆写 X-Nexus-* 身份头；实例停机或平台关停时立即销毁全部活跃连接。
 */

export type PreviewWsUpgradeHandler = (req: IncomingMessage, socket: Duplex, head: Buffer) => void;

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
    let connected = false;
    let unregister: () => void = () => undefined;

    const cleanup = (): void => {
      clearTimeout(connectTimer);
      unregister();
      if (!socket.destroyed) socket.destroy();
      if (!upstream.destroyed) upstream.destroy();
    };

    const connectTimer = setTimeout(() => {
      if (!connected) {
        rejectUpgrade(socket, 504, "Gateway Timeout");
        upstream.destroy();
      }
    }, deps.tuning.wsConnectTimeoutMs);
    connectTimer.unref();

    upstream.once("error", () => {
      clearTimeout(connectTimer);
      unregister();
      if (!connected) rejectUpgrade(socket, 502, "Bad Gateway");
      else if (!socket.destroyed) socket.destroy();
    });

    socket.once("error", cleanup);
    socket.once("close", cleanup);
    upstream.once("close", cleanup);

    upstream.once("connect", () => {
      connected = true;
      clearTimeout(connectTimer);
      if (socket.destroyed) {
        upstream.destroy();
        return;
      }
      const current = supervisor.getActiveTarget(project.id);
      if (current === undefined || current.port !== active.port) {
        rejectUpgrade(socket, 503, "Service Unavailable");
        upstream.destroy();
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
      upstream.write(upgradeReq);
      if (head.length > 0) upstream.write(head);

      socket.on("data", () => supervisor.touchActivity(project.id));
      upstream.on("data", () => supervisor.touchActivity(project.id));
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
  };

  return (req, socket, head) => {
    void handleAsync(req, socket, head).catch((err: unknown) => {
      deps.log.error({ err }, "预览 WebSocket 升级处理异常");
      rejectUpgrade(socket, 500, "Internal Server Error");
    });
  };
}
