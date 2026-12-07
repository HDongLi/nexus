import {
  enqueueInspectionSchema,
  enqueueTaskRequest,
  prioritySchema,
  taskStatusSchema,
} from "@nexus/queue";
import { z } from "zod";

/**
 * 托管应用任务投递模块的严格 Zod 契约形状（AT-02、AT-05..AT-07、AT-12、AT-13，设计 P4，2026-12-07）。
 * 投递入参直接复用 @nexus/queue 出口的 enqueueTaskRequest，脱敏命中复用 enqueueInspectionSchema。
 */

export const TOKEN_NAME_MAX_CODEPOINTS = 64;
export const RATE_LIMIT_PER_MINUTE_MIN = 1;
export const RATE_LIMIT_PER_MINUTE_MAX = 1_000;
export const DAILY_LIMIT_MIN = 1;
export const DAILY_LIMIT_MAX = 10_000;
export const DEFAULT_RATE_LIMIT_PER_MINUTE = 10;
export const DEFAULT_DAILY_LIMIT = 100;

const uuid = z.uuid();
const datetime = z.iso.datetime();

/** Unicode 码点计数（同 sessions/queue 口径）。 */
export function codepointLength(value: string): number {
  return [...value].length;
}

/** 是否含 ASCII 控制字符（0x00..0x1f 与 0x7f，含 \u0000 空字符）。 */
export function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** 令牌名称：无控制字符（含 \u0000），去首尾空白后 1..64 码点。 */
export const tokenNameSchema = z
  .string()
  .refine((v) => !hasControlChar(v), "令牌名称不能含控制字符或空字符")
  .refine(
    (v) => {
      const len = codepointLength(v.trim());
      return len >= 1 && len <= TOKEN_NAME_MAX_CODEPOINTS;
    },
    `令牌名称要在 1 到 ${String(TOKEN_NAME_MAX_CODEPOINTS)} 个码点之间`,
  );

export const rateLimitPerMinuteSchema = z
  .number()
  .int()
  .min(RATE_LIMIT_PER_MINUTE_MIN)
  .max(RATE_LIMIT_PER_MINUTE_MAX)
  .nullable();

export const dailyLimitSchema = z
  .number()
  .int()
  .min(DAILY_LIMIT_MIN)
  .max(DAILY_LIMIT_MAX)
  .nullable();

export const tokenIdParam = z.strictObject({ tokenId: uuid });
export const listAppTaskTokensQuery = z.strictObject({ projectId: uuid.optional() });

/** AppTaskToken 恰好 11 键（AT-05、AT-06），绝不含 secret 与 tokenHash。 */
export const appTaskTokenSchema = z.strictObject({
  id: uuid,
  projectId: uuid,
  name: z.string(),
  tokenPrefix: z.string(),
  rateLimitPerMinute: rateLimitPerMinuteSchema,
  dailyLimit: dailyLimitSchema,
  usedToday: z.number().int().min(0),
  lastUsedAt: datetime.nullable(),
  createdById: uuid.nullable(),
  createdAt: datetime,
  updatedAt: datetime,
});

export const createAppTaskTokenRequest = z.strictObject({
  projectId: uuid,
  name: tokenNameSchema,
  rateLimitPerMinute: rateLimitPerMinuteSchema.optional(),
  dailyLimit: dailyLimitSchema.optional(),
});

export const updateAppTaskTokenRequest = z
  .strictObject({
    name: tokenNameSchema.optional(),
    rateLimitPerMinute: rateLimitPerMinuteSchema.optional(),
    dailyLimit: dailyLimitSchema.optional(),
  })
  .refine(
    (v) => v.name !== undefined || v.rateLimitPerMinute !== undefined || v.dailyLimit !== undefined,
    "至少提供一个要修改的字段",
  );

export const listAppTaskTokensResponse = z.strictObject({
  tokens: z.array(appTaskTokenSchema),
});

export const singleAppTaskTokenResponse = z.strictObject({
  token: appTaskTokenSchema,
});

/** 仅签发 201 与轮换 200 返回：明文 secret 只出现这一次（AT-05、AT-07）。 */
export const issuedAppTaskTokenResponse = z.strictObject({
  token: appTaskTokenSchema,
  secret: z.string().min(1),
});

export const okResponse = z.strictObject({ ok: z.literal(true) });

/** 投递请求体严格复用队列 enqueueTaskRequest（含 text/dedupeKey 码点与 \u0000 校验、strictObject）。 */
export const submitAppTaskRequest = enqueueTaskRequest;

/** 最小 6 键投递回执：不回显 text/createdById/reason/sandboxId，防止 dedupeKey 碰撞泄密（AT-13）。 */
export const appTaskReceiptSchema = z.strictObject({
  id: uuid,
  projectId: uuid,
  status: taskStatusSchema,
  priority: prioritySchema,
  dedupeKey: z.string(),
  createdAt: datetime,
});

export const submitAppTaskResponse = z.strictObject({
  task: appTaskReceiptSchema,
  deduplicated: z.boolean(),
  inspection: enqueueInspectionSchema.optional(),
});

export type AppTaskTokenShape = z.output<typeof appTaskTokenSchema>;
export type CreateAppTaskTokenInput = z.output<typeof createAppTaskTokenRequest>;
export type UpdateAppTaskTokenPatch = z.output<typeof updateAppTaskTokenRequest>;
export type AppTaskReceiptShape = z.output<typeof appTaskReceiptSchema>;
export type SubmitAppTaskInput = z.output<typeof submitAppTaskRequest>;
export type SubmitAppTaskResponseShape = z.output<typeof submitAppTaskResponse>;
