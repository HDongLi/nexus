import type { DatabaseHandle } from "@nexus/db";
import { createQueueRepo, type QueueRepo } from "@nexus/queue";
import { authErrorCodes } from "@nexus/identity";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  act,
  enqueue,
  enqueuedId,
  HOST,
  QUEUE,
  queueEvents,
  stageQueue,
  taskCount,
  taskRowsOf,
  type QueueStage,
} from "./testing/queue-stage.ts";
import { userIdOfProject } from "./testing/queue.ts";
import {
  boot,
  call,
  createTestDatabase,
  dumpWarnings,
  type Reply,
  type TestApp,
} from "./testing/kit.ts";
import { leaksPath, pgDetail, projectRoots } from "./testing/projects.ts";
import { newProject } from "./testing/sandboxes.ts";
import { projectFor } from "./testing/sessions.ts";

/**
 * 队列的路由（规格 Q-02 到 Q-06、Q-51 的 HTTP 那一半）：旧路径 404、看不见 404、未登录 401 且任何请求头都
 * 造不出无账号的调用、引用约束拒删、形状不合 400、响应不出服务器路径。入队的条目、判重、安检、两扇门
 * 在 queue-enqueue.integration.test.ts；派发、收尾、工位各有自己的文件。
 * 这里入的队不派发：定时器是假的，拍由用例决定。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let stage: QueueStage;
const db = (): DatabaseHandle["db"] => database.db;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  stage = await stageQueue(database.db, await roots.fresh());
}, 30_000);

afterAll(async () => {
  await stage.app.queue.service.shutdown();
  await stage.app.sessions.service.shutdown();
  await roots.removeAll();
  await database.close();
});

/** 把一个工程里还在排队的任务都取消掉：不给后面的用例留活（取消排队中的不建沙盒、不叫醒）。 */
async function drainQueued(projectId: string, cookie: string): Promise<void> {
  for (const row of await taskRowsOf(db(), projectId)) {
    if (row.status === "queued") await act(stage.app.app, cookie, projectId, row.id, "cancel");
  }
}

describe("旧路径不保留（Q-03）", () => {
  it("四个旧路径，读和写各回 404 not_found", async () => {
    const { cookie } = await projectFor(database.db, stage.app, "legacy");
    const headers = { ...HOST, cookie, "content-type": "application/json" };
    const cases: Array<[string, RequestInit]> = [
      ["/api/projects/demo/queue", { method: "GET", headers }],
      ["/api/projects/demo/queue", { method: "POST", headers, body: "{}" }],
      [
        "/api/projects/demo/queue/add",
        { method: "POST", headers, body: JSON.stringify({ text: "x" }) },
      ],
      [
        "/api/projects/demo/queue/op",
        { method: "POST", headers, body: JSON.stringify({ op: "cancel" }) },
      ],
      ["/api/projects/demo/queue/op", { method: "GET", headers }],
      ["/api/queue/summary", { method: "GET", headers }],
      ["/api/queue/summary", { method: "POST", headers, body: "{}" }],
    ];
    for (const [path, init] of cases) {
      const res = await stage.app.app.request(path, init);
      expect(res.status, `${String(init.method)} ${path}`).toBe(404);
      expect(((await res.json()) as { error: { code: string } }).error.code, path).toBe(
        "not_found",
      );
    }
  }, 30_000);
});

describe("看不见回 404（Q-05）", () => {
  it("乙访问甲的工程：七条路由逐条 404；响应体去掉请求号后与访问不存在的编号逐字相等；任务不属于路径里的工程也是 404", async () => {
    const alice = await projectFor(database.db, stage.app, "alice-404");
    const bob = await projectFor(database.db, stage.app, "bob-404");
    const taskId = enqueuedId(
      await enqueue(stage.app.app, alice.cookie, alice.projectId, { text: "甲的任务" }),
    );
    const ghost = randomUUID();
    const ghostProject = randomUUID();
    const strip = (reply: Reply | undefined): unknown => ({
      code: reply?.error?.code,
      message: reply?.error?.message,
    });
    type Hit = (cookie: string, projectId: string, taskId: string) => Promise<Reply>;
    const routes: Array<[string, Hit]> = [
      ["清单", (cookie, projectId) => call(stage.app.app, QUEUE.tasksOf(projectId), { cookie })],
      [
        "入队",
        (cookie, projectId) => enqueue(stage.app.app, cookie, projectId, { text: "乙想入队" }),
      ],
      [
        "读单条",
        (cookie, projectId, id) => call(stage.app.app, QUEUE.task(projectId, id), { cookie }),
      ],
      ["取消", (cookie, projectId, id) => act(stage.app.app, cookie, projectId, id, "cancel")],
      ["置顶", (cookie, projectId, id) => act(stage.app.app, cookie, projectId, id, "pin")],
      ["继续", (cookie, projectId, id) => act(stage.app.app, cookie, projectId, id, "resume")],
      ["重试", (cookie, projectId, id) => act(stage.app.app, cookie, projectId, id, "retry")],
    ];
    for (const [label, hit] of routes) {
      const seen = await hit(bob.cookie, alice.projectId, taskId);
      const miss = await hit(bob.cookie, ghostProject, ghost);
      expect(seen.status, label).toBe(404);
      expect(seen.error?.code, label).toBe("not_found");
      expect(miss.status, label).toBe(404);
      expect(strip(seen), label).toEqual(strip(miss));
    }
    // 任务不属于路径里的工程：甲拿自己的任务编号到乙的工程里查，也是 404。
    const cross = await call(stage.app.app, QUEUE.task(bob.projectId, taskId), {
      cookie: alice.cookie,
    });
    expect(cross.status).toBe(404);
    await drainQueued(alice.projectId, alice.cookie);
  }, 30_000);
});

describe("未登录 401，任何请求头都造不出无账号的调用（Q-51）", () => {
  it("七条路由一律 401：带 X-Forwarded-For: 127.0.0.1、乱填 Authorization 也 401；请求体里塞调用方也是 401；什么都没落", async () => {
    const projectId = randomUUID();
    const taskId = randomUUID();
    const routes: Array<[string, RequestInit]> = [
      [QUEUE.tasksOf(projectId), { method: "GET" }],
      [QUEUE.tasksOf(projectId), { method: "POST", body: JSON.stringify({ text: "x" }) }],
      [QUEUE.task(projectId, taskId), { method: "GET" }],
      [QUEUE.cancel(projectId, taskId), { method: "POST" }],
      [QUEUE.pin(projectId, taskId), { method: "POST" }],
      [QUEUE.resume(projectId, taskId), { method: "POST" }],
      [QUEUE.retry(projectId, taskId), { method: "POST" }],
    ];
    const headers: Array<[string, Record<string, string>]> = [
      ["什么都不带", {}],
      ["回环地址", { "x-forwarded-for": "127.0.0.1", "x-real-ip": "127.0.0.1" }],
      ["乱填的 Bearer", { authorization: `Bearer ${randomUUID()}${randomUUID()}` }],
      ["回环地址加 Bearer", { "x-forwarded-for": "127.0.0.1", authorization: "Bearer platform" }],
    ];
    const tasksBefore = await taskCount(db());
    const eventsBefore = (await queueEvents(db())).length;
    for (const [label, extra] of headers) {
      for (const [path, init] of routes) {
        const res = await stage.app.app.request(path, {
          ...init,
          headers: {
            ...HOST,
            ...(init.body === undefined ? {} : { "content-type": "application/json" }),
            ...extra,
          },
        });
        expect(res.status, `${label}：${String(init.method)} ${path}`).toBe(401);
        expect(
          ((await res.json()) as { error: { code: string } }).error.code,
          `${label}：${path}`,
        ).toBe(authErrorCodes.required);
      }
    }
    // 想在请求体里塞一个调用方：访问闸在读正文之前就拦了，连 400 都轮不到。
    const smuggled = await stage.app.app.request(QUEUE.tasksOf(projectId), {
      method: "POST",
      headers: { ...HOST, "content-type": "application/json", "x-forwarded-for": "127.0.0.1" },
      body: JSON.stringify({ text: "x", platform: true, behalfOf: randomUUID() }),
    });
    expect(smuggled.status).toBe(401);
    expect(await taskCount(db())).toBe(tasksBefore);
    expect(await queueEvents(db())).toHaveLength(eventsBefore);
  }, 30_000);

  it("引用约束拒删：绕过接口直接删一个任务指着的沙盒行，库拒绝（23001 或 23503）", async () => {
    const p = await newProject(stage.h, "fk");
    const owner = { id: await userIdOfProject(db(), p.projectId), isAdmin: false, groupIds: [] };
    const created = await stage.app.sessions.service.createSandbox(
      owner,
      p.projectId,
      { task: "fk-target" },
      undefined,
    );
    if (created.kind !== "created") throw new Error(`沙盒没有建出来：${String(created.kind)}`);
    const taskId = randomUUID();
    await db().execute(
      sql`insert into queue_tasks (id, project_id, text, priority, status, reason, source, attempt, created_at, dispatch_failures, receipt_seq, conflict_rounds, merge_failures, sandbox_id)
          values (${taskId}, ${p.projectId}, 'x', 'normal', 'running', '', 'api', 1, now(), 0, 0, 0, 0, ${created.view.row.id})`,
    );
    const detail = await db()
      .execute(sql`delete from sandboxes where id = ${created.view.row.id}`)
      .then(
        () => ({ code: "00000", constraint: "" }),
        (err: unknown) => pgDetail(err),
      );
    expect(
      detail.code === "23001" || detail.code === "23503",
      `SQLSTATE ${String(detail.code)}`,
    ).toBe(true);
    expect(detail.constraint).toContain("queue_tasks");
    // 收拾现场：直写的任务行删掉（队列的行），沙盒交会话模块废弃。
    await db().execute(sql`delete from queue_tasks where id = ${taskId}`);
    await stage.app.sessions.service.discardSandbox(
      owner,
      p.projectId,
      created.view.row.id,
      { force: true },
      undefined,
    );
  }, 60_000);
});

describe("形状不合 400（Q-02）", () => {
  it("缺 text、priority 不在三种之内、带 source、带 status、带 createdById、dedupeKey 超长、编号不是 UUID 各回 400；任务数、事件数不变", async () => {
    const { cookie, projectId } = await projectFor(database.db, stage.app, "alice-400");
    const tasksBefore = await taskCount(db());
    const eventsBefore = (await queueEvents(db())).length;
    const bad: Array<[string, () => Promise<Reply>]> = [
      ["缺 text", () => enqueue(stage.app.app, cookie, projectId, {})],
      [
        "priority 不在三种之内",
        () => enqueue(stage.app.app, cookie, projectId, { text: "x", priority: "urgent" }),
      ],
      ["带 source", () => enqueue(stage.app.app, cookie, projectId, { text: "x", source: "dev" })],
      [
        "带 status",
        () => enqueue(stage.app.app, cookie, projectId, { text: "x", status: "running" }),
      ],
      [
        "带 createdById",
        () => enqueue(stage.app.app, cookie, projectId, { text: "x", createdById: randomUUID() }),
      ],
      [
        "dedupeKey 超长",
        () => enqueue(stage.app.app, cookie, projectId, { text: "x", dedupeKey: "k".repeat(129) }),
      ],
      ["taskId 不是 UUID", () => act(stage.app.app, cookie, projectId, "not-a-uuid", "cancel")],
      ["projectId 不是 UUID", () => call(stage.app.app, QUEUE.tasksOf("demo"), { cookie })],
    ];
    for (const [label, hit] of bad) {
      const reply = await hit();
      expect(reply.status, label).toBe(400);
      expect(reply.error?.code, label).toBe("invalid_request");
    }
    expect(await taskCount(db())).toBe(tasksBefore);
    expect(await queueEvents(db())).toHaveLength(eventsBefore);
  }, 30_000);

  it("四个动作不收请求体：带着 status 也不改状态，照常按动作办（Q-43 的契约那一半）", async () => {
    const { cookie, projectId } = await projectFor(database.db, stage.app, "alice-nobody");
    const taskId = enqueuedId(await enqueue(stage.app.app, cookie, projectId, { text: "x" }));
    const pinned = await call(stage.app.app, QUEUE.pin(projectId, taskId), {
      method: "POST",
      cookie,
      body: { status: "done" },
    });
    expect(pinned.status).toBe(200);
    const row = await taskRowsOf(db(), projectId);
    expect(row[0]?.status).toBe("queued");
    expect(row[0]?.pinned_at).not.toBeNull();
    await drainQueued(projectId, cookie);
  }, 30_000);
});

describe("不出服务器路径，失败日志带请求号（Q-06）", () => {
  it("七条路由成功和失败的响应里都没有 PROJECTS_ROOT、DATA_DIR 的值", async () => {
    const { cookie, projectId } = await projectFor(database.db, stage.app, "alice-q06");
    const root = stage.h.root;
    const replies: Reply[] = [
      await call(stage.app.app, QUEUE.tasksOf(projectId), { cookie }),
      await enqueue(stage.app.app, cookie, projectId, { text: "路径测试" }),
      await enqueue(stage.app.app, cookie, projectId, { text: "x", source: "dev" }),
      await enqueue(stage.app.app, cookie, projectId, { text: "x", priority: "urgent" }),
      await call(stage.app.app, QUEUE.tasksOf(randomUUID()), { cookie }),
    ];
    const created = replies[1]?.body as { task?: { id?: unknown } } | undefined;
    const taskId = created?.task?.id;
    if (typeof taskId !== "string") throw new Error("入队没有带回任务编号");
    replies.push(
      await call(stage.app.app, QUEUE.task(projectId, taskId), { cookie }),
      await act(stage.app.app, cookie, projectId, taskId, "pin"),
      await act(stage.app.app, cookie, projectId, taskId, "resume"),
      await act(stage.app.app, cookie, projectId, taskId, "retry"),
      await act(stage.app.app, cookie, projectId, taskId, "cancel"),
      await act(stage.app.app, cookie, projectId, taskId, "cancel"),
    );
    for (const reply of replies) {
      const text = JSON.stringify(reply.body);
      expect(leaksPath(text, root), `状态 ${String(reply.status)}：${text}`).toBe(false);
    }
    await drainQueued(projectId, cookie);
  }, 30_000);

  it("仓储在写入之后抛错：回 500 internal_error、正文不带路径，日志里的报错行带着同一个请求号", async () => {
    const { cookie, projectId } = await projectFor(database.db, stage.app, "alice-log");
    const real = createQueueRepo();
    const state = { armed: false };
    const repo: QueueRepo = {
      ...real,
      async insert(ex, row) {
        const inserted = await real.insert(ex, row);
        if (state.armed) throw new Error(`桩：写入后抛错 ${stage.h.root}`);
        return inserted;
      },
    };
    const throwing: TestApp = await boot({
      db: database.db,
      projectsRoot: stage.h.root,
      dataDir: stage.h.root,
      queue: { repo },
    });
    try {
      state.armed = true;
      const reply = await enqueue(throwing.app, cookie, projectId, { text: "会炸的" }, "req-log-1");
      expect(reply.status, dumpWarnings(throwing)).toBe(500);
      expect(reply.error?.code).toBe("internal_error");
      expect(leaksPath(JSON.stringify(reply.body), stage.h.root)).toBe(false);
      const line = throwing.log.entries().find((entry) => entry.requestId === reply.requestId);
      expect(line, dumpWarnings(throwing)).toBeDefined();
      expect(line?.err).toBeDefined();
    } finally {
      state.armed = false;
      await throwing.queue.service.shutdown();
      await throwing.sessions.service.shutdown();
    }
    // 行和事件都回滚了（Q-55 的入队那一景在 queue-events 里逐场景再验）。
    expect((await taskRowsOf(db(), projectId)).some((row) => row.text === "会炸的")).toBe(false);
  }, 30_000);
});
