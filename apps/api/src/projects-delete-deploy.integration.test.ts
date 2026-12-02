import type { DatabaseHandle } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { declaration, type DeployStage, stageDeploy } from "./testing/deploy-stage.ts";
import {
  bindingCount,
  bindingIdOf,
  bindingRow,
  releaseIdOf,
  releaseRow,
  releaseRowsOf,
} from "./testing/deploy-tables.ts";
import {
  DELETE_BLOCKERS,
  eventCount,
  reasonsOf,
  remove,
  sixTableCounts,
  stubChecks,
} from "./testing/deletion.ts";
import { BUILD, fresh, mark, ownHost, ready, sawCommand } from "./testing/deploy-flow.ts";
import { call, createTestDatabase } from "./testing/kit.ts";
import { waitEvents, waitRunning } from "./testing/queue.ts";
import { FAST_READY, QUEUE } from "./testing/queue-stage.ts";
import { createSandbox, discardSandbox, sandboxOf, stopSession } from "./testing/sandboxes.ts";
import { SESSIONS, TEST_ASSISTANTS } from "./testing/sessions.ts";
import { createdId, create, listing, projectGroupRows, projectRows } from "./testing/projects.ts";
import { waitFor } from "./testing/servers-stage.ts";

/**
 * 挡着的情形里归发布的两种（规格 P-40 的 c；设计 08 待裁点 2：停在停用绑定上的一次在途发布）、五样同时有、
 * 库那一道（检查恒回「没有」而事务里被引用约束拦下，规格 P-42）、发布历史比工程活得久（规格 P-45、P-46）。
 * 远端是仓里的假服务器；在途的发布让它挂起，拨开才接着走。
 */

let database: DatabaseHandle;
let stage: DeployStage;
const db = () => database.db;
const executorCalls = (): number => stage.base.calls.length + stage.fake.state.calls.length;

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageDeploy(database.db, {
    assistants: TEST_ASSISTANTS,
    queueTuning: { ...FAST_READY },
  });
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

/** 删之前的现场：记录、关系、绑定数、仓库目录、事件总数、六张表、假执行器的调用数。 */
async function scene(app: DeployStage) {
  return {
    records: await projectRows(database.db),
    groups: await projectGroupRows(database.db),
    bindings: await bindingCount(database.db),
    dirs: await listing(app.projectsRoot),
    events: await eventCount(database.db),
    tables: await sixTableCounts(database.db),
    executorCalls: executorCalls(),
  };
}

function expectBlocked(
  reply: Awaited<ReturnType<typeof remove>>,
  reasons: string[],
  requestId: string,
) {
  expect(reply.status).toBe(409);
  expect(reply.error).toMatchObject({
    code: "projects_delete_blocked",
    requestId,
    details: { reasons },
  });
  expect(reasonsOf(reply)).toEqual(reasons);
}

describe("挡着的：发布（规格 P-40、P-41）", () => {
  it("有启用中的绑定：409，reasons 恰是 binding_enabled，什么都不动；停用之后再删：200，停用的绑定随工程删掉", async () => {
    const { projectId, bindingId } = await ready(stage, "del-bind");
    const before = await scene(stage);
    const reply = await remove(stage.app.app, stage.alice.cookie, projectId, "req-bind");
    expectBlocked(reply, ["binding_enabled"], "req-bind");
    expect(reply.error?.message).toBe("这个工程现在删不了：有启用中的发布绑定。先处理这些再删。");
    expect(await scene(stage)).toEqual(before);

    expect((await stage.chief.disable(bindingId)).status).toBe(200);
    const calls = executorCalls();
    expect((await remove(stage.app.app, stage.alice.cookie, projectId)).status).toBe(200);
    expect(executorCalls()).toBe(calls);
    expect(await bindingRow(db(), bindingId)).toBeUndefined();
    expect((await projectRows(database.db)).map((row) => row.id)).not.toContain(projectId);
    expect(await listing(stage.projectsRoot)).not.toContain(`${projectId}.git`);
  }, 30_000);

  it("停在停用绑定上的一次在途发布：409 release_in_flight；等发布收场再删：200，发布记录还在、bindingId 置空", async () => {
    const { projectId, bindingId, host } = await ready(
      stage,
      "del-inflight",
      declaration({ build: BUILD }),
    );
    stage.fake.script.push({
      step: "step",
      commandIncludes: BUILD,
      outcome: "hang",
      host: host.host,
    });
    const at = mark(stage);
    const releaseId = releaseIdOf(await stage.alice.release(bindingId));
    await waitFor("构建那一条命令", () => sawCommand(stage, BUILD, at));
    // 在途时停用是允许的（规格 RL-24、RL-57）：停用之后发布照常跑完，所以停用的绑定上也可能有在途的
    expect((await stage.chief.disable(bindingId)).status).toBe(200);
    expect((await bindingRow(db(), bindingId))?.enabled).toBe(false);

    const before = await scene(stage);
    expectBlocked(
      await remove(stage.app.app, stage.alice.cookie, projectId, "req-inflight"),
      ["release_in_flight"],
      "req-inflight",
    );
    expect(await scene(stage)).toEqual(before);

    stage.fake.releaseHanging();
    await stage.settled();
    expect((await releaseRow(db(), releaseId))?.status).toBe("succeeded");
    const calls = executorCalls();
    expect((await remove(stage.app.app, stage.alice.cookie, projectId)).status).toBe(200);
    expect(executorCalls()).toBe(calls);
    // 发布历史活着，还挂着旧工程的编号；绑定没了，记录上的 bindingId 随约束置空
    expect(await releaseRow(db(), releaseId)).toMatchObject({
      project_id: projectId,
      binding_id: null,
      status: "succeeded",
    });
    expect(await bindingRow(db(), bindingId)).toBeUndefined();
  }, 30_000);

  it("五样同时有：reasons 五个都有、次序照表（规格 P-41）；一样样处理完再删：200", async () => {
    // 绑定 A 启用；绑定 B 上一次在途的发布，发起之后停用
    const projectId = await stage.alice.newProject(fresh("del-all-proj"));
    await stage.pushFiles(projectId, {
      "nexus.deploy.json": declaration({ build: BUILD }),
      "README.md": "# all\n",
    });
    const hostB = ownHost("del-all-b");
    const bindingA = bindingIdOf(
      await stage.chief.bind(
        projectId,
        await stage.chief.server(fresh("del-all-srv-a"), { connection: ownHost("del-all-a") }),
      ),
    );
    const bindingB = bindingIdOf(
      await stage.chief.bind(
        projectId,
        await stage.chief.server(fresh("del-all-srv-b"), { connection: hostB }),
      ),
    );
    stage.fake.script.push({
      step: "step",
      commandIncludes: BUILD,
      outcome: "hang",
      host: hostB.host,
    });
    const at = mark(stage);
    releaseIdOf(await stage.alice.release(bindingB));
    await waitFor("构建那一条命令", () => sawCommand(stage, BUILD, at));
    expect((await stage.chief.disable(bindingB)).status).toBe(200);
    // 一个在跑的聊天位；一个在役的沙盒（它的会话停了）；一条排队的任务
    const who = { cookie: stage.alice.cookie, projectId };
    const chat = await call(stage.app.app, SESSIONS.sessionsOf(projectId), {
      method: "POST",
      cookie: who.cookie,
      body: { kind: "chat", name: "del-all" },
    });
    const chatId = (chat.body as { session: { id: string } }).session.id;
    expect(
      (
        await call(stage.app.app, SESSIONS.start(projectId, chatId), {
          method: "POST",
          cookie: who.cookie,
          body: { assistant: "fake" },
        })
      ).status,
    ).toBe(200);
    await waitRunning(db(), chatId);
    await waitEvents(db(), "sessions.session.started", chatId, 1);
    const project = { cookie: who.cookie, projectId, slug: "" };
    const harness = { db: stage.db, app: stage.app, root: stage.projectsRoot };
    const sandbox = sandboxOf(await createSandbox(harness, project, "del-all-task"));
    await waitRunning(db(), sandbox.sessionId);
    await waitEvents(db(), "sessions.session.started", sandbox.sessionId, 1);
    await stopSession(harness, project, sandbox.sessionId);
    await waitEvents(db(), "sessions.session.stopped", sandbox.sessionId, 1);
    const enqueued = await call(stage.app.app, QUEUE.tasksOf(projectId), {
      method: "POST",
      cookie: who.cookie,
      body: { text: "排队着" },
    });
    expect(enqueued.status).toBe(201);
    const taskId = (enqueued.body as { task: { id: string } }).task.id;

    const before = await scene(stage);
    expectBlocked(
      await remove(stage.app.app, who.cookie, projectId, "req-all"),
      [...DELETE_BLOCKERS],
      "req-all",
    );
    expect(await scene(stage)).toEqual(before);

    // 一样样处理完
    stage.fake.releaseHanging();
    await stage.settled();
    expect((await discardSandbox(harness, project, sandbox.id)).status).toBe(200);
    expect(
      (
        await call(stage.app.app, SESSIONS.stop(projectId, chatId), {
          method: "POST",
          cookie: who.cookie,
        })
      ).status,
    ).toBe(200);
    await waitEvents(db(), "sessions.session.stopped", chatId, 1);
    expect(
      (
        await call(stage.app.app, QUEUE.cancel(projectId, taskId), {
          method: "POST",
          cookie: who.cookie,
        })
      ).status,
    ).toBe(200);
    expect((await stage.chief.disable(bindingA)).status).toBe(200);
    const calls = executorCalls();
    expect((await remove(stage.app.app, who.cookie, projectId)).status).toBe(200);
    expect(executorCalls()).toBe(calls);
    expect(await bindingRow(db(), bindingA)).toBeUndefined();
    expect(await bindingRow(db(), bindingB)).toBeUndefined();
  }, 60_000);
});

describe("库那一道（规格 P-42）", () => {
  it("检查恒回「没有」，库里直写一条在途的发布占着停用的绑定：库拒绝，409，reasons 恰是 release_in_flight", async () => {
    const { checks, calls } = stubChecks();
    const local = await stageDeploy(database.db, { deletionChecks: checks });
    try {
      const { projectId, serverId, bindingId } = await ready(local, "del-db");
      expect((await local.chief.disable(bindingId)).status).toBe(200);
      // 绕过接口直写：一条 running 的发布占着那条停用的绑定。装好应用之后才写——启动对账会处置在途的发布
      const releaseId = randomUUID();
      await database.db.execute(sql`
        insert into deploy_releases (id, project_id, server_id, server_name, binding_id, occupied_binding_id, commit, trigger, status, step, reason, switched_back, failure_kind, created_by_id, started_at, finished_at, steps, pending_migrations)
        values (${releaseId}::uuid, ${projectId}::uuid, ${serverId}::uuid, 'db-row', ${bindingId}::uuid, ${bindingId}::uuid, ${"a".repeat(40)}, 'person', 'running', 'fetch', '', false, '', ${local.alice.id}::uuid, now(), null, '[]'::jsonb, null)`);
      const before = await scene(local);
      expectBlocked(
        await remove(local.app.app, local.alice.cookie, projectId, "req-db"),
        ["release_in_flight"],
        "req-db",
      );
      expect(calls).toEqual([
        `sessions:${projectId}`,
        `bindings:${projectId}`,
        `tasks:${projectId}`,
      ]);
      expect(await scene(local)).toEqual(before);

      // 那条发布收场之后再删：成了；发布记录还在（bindingId 随约束置空）
      await database.db.execute(
        sql`update deploy_releases set status = 'failed', occupied_binding_id = null, finished_at = now() where id = ${releaseId}`,
      );
      expect((await remove(local.app.app, local.alice.cookie, projectId)).status).toBe(200);
      expect(await releaseRowsOf(db(), projectId)).toMatchObject([
        { id: releaseId, binding_id: null },
      ]);
    } finally {
      await local.stop();
    }
  }, 30_000);
});

describe("发布历史比工程活得久（规格 P-45、P-46）", () => {
  it("删掉了之后：管理员的发布记录清单里仍有它的历史，看不见这个工程的人没有；六张表不变；同一个短名再建是另一个工程", async () => {
    const first = await ready(stage, "del-hist");
    const detail = await stage.alice.request(`/api/v1/projects/${first.projectId}`);
    const slug = (detail.body as { project: { slug: string } }).project.slug;
    const releaseId = releaseIdOf(await stage.alice.release(first.bindingId));
    await stage.settled();
    expect((await stage.chief.disable(first.bindingId)).status).toBe(200);

    const before = await scene(stage);
    expect((await remove(stage.app.app, stage.alice.cookie, first.projectId)).status).toBe(200);
    const after = await scene(stage);
    // 六张表、关系、事件数都不变（P-47）；少的是记录、绑定、仓库目录
    expect(after.tables).toEqual(before.tables);
    expect(after.groups).toEqual(before.groups);
    expect(after.events).toBe(before.events + 1);
    expect(after.bindings).toBe(before.bindings - 1);
    expect(after.dirs).not.toContain(`${first.projectId}.git`);
    expect(await releaseRowsOf(db(), first.projectId)).toMatchObject([
      { id: releaseId, status: "succeeded", binding_id: null },
    ]);

    const adminList = await stage.chief.releases(`?projectId=${first.projectId}`);
    expect(adminList.status).toBe(200);
    expect((adminList.body as { releases: unknown[] }).releases).toHaveLength(1);
    const bobList = await stage.bob.releases(`?projectId=${first.projectId}`);
    expect(bobList.body).toEqual(expect.objectContaining({ releases: [] }));
    expect(await stage.alice.listBindings(`?projectId=${first.projectId}`)).toMatchObject({
      status: 200,
      body: { bindings: [] },
    });

    const again = createdId(await create(stage.app.app, stage.alice.cookie, { slug }));
    expect(again).not.toBe(first.projectId);
    const dirs = await listing(stage.projectsRoot);
    expect(dirs).toContain(`${again}.git`);
    expect(dirs).not.toContain(`${first.projectId}.git`);
  }, 30_000);
});
