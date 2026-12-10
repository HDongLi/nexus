/**
 * 意见这件事会回的四个失败码（规格的错误码表，2026-12-03 第 8 片前半，T-0093）。
 * 模块的处理函数从这里拿，免得同一个码在两处各写一份字面量、日后改漏一处。
 * `invalid_request`、`not_found`、`internal_error`、`auth_required`、`auth_forbidden` 是全平台已有的，不在这张表里；
 * 这一片回失败只用这四个加那五个（规格 FB-04）。命名照队列、发布的 `<模块>_<情形>`。
 */
export const feedbackErrorCodes = {
  /** 对一条不是待分拣的意见接受、驳回、追问（409，规格 FB-17）。 */
  notPending: "feedback_not_pending",
  /** 提交人在已进队列的意见下追加留言（409，规格 FB-14）。 */
  itemQueued: "feedback_item_queued",
  /** 同一账号 60 秒内的第二条提交或留言（429，规格 FB-09）；details 带 retryAfterSeconds。 */
  rateLimited: "feedback_rate_limited",
  /** 接受时任务文本被检查件拦下（422，规格 FB-18、Q-10）；details 带 hits。 */
  textBlocked: "feedback_text_blocked",
  /** 启用跨面桥的生产节点禁止在本地执行分拣写动作（409，2026-12-10 T-0117 设计 2B §4.3）。 */
  managedOnDev: "feedback_managed_on_dev",
} as const;
