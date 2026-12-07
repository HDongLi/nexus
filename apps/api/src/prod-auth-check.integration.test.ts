import type { DatabaseHandle } from "@nexus/db";
import { createFakeOidcClient, type OidcRuntimeConfig } from "@nexus/identity";
import { sql } from "drizzle-orm";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { composeApp, type Composed } from "./compose.ts";
import {
  call,
  clearIdentity,
  clock,
  createTestDatabase,
  DAY_MS,
  identityEvents,
  loginAs,
  memoryLog,
  seedUser,
} from "./testing/kit.ts";
import { cannedGit, seedProject } from "./testing/projects.ts";

/**
 * 生产面认证闸（auth_request）、严格入参、退役旧路径与回环反伪造集成测试（PA-02..PA-09，2026-12-06）。
 * 使用真实 PGlite 迁移库与完整 composeApp 接线。
 */

const PASSWORD = "prod-auth-password-1";
const UNUSED_ROOT = join(tmpdir(), `nexus-prod-auth-check-${String(process.pid)}`);
const OIDC_CONFIG: OidcRuntimeConfig = {
  issuer: "https://idp.example.test",
  clientId: "nexus-prod",
  clientSecret: "check-test-secret",
  providerName: "企业账号",
  scopes: "openid profile",
  redirectUri: "https://nexus.example.test/signin-oidc",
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
  await database.db.execute(sql`delete from project_groups`);
  await database.db.execute(sql`delete from projects`);
  await database.db.execute(sql`delete from identity_oidc_states`);
  await database.db.execute(sql`delete from identity_oidc_links`);
  await clearIdentity(database.db);
});

async function mountApp(options: { oidc?: OidcRuntimeConfig; now?: () => Date } = {}) {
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
    now: options.now ?? time.now,
    ...(options.oidc === undefined ? {} : { oidc: options.oidc }),
    oidcClient: fakeOidc.client,
  });
  return { composed, time, fakeOidc, memLog };
}

describe("严格入参校验、退役旧路径与反伪造（PA-02、PA-03、PA-04）", () => {
  it("PA-02：非法 app 短名、多余查询键、非法 prompt、非法 sso-absorb 均回 400 且零副作用", async () => {
    const { composed, fakeOidc } = await mountApp({ oidc: OIDC_CONFIG });
    await seedUser(database.db, { username: "chief", password: PASSWORD, isAdmin: true });
    const admin = await loginAs(composed.app, "chief", PASSWORD);
    const eventsBefore = (await identityEvents(database.db)).length;

    const badGet = [
      "/api/auth/check?app=UPPER_BAD",
      "/api/auth/check?app=-bad",
      "/api/auth/check?app=demo&extra=1",
      "/api/v1/auth/oidc/signin?prompt=none",
      "/api/v1/auth/oidc/signin?unknown=1",
    ];
    for (const path of badGet) {
      const res = await call(composed.app, path, { cookie: admin.cookie });
      expect(res.status, path).toBe(400);
      expect(res.error?.code, path).toBe("invalid_request");
    }

    const badBodies = [
      { sourceUserId: "not-a-uuid", targetUserId: "10000000-0000-4000-8000-000000000001" },
      {
        sourceUserId: "10000000-0000-4000-8000-000000000001",
        targetUserId: "10000000-0000-4000-8000-000000000002",
        extra: true,
      },
    ];
    for (const body of badBodies) {
      const res = await call(composed.app, "/api/v1/identity/sso-absorb", {
        method: "POST",
        cookie: admin.cookie,
        body,
      });
      expect(res.status).toBe(400);
      expect(res.error?.code).toBe("invalid_request");
    }
    expect(fakeOidc.calls.resolveCalls).toHaveLength(0);
    expect(fakeOidc.calls.exchangeCalls).toHaveLength(0);
    expect((await identityEvents(database.db)).length).toBe(eventsBefore);
  });

  it("PA-03：十七条已退役旧路径无论 GET 或 POST 均回 404 not_found", async () => {
    const { composed } = await mountApp({ oidc: OIDC_CONFIG });
    await seedUser(database.db, { username: "chief", password: PASSWORD, isAdmin: true });
    const admin = await loginAs(composed.app, "chief", PASSWORD);

    const retired = [
      "/api/auth/oidc/status",
      "/api/auth/oidc/start",
      "/api/auth/oidc/poll",
      "/api/auth/oidc/accounts",
      "/sso-done",
      "/sso-switch",
      "/api/auth/bridge-code",
      "/api/auth/bridge-verify",
      "/sso-bridge",
      "/api/auth/machine-grant",
      "/api/auth/grant-in",
      "/api/auth/session-ticket",
      "/api/auth/session-in",
      "/api/identity/export",
      "/api/identity/replica",
      "/api/identity/dev-flags",
      "/api/identity/sso-absorb",
    ];
    for (const path of retired) {
      for (const method of ["GET", "POST"] as const) {
        const res = await call(composed.app, path, { method, cookie: admin.cookie });
        expect(res.status, `${method} ${path}`).toBe(404);
        expect(res.error?.code, `${method} ${path}`).toBe("not_found");
      }
    }
  });

  it("PA-04：伪造回环转发头与 X-Nexus-User/Role 而无有效会话一律 401 auth_required", async () => {
    const { composed } = await mountApp({ oidc: OIDC_CONFIG });
    const forgedHeaders = {
      "x-forwarded-for": "127.0.0.1",
      "x-real-ip": "127.0.0.1",
      "x-nexus-user": "admin",
      "x-nexus-role": "admin",
    };

    const check = await call(composed.app, "/api/auth/check", { headers: forgedHeaders });
    expect(check.status).toBe(401);
    expect(check.error?.code).toBe("auth_required");
    expect(check.headers.get("x-nexus-user")).toBeNull();
    expect(check.headers.get("x-nexus-role")).toBeNull();

    const absorb = await call(composed.app, "/api/v1/identity/sso-absorb", {
      method: "POST",
      headers: forgedHeaders,
      body: {
        sourceUserId: "10000000-0000-4000-8000-000000000001",
        targetUserId: "10000000-0000-4000-8000-000000000002",
      },
    });
    expect(absorb.status).toBe(401);
    expect(absorb.error?.code).toBe("auth_required");
  });
});

describe("反向代理 auth_request 验票闸（PA-05..PA-09）", () => {
  it("PA-05：未登录、会话过期与停用账号均回 401 auth_required + no-store，不设身份响应头", async () => {
    const { composed, time } = await mountApp();
    const alice = await seedUser(database.db, { username: "alice", password: PASSWORD });
    const bob = await seedUser(database.db, { username: "bob", password: PASSWORD });
    const aliceSession = await loginAs(composed.app, "alice", PASSWORD);
    const bobSession = await loginAs(composed.app, "bob", PASSWORD);

    // 1. 匿名
    const anon = await call(composed.app, "/api/auth/check");
    expect(anon.status).toBe(401);
    expect(anon.error?.code).toBe("auth_required");
    expect(anon.headers.get("cache-control")).toContain("no-store");
    expect(anon.headers.get("x-nexus-user")).toBeNull();
    expect(anon.headers.get("x-nexus-role")).toBeNull();

    // 2. 停用账号
    await composed.identity.service.setDisabled(bob.id, true);
    const disabled = await call(composed.app, "/api/auth/check", { cookie: bobSession.cookie });
    expect(disabled.status).toBe(401);
    expect(disabled.error?.code).toBe("auth_required");
    expect(disabled.headers.get("cache-control")).toContain("no-store");
    expect(disabled.headers.get("x-nexus-user")).toBeNull();
    expect(disabled.headers.get("x-nexus-role")).toBeNull();

    // 3. 过期会话（拨表 31 天）
    time.tick(31 * DAY_MS);
    const expired = await call(composed.app, "/api/auth/check", { cookie: aliceSession.cookie });
    expect(expired.status).toBe(401);
    expect(expired.error?.code).toBe("auth_required");
    expect(expired.headers.get("cache-control")).toContain("no-store");
    expect(expired.headers.get("x-nexus-user")).toBeNull();
    expect(expired.headers.get("x-nexus-role")).toBeNull();
    expect(alice.id).toBeTruthy();
  });

  it("PA-06：无 app 参数会话探活回 200、X-Nexus-User=username、X-Nexus-Role='' 与 no-store", async () => {
    const { composed } = await mountApp();
    await seedUser(database.db, { username: "alice", password: PASSWORD, isAdmin: false });
    await seedUser(database.db, { username: "chief", password: PASSWORD, isAdmin: true });
    const alice = await loginAs(composed.app, "alice", PASSWORD);
    const chief = await loginAs(composed.app, "chief", PASSWORD);

    for (const [label, session, expectedAdmin] of [
      ["alice", alice, false],
      ["chief", chief, true],
    ] as const) {
      const res = await call(composed.app, "/api/auth/check", { cookie: session.cookie });
      expect(res.status, label).toBe(200);
      expect(res.headers.get("x-nexus-user"), label).toBe(label);
      expect(res.headers.get("x-nexus-role"), label).toBe("");
      expect(res.headers.get("cache-control"), label).toContain("no-store");
      expect(res.body, label).toEqual({
        user: expect.objectContaining({ username: label, isAdmin: expectedAdmin }),
        role: "",
      });
    }
  });

  it("PA-07 & PA-08：按工程可见性放行/403 防枚举，管理员 nx_as_user=1 只降不升", async () => {
    const { composed } = await mountApp();
    const alice = await seedUser(database.db, { username: "alice", password: PASSWORD });
    const bob = await seedUser(database.db, { username: "bob", password: PASSWORD });
    await seedUser(database.db, { username: "chief", password: PASSWORD, isAdmin: true });
    await seedProject(database.db, { slug: "app-a", createdById: alice.id });
    await seedProject(database.db, { slug: "app-b", createdById: bob.id });

    const aliceLogin = await loginAs(composed.app, "alice", PASSWORD);
    const chiefLogin = await loginAs(composed.app, "chief", PASSWORD);

    // alice 可见 app-a → 200 user
    const okA = await call(composed.app, "/api/auth/check?app=app-a", {
      cookie: aliceLogin.cookie,
    });
    expect(okA.status).toBe(200);
    expect(okA.headers.get("x-nexus-user")).toBe("alice");
    expect(okA.headers.get("x-nexus-role")).toBe("user");
    expect(okA.headers.get("cache-control")).toContain("no-store");
    expect(okA.body).toEqual({
      user: expect.objectContaining({ username: "alice", isAdmin: false }),
      role: "user",
    });

    // alice 带 nx_as_user=1 仍为 user，不升权
    const aliceAsUser = await call(composed.app, "/api/auth/check?app=app-a", {
      cookie: `${aliceLogin.cookie}; nx_as_user=1`,
    });
    expect(aliceAsUser.status).toBe(200);
    expect(aliceAsUser.headers.get("x-nexus-role")).toBe("user");

    // alice 不可见 app-b 与查不存在短名 → 403 auth_forbidden，去掉 requestId 后逐字相同且无身份头
    const hidden = await call(composed.app, "/api/auth/check?app=app-b", {
      cookie: aliceLogin.cookie,
    });
    const missing = await call(composed.app, "/api/auth/check?app=no-such-app", {
      cookie: aliceLogin.cookie,
    });
    expect(hidden.status).toBe(403);
    expect(missing.status).toBe(403);
    expect(hidden.error?.code).toBe("auth_forbidden");
    expect(missing.error?.code).toBe("auth_forbidden");
    expect(hidden.headers.get("x-nexus-user")).toBeNull();
    expect(hidden.headers.get("x-nexus-role")).toBeNull();
    expect(hidden.headers.get("cache-control")).toContain("no-store");
    expect(missing.headers.get("x-nexus-user")).toBeNull();
    expect(missing.headers.get("x-nexus-role")).toBeNull();
    expect(missing.headers.get("cache-control")).toContain("no-store");
    const stripRequestId = (err: typeof hidden.error) => ({
      code: err?.code,
      message: err?.message,
    });
    expect(stripRequestId(hidden.error)).toEqual(stripRequestId(missing.error));

    // 管理员默认 admin，带 nx_as_user=1 降为 user
    const chiefDefault = await call(composed.app, "/api/auth/check?app=app-b", {
      cookie: chiefLogin.cookie,
    });
    expect(chiefDefault.status).toBe(200);
    expect(chiefDefault.headers.get("x-nexus-user")).toBe("chief");
    expect(chiefDefault.headers.get("x-nexus-role")).toBe("admin");

    const chiefPreview = await call(composed.app, "/api/auth/check?app=app-b", {
      cookie: `${chiefLogin.cookie}; nx_as_user=1`,
    });
    expect(chiefPreview.status).toBe(200);
    expect(chiefPreview.headers.get("x-nexus-user")).toBe("chief");
    expect(chiefPreview.headers.get("x-nexus-role")).toBe("user");
    expect((chiefPreview.body as { role: string }).role).toBe("user");
  });

  it("PA-09：第 16 天调 /api/auth/check 触发会话自动续期并回传 Set-Cookie", async () => {
    const { composed, time } = await mountApp();
    await seedUser(database.db, { username: "alice", password: PASSWORD });
    const session = await loginAs(composed.app, "alice", PASSWORD);

    // 第 1 天不续期
    const day1 = await call(composed.app, "/api/auth/check", { cookie: session.cookie });
    expect(day1.status).toBe(200);
    expect(day1.setCookies).toEqual([]);

    // 拨表 16 天（剩余 14 天 < 15 天）触发顺延并回传 Set-Cookie
    time.tick(16 * DAY_MS);
    const day16 = await call(composed.app, "/api/auth/check", { cookie: session.cookie });
    expect(day16.status).toBe(200);
    expect(day16.setCookies).toHaveLength(1);
    expect(day16.setCookies[0]).toContain("nexus_session=");
    expect(day16.setCookies[0]).toContain("HttpOnly");
  });
});
