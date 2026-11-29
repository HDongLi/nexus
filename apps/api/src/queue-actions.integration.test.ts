import type { DatabaseHandle, Db } from "@nexus/db";
import { RESUME_PROMPT } from "@nexus/queue";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activeSandboxes,
  dispatchTask,
  receiptSeqs,
  sandboxDir,
  sandboxList,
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
  queueEvents,
  stageQueue,
  statusOf,
  taskRow,
  type QueueStage,
} from "./testing/queue-stage.ts";
import { call, createTestDatabase, dumpWarnings } from "./testing/kit.ts";
import {
  sandboxRowOf,
  startReceiptBridge,
  taskAssistants,
  waitSettled,
  type ReceiptBridge,
} from "./testing/queue.ts";
import { projectRoots } from "./testing/projects.ts";
import {
  commitIn,
  discardSandbox,
  newProject,
  stopSession,
  type Project,
} from "./testing/sandboxes.ts";
import { capturingLauncher, entryRows, FAKE_ASSISTANT, SESSIONS } from "./testing/sessions.ts";

/**
 * 人工操作（规格 Q-14、Q-39 到 Q-42；Q-04 的六个错误码在这里打齐另外五个）：取消、置顶、继续、重试，
 * 收场之后什么都不再改。取消在跑的要点两下是页面的事（Q-58），这里打的是路由。
 * 2026-11-30（T-0043，审查 D-03）：「触发等人的回执序号」在人点继续、人工重试这两条路上清空，各一条用例。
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

/** 在这条任务的沙盒工作树里提交一笔（测试身份）。 */
async function commitInSandbox(run: { sandboxId: string }, p: Project): Promise<void> {
  await waitAgentEntryAfter(stage, run.sandboxId, 1);
  await waitTurnEnds(stage, run.sandboxId);
  await commitIn(
    sandboxDir(stage, p.projectId, (await viewOf(stage, p, run.sandboxId)).task),
    "沙盒里的一笔",
  );
}

/** 派一条、假助手提交并交 done、下一拍合入：一条已完成的任务。 */
async function doneTask(p: Project, text: string): Promise<string> {
  const run = await dispatchTask(stage, p, text);
  await waitReceipts(stage, run.sessionId, 1);
  await stage.tick();
  expect(await statusOf(db(), run.taskId), dumpWarnings(stage.app)).toBe("done");
  return run.taskId;
}

describe("收场之后（Q-14）", () => {
  it("对已完成的任务取消、置顶、继续、重试：各回 409（重试是 queue_not_retryable——失败和已取消的才重试得动）；任务行不变", async () => {
    const p = await newProject(stage.h, "q14");
    const taskId = await doneTask(p, "做完的活 FAKE_COMMIT FAKE_ASK");
    const before = await taskRow(db(), taskId);
    const expected: Record<string, string> = {
      cancel: "queue_task_closed",
      pin: "queue_task_closed",
      resume: "queue_task_closed",
      retry: "queue_not_retryable",
    };
    for (const verb of ["cancel", "pin", "resume", "retry"] as const) {
      const reply = await act(stage.app.app, p.cookie, p.projectId, taskId, verb);
      expect(reply.status, verb).toBe(409);
      expect(reply.error?.code, verb).toBe(expected[verb]);
    }
    expect(await taskRow(db(), taskId)).toEqual(before);
  }, 90_000);
});

describe("取消（Q-39）", () => {
  it("取消排队中的：已取消，跑三拍没有建沙盒；取消在跑的：会话 stopped、原因 person，任务已取消；沙盒有提交时还在，没有时被废弃", async () => {
    const p = await newProject(stage.h, "q39");
    // 排队中的：入队之后那一拍还没放出去就取消。
    const queuedId = enqueuedId(
      await enqueue(stage.app.app, p.cookie, p.projectId, { text: "排队里就被取消" }),
    );
    const canceled = await act(stage.app.app, p.cookie, p.projectId, queuedId, "cancel");
    expect(canceled.status).toBe(200);
    expect(canceled.body).toMatchObject({ task: { status: "canceled" } });
    await stage.fire();
    for (let i = 0; i < 2; i += 1) await stage.tick();
    expect(await activeSandboxes(db(), p.projectId)).toBe(0);
    expect((await taskRow(db(), queuedId))?.dispatch_started_at).toBeNull();
    const [event] = await queueEvents(db(), "queue.task.canceled", queuedId);
    expect(event?.payload).toMatchObject({
      taskId: queuedId,
      projectId: p.projectId,
      sandboxId: "",
      actorId: (await taskRow(db(), queuedId))?.created_by_id,
    });
    // 在跑的、没有提交：会话被停掉（原因是 person），任务已取消，下一拍沙盒被队列废弃。
    const bare = await dispatchTask(stage, p, "在跑的时候被取消");
    await waitAgentEntryAfter(stage, bare.sandboxId, 1);
    await waitTurnEnds(stage, bare.sandboxId);
    expect((await act(stage.app.app, p.cookie, p.projectId, bare.taskId, "cancel")).status).toBe(
      200,
    );
    const session = await db().execute(
      sql`select status, last_exit_reason from sessions where id = ${bare.sessionId}`,
    );
    expect((session.rows as Array<Record<string, unknown>>)[0]).toMatchObject({
      status: "stopped",
      last_exit_reason: "person",
    });
    expect(await statusOf(db(), bare.taskId)).toBe("canceled");
    await stage.tick();
    expect((await sandboxRowOf(db(), bare.sandboxId))?.discarded_at).not.toBeNull();
    // 在跑的、有提交：沙盒还在，任务上留着沙盒编号。
    const loaded = await dispatchTask(stage, p, "带着提交被取消");
    await commitInSandbox(loaded, p);
    expect((await act(stage.app.app, p.cookie, p.projectId, loaded.taskId, "cancel")).status).toBe(
      200,
    );
    await stage.tick();
    expect((await sandboxRowOf(db(), loaded.sandboxId))?.discarded_at).toBeNull();
    expect((await taskRow(db(), loaded.taskId))?.sandbox_id).toBe(loaded.sandboxId);
    // 取消已完成的：409。
    const finished = await doneTask(p, "做完的活 FAKE_ASK");
    const late = await act(stage.app.app, p.cookie, p.projectId, finished, "cancel");
    expect(late.status).toBe(409);
    expect(late.error?.code).toBe("queue_task_closed");
  }, 180_000);
});

describe("置顶（Q-40）", () => {
  it("两条都置顶：后置顶的先派；不改正文和优先级；对在跑的置顶 409 queue_not_queued；对已完成的 409 queue_task_closed", async () => {
    const p = await newProject(stage.h, "q40");
    const occupant = await dispatchTask(stage, p, "占着位的活");
    const first = enqueuedId(
      await enqueue(stage.app.app, p.cookie, p.projectId, { text: "先置顶的", priority: "low" }),
    );
    const second = enqueuedId(
      await enqueue(stage.app.app, p.cookie, p.projectId, { text: "后置顶的", priority: "low" }),
    );
    expect((await act(stage.app.app, p.cookie, p.projectId, first, "pin")).status).toBe(200);
    // 置顶的时刻要分出先后：拨一秒再置第二条。
    stage.clock.tick(1_000);
    expect((await act(stage.app.app, p.cookie, p.projectId, second, "pin")).status).toBe(200);
    expect(await taskRow(db(), second)).toMatchObject({
      text: "后置顶的",
      priority: "low",
      pinned_at: expect.any(String),
    });
    expect(Date.parse((await taskRow(db(), second))?.pinned_at ?? "")).toBeGreaterThan(
      Date.parse((await taskRow(db(), first))?.pinned_at ?? ""),
    );
    const [event] = await queueEvents(db(), "queue.task.pinned", second);
    expect(event?.payload).toMatchObject({ taskId: second, projectId: p.projectId });
    // 占位的收场，下一拍派的是后置顶的那条（拍内没等到代理就绪的，之后各拍才置在跑：等到在跑再断言）。
    await act(stage.app.app, p.cookie, p.projectId, occupant.taskId, "cancel");
    await stage.fire();
    await waitTaskRunning(stage, second);
    expect(await statusOf(db(), second), dumpWarnings(stage.app)).toBe("running");
    expect(await statusOf(db(), first)).toBe("queued");
    // 对在跑的、对已完成的。
    const running = await act(stage.app.app, p.cookie, p.projectId, second, "pin");
    expect(running.status).toBe(409);
    expect(running.error?.code).toBe("queue_not_queued");
    // 在跑的取消、排队的取消：位子空出来，再派一条让它做完。
    await act(stage.app.app, p.cookie, p.projectId, first, "cancel");
    await act(stage.app.app, p.cookie, p.projectId, second, "cancel");
    await stage.fire();
    const finished = await doneTask(p, "做完的活 FAKE_ASK");
    const closed = await act(stage.app.app, p.cookie, p.projectId, finished, "pin");
    expect(closed.status).toBe(409);
    expect(closed.error?.code).toBe("queue_task_closed");
  }, 180_000);
});

describe("继续（Q-41）", () => {
  it("等人（代理自己退出）的任务点继续：会话被拉起，收到的话开头是中断的说明、后面是任务说明，任务是在跑、reason 空；废弃它的沙盒后 409 queue_sandbox_gone；对在跑的 409 queue_not_waiting", async () => {
    // 会话可以点名一个处理到一半自己退出的助手（A-21）。
    const exiters = await stageQueue(database.db, stage.h.root, {
      apiBase: bridge.base,
      assistants: [
        ...taskAssistants(),
        {
          id: "exit",
          name: "半路退出的任务助手",
          command: [process.execPath, FAKE_ASSISTANT],
          env: { FAKE_MODE: "self_exit", FAKE_TASK_MODE: "1" },
        },
      ],
      sessions: { launcher: capturingLauncher(captured) },
    });
    try {
      const p = await newProject(exiters.h, "q41");
      const run = await dispatchTask(exiters, p, "做到一半会退出的活");
      await stopSession(exiters.h, p, run.sessionId);
      const started = await call(exiters.app.app, SESSIONS.start(p.projectId, run.sessionId), {
        method: "POST",
        cookie: p.cookie,
        body: { assistant: "exit" },
      });
      expect(started.status).toBe(200);
      const said = await call(exiters.app.app, SESSIONS.messages(p.projectId, run.sessionId), {
        method: "POST",
        cookie: p.cookie,
        body: { text: "接着做" },
      });
      expect(said.status).toBe(201);
      await waitSettled(database.db, run.sessionId, "exited");
      await exiters.tick();
      expect(await statusOf(database.db, run.taskId)).toBe("waiting");
      // 点继续。
      const resumed = await act(exiters.app.app, p.cookie, p.projectId, run.taskId, "resume");
      expect(resumed.status).toBe(200);
      expect(resumed.body).toMatchObject({ task: { status: "running", reason: "" } });
      const sent = (await entryRows(database.db, run.sessionId))
        .filter((entry) => entry.kind === "user")
        .at(-1);
      expect(sent?.text).toBe(`${RESUME_PROMPT}\n\n${run.row.text}`);
      expect(
        (await queueEvents(database.db, "queue.task.resumed", run.taskId))[0]?.payload,
      ).toMatchObject({
        cause: "resume",
        actorId: run.row.created_by_id,
      });
      // 那个助手收到话又退出：任务又回到等人；人在会话页废弃它的沙盒，再点继续是 409。
      await untilThat("又回到等人", async () => {
        await exiters.tick();
        return (await statusOf(database.db, run.taskId)) === "waiting";
      });
      expect((await discardSandbox(exiters.h, p, run.sandboxId, { force: true })).status).toBe(200);
      const gone = await act(exiters.app.app, p.cookie, p.projectId, run.taskId, "resume");
      expect(gone.status).toBe(409);
      expect(gone.error?.code).toBe("queue_sandbox_gone");
      // 对在跑的点继续。
      const busy = await dispatchTask(exiters, p, "正在做的活");
      const notWaiting = await act(exiters.app.app, p.cookie, p.projectId, busy.taskId, "resume");
      expect(notWaiting.status).toBe(409);
      expect(notWaiting.error?.code).toBe("queue_not_waiting");
    } finally {
      await exiters.stop();
    }
  }, 180_000);

  it("等人（受阻）的任务点继续：回到在跑，触发等人的回执序号清空；再受阻一次带的是新回执的序号（T-0043）", async () => {
    const p = await newProject(stage.h, "q41seq");
    const run = await dispatchTask(stage, p, "点继续之前要人裁决的活 FAKE_BLOCKED FAKE_ASK");
    await waitReceipts(stage, run.sessionId, 1);
    await stage.tick();
    const firstSeq = (await receiptSeqs(db(), run.sessionId))[0];
    expect((await taskRow(db(), run.taskId))?.waiting_receipt_seq).toBe(firstSeq);
    // 点继续：回的那一条和在库里的那一行都是「在跑、序号是空」。
    const resumed = await act(stage.app.app, p.cookie, p.projectId, run.taskId, "resume");
    expect(resumed.status).toBe(200);
    expect(resumed.body).toMatchObject({ task: { status: "running", waitingReceiptSeq: null } });
    expect((await taskRow(db(), run.taskId))?.waiting_receipt_seq).toBeNull();
    // 说明里带着暗号，继续把说明又发了一遍：假助手照办、再交一份受阻回执，任务再等人——带的是新回执的序号，不是上一份的。
    await untilThat("再次等人", async () => {
      await stage.tick();
      return (await statusOf(db(), run.taskId)) === "waiting";
    });
    const seqs = await receiptSeqs(db(), run.sessionId);
    const again = await taskRow(db(), run.taskId);
    expect(seqs).toHaveLength(2);
    expect(again?.waiting_receipt_seq).toBe(seqs[1]);
    expect(again?.waiting_receipt_seq).not.toBe(firstSeq);
    // 收尾：取消等人的，下一拍记处置完毕。
    expect((await act(stage.app.app, p.cookie, p.projectId, run.taskId, "cancel")).status).toBe(
      200,
    );
    await stage.tick();
    expect((await taskRow(db(), run.taskId))?.disposed_at).not.toBeNull();
  }, 120_000);
});

describe("重试（Q-42）", () => {
  it("重试失败的任务：回到排队，尝试次数 2，清掉沙盒编号和原因；说明、优先级、判重键不变；上一次留下的沙盒和新派的各一个；对在跑的重试 409；已取消的也能重试", async () => {
    const p = await newProject(stage.h, "q42");
    const run = await dispatchTask(stage, p, "失败了但留下了东西 FAKE_COMMIT FAKE_FAILED", {
      priority: "high",
      dedupeKey: "retry-1",
    });
    await waitReceipts(stage, run.sessionId, 1);
    await stage.tick();
    expect(await statusOf(db(), run.taskId)).toBe("failed");
    const retried = await act(stage.app.app, p.cookie, p.projectId, run.taskId, "retry");
    expect(retried.status).toBe(200);
    expect(retried.body).toMatchObject({
      task: {
        status: "queued",
        attempt: 2,
        sandboxId: "",
        reason: "",
        priority: "high",
        dedupeKey: "retry-1",
      },
    });
    expect(await taskRow(db(), run.taskId)).toMatchObject({
      text: run.row.text,
      dispatch_started_at: null,
      finished_at: null,
      disposed_at: expect.any(String),
    });
    const enqueued = await queueEvents(db(), "queue.task.enqueued", run.taskId);
    expect(enqueued.at(-1)?.payload).toMatchObject({ attempt: 2, actorId: run.row.created_by_id });
    await stage.fire();
    const row = await waitTaskRunning(stage, run.taskId);
    expect(row.status, dumpWarnings(stage.app)).toBe("running");
    const ids = (await sandboxList(stage, p)).map((box) => box.id).sort();
    expect(ids).toEqual([run.sandboxId, row.sandbox_id].sort());
    expect(
      (await queueEvents(db(), "queue.task.dispatched", run.taskId)).at(-1)?.payload,
    ).toMatchObject({ attempt: 2 });
    // 对在跑的重试：409。
    const busy = await act(stage.app.app, p.cookie, p.projectId, run.taskId, "retry");
    expect(busy.status).toBe(409);
    expect(busy.error?.code).toBe("queue_not_retryable");
    // 已取消的也能重试。
    expect((await act(stage.app.app, p.cookie, p.projectId, run.taskId, "cancel")).status).toBe(
      200,
    );
    const again = await act(stage.app.app, p.cookie, p.projectId, run.taskId, "retry");
    expect(again.body).toMatchObject({ task: { status: "queued", attempt: 3 } });
    await act(stage.app.app, p.cookie, p.projectId, run.taskId, "cancel");
  }, 180_000);

  it("人工重试清掉触发等人的回执序号（T-0043）：重试回的那一条、库里的那一行都是空", async () => {
    const p = await newProject(stage.h, "q42seq");
    const run = await dispatchTask(stage, p, "等过人、被取消、再重试的活 FAKE_BLOCKED FAKE_ASK");
    await waitReceipts(stage, run.sessionId, 1);
    await stage.tick();
    const firstSeq = (await receiptSeqs(db(), run.sessionId))[0];
    expect((await taskRow(db(), run.taskId))?.waiting_receipt_seq).toBe(firstSeq);
    expect((await act(stage.app.app, p.cookie, p.projectId, run.taskId, "cancel")).status).toBe(
      200,
    );
    // 取消之后这一列是什么 T-0043 没定、这里不断言：重试前把它写成非空，重试这一下清没清才看得出。
    await db().execute(
      sql`update queue_tasks set waiting_receipt_seq = 4242 where id = ${run.taskId}`,
    );
    expect((await taskRow(db(), run.taskId))?.waiting_receipt_seq).toBe(4242);
    const retried = await act(stage.app.app, p.cookie, p.projectId, run.taskId, "retry");
    expect(retried.status).toBe(200);
    expect(retried.body).toMatchObject({
      task: { status: "queued", attempt: 2, waitingReceiptSeq: null },
    });
    expect((await taskRow(db(), run.taskId))?.waiting_receipt_seq).toBeNull();
    // 收尾：重试叫醒的那一拍可能已经把它派出去（在跑的也取消得掉）；再跑一拍处置零提交的沙盒。
    await stage.fire();
    expect((await act(stage.app.app, p.cookie, p.projectId, run.taskId, "cancel")).status).toBe(
      200,
    );
    await stage.tick();
    expect(await statusOf(db(), run.taskId)).toBe("canceled");
  }, 120_000);
});
