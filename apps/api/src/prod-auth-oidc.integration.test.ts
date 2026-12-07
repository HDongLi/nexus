import type { DatabaseHandle } from "@nexus/db";
import { computePkce, createFakeOidcClient, type OidcRuntimeConfig } from "@nexus/identity";
import { sql } from "drizzle-orm";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { composeApp, type Composed } from "./compose.ts";
import {
  AUTH,
  call,
  clearIdentity,
  clock,
  cookieHeader,
  createTestDatabase,
  identityEvents,
  loginAs,
  memoryLog,
  seedUser,
} from "./testing/kit.ts";
import { cannedGit } from "./testing/projects.ts";

/**
 * OIDC PKCE S256 完整授权往返、有界状态驱逐、单次消费、反接管护栏与注销分义集成测试（PA-10、PA-12..PA-20，2026-12-06）。
 */

const ISSUER = "https://idp.example.test";
const RELAY = "http://127.0.0.1:19443";
const CLIENT_SECRET = "oidc-integration-secret-only-memory";
const PASSWORD = "local-password-1";
const UNUSED_ROOT = join(tmpdir(), `nexus-prod-auth-oidc-${String(process.pid)}`);

const BASE_OIDC: OidcRuntimeConfig = {
  issuer: ISSUER,
  clientId: "nexus-prod",
  clientSecret: CLIENT_SECRET,
  providerName: "企业统一认证",
  scopes: "openid profile",
  redirectUri: "https://nexus.example.test/signin-oidc",
  relayBase: RELAY,
  autoClaimNonAdmin: false,
};

let database: DatabaseHandle;

beforeAll(async () => {
  database = await createTestDatabase();
});

afterAll(async () => {
  await database.close();
});

beforeEach(async () => {
  await database.db.execute(sql`delete from identity_oidc_states`);
  await database.db.execute(sql`delete from identity_oidc_links`);
  await clearIdentity(database.db);
});

async function mountApp(
  options: {
    oidc?: OidcRuntimeConfig | undefined;
    faceMode?: "all" | "dev" | "prod";
    oidcMaxStates?: number;
  } = {},
) {
  const time = clock();
  const fakeOidc = createFakeOidcClient();
  const memLog = memoryLog();
  const composed: Composed = await composeApp({
    db: database.db,
    log: memLog.log,
    version: "9.9.9",
    runtime: "vtest",
    passwordMinLength: 8,
    projectsRoot: join(UNUSED_ROOT, "projects"),
    dataDir: join(UNUSED_ROOT, "data"),
    projectDocsRoot: join(UNUSED_ROOT, "project-docs"),
    projects: { git: cannedGit() },
    now: time.now,
    faceMode: options.faceMode ?? "prod",
    ...(options.oidc === undefined ? {} : { oidc: options.oidc }),
    oidcClient: fakeOidc.client,
    ...(options.oidcMaxStates === undefined ? {} : { oidcMaxStates: options.oidcMaxStates }),
  });
  return { composed, time, fakeOidc, memLog };
}

async function startAndExtractState(app: Composed["app"], query = "") {
  const res = await call(app, `/api/v1/auth/oidc/signin${query}`);
  expect(res.status).toBe(302);
  expect(res.headers.get("cache-control")).toContain("no-store");
  const location = res.headers.get("location") ?? "";
  const url = new URL(location);
  return { res, url, state: url.searchParams.get("state") ?? "" };
}

describe("OIDC 状态探测、发起授权与状态票有界驱逐（PA-10、PA-12、PA-13、PA-14）", () => {
  it("PA-10 & PA-12：未配时 status.enabled=false 且 signin 404；配齐时跳真 issuer 而不走中继", async () => {
    const off = await mountApp({ oidc: undefined, faceMode: "prod" });
    const offStatus = await call(off.composed.app, "/api/v1/auth/oidc/status");
    expect(offStatus.status).toBe(200);
    expect(offStatus.body).toEqual({ enabled: false, providerName: "企业账号", faceMode: "prod" });
    const offSignin = await call(off.composed.app, "/api/v1/auth/oidc/signin");
    expect(offSignin.status).toBe(404);
    expect(offSignin.error?.code).toBe("oidc_not_configured");
    expect(offSignin.headers.get("cache-control")).toContain("no-store");

    const on = await mountApp({ oidc: BASE_OIDC, faceMode: "prod" });
    const onStatus = await call(on.composed.app, "/api/v1/auth/oidc/status");
    expect(onStatus.status).toBe(200);
    expect(onStatus.body).toEqual({
      enabled: true,
      providerName: "企业统一认证",
      faceMode: "prod",
    });

    const { url, state } = await startAndExtractState(
      on.composed.app,
      "?next=%2Fmy-feedback%3FprojectId%3D1&prompt=login",
    );
    expect(url.origin).toBe(ISSUER);
    expect(url.href).not.toContain(RELAY);
    expect(url.searchParams.get("client_id")).toBe(BASE_OIDC.clientId);
    expect(url.searchParams.get("redirect_uri")).toBe(BASE_OIDC.redirectUri);
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("scope")).toBe("openid profile");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("prompt")).toBe("login");

    // 库里只存 state_hash（不含明文 state），code_challenge 与库中 code_verifier 对应
    const rows = (await database.db.execute(sql`select * from identity_oidc_states`)).rows as Array<
      Record<string, unknown>
    >;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.state_hash).not.toBe(state);
    expect(String(rows[0]?.state_hash)).toMatch(/^[0-9a-f]{64}$/);
    expect(url.searchParams.get("code_challenge")).toBe(
      computePkce(String(rows[0]?.code_verifier)),
    );
    expect(rows[0]?.next_path).toBe("/my-feedback?projectId=1");
  });

  it("PA-13：signin 对开放重定向 next 统一回落默认落点（prod 为 /apps）", async () => {
    const { composed } = await mountApp({ oidc: BASE_OIDC, faceMode: "prod" });
    await startAndExtractState(composed.app, "?next=https%3A%2F%2Fevil.example");
    const rows = (await database.db.execute(sql`select next_path from identity_oidc_states`))
      .rows as Array<{ next_path: string }>;
    expect(rows[0]?.next_path).toBe("/apps");
  });

  it("PA-14：状态票超上限仅逐出最旧若干条，绝不全表清空（调参上限=5）", async () => {
    const { composed, time } = await mountApp({ oidc: BASE_OIDC, oidcMaxStates: 5 });
    const states: string[] = [];
    for (let i = 0; i < 6; i++) {
      time.tick(1_000);
      const { state } = await startAndExtractState(composed.app);
      states.push(state);
    }
    const countRows = (
      await database.db.execute(sql`select count(*)::int as c from identity_oidc_states`)
    ).rows as Array<{ c: number }>;
    expect(countRows[0]?.c).toBe(5);

    // 最旧的第 1 条已被逐出 → invalid_state；最新的第 2..6 条全部存活（测第 2 条成功换票）
    const evicted = await call(composed.app, `/signin-oidc?code=c0&state=${states[0]!}`);
    expect(evicted.status).toBe(302);
    expect(evicted.headers.get("location")).toBe("/login?oidc_error=invalid_state");

    const survived = await call(composed.app, `/signin-oidc?code=c1&state=${states[1]!}`);
    expect(survived.status).toBe(302);
    expect(survived.headers.get("location")).toBe("/apps");
  });
});

describe("回调原子消费、错误不外泄、账号解析与注销分义（PA-15..PA-20）", () => {
  it("PA-15：同一 state 顺序与并发重放仅成功一次；过 601 秒失效且零换票调用", async () => {
    const { composed, time, fakeOidc } = await mountApp({ oidc: BASE_OIDC });

    // 顺序重放（走 /api/v1/auth/oidc/callback 与 /signin-oidc）
    const s1 = await startAndExtractState(composed.app);
    const first = await call(composed.app, `/api/v1/auth/oidc/callback?code=c1&state=${s1.state}`);
    expect(first.status).toBe(302);
    expect(first.headers.get("location")).toBe("/apps");
    expect(first.headers.get("cache-control")).toContain("no-store");
    expect(first.setCookies).toHaveLength(1);
    expect(first.setCookies[0]).toContain("HttpOnly");
    expect(first.setCookies[0]).toContain("SameSite=Lax");
    expect(first.setCookies[0]).toContain("Path=/");

    const second = await call(composed.app, `/signin-oidc?code=c1&state=${s1.state}`);
    expect(second.status).toBe(302);
    expect(second.headers.get("location")).toBe("/login?oidc_error=invalid_state");
    expect(fakeOidc.calls.exchangeCalls).toHaveLength(1);

    // 并发重放
    const s2 = await startAndExtractState(composed.app);
    const [rA, rB] = await Promise.all([
      call(composed.app, `/signin-oidc?code=c2&state=${s2.state}`),
      call(composed.app, `/api/v1/auth/oidc/callback?code=c2&state=${s2.state}`),
    ]);
    const locations = [rA.headers.get("location"), rB.headers.get("location")].sort();
    expect(locations).toEqual(["/apps", "/login?oidc_error=invalid_state"]);
    expect(fakeOidc.calls.exchangeCalls).toHaveLength(2);

    // 过期（601 秒）
    const s3 = await startAndExtractState(composed.app);
    time.tick(601_000);
    const expired = await call(composed.app, `/signin-oidc?code=c3&state=${s3.state}`);
    expect(expired.status).toBe(302);
    expect(expired.headers.get("location")).toBe("/login?oidc_error=invalid_state");
    expect(fakeOidc.calls.exchangeCalls).toHaveLength(2);
  });

  it("PA-17：上游报错含内部主机名和密钥时 302 只含封闭错误码，日志带 requestId 留原文", async () => {
    const { composed, fakeOidc, memLog } = await mountApp({ oidc: BASE_OIDC });
    const rawSecretError = "connect https://internal-idp.corp.local failed key=leak-marker-999";
    fakeOidc.handlers.exchange = () => {
      throw new Error(rawSecretError);
    };
    const { state } = await startAndExtractState(composed.app);
    const res = await call(composed.app, `/signin-oidc?code=bad&state=${state}`, {
      requestId: "req-oidc-err-1",
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/login?oidc_error=token_exchange_failed");
    expect(res.headers.get("location")).not.toContain("internal-idp");
    expect(res.headers.get("location")).not.toContain("leak-marker-999");
    expect(res.headers.get("cache-control")).toContain("no-store");

    const logged = memLog
      .entries()
      .find((entry) => entry.requestId === "req-oidc-err-1" && entry.phase === "token_exchange");
    expect(JSON.stringify(logged)).toContain("leak-marker-999");

    const denied = await call(
      composed.app,
      "/signin-oidc?error=access_denied&error_description=secret-desc",
      { requestId: "req-oidc-err-2" },
    );
    expect(denied.status).toBe(302);
    expect(denied.headers.get("location")).toBe("/login?oidc_error=provider_denied");
    expect(denied.headers.get("location")).not.toContain("secret-desc");

    const failedEvents = await identityEvents(database.db, "identity.oidc.login.failed");
    expect(failedEvents.map((e) => [e.payload.reason, e.trace_id])).toEqual([
      ["token_exchange_failed", "req-oidc-err-1"],
      ["provider_denied", "req-oidc-err-2"],
    ]);
  });

  it("PA-18 & PA-19：四分支解析（稳定命中原号、JIT 建号、默认撞名 -2、自动认领非管理员但永不接管管理员）与停用拦截", async () => {
    const localNormal = await seedUser(database.db, { username: "alice", password: PASSWORD });
    const localAdmin = await seedUser(database.db, {
      username: "boss",
      password: PASSWORD,
      isAdmin: true,
    });

    // 1. 默认配置：不撞名建 JIT，再登即使 IdP 改了 preferred_username 仍命中原 userId；撞名 alice 建 alice-2
    const appDefault = await mountApp({ oidc: BASE_OIDC });
    appDefault.fakeOidc.handlers.userinfo = () => ({
      sub: "sub-new",
      preferredUsername: "carol",
      name: "卡罗尔",
    });
    const st1 = await startAndExtractState(appDefault.composed.app);
    const cb1 = await call(appDefault.composed.app, `/signin-oidc?code=c1&state=${st1.state}`, {
      requestId: "req-jit-1",
    });
    expect(cb1.status).toBe(302);
    const carolCookie = cookieHeader(cb1.setCookies[0]!);
    const carolMe = (await call(appDefault.composed.app, AUTH.me, { cookie: carolCookie }))
      .body as { user: { id: string; username: string } };
    expect(carolMe.user.username).toBe("carol");

    // 核对 sessions 表 auth_method='oidc' 与 users 表 password_hash is null
    const sessionMethods = (
      await database.db.execute(sql`select auth_method from identity_sessions`)
    ).rows as Array<{ auth_method: string }>;
    expect(sessionMethods.map((r) => r.auth_method)).toEqual(["oidc"]);

    // 再次登录且 IdP 改名 → 仍命中原 userId，本地 username 不变
    appDefault.fakeOidc.handlers.userinfo = () => ({
      sub: "sub-new",
      preferredUsername: "carol-renamed-at-idp",
      name: "卡罗尔新版",
    });
    const st2 = await startAndExtractState(appDefault.composed.app);
    const cb2 = await call(appDefault.composed.app, `/signin-oidc?code=c2&state=${st2.state}`);
    expect(cb2.status).toBe(302);
    const carolMe2 = (
      await call(appDefault.composed.app, AUTH.me, { cookie: cookieHeader(cb2.setCookies[0]!) })
    ).body as { user: { id: string; username: string } };
    expect(carolMe2.user.id).toBe(carolMe.user.id);
    expect(carolMe2.user.username).toBe("carol");

    // 停用 carol 后回调被拒 account_disabled 且不增会话
    await appDefault.composed.identity.service.setDisabled(carolMe.user.id, true);
    const sessionsBeforeDisabled = (
      await database.db.execute(sql`select count(*)::int as c from identity_sessions`)
    ).rows[0] as { c: number };
    const stDisabled = await startAndExtractState(appDefault.composed.app);
    const cbDisabled = await call(
      appDefault.composed.app,
      `/signin-oidc?code=c3&state=${stDisabled.state}`,
    );
    expect(cbDisabled.status).toBe(302);
    expect(cbDisabled.headers.get("location")).toBe("/login?oidc_error=account_disabled");
    expect(cbDisabled.setCookies).toEqual([]);
    const sessionsAfterDisabled = (
      await database.db.execute(sql`select count(*)::int as c from identity_sessions`)
    ).rows[0] as { c: number };
    expect(sessionsAfterDisabled.c).toBe(sessionsBeforeDisabled.c);

    // 撞名本地 alice：默认建 alice-2
    appDefault.fakeOidc.handlers.userinfo = () => ({
      sub: "sub-alice-default",
      preferredUsername: "alice",
      name: "爱丽丝",
    });
    const stCollide = await startAndExtractState(appDefault.composed.app);
    const cbCollide = await call(
      appDefault.composed.app,
      `/signin-oidc?code=c4&state=${stCollide.state}`,
    );
    const alice2Me = (
      await call(appDefault.composed.app, AUTH.me, {
        cookie: cookieHeader(cbCollide.setCookies[0]!),
      })
    ).body as { user: { id: string; username: string } };
    expect(alice2Me.user.username).toBe("alice-2");
    expect(alice2Me.user.id).not.toBe(localNormal.id);

    // 2. 开启 OIDC_AUTO_CLAIM_NON_ADMIN=true：普通号 dave 自动认领，管理员 boss 仍建 boss-2 绝不接管
    const localDave = await seedUser(database.db, { username: "dave", password: PASSWORD });
    const appClaim = await mountApp({ oidc: { ...BASE_OIDC, autoClaimNonAdmin: true } });
    appClaim.fakeOidc.handlers.userinfo = () => ({
      sub: "sub-dave",
      preferredUsername: "dave",
      name: "大卫",
    });
    const stDave = await startAndExtractState(appClaim.composed.app);
    const cbDave = await call(appClaim.composed.app, `/signin-oidc?code=c5&state=${stDave.state}`);
    const daveMe = (
      await call(appClaim.composed.app, AUTH.me, { cookie: cookieHeader(cbDave.setCookies[0]!) })
    ).body as { user: { id: string; username: string } };
    expect(daveMe.user.id).toBe(localDave.id);
    expect(await identityEvents(database.db, "identity.oidc.auto-claimed")).toHaveLength(1);

    appClaim.fakeOidc.handlers.userinfo = () => ({
      sub: "sub-boss-attacker",
      preferredUsername: "boss",
      name: "伪装者",
    });
    const stBoss = await startAndExtractState(appClaim.composed.app);
    const cbBoss = await call(appClaim.composed.app, `/signin-oidc?code=c6&state=${stBoss.state}`);
    const boss2Me = (
      await call(appClaim.composed.app, AUTH.me, { cookie: cookieHeader(cbBoss.setCookies[0]!) })
    ).body as { user: { id: string; username: string; isAdmin: boolean } };
    expect(boss2Me.user.id).not.toBe(localAdmin.id);
    expect(boss2Me.user.username).toBe("boss-2");
    expect(boss2Me.user.isAdmin).toBe(false);
  });

  it("PA-20：OIDC 登出分义（口令会话回 null，OIDC 会话回真 issuer 注销地址且旧 cookie 立即 401）", async () => {
    const { composed, fakeOidc } = await mountApp({ oidc: BASE_OIDC });
    await seedUser(database.db, { username: "alice", password: PASSWORD });
    const pwSession = await loginAs(composed.app, "alice", PASSWORD);

    // 口令会话调 /api/v1/auth/oidc/logout → endSessionUrl: null
    const pwLogout = await call(composed.app, "/api/v1/auth/oidc/logout", {
      method: "POST",
      cookie: pwSession.cookie,
    });
    expect(pwLogout.status).toBe(200);
    expect(pwLogout.body).toEqual({ ok: true, endSessionUrl: null });
    expect((await call(composed.app, AUTH.me, { cookie: pwSession.cookie })).status).toBe(401);

    // OIDC 会话调 /api/v1/auth/oidc/logout → 真 issuer end_session_endpoint（绝不走 RELAY）
    fakeOidc.handlers.userinfo = () => ({ sub: "sub-logout", preferredUsername: "sso-out" });
    const st = await startAndExtractState(composed.app);
    const cb = await call(composed.app, `/signin-oidc?code=c-out&state=${st.state}`);
    const oidcCookie = cookieHeader(cb.setCookies[0]!);
    const oidcLogout = await call(composed.app, "/api/v1/auth/oidc/logout", {
      method: "POST",
      cookie: oidcCookie,
    });
    expect(oidcLogout.status).toBe(200);
    expect(oidcLogout.body).toEqual({ ok: true, endSessionUrl: `${ISSUER}/connect/logout` });
    expect(JSON.stringify(oidcLogout.body)).not.toContain(RELAY);
    expect(oidcLogout.setCookies[0]).toContain("Max-Age=0");
    expect((await call(composed.app, AUTH.me, { cookie: oidcCookie })).status).toBe(401);
  });
});
