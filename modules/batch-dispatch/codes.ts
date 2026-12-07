/**
 * 多工程批量派单模块专属错误码与人话常量（规格 BD-05、BD-07、BD-08，设计 D3，2026-12-07）。
 * 专属码仅 batch_dispatch_text_blocked（422）；其余复用全仓 invalid_request、not_found、internal_error。
 */

export const batchDispatchErrorCodes = {
  textBlocked: "batch_dispatch_text_blocked",
} as const;

export type BatchDispatchErrorCode =
  (typeof batchDispatchErrorCodes)[keyof typeof batchDispatchErrorCodes];

/** 响应体与逐项结果的人话文案：不存在与不可见逐字同形（BD-05），单工程异常不泄底层原因（BD-07）。 */
export const BATCH_DISPATCH_MESSAGES = {
  notFound: "没有这个工程",
  textBlocked: "安检拦下了这段任务说明：疑似向外传凭据",
  invalidItem: "任务参数不合法",
  failedItem: "该工程入队失败，请稍后重试或带请求号联系管理员",
} as const;
