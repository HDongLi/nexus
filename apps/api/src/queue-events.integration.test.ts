import type { DatabaseHandle, Db } from "@nexus/db";
import { createQueueRepo, type TaskPatch } from "@nexus/queue";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  dispatchErrorLogged,
  dispatchTask,
  receiptFrom,
  untilThat,
  viewOf,
  waitAgentEntryAfter,
  waitReceipts,
  waitTaskRunning,
  waitTurnEnds,
} from "./testing/queue-dispatch.ts";
import {
  act,
  enqueue,
  enqueuedId,
  eventCount,
  queueEvents,
  say,
  stageQueue,
  statusOf,
  taskRow,
  type QueueEventRow,
  type QueueStage,
} from "./testing/queue-stage.ts";
import { createTestDatabase, dumpWarnings } from "./testing/kit.ts";
import { startReceiptBridge, type ReceiptBridge } from "./testing/queue.ts";
import { projectRoots } from "./testing/projects.ts";
import { newProject } from "./testing/sandboxes.ts";
import { capturingLauncher, leaksPath } from "./testing/sessions.ts";

/**
 * 事件（规格 Q-53 到 Q-55）：信封——类型、source、subject、payload 的键集合、traceId；不带正文、路径、凭据；
 * 写库和发事件同一个事务——仓储在写入之后抛错，六个场景各回滚一次。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let bridge: ReceiptBridge;
let stage: QueueStage;
let captured: Array<NodeJS.ProcessEnv>;
const db = (): Db => database.db;

/** 只在任务说明、回执的正文、凭据里出现的记号：事件的 subject 和 payload 里一个都不许有。 */
const SECRET_TEXT = "把保险柜的口令换成 Q54-mimi-7f3a";
const SECRET_REPORT = "回执正文里的秘密-Q54";

const keysOf = (event: QueueEventRow | undefined): string[] =>
  Object.keys(event?.payload ?? {}).sort();
const keys = (text: string): string[] => text.split(" ").sort();

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  bridge = await startReceiptBridge(() => stage.app.app);
  captured = [];
  stage = await stageQueue(database.db, await roots.fresh(), {
    apiBase: bridge.base,
    sessions: { launcher: capturingLauncher(captured) },
  });
}, 30_000);

afterAll(async () => {
  await stage.stop();
  await bridge.close();
  await roots.removeAll();
  await database.close();
});

describe("事件信封（Q-53）", () => {
  it("一条任务走过八个事件：类型、source、subject、payload 的键集合逐个对表；人触发的五个 traceId 等于响应头的请求号，派发器发的没有", async () => {
    const p = await newProject(stage.h, "q53");
    const created = await enqueue(
      stage.app.app,
      p.cookie,
      p.projectId,
      { text: `下一步要人裁决 ${SECRET_TEXT} FAKE_BLOCKED FAKE_ASK`, priority: "high" },
      "req-enqueue-1",
    );
    const taskId = enqueuedId(created);
    const userId = (await taskRow(db(), taskId))?.created_by_id ?? "";
    const [enqueued] = await queueEvents(db(), "queue.task.enqueued", taskId);
    expect(enqueued).toMatchObject({
      source: "queue",
      subject: taskId,
      trace_id: created.requestId,
    });
    expect(keysOf(enqueued)).toEqual(
      keys("actorId attempt dedupeKey priority projectId source taskId"),
    );
    const pinned = await act(stage.app.app, p.cookie, p.projectId, taskId, "pin", "req-pin-1");
    expect(pinned.status).toBe(200);
    const [pinEvent] = await queueEvents(db(), "queue.task.pinned", taskId);
    expect(pinEvent).toMatchObject({
      source: "queue",
      subject: taskId,
      trace_id: pinned.requestId,
    });
    expect(keysOf(pinEvent)).toEqual(keys("actorId projectId taskId"));
    // 派发器发的：没有请求号。
    await stage.fire();
    await waitTaskRunning(stage, taskId);
    expect(await statusOf(db(), taskId), dumpWarnings(stage.app)).toBe("running");
    const sandboxId = (await taskRow(db(), taskId))?.sandbox_id ?? "";
    const sessionId = (await viewOf(stage, p, sandboxId)).sessionId;
    const [dispatched] = await queueEvents(db(), "queue.task.dispatched", taskId);
    expect(dispatched).toMatchObject({ source: "queue", subject: taskId, trace_id: null });
    expect(keysOf(dispatched)).toEqual(keys("attempt projectId sandboxId taskId"));
    await waitReceipts(stage, sessionId, 1);
    await stage.tick();
    const [waiting] = await queueEvents(db(), "queue.task.waiting", taskId);
    expect(waiting).toMatchObject({ source: "queue", subject: taskId, trace_id: null });
    expect(keysOf(waiting)).toEqual(keys("cause projectId receiptSeq sandboxId taskId"));
    // 人在会话里回一句话、代理开工：回到在跑（cause 是 message，带回话的人）。
    const reply = await say(stage, p, sessionId, "按原计划继续");
    expect(reply.status).toBe(201);
    await waitAgentEntryAfter(
      stage,
      sandboxId,
      (reply.body as { entry: { seq: number } }).entry.seq,
    );
    await waitTurnEnds(stage, sandboxId);
    await stage.tick();
    const [resumeEvent] = await queueEvents(db(), "queue.task.resumed", taskId);
    expect(resumeEvent).toMatchObject({
      source: "queue",
      subject: taskId,
      trace_id: null,
      payload: { taskId, projectId: p.projectId, cause: "message", actorId: userId },
    });
    expect(keysOf(resumeEvent)).toEqual(keys("actorId cause projectId taskId"));
    // 它再交 done（带提交）：完成。
    const finished = await say(stage, p, sessionId, `做完了 FAKE_COMMIT FAKE_ASK ${SECRET_TEXT}`);
    expect(finished.status).toBe(201);
    await waitReceipts(stage, sessionId, 2);
    await stage.tick();
    const [done] = await queueEvents(db(), "queue.task.done", taskId);
    expect(done).toMatchObject({ source: "queue", subject: taskId, trace_id: null });
    expect(keysOf(done)).toEqual(keys("mergeCommit outcome projectId receiptSeq sandboxId taskId"));
    expect(done?.payload).toMatchObject({
      outcome: "merged",
      sandboxId,
      mergeCommit: (await taskRow(db(), taskId))?.merge_commit,
    });
    // 人点继续（cause 是 resume）：一条空闲够了转等人的任务，它的说明里没有暗号，继续之后代理只回声。
    const idle = await dispatchTask(stage, p, "回一句话就停着的活");
    await waitAgentEntryAfter(stage, idle.sandboxId, 1);
    await waitTurnEnds(stage, idle.sandboxId);
    await untilThat("空闲够了转等人", async () => {
      stage.clock.tick(15 * 60_000 + 1_000);
      await stage.tick();
      return (await statusOf(db(), idle.taskId)) === "waiting";
    });
    const resumed = await act(
      stage.app.app,
      p.cookie,
      p.projectId,
      idle.taskId,
      "resume",
      "req-resume-1",
    );
    expect(resumed.status).toBe(200);
    const [byButton] = await queueEvents(db(), "queue.task.resumed", idle.taskId);
    expect(byButton).toMatchObject({
      source: "queue",
      subject: idle.taskId,
      trace_id: resumed.requestId,
      payload: { taskId: idle.taskId, projectId: p.projectId, cause: "resume", actorId: userId },
    });
    // 位子让出来（一个工程同时只跑一条）。
    expect((await act(stage.app.app, p.cookie, p.projectId, idle.taskId, "cancel")).status).toBe(
      200,
    );
    await stage.fire();
    // 失败：回执是真凭据替代理交的，正文里带着记号。
    const failedRun = await dispatchTask(stage, p, `做砸了 ${SECRET_TEXT}`);
    await receiptFrom(stage, captured, failedRun.sessionId, {
      status: "failed",
      report: SECRET_REPORT,
    });
    await stage.tick();
    const [failed] = await queueEvents(db(), "queue.task.failed", failedRun.taskId);
    expect(failed).toMatchObject({ source: "queue", subject: failedRun.taskId, trace_id: null });
    expect(keysOf(failed)).toEqual(keys("cause projectId receiptSeq sandboxId taskId"));
    expect(failed?.payload).toMatchObject({ cause: "reported", sandboxId: failedRun.sandboxId });
    // 取消、重试。
    const queuedId = enqueuedId(
      await enqueue(stage.app.app, p.cookie, p.projectId, { text: "会被取消的" }, "req-enqueue-2"),
    );
    const canceled = await act(
      stage.app.app,
      p.cookie,
      p.projectId,
      queuedId,
      "cancel",
      "req-cancel-1",
    );
    expect(canceled.status).toBe(200);
    const [cancelEvent] = await queueEvents(db(), "queue.task.canceled", queuedId);
    expect(cancelEvent).toMatchObject({
      source: "queue",
      subject: queuedId,
      trace_id: canceled.requestId,
      payload: { taskId: queuedId, projectId: p.projectId, sandboxId: "", actorId: userId },
    });
    expect(keysOf(cancelEvent)).toEqual(keys("actorId projectId sandboxId taskId"));
    const retried = await act(
      stage.app.app,
      p.cookie,
      p.projectId,
      queuedId,
      "retry",
      "req-retry-1",
    );
    expect(retried.status).toBe(200);
    const again = (await queueEvents(db(), "queue.task.enqueued", queuedId)).at(-1);
    expect(again).toMatchObject({
      source: "queue",
      subject: queuedId,
      trace_id: retried.requestId,
    });
    expect(again?.payload).toMatchObject({ attempt: 2, actorId: userId, source: "api" });
    await act(stage.app.app, p.cookie, p.projectId, queuedId, "cancel");
  }, 180_000);

  it("八个事件的 subject 和 payload 里没有任务说明、回执的正文、服务器路径、会话凭据（Q-54）", async () => {
    const secrets = captured
      .map((env) => env.NEXUS_SESSION_CREDENTIAL)
      .filter((value): value is string => typeof value === "string");
    expect(secrets.length).toBeGreaterThan(0);
    const events = await queueEvents(db());
    // 八种都发过至少一次，才谈得上「八个事件都不带」。
    expect(new Set(events.map((event) => event.type)).size).toBe(8);
    for (const event of events) {
      const text = JSON.stringify([event.subject, event.payload]);
      expect(text, event.type).not.toContain("Q54-mimi-7f3a");
      expect(text, event.type).not.toContain(SECRET_REPORT);
      expect(leaksPath(text, stage.h.root), event.type).toBe(false);
      for (const secret of secrets) expect(text, event.type).not.toContain(secret);
    }
  }, 30_000);
});

/** 仓储桩：写入之后、命中 hit 的那一步抛错（事务回滚）。armed 之后才炸。 */
function repoThatThrowsAfterWriteOn(hit: (patch: TaskPatch) => boolean) {
  const real = createQueueRepo();
  const state = { armed: false };
  return {
    state,
    repo: {
      ...real,
      async transition(
        ex: Parameters<typeof real.transition>[0],
        id: string,
        from: string,
        patch: TaskPatch,
      ) {
        const row = await real.transition(ex, id, from, patch);
        if (state.armed && hit(patch)) throw new Error("桩：写入之后抛错");
        return row;
      },
    },
  };
}

async function taskCountAll(db: Db): Promise<number> {
  const rows = await db.execute(sql`select count(*)::int as n from queue_tasks`);
  return (rows.rows as Array<{ n: number }>)[0]?.n ?? 0;
}

describe("同事务（Q-55）", () => {
  it("取消、置顶、重试：写入之后抛错各回滚一次——回应 500，任务行没变，事件表没有新行", async () => {
    const stub = repoThatThrowsAfterWriteOn(() => true);
    const roll = await stageQueue(database.db, stage.h.root, {
      repo: stub.repo,
      sessions: { launcher: capturingLauncher(captured) },
    });
    try {
      const p = await newProject(roll.h, "q55a");
      const taskId = enqueuedId(
        await enqueue(roll.app.app, p.cookie, p.projectId, { text: "会被回滚的" }),
      );
      for (const verb of ["cancel", "pin", "retry"] as const) {
        stub.state.armed = false;
        if (verb === "retry") {
          // 重试要先有一条已取消的：先把取消做掉（桩没武装）。
          expect((await act(roll.app.app, p.cookie, p.projectId, taskId, "cancel")).status).toBe(
            200,
          );
        }
        const before = await taskRow(database.db, taskId);
        const eventsBefore = await eventCount(database.db);
        stub.state.armed = true;
        const reply = await act(roll.app.app, p.cookie, p.projectId, taskId, verb);
        expect(reply.status, verb).toBe(500);
        expect(reply.error?.code, verb).toBe("internal_error");
        expect(await taskRow(database.db, taskId), verb).toEqual(before);
        expect(await eventCount(database.db), verb).toBe(eventsBefore);
      }
    } finally {
      stub.state.armed = false;
      await roll.stop();
    }
  }, 90_000);

  it("入队：写入之后抛错回滚——任务数、事件数都不变", async () => {
    const real = createQueueRepo();
    const state = { armed: false };
    const roll = await stageQueue(database.db, stage.h.root, {
      repo: {
        ...real,
        async insert(
          ex: Parameters<typeof real.insert>[0],
          row: Parameters<typeof real.insert>[1],
        ) {
          const inserted = await real.insert(ex, row);
          if (state.armed) throw new Error("桩：写入之后抛错");
          return inserted;
        },
      },
    });
    try {
      const p = await newProject(roll.h, "q55b");
      const tasksBefore = await taskCountAll(database.db);
      const eventsBefore = await eventCount(database.db);
      state.armed = true;
      const reply = await enqueue(roll.app.app, p.cookie, p.projectId, { text: "入队就回滚" });
      expect(reply.status).toBe(500);
      expect(await taskCountAll(database.db)).toBe(tasksBefore);
      expect(await eventCount(database.db)).toBe(eventsBefore);
    } finally {
      state.armed = false;
      await roll.stop();
    }
  }, 60_000);

  it("派发：置在跑那一步写入之后抛错——这一拍跳过，任务还在排队、没有 dispatched 事件；下一拍重来派成", async () => {
    const stub = repoThatThrowsAfterWriteOn(
      (patch) => patch.status === "running" && patch.dispatchedAt !== undefined,
    );
    const roll = await stageQueue(database.db, stage.h.root, {
      repo: stub.repo,
      apiBase: bridge.base,
      sessions: { launcher: capturingLauncher(captured) },
    });
    try {
      const p = await newProject(roll.h, "q55c");
      const taskId = enqueuedId(
        await enqueue(roll.app.app, p.cookie, p.projectId, { text: "派发会被回滚一回" }),
      );
      // 武装着桩一拍到「置在跑」那一步真的炸了为止：拍内没等到代理就绪的拍走不到那一步、不炸，任务留着等下一拍（规格 Q-20）。
      stub.state.armed = true;
      await untilThat("置在跑那一步写入之后抛错", async () => {
        await roll.tick();
        return dispatchErrorLogged(roll);
      });
      stub.state.armed = false;
      const row = await taskRow(database.db, taskId);
      expect(row?.status, dumpWarnings(roll.app)).toBe("queued");
      // 先记账那一笔已经落了：下一拍不重复建沙盒。
      expect(row?.sandbox_id).not.toBeNull();
      expect(await queueEvents(database.db, "queue.task.dispatched", taskId)).toEqual([]);
      await roll.tick();
      await waitTaskRunning(roll, taskId);
      expect(await statusOf(database.db, taskId), dumpWarnings(roll.app)).toBe("running");
      expect(await queueEvents(database.db, "queue.task.dispatched", taskId)).toHaveLength(1);
    } finally {
      stub.state.armed = false;
      await roll.stop();
    }
  }, 90_000);

  it("收尾：置失败那一步写入之后抛错——这一拍跳过，任务还在跑、没有 failed 事件；下一拍重来收场", async () => {
    const stub = repoThatThrowsAfterWriteOn((patch) => patch.status === "failed");
    const roll = await stageQueue(database.db, stage.h.root, {
      repo: stub.repo,
      apiBase: bridge.base,
      sessions: { launcher: capturingLauncher(captured) },
    });
    try {
      const p = await newProject(roll.h, "q55d");
      const run = await dispatchTask(roll, p, "收场会被回滚一回 FAKE_FAILED");
      await waitReceipts(roll, run.sessionId, 1);
      stub.state.armed = true;
      await roll.tick();
      stub.state.armed = false;
      expect(await statusOf(database.db, run.taskId)).toBe("running");
      expect(await queueEvents(database.db, "queue.task.failed", run.taskId)).toEqual([]);
      await roll.tick();
      expect(await statusOf(database.db, run.taskId), dumpWarnings(roll.app)).toBe("failed");
      expect(await queueEvents(database.db, "queue.task.failed", run.taskId)).toHaveLength(1);
    } finally {
      stub.state.armed = false;
      await roll.stop();
    }
  }, 90_000);
});
