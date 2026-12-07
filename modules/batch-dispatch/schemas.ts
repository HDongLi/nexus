import {
  enqueueInspectionSchema,
  enqueueTaskRequest,
  prioritySchema,
  taskStatusSchema,
} from "@nexus/queue";
import { z } from "zod";
import { batchDispatchErrorCodes } from "./codes.ts";

/**
 * 多工程批量派单模块的严格 Zod v4 契约形状（BD-02、BD-04、BD-05..BD-09，设计 D3，2026-12-07）。
 * 文本与判重键的码点、U+0000 校验直接复用 @nexus/queue 出口（单一事实源），不在本模块抄第二份。
 */

export const BATCH_MAX_PROJECTS = 20;
export const BATCH_DISPATCH_SOURCE = "batch-dispatch";

const uuid = z.uuid();
const datetime = z.iso.datetime();

/**
 * 批量派单请求体（严格对象，BD-02）：
 * - projectIds：1..20 个不重复 UUID（按小写归一判重，与 Postgres UUID 大小写无关语义一致）；
 * - text / dedupeKey 直接复用 @nexus/queue 的码点与 U+0000 校验；
 * - priority 省略时用例层默认取 "low"（Q-11 裁决 6）。
 */
export const batchDispatchRequest = z.strictObject({
  projectIds: z
    .array(uuid)
    .min(1, "至少选择一个目标工程")
    .max(BATCH_MAX_PROJECTS, `单次最多同时派发 ${String(BATCH_MAX_PROJECTS)} 个工程`)
    .refine(
      (ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length,
      "目标工程编号不能重复",
    ),
  text: enqueueTaskRequest.shape.text,
  priority: prioritySchema.optional(),
  dedupeKey: enqueueTaskRequest.shape.dedupeKey,
});

/** 7 键紧凑任务回执：避免在 20 条结果中重复回显最长 20,000 码点的 text 正文（BD-04）。 */
export const batchTaskSummarySchema = z.strictObject({
  id: uuid,
  projectId: uuid,
  status: taskStatusSchema,
  priority: prioritySchema,
  source: z.string(),
  dedupeKey: z.string(),
  createdAt: datetime,
});

export const inspectionHitSchema = z.strictObject({
  type: z.string().min(1),
  count: z.number().int().min(1),
});

export const batchDispatchItemSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    projectId: uuid,
    outcome: z.literal("created"),
    task: batchTaskSummarySchema,
    inspection: enqueueInspectionSchema.optional(),
  }),
  z.strictObject({
    projectId: uuid,
    outcome: z.literal("deduplicated"),
    task: batchTaskSummarySchema,
  }),
  z.strictObject({
    projectId: uuid,
    outcome: z.literal("not_found"),
    code: z.literal("not_found"),
    message: z.string().min(1),
  }),
  z.strictObject({
    projectId: uuid,
    outcome: z.literal("blocked"),
    code: z.literal(batchDispatchErrorCodes.textBlocked),
    message: z.string().min(1),
    hits: z.array(inspectionHitSchema),
  }),
  z.strictObject({
    projectId: uuid,
    outcome: z.literal("failed"),
    code: z.enum(["invalid_request", "internal_error"]),
    message: z.string().min(1),
  }),
]);

export const batchDispatchSummarySchema = z.strictObject({
  requested: z.number().int().min(1),
  created: z.number().int().min(0),
  deduplicated: z.number().int().min(0),
  blocked: z.number().int().min(0),
  notFound: z.number().int().min(0),
  failed: z.number().int().min(0),
});

export const batchDispatchResponse = z.strictObject({
  batchId: uuid,
  priority: prioritySchema,
  dedupeKey: z.string(),
  summary: batchDispatchSummarySchema,
  results: z.array(batchDispatchItemSchema),
});

export type BatchDispatchInput = z.output<typeof batchDispatchRequest>;
export type BatchTaskSummaryShape = z.output<typeof batchTaskSummarySchema>;
export type InspectionHitShape = z.output<typeof inspectionHitSchema>;
export type BatchDispatchItemShape = z.output<typeof batchDispatchItemSchema>;
export type BatchDispatchSummaryShape = z.output<typeof batchDispatchSummarySchema>;
export type BatchDispatchResponseShape = z.output<typeof batchDispatchResponse>;
