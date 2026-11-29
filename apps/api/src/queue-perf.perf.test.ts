import type { DatabaseHandle, Db } from "@nexus/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  dispatchTask,
  waitAgentEntryAfter,
  waitReceipts,
  waitTaskRunning,
  waitTurnEnds,
} from "./testing/queue-dispatch.ts";
import {
  act,
  enqueue,
  stageQueue,
  statusOf,
  taskRow,
  taskRowsOf,
  type QueueStage,
} from "./testing/queue-stage.ts";
import { call, createTestDatabase } from "./testing/kit.ts";
import { startReceiptBridge, type ReceiptBridge } from "./testing/queue.ts";
import { projectRoots } from "./testing/projects.ts";
import { newProject, stopSession, type Project } from "./testing/sandboxes.ts";
import { capturingLauncher } from "./testing/sessions.ts";

/**
 * 实测（任务卡第 10 项，数字写进模块卡）：七条路由的 p95、一拍的耗时（只读 / 派发 / 合入）。
 * 断言只设「不离谱」的宽线（满载的机器上也要过），实测值见模块卡。计时用 performance.now()，
 * 每条路由取 10 到 20 次（全套并跑时这个文件是重活，样本数压着）。
 * 住在量测套件，由 pnpm gate:perf 单独跑，不进合并闸（2026-11-29 T-0039）。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let bridge: ReceiptBridge;
let stage: QueueStage;
const db = (): Db => database.db;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  bridge = await startReceiptBridge(() => stage.app.app);
  stage = await stageQueue(database.db, await roots.fresh(), {
    apiBase: bridge.base,
    sessions: { launcher: capturingLauncher([]) },
  });
}, 30_000);

afterAll(async () => {
  await stage.stop();
  await bridge.close();
  await roots.removeAll();
  await database.close();
});

async function timed(work: () => Promise<unknown>): Promise<number> {
  const startedAt = performance.now();
  await work();
  return performance.now() - startedAt;
}

/** p50 与 p95（毫秒，保留一位小数）。 */
function quantiles(samples: number[]): { p50: number; p95: number; n: number } {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q: number): number =>
    sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] ?? 0;
  return {
    p50: Math.round(at(0.5) * 10) / 10,
    p95: Math.round(at(0.95) * 10) / 10,
    n: samples.length,
  };
}

/** 一个工程里指定状态的任务编号。 */
async function idsInStatus(p: Project, status: string): Promise<string[]> {
  const rows = await db().execute(
    sql`select id from queue_tasks where project_id = ${p.projectId} and status = ${status} order by created_at`,
  );
  return (rows.rows as Array<{ id: string }>).map((row) => row.id);
}

/** 宽线：满载的机器上也要过。实测值远低于它，见模块卡。 */
const ROUTE_BUDGET_MS = 2_000;
const TICK_BUDGET_MS = 5_000;

describe("七条路由的 p95", () => {
  it("清单里有八十多条时逐条计时；继续每一样本是一次真的重拉", async () => {
    const p = await newProject(stage.h, "perf");
    const app = stage.app.app;
    const listPath = `/api/v1/projects/${p.projectId}/queue/tasks`;
    // 先造 40 条垫底的，清单和读单条才有分量。
    for (let i = 0; i < 40; i += 1) {
      await enqueue(app, p.cookie, p.projectId, { text: `垫底的活 ${String(i)}` });
    }
    const base = await idsInStatus(p, "queued");
    const list: number[] = [];
    const get: number[] = [];
    const pin: number[] = [];
    const cancel: number[] = [];
    const retry: number[] = [];
    const create: number[] = [];
    for (let i = 0; i < 20; i += 1) {
      list.push(await timed(() => call(app, listPath, { cookie: p.cookie })));
      get.push(await timed(() => call(app, `${listPath}/${base[i] ?? ""}`, { cookie: p.cookie })));
      pin.push(await timed(() => act(app, p.cookie, p.projectId, base[i] ?? "", "pin")));
      const victim = base[i + 20] ?? "";
      cancel.push(await timed(() => act(app, p.cookie, p.projectId, victim, "cancel")));
      retry.push(await timed(() => act(app, p.cookie, p.projectId, victim, "retry")));
      if (i < 12) {
        create.push(
          await timed(() => enqueue(app, p.cookie, p.projectId, { text: `计时入队 ${String(i)}` })),
        );
      }
    }
    // 继续在第二个工程里量（它的沙盒还在）：每一样本是一次真的重拉；量完的间隙把它停回等人。
    const p2 = await newProject(stage.h, "perf-resume");
    const run = await dispatchTask(stage, p2, "要人裁决 FAKE_BLOCKED FAKE_ASK");
    await waitReceipts(stage, run.sessionId, 1);
    await stage.tick();
    expect(await statusOf(db(), run.taskId)).toBe("waiting");
    const resume: number[] = [];
    for (let i = 0; i < 10; i += 1) {
      resume.push(await timed(() => act(app, p.cookie, p2.projectId, run.taskId, "resume")));
      await stopSession(stage.h, p2, run.sessionId);
      await stage.tick();
    }
    const summary = {
      list: quantiles(list),
      get: quantiles(get),
      enqueue: quantiles(create),
      cancel: quantiles(cancel),
      pin: quantiles(pin),
      resume: quantiles(resume),
      retry: quantiles(retry),
    };
    console.log(`七条路由（毫秒）${JSON.stringify(summary)}`);
    for (const [name, measured] of Object.entries(summary)) {
      expect(measured.p95, `${name} 的 p95`).toBeLessThan(ROUTE_BUDGET_MS);
    }
    expect(await statusOf(db(), run.taskId)).toBe("waiting");
    // 收尾：在途的全部取消——后面量拍的时候这两个工程不再有活。
    await act(app, p.cookie, p2.projectId, run.taskId, "cancel");
    for (const id of await idsInStatus(p, "queued")) {
      await act(app, p.cookie, p.projectId, id, "cancel");
    }
  }, 240_000);
});

describe("一拍的耗时", () => {
  it("只读的拍（有在跑没回执的、三十条排队的、另一个工程里一条等人）；派发的拍（一拍只派一条）；合入的拍（一拍只合一条）", async () => {
    // 只读：一个工程里一条在跑（占位）、三十条排队；另一个工程里一条等人。每一拍只读库。
    const waiter = await newProject(stage.h, "perf-wait");
    const waitingRun = await dispatchTask(stage, waiter, "要人裁决 FAKE_BLOCKED FAKE_ASK");
    await waitReceipts(stage, waitingRun.sessionId, 1);
    await stage.tick();
    const p = await newProject(stage.h, "perf-tick");
    const occupant = await dispatchTask(stage, p, "占位的活");
    for (let i = 0; i < 30; i += 1) {
      await enqueue(stage.app.app, p.cookie, p.projectId, { text: `排队的活 ${String(i)}` });
    }
    const readOnly: number[] = [];
    for (let i = 0; i < 20; i += 1) readOnly.push(await timed(() => stage.tick()));
    expect((await idsInStatus(p, "queued")).length).toBe(30);
    // 派发：先取消占位的（那一拍处置它，不计时），之后每一拍只做派发；量完的间隙把在跑的取消并处置掉。
    await act(stage.app.app, p.cookie, p.projectId, occupant.taskId, "cancel");
    await stage.fire();
    const dispatching: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      dispatching.push(await timed(() => stage.tick()));
      // 派发跨拍（规格 Q-20）：拍内没等到代理就绪的那一拍之后任务还在排队、在途标记非空。计时之外等到在跑再数
      // （T-0041；「跑了一拍就在跑」的假设持续集成 #34 已经红过一回，T-0040 改了集成用例，这里没覆盖到）。
      const inFlight = (await taskRowsOf(db(), p.projectId)).find(
        (row) => row.status === "queued" && row.dispatch_started_at !== null,
      );
      const running =
        inFlight === undefined
          ? await idsInStatus(p, "running")
          : [(await waitTaskRunning(stage, inFlight.id)).id];
      expect(running).toHaveLength(1);
      // 取消之前等这一句的回声结束：处置那一拍看到会话还在处理会跳过，沙盒就还占着配额。
      const live = (await taskRow(db(), running[0] ?? ""))?.sandbox_id ?? "";
      await waitAgentEntryAfter(stage, live, 1);
      await waitTurnEnds(stage, live);
      await act(stage.app.app, p.cookie, p.projectId, running[0] ?? "", "cancel");
      await stage.fire();
    }
    // 合入：每一样本是一拍只做一次合入（派发、等回执不计时）。每一样本一个新工程：假助手每次写的文件同名同内容，
    // 同一个工程里上一次合入之后再写就是「没有东西可提交」（它不是队列的问题，是假助手的计数每个进程从 1 起）。
    const merging: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const mergee = await newProject(stage.h, `perf-merge-${String(i)}`);
      const run = await dispatchTask(stage, mergee, "做完的活 FAKE_COMMIT FAKE_ASK");
      await waitReceipts(stage, run.sessionId, 1);
      merging.push(await timed(() => stage.tick()));
      expect(await statusOf(db(), run.taskId)).toBe("done");
    }
    const summary = {
      readOnly: quantiles(readOnly),
      dispatching: quantiles(dispatching),
      merging: quantiles(merging),
    };
    console.log(`一拍（毫秒）${JSON.stringify(summary)}`);
    expect(summary.readOnly.p95).toBeLessThan(TICK_BUDGET_MS);
    expect(summary.dispatching.p95).toBeLessThan(TICK_BUDGET_MS * 2);
    expect(summary.merging.p95).toBeLessThan(TICK_BUDGET_MS);
    await act(stage.app.app, waiter.cookie, waiter.projectId, waitingRun.taskId, "cancel");
    for (const id of await idsInStatus(p, "queued")) {
      await act(stage.app.app, p.cookie, p.projectId, id, "cancel");
    }
  }, 240_000);
});
