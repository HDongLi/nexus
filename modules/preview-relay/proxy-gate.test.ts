import { describe, expect, it } from "vitest";
import { createPortPool } from "./ports.ts";
import { authorizePreviewProxyAccess, type ProxyGateDeps } from "./proxy-gate.ts";
import type { PreviewAuthSession } from "./shared.ts";

describe("HTTP 与 WebSocket 共享 4 步代理访问门禁（PR-03、PR-12，2026-12-10）", () => {
  const aliceSession: PreviewAuthSession = {
    user: { id: "u-alice", username: "alice", isAdmin: false },
    groupIds: ["g-1"],
  };

  function makeHarness(overrides?: { visible?: boolean; activePort?: number | undefined }): {
    deps: ProxyGateDeps;
    activePort: () => number | undefined;
  } {
    const visible = overrides?.visible ?? true;
    const activePort = () => overrides?.activePort;
    const deps: ProxyGateDeps = {
      sessionCookieName: "nexus_session",
      authenticateSession: async (token) => (token === "valid-tok" ? aliceSession : undefined),
      projects: {
        list: async () => [],
        canSee: async (caller, projectId) =>
          visible &&
          caller.id === "u-alice" &&
          caller.groupIds.includes("g-1") &&
          projectId === "p-1",
        slugOf: async (projectId) => (projectId === "p-1" ? "demo" : undefined),
        bySlug: async (slug) => (slug === "demo" ? { id: "p-1" } : undefined),
      },
      portPool: createPortPool({ portMin: 19100, portMax: 19110 }),
    };
    return { deps, activePort };
  }

  it("缺少会话 Cookie 或令牌失效时回 unauthorized", async () => {
    const { deps } = makeHarness({ activePort: 19105 });
    const sup = {
      getActiveTarget: () => ({ status: "running" as const, port: 19105, slug: "demo" }),
    };

    expect(
      await authorizePreviewProxyAccess(deps, sup, {
        cookieHeader: "other_cookie=1",
        slug: "demo",
        redirectBarePrefix: true,
      }),
    ).toEqual({ kind: "unauthorized" });

    expect(
      await authorizePreviewProxyAccess(deps, sup, {
        cookieHeader: "nexus_session=expired-tok",
        slug: "demo",
      }),
    ).toEqual({ kind: "unauthorized" });
  });

  it("短名不存在或调用者无可见权时统一回 not_found（防枚举）", async () => {
    const sup = {
      getActiveTarget: () => ({ status: "running" as const, port: 19105, slug: "demo" }),
    };

    const missing = makeHarness({ activePort: 19105 });
    expect(
      await authorizePreviewProxyAccess(missing.deps, sup, {
        cookieHeader: "nexus_session=valid-tok",
        slug: "unknown-app",
        redirectBarePrefix: true,
      }),
    ).toEqual({ kind: "not_found" });

    const hidden = makeHarness({ visible: false, activePort: 19105 });
    expect(
      await authorizePreviewProxyAccess(hidden.deps, sup, {
        cookieHeader: "nexus_session=valid-tok",
        slug: "demo",
        redirectBarePrefix: true,
      }),
    ).toEqual({ kind: "not_found" });
  });

  it("鉴权与可见性通过后：裸前缀先行回 redirect_slash；未运行或端口越界防 SSRF 回 not_running；正常在跑回 ok", async () => {
    const { deps } = makeHarness();

    // 裸前缀 GET/HEAD 即便实例未在跑，也在通过鉴权与可见性后返回 redirect_slash
    expect(
      await authorizePreviewProxyAccess(
        deps,
        { getActiveTarget: () => undefined },
        { cookieHeader: "nexus_session=valid-tok", slug: "demo", redirectBarePrefix: true },
      ),
    ).toEqual({ kind: "redirect_slash" });

    // 未运行 -> not_running
    expect(
      await authorizePreviewProxyAccess(
        deps,
        { getActiveTarget: () => undefined },
        { cookieHeader: "nexus_session=valid-tok", slug: "demo" },
      ),
    ).toEqual({ kind: "not_running" });

    // 端口越出池范围（防 SSRF 第二道锁）-> not_running
    expect(
      await authorizePreviewProxyAccess(
        deps,
        { getActiveTarget: () => ({ status: "running" as const, port: 8080, slug: "demo" }) },
        { cookieHeader: "nexus_session=valid-tok", slug: "demo" },
      ),
    ).toEqual({ kind: "not_running" });

    // 在跑且端口在池内 -> ok
    expect(
      await authorizePreviewProxyAccess(
        deps,
        { getActiveTarget: () => ({ status: "running" as const, port: 19105, slug: "demo" }) },
        { cookieHeader: "nexus_session=valid-tok; app_pref=dark", slug: "demo" },
      ),
    ).toEqual({
      kind: "ok",
      projectId: "p-1",
      port: 19105,
      session: aliceSession,
    });
  });
});
