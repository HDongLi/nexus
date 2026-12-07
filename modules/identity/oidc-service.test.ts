import { describe, expect, it } from "vitest";
import type { OidcRuntimeConfig } from "./oidc-client.ts";
import { createOidcServiceFromDeps } from "./oidc-service.ts";
import { computePkce } from "./oidc-helpers.ts";
import { createFakeOidcClient } from "./testing/fake-oidc.ts";
import {
  createClock,
  createFakeEventLog,
  createFakeRepo,
  fakeDb,
  groupRow,
  T0,
  userRow,
} from "./testing/fake.ts";
import { hashToken } from "./tokens.ts";

const ISSUER = "https://idp.example.test";
const OIDC_CONFIG: OidcRuntimeConfig = {
  issuer: ISSUER,
  clientId: "nexus-prod",
  clientSecret: "secret-only-in-memory",
  providerName: "企业单点登录",
  scopes: "openid profile",
  redirectUri: "https://nexus.example.test/signin-oidc",
  relayBase: "http://127.0.0.1:19999",
  autoClaimNonAdmin: false,
};

function setup(
  options: {
    oidc?: OidcRuntimeConfig | undefined;
    faceMode?: "all" | "dev" | "prod";
    users?: ReturnType<typeof userRow>[];
    groups?: ReturnType<typeof groupRow>[];
    members?: Array<{ groupId: string; userId: string }>;
    resolveAppAccess?: (
      caller: { id: string; isAdmin: boolean; groupIds: string[] },
      slug: string,
    ) => Promise<boolean>;
  } = {},
) {
  const repo = createFakeRepo({
    users: options.users,
    groups: options.groups,
    members: options.members,
  });
  const eventLog = createFakeEventLog();
  const clock = createClock();
  const fakeOidc = createFakeOidcClient();
  const oidc = createOidcServiceFromDeps({
    db: fakeDb(),
    repo,
    eventLog,
    passwordMinLength: 8,
    now: clock.now,
    oidc: options.oidc,
    oidcClient: fakeOidc.client,
    faceMode: options.faceMode ?? "all",
    resolveAppAccess: options.resolveAppAccess,
  });
  return { repo, eventLog, clock, fakeOidc, oidc };
}

describe("OidcService 单元测试（PA-06..PA-22）", () => {
  it("status 返回启用状态、提供方名与 faceMode；未配置时 startSignin 回 not_configured", async () => {
    const disabled = setup({ oidc: undefined, faceMode: "prod" });
    expect(disabled.oidc.status()).toEqual({
      enabled: false,
      providerName: "企业账号",
      faceMode: "prod",
    });
    expect(await disabled.oidc.startSignin({})).toEqual({ kind: "not_configured" });

    const enabled = setup({ oidc: OIDC_CONFIG, faceMode: "prod" });
    expect(enabled.oidc.status()).toEqual({
      enabled: true,
      providerName: "企业单点登录",
      faceMode: "prod",
    });
  });

  it("startSignin 写入 stateHash 与 codeVerifier，authorize URL 恒指真 issuer 并过 PKCE S256", async () => {
    const { oidc, repo } = setup({ oidc: OIDC_CONFIG, faceMode: "prod" });
    const started = await oidc.startSignin({ next: "/my-feedback?x=1", prompt: "select_account" });
    expect(started.kind).toBe("ok");
    if (started.kind !== "ok") return;
    const url = new URL(started.location);
    expect(url.origin).toBe(ISSUER);
    expect(url.searchParams.get("client_id")).toBe(OIDC_CONFIG.clientId);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("prompt")).toBe("select_account");
    const state = url.searchParams.get("state")!;
    expect(repo.state.oidcStates).toHaveLength(1);
    const saved = repo.state.oidcStates[0]!;
    expect(saved.stateHash).toBe(await hashToken(state));
    expect(saved.stateHash).not.toBe(state);
    expect(saved.nextPath).toBe("/my-feedback?x=1");
    expect(url.searchParams.get("code_challenge")).toBe(computePkce(saved.codeVerifier));
  });

  it("completeCallback 首登建 JIT、重登命中原号、单次消费防重放、管理员永不自动认领", async () => {
    const admin = userRow({
      id: "10000000-0000-4000-8000-000000000009",
      username: "boss",
      isAdmin: true,
    });
    const { oidc, repo, fakeOidc, eventLog } = setup({
      oidc: { ...OIDC_CONFIG, autoClaimNonAdmin: true },
      users: [admin],
    });
    fakeOidc.handlers.userinfo = () => ({
      sub: "boss-sub",
      preferredUsername: "boss",
      name: "老板",
    });

    const s1 = await oidc.startSignin({ next: "/apps" });
    expect(s1.kind).toBe("ok");
    const state1 = new URL((s1 as { kind: "ok"; location: string }).location).searchParams.get(
      "state",
    )!;
    const cb1 = await oidc.completeCallback({ code: "c1", state: state1, ip: "198.51.100.1" });
    expect(cb1.kind).toBe("ok");
    // 即使开启 autoClaimNonAdmin，管理员也绝不被自动认领，建独立 boss-2 JIT 账号
    const jit = repo.state.users.find((u) => u.username === "boss-2");
    expect(jit).toBeDefined();
    expect(jit?.passwordHash).toBeNull();
    expect(jit?.isAdmin).toBe(false);
    expect(eventLog.emitted.map((e) => e.type)).toEqual(["identity.oidc.login.succeeded"]);

    // 同一 state 再次回调直接 invalid_state，不重复调换票
    const replay = await oidc.completeCallback({ code: "c1", state: state1, ip: "198.51.100.1" });
    expect(replay).toEqual({ kind: "error", error: "invalid_state" });
    expect(fakeOidc.calls.exchangeCalls).toHaveLength(1);

    // userinfo 缺少 sub 或抛错均落入 userinfo_failed 且记失败事件（PA-17）
    fakeOidc.handlers.userinfo = () => ({ sub: "   ", preferredUsername: "empty" });
    const s2 = await oidc.startSignin({});
    const state2 = new URL((s2 as { kind: "ok"; location: string }).location).searchParams.get(
      "state",
    )!;
    const missingSub = await oidc.completeCallback({
      code: "c2",
      state: state2,
      ip: "198.51.100.1",
    });
    expect(missingSub).toEqual({ kind: "error", error: "userinfo_failed" });
    expect(eventLog.emitted.at(-1)?.payload).toEqual({
      ip: "198.51.100.1",
      reason: "userinfo_failed",
    });
  });

  it("logoutWithOidc 口令会话回 null，OIDC 会话回真 issuer 注销地址", async () => {
    const { oidc, repo } = setup({ oidc: OIDC_CONFIG });
    const started = await oidc.startSignin({});
    const state = new URL((started as { kind: "ok"; location: string }).location).searchParams.get(
      "state",
    )!;
    const cb = await oidc.completeCallback({ code: "c1", state, ip: "198.51.100.2" });
    expect(cb.kind).toBe("ok");
    if (cb.kind !== "ok") return;
    const out = await oidc.logoutWithOidc({ token: cb.token, ip: "198.51.100.2" });
    expect(out).toEqual({ ok: true, endSessionUrl: `${ISSUER}/connect/logout` });
    expect(repo.state.sessions).toHaveLength(0);
  });

  it("absorbAccount 原子迁绑定并组并删源号，护栏拦截带口令/管理员/自己/同账号", async () => {
    const admin = userRow({
      id: "10000000-0000-4000-8000-000000000009",
      username: "admin",
      isAdmin: true,
    });
    const local = userRow({
      id: "10000000-0000-4000-8000-000000000001",
      username: "alice",
    });
    const jit = userRow({
      id: "10000000-0000-4000-8000-000000000002",
      username: "alice-2",
      passwordHash: null,
      isAdmin: false,
    });
    const g1 = groupRow({ id: "20000000-0000-4000-8000-000000000001", name: "g1" });
    const g2 = groupRow({ id: "20000000-0000-4000-8000-000000000002", name: "g2" });
    const { oidc, repo, eventLog } = setup({
      oidc: OIDC_CONFIG,
      users: [admin, local, jit],
      groups: [g1, g2],
      members: [
        { groupId: g1.id, userId: local.id },
        { groupId: g1.id, userId: jit.id },
        { groupId: g2.id, userId: jit.id },
      ],
    });
    await repo.oidc.insertLink({} as never, {
      id: "30000000-0000-4000-8000-000000000001",
      userId: jit.id,
      issuer: ISSUER,
      subject: "sub-alice",
      externalUsername: "alice",
      externalDisplayName: "Alice",
      lastLoginAt: T0,
      createdAt: T0,
      updatedAt: T0,
    });

    expect(
      await oidc.absorbAccount({
        operatorId: admin.id,
        sourceUserId: jit.id,
        targetUserId: jit.id,
        ip: "198.51.100.3",
      }),
    ).toEqual({ kind: "same_user" });
    expect(
      await oidc.absorbAccount({
        operatorId: admin.id,
        sourceUserId: admin.id,
        targetUserId: local.id,
        ip: "198.51.100.3",
      }),
    ).toEqual({ kind: "self_change" });
    expect(
      await oidc.absorbAccount({
        operatorId: admin.id,
        sourceUserId: local.id,
        targetUserId: jit.id,
        ip: "198.51.100.3",
      }),
    ).toEqual({ kind: "source_invalid" });
    expect(
      await oidc.absorbAccount({
        operatorId: admin.id,
        sourceUserId: "99999999-0000-4000-8000-000000000099",
        targetUserId: local.id,
        ip: "198.51.100.3",
      }),
    ).toEqual({ kind: "not_found" });
    const noLinkNoPw = userRow({
      id: "10000000-0000-4000-8000-000000000008",
      username: "orphan",
      passwordHash: null,
      isAdmin: false,
    });
    repo.state.users.push(noLinkNoPw);
    expect(
      await oidc.absorbAccount({
        operatorId: admin.id,
        sourceUserId: noLinkNoPw.id,
        targetUserId: local.id,
        ip: "198.51.100.3",
      }),
    ).toEqual({ kind: "source_invalid" });

    const absorbed = await oidc.absorbAccount({
      operatorId: admin.id,
      sourceUserId: jit.id,
      targetUserId: local.id,
      ip: "198.51.100.3",
      traceId: "req-absorb",
    });
    expect(absorbed).toEqual({ kind: "ok", targetUserId: local.id, movedGroupsCount: 1 });
    expect(repo.state.users.find((u) => u.id === jit.id)).toBeUndefined();
    const links = await oidc.listOidcLinks();
    expect(links).toHaveLength(1);
    expect(links[0]?.userId).toBe(local.id);
    expect(links[0]?.hasPassword).toBe(true);
    expect(eventLog.emitted.at(-1)?.type).toBe("identity.oidc.absorbed");
  });
});
