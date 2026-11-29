import type { DatabaseHandle } from "@nexus/db";
import { createQueueRepo, type QueueRepo } from "@nexus/queue";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activeSandboxes } from "./testing/queue-dispatch.ts";
import {
  act,
  enqueue,
  enqueuedId,
  QUEUE,
  queueEvents,
  stageQueue,
  taskCount,
  taskRow,
  taskRowsOf,
  type QueueStage,
} from "./testing/queue-stage.ts";
import { call, createTestDatabase, loginAs, seedUser } from "./testing/kit.ts";
import { userIdOfProject } from "./testing/queue.ts";
import { PASSWORD, seedGroup } from "./testing/people.ts";
import { projectRoots } from "./testing/projects.ts";
import {
  blockingInspection,
  entryRows,
  passingInspection,
  projectFor,
} from "./testing/sessions.ts";

/**
 * 入队的条目与两扇门（规格 Q-07 到 Q-13、Q-43）：逐字段、去首尾空白、安检三态、来源与优先级、判重、
 * 派发器撞上取消时恰有一个生效、看得见工程的人都能操作。这里入的队不派发（拍由用例决定），
 * 只有「撞上取消」那一景亲手跑一拍。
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

async function drainQueued(projectId: string, cookie: string): Promise<void> {
  for (const row of await taskRowsOf(db(), projectId)) {
    if (row.status === "queued") await act(stage.app.app, cookie, projectId, row.id, "cancel");
  }
}

async function shutdown(app: QueueStage): Promise<void> {
  await app.app.queue.service.shutdown();
  await app.app.sessions.service.shutdown();
}

/** 登一个新人，和甲放进同一个用户组，组看得见这个工程。回能直接带上的 cookie 和账号编号。 */
async function colleague(
  projectId: string,
  username: string,
): Promise<{ cookie: string; userId: string }> {
  const carol = await seedUser(db(), { username, password: PASSWORD });
  const login = await loginAs(stage.app.app, username, PASSWORD);
  const group = await seedGroup(db(), {
    name: `group-${username}`,
    memberIds: [await userIdOfProject(db(), projectId), carol.id],
  });
  await db().execute(
    sql`insert into project_groups (project_id, group_id) values (${projectId}, ${group.id})`,
  );
  return { cookie: login.cookie, userId: carol.id };
}

describe("条目的形状（Q-07、Q-08、Q-11）", () => {
  it("入队后读表逐字段对上；读单条与清单里的那一条、201 带回的那一条逐键相等；接口上一共十六个键（Q-07）", async () => {
    const p = await projectFor(database.db, stage.app, "alice-q07");
    const created = await enqueue(stage.app.app, p.cookie, p.projectId, { text: "把登录页改一下" });
    expect(created.status).toBe(201);
    const taskId = enqueuedId(created);
    expect(await taskRow(db(), taskId)).toMatchObject({
      id: taskId,
      project_id: p.projectId,
      text: "把登录页改一下",
      priority: "normal",
      pinned_at: null,
      status: "queued",
      reason: "",
      created_by_id: await userIdOfProject(db(), p.projectId),
      source: "api",
      dedupe_key: null,
      attempt: 1,
      sandbox_id: null,
      merge_commit: null,
      dispatched_at: null,
      finished_at: null,
      dispatch_started_at: null,
      dispatch_failures: 0,
      idle_since: null,
      receipt_seq: 0,
      conflict_rounds: 0,
      merge_failures: 0,
      waiting_seq: null,
      dispose_sandbox_id: null,
      disposed_at: null,
    });
    const fromList = await call(stage.app.app, QUEUE.tasksOf(p.projectId), { cookie: p.cookie });
    const fromGet = await call(stage.app.app, QUEUE.task(p.projectId, taskId), {
      cookie: p.cookie,
    });
    expect(fromList.status).toBe(200);
    expect(fromGet.status).toBe(200);
    const createdTask = (created.body as { task: Record<string, unknown> }).task;
    expect((fromList.body as { tasks: unknown[] }).tasks[0]).toEqual(createdTask);
    expect((fromGet.body as { task: unknown }).task).toEqual(createdTask);
    const task = createdTask;
    expect(Object.keys(task).sort()).toEqual(
      "attempt createdAt createdById dedupeKey dispatchedAt finishedAt id mergeCommit pinnedAt priority projectId reason sandboxId source status text".split(
        " ",
      ),
    );
    // 没有的东西在接口上的记法：字符串是空串，时间与账号编号是 null。
    expect(task).toMatchObject({
      dedupeKey: "",
      sandboxId: "",
      mergeCommit: "",
      pinnedAt: null,
      dispatchedAt: null,
      finishedAt: null,
    });
    await drainQueued(p.projectId, p.cookie);
  }, 30_000);

  it("首尾带空白入队，读表是去掉首尾空白后的值，不截、不改（Q-08）", async () => {
    const p = await projectFor(database.db, stage.app, "alice-q08");
    const taskId = enqueuedId(
      await enqueue(stage.app.app, p.cookie, p.projectId, { text: "  \n把登录页改一下\t " }),
    );
    expect((await taskRow(db(), taskId))?.text).toBe("把登录页改一下");
    await drainQueued(p.projectId, p.cookie);
  }, 30_000);

  it("不带优先级入队是 normal；三档各写各的；priority 是 urgent 回 400（Q-11）", async () => {
    const p = await projectFor(database.db, stage.app, "alice-q11");
    const taskId = enqueuedId(await enqueue(stage.app.app, p.cookie, p.projectId, { text: "x" }));
    expect((await taskRow(db(), taskId))?.priority).toBe("normal");
    const urgent = await enqueue(stage.app.app, p.cookie, p.projectId, {
      text: "x",
      priority: "urgent",
    });
    expect(urgent.status).toBe(400);
    for (const priority of ["low", "normal", "high"] as const) {
      const ok = enqueuedId(
        await enqueue(stage.app.app, p.cookie, p.projectId, { text: `x ${priority}`, priority }),
      );
      expect((await taskRow(db(), ok))?.priority).toBe(priority);
    }
    await drainQueued(p.projectId, p.cookie);
  }, 30_000);
});

describe("入队过检查件（Q-09）", () => {
  it("恒拦的桩：422 queue_text_blocked，details.hits 带类型和次数；任务数、事件数不变", async () => {
    const blockedApp = await stageQueue(database.db, await roots.fresh(), {
      sessions: { inspect: blockingInspection },
    });
    try {
      const p = await projectFor(database.db, blockedApp.app, "alice-blk");
      const tasksBefore = await taskCount(db());
      const eventsBefore = (await queueEvents(db())).length;
      const reply = await enqueue(blockedApp.app.app, p.cookie, p.projectId, {
        text: "带凭据样式的说明",
      });
      expect(reply.status).toBe(422);
      expect(reply.error?.code).toBe("queue_text_blocked");
      expect(reply.error?.details).toEqual({ hits: [{ type: "everything", count: 1 }] });
      expect(await taskCount(db())).toBe(tasksBefore);
      expect(await queueEvents(db())).toHaveLength(eventsBefore);
    } finally {
      await shutdown(blockedApp);
    }
  }, 30_000);

  it("恒放行的桩原文入库；规则层（缺省那一件）库里是脱敏版、响应带类型和次数，原文哪里都不留", async () => {
    const secret = "别外传 ghp_abcdefghijklmnopqrstuvwxyz012345";
    const passingApp = await stageQueue(database.db, await roots.fresh(), {
      sessions: { inspect: passingInspection },
    });
    try {
      const p = await projectFor(database.db, passingApp.app, "alice-pass");
      const taskId = enqueuedId(
        await enqueue(passingApp.app.app, p.cookie, p.projectId, { text: secret }),
      );
      expect((await taskRow(db(), taskId))?.text).toBe(secret);
      await drainQueued(p.projectId, p.cookie);
    } finally {
      await shutdown(passingApp);
    }
    const p = await projectFor(database.db, stage.app, "alice-rule");
    const reply = await enqueue(stage.app.app, p.cookie, p.projectId, { text: secret });
    expect(reply.status).toBe(201);
    const redacted = reply.body as { task: { id: string; text: string }; inspection: unknown };
    const task = redacted.task;
    expect(task.text).toBe("别外传 [REDACTED:github-token]");
    expect(redacted.inspection).toEqual({ hits: [{ type: "github-token", count: 1 }] });
    expect((await taskRow(db(), task.id))?.text).toBe("别外传 [REDACTED:github-token]");
    // 放行的那种不带 inspection 这个键。
    const plain = await enqueue(stage.app.app, p.cookie, p.projectId, { text: "干干净净" });
    expect(plain.body !== undefined && "inspection" in (plain.body as object)).toBe(false);
    await drainQueued(p.projectId, p.cookie);
  }, 30_000);
});

describe("两扇门（Q-10、Q-11）", () => {
  it("平台内那扇：source 是给的模块名，不给触发人时 createdById 是空、事件不带 actorId；给了就记", async () => {
    const p = await projectFor(database.db, stage.app, "alice-internal");
    const before = (await queueEvents(db())).length;
    const own = await stage.app.queue.service.enqueueInternal({
      projectId: p.projectId,
      text: "意见池分拣出来的活",
      priority: "low",
      source: "feedback",
    });
    if (own.kind !== "created") throw new Error(`平台内入队没有成：${own.kind}`);
    expect(await taskRow(db(), own.task.id)).toMatchObject({
      source: "feedback",
      priority: "low",
      created_by_id: null,
      status: "queued",
    });
    const [event] = await queueEvents(db(), "queue.task.enqueued", own.task.id);
    expect(event?.payload).toEqual({
      taskId: own.task.id,
      projectId: p.projectId,
      priority: "low",
      attempt: 1,
      source: "feedback",
      dedupeKey: "",
    });
    expect(event?.trace_id).toBeNull();
    const userId = await userIdOfProject(db(), p.projectId);
    const forPerson = await stage.app.queue.service.enqueueInternal({
      projectId: p.projectId,
      text: "替人入的",
      priority: "high",
      source: "events",
      createdById: userId,
    });
    if (forPerson.kind !== "created") throw new Error(`平台内入队没有成：${forPerson.kind}`);
    expect(
      (await queueEvents(db(), "queue.task.enqueued", forPerson.task.id))[0]?.payload,
    ).toMatchObject({ actorId: userId, source: "events", priority: "high" });
    expect(await queueEvents(db())).toHaveLength(before + 2);
    await drainQueued(p.projectId, p.cookie);
  }, 30_000);

  it("平台内那扇：不给优先级拒绝、自称 api 拒绝、说明超长拒绝，任务数不变", async () => {
    const p = await projectFor(database.db, stage.app, "alice-invalid");
    const before = await taskCount(db());
    const eventsBefore = (await queueEvents(db())).length;
    const noPriority = await stage.app.queue.service.enqueueInternal({
      projectId: p.projectId,
      text: "x",
      priority: undefined as never,
      source: "feedback",
    });
    expect(noPriority.kind).toBe("invalid");
    const asApi = await stage.app.queue.service.enqueueInternal({
      projectId: p.projectId,
      text: "x",
      priority: "low",
      source: "api",
    });
    expect(asApi).toMatchObject({ kind: "invalid", reason: expect.stringContaining("api") });
    const tooLong = await stage.app.queue.service.enqueueInternal({
      projectId: p.projectId,
      text: "字".repeat(20_001),
      priority: "low",
      source: "feedback",
    });
    expect(tooLong.kind).toBe("invalid");
    expect(await taskCount(db())).toBe(before);
    expect(await queueEvents(db())).toHaveLength(eventsBefore);
  }, 30_000);
});

describe("判重（Q-12）", () => {
  it("同键入队两次：一个 201、一个 200，编号相同，任务数和事件数都只多一；取消后再入是 201 新编号；不带键、正文相同是两条", async () => {
    const p = await projectFor(database.db, stage.app, "alice-q12");
    const tasksBefore = await taskCount(db());
    const eventsBefore = (await queueEvents(db())).length;
    const first = await enqueue(stage.app.app, p.cookie, p.projectId, {
      text: "第一遍",
      dedupeKey: "release-1",
    });
    const second = await enqueue(stage.app.app, p.cookie, p.projectId, {
      text: "第二遍",
      dedupeKey: "release-1",
    });
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect((second.body as { task: { id: string } }).task.id).toBe(enqueuedId(first));
    // 回的是已有的那一条：正文是第一遍的；判重命中没有新事件。
    expect((second.body as { task: { text: string } }).task.text).toBe("第一遍");
    expect(await taskCount(db())).toBe(tasksBefore + 1);
    expect(await queueEvents(db())).toHaveLength(eventsBefore + 1);
    // 取消之后再入：已收场的不挡新的。
    expect(
      (await act(stage.app.app, p.cookie, p.projectId, enqueuedId(first), "cancel")).status,
    ).toBe(200);
    const again = await enqueue(stage.app.app, p.cookie, p.projectId, {
      text: "第三遍",
      dedupeKey: "release-1",
    });
    expect(again.status).toBe(201);
    expect(enqueuedId(again)).not.toBe(enqueuedId(first));
    // 不带键、正文一字不差：两条。
    const plainA = enqueuedId(
      await enqueue(stage.app.app, p.cookie, p.projectId, { text: "同一句话" }),
    );
    const plainB = enqueuedId(
      await enqueue(stage.app.app, p.cookie, p.projectId, { text: "同一句话" }),
    );
    expect(plainA).not.toBe(plainB);
    await drainQueued(p.projectId, p.cookie);
  }, 30_000);
});

describe("派发器撞上取消（Q-13 的集成那一半）", () => {
  it("仓储桩在派发器记账之前插入一次取消：任务已取消、没有派发（没发话、没有 dispatched 事件），任务只有一条、只有一个状态", async () => {
    const real = createQueueRepo();
    let intercept: (() => Promise<void>) | undefined;
    const repo: QueueRepo = {
      ...real,
      async transition(ex, id, from, patch) {
        // 派发的「先记账」那一步要写 dispatchStartedAt：趁这一笔还没落，先走一次真的取消动作。
        if (patch.dispatchStartedAt !== undefined && intercept !== undefined) {
          const once = intercept;
          intercept = undefined;
          await once();
        }
        return real.transition(ex, id, from, patch);
      },
    };
    const racing = await stageQueue(database.db, await roots.fresh(), { repo });
    try {
      const p = await projectFor(database.db, racing.app, "alice-race");
      const text = "会被抢在前面取消的活";
      const taskId = enqueuedId(
        await enqueue(racing.app.app, p.cookie, p.projectId, { text: `FAKE_ASK ${text}` }),
      );
      intercept = async () => {
        const reply = await act(racing.app.app, p.cookie, p.projectId, taskId, "cancel");
        if (reply.status !== 200) throw new Error(`取消没有回 200：${String(reply.status)}`);
      };
      await racing.tick();
      const rows = await taskRowsOf(db(), p.projectId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: taskId, status: "canceled", dispatch_started_at: null });
      expect(await queueEvents(db(), "queue.task.dispatched", taskId)).toEqual([]);
      expect(await queueEvents(db(), "queue.task.canceled", taskId)).toHaveLength(1);
      // 沙盒建出来了，但任务说明没发出去：记账对不上现状，派发器跳过这一拍。
      const entries = await entryRows(db());
      expect(entries.filter((entry) => entry.text.includes(text))).toEqual([]);
      // 不然这个沙盒就成了没人认领的孤儿（审查 D-06）：记到任务的待处置上，下一拍的 ⓪ 把它废弃，在役数归零。
      expect(await taskRow(db(), taskId)).toMatchObject({ dispose_sandbox_id: expect.any(String) });
      await racing.tick();
      expect(await taskRow(db(), taskId)).toMatchObject({ disposed_at: expect.any(String) });
      expect(await activeSandboxes(db(), p.projectId)).toBe(0);
    } finally {
      await shutdown(racing);
    }
  }, 60_000);
});

describe("谁能操作（Q-43）", () => {
  it("同组的丙入队甲的工程、再取消：都 200，取消记的操作者是丙；看不见的乙回 404", async () => {
    const p = await projectFor(database.db, stage.app, "alice-q43");
    const carol = await colleague(p.projectId, "carol-q43");
    const bob = await projectFor(database.db, stage.app, "bob-q43");
    const created = await enqueue(stage.app.app, carol.cookie, p.projectId, {
      text: "丙替甲入的活",
    });
    expect(created.status).toBe(201);
    const taskId = enqueuedId(created);
    expect((await act(stage.app.app, bob.cookie, p.projectId, taskId, "cancel")).status).toBe(404);
    const canceled = await act(stage.app.app, carol.cookie, p.projectId, taskId, "cancel");
    expect(canceled.status).toBe(200);
    expect((canceled.body as { task: { status: string } }).task.status).toBe("canceled");
    const [event] = await queueEvents(db(), "queue.task.canceled", taskId);
    expect(event?.payload).toMatchObject({ actorId: carol.userId });
  }, 30_000);
});
