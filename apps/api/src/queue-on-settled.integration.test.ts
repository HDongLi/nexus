import type { DatabaseHandle, Db } from "@nexus/db";
import type { QueueSessions, QueueSettledFacts } from "@nexus/queue";
import type { AssistantInput } from "@nexus/sessions";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { boot, createTestDatabase, dumpWarnings, type TestApp } from "./testing/kit.ts";
import {
  dispatchTask,
  sandboxDir,
  viewOf,
  waitReceipts,
  waitTurnEnds,
} from "./testing/queue-dispatch.ts";
import {
  act,
  enqueue,
  enqueuedId,
  queueEvents,
  stageQueue,
  statusOf,
  taskRow,
  type QueueStage,
} from "./testing/queue-stage.ts";
import { startReceiptBridge, taskAssistants, type ReceiptBridge } from "./testing/queue.ts";
import { projectRoots } from "./testing/projects.ts";
import { commitIn, mergeSandbox, newProject } from "./testing/sandboxes.ts";
import { TEST_ASSISTANTS, capturingLauncher } from "./testing/sessions.ts";

/**
 * 队列那一侧的只增（2026-12-03 T-0093，设计 11「模块边界」；规格 FB-29 的「回调抛错只记日志，不影响收场」）：
 * 六种收场各调用一次 onSettled、带的七样逐个对上、调用发生在事务提交之后；不算收场的不调；
 * 回调同步抛、异步拒绝：任务照常收场、事件照发、日志有带任务编号的那一行；没接回调时什么都不发生；
 * 只读的 taskFactsOf 六种状态各回一次、不存在的回 undefined、不调会话模块。
 */

type SettledHook = NonNullable<NonNullable<Parameters<typeof stageQueue>[2]>["onSettled"]>;
/** 收场的回调看到的：事实＋那一刻表里的状态（验「事务提交之后」）。 */
type Seen = QueueSettledFacts & { statusInTable: string };

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let bridge: ReceiptBridge;
let stage: QueueStage;
const db = (): Db => database.db;

const seeing =
  (dbHandle: Db, sink: Seen[]): SettledHook =>
  async (facts) => {
    const row = await dbHandle.execute(
      sql`select status from queue_tasks where id = ${facts.taskId}`,
    );
    sink.push({
      ...facts,
      statusInTable: (row.rows[0] as { status: string } | undefined)?.status ?? "",
    });
  };

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  bridge = await startReceiptBridge(() => stage.app.app);
  stage = await stageQueue(database.db, await roots.fresh(), { apiBase: bridge.base });
}, 30_000);

afterAll(async () => {
  await stage.stop();
  await bridge.close();
  await roots.removeAll();
  await database.close();
});

/** 装一个带回调的应用（同一个库、同一个根目录、同一座桥），用它走完收场。调用方负责 stop。 */
async function stageWith(
  onSettled: SettledHook,
  assistants: readonly AssistantInput[] = taskAssistants(),
): Promise<QueueStage> {
  const captured: Array<NodeJS.ProcessEnv> = [];
  return stageQueue(database.db, stage.h.root, {
    apiBase: bridge.base,
    assistants,
    sessions: { launcher: capturingLauncher(captured) },
    onSettled,
  });
}

describe("六种收场各调用一次（事务提交之后）", () => {
  it("合入、没有改动、人在会话页合入、代理报失败、取消：每次收场回调拿到七样，表里的状态已是收场后的", async () => {
    const seen: Seen[] = [];
    const app = await stageWith(seeing(db(), seen));
    try {
      const p = await newProject(app.h, "settle-all");
      // ① 合入。
      const merged = await dispatchTask(app, p, "做完这件事 FAKE_COMMIT FAKE_ASK");
      await waitReceipts(app, merged.sessionId, 1);
      await app.tick();
      // ② 没有改动。
      const bare = await dispatchTask(app, p, "不用改 FAKE_ASK");
      await waitReceipts(app, bare.sessionId, 1);
      await app.tick();
      // ③ 人在会话页合入。
      const byPerson = await dispatchTask(app, p, "先干着，这一轮不交回执");
      await waitTurnEnds(app, byPerson.sandboxId);
      const view = await viewOf(app, p, byPerson.sandboxId);
      await commitIn(sandboxDir(app, p.projectId, view.task), "沙盒里的一笔");
      expect((await mergeSandbox(app.h, p, byPerson.sandboxId)).status).toBe(200);
      await app.tick();
      // ④ 代理报失败。
      const failed = await dispatchTask(app, p, "做不成 FAKE_FAILED");
      await waitReceipts(app, failed.sessionId, 1);
      await app.tick();
      // ⑤ 取消排队中的。
      const queued = enqueuedId(
        await enqueue(app.app.app, p.cookie, p.projectId, { text: "排队中被取消" }),
      );
      expect((await act(app.app.app, p.cookie, p.projectId, queued, "cancel")).status).toBe(200);
      expect(seen.map((one) => one.taskId)).toEqual([
        merged.taskId,
        bare.taskId,
        byPerson.taskId,
        failed.taskId,
        queued,
      ]);
      expect(seen.map((one) => one.status)).toEqual(["done", "done", "done", "failed", "canceled"]);
      expect(seen.map((one) => one.statusInTable)).toEqual([
        "done",
        "done",
        "done",
        "failed",
        "canceled",
      ]);
      for (const one of seen) {
        expect(one.projectId, one.taskId).toBe(p.projectId);
        expect(one.source, one.taskId).toBe("api");
        expect(one.dedupeKey, one.taskId).toBe("");
      }
      expect(seen[0]?.mergeCommit).toBe((await taskRow(db(), merged.taskId))?.merge_commit);
      expect(seen[0]?.mergeCommit).toMatch(/^[0-9a-f]{40}$/);
      expect(seen[0]?.reason).toContain("合入");
      expect(seen[1]?.mergeCommit).toBe("");
      expect(seen[1]?.reason).toContain("没有改动");
      expect(seen[2]?.mergeCommit).toMatch(/^[0-9a-f]{40}$/);
      expect(seen[2]?.reason).toContain("由人合入");
      expect(seen[3]?.reason).toContain("失败");
      expect(seen[4]?.reason).toBe("");
      // 每条只叫了一次：再跑一拍也不多叫。
      await app.tick();
      expect(seen).toHaveLength(5);
    } finally {
      await app.stop();
    }
  }, 180_000);

  it("连续没有派成置失败（cause 是 dispatch）：回调拿到 reason 写明连续几次", async () => {
    const seen: Seen[] = [];
    // 第一个助手不可用：建沙盒那一步就失败，三次之后置失败（同 queue-dispatch-failures 的做法）。
    const app = await stageWith(seeing(db(), seen), [
      ...TEST_ASSISTANTS.filter((one) => one.id === "missing"),
      ...taskAssistants(),
    ]);
    try {
      const p = await newProject(app.h, "settle-dispatch");
      const taskId = enqueuedId(
        await enqueue(app.app.app, p.cookie, p.projectId, { text: "三次派不成" }),
      );
      await app.fire();
      for (let i = 0; i < 3; i += 1) await app.tick();
      expect(await statusOf(db(), taskId), dumpWarnings(app.app)).toBe("failed");
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        taskId,
        status: "failed",
        statusInTable: "failed",
        mergeCommit: "",
      });
      expect(seen[0]?.reason).toContain("3 次");
      const [event] = await queueEvents(db(), "queue.task.failed", taskId);
      expect(event?.payload).toMatchObject({ cause: "dispatch" });
    } finally {
      await app.stop();
    }
  }, 120_000);
});

describe("不算收场的不调", () => {
  it("派发、转等人、重试、启动对账都不调；收场（取消）才调一次", async () => {
    const seen: Seen[] = [];
    const app = await stageWith(seeing(db(), seen));
    try {
      const p = await newProject(app.h, "settle-none");
      // 派发：在跑。
      const run = await dispatchTask(app, p, "要人裁决 FAKE_BLOCKED FAKE_ASK");
      expect(seen).toHaveLength(0);
      // 转等人。
      await waitReceipts(app, run.sessionId, 1);
      await app.tick();
      expect(await statusOf(db(), run.taskId)).toBe("waiting");
      expect(seen).toHaveLength(0);
      // 回到在跑（人点继续）：不调。
      expect((await act(app.app.app, p.cookie, p.projectId, run.taskId, "resume")).status).toBe(
        200,
      );
      expect(await statusOf(db(), run.taskId)).toBe("running");
      expect(seen).toHaveLength(0);
      // 取消（这算收场）：调一次。
      expect((await act(app.app.app, p.cookie, p.projectId, run.taskId, "cancel")).status).toBe(
        200,
      );
      expect(seen).toHaveLength(1);
      // 重试：回到排队，不调。
      expect((await act(app.app.app, p.cookie, p.projectId, run.taskId, "retry")).status).toBe(200);
      expect(await statusOf(db(), run.taskId)).toBe("queued");
      expect(seen).toHaveLength(1);
      // 启动对账：直写一条在跑的，再 boot 一次，对账把它置等人，不调。
      const running = randomUUID();
      await db().execute(
        sql`insert into queue_tasks (id, project_id, text, priority, status, reason, source, attempt, created_at, dispatch_failures, receipt_seq, conflict_rounds, merge_failures)
            values (${running}, ${p.projectId}, '重启前在跑', 'normal', 'running', '', 'api', 1, now(), 0, 0, 0, 0)`,
      );
      const booted: TestApp = await boot({
        db: database.db,
        projectsRoot: app.h.root,
        dataDir: app.h.root,
        assistants: taskAssistants(),
        queue: {
          timers: app.timers,
          tuning: { readyWaitMs: 6_000, readyPollMs: 40 },
          onSettled: seeing(db(), seen),
        },
      });
      try {
        expect(await statusOf(db(), running)).toBe("waiting");
        expect(seen).toHaveLength(1);
      } finally {
        await booted.queue.service.shutdown();
        await booted.sessions.service.shutdown();
      }
      // 收尾：直写的那条删掉；排队的那条取消（算收场，再调一次）。
      await db().execute(sql`delete from queue_tasks where id = ${running}`);
      expect((await act(app.app.app, p.cookie, p.projectId, run.taskId, "cancel")).status).toBe(
        200,
      );
      expect(seen).toHaveLength(2);
    } finally {
      await app.stop();
    }
  }, 120_000);
});

describe("回调抛错只记日志，不影响收场；没接回调时什么都不发生", () => {
  it("同步抛、异步拒绝：任务照常收场、事件照发，日志里有带任务编号的错误行", async () => {
    const sink: string[] = [];
    const app = await stageQueue(database.db, stage.h.root, {
      apiBase: bridge.base,
      onSettled: (facts) => {
        sink.push(facts.taskId);
        if (facts.status === "canceled") throw new Error("桩：同步抛");
        return Promise.reject(new Error("桩：异步拒绝"));
      },
    });
    try {
      const p = await newProject(app.h, "settle-throw");
      const taskId = enqueuedId(
        await enqueue(app.app.app, p.cookie, p.projectId, { text: "会被取消" }),
      );
      expect((await act(app.app.app, p.cookie, p.projectId, taskId, "cancel")).status).toBe(200);
      expect(await statusOf(db(), taskId)).toBe("canceled");
      expect(await queueEvents(db(), "queue.task.canceled", taskId)).toHaveLength(1);
      const run = await dispatchTask(app, p, "做完 FAKE_COMMIT FAKE_ASK");
      await waitReceipts(app, run.sessionId, 1);
      await app.tick();
      expect(await statusOf(db(), run.taskId), dumpWarnings(app.app)).toBe("done");
      expect(await queueEvents(db(), "queue.task.done", run.taskId)).toHaveLength(1);
      expect(sink).toEqual([taskId, run.taskId]);
      const lines = app.app.log
        .entries()
        .filter((entry) => entry.level === 50 && entry.msg === "任务收场的回调没有跑完");
      expect(lines.map((line) => line.taskId)).toEqual([taskId, run.taskId]);
    } finally {
      await app.stop();
    }
  }, 120_000);

  it("没接回调（null）：任务照常收场，日志里没有那一行", async () => {
    const app = await stageQueue(database.db, stage.h.root, {
      apiBase: bridge.base,
      onSettled: null,
    });
    try {
      const p = await newProject(app.h, "settle-null");
      const taskId = enqueuedId(
        await enqueue(app.app.app, p.cookie, p.projectId, { text: "不接回调" }),
      );
      expect((await act(app.app.app, p.cookie, p.projectId, taskId, "cancel")).status).toBe(200);
      expect(await statusOf(db(), taskId)).toBe("canceled");
      expect(app.app.log.entries().filter((entry) => entry.level === 50)).toHaveLength(0);
    } finally {
      await app.stop();
    }
  }, 60_000);
});

describe("只读的 taskFactsOf", () => {
  it("六种状态各回一次、七样与表一致；不存在的回 undefined；不调会话模块", async () => {
    let sessionCalls = 0;
    const counting = (real: QueueSessions): QueueSessions => {
      const wrapped: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(real)) {
        wrapped[key] =
          typeof value === "function"
            ? (...args: unknown[]) => {
                sessionCalls += 1;
                return (value as (...a: unknown[]) => unknown)(...args);
              }
            : value;
      }
      return wrapped as unknown as QueueSessions;
    };
    const app = await stageQueue(database.db, stage.h.root, { wrapSessions: counting });
    try {
      const p = await newProject(app.h, "facts");
      const statuses = ["queued", "running", "waiting", "done", "failed", "canceled"] as const;
      const ids: string[] = [];
      for (const status of statuses) {
        const id = randomUUID();
        await db().execute(
          sql`insert into queue_tasks (id, project_id, text, priority, status, reason, source, dedupe_key, attempt, merge_commit, created_at, dispatch_failures, receipt_seq, conflict_rounds, merge_failures)
              values (${id}, ${p.projectId}, '事实', 'normal', ${status}, ${`原因 ${status}`}, 'feedback', ${`feedback:${id}`}, 2, ${status === "done" ? "e".repeat(40) : null}, now(), 0, 0, 0, 0)`,
        );
        ids.push(id);
      }
      const callsBefore = sessionCalls;
      for (const [index, id] of ids.entries()) {
        const row = await taskRow(db(), id);
        expect(await app.app.queue.service.taskFactsOf(id)).toEqual({
          taskId: id,
          projectId: p.projectId,
          status: statuses[index],
          mergeCommit: row?.merge_commit ?? "",
          reason: row?.reason,
          source: "feedback",
          dedupeKey: row?.dedupe_key,
        });
      }
      expect(await app.app.queue.service.taskFactsOf(randomUUID())).toBeUndefined();
      expect(sessionCalls).toBe(callsBefore);
      await db().execute(sql`delete from queue_tasks where project_id = ${p.projectId}`);
    } finally {
      await app.stop();
    }
  }, 60_000);
});
