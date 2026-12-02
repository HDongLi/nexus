import type { DatabaseHandle, Db } from "@nexus/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activeSandboxes,
  dispatchTask,
  receiptFrom,
  receiptSeqs,
  sandboxDir,
  sandboxList,
  untilThat,
  viewOf,
  waitAgentEntryAfter,
  waitReceipts,
  waitTurnEnds,
} from "./testing/queue-dispatch.ts";
import { failingGitWhen, isMergeCall } from "./testing/queue-git.ts";
import {
  act,
  queueEvents,
  QUEUE,
  say,
  stageQueue,
  statusOf,
  taskRow,
  type QueueStage,
} from "./testing/queue-stage.ts";
import { call, createTestDatabase, dumpWarnings } from "./testing/kit.ts";
import { sql } from "drizzle-orm";
import {
  receiptRowsOf,
  sandboxRowOf,
  LONG_ASSISTANT,
  startReceiptBridge,
  taskAssistants,
  type ReceiptBridge,
} from "./testing/queue.ts";
import { projectRoots } from "./testing/projects.ts";
import {
  bareMain,
  commitIn,
  discardSandbox,
  mergeSandbox,
  mutableGit,
  newProject,
  recordingGit,
} from "./testing/sandboxes.ts";
import { capturingLauncher, SESSIONS } from "./testing/sessions.ts";

/**
 * 收尾（规格 Q-23 到 Q-26、Q-32）：完成检测只认 done 回执；合入的四种结果；代理要人裁决、人回话后回到在跑；
 * 代理报失败。任务模式的假助手在沙盒里提交、交回执；要「交回执的时候还在长回合里」的时序用真凭据替它交。
 * 2026-11-30（T-0043，审查 D-03）：等人任务行上「触发等人的那份回执」的序号，写与清都在这里验。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let bridge: ReceiptBridge;
let stage: QueueStage;
let captured: Array<NodeJS.ProcessEnv>;
let gitCalls: string[][];
const swaps = mutableGit();
const db = (): Db => database.db;

/** 到此刻跑过的合入命令数（一拍里只有合入才碰它）。 */
const mergeCalls = (): number => gitCalls.filter(isMergeCall).length;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  bridge = await startReceiptBridge(() => stage.app.app);
  captured = [];
  gitCalls = [];
  stage = await stageQueue(database.db, await roots.fresh(), {
    apiBase: bridge.base,
    sessions: { launcher: capturingLauncher(captured) },
    git: recordingGit(gitCalls, swaps.runner),
  });
}, 30_000);

afterAll(async () => {
  await stage.stop();
  await bridge.close();
  await roots.removeAll();
  await database.close();
});

/** 在这条任务的沙盒工作树里提交一笔（测试身份）。 */
async function commitInSandbox(
  run: { sandboxId: string },
  p: { cookie: string; projectId: string },
): Promise<void> {
  const view = await viewOf(stage, p, run.sandboxId);
  await commitIn(sandboxDir(stage, p.projectId, view.task), "沙盒里的一笔");
}

/** 读单条那条路由回的 task（页面上看到的那一条）。不是 200 就摊开说清楚。 */
async function apiTask(
  p: { cookie: string; projectId: string },
  taskId: string,
): Promise<Record<string, unknown>> {
  const reply = await call(stage.app.app, QUEUE.task(p.projectId, taskId), { cookie: p.cookie });
  if (reply.status !== 200) throw new Error(`读单条没有回 200：${String(reply.status)}`);
  return (reply.body as { task: Record<string, unknown> }).task;
}

describe("只认回执（Q-23）", () => {
  it("假助手报结束本轮、不交回执，分支上有提交：连拨几拍任务仍在跑，合入的调用数是 0；再交一份 done：下一拍合入", async () => {
    const p = await newProject(stage.h, "q23");
    const head = await bareMain(stage.h, p.projectId);
    const run = await dispatchTask(stage, p, "先干着，这一轮不交回执");
    await waitTurnEnds(stage, run.sandboxId);
    await commitInSandbox(run, p);
    gitCalls.length = 0;
    for (let i = 0; i < 3; i += 1) {
      stage.clock.tick(10_000);
      await stage.tick();
    }
    expect(await statusOf(db(), run.taskId)).toBe("running");
    expect(mergeCalls()).toBe(0);
    // 再交一份 done（人这一侧的受众也认）：下一拍合入，默认分支走了。
    await receiptFrom(stage, captured, run.sessionId, {
      status: "done",
      report: "做完了",
      audience: "user",
    });
    await stage.tick();
    expect((await taskRow(db(), run.taskId))?.status, dumpWarnings(stage.app)).toBe("done");
    expect(mergeCalls()).toBe(1);
    expect(await bareMain(stage.h, p.projectId)).not.toBe(head);
  }, 90_000);

  it("交 done 的同时会话还在长回合里：不合入；等它报结束本轮，下一拍才合", async () => {
    // 同一个库、同一个仓库根（换根会对账找不到旧裸仓）。2026-12-02 T-0067：清单在库里、两个应用看同一份、测试现场
    // 先清后灌——task 带上、long 排前面当默认（队列不点名）；停掉后默认换回 task（finally）。
    const long = await stageQueue(database.db, stage.h.root, {
      apiBase: bridge.base,
      assistants: [LONG_ASSISTANT, ...taskAssistants()],
      sessions: { launcher: capturingLauncher(captured) },
      git: recordingGit(gitCalls, swaps.runner),
    });
    try {
      const p = await newProject(long.h, "q23long");
      const head = await bareMain(long.h, p.projectId);
      const run = await dispatchTask(long, p, "慢慢做，这一轮很长");
      const dir = sandboxDir(long, p.projectId, (await viewOf(long, p, run.sandboxId)).task);
      await commitIn(dir, "长回合里的一笔");
      gitCalls.length = 0;
      await receiptFrom(long, captured, run.sessionId, {
        status: "done",
        report: "还在长回合里就交了",
      });
      await long.tick();
      expect(await statusOf(db(), run.taskId)).toBe("running");
      expect(mergeCalls()).toBe(0);
      // 人打断这一轮：会话报结束处理，下一拍合入。
      const cut = await call(long.app.app, SESSIONS.interrupt(p.projectId, run.sessionId), {
        method: "POST",
        cookie: p.cookie,
      });
      expect(cut.status).toBe(200);
      // 路由先把库里的工作态翻假，监管器手里那一位随代理的 turn_end 才翻：合入看到「在忙」就下一拍再看（规格 Q-24）。
      // 一拍一拍地试到它合进去（每拍之间让出几十毫秒给进程的输出）。
      await untilThat("打断之后合进去", async () => {
        await long.tick();
        return (await statusOf(db(), run.taskId)) === "done";
      });
      expect(await statusOf(db(), run.taskId), dumpWarnings(long.app)).toBe("done");
      expect(mergeCalls()).toBe(1);
      expect(await bareMain(long.h, p.projectId)).not.toBe(head);
    } finally {
      await long.stop();
      await db().execute(sql`update assistants set is_default = (id = 'task')`);
    }
  }, 90_000);
});

describe("做完了怎么收（Q-24）", () => {
  it("假助手提交一次并交 done：任务完成，mergeCommit 是默认分支最新提交的号，原因含「合入」，沙盒不在役", async () => {
    const p = await newProject(stage.h, "q24a");
    const run = await dispatchTask(stage, p, "做完这件事 FAKE_COMMIT FAKE_ASK");
    await waitReceipts(stage, run.sessionId, 1);
    await stage.tick();
    const row = await taskRow(db(), run.taskId);
    expect(row?.status, dumpWarnings(stage.app)).toBe("done");
    expect(row?.reason).toContain("合入");
    expect(row?.merge_commit).toBe(await bareMain(stage.h, p.projectId));
    expect(row?.receipt_seq).toBe(await receiptSeqs(db(), run.sessionId).then((seqs) => seqs[0]));
    expect(row?.disposed_at).not.toBeNull();
    expect(await activeSandboxes(db(), p.projectId)).toBe(0);
    const [done] = await queueEvents(db(), "queue.task.done", run.taskId);
    expect(done?.payload).toEqual({
      taskId: run.taskId,
      projectId: p.projectId,
      sandboxId: run.sandboxId,
      outcome: "merged",
      mergeCommit: row?.merge_commit,
      receiptSeq: row?.receipt_seq,
    });
  }, 90_000);

  it("只交 done 不提交：任务完成，原因含「没有改动」，默认分支不变，沙盒被队列废弃", async () => {
    const p = await newProject(stage.h, "q24b");
    const head = await bareMain(stage.h, p.projectId);
    const run = await dispatchTask(stage, p, "只是知会一声 FAKE_ASK");
    await waitReceipts(stage, run.sessionId, 1);
    await stage.tick();
    const row = await taskRow(db(), run.taskId);
    expect(row?.status, dumpWarnings(stage.app)).toBe("done");
    expect(row?.reason).toContain("没有改动");
    expect(row?.merge_commit).toBeNull();
    expect(await bareMain(stage.h, p.projectId)).toBe(head);
    expect((await sandboxRowOf(db(), run.sandboxId))?.discarded_at).not.toBeNull();
    expect((await queueEvents(db(), "queue.task.done", run.taskId))[0]?.payload).toMatchObject({
      outcome: "no_changes",
      mergeCommit: "",
    });
  }, 90_000);

  it("git 执行器在合入的落锤那一步失败：任务仍在跑，原因含合入失败，默认分支不变；连失败三拍后是等人", async () => {
    const p = await newProject(stage.h, "q24c");
    const run = await dispatchTask(stage, p, "合不进去的活 FAKE_COMMIT FAKE_ASK");
    await waitReceipts(stage, run.sessionId, 1);
    const head = await bareMain(stage.h, p.projectId);
    const state = { armed: true };
    swaps.set(failingGitWhen(state, (args) => args[0] === "update-ref"));
    try {
      await stage.tick();
      let row = await taskRow(db(), run.taskId);
      expect(row?.status, dumpWarnings(stage.app)).toBe("running");
      expect(row?.reason).toContain("合入失败");
      expect(row?.merge_failures).toBe(1);
      expect(await bareMain(stage.h, p.projectId)).toBe(head);
      await stage.tick();
      expect((await taskRow(db(), run.taskId))?.merge_failures).toBe(2);
      await stage.tick();
      row = await taskRow(db(), run.taskId);
      expect(row?.status).toBe("waiting");
      expect(row?.reason).toContain("连续失败 3 次");
      expect(await bareMain(stage.h, p.projectId)).toBe(head);
      expect((await queueEvents(db(), "queue.task.waiting", run.taskId))[0]?.payload).toMatchObject(
        {
          cause: "stalled",
        },
      );
    } finally {
      state.armed = false;
    }
  }, 90_000);

  it("等人的任务，人在会话页合入它的沙盒：任务完成，原因含「由人合入」，事件 queue.task.done 的 outcome 是 merged_by_person", async () => {
    const p = await newProject(stage.h, "q24d");
    const run = await dispatchTask(stage, p, "做到一半要人裁决 FAKE_BLOCKED FAKE_ASK");
    await waitReceipts(stage, run.sessionId, 1);
    await stage.tick();
    expect(await statusOf(db(), run.taskId)).toBe("waiting");
    await commitInSandbox(run, p);
    expect((await mergeSandbox(stage.h, p, run.sandboxId)).status).toBe(200);
    await stage.tick();
    const row = await taskRow(db(), run.taskId);
    expect(row?.status, dumpWarnings(stage.app)).toBe("done");
    expect(row?.reason).toContain("由人合入");
    expect(row?.merge_commit).toBe(await bareMain(stage.h, p.projectId));
    const [done] = await queueEvents(db(), "queue.task.done", run.taskId);
    expect(done?.payload).toMatchObject({
      outcome: "merged_by_person",
      mergeCommit: row?.merge_commit,
      actorId: row?.created_by_id,
    });
  }, 90_000);
});

describe("代理要人裁决（Q-25、Q-32）", () => {
  it("交 blocked 带一个 ask：任务是等人，原因含「裁决」，不合入、不废弃；人在会话里回一句话、代理开工：回到在跑；再交 done：完成", async () => {
    const p = await newProject(stage.h, "q25");
    const run = await dispatchTask(stage, p, "下一步怎么走要人定 FAKE_BLOCKED FAKE_ASK");
    await waitReceipts(stage, run.sessionId, 1);
    gitCalls.length = 0;
    await stage.tick();
    const waiting = await taskRow(db(), run.taskId);
    expect(waiting?.status, dumpWarnings(stage.app)).toBe("waiting");
    expect(waiting?.reason).toContain("裁决");
    // 回执的序号是全库的一个序列（不是每个会话从 1 数）：对着回执表里那一份的序号。
    const blockedSeq = (await receiptSeqs(db(), run.sessionId))[0];
    expect(waiting?.receipt_seq).toBe(blockedSeq);
    // 触发等人的那份回执的序号也记在任务行上，接口上带着它（T-0043，审查 D-03）：页面按它只取这一份。
    expect(waiting?.waiting_receipt_seq).toBe(blockedSeq);
    expect(await apiTask(p, run.taskId)).toMatchObject({ waitingReceiptSeq: blockedSeq });
    expect(mergeCalls()).toBe(0);
    expect(await activeSandboxes(db(), p.projectId)).toBe(1);
    expect((await sandboxRowOf(db(), run.sandboxId))?.discarded_at).toBeNull();
    // 页面上要裁决的事来自那份回执的 asks（Q-57）：标题、不少于两个选项、键。
    const [receipt] = await receiptRowsOf(db(), run.sessionId);
    expect(receipt?.status).toBe("blocked");
    expect(receipt?.asks).toEqual([
      { key: "next", title: "下一步怎么走", options: ["按原计划继续", "换个思路重来"] },
    ]);
    expect((await queueEvents(db(), "queue.task.waiting", run.taskId))[0]?.payload).toEqual({
      taskId: run.taskId,
      projectId: p.projectId,
      sandboxId: run.sandboxId,
      cause: "blocked",
      receiptSeq: blockedSeq,
    });
    // 人回一句话：假助手照旧回声（报开始处理），下一拍任务回到在跑。
    const reply = await say(stage, p, run.sessionId, "按原计划继续");
    expect(reply.status).toBe(201);
    // 等代理在那句回话之后真的留下条目（报开始处理的证据）：只等「不在处理中」会赶在这一轮开始之前就成真。
    const replySeq = (reply.body as { entry: { seq: number } }).entry.seq;
    await waitAgentEntryAfter(stage, run.sandboxId, replySeq);
    await waitTurnEnds(stage, run.sandboxId);
    await stage.tick();
    const resumed = await taskRow(db(), run.taskId);
    expect(resumed?.status).toBe("running");
    expect(resumed?.reason).toBe("");
    // 回到在跑就清空：这一行不再是「等人」，页面不再列裁决（接口上读到的一样）。
    expect(resumed?.waiting_receipt_seq).toBeNull();
    expect(await apiTask(p, run.taskId)).toMatchObject({ waitingReceiptSeq: null });
    expect((await queueEvents(db(), "queue.task.resumed", run.taskId))[0]?.payload).toEqual({
      taskId: run.taskId,
      projectId: p.projectId,
      cause: "message",
      actorId: resumed?.created_by_id,
    });
    // 它再交 done（这次带提交）：照 Q-24 收尾。
    expect((await say(stage, p, run.sessionId, "做完了 FAKE_COMMIT FAKE_ASK")).status).toBe(201);
    await waitReceipts(stage, run.sessionId, 2);
    await stage.tick();
    const done = await taskRow(db(), run.taskId);
    expect(done?.status, dumpWarnings(stage.app)).toBe("done");
    expect(done?.merge_commit).toBe(await bareMain(stage.h, p.projectId));
  }, 120_000);

  it("受阻进等人、人回了话之后沙盒被人废弃：再等人是因为沙盒没了，任务行和接口上都不再带着那份回执（审查 D-03）", async () => {
    const p = await newProject(stage.h, "q25stale");
    const run = await dispatchTask(stage, p, "裁决过一次又会丢了沙盒的活 FAKE_BLOCKED FAKE_ASK");
    await waitReceipts(stage, run.sessionId, 1);
    await stage.tick();
    const blockedSeq = (await receiptSeqs(db(), run.sessionId))[0];
    expect((await taskRow(db(), run.taskId))?.waiting_receipt_seq).toBe(blockedSeq);
    // 人回一句话、代理开工：回到在跑，序号清空。
    const reply = await say(stage, p, run.sessionId, "按原计划继续");
    expect(reply.status).toBe(201);
    const replySeq = (reply.body as { entry: { seq: number } }).entry.seq;
    await waitAgentEntryAfter(stage, run.sandboxId, replySeq);
    await waitTurnEnds(stage, run.sandboxId);
    await stage.tick();
    expect((await taskRow(db(), run.taskId))?.waiting_receipt_seq).toBeNull();
    // 人在会话页废弃这个沙盒（没有提交也没有改动，不用强制）：下一拍任务再等人，原因写的是沙盒被废弃。
    expect((await discardSandbox(stage.h, p, run.sandboxId)).status).toBe(200);
    await stage.tick();
    const again = await taskRow(db(), run.taskId);
    expect(again?.status, dumpWarnings(stage.app)).toBe("waiting");
    expect(again?.reason).toContain("已经被废弃");
    expect(again?.waiting_receipt_seq).toBeNull();
    expect(await apiTask(p, run.taskId)).toMatchObject({ waitingReceiptSeq: null });
    // 两次转等人：第一次带那份回执的序号，第二次不带。
    const waits = await queueEvents(db(), "queue.task.waiting", run.taskId);
    expect(waits.map((event) => event.payload.cause)).toEqual(["blocked", "stopped"]);
    expect(waits[0]?.payload).toMatchObject({ receiptSeq: blockedSeq });
    expect(waits[1]?.payload).not.toHaveProperty("receiptSeq");
    // 收尾：取消等人的，下一拍记处置完毕（沙盒已经废弃，不用队列动手）。
    expect((await act(stage.app.app, p.cookie, p.projectId, run.taskId, "cancel")).status).toBe(
      200,
    );
    await stage.tick();
    expect((await taskRow(db(), run.taskId))?.disposed_at).not.toBeNull();
  }, 120_000);
});

describe("代理报失败（Q-26）", () => {
  it("提交一次并交 failed：任务失败，事件是 queue.task.failed，沙盒仍在清单里；只交 failed 不提交：沙盒被废弃", async () => {
    const p = await newProject(stage.h, "q26");
    const withCommit = await dispatchTask(stage, p, "做了但是失败了 FAKE_COMMIT FAKE_FAILED");
    await waitReceipts(stage, withCommit.sessionId, 1);
    await stage.tick();
    const failed = await taskRow(db(), withCommit.taskId);
    expect(failed?.status, dumpWarnings(stage.app)).toBe("failed");
    expect(failed?.reason).toBe("代理报告失败");
    const failedSeq = (await receiptSeqs(db(), withCommit.sessionId))[0];
    expect(failed?.receipt_seq).toBe(failedSeq);
    expect((await sandboxList(stage, p)).some((box) => box.id === withCommit.sandboxId)).toBe(true);
    expect((await queueEvents(db(), "queue.task.failed", withCommit.taskId))[0]?.payload).toEqual({
      taskId: withCommit.taskId,
      projectId: p.projectId,
      sandboxId: withCommit.sandboxId,
      cause: "reported",
      receiptSeq: failedSeq,
    });
    const bare = await dispatchTask(stage, p, "什么都没留下就失败了 FAKE_FAILED");
    await waitReceipts(stage, bare.sessionId, 1);
    await stage.tick();
    expect((await taskRow(db(), bare.taskId))?.status).toBe("failed");
    expect((await sandboxRowOf(db(), bare.sandboxId))?.discarded_at).not.toBeNull();
    expect((await sandboxList(stage, p)).some((box) => box.id === bare.sandboxId)).toBe(false);
  }, 120_000);
});
