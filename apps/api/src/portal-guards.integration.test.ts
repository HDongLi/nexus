import type { DatabaseHandle, Db } from "@nexus/db";
import { createFakeServerExecutor } from "@nexus/deploy";
import { createGitRunner, type GitRunner } from "@nexus/projects";
import { createFakeExecutor, type Executor } from "@nexus/servers";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deployed } from "./testing/data-map-stage.ts";
import { fresh } from "./testing/deploy-flow.ts";
import { type DeployStage, stageDeploy } from "./testing/deploy-stage.ts";
import { call, createTestDatabase } from "./testing/kit.ts";

/**
 * 门户模块守门集成测试（规格 AP-01 至 AP-04、AP-06、AP-07，2026-12-06 W2-P2-BE）：
 * 鉴权与权限边界、跨源拦截、表驱动严格入参校验、旧路径 404、读接口零执行器/零 git 阻塞、
 * 保留前缀 400、公网明文 http 400 与子路径冲突 409。
 */

const PORTAL = {
  apps: "/api/v1/portal/apps",
  adminApps: "/api/v1/portal/admin/apps",
  adminApp: (projectId: string) => `/api/v1/portal/admin/apps/${projectId}`,
} as const;

const validEntry = (overrides: Record<string, unknown> = {}) => ({
  entryMode: "subpath",
  subpath: "",
  externalUrl: "",
  icon: "",
  description: "",
  published: true,
  sortOrder: 0,
  ...overrides,
});

async function portalRowCount(db: Db): Promise<number> {
  const rows = await db.execute(sql`select count(*)::int as n from portal_app_entries`);
  return (rows.rows as Array<{ n: number }>)[0]?.n ?? 0;
}

async function portalEventCount(db: Db): Promise<number> {
  const rows = await db.execute(sql`select count(*)::int as n from events where source = 'portal'`);
  return (rows.rows as Array<{ n: number }>)[0]?.n ?? 0;
}

function collectKeys(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, out);
  } else if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      collectKeys(v, out);
    }
  }
  return out;
}

let database: DatabaseHandle;
let stage: DeployStage;
let gitCalls = 0;
let execCalls = 0;

beforeAll(async () => {
  database = await createTestDatabase();
  const realGit = createGitRunner();
  const countingGit: GitRunner = {
    run(args, cwd) {
      gitCalls += 1;
      return realGit.run(args, cwd);
    },
  };
  const innerFake = createFakeServerExecutor({ base: createFakeExecutor().executor });
  const countingExecutor: Executor = {
    get configured() {
      return innerFake.executor.configured;
    },
    run(connection, command, options) {
      execCalls += 1;
      return innerFake.executor.run(connection, command, options);
    },
    upload(target, localPath, remotePath, options) {
      execCalls += 1;
      return innerFake.executor.upload(target, localPath, remotePath, options);
    },
    download(target, remotePath, localPath, options) {
      execCalls += 1;
      return innerFake.executor.download(target, remotePath, localPath, options);
    },
  };
  stage = await stageDeploy(database.db, {
    git: countingGit,
    fake: innerFake,
    executor: countingExecutor,
    servers: { executor: countingExecutor },
  });
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

describe("鉴权、RBAC、CSRF 与旧路径（AP-01、AP-03）", () => {
  it("未登录打四条路由均回 401 auth_required；普通用户打管理路由回 403 auth_forbidden；跨源写回 403", async () => {
    const id = randomUUID();
    for (const [method, path, body] of [
      ["GET", PORTAL.apps, undefined],
      ["GET", PORTAL.adminApps, undefined],
      ["PUT", PORTAL.adminApp(id), validEntry()],
      ["DELETE", PORTAL.adminApp(id), undefined],
    ] as const) {
      const anon = await call(stage.app.app, path, {
        method,
        ...(body === undefined ? {} : { body }),
      });
      expect(anon.status, `${method} ${path}`).toBe(401);
      expect(anon.error?.code).toBe("auth_required");
    }

    for (const [method, path, body] of [
      ["GET", PORTAL.adminApps, undefined],
      ["PUT", PORTAL.adminApp(id), validEntry()],
      ["DELETE", PORTAL.adminApp(id), undefined],
    ] as const) {
      const forbidden = await stage.alice.request(path, {
        method,
        ...(body === undefined ? {} : { body }),
      });
      expect(forbidden.status, `alice ${method} ${path}`).toBe(403);
      expect(forbidden.error?.code).toBe("auth_forbidden");
    }

    const crossPut = await stage.chief.request(PORTAL.adminApp(id), {
      method: "PUT",
      origin: "https://evil.example.com",
      body: validEntry(),
    });
    expect(crossPut.status).toBe(403);
    expect(crossPut.error?.code).toBe("csrf_origin_mismatch");

    const crossDel = await stage.chief.request(PORTAL.adminApp(id), {
      method: "DELETE",
      origin: "https://evil.example.com",
    });
    expect(crossDel.status).toBe(403);
    expect(crossDel.error?.code).toBe("csrf_origin_mismatch");
  });

  it("四个旧路径一律回 404 not_found（AP-03）", async () => {
    for (const legacy of [
      "/api/my/apps",
      "/api/platform/prod-apps",
      "/api/dev-console-base",
      "/api/session/echo",
    ]) {
      const reply = await stage.chief.request(legacy);
      expect(reply.status, legacy).toBe(404);
      expect(reply.error?.code).toBe("not_found");
    }
  });
});

describe("严格入参校验（AP-02）与业务拒绝（AP-06、AP-07）", () => {
  it("非法入参一律回 400 invalid_request，表行与事件数不变", async () => {
    const projectId = await stage.chief.newProject(fresh("guard-val"));
    const rowsBefore = await portalRowCount(database.db);
    const eventsBefore = await portalEventCount(database.db);

    const invalidCases: Array<[string, string, unknown]> = [
      ["包含未声明键", PORTAL.adminApp(projectId), validEntry({ extra: true })],
      ["缺少必填键", PORTAL.adminApp(projectId), { entryMode: "subpath", subpath: "" }],
      ["projectId 非 UUID", PORTAL.adminApp("not-a-uuid"), validEntry()],
      [
        "description 超过 200 码点（四字节表情）",
        PORTAL.adminApp(projectId),
        validEntry({ description: "😀".repeat(201) }),
      ],
      ["sortOrder 非整数", PORTAL.adminApp(projectId), validEntry({ sortOrder: 1.5 })],
      ["sortOrder 小于 -10000", PORTAL.adminApp(projectId), validEntry({ sortOrder: -10_001 })],
      ["sortOrder 大于 10000", PORTAL.adminApp(projectId), validEntry({ sortOrder: 10_001 })],
      ["icon 不在允许集合", PORTAL.adminApp(projectId), validEntry({ icon: "bad-icon" })],
      [
        "subpath 模式下传了 externalUrl",
        PORTAL.adminApp(projectId),
        validEntry({ entryMode: "subpath", externalUrl: "https://app.example.com/" }),
      ],
      [
        "external 模式下传了 subpath",
        PORTAL.adminApp(projectId),
        validEntry({
          entryMode: "external",
          subpath: "demo",
          externalUrl: "https://app.example.com/",
        }),
      ],
      ["subpath 以斜杠开头", PORTAL.adminApp(projectId), validEntry({ subpath: "/demo" })],
      ["subpath 以斜杠结尾", PORTAL.adminApp(projectId), validEntry({ subpath: "demo/" })],
      ["subpath 含连续斜杠", PORTAL.adminApp(projectId), validEntry({ subpath: "a//b" })],
      ["subpath 含大写字母", PORTAL.adminApp(projectId), validEntry({ subpath: "Demo" })],
      [
        "externalUrl 非法格式",
        PORTAL.adminApp(projectId),
        validEntry({ entryMode: "external", externalUrl: "not-a-url" }),
      ],
      [
        "externalUrl 带内嵌账密",
        PORTAL.adminApp(projectId),
        validEntry({ entryMode: "external", externalUrl: "https://user:pass@app.example.com/" }),
      ],
      ["category 非字符串", PORTAL.adminApp(projectId), validEntry({ category: 123 })],
    ];

    for (const [label, path, body] of invalidCases) {
      const reply = await stage.chief.request(path, { method: "PUT", body });
      expect(reply.status, label).toBe(400);
      expect(reply.error?.code, label).toBe("invalid_request");
    }

    // 2026-12-11 T-0123：category 控制字符、行分隔符与超 32 码点均回 400 invalid_request 且 details.field = "category"
    for (const [label, badCategory] of [
      ["category 含换行", "产品\n研发"],
      ["category 首尾含制表符", "\t产品与研发"],
      ["category 含 NUL", "产品\u0000研发"],
      ["category 含行分隔符", "产品\u2028研发"],
      ["category 超过 32 码点（四字节表情）", "🧭".repeat(33)],
    ] as const) {
      const reply = await stage.chief.request(PORTAL.adminApp(projectId), {
        method: "PUT",
        body: validEntry({ category: badCategory }),
      });
      expect(reply.status, label).toBe(400);
      expect(reply.error?.code, label).toBe("invalid_request");
      expect(reply.error?.details, label).toEqual({ field: "category" });
    }

    const badDelete = await stage.chief.request(PORTAL.adminApp("not-a-uuid"), {
      method: "DELETE",
    });
    expect(badDelete.status).toBe(400);
    expect(badDelete.error?.code).toBe("invalid_request");

    // 未知工程 UUID 回 404
    const missingId = randomUUID();
    expect(
      (await stage.chief.request(PORTAL.adminApp(missingId), { method: "PUT", body: validEntry() }))
        .status,
    ).toBe(404);
    expect(
      (await stage.chief.request(PORTAL.adminApp(missingId), { method: "DELETE" })).status,
    ).toBe(404);

    expect(await portalRowCount(database.db)).toBe(rowsBefore);
    expect(await portalEventCount(database.db)).toBe(eventsBefore);

    // 200 个四字节表情码点简介与 trim 后恰好 32 码点的分组应放行
    const emojiOk = await stage.chief.request(PORTAL.adminApp(projectId), {
      method: "PUT",
      body: validEntry({ description: "😀".repeat(200), category: `  ${"🧭".repeat(32)}  ` }),
    });
    expect(emojiOk.status).toBe(200);
    expect((emojiOk.body as { entry: { category: string } }).entry.category).toBe("🧭".repeat(32));
  });

  it("保留前缀回 400 portal_subpath_reserved；公网明文 http 与非法协议回 400 portal_insecure_entry_url；子路径冲突回 409 portal_subpath_taken", async () => {
    const slugA = fresh("guard-a");
    const slugB = fresh("guard-b");
    const idA = await stage.chief.newProject(slugA);
    const idB = await stage.chief.newProject(slugB);

    for (const reserved of ["api", "api/demo", "prod", "apps/x", "ai-gateway/v1"]) {
      const res = await stage.chief.request(PORTAL.adminApp(idA), {
        method: "PUT",
        body: validEntry({ subpath: reserved }),
      });
      expect(res.status, reserved).toBe(400);
      expect(res.error?.code, reserved).toBe("portal_subpath_reserved");
    }

    for (const badUrl of [
      "http://app.example.com/",
      "http://93.184.216.34/dash",
      "javascript:alert(1)",
      "data:text/html,hi",
    ]) {
      const res = await stage.chief.request(PORTAL.adminApp(idA), {
        method: "PUT",
        body: validEntry({ entryMode: "external", externalUrl: badUrl }),
      });
      expect(res.status, badUrl).toBe(400);
      expect(res.error?.code, badUrl).toBe("portal_insecure_entry_url");
    }

    // 合法外部链接：https、localhost、.local 放行
    for (const goodUrl of [
      "https://app.example.com/",
      "http://localhost:3000/",
      "http://demo.local:8080/app",
    ]) {
      const res = await stage.chief.request(PORTAL.adminApp(idA), {
        method: "PUT",
        body: validEntry({ entryMode: "external", externalUrl: goodUrl }),
      });
      expect(res.status, goodUrl).toBe(200);
      expect((res.body as { resolvedEntryUrl: string }).resolvedEntryUrl).toBe(goodUrl);
    }

    // 把 A 切回默认子路径
    expect(
      (
        await stage.chief.request(PORTAL.adminApp(idA), {
          method: "PUT",
          body: validEntry({ description: "A 默认子路径" }),
        })
      ).status,
    ).toBe(200);

    // 将 B 的 subpath 设为 A 的 slug → 409 portal_subpath_taken
    const conflictSlug = await stage.chief.request(PORTAL.adminApp(idB), {
      method: "PUT",
      body: validEntry({ subpath: slugA }),
    });
    expect(conflictSlug.status).toBe(409);
    expect(conflictSlug.error?.code).toBe("portal_subpath_taken");

    // 另一新工程 C（未建行）默认占用 slugC，B 抢 slugC 同样 409
    const slugC = fresh("guard-c");
    await stage.chief.newProject(slugC);
    const conflictDefault = await stage.chief.request(PORTAL.adminApp(idB), {
      method: "PUT",
      body: validEntry({ subpath: slugC }),
    });
    expect(conflictDefault.status).toBe(409);
    expect(conflictDefault.error?.code).toBe("portal_subpath_taken");
  });
});

describe("零阻塞与零路径外泄（AP-04）", () => {
  it("两条读接口零执行器、零 git 调用，响应不含内部路径与敏感字段", async () => {
    await deployed(stage, "noblock");
    // 先确认计数桩真实接线且在发布路径上确实被调用过
    expect(gitCalls).toBeGreaterThan(0);
    expect(execCalls).toBeGreaterThan(0);

    const baseBefore = stage.base.calls.length;
    const dataFakeBefore = stage.dataFake.calls.length;
    gitCalls = 0;
    execCalls = 0;

    const userRes = await stage.alice.request(PORTAL.apps);
    const adminUserRes = await stage.chief.request(PORTAL.apps);
    const adminRes = await stage.chief.request(PORTAL.adminApps);

    expect(userRes.status).toBe(200);
    expect(adminUserRes.status).toBe(200);
    expect(adminRes.status).toBe(200);

    expect(gitCalls).toBe(0);
    expect(execCalls).toBe(0);
    expect(stage.base.calls.length).toBe(baseBefore);
    expect(stage.dataFake.calls.length).toBe(dataFakeBefore);

    const allKeys = new Set([...collectKeys(userRes.body), ...collectKeys(adminRes.body)]);
    for (const forbidden of [
      "appRoot",
      "appDir",
      "dataRoot",
      "port",
      "service",
      "host",
      "password",
      "secret",
      "connection",
    ]) {
      expect(allKeys.has(forbidden), `响应泄漏字段 ${forbidden}`).toBe(false);
    }
  });
});
