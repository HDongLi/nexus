import type { DatabaseHandle, Db } from "@nexus/db";
import { dispatchText, type QueueSessions } from "@nexus/queue";
import type { ProcessLauncher } from "@nexus/sessions";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activeSandboxes,
  exitAtOnce,
  outputHeldLauncher,
  snapshot,
  waitTaskRunning,
} from "./testing/queue-dispatch.ts";
import {
  act,
  enqueue,
  enqueuedId,
  queueEvents,
  stageQueue,
  taskRow,
  type QueueStage,
} from "./testing/queue-stage.ts";
import { createTestDatabase, dumpWarnings } from "./testing/kit.ts";
import { sandboxRowOf } from "./testing/queue.ts";
import { projectRoots } from "./testing/projects.ts";
import { discardSandbox, newProject } from "./testing/sandboxes.ts";
import { capturingLauncher, entryRows, throwingLauncher } from "./testing/sessions.ts";

/**
 * 派发不成的重试（规格 Q-17、Q-20、Q-21；2026-11-30 T-0041，审查 D-01、D-02、D-10）。
 * 一次派发尝试从「先记账」起到有了结局止：没成就记一次失败、同时清掉在途标记，下一拍对同一个沙盒从头再走一遍
 * （再记账 → 发话 → 拍内等就绪）。「连续 3 次没有派成」数的从此是真尝试。
 * 任务说明确发出去之前不置在跑：会话里必须先有那一条用户条目。
 * 这里是说明没投进去、代理起不来时各拍真的重试、沙盒被废弃后重建；配额满、三次置失败、过了就绪窗的强停与重发
 * 在 queue-dispatch-failures。这里用的说明都不带暗号：假助手只回声、不交回执，用不到回环桥。拍由用例决定（假定时器）。
 */

let database: DatabaseHandle;
let root: string;
let roots: ReturnType<typeof projectRoots>;
const db = (): Db => database.db;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  root = await roots.fresh();
}, 30_000);

afterAll(async () => {
  await roots.removeAll();
  await database.close();
});

/** 会话里正文是派发那一段（平台的说明加任务说明）的用户条目：任务说明每发一遍多一条。 */
async function taskTextEntries(sessionId: string, text: string) {
  return (await entryRows(db(), sessionId)).filter(
    (entry) => entry.kind === "user" && entry.text === dispatchText(text),
  );
}

/** 这条任务的沙盒会话编号；沙盒读不出来就摊开说清楚。 */
async function sessionOfSandbox(stage: QueueStage, sandboxId: string | null): Promise<string> {
  if (sandboxId === null) throw new Error("任务没有沙盒编号");
  const snap = await snapshot(stage, sandboxId);
  if (snap === undefined) throw new Error(`沙盒 ${sandboxId} 读不出来`);
  return snap.sandbox.sessionId;
}

describe("任务说明没投进去（Q-17、Q-21，审查 D-01）", () => {
  /** 发消息用例的脚本：前 failCalls 次调用按 outcome 办（抛错、回 not_found、被拦下），之后照真的那份走。 */
  interface SendScript {
    outcome: "throw" | "not_found" | "blocked";
    failCalls: number;
    calls: number;
  }
  const script: SendScript = { outcome: "throw", failCalls: 0, calls: 0 };
  let flaky: QueueStage;

  beforeAll(async () => {
    flaky = await stageQueue(database.db, root, {
      wrapSessions: (real) => ({
        ...real,
        async sendMessage(...args: Parameters<QueueSessions["sendMessage"]>) {
          script.calls += 1;
          if (script.calls <= script.failCalls) {
            if (script.outcome === "throw") throw new Error("桩：任务说明没有投进去");
            if (script.outcome === "blocked") return { kind: "blocked", hits: [] };
            return { kind: "not_found" };
          }
          return real.sendMessage(...args);
        },
      }),
    });
  }, 30_000);

  afterAll(async () => {
    await flaky.stop();
  });

  /** 在跑的那条收场：取消，下一拍处置它零提交的沙盒，不给后面的用例留在途的活。 */
  async function cancelRunning(p: { cookie: string; projectId: string }, taskId: string) {
    expect((await act(flaky.app.app, p.cookie, p.projectId, taskId, "cancel")).status).toBe(200);
    await flaky.tick();
    expect(await activeSandboxes(db(), p.projectId)).toBe(0);
  }

  it("发消息用例前两次抛错：前两拍各记一次「任务说明没有投进去」、在途标记清掉、会话里没有任务说明、不置在跑；第三拍发出去了，说明只有一条，这时才在跑", async () => {
    const p = await newProject(flaky.h, "d01throw");
    const text = "投两次都投不进去的活";
    const taskId = enqueuedId(await enqueue(flaky.app.app, p.cookie, p.projectId, { text }));
    Object.assign(script, { outcome: "throw", failCalls: 2, calls: 0 });
    let last: Awaited<ReturnType<typeof taskRow>> | undefined;
    for (const attempt of [1, 2]) {
      await flaky.tick();
      last = await taskRow(db(), taskId);
      expect(last, dumpWarnings(flaky.app)).toMatchObject({
        status: "queued",
        dispatch_failures: attempt,
      });
      expect(last?.reason).toBe(`没有派成（第 ${String(attempt)} 次）：任务说明没有投进去`);
      expect(script.calls, "每一拍都重发了一次").toBe(attempt);
      expect(await queueEvents(db(), "queue.task.dispatched", taskId)).toEqual([]);
    }
    // 记失败时在途标记一起清掉：下一拍才会在读快照之外真的重发。
    expect(last?.dispatch_started_at).toBeNull();
    const kept = await taskRow(db(), taskId);
    expect(
      await taskTextEntries(await sessionOfSandbox(flaky, kept?.sandbox_id ?? null), text),
      "两次都没投进去，会话里不该有任务说明",
    ).toHaveLength(0);
    await flaky.tick();
    expect(script.calls).toBe(3);
    const running = await waitTaskRunning(flaky, taskId);
    expect(running, dumpWarnings(flaky.app)).toMatchObject({
      status: "running",
      dispatch_failures: 0,
      sandbox_id: kept?.sandbox_id,
    });
    expect(
      await taskTextEntries(await sessionOfSandbox(flaky, running.sandbox_id), text),
      "重试用同一个沙盒，说明只发出去一遍",
    ).toHaveLength(1);
    expect(await queueEvents(db(), "queue.task.dispatched", taskId)).toHaveLength(1);
    await cancelRunning(p, taskId);
  }, 120_000);

  /** 只坏头一回的两种：回的不是 ok、被检查件拦下。工程名的短名另给一列（账号名里不许有下划线）。 */
  const once: ReadonlyArray<readonly [string, SendScript["outcome"], string, string]> = [
    [
      "头一次回的不是 ok（not_found）",
      "not_found",
      "d01notfound",
      "没有派成（第 1 次）：任务说明没有投进去",
    ],
    ["头一次被检查件拦下", "blocked", "d01blocked", "没有派成（第 1 次）：任务说明没有过安检"],
  ];

  it.each(once)(
    "发消息用例%s：记一次失败、清掉在途标记；下一拍重发，会话里有了说明才置在跑",
    async (how, outcome, tag, reason) => {
      const p = await newProject(flaky.h, tag);
      const text = `发话${how}的活`;
      const taskId = enqueuedId(await enqueue(flaky.app.app, p.cookie, p.projectId, { text }));
      Object.assign(script, { outcome, failCalls: 1, calls: 0 });
      await flaky.tick();
      const failed = await taskRow(db(), taskId);
      expect(failed, dumpWarnings(flaky.app)).toMatchObject({
        status: "queued",
        dispatch_failures: 1,
      });
      expect(failed?.reason).toBe(reason);
      await flaky.tick();
      expect(
        await taskTextEntries(await sessionOfSandbox(flaky, failed?.sandbox_id ?? null), text),
        "置在跑之前，任务说明必须已经在会话里",
      ).toHaveLength(1);
      expect(script.calls, "下一拍重发了一次").toBe(2);
      expect(await waitTaskRunning(flaky, taskId)).toMatchObject({
        status: "running",
        dispatch_failures: 0,
        sandbox_id: failed?.sandbox_id,
      });
      expect(failed?.dispatch_started_at, "记失败时在途标记一起清掉").toBeNull();
      await cancelRunning(p, taskId);
    },
    120_000,
  );
});

describe("下一拍真的重试（Q-21，审查 D-02）", () => {
  /** 两种「代理没有起来」：真进程一起来就退出；启动器当场抛错。都数得出启动器被调了几次。 */
  const launchers: ReadonlyArray<
    readonly [string, () => { launcher: ProcessLauncher; calls(): number }]
  > = [
    [
      "真进程一起来就退出",
      () => {
        const launched: Array<NodeJS.ProcessEnv> = [];
        return {
          launcher: capturingLauncher(launched, exitAtOnce()),
          calls: () => launched.length,
        };
      },
    ],
    [
      "启动器当场抛错",
      () => {
        const launched: string[] = [];
        return { launcher: throwingLauncher(launched), calls: () => launched.length };
      },
    ],
  ];

  it.each(launchers)(
    "%s：第二拍、第三拍里启动器各多调一次；第三拍之后置失败，原因是「连续 3 次没有派成：代理没有起来」",
    async (_name, makeLauncher) => {
      const made = makeLauncher();
      const retrying = await stageQueue(database.db, root, {
        sessions: { launcher: made.launcher },
      });
      try {
        const p = await newProject(retrying.h, "d02");
        const text = "连着三次拉不起来的活";
        const taskId = enqueuedId(await enqueue(retrying.app.app, p.cookie, p.projectId, { text }));
        // 第 1 拍：建沙盒时拉了一次；发话时进程要是已经死了，发消息自己再拉一次——所以只记下这一拍之后的累计数。
        await retrying.tick();
        const first = await taskRow(db(), taskId);
        expect(first, dumpWarnings(retrying.app)).toMatchObject({
          status: "queued",
          dispatch_failures: 1,
        });
        expect(first?.reason).toBe("没有派成（第 1 次）：代理没有起来");
        const sandboxId = first?.sandbox_id ?? "";
        const afterFirst = made.calls();
        // 第 2 拍：重发任务说明，会话没在跑、发消息把它拉起来——启动器多调一次。
        await retrying.tick();
        expect(made.calls(), "第 2 拍启动器又被调了一次").toBe(afterFirst + 1);
        const second = await taskRow(db(), taskId);
        expect(second).toMatchObject({
          status: "queued",
          dispatch_failures: 2,
          sandbox_id: sandboxId,
        });
        expect(second?.reason).toBe("没有派成（第 2 次）：代理没有起来");
        expect(first?.dispatch_started_at, "记失败时在途标记一起清掉").toBeNull();
        expect(second?.dispatch_started_at).toBeNull();
        // 第 3 拍：再试一次，还是没起来——置失败，原因写明连续 3 次。
        await retrying.tick();
        expect(made.calls(), "第 3 拍启动器又被调了一次").toBe(afterFirst + 2);
        const failed = await taskRow(db(), taskId);
        expect(failed).toMatchObject({
          status: "failed",
          dispatch_failures: 3,
          sandbox_id: sandboxId,
          dispose_sandbox_id: sandboxId,
        });
        expect(failed?.reason).toBe("连续 3 次没有派成：代理没有起来");
        expect((await queueEvents(db(), "queue.task.failed", taskId))[0]?.payload).toMatchObject({
          cause: "dispatch",
        });
        // 三次都是真尝试：任务说明发了三遍（每次一遍）；一次都没置在跑。
        expect(
          await taskTextEntries(await sessionOfSandbox(retrying, sandboxId), text),
        ).toHaveLength(3);
        expect(await queueEvents(db(), "queue.task.dispatched", taskId)).toEqual([]);
        // 置失败之后不再拉起：再跑一拍只把沙盒处置掉。
        await retrying.tick();
        expect(made.calls(), "收场之后不再拉起").toBe(afterFirst + 2);
        expect(await activeSandboxes(db(), p.projectId)).toBe(0);
      } finally {
        await retrying.stop();
      }
    },
    120_000,
  );
});

describe("沙盒用不了了（Q-21，审查 D-02 连带）", () => {
  it("建好的沙盒被人废弃了：记一次「沙盒不在了」、清掉沙盒编号和在途标记；下一拍重新建一个（编号变了），旧的不在役", async () => {
    const held = outputHeldLauncher();
    const rebuilt = await stageQueue(database.db, root, {
      sessions: { launcher: held.launcher },
      tuning: { readyWaitMs: 0 },
    });
    try {
      const p = await newProject(rebuilt.h, "q21gone");
      const text = "沙盒会被人废弃的活";
      const taskId = enqueuedId(await enqueue(rebuilt.app.app, p.cookie, p.projectId, { text }));
      // 第 1 次尝试：沙盒建了、代理拉了（输出扣着，永远不就绪）、说明发了。
      await rebuilt.tick();
      const first = await taskRow(db(), taskId);
      expect(first, dumpWarnings(rebuilt.app)).toMatchObject({
        status: "queued",
        reason: "等代理就绪",
        dispatch_failures: 0,
        dispatch_started_at: expect.any(String),
      });
      const oldSandbox = first?.sandbox_id ?? "";
      // 人在会话页废弃它：零提交又干净，不用强制。
      expect((await discardSandbox(rebuilt.h, p, oldSandbox)).status).toBe(200);
      await rebuilt.tick();
      const gone = await taskRow(db(), taskId);
      expect(gone).toMatchObject({ status: "queued", dispatch_failures: 1 });
      expect(gone?.reason).toBe("没有派成（第 1 次）：沙盒不在了");
      // 用不了了的沙盒不再重用：编号和在途标记一起清掉。
      expect(gone?.sandbox_id).toBeNull();
      expect(gone?.dispatch_started_at).toBeNull();
      // 下一拍：重新建沙盒，新编号。
      await rebuilt.tick();
      const fresh = await taskRow(db(), taskId);
      expect(fresh).toMatchObject({
        status: "queued",
        dispatch_failures: 1,
        dispatch_started_at: expect.any(String),
      });
      expect(fresh?.reason).toBe("等代理就绪");
      expect(fresh?.sandbox_id).not.toBeNull();
      expect(fresh?.sandbox_id).not.toBe(oldSandbox);
      expect((await sandboxRowOf(db(), oldSandbox))?.discarded_at).not.toBeNull();
      expect(await activeSandboxes(db(), p.projectId)).toBe(1);
      // 新沙盒里的代理报了就绪：置在跑，用的是新沙盒；说明在它的新会话里只有一条。
      held.release();
      const running = await waitTaskRunning(rebuilt, taskId);
      expect(running).toMatchObject({
        status: "running",
        dispatch_failures: 0,
        sandbox_id: fresh?.sandbox_id,
      });
      expect(
        await taskTextEntries(await sessionOfSandbox(rebuilt, running.sandbox_id), text),
      ).toHaveLength(1);
      expect((await act(rebuilt.app.app, p.cookie, p.projectId, taskId, "cancel")).status).toBe(
        200,
      );
      await rebuilt.tick();
      expect(await activeSandboxes(db(), p.projectId)).toBe(0);
    } finally {
      await rebuilt.stop();
    }
  }, 120_000);
});
