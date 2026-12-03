import { z } from "zod";

/**
 * 意见模块发出的八个事件（规格 FB-35 的事件表，2026-12-03 第 8 片前半）。名字全是三段，现有 eventName 放行；
 * source 都是 feedback，subject 一律是意见编号。payload 全是 strictObject：发出去之前先过形状（shared.ts 的上下文），
 * 多一个键当场抛——FB-36、Q-54 同一道闸：正文、留言、答复、内部备注、服务器路径一个字进不去。
 *
 * 由人触发的六个带 actorId（操作者的账号编号）和该请求的 traceId（等于响应头的请求号）；
 * 平台写的两个（completed、returned）两样都不带——不是空串，是不出现这个键。
 * 点赞不发事件（FB-12、FB-38）。
 */

export const ITEM_CREATED = "feedback.item.created" as const;
export const ITEM_ACCEPTED = "feedback.item.accepted" as const;
export const ITEM_REJECTED = "feedback.item.rejected" as const;
export const ITEM_QUESTIONED = "feedback.item.questioned" as const;
export const ITEM_REPLIED = "feedback.item.replied" as const;
export const ITEM_COMPLETED = "feedback.item.completed" as const;
export const ITEM_RETURNED = "feedback.item.returned" as const;
export const ITEM_NOTED = "feedback.item.noted" as const;

const id = z.string().uuid();
const type = z.enum(["bug", "idea", "question"]);
/** 合并提交：没有是空串，有就是 git 的四十位小写十六进制。 */
const mergeCommit = z.union([z.literal(""), z.string().regex(/^[0-9a-f]{40}$/)]);

/** 回到待分拣的原因：失败、已取消；missing 只在对账里出现（队列里找不到这条任务，2026-12-03 裁决 3）。 */
export const returnCauseSchema = z.enum(["failed", "canceled", "missing"]);
export type ReturnCause = z.output<typeof returnCauseSchema>;

export const itemCreatedPayload = z.strictObject({
  itemId: id,
  projectId: id,
  type,
  actorId: id,
});

export const itemAcceptedPayload = z.strictObject({
  itemId: id,
  projectId: id,
  taskId: id,
  actorId: id,
});

export const itemRejectedPayload = z.strictObject({
  itemId: id,
  projectId: id,
  actorId: id,
});

export const itemQuestionedPayload = z.strictObject({
  itemId: id,
  projectId: id,
  actorId: id,
});

/** 提交人追加留言：重开（追问中、完结、已驳回回到待分拣）和不重开的都发。 */
export const itemRepliedPayload = z.strictObject({
  itemId: id,
  projectId: id,
  reopened: z.boolean(),
  actorId: id,
});

/** 任务完成，意见置完结。平台写的，不带 actorId、traceId。 */
export const itemCompletedPayload = z.strictObject({
  itemId: id,
  projectId: id,
  taskId: id,
  mergeCommit,
});

/** 任务失败或已取消，意见回到待分拣；对账时找不到任务也是它。平台写的。 */
export const itemReturnedPayload = z.strictObject({
  itemId: id,
  projectId: id,
  taskId: id,
  cause: returnCauseSchema,
});

/** 内部备注：照规格的表，不带工程。 */
export const itemNotedPayload = z.strictObject({
  itemId: id,
  actorId: id,
});

/** 事件类型到 payload 形状的登记。shared.ts 的 emit 按它查，多一个键当场抛。 */
export const payloadSchemas: Record<string, z.ZodType> = {
  [ITEM_CREATED]: itemCreatedPayload,
  [ITEM_ACCEPTED]: itemAcceptedPayload,
  [ITEM_REJECTED]: itemRejectedPayload,
  [ITEM_QUESTIONED]: itemQuestionedPayload,
  [ITEM_REPLIED]: itemRepliedPayload,
  [ITEM_COMPLETED]: itemCompletedPayload,
  [ITEM_RETURNED]: itemReturnedPayload,
  [ITEM_NOTED]: itemNotedPayload,
};

/** 八个名字，给契约形状的单元测试数一遍用。 */
export const feedbackEventNames = [
  ITEM_CREATED,
  ITEM_ACCEPTED,
  ITEM_REJECTED,
  ITEM_QUESTIONED,
  ITEM_REPLIED,
  ITEM_COMPLETED,
  ITEM_RETURNED,
  ITEM_NOTED,
] as const;
