import type { DatabaseHandle } from "@nexus/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type DeployStage, stageDeploy } from "./testing/deploy-stage.ts";
import { eventCount, reasonsOf, remove, sixTableCounts } from "./testing/deletion.ts";
import { call, createTestDatabase } from "./testing/kit.ts";
import { FAST_READY, QUEUE } from "./testing/queue-stage.ts";
import { waitEvents, waitRunning, waitSettled } from "./testing/queue.ts";
import {
  createSandbox,
  discardSandbox,
  newProject,
  sandboxOf,
  stopSession,
  type Harness,
  type Project,
} from "./testing/sandboxes.ts";
import { SESSIONS, TEST_ASSISTANTS } from "./testing/sessions.ts";
import { listing, projectRows } from "./testing/projects.ts";

/**
 * 挡着的情形里归会话和队列的三种（规格 P-40 的 a、b、d）：在役的沙盒、没结束的会话、没收场的队列任务。
 * 现场带假助手（会话真拉起）和假的队列定时器（任务入队后停在排队，不派发），发布模块的执行器是假的：数得出调用。
 * 每种被拒时记录、关系、目录、事件、六张表、假执行器的调用数都与删之前相同（规格 P-40、P-47）。
 */

let database: DatabaseHandle;
let stage: DeployStage;
let h: Harness;
const db = () => database.db;

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageDeploy(database.db, {
    assistants: TEST_ASSISTANTS,
    queueTuning: { ...FAST_READY },
  });
  h = { db: stage.db, app: stage.app, root: stage.projectsRoot };
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

const executorCalls = (): number => stage.base.calls.length + stage.fake.state.calls.length;

/** 删之前的现场：记录、仓库目录、事件总数、六张表、假执行器的调用数。 */
async function scene() {
  return {
    records: await projectRows(database.db),
    dirs: await listing(h.root),
    events: await eventCount(database.db),
    tables: await sixTableCounts(database.db),
    executorCalls: executorCalls(),
  };
}

const post = (
  path: string,
  project: Project,
  body?: unknown,
): Promise<{ status: number; body: unknown }> =>
  call(stage.app.app, path, {
    method: "POST",
    cookie: project.cookie,
    ...(body === undefined ? {} : { body }),
  });

/** 开一个聊天位并等它真在跑（状态和 started 事件都落了）。 */
async function runningChat(project: Project, name: string): Promise<string> {
  const created = await post(SESSIONS.sessionsOf(project.projectId), project, {
    kind: "chat",
    name,
  });
  expect(created.status).toBe(201);
  const sessionId = (created.body as { session: { id: string } }).session.id;
  expect(
    (await post(SESSIONS.start(project.projectId, sessionId), project, { assistant: "fake" }))
      .status,
  ).toBe(200);
  await waitRunning(db(), sessionId);
  await waitEvents(db(), "sessions.session.started", sessionId, 1);
  return sessionId;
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

describe("挡着的：会话、沙盒、队列任务（规格 P-40、P-41）", () => {
  it("有没结束的会话：409，reasons 恰是 session_running，什么都不动；停掉之后再删：200", async () => {
    const project = await newProject(h, "del-sess");
    const sessionId = await runningChat(project, "work");
    const before = await scene();
    const reply = await remove(stage.app.app, project.cookie, project.projectId, "req-session");
    expectBlocked(reply, ["session_running"], "req-session");
    expect(reply.error?.message).toBe("这个工程现在删不了：有会话的助手还在运行。先处理这些再删。");
    expect(await scene()).toEqual(before);

    // 停掉会话（收尾的事件也落了）再删：成了；删除期间假执行器一次都没被调
    await post(SESSIONS.stop(project.projectId, sessionId), project);
    await waitSettled(db(), sessionId, "person");
    await waitEvents(db(), "sessions.session.stopped", sessionId, 1);
    const calls = executorCalls();
    expect((await remove(stage.app.app, project.cookie, project.projectId)).status).toBe(200);
    expect(executorCalls()).toBe(calls);
    expect((await projectRows(database.db)).map((row) => row.id)).not.toContain(project.projectId);
  }, 30_000);

  it("有在役的沙盒：409 sandbox_active（会话停了也还挡）；废弃之后再删：200", async () => {
    const project = await newProject(h, "del-sbx");
    const created = await createSandbox(h, project, "del-sbx-task");
    const sandbox = sandboxOf(created);
    await waitRunning(db(), sandbox.sessionId);
    await waitEvents(db(), "sessions.session.started", sandbox.sessionId, 1);
    // 先停掉沙盒的会话：只剩「在役的沙盒」一样挡着
    await stopSession(h, project, sandbox.sessionId);
    await waitEvents(db(), "sessions.session.stopped", sandbox.sessionId, 1);

    const before = await scene();
    expectBlocked(
      await remove(stage.app.app, project.cookie, project.projectId, "req-sandbox"),
      ["sandbox_active"],
      "req-sandbox",
    );
    expect(await scene()).toEqual(before);

    const discarded = await discardSandbox(h, project, sandbox.id);
    expect(discarded.status, JSON.stringify(discarded.body)).toBe(200);
    const calls = executorCalls();
    expect((await remove(stage.app.app, project.cookie, project.projectId)).status).toBe(200);
    expect(executorCalls()).toBe(calls);
  }, 30_000);

  it("有没收场的队列任务：409 task_open；取消之后再删：200", async () => {
    const project = await newProject(h, "del-task");
    const enqueued = await call(stage.app.app, QUEUE.tasksOf(project.projectId), {
      method: "POST",
      cookie: project.cookie,
      body: { text: "把 README 改一句" },
    });
    expect(enqueued.status).toBe(201);
    const taskId = (enqueued.body as { task: { id: string } }).task.id;
    // 假定时器没放：任务停在排队，没有沙盒、没有会话
    const before = await scene();
    expectBlocked(
      await remove(stage.app.app, project.cookie, project.projectId, "req-task"),
      ["task_open"],
      "req-task",
    );
    expect(await scene()).toEqual(before);

    expect((await post(QUEUE.cancel(project.projectId, taskId), project)).status).toBe(200);
    expect((await remove(stage.app.app, project.cookie, project.projectId)).status).toBe(200);
  }, 30_000);
});
