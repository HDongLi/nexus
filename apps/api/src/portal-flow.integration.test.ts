import type { DatabaseHandle } from "@nexus/db";
import type { PortalApp, ProdAdminApp } from "@nexus/portal";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bindingIdOf, releaseIdOf } from "./testing/deploy-tables.ts";
import { fresh, ownHost } from "./testing/deploy-flow.ts";
import { declaration, type DeployStage, type Person, stageDeploy } from "./testing/deploy-stage.ts";
import { createTestDatabase, type Reply } from "./testing/kit.ts";
import { seedGroup } from "./testing/people.ts";

/**
 * 门户模块大厅与管理台业务流集成测试（规格 AP-05、AP-08、AP-09，2026-12-06 W2-P2-BE）：
 * 默认 `/<slug>/` 推导、可见性/上线/上架过滤、停用绑定立即消失、历史不安全外链兜底、
 * 生产管理台全量聚合与零组授权告警翻转。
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

async function deployProject(
  stage: DeployStage,
  owner: Person,
  prefix: string,
): Promise<{ projectId: string; slug: string; serverId: string; bindingId: string }> {
  const slug = fresh(prefix);
  const projectId = await owner.newProject(slug);
  await stage.pushFiles(projectId, {
    "nexus.deploy.json": declaration(),
    "README.md": "# portal\n",
  });
  const serverId = await stage.chief.server(fresh(`${prefix}-srv`), {
    connection: ownHost(prefix),
  });
  const bindingId = bindingIdOf(await stage.chief.bind(projectId, serverId));
  releaseIdOf(await stage.chief.release(bindingId));
  await stage.settled();
  return { projectId, slug, serverId, bindingId };
}

function appsOf(reply: Reply): PortalApp[] {
  expect(reply.status).toBe(200);
  return (reply.body as { apps: PortalApp[] }).apps;
}

function adminAppsOf(reply: Reply): ProdAdminApp[] {
  expect(reply.status).toBe(200);
  return (reply.body as { apps: ProdAdminApp[] }).apps;
}

let database: DatabaseHandle;
let stage: DeployStage;

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageDeploy(database.db);
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

describe("默认入口推导、用户大厅过滤与停用绑定联动（AP-05、AP-08）", () => {
  it("4 工程矩阵（可见已发、不可见已发、可见未发、已发未上架）、停用隐藏与历史不安全外链兜底", async () => {
    const p1 = await deployProject(stage, stage.bob, "vis-pub");
    const p2 = await deployProject(stage, stage.bob, "invis-pub");
    const p3Slug = fresh("vis-undeployed");
    const p3Id = await stage.alice.newProject(p3Slug);
    const p4 = await deployProject(stage, stage.alice, "vis-unpub");

    // 建用户组授权 p1 给 alice；p2 不授权给 alice
    const group = await seedGroup(database.db, {
      name: fresh("grp-lobby"),
      memberIds: [stage.alice.id],
    });
    const assign = await stage.chief.request(`/api/v1/groups/${group.id}/projects`, {
      method: "PUT",
      body: { projectIds: [p1.projectId] },
    });
    expect(assign.status).toBe(200);

    // 将 p4 设为未上架
    const hideP4 = await stage.chief.request(PORTAL.adminApp(p4.projectId), {
      method: "PUT",
      body: validEntry({ published: false }),
    });
    expect(hideP4.status).toBe(200);

    // 普通用户 alice 只能看到 p1，且默认推导 /<slug>/（AP-05、AP-08）
    const aliceApps = appsOf(await stage.alice.request(PORTAL.apps)).filter((app) =>
      [p1.projectId, p2.projectId, p3Id, p4.projectId].includes(app.projectId),
    );
    expect(aliceApps).toHaveLength(1);
    expect(aliceApps[0]).toMatchObject({
      projectId: p1.projectId,
      slug: p1.slug,
      category: "",
      entryMode: "subpath",
      entryUrl: `/${p1.slug}/`,
      health: "healthy",
      role: "user",
    });
    expect(aliceApps[0]?.deployedAt).not.toBe("");

    // 管理员 chief 看到 p1 与 p2（不含未部署 p3 与未上架 p4）
    const chiefApps = appsOf(await stage.chief.request(PORTAL.apps)).filter((app) =>
      [p1.projectId, p2.projectId, p3Id, p4.projectId].includes(app.projectId),
    );
    expect(chiefApps.map((a) => a.projectId).sort()).toEqual([p1.projectId, p2.projectId].sort());
    expect(chiefApps.every((a) => a.role === "admin")).toBe(true);

    // 调整 sortOrder 与业务域分组（含首尾空白自动剥离）：p2(-10) 排在 p1(5) 前，读面透出规整后的 category
    expect(
      (
        await stage.chief.request(PORTAL.adminApp(p2.projectId), {
          method: "PUT",
          body: validEntry({
            sortOrder: -10,
            icon: "sparkles",
            description: "置顶应用",
            category: "  产品与研发  ",
          }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await stage.chief.request(PORTAL.adminApp(p1.projectId), {
          method: "PUT",
          body: validEntry({ sortOrder: 5 }),
        })
      ).status,
    ).toBe(200);
    const ordered = appsOf(await stage.chief.request(PORTAL.apps)).filter((app) =>
      [p1.projectId, p2.projectId].includes(app.projectId),
    );
    expect(ordered.map((a) => [a.projectId, a.category])).toEqual([
      [p2.projectId, "产品与研发"],
      [p1.projectId, ""],
    ]);
    const adminCheck = adminAppsOf(await stage.chief.request(PORTAL.adminApps));
    expect(adminCheck.find((a) => a.projectId === p2.projectId)?.entry.category).toBe("产品与研发");
    expect(adminCheck.find((a) => a.projectId === p1.projectId)?.entry.category).toBe("");

    // 停用 p1 绑定后 p1 从大厅消失；恢复后重新出现（AP-08）
    expect((await stage.chief.disable(p1.bindingId)).status).toBe(200);
    const afterDisable = appsOf(await stage.alice.request(PORTAL.apps));
    expect(afterDisable.some((a) => a.projectId === p1.projectId)).toBe(false);

    expect((await stage.chief.enable(p1.bindingId)).status).toBe(200);
    const afterEnable = appsOf(await stage.alice.request(PORTAL.apps));
    expect(afterEnable.some((a) => a.projectId === p1.projectId)).toBe(true);

    // 模拟历史落库的明文公网外链：大厅读面绝不透出不安全链接，回退为 /<slug>/（AP-08）
    await database.db.execute(
      sql`update portal_app_entries set entry_mode = 'external', subpath = '', effective_subpath = null, external_url = 'http://public.example.com/' where project_id = ${p1.projectId}`,
    );
    const sanitized = appsOf(await stage.alice.request(PORTAL.apps)).find(
      (a) => a.projectId === p1.projectId,
    );
    expect(sanitized).toMatchObject({ entryMode: "subpath", entryUrl: `/${p1.slug}/` });
  });
});

describe("生产管理台全量聚合与零组授权告警（AP-09）", () => {
  it("已部署无组工程亮 zeroGroupWarning，授权组后翻假；未部署工程 authority 为 null", async () => {
    const deployedApp = await deployProject(stage, stage.chief, "adm-dep");
    const undeployedSlug = fresh("adm-undep");
    const undeployedId = await stage.chief.newProject(undeployedSlug);

    const before = adminAppsOf(await stage.chief.request(PORTAL.adminApps));
    const depRow = before.find((a) => a.projectId === deployedApp.projectId);
    const undepRow = before.find((a) => a.projectId === undeployedId);

    expect(depRow).toMatchObject({
      projectId: deployedApp.projectId,
      slug: deployedApp.slug,
      deployed: true,
      enabledBindingCount: 1,
      groupCount: 0,
      zeroGroupWarning: true,
      resolvedEntryUrl: `/${deployedApp.slug}/`,
      authority: {
        serverId: deployedApp.serverId,
        health: "healthy",
      },
    });
    expect(depRow?.authority?.serverName).not.toBe("");
    expect(depRow?.authority?.deployedCommit).toMatch(/^[0-9a-f]{40}$/);

    expect(undepRow).toMatchObject({
      projectId: undeployedId,
      slug: undeployedSlug,
      deployed: false,
      enabledBindingCount: 0,
      groupCount: 0,
      zeroGroupWarning: false,
      authority: null,
      resolvedEntryUrl: `/${undeployedSlug}/`,
    });

    // 已部署排在未部署前面
    expect(before.findIndex((a) => a.projectId === deployedApp.projectId)).toBeLessThan(
      before.findIndex((a) => a.projectId === undeployedId),
    );

    // 授权一个用户组后，groupCount 变为 1，zeroGroupWarning 翻为 false
    const group = await seedGroup(database.db, { name: fresh("grp-admin") });
    expect(
      (
        await stage.chief.request(`/api/v1/groups/${group.id}/projects`, {
          method: "PUT",
          body: { projectIds: [deployedApp.projectId] },
        })
      ).status,
    ).toBe(200);

    const after = adminAppsOf(await stage.chief.request(PORTAL.adminApps));
    expect(after.find((a) => a.projectId === deployedApp.projectId)).toMatchObject({
      groupCount: 1,
      zeroGroupWarning: false,
    });
  });
});
