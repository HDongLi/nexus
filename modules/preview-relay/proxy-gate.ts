import { extractCookieValue } from "./proxy-headers.ts";
import type { PreviewAuthSession, ResolvedPreviewRelayDeps } from "./shared.ts";
import type { PreviewSupervisor } from "./supervisor.ts";

/**
 * HTTP 与 WebSocket 反向代理共享 4 步访问门禁（#152 审查收拢，PR-03、PR-12，2026-12-10）：
 * 1. 平台会话 Cookie 鉴权（零回环免鉴权）；
 * 2. 工程短名查找（不存在统一 404）；
 * 3. 调用者可见性校验（不可见统一同字 404 防枚举）；
 * 4. 运行态句柄与端口池范围双重核验防 SSRF（HTTP 裸前缀 GET/HEAD 可在通过前 3 步后先行回 302）。
 */

export type ProxyGateDeps = Pick<
  ResolvedPreviewRelayDeps,
  "sessionCookieName" | "authenticateSession" | "projects" | "portPool"
>;

export type ProxyGateSupervisor = Pick<PreviewSupervisor, "getActiveTarget">;

export interface ProxyGateInput {
  cookieHeader: string | undefined;
  slug: string;
  redirectBarePrefix?: boolean | undefined;
}

export type ProxyGateResult =
  | { kind: "ok"; projectId: string; port: number; session: PreviewAuthSession }
  | { kind: "redirect_slash" }
  | { kind: "unauthorized" }
  | { kind: "not_found" }
  | { kind: "not_running" };

export async function authorizePreviewProxyAccess(
  deps: ProxyGateDeps,
  supervisor: ProxyGateSupervisor,
  input: ProxyGateInput,
): Promise<ProxyGateResult> {
  const token = extractCookieValue(input.cookieHeader, deps.sessionCookieName);
  if (!token) return { kind: "unauthorized" };
  const session = await deps.authenticateSession(token);
  if (session === undefined) return { kind: "unauthorized" };

  const project = await deps.projects.bySlug(input.slug);
  if (project === undefined) return { kind: "not_found" };
  const visible = await deps.projects.canSee(
    { id: session.user.id, isAdmin: session.user.isAdmin, groupIds: [...session.groupIds] },
    project.id,
  );
  if (!visible) return { kind: "not_found" };

  if (input.redirectBarePrefix === true) {
    return { kind: "redirect_slash" };
  }

  const active = supervisor.getActiveTarget(project.id);
  if (active === undefined || !deps.portPool.isInRange(active.port)) {
    return { kind: "not_running" };
  }

  return { kind: "ok", projectId: project.id, port: active.port, session };
}
