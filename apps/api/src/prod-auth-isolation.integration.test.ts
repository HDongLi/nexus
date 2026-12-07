import type { DatabaseHandle } from "@nexus/db";
import { createFakeOidcClient, type FaceMode, type OidcRuntimeConfig } from "@nexus/identity";
import { sql } from "drizzle-orm";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { composeApp, type Composed } from "./compose.ts";
import { shutdownApp } from "./shutdown.ts";
import {
  call,
  clearIdentity,
  clock,
  createTestDatabase,
  loginAs,
  memoryLog,
  seedUser,
} from "./testing/kit.ts";
import { cannedGit, seedProject } from "./testing/projects.ts";
import { queueTimers } from "./testing/queue-stage.ts";

/**
 * NEXUS_FACE_MODE 部署面路由/后台循环隔离与独立库权限域隔离集成测试（PA-24，2026-12-06）。
 */

const PASSWORD = "isolation-password-1";
const UNUSED_ROOT = join(tmpdir(), `nexus-prod-auth-iso-${String(process.pid)}`);
const BASE_OIDC: OidcRuntimeConfig = {
  issuer: "https://idp.example.test",
  clientId: "nexus-prod",
  clientSecret: "isolation-secret",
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
  await database.db.execute(sql`delete from feedback_likes`);
  await database.db.execute(sql`delete from feedback_posts`);
  await database.db.execute(sql`delete from feedback_items`);
  await database.db.execute(sql`delete from project_groups`);
  await database.db.execute(sql`delete from projects`);
  await database.db.execute(sql`delete from identity_oidc_states`);
  await database.db.execute(sql`delete from identity_oidc_links`);
  await clearIdentity(database.db);
});

async function mountFace(
  db: DatabaseHandle["db"],
  faceMode: FaceMode,
  timers?: ReturnType<typeof queueTimers>,
) {
  const time = clock();
  const fakeOidc = createFakeOidcClient();
  const memLog = memoryLog();
  const composed: Composed = await composeApp({
    db,
    log: memLog.log,
    version: "9.9.9",
    runtime: "vtest",
    passwordMinLength: 8,
    projectsRoot: join(UNUSED_ROOT, "projects"),
    dataDir: join(UNUSED_ROOT, "data"),
    projectDocsRoot: join(UNUSED_ROOT, "project-docs"),
    projects: { git: cannedGit() },
    ...(timers === undefined
      ? {}
      : {
          queue: { timers },
          servers: { timers },
          deploy: { timers },
          inspection: { timers },
          projectDocs: { timers },
          previewRelay: { timers },
        }),
    now: time.now,
    faceMode,
    oidc: BASE_OIDC,
    oidcClient: fakeOidc.client,
  });
  return { composed, time, fakeOidc, memLog };
}

describe("部署面权限域隔离（PA-24）", () => {
  it("faceMode=prod 屏蔽开发面 HTTP 路由与 /git/*、不启动开发面定时器且关停干净；dev 屏蔽 /api/auth/check", async () => {
    const time = clock();
    const timers = queueTimers(time);
    const prod = await mountFace(database.db, "prod", timers);
    const chief = await seedUser(database.db, {
      username: "chief",
      password: PASSWORD,
      isAdmin: true,
    });
    const admin = await loginAs(prod.composed.app, "chief", PASSWORD);
    const project = await seedProject(database.db, { slug: "prod-app", createdById: chief.id });

    // prod 模式不启动 servers / deploy / projectDocs / inspection / queue 后台定时器
    expect(timers.pendingCount()).toBe(0);

    // 生产面核心路由可达
    expect(
      (await call(prod.composed.app, "/api/auth/check?app=prod-app", { cookie: admin.cookie }))
        .status,
    ).toBe(200);
    expect((await call(prod.composed.app, "/api/v1/auth/oidc/status")).status).toBe(200);
    expect(
      (await call(prod.composed.app, "/api/v1/feedback", { cookie: admin.cookie })).status,
    ).toBe(200);
    expect(
      (await call(prod.composed.app, "/api/v1/projects", { cookie: admin.cookie })).status,
    ).toBe(200);

    // 开发面专属路由与 /git/* 一律由访问闸回 404 not_found
    const blocked: Array<[string, string]> = [
      ["GET", "/api/v1/sessions"],
      ["GET", "/api/v1/servers"],
      ["GET", "/api/v1/bindings"],
      ["GET", "/api/v1/deploy/bindings"],
      ["POST", "/api/v1/projects"],
      ["DELETE", `/api/v1/projects/${project.id}`],
      ["POST", "/api/v1/feedback/10000000-0000-4000-8000-000000000001/accept"],
      ["GET", "/api/v1/app-tasks/tokens"],
      ["POST", "/api/v1/app-tasks"],
      ["POST", "/api/v1/batch-dispatch"],
      ["GET", "/api/v1/previews"],
      ["GET", `/api/v1/projects/${project.id}/preview`],
      ["POST", `/api/v1/projects/${project.id}/preview/start`],
      ["POST", `/api/v1/projects/${project.id}/preview/stop`],
      ["POST", `/api/v1/projects/${project.id}/preview/restart`],
      ["POST", `/api/v1/projects/${project.id}/preview/version-check`],
      ["GET", `/api/v1/projects/${project.id}/preview/log`],
      ["GET", "/preview/prod-app"],
      ["GET", "/preview/prod-app/"],
      ["GET", "/git/prod-app.git/info/refs"],
    ];
    for (const [method, path] of blocked) {
      const res = await call(prod.composed.app, path, { method, cookie: admin.cookie });
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(res.error?.code, `${method} ${path}`).toBe("not_found");
    }

    // prod 模式调用 shutdownApp 干净完成不抛错
    await expect(
      shutdownApp(prod.composed, { close: async () => undefined }),
    ).resolves.toBeUndefined();

    // dev 模式不挂载 /api/auth/check
    const dev = await mountFace(database.db, "dev");
    const devCheck = await call(dev.composed.app, "/api/auth/check", { cookie: admin.cookie });
    expect(devCheck.status).toBe(404);
    expect(devCheck.error?.code).toBe("not_found");
  });

  it("独立库部署的 dev 与 prod 实例会话 cookie 互不互通，生产管理员不可越权进入开发面", async () => {
    const devDb = await createTestDatabase();
    const prodDb = await createTestDatabase();
    try {
      const dev = await mountFace(devDb.db, "dev");
      const prod = await mountFace(prodDb.db, "prod");
      await seedUser(devDb.db, { username: "dev-admin", password: PASSWORD, isAdmin: true });
      await seedUser(prodDb.db, { username: "prod-admin", password: PASSWORD, isAdmin: true });

      const prodCookie = (await loginAs(prod.composed.app, "prod-admin", PASSWORD)).cookie;
      const devCookie = (await loginAs(dev.composed.app, "dev-admin", PASSWORD)).cookie;

      expect(
        (await call(prod.composed.app, "/api/auth/check", { cookie: prodCookie })).status,
      ).toBe(200);
      expect((await call(dev.composed.app, "/api/v1/servers", { cookie: prodCookie })).status).toBe(
        401,
      );

      expect((await call(dev.composed.app, "/api/v1/servers", { cookie: devCookie })).status).toBe(
        200,
      );
      expect((await call(prod.composed.app, "/api/auth/check", { cookie: devCookie })).status).toBe(
        401,
      );
    } finally {
      await devDb.close();
      await prodDb.close();
    }
  });
});
