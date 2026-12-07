import type { DatabaseHandle } from "@nexus/db";
import {
  createFakeOidcClient,
  createIdentityRepo,
  type IdentityRepo,
  type OidcRuntimeConfig,
} from "@nexus/identity";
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
  userRows,
} from "./testing/kit.ts";
import { cannedGit, seedProject } from "./testing/projects.ts";

/**
 * 安全并号（sso-absorb）、OIDC 绑定清单与凭据零泄漏集成测试（PA-21、PA-22、PA-23、PA-25，2026-12-06）。
 */

const ISSUER = "https://idp.example.test";
const CLIENT_SECRET = "absorb-test-client-secret-xyz";
const UPSTREAM_AT = "upstream-access-token-secret-xyz";
const PASSWORD = "target-local-password-1";
const UNUSED_ROOT = join(tmpdir(), `nexus-prod-auth-absorb-${String(process.pid)}`);

const BASE_OIDC: OidcRuntimeConfig = {
  issuer: ISSUER,
  clientId: "nexus-prod",
  clientSecret: CLIENT_SECRET,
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

async function mountApp(options: { oidc?: OidcRuntimeConfig; repo?: IdentityRepo } = {}) {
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
    ...(options.oidc === undefined ? {} : { oidc: options.oidc }),
    ...(options.repo === undefined ? {} : { repo: options.repo }),
    oidcClient: fakeOidc.client,
  });
  return { composed, time, fakeOidc, memLog };
}

async function oidcSignIn(
  app: Composed["app"],
  fakeOidc: ReturnType<typeof createFakeOidcClient>,
  userinfo: { sub: string; preferredUsername: string; name?: string },
) {
  fakeOidc.handlers.exchange = () => ({ accessToken: UPSTREAM_AT });
  fakeOidc.handlers.userinfo = () => userinfo;
  const start = await call(app, "/api/v1/auth/oidc/signin");
  const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
  const cb = await call(app, `/signin-oidc?code=code-${userinfo.sub}&state=${state}`);
  expect(cb.status).toBe(302);
  const cookie = cookieHeader(cb.setCookies[0]!);
  const me = (await call(app, AUTH.me, { cookie })).body as {
    user: { id: string; username: string };
  };
  return { cookie, user: me.user };
}

describe("安全并号与 OIDC 绑定清单（PA-21、PA-22、PA-23、PA-25）", () => {
  it("PA-21 & PA-22 & PA-23：正常并号后双门并存、组合并、源旧会话 401，全程零凭据泄漏", async () => {
    const { composed, fakeOidc, memLog } = await mountApp({ oidc: BASE_OIDC });
    const chief = await seedUser(database.db, {
      username: "chief",
      password: PASSWORD,
      isAdmin: true,
    });
    const localAlice = await seedUser(database.db, { username: "alice", password: PASSWORD });
    const admin = await loginAs(composed.app, "chief", PASSWORD);
    const localSession = await loginAs(composed.app, "alice", PASSWORD);

    // OIDC 首登撞名产生 alice-2（无口令、非管理员 JIT）
    const jit = await oidcSignIn(composed.app, fakeOidc, {
      sub: "sub-alice-jit",
      preferredUsername: "alice",
      name: "爱丽丝",
    });
    expect(jit.user.username).toBe("alice-2");

    // 建三个用户组：G1(仅源)、G2(源与目标共有)、G3(仅目标)
    const g1 = await composed.identity.service.createGroup({
      operatorId: chief.id,
      name: "g1",
      memberIds: [jit.user.id],
      ip: "127.0.0.1",
    });
    const g2 = await composed.identity.service.createGroup({
      operatorId: chief.id,
      name: "g2",
      memberIds: [jit.user.id, localAlice.id],
      ip: "127.0.0.1",
    });
    const g3 = await composed.identity.service.createGroup({
      operatorId: chief.id,
      name: "g3",
      memberIds: [localAlice.id],
      ip: "127.0.0.1",
    });
    if (g1.kind !== "ok" || g2.kind !== "ok" || g3.kind !== "ok") throw new Error("建组失败");

    // PA-22：管理员可见全部绑定，非管理员 403
    const forbiddenLinks = await call(composed.app, "/api/v1/identity/oidc-links", {
      cookie: localSession.cookie,
    });
    expect(forbiddenLinks.status).toBe(403);
    const adminLinks = await call(composed.app, "/api/v1/identity/oidc-links", {
      cookie: admin.cookie,
    });
    expect(adminLinks.status).toBe(200);
    expect((adminLinks.body as { links: unknown[] }).links).toHaveLength(1);
    expect((adminLinks.body as { links: Array<Record<string, unknown>> }).links[0]).toMatchObject({
      userId: jit.user.id,
      username: "alice-2",
      hasPassword: false,
      isAdmin: false,
      issuer: ISSUER,
      subject: "sub-alice-jit",
    });

    // PA-21：执行并号（alice-2 → alice）
    const absorbed = await call(composed.app, "/api/v1/identity/sso-absorb", {
      method: "POST",
      cookie: admin.cookie,
      requestId: "req-absorb-ok",
      body: { sourceUserId: jit.user.id, targetUserId: localAlice.id },
    });
    expect(absorbed.status).toBe(200);
    expect(absorbed.body).toEqual({
      ok: true,
      targetUserId: localAlice.id,
      movedGroupsCount: 1,
    });

    // 源旧会话立即 401，目标旧会话仍 200，目标拥有 G1∪G2∪G3 完整并集
    expect((await call(composed.app, AUTH.me, { cookie: jit.cookie })).status).toBe(401);
    expect((await call(composed.app, AUTH.me, { cookie: localSession.cookie })).status).toBe(200);
    const mergedGroups = await createIdentityRepo().groups.groupIdsForUser(
      database.db,
      localAlice.id,
    );
    expect(mergedGroups.sort()).toEqual([g1.group.id, g2.group.id, g3.group.id].sort());

    // 目标号同时可用原口令与原 OIDC sub 登录（双门并存）
    expect((await loginAs(composed.app, "alice", PASSWORD)).status).toBe(200);
    const ssoAgain = await oidcSignIn(composed.app, fakeOidc, {
      sub: "sub-alice-jit",
      preferredUsername: "alice",
    });
    expect(ssoAgain.user.id).toBe(localAlice.id);

    // 审计事件带 traceId 且 payload 精确匹配 PA-25
    const absorbEvents = await identityEvents(database.db, "identity.oidc.absorbed");
    expect(absorbEvents).toHaveLength(1);
    expect(absorbEvents[0]?.trace_id).toBe("req-absorb-ok");
    expect(absorbEvents[0]?.subject).toBe("alice");
    expect(absorbEvents[0]?.payload).toEqual({
      sourceUserId: jit.user.id,
      sourceUsername: "alice-2",
      targetUserId: localAlice.id,
      issuer: ISSUER,
      actorId: chief.id,
      movedGroupsCount: 1,
    });

    // PA-23：全流程响应、事件表与日志零凭据泄漏
    const hashes = (await userRows(database.db))
      .map((u) => u.password_hash)
      .filter((v): v is string => typeof v === "string" && v.length > 0);
    const allSerialized = JSON.stringify({
      adminLinks: adminLinks.body,
      absorbed: absorbed.body,
      events: await identityEvents(database.db),
      logs: memLog.entries(),
    });
    for (const secret of [CLIENT_SECRET, UPSTREAM_AT, PASSWORD, ...hashes]) {
      expect(allSerialized.includes(secret), secret.slice(0, 12)).toBe(false);
    }
  });

  it("PA-21 五类护栏与事务回滚：带口令、管理员、目标已绑同 issuer、源建过工程与写错回滚", async () => {
    const { composed, fakeOidc } = await mountApp({ oidc: BASE_OIDC });
    const chief = await seedUser(database.db, {
      username: "chief",
      password: PASSWORD,
      isAdmin: true,
    });
    const localA = await seedUser(database.db, { username: "local-a", password: PASSWORD });
    const admin = await loginAs(composed.app, "chief", PASSWORD);

    const jit1 = await oidcSignIn(composed.app, fakeOidc, {
      sub: "sub-1",
      preferredUsername: "jit1",
    });
    const jit2 = await oidcSignIn(composed.app, fakeOidc, {
      sub: "sub-2",
      preferredUsername: "jit2",
    });
    const jitAdmin = await oidcSignIn(composed.app, fakeOidc, {
      sub: "sub-3",
      preferredUsername: "jit-adm",
    });
    await createIdentityRepo().users.setIsAdmin(database.db, jitAdmin.user.id, true, new Date());

    // 1. 源与目标相同 → 400；源为自己 → 409 identity_self_change
    expect(
      (
        await call(composed.app, "/api/v1/identity/sso-absorb", {
          method: "POST",
          cookie: admin.cookie,
          body: { sourceUserId: jit1.user.id, targetUserId: jit1.user.id },
        })
      ).status,
    ).toBe(400);
    const selfRes = await call(composed.app, "/api/v1/identity/sso-absorb", {
      method: "POST",
      cookie: admin.cookie,
      body: { sourceUserId: chief.id, targetUserId: localA.id },
    });
    expect(selfRes.status).toBe(409);
    expect(selfRes.error?.code).toBe("identity_self_change");

    // 2. 源带口令 / 无 OIDC 绑定 / 源是管理员 → 409 oidc_absorb_source_invalid
    for (const badSource of [localA.id, jitAdmin.user.id]) {
      const res = await call(composed.app, "/api/v1/identity/sso-absorb", {
        method: "POST",
        cookie: admin.cookie,
        body: { sourceUserId: badSource, targetUserId: jit2.user.id },
      });
      expect(res.status, badSource).toBe(409);
      expect(res.error?.code, badSource).toBe("oidc_absorb_source_invalid");
    }

    // 3. 目标已绑同一 issuer 的其他 sub → 409 oidc_target_already_linked
    const conflict = await call(composed.app, "/api/v1/identity/sso-absorb", {
      method: "POST",
      cookie: admin.cookie,
      body: { sourceUserId: jit1.user.id, targetUserId: jit2.user.id },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.error?.code).toBe("oidc_target_already_linked");

    // 4. 源创建过工程 → ON DELETE RESTRICT 翻为 409 identity_user_has_projects 且整事务回滚
    await seedProject(database.db, { slug: "jit-owned", createdById: jit1.user.id });
    const hasProj = await call(composed.app, "/api/v1/identity/sso-absorb", {
      method: "POST",
      cookie: admin.cookie,
      body: { sourceUserId: jit1.user.id, targetUserId: localA.id },
    });
    expect(hasProj.status).toBe(409);
    expect(hasProj.error?.code).toBe("identity_user_has_projects");
    const linksAfterFk = await createIdentityRepo().oidc.findLinksByUserId(
      database.db,
      jit1.user.id,
    );
    expect(linksAfterFk).toHaveLength(1);
    expect(await identityEvents(database.db, "identity.oidc.absorbed")).toHaveLength(0);

    // 5. 写入之后抛错 → 事务与事件全部回滚（PA-25）
    const real = createIdentityRepo();
    const boomRepo: IdentityRepo = {
      ...real,
      users: {
        ...real.users,
        delete: async (ex, id) => {
          await real.users.delete(ex, id);
          throw new Error("模拟删号后磁盘故障");
        },
      },
    };
    const boomApp = await mountApp({ oidc: BASE_OIDC, repo: boomRepo });
    const boomRes = await call(boomApp.composed.app, "/api/v1/identity/sso-absorb", {
      method: "POST",
      cookie: admin.cookie,
      body: { sourceUserId: jit2.user.id, targetUserId: localA.id },
    });
    expect(boomRes.status).toBe(500);
    expect(await real.users.findById(database.db, jit2.user.id)).toBeDefined();
    expect(await real.oidc.findLinksByUserId(database.db, jit2.user.id)).toHaveLength(1);
    expect(await identityEvents(database.db, "identity.oidc.absorbed")).toHaveLength(0);
  });
});
