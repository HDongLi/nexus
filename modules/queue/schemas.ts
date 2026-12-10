import { codepoints } from "@nexus/sessions";
import { z } from "zod";

/**
 * 队列模块的契约形状与规则（设计 05「契约」）。这个文件只依赖 zod 和会话模块出口的码点数法：
 * 路由声明、契约测试、用例校验三方共用同一套式子和上限，不抄第二遍（同会话模块的做法）。
 * 环境变量零新增：上限都是模块常量（设计 05「配置」）。
 */

/** 任务说明 1 到 20000 个码点，去掉首尾空白后算（规格 Q-08；上限同 A-29）。 */
export const TASK_TEXT_MAX_CODEPOINTS = 20_000;
/** 判重键 1 到 128 个码点（规格 Q-12）。 */
export const DEDUPE_MAX_CODEPOINTS = 128;
/** 平台内入队的来源是模块名：小写字母、数字、短横线，不许自称 api（规格 Q-10）。 */
export const SOURCE_PATTERN = /^[a-z][a-z0-9-]*$/;
export const API_SOURCE = "api";

const uuid = z.string().uuid();
const datetime = z.iso.datetime();

export const prioritySchema = z.enum(["low", "normal", "high"]);
export type Priority = z.output<typeof prioritySchema>;

export const taskStatusSchema = z.enum([
  "queued",
  "running",
  "waiting",
  "done",
  "failed",
  "canceled",
]);
export type TaskStatus = z.output<typeof taskStatusSchema>;

/**
 * Task 恰好十七个键（规格「路由与总则」），严格对象。
 * 接口上的记法同会话模块（设计 05「契约」）：账号编号没有是 null、时间没有是 null；字符串没有是空串。
 * 2026-11-30（T-0043，审查 D-03）加 waitingReceiptSeq：触发等人的那份回执的序号，因别的原因等人的、
 * 回到在跑的是 null——页面按它只取那一份回执，不再猜「这个沙盒最新的一份受阻回执」。
 */
export const taskSchema = z.strictObject({
  id: uuid,
  projectId: uuid,
  text: z.string(),
  priority: prioritySchema,
  pinnedAt: datetime.nullable(),
  status: taskStatusSchema,
  /** 给人看的一句话，没有就是空串。文案不固定。 */
  reason: z.string(),
  createdById: uuid.nullable(),
  source: z.string(),
  dedupeKey: z.string(),
  attempt: z.number().int().min(1),
  sandboxId: z.string(),
  mergeCommit: z.string(),
  createdAt: datetime,
  dispatchedAt: datetime.nullable(),
  finishedAt: datetime.nullable(),
  /** 触发等人的那份回执的序号；没有（不是等人、或因别的原因等人）是 null。同事件 payload 里的 receiptSeq：从 1 起。 */
  waitingReceiptSeq: z.number().int().min(1).nullable(),
  /** 关联的同工程讨论会话编号（2026-12-10 T-0113 §4，运行时 toTask 恒回 row.sourceSessionId）。 */
  sourceSessionId: uuid.nullable().optional(),
});

/** 脱敏的命中（规格 Q-09）：形状同会话模块发消息那条的 hits，只在脱敏时带。 */
export const enqueueInspectionSchema = z.strictObject({
  hits: z.array(z.strictObject({ type: z.string().min(1), count: z.number().int().min(1) })),
});

/**
 * 入队的请求体是严格对象（规格 Q-02）：多一个键（source、status、createdById……）一律 400——
 * 谁入的、从哪来的、现在什么状态，由平台记，不由请求自报。
 * text 原样收，去首尾空白是用例的事（两扇门共用同一条规矩）；这里只按去掉首尾空白后的长度把关，
 * 并拦下 U+0000 空字符（Postgres text 列拒收空字符，拦成 400 不炸 500；2026-12-06 review-11-feedback D-03）。
 */
export const enqueueTaskRequest = z.strictObject({
  text: z
    .string()
    .refine((text) => !hasNul(text), "任务说明不能含空字符")
    .refine((text) => trimmedLength(text) >= 1, "任务说明不能是空的")
    .refine(
      (text) => trimmedLength(text) <= TASK_TEXT_MAX_CODEPOINTS,
      `任务说明最多 ${String(TASK_TEXT_MAX_CODEPOINTS)} 个码点`,
    ),
  priority: prioritySchema.optional(),
  dedupeKey: z
    .string()
    .refine((key) => !hasNul(key), "判重键不能含空字符")
    .refine(
      (key) => codepoints(key) >= 1 && codepoints(key) <= DEDUPE_MAX_CODEPOINTS,
      `判重键要在 1 到 ${String(DEDUPE_MAX_CODEPOINTS)} 个码点之间`,
    )
    .optional(),
  sourceSessionId: uuid.optional(),
});

/** 201 新建、200 判重命中，同一个形状：inspection 只在脱敏时带（编排者 2026-11-29 改判）。 */
export const enqueueTaskResponse = z.strictObject({
  task: taskSchema,
  inspection: enqueueInspectionSchema.optional(),
});

export const singleTaskSchema = z.strictObject({ task: taskSchema });
export const taskListSchema = z.strictObject({ tasks: z.array(taskSchema) });

/** 路径参数都是编号，不是短名（规格「路由与总则」）。 */
export const projectParams = z.strictObject({ projectId: uuid });
export const taskParams = z.strictObject({ projectId: uuid, taskId: uuid });

/** 一段文本去掉首尾空白之后的码点数（规格 Q-08 的数法）。 */
export function trimmedLength(text: string): number {
  return codepoints(text.trim());
}

/** 文本是否包含 U+0000 空字符（Postgres text 列拒收空字符；2026-12-06 review-11-feedback D-03）。 */
export function hasNul(value: string): boolean {
  return value.includes("\u0000");
}
