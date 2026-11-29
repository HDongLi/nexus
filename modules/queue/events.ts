import { z } from "zod";

/**
 * 队列模块发出的八个事件（规格 Q-53 的事件表，2026-11-29 第 5 片）。名字全是三段，现有 eventName 放行；
 * source 都是 queue，subject 一律是任务编号。payload 全是 strictObject：发出去之前先过形状
 * （shared.ts 的上下文），多一个键当场抛——Q-54（不带任务说明、回执正文、路径、凭据）靠这道闸保住。
 *
 * 由人触发的带 actorId 和该请求的 traceId；派发器发的两样都不带（规格「事件」一节）。
 * 字符串没有是空串（同接口上 Task 的记法）：沙盒编号在没有沙盒的场景（取消排队中的、没建出沙盒就失败的）是 ""。
 */

export const TASK_ENQUEUED = "queue.task.enqueued" as const;
export const TASK_DISPATCHED = "queue.task.dispatched" as const;
export const TASK_PINNED = "queue.task.pinned" as const;
export const TASK_WAITING = "queue.task.waiting" as const;
export const TASK_RESUMED = "queue.task.resumed" as const;
export const TASK_DONE = "queue.task.done" as const;
export const TASK_FAILED = "queue.task.failed" as const;
export const TASK_CANCELED = "queue.task.canceled" as const;

const id = z.string().uuid();
/** 沙盒编号，或者空串（还没有沙盒）。 */
const sandboxId = z.union([id, z.literal("")]);
const priority = z.enum(["low", "normal", "high"]);

/** 入队。重试也发它：attempt 大于 1 并带 actorId；平台自己入队的不带 actorId。 */
export const taskEnqueuedPayload = z.strictObject({
  taskId: id,
  projectId: id,
  priority,
  attempt: z.number().int().min(1),
  source: z.string().min(1),
  dedupeKey: z.string(),
  actorId: id.optional(),
});

/** 任务说明交给了沙盒的会话，任务置在跑。派发器发，不带 actorId。 */
export const taskDispatchedPayload = z.strictObject({
  taskId: id,
  projectId: id,
  sandboxId,
  attempt: z.number().int().min(1),
});

export const taskPinnedPayload = z.strictObject({
  taskId: id,
  projectId: id,
  actorId: id,
});

/** 转给人。cause 六者之一；receiptSeq 有回执才带。 */
export const taskWaitingPayload = z.strictObject({
  taskId: id,
  projectId: id,
  sandboxId,
  cause: z.enum(["blocked", "stalled", "exited", "stopped", "restart", "conflict"]),
  receiptSeq: z.number().int().min(1).optional(),
});

/** 回到在跑：resume 是人点的继续，message 是会话里回话（由派发器发现，actorId 是回话的人）。 */
export const taskResumedPayload = z.strictObject({
  taskId: id,
  projectId: id,
  cause: z.enum(["resume", "message"]),
  actorId: id,
});

/** 完成。mergeCommit 没有就是空串；人合的带合入的人（actorId），队列自己合的不带。 */
export const taskDonePayload = z.strictObject({
  taskId: id,
  projectId: id,
  sandboxId,
  outcome: z.enum(["merged", "no_changes", "merged_by_person"]),
  mergeCommit: z.string(),
  receiptSeq: z.number().int().min(1).optional(),
  actorId: id.optional(),
});

/** 失败：reported 是代理报失败，dispatch 是连续没有派成（后者可能根本没有沙盒）。 */
export const taskFailedPayload = z.strictObject({
  taskId: id,
  projectId: id,
  sandboxId,
  cause: z.enum(["reported", "dispatch"]),
  receiptSeq: z.number().int().min(1).optional(),
});

export const taskCanceledPayload = z.strictObject({
  taskId: id,
  projectId: id,
  sandboxId,
  actorId: id,
});

/** 事件类型到 payload 形状的登记。shared.ts 的 emit 按它查，多一个键当场抛。 */
export const payloadSchemas: Record<string, z.ZodType> = {
  [TASK_ENQUEUED]: taskEnqueuedPayload,
  [TASK_DISPATCHED]: taskDispatchedPayload,
  [TASK_PINNED]: taskPinnedPayload,
  [TASK_WAITING]: taskWaitingPayload,
  [TASK_RESUMED]: taskResumedPayload,
  [TASK_DONE]: taskDonePayload,
  [TASK_FAILED]: taskFailedPayload,
  [TASK_CANCELED]: taskCanceledPayload,
};

export type TaskEnqueuedPayload = z.output<typeof taskEnqueuedPayload>;
export type TaskDispatchedPayload = z.output<typeof taskDispatchedPayload>;
export type TaskPinnedPayload = z.output<typeof taskPinnedPayload>;
export type TaskWaitingPayload = z.output<typeof taskWaitingPayload>;
export type WaitingCause = TaskWaitingPayload["cause"];
export type TaskResumedPayload = z.output<typeof taskResumedPayload>;
export type TaskDonePayload = z.output<typeof taskDonePayload>;
export type DoneOutcome = TaskDonePayload["outcome"];
export type TaskFailedPayload = z.output<typeof taskFailedPayload>;
export type FailedCause = TaskFailedPayload["cause"];
export type TaskCanceledPayload = z.output<typeof taskCanceledPayload>;
