import { createDatabase, runMigrations, type DatabaseHandle, type Db } from "@nexus/db";
import { createQueueRepo } from "@nexus/queue";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrationsFolder } from "./database.ts";
import {
  activeSandboxes,
  countingRepo,
  dispatchTask,
  untilThat,
  waitAgentEntryAfter,
  waitReceipts,
  waitTaskRunning,
  waitTurnEnds,
} from "./testing/queue-dispatch.ts";
import { hangingGit } from "./testing/queue-git.ts";
import {
  act,
  enqueue,
  enqueuedId,
  QUEUE,
  queueEvents,
  FAST_READY,
  stageQueue,
  statusOf,
  taskRowsOf,
  type QueueStage,
} from "./testing/queue-stage.ts";
import { boot, call, createTestDatabase, dumpWarnings } from "./testing/kit.ts";
import { startReceiptBridge, taskAssistants, type ReceiptBridge } from "./testing/queue.ts";
import { projectRoots } from "./testing/projects.ts";
import { createHarness, newProject } from "./testing/sandboxes.ts";
import { capturingLauncher } from "./testing/sessions.ts";

/**
 * 派发器的拍（规格 Q-22、Q-34、Q-49）：不叠拍、收尾的时限、一拍里的异常隔离；派发取哪一条时的入队次序（Q-16，审查 D-07）。
 * 拍由用例决定（假定时器）；只有「让定时器真的醒」那一景用真定时器。
 * 定时器四条、关停、启动对账在 queue-lifecycle.integration.test.ts。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let bridge: ReceiptBridge;
let stage: QueueStage;
let captured: Array<NodeJS.ProcessEnv>;
const db = (): Db => database.db;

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

describe("不叠拍（Q-22）", () => {
  it("一拍卡在挂起的桩上，期间叫醒两次：没有另起一拍；桩放开后总共只多跑一拍", async () => {
    const hang = hangingGit(
      (args) => args[0] === "worktree" && args[1] === "add" && args[2] === "-b",
    );
    const counter = countingRepo();
    const stuck = await stageQueue(database.db, stage.h.root, {
      apiBase: bridge.base,
      git: hang.runner,
      repo: counter.repo,
    });
    try {
      const p = await newProject(stuck.h, "q22");
      const taskId = enqueuedId(
        await enqueue(stuck.app.app, p.cookie, p.projectId, { text: "会卡在建沙盒这一步的活" }),
      );
      const before = counter.ticks();
      // 叫醒的那一拍放出去：它卡在 git 桩上。
      expect(stuck.timers.fire()).toBe(1);
      await hang.waitHanging();
      expect(stuck.app.queue.dispatcher.state()).toMatchObject({ running: true, scheduled: false });
      stuck.app.queue.dispatcher.wake();
      stuck.app.queue.dispatcher.wake();
      expect(stuck.app.queue.dispatcher.state()).toMatchObject({
        running: true,
        wakePending: true,
        scheduled: false,
      });
      expect(stuck.timers.pendingCount(), "在跑时叫醒不另起定时器").toBe(0);
      hang.release();
      await stuck.app.queue.dispatcher.whenIdle();
      expect(counter.ticks(), "卡住的那一拍加补的一拍，只多跑一拍").toBe(before + 2);
      expect(stuck.app.queue.dispatcher.state().wakePending).toBe(false);
      // 派发跨拍：那两拍里助手没就绪的话任务还在排队，等到在跑再断言（数拍的两个断言在上面，先断言再等）。
      expect((await waitTaskRunning(stuck, taskId)).status).toBe("running");
    } finally {
      hang.release();
      await stuck.stop();
    }
  }, 120_000);
});

describe("收尾的时限（Q-34）", () => {
  it("回执落库后拨 10 秒：定时器自己醒的那一拍把活合了", async () => {
    const p = await newProject(stage.h, "q34a");
    const run = await dispatchTask(stage, p, "做完的活 FAKE_COMMIT FAKE_ASK");
    await waitReceipts(stage, run.sessionId, 1);
    expect(await statusOf(db(), run.taskId)).toBe("running");
    expect(stage.timers.pendingCount(), "下一拍的定时器挂着").toBe(1);
    stage.clock.tick(10_000);
    expect(stage.timers.fire()).toBe(1);
    await stage.app.queue.dispatcher.whenIdle();
    expect(await statusOf(db(), run.taskId), dumpWarnings(stage.app)).toBe("done");
  }, 90_000);

  it("让定时器真的醒：入队到任务在跑不超过 10 秒", async () => {
    const real = await boot({
      db: database.db,
      projectsRoot: stage.h.root,
      dataDir: stage.h.root,
      assistants: taskAssistants(),
      apiBase: bridge.base,
      queue: { tuning: FAST_READY },
    });
    try {
      const p = await newProject(createHarness(database.db, real, stage.h.root), "q34b");
      const startedAt = performance.now();
      const taskId = enqueuedId(
        await enqueue(real.app, p.cookie, p.projectId, { text: "真的定时器 FAKE_ASK" }),
      );
      await untilThat("任务在跑", async () => (await statusOf(database.db, taskId)) === "running");
      const elapsed = performance.now() - startedAt;
      console.log(`真定时器：入队到在跑 ${String(Math.round(elapsed))} 毫秒`);
      expect(elapsed, `入队到在跑用了 ${String(Math.round(elapsed))} 毫秒`).toBeLessThan(10_000);
    } finally {
      await real.queue.service.shutdown();
      await real.sessions.service.shutdown();
    }
  }, 60_000);
});

describe("一拍的异常（Q-49）", () => {
  it("两个工程各有在跑的任务，其中一个的仓储读取抛错：另一个照常收尾；日志里有带任务编号和这一拍标识的错误行；下一拍它恢复后照常收尾", async () => {
    const state = { throwsFor: "" };
    const picky = await stageQueue(database.db, stage.h.root, {
      apiBase: bridge.base,
      wrapSessions: (real) => ({
        ...real,
        async sessionReceipts(sessionId: string, after: number, limit: number) {
          if (sessionId === state.throwsFor) throw new Error("桩：这一条的回执读不出来");
          return real.sessionReceipts(sessionId, after, limit);
        },
      }),
    });
    try {
      const pa = await newProject(picky.h, "q49a");
      const pb = await newProject(picky.h, "q49b");
      const a = await dispatchTask(picky, pa, "甲工程的活 FAKE_COMMIT FAKE_ASK");
      // 甲的回执一到就让它读不出来（派乙的那一拍也会顺手收尾甲，所以先设下再派乙）。
      state.throwsFor = a.sessionId;
      const b = await dispatchTask(picky, pb, "乙工程的活 FAKE_COMMIT FAKE_ASK");
      await waitReceipts(picky, a.sessionId, 1);
      await waitReceipts(picky, b.sessionId, 1);
      await picky.tick();
      expect(await statusOf(database.db, b.taskId), dumpWarnings(picky.app)).toBe("done");
      expect(await statusOf(database.db, a.taskId)).toBe("running");
      const line = picky.app.log
        .entries()
        .find((entry) => entry.level === 50 && entry.taskId === a.taskId);
      expect(line, dumpWarnings(picky.app)).toBeDefined();
      expect(line?.step).toBe("settle");
      expect(String(line?.tickId)).toMatch(/^[0-9a-f-]{36}$/);
      expect(JSON.stringify(line?.err)).toContain("读不出来");
      expect(await queueEvents(database.db, "queue.task.done", a.taskId)).toEqual([]);
      // 下一拍它恢复了：照常收尾。
      state.throwsFor = "";
      await picky.tick();
      expect(await statusOf(database.db, a.taskId), dumpWarnings(picky.app)).toBe("done");
      expect(
        (await queueEvents(database.db, "queue.task.done", a.taskId))[0]?.payload,
      ).toMatchObject({
        outcome: "merged",
      });
    } finally {
      await picky.stop();
    }
  }, 120_000);
});

/**
 * 入队次序（规格 Q-16；第 5 片审查 D-07，2026-12-03 T-0044）。入队时刻只记到毫秒，同一毫秒里连着入队的几条原先按编号
 * （随机的 UUID）定先后。现在任务行上多一列库发的入队次序 enqueue_seq，同一毫秒里的按它排。现场的时钟不动，正好落在同一毫秒。
 */
describe("入队次序（Q-16，审查 D-07）", () => {
  /** 一个工程的在途任务按号排：编号、入队时刻（库里读出来是文本）、号。 */
  async function numbered(
    projectId: string,
  ): Promise<Array<{ id: string; created_at: string; n: number }>> {
    const rows = await db().execute(
      sql`select id, created_at, enqueue_seq::int as n from queue_tasks where project_id = ${projectId} and status in ('queued', 'running', 'waiting') order by enqueue_seq`,
    );
    return rows.rows as Array<{ id: string; created_at: string; n: number }>;
  }

  it("时钟不动、四条连着入队：库记的入队次序跟着入队的先后，清单照它排，下一拍派的是最先入的那条", async () => {
    const p = await newProject(stage.h, "q16same");
    const ids: string[] = [];
    for (const text of ["第一件", "第二件", "第三件", "第四件"]) {
      // 都不带暗号：假助手只回声，这一条稳稳在跑，收场的时机由用例掌握。
      ids.push(
        enqueuedId(
          await enqueue(stage.app.app, p.cookie, p.projectId, { text: `${text}，只回声` }),
        ),
      );
    }
    // 前提成立：四条的入队时刻一模一样。号按入队的先后递增。
    const numbers = await numbered(p.projectId);
    expect(new Set(numbers.map((row) => row.created_at)).size).toBe(1);
    expect(numbers.map((row) => row.id)).toEqual(ids);
    // 清单的次序就是入队的先后，不是编号的先后。
    const list = await call(stage.app.app, QUEUE.tasksOf(p.projectId), { cookie: p.cookie });
    expect(list.status).toBe(200);
    expect((list.body as { tasks: Array<{ id: string }> }).tasks.map((task) => task.id)).toEqual(
      ids,
    );
    // 下一拍派的是排在最前的那条——四条里只有它记了账（先记账，规格 Q-16 的验收认这一笔）。
    await stage.tick();
    const recorded = (await taskRowsOf(db(), p.projectId)).filter(
      (row) => row.dispatch_started_at !== null,
    );
    expect(recorded.map((row) => row.id)).toEqual([ids[0]]);
    // 收尾：在跑的那条等这一轮结束再取消，下一拍废弃它零提交的沙盒；排队的直接取消——不给后面的用例留在途的活。
    const sandboxId = recorded[0]?.sandbox_id;
    if (sandboxId === null || sandboxId === undefined) throw new Error("派出去的那条没有沙盒编号");
    await waitAgentEntryAfter(stage, sandboxId, 1);
    await waitTurnEnds(stage, sandboxId);
    for (const id of ids) {
      expect((await act(stage.app.app, p.cookie, p.projectId, id, "cancel")).status).toBe(200);
    }
    await stage.tick();
    expect(await activeSandboxes(db(), p.projectId)).toBe(0);
  }, 120_000);

  it("迁移给老行补的号按旧的次序（created_at, id）：老数据的清单次序一格不动；补完之后新入的号一定更大", async () => {
    // 另起一个内存库：先迁到最新，再把 queue_tasks 退回加这一列之前的样子（摘掉列，连带库发给它的序列），塞几行老数据。
    const scratch = await createDatabase({});
    try {
      await runMigrations(scratch, migrationsFolder);
      await scratch.db.execute(sql`alter table queue_tasks drop column enqueue_seq`);
      await scratch.db.execute(sql`drop sequence if exists queue_tasks_enqueue_seq_seq`);
      const projectId = "00000000-0000-4000-8000-0000000000a1";
      // 旧实现的次序是 (created_at, id)：同一毫秒的两条按编号，「…000」在「…00f」之前。插入的物理次序故意不按这个来。
      const first = "00000000-0000-4000-8000-000000000000";
      const second = "00000000-0000-4000-8000-00000000000f";
      const third = "00000000-0000-4000-8000-000000000005";
      const legacy: ReadonlyArray<readonly [string, string]> = [
        [third, "2026-12-01T00:00:01.000Z"],
        [second, "2026-12-01T00:00:00.000Z"],
        [first, "2026-12-01T00:00:00.000Z"],
      ];
      for (const [id, at] of legacy) {
        await scratch.db.execute(
          sql`insert into queue_tasks (id, project_id, text, priority, status, reason, source, attempt, created_at, dispatch_failures, receipt_seq, conflict_rounds, merge_failures)
            values (${id}, ${projectId}, '老任务', 'normal', 'queued', '', 'api', 1, ${at}::timestamptz, 0, 0, 0, 0)`,
        );
      }
      // 把这一条迁移的 SQL 原样再放一遍，拆法同迁移器（按 statement-breakpoint 切、一个事务里放完）。
      const file = readFileSync(join(migrationsFolder, "0017_queue_enqueue_seq.sql"), "utf8");
      await scratch.db.transaction(async (tx) => {
        for (const statement of file.split("--> statement-breakpoint")) {
          if (statement.trim() !== "") await tx.execute(sql.raw(statement));
        }
      });
      // 号按旧的次序补：清单（仓储按入队先后的读法）和迁移前一个样。
      const rows = await createQueueRepo().listOpenOfProject(scratch.db, projectId);
      expect(rows.map((row) => [row.id, row.enqueueSeq])).toEqual([
        [first, 1],
        [second, 2],
        [third, 3],
      ]);
      // 序列拨到了最大的号之后：之后入的一条拿到的号比所有老行都大。
      const fresh = "00000000-0000-4000-8000-000000000009";
      await scratch.db.execute(
        sql`insert into queue_tasks (id, project_id, text, priority, status, reason, source, attempt, created_at, dispatch_failures, receipt_seq, conflict_rounds, merge_failures)
          values (${fresh}, ${projectId}, '新任务', 'normal', 'queued', '', 'api', 1, '2026-12-02T00:00:00.000Z'::timestamptz, 0, 0, 0, 0)`,
      );
      const got = await scratch.db.execute(
        sql`select enqueue_seq::int as n from queue_tasks where id = ${fresh}`,
      );
      expect((got.rows as Array<{ n: number }>)[0]?.n).toBe(4);
    } finally {
      await scratch.close();
    }
  }, 60_000);
});
