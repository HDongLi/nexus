/**
 * 队列这件事会回的六个失败码（规格的错误码表，2026-11-29 第 5 片）。
 * 模块的处理函数从这里拿，免得同一个码在两处各写一份字面量、日后改漏一处。
 * `invalid_request`、`not_found`、`internal_error`、`auth_required` 是全平台已有的，不在这张表里；
 * 这一片回失败只用这六个加那四个（规格 Q-04）。
 */
export const queueErrorCodes = {
  /** 入队时检查件判了拦截（422，规格 Q-09）。 */
  textBlocked: "queue_text_blocked",
  /** 任务已经收场（完成、失败、已取消），不能取消、置顶、继续（409，规格 Q-14）。 */
  taskClosed: "queue_task_closed",
  /** 置顶：任务不在排队中（409，规格 Q-40）。 */
  notQueued: "queue_not_queued",
  /** 继续：任务不在等人（409，规格 Q-41）。 */
  notWaiting: "queue_not_waiting",
  /** 重试：任务既不是失败，也不是已取消（409，规格 Q-42）。 */
  notRetryable: "queue_not_retryable",
  /** 继续：任务的沙盒已经被废弃（409，规格 Q-41）。 */
  sandboxGone: "queue_sandbox_gone",
} as const;
