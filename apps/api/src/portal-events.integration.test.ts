import type { DatabaseHandle, Db } from "@nexus/db";
import { createPortalRepo, PORTAL_ENTRY_UPDATED } from "@nexus/portal";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeApp } from "./compose.ts";
import { fresh } from "./testing/deploy-flow.ts";
import { type DeployStage, stageDeploy } from "./testing/deploy-stage.ts";
import { createTestDatabase, memoryLog } from "./testing/kit.ts";

/**
 * 门户模块审计事件、幂等写入、删工程级联清理与事务回滚集成测试（规格 AP-10，2026-12-06 W2-P2-BE）。
 */

const adminApp = (projectId: string) => `/api/v1/portal/admin/apps/${projectId}`;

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

interface PortalEventView {
  type: string;
  source: string;
  subject: string | null;
  payload: Record<string, unknown>;
  trace_id: string | null;
}

async function portalEvents(db: Db, subject: string): Promise<PortalEventView[]> {
  const rows = await db.execute(
    sql`select type, source, subject, payload, trace_id from events where source = 'portal' and subject = ${subject} order by id`,
  );
  return rows.rows as unknown as PortalEventView[];
}

async function entryRowCount(db: Db, projectId: string): Promise<number> {
  const rows = await db.execute(
    sql`select count(*)::int as n from portal_app_entries where project_id = ${projectId}`,
  );
  return (rows.rows as Array<{ n: number }>)[0]?.n ?? 0;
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

describe("审计事件、原值幂等、删工程级联与事务回滚（AP-10）", () => {
  it("PUT/DELETE 发 portal.entry.updated 并带 traceId；原值重发与重复重置零事件；删工程级联清理", async () => {
    const slug = fresh("audit-proj");
    const projectId = await stage.chief.newProject(slug);

    // 默认态重发默认值 → 不写库、不发事件
    expect(
      (
        await stage.chief.request(adminApp(projectId), {
          method: "PUT",
          body: validEntry(),
          requestId: "req-noop-default",
        })
      ).status,
    ).toBe(200);
    expect(await entryRowCount(database.db, projectId)).toBe(0);
    expect(await portalEvents(database.db, projectId)).toHaveLength(0);

    // 默认态调 DELETE → 不写库、不发事件
    expect(
      (
        await stage.chief.request(adminApp(projectId), {
          method: "DELETE",
          requestId: "req-noop-reset",
        })
      ).status,
    ).toBe(200);
    expect(await portalEvents(database.db, projectId)).toHaveLength(0);

    // 实际变更 → 写库并发 reset=false 事件
    const custom = validEntry({
      subpath: `custom/${slug}`,
      icon: "layers",
      description: "审计测试应用",
      published: false,
      sortOrder: 3,
    });
    const updated = await stage.chief.request(adminApp(projectId), {
      method: "PUT",
      body: custom,
      requestId: "req-put-1",
    });
    expect(updated.status).toBe(200);
    expect(updated.body).toEqual({
      entry: { ...custom, category: "" },
      resolvedEntryUrl: `/custom/${slug}/`,
    });

    const eventsAfterPut = await portalEvents(database.db, projectId);
    expect(eventsAfterPut).toEqual([
      {
        type: PORTAL_ENTRY_UPDATED,
        source: "portal",
        subject: projectId,
        trace_id: "req-put-1",
        payload: {
          projectId,
          actorId: stage.chief.id,
          entryMode: "subpath",
          published: false,
          reset: false,
        },
      },
    ]);

    // 原值重发 → 事件数不变
    expect(
      (
        await stage.chief.request(adminApp(projectId), {
          method: "PUT",
          body: custom,
          requestId: "req-put-same",
        })
      ).status,
    ).toBe(200);
    expect(await portalEvents(database.db, projectId)).toHaveLength(1);

    // DELETE 恢复默认 → 删除行并发 reset=true 事件
    const resetRes = await stage.chief.request(adminApp(projectId), {
      method: "DELETE",
      requestId: "req-del-1",
    });
    expect(resetRes.status).toBe(200);
    expect(resetRes.body).toEqual({ ok: true });
    expect(await entryRowCount(database.db, projectId)).toBe(0);

    const eventsAfterDel = await portalEvents(database.db, projectId);
    expect(eventsAfterDel).toHaveLength(2);
    expect(eventsAfterDel[1]).toEqual({
      type: PORTAL_ENTRY_UPDATED,
      source: "portal",
      subject: projectId,
      trace_id: "req-del-1",
      payload: {
        projectId,
        actorId: stage.chief.id,
        entryMode: "subpath",
        published: true,
        reset: true,
      },
    });

    // 再次 DELETE 幂等不发事件
    expect((await stage.chief.request(adminApp(projectId), { method: "DELETE" })).status).toBe(200);
    expect(await portalEvents(database.db, projectId)).toHaveLength(2);

    // 再写一行自定义入口后删除工程 → 不阻挡删除且 ON DELETE CASCADE 同步清空 portal_app_entries
    expect(
      (
        await stage.chief.request(adminApp(projectId), {
          method: "PUT",
          body: validEntry({ description: "等待级联清理" }),
        })
      ).status,
    ).toBe(200);
    expect(await entryRowCount(database.db, projectId)).toBe(1);

    const delProj = await stage.chief.request(`/api/v1/projects/${projectId}`, {
      method: "DELETE",
    });
    expect(delProj.status).toBe(200);
    expect(await entryRowCount(database.db, projectId)).toBe(0);
  });

  it("业务域分组向后兼容与审计（2026-12-11 T-0123）：省略 category 保留既有分组且幂等，空白清空与仅分组行 DELETE 重置均发 5 键事件", async () => {
    const slug = fresh("cat-audit");
    const projectId = await stage.chief.newProject(slug);

    // 1. 仅配置带首尾空白的 category → 剥离空白落库并发 5 键 reset=false 事件
    const setCat = await stage.chief.request(adminApp(projectId), {
      method: "PUT",
      body: validEntry({ category: "  销售与合同  " }),
      requestId: "req-cat-set",
    });
    expect(setCat.status).toBe(200);
    expect(setCat.body).toEqual({
      entry: { ...validEntry(), category: "销售与合同" },
      resolvedEntryUrl: `/${slug}/`,
    });
    expect(await portalEvents(database.db, projectId)).toHaveLength(1);

    // 2. 存量 7 键调用方（省略 category）重发相同其余 7 键 → 保留分组且零新事件
    const omitIdem = await stage.chief.request(adminApp(projectId), {
      method: "PUT",
      body: validEntry(),
      requestId: "req-cat-omit-idem",
    });
    expect(omitIdem.status).toBe(200);
    expect((omitIdem.body as { entry: { category: string } }).entry.category).toBe("销售与合同");
    expect(await portalEvents(database.db, projectId)).toHaveLength(1);

    // 3. 存量 7 键调用方（省略 category）修改 sortOrder → 更新 sortOrder 但保留既有 category 不误擦除
    const omitUpdate = await stage.chief.request(adminApp(projectId), {
      method: "PUT",
      body: validEntry({ sortOrder: 4 }),
      requestId: "req-cat-omit-upd",
    });
    expect(omitUpdate.status).toBe(200);
    expect(omitUpdate.body).toEqual({
      entry: { ...validEntry({ sortOrder: 4 }), category: "销售与合同" },
      resolvedEntryUrl: `/${slug}/`,
    });
    expect(await portalEvents(database.db, projectId)).toHaveLength(2);

    // 4. 显式传空白串清空分组并将 sortOrder 归零 → category 更新为 "" 并发事件
    const clearCat = await stage.chief.request(adminApp(projectId), {
      method: "PUT",
      body: validEntry({ category: "   ", sortOrder: 0 }),
      requestId: "req-cat-clear",
    });
    expect(clearCat.status).toBe(200);
    expect((clearCat.body as { entry: { category: string } }).entry.category).toBe("");
    expect(await portalEvents(database.db, projectId)).toHaveLength(3);

    // 5. 仅自定义了 category 的行调 DELETE 重置 → 删行并发 5 键 reset=true 审计事件
    expect(
      (
        await stage.chief.request(adminApp(projectId), {
          method: "PUT",
          body: validEntry({ category: "财务与人力" }),
          requestId: "req-cat-only",
        })
      ).status,
    ).toBe(200);
    expect(await portalEvents(database.db, projectId)).toHaveLength(4);

    const delOnlyCat = await stage.chief.request(adminApp(projectId), {
      method: "DELETE",
      requestId: "req-cat-del",
    });
    expect(delOnlyCat.status).toBe(200);
    expect(await entryRowCount(database.db, projectId)).toBe(0);
    const allEvents = await portalEvents(database.db, projectId);
    expect(allEvents).toHaveLength(5);
    expect(allEvents[4]).toEqual({
      type: PORTAL_ENTRY_UPDATED,
      source: "portal",
      subject: projectId,
      trace_id: "req-cat-del",
      payload: {
        projectId,
        actorId: stage.chief.id,
        entryMode: "subpath",
        published: true,
        reset: true,
      },
    });
  });

  it("写库后抛错时同一事务内的表写入与事件一起回滚", async () => {
    const slug = fresh("rollback-proj");
    const projectId = await stage.chief.newProject(slug);
    const realRepo = createPortalRepo();
    const composed = await composeApp({
      db: database.db,
      log: memoryLog().log,
      version: "9.9.9",
      runtime: "vtest",
      passwordMinLength: 8,
      projectsRoot: stage.projectsRoot,
      dataDir: stage.dataDir,
      projectDocsRoot: stage.dataDir,
      portal: {
        repo: {
          ...realRepo,
          async upsert(tx, row) {
            await realRepo.upsert(tx, row);
            throw new Error("故意在写入后抛错验证回滚");
          },
        },
      },
    });
    try {
      await expect(
        composed.portal.service.upsertEntry(
          { id: stage.chief.id, isAdmin: true, groupIds: [] },
          projectId,
          validEntry({ description: "应被回滚" }) as never,
          "req-rollback",
        ),
      ).rejects.toThrow("故意在写入后抛错验证回滚");

      expect(await entryRowCount(database.db, projectId)).toBe(0);
      expect(await portalEvents(database.db, projectId)).toHaveLength(0);
    } finally {
      await composed.dataJobs.service.shutdown();
      await composed.deploy.service.shutdown();
      await composed.dataMap.service.shutdown();
      await composed.servers.service.shutdown();
      await composed.queue.service.shutdown();
      await composed.sessions.service.shutdown();
    }
  });
});
