import { prioritySchema } from "@nexus/queue";
import { z } from "zod";
import { inspectionHitSchema } from "./schemas.ts";

/**
 * 多工程批量派单模块 2 类 EventLog 事件定义（BD-10，设计 D3，2026-12-07）。
 * source 固定 "batch-dispatch"，payload 均为 z.strictObject，发出前经 parseEventPayload 严格校验，
 * 杜绝任务正文 text、服务器路径或凭据混入事件表。
 */

export const BATCH_SUBMITTED = "batch-dispatch.batch.submitted" as const;
export const BATCH_BLOCKED = "batch-dispatch.batch.blocked" as const;

export const BATCH_DISPATCH_EVENT_NAMES = [BATCH_SUBMITTED, BATCH_BLOCKED] as const;

export type BatchDispatchEventName = (typeof BATCH_DISPATCH_EVENT_NAMES)[number];

const uuid = z.uuid();

export const batchSubmittedPayload = z.strictObject({
  batchId: uuid,
  actorId: uuid,
  priority: prioritySchema,
  dedupeKey: z.string(),
  requestedCount: z.number().int().min(1),
  createdCount: z.number().int().min(0),
  deduplicatedCount: z.number().int().min(0),
  blockedCount: z.number().int().min(0),
  notFoundCount: z.number().int().min(0),
  failedCount: z.number().int().min(0),
  inspectionRedacted: z.boolean(),
});

export const batchBlockedPayload = z.strictObject({
  batchId: uuid,
  actorId: uuid,
  priority: prioritySchema,
  requestedCount: z.number().int().min(1),
  hits: z.array(inspectionHitSchema),
});

export const payloadSchemas: Record<BatchDispatchEventName, z.ZodType> = {
  [BATCH_SUBMITTED]: batchSubmittedPayload,
  [BATCH_BLOCKED]: batchBlockedPayload,
};

/** 校验指定事件的 payload，不合规立即抛出，防止正文或敏感字段混入事件表（BD-10）。 */
export function parseEventPayload(type: BatchDispatchEventName, payload: unknown): unknown {
  const schema = payloadSchemas[type];
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    throw new Error(
      `事件 ${type} 的 payload 不合形状：${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  }
  return parsed.data;
}

export type BatchSubmittedPayload = z.output<typeof batchSubmittedPayload>;
export type BatchBlockedPayload = z.output<typeof batchBlockedPayload>;
