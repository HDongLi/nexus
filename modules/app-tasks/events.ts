import { prioritySchema } from "@nexus/queue";
import { z } from "zod";
import { dailyLimitSchema, rateLimitPerMinuteSchema } from "./schemas.ts";

/**
 * 托管应用任务投递模块 5 类 EventLog 事件定义（AT-17，设计 P4，2026-12-07）。
 * 所有事件 source = "app-tasks"，payload 均为 z.strictObject，发出前经 parseEventPayload 严格校验，
 * 杜绝 secret、tokenHash、任务正文 text 或服务器路径混入事件表。
 */

export const TOKEN_CREATED = "app-tasks.token.created" as const;
export const TOKEN_UPDATED = "app-tasks.token.updated" as const;
export const TOKEN_ROTATED = "app-tasks.token.rotated" as const;
export const TOKEN_REVOKED = "app-tasks.token.revoked" as const;
export const TASK_SUBMITTED = "app-tasks.task.submitted" as const;

export const APP_TASKS_EVENT_NAMES = [
  TOKEN_CREATED,
  TOKEN_UPDATED,
  TOKEN_ROTATED,
  TOKEN_REVOKED,
  TASK_SUBMITTED,
] as const;

export type AppTasksEventName = (typeof APP_TASKS_EVENT_NAMES)[number];

const uuid = z.uuid();
const tokenPrefix = z.string().min(1).max(16);

export const tokenChangesSchema = z
  .strictObject({
    name: z.strictObject({ from: z.string().min(1), to: z.string().min(1) }).optional(),
    rateLimitPerMinute: z
      .strictObject({ from: rateLimitPerMinuteSchema, to: rateLimitPerMinuteSchema })
      .optional(),
    dailyLimit: z.strictObject({ from: dailyLimitSchema, to: dailyLimitSchema }).optional(),
  })
  .refine(
    (v) => v.name !== undefined || v.rateLimitPerMinute !== undefined || v.dailyLimit !== undefined,
    "changes 至少包含一项改动",
  );

export const tokenCreatedPayload = z.strictObject({
  tokenId: uuid,
  projectId: uuid,
  name: z.string().min(1),
  tokenPrefix,
  rateLimitPerMinute: rateLimitPerMinuteSchema,
  dailyLimit: dailyLimitSchema,
  actorId: uuid,
});

export const tokenUpdatedPayload = z.strictObject({
  tokenId: uuid,
  projectId: uuid,
  actorId: uuid,
  changes: tokenChangesSchema,
});

export const tokenRotatedPayload = z.strictObject({
  tokenId: uuid,
  projectId: uuid,
  tokenPrefix,
  actorId: uuid,
});

export const tokenRevokedPayload = z.strictObject({
  tokenId: uuid,
  projectId: uuid,
  name: z.string().min(1),
  tokenPrefix,
  actorId: uuid,
});

export const taskSubmittedPayload = z.strictObject({
  taskId: uuid,
  projectId: uuid,
  tokenId: uuid,
  priority: prioritySchema,
  dedupeKey: z.string(),
  inspectionRedacted: z.boolean(),
});

export const payloadSchemas: Record<AppTasksEventName, z.ZodType> = {
  [TOKEN_CREATED]: tokenCreatedPayload,
  [TOKEN_UPDATED]: tokenUpdatedPayload,
  [TOKEN_ROTATED]: tokenRotatedPayload,
  [TOKEN_REVOKED]: tokenRevokedPayload,
  [TASK_SUBMITTED]: taskSubmittedPayload,
};

/** 校验指定事件的 payload，不合规立刻抛出，防止敏感字段混入事件表。 */
export function parseEventPayload(type: AppTasksEventName, payload: unknown): unknown {
  const schema = payloadSchemas[type];
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    throw new Error(
      `事件 ${type} 的 payload 不合形状：${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  }
  return parsed.data;
}

export type TokenChanges = z.output<typeof tokenChangesSchema>;
