import { dumpWarnings, type TestApp } from "./kit.ts";
import { WAITING_FOR_READY, snapshot, waitReceipts } from "./queue-dispatch.ts";
import { taskRow, type QueueStage, type QueueTaskRow } from "./queue-stage.ts";
import type { FeedbackStage } from "./feedback-stage.ts";
import { triage } from "./feedback-stage.ts";

/**
 * 意见的收场用例里派发和收场的小抄（2026-12-03 T-0093；规格 FB-25 到 FB-29 的集成用例）。
 * 几个用例要换一个应用（换事实桩、换回调）：派发和收场的那一拍必须跑在**那个应用**的派发器上，
 * 所以这里的小抄都收一个 app，而不是主现场。等待一律「等到条件成立」，不睡固定时长。
 */

/** 主现场包成队列小抄要的形状：queue-dispatch 的几个函数只读库、读会话模块的快照，用主现场就行。 */
export function queueViewOf(stage: FeedbackStage): QueueStage {
  return {
    app: stage.app,
    h: stage.h,
    harnessDb: () => stage.db,
    clock: stage.clock,
    timers: stage.timers,
    tick: () => stage.tick(),
    fire: () => stage.fire(),
    stop: () => stage.stop(),
  };
}

/** 放掉挂着的叫醒（定时器是几个应用共用的假队列），等这个应用的派发器跑完它的那一拍。 */
export async function fireOn(stage: FeedbackStage, app: TestApp): Promise<void> {
  stage.timers.fire();
  await app.queue.dispatcher.whenIdle();
}

/** 等这个应用的派发器把这条任务派到在跑（拍内没等到就绪的，一拍一拍再派，同 queue-dispatch 的 waitTaskRunning）。 */
export async function waitRunningOn(
  stage: FeedbackStage,
  app: TestApp,
  taskId: string,
): Promise<QueueTaskRow> {
  const deadline = performance.now() + 30_000;
  for (;;) {
    const row = await taskRow(stage.db, taskId);
    if (row === undefined) throw new Error(`任务 ${taskId} 不在库里`);
    if (row.status === "running") return row;
    if (
      !(row.status === "queued" && row.reason === WAITING_FOR_READY) ||
      performance.now() > deadline
    ) {
      throw new Error(
        `等不到「任务在跑」：status=${row.status} reason=${JSON.stringify(row.reason)}；${dumpWarnings(app)}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    await app.queue.dispatcher.runTick();
  }
}

/** 接受之后把它派出去，等到在跑；回在跑的那一行、沙盒和会话。 */
export async function runAccepted(
  stage: FeedbackStage,
  app: TestApp,
  taskId: string,
): Promise<{ row: QueueTaskRow; sandboxId: string; sessionId: string }> {
  await fireOn(stage, app);
  const row = await waitRunningOn(stage, app, taskId);
  const snap = await snapshot(queueViewOf(stage), row.sandbox_id ?? "");
  if (snap === undefined) throw new Error("任务的沙盒读不出来");
  return { row, sandboxId: row.sandbox_id ?? "", sessionId: snap.sandbox.sessionId };
}

/** 等任务交回执，再让这个应用的派发器跑一拍收场。 */
export async function settleTick(
  stage: FeedbackStage,
  app: TestApp,
  sessionId: string,
): Promise<void> {
  await waitReceipts(queueViewOf(stage), sessionId, 1);
  await app.queue.dispatcher.runTick();
}

/** 主现场的管理员接受一条意见，回任务编号。 */
export async function acceptOf(
  stage: FeedbackStage,
  app: TestApp,
  id: string,
  text?: string,
): Promise<string> {
  const r = await triage(
    app.app,
    stage.admin.cookie,
    id,
    "accept",
    text === undefined ? undefined : { text },
  );
  if (r.status !== 200)
    throw new Error(`接受没有回 200：${String(r.status)} ${JSON.stringify(r.body)}`);
  return (r.body as { task: { id: string } }).task.id;
}
