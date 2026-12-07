import type { DatabaseHandle } from "@nexus/db";
import {
  createCosAdapter,
  createFakeObjectStore,
  createFakeUptimeMonitor,
  startFakeCosServer,
  startFakeKumaServer,
  type ExtensionCapabilitiesShape,
} from "@nexus/dr-extension";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "./config.ts";
import { shutdownApp } from "./shutdown.ts";
import { boot, call, createTestDatabase, memoryLog } from "./testing/kit.ts";
import { cannedGit, signIn } from "./testing/projects.ts";

/**
 * 异地容灾与外部存活监控定制扩展：鉴权、入参校验、旧路径封堵、按能力显隐、
 * 零暂存目录创建、数据库 CHECK 约束与零凭据/路径/URL 泄密集成测试（规格 DR-01..DR-07）。
 */

const ROUTES = {
  capabilities: "/api/v1/extensions/capabilities",
  drStatus: "/api/v1/dr/status",
  drRuns: "/api/v1/dr/runs",
  drRunDetail: (id: string) => `/api/v1/dr/runs/${id}`,
  uptimeStatus: "/api/v1/extensions/uptime/status",
} as const;

const LEGACY_PATHS: Array<[string, string]> = [
  ["GET", "/api/backup/dr-status"],
  ["POST", "/api/backup/dr-run"],
  ["GET", "/api/backup/dr-job"],
  ["GET", "/api/platform/kuma"],
];

let database: DatabaseHandle;
let rootDir = "";

beforeAll(async () => {
  database = await createTestDatabase();
  rootDir = await mkdtemp(join(tmpdir(), "nexus-dr-guards-"));
}, 60_000);

afterAll(async () => {
  await database.close();
  if (rootDir !== "") await rm(rootDir, { recursive: true, force: true }).catch(() => undefined);
});

describe("管理级鉴权、严格入参与旧路径封堵（规格 DR-01..DR-03）", () => {
  it("六条路由未登录回 401（伪造回环/身份头仍 401）、普通用户回 403、跨来源写请求回 403、旧路径回 404", async () => {
    const fakeStore = createFakeObjectStore();
    const fakeUptime = createFakeUptimeMonitor();
    const app = await boot({
      db: database.db,
      dataDir: join(rootDir, "auth-data"),
      projects: { git: cannedGit() },
      drExtension: {
        objectStore: fakeStore.adapter,
        uptimeMonitor: fakeUptime.adapter,
        stagingRoot: join(rootDir, "auth-staging"),
      },
    });
    try {
      const user = await signIn(database.db, app.app, "dr-user-1", false);
      const admin = await signIn(database.db, app.app, "dr-admin-1", true);

      const allRoutes: Array<[string, string]> = [
        ["GET", ROUTES.capabilities],
        ["GET", ROUTES.drStatus],
        ["POST", ROUTES.drRuns],
        ["GET", ROUTES.drRuns],
        ["GET", ROUTES.drRunDetail("11111111-1111-4111-8111-111111111111")],
        ["GET", ROUTES.uptimeStatus],
      ];

      for (const [method, path] of allRoutes) {
        expect((await call(app.app, path, { method })).status, `anon ${method} ${path}`).toBe(401);
        const spoof = await call(app.app, path, {
          method,
          headers: {
            "x-forwarded-for": "127.0.0.1",
            "x-real-ip": "127.0.0.1",
            "x-nexus-user": "dr-admin-1",
            "x-nexus-role": "admin",
          },
        });
        expect(spoof.status, `spoof ${method} ${path}`).toBe(401);
        const nonAdmin = await call(app.app, path, { method, cookie: user.cookie });
        expect(nonAdmin.status, `user ${method} ${path}`).toBe(403);
        expect(nonAdmin.error?.code).toBe("auth_forbidden");
      }

      const csrf = await call(app.app, ROUTES.drRuns, {
        method: "POST",
        cookie: admin.cookie,
        origin: "https://evil.example.test",
        body: {},
      });
      expect(csrf.status).toBe(403);
      expect(csrf.error?.code).toBe("csrf_origin_mismatch");

      for (const [method, path] of LEGACY_PATHS) {
        const res = await call(app.app, path, { method, cookie: admin.cookie });
        expect(res.status, `${method} ${path}`).toBe(404);
        expect(res.error?.code).toBe("not_found");
      }

      // 非法入参回 400 且零写库零事件（DR-02）
      const countBefore = await database.db.execute(
        sql`select (select count(*)::int from dr_runs) as runs, (select count(*)::int from events where source = 'dr-extension') as evs`,
      );
      for (const badBody of [
        { secretKey: "leaked" },
        { bucket: "b" },
        { trigger: "scheduled" },
        { endpoint: "http://127.0.0.1" },
        { force: "yes" },
        { projectId: "not-a-uuid" },
      ]) {
        const res = await call(app.app, ROUTES.drRuns, {
          method: "POST",
          cookie: admin.cookie,
          body: badBody,
        });
        expect(res.status, JSON.stringify(badBody)).toBe(400);
        expect(res.error?.code).toBe("invalid_request");
      }
      for (const badPath of [
        `${ROUTES.drRuns}?limit=0`,
        `${ROUTES.drRuns}?limit=101`,
        `${ROUTES.drRuns}?extra=1`,
        ROUTES.drRunDetail("not-a-uuid"),
        `${ROUTES.uptimeStatus}?refresh=yes`,
        `${ROUTES.uptimeStatus}?extra=1`,
      ]) {
        const res = await call(app.app, badPath, { cookie: admin.cookie });
        expect(res.status, badPath).toBe(400);
        expect(res.error?.code).toBe("invalid_request");
      }
      const countAfter = await database.db.execute(
        sql`select (select count(*)::int from dr_runs) as runs, (select count(*)::int from events where source = 'dr-extension') as evs`,
      );
      expect(countAfter.rows).toEqual(countBefore.rows);
    } finally {
      await shutdownApp(app, { close: async () => undefined });
    }
  });
});

describe("四种启停组合、总开关熔断与未启用零建暂存目录（规格 DR-06、DR-07）", () => {
  it("全关、仅 DR、仅 Uptime、全开与 DR_EXTENSION_ENABLED=false 的路由挂载边界与零暂存创建", async () => {
    const admin = await signIn(
      database.db,
      (
        await boot({
          db: database.db,
          dataDir: join(rootDir, "seed-data"),
          projects: { git: cannedGit() },
        })
      ).app,
      "dr-cap-admin",
      true,
    );

    const cases: Array<{
      name: string;
      dr: boolean;
      uptime: boolean;
      masterOff?: boolean;
    }> = [
      { name: "全关", dr: false, uptime: false },
      { name: "仅 DR", dr: true, uptime: false },
      { name: "仅 Uptime", dr: false, uptime: true },
      { name: "全开", dr: true, uptime: true },
      { name: "总开关关闭", dr: true, uptime: true, masterOff: true },
    ];

    for (const tc of cases) {
      const stagingDir = join(rootDir, `staging-${tc.name}`);
      const fakeStore = tc.dr ? createFakeObjectStore() : undefined;
      const fakeUptime = tc.uptime ? createFakeUptimeMonitor() : undefined;
      const app = await boot({
        db: database.db,
        dataDir: join(rootDir, `data-${tc.name}`),
        projects: { git: cannedGit() },
        drExtension: {
          ...(fakeStore === undefined ? {} : { objectStore: fakeStore.adapter }),
          ...(fakeUptime === undefined ? {} : { uptimeMonitor: fakeUptime.adapter }),
          stagingRoot: stagingDir,
          ...(tc.masterOff === true ? { enabledOverride: false } : {}),
        },
      });
      try {
        const expectedDr = tc.dr && !tc.masterOff;
        const expectedUptime = tc.uptime && !tc.masterOff;
        const capRes = await call(app.app, ROUTES.capabilities, { cookie: admin.cookie });
        expect(capRes.status, tc.name).toBe(200);
        expect(capRes.body as ExtensionCapabilitiesShape, tc.name).toEqual({
          dr: { enabled: expectedDr, provider: expectedDr ? "cos" : null },
          uptime: { enabled: expectedUptime, provider: expectedUptime ? "uptime-kuma" : null },
        });

        expect(
          (await call(app.app, ROUTES.drStatus, { cookie: admin.cookie })).status,
          `${tc.name} dr/status`,
        ).toBe(expectedDr ? 200 : 404);
        expect(
          (await call(app.app, ROUTES.drRuns, { cookie: admin.cookie })).status,
          `${tc.name} dr/runs`,
        ).toBe(expectedDr ? 200 : 404);
        expect(
          (await call(app.app, ROUTES.uptimeStatus, { cookie: admin.cookie })).status,
          `${tc.name} uptime/status`,
        ).toBe(expectedUptime ? 200 : 404);

        // 未启用 DR 时绝不创建暂存目录（DR-06）
        if (!expectedDr) {
          await expect(access(stagingDir)).rejects.toThrow();
        }
        // 未启用扩展时旧路径也回 404（DR-03）
        for (const [method, path] of LEGACY_PATHS) {
          expect((await call(app.app, path, { method, cookie: admin.cookie })).status).toBe(404);
        }
      } finally {
        await shutdownApp(app, { close: async () => undefined });
      }
    }
  });
});

describe("数据库 CHECK 硬防线与哨兵零泄密（规格 DR-04、DR-05、DR-09）", () => {
  it("数据库层 CHECK 约束直插 registry 与非 manual trigger 均被拒绝", async () => {
    const runId = randomUUID();
    await expect(
      database.db.execute(sql`
        insert into dr_runs (id, trigger, provider, target_fingerprint, status, started_at)
        values (${runId}, 'scheduled', 'cos', 'cos:b:r:p', 'succeeded', now())
      `),
    ).rejects.toThrow();

    await database.db.execute(sql`
      insert into dr_runs (id, trigger, provider, target_fingerprint, status, started_at)
      values (${runId}, 'manual', 'cos', 'cos:b:r:p', 'succeeded', now())
    `);

    await expect(
      database.db.execute(sql`
        insert into dr_items (
          id, run_id, target_fingerprint, artifact_id, binding_id, project_id, server_id,
          target_kind, declared_path, file_name, object_key, size_bytes, sha256, status, finished_at
        ) values (
          ${randomUUID()}, ${runId}, 'cos:b:r:p', ${randomUUID()}, ${randomUUID()}, ${randomUUID()}, ${randomUUID()},
          'registry', 'registry', 'reg.json', 'p/reg.json', 100, ${"a".repeat(64)}, 'succeeded', now()
        )
      `),
    ).rejects.toThrow();
  });

  it("哨兵密钥、端点 URL、暂存路径与含内网地址的上游报错在响应/库表/事件/日志中零密钥泄密", async () => {
    const sentinelId = "AKID-LEAK-SENTINEL-001";
    const sentinelKey = "SKEY-LEAK-SENTINEL-002";
    const sentinelToken = "STOK-LEAK-SENTINEL-003";
    const sentinelStaging = join(rootDir, "sentinel-staging-secret-path");

    const cosServer = await startFakeCosServer({
      secretId: sentinelId,
      secretKey: "WRONG-SERVER-KEY-TO-FORCE-403",
    });
    const kumaServer = await startFakeKumaServer();
    kumaServer.mode = "error_500";
    const memLog = memoryLog();

    const cfg = loadConfig({
      DR_COS_SECRET_ID: sentinelId,
      DR_COS_SECRET_KEY: sentinelKey,
      DR_COS_SECURITY_TOKEN: sentinelToken,
      DR_COS_BUCKET: "sentinel-bucket",
      DR_COS_REGION: "ap-test",
      DR_COS_ENDPOINT: cosServer.url,
      DR_STAGING_ROOT: sentinelStaging,
      UPTIME_KUMA_BASE_URL: kumaServer.url,
      UPTIME_KUMA_SLUG: "prod",
    });
    const cosAdapter = createCosAdapter({
      secretId: sentinelId,
      secretKey: sentinelKey,
      securityToken: sentinelToken,
      bucket: "sentinel-bucket",
      region: "ap-test",
      prefix: "nexus-dr",
      endpoint: cosServer.url,
    });
    const app = await boot({
      db: database.db,
      log: memLog,
      dataDir: join(rootDir, "sentinel-data-root"),
      projects: { git: cannedGit() },
      drExtensionConfig: cfg.drExtension,
      drExtension: { objectStore: cosAdapter, stagingRoot: sentinelStaging },
    });

    try {
      const admin = await signIn(database.db, app.app, "dr-leak-admin", true);
      const responses = [
        await call(app.app, ROUTES.capabilities, { cookie: admin.cookie }),
        await call(app.app, ROUTES.drStatus, { cookie: admin.cookie }),
        await call(app.app, ROUTES.drRuns, { cookie: admin.cookie }),
        await call(app.app, ROUTES.uptimeStatus, { cookie: admin.cookie }),
      ];
      const httpText = JSON.stringify(responses.map((r) => r.body));
      const dbText = JSON.stringify([
        (await database.db.execute(sql`select * from dr_runs`)).rows,
        (await database.db.execute(sql`select * from dr_items`)).rows,
        (await database.db.execute(sql`select * from events where source = 'dr-extension'`)).rows,
      ]);
      const logText = JSON.stringify(memLog.entries());

      for (const secret of [sentinelId, sentinelKey, sentinelToken, "q-signature"]) {
        expect(httpText).not.toContain(secret);
        expect(dbText).not.toContain(secret);
        expect(logText).not.toContain(secret);
      }
      for (const sensitive of [cosServer.url, kumaServer.url, sentinelStaging, "10.99.88.77"]) {
        expect(httpText).not.toContain(sensitive);
        expect(dbText).not.toContain(sensitive);
      }
    } finally {
      await shutdownApp(app, { close: async () => undefined });
      await cosServer.close();
      await kumaServer.close();
    }
  });
});
