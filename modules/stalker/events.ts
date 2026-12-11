import {
  stalkerBallKindSchema,
  stalkerDirectionSchema,
  stalkerMatrixStateSchema,
  stalkerStatusSchema,
} from "@nexus/stalker";
import { z } from "zod";

/**
 * 在途任务球权计分牌发出的两类事件（2026-12-10 T-0120，设计 3A §3.3）：
 * source 固定为 "stalker"，游标消费者遇到 event.source === "stalker" 自动跳过防自激循环；
 * payload 全部采用 z.strictObject，发事件前强制校验形状。
 */

export const ITEM_STEPPED = "stalker.item.stepped" as const;
export const ITEM_OVERDUE = "stalker.item.overdue" as const;

const id = z.string().uuid();
const datetime = z.iso.datetime();

export const itemSteppedPayload = z.strictObject({
  itemId: id,
  correlationKey: z.string().min(1),
  projectId: id.nullable(),
  fromState: stalkerMatrixStateSchema.nullable(),
  toState: stalkerMatrixStateSchema,
  direction: stalkerDirectionSchema,
  status: stalkerStatusSchema,
  ballKind: stalkerBallKindSchema,
  queryStreak: z.number().int().min(0).max(2),
  hopCount: z.number().int().min(0).max(5),
  deadlineAt: datetime.nullable(),
  isTerminal: z.boolean(),
  triggerEventId: z.number().int().min(1).nullable(),
});

export const itemOverduePayload = z.strictObject({
  itemId: id,
  correlationKey: z.string().min(1),
  projectId: id.nullable(),
  fromState: stalkerMatrixStateSchema,
  ballKind: stalkerBallKindSchema,
  deadlineAt: datetime,
  breachedAt: datetime,
  overdueMs: z.number().int().min(0),
});

export const payloadSchemas: Record<string, z.ZodType> = {
  [ITEM_STEPPED]: itemSteppedPayload,
  [ITEM_OVERDUE]: itemOverduePayload,
};

export const stalkerEventNames = [ITEM_STEPPED, ITEM_OVERDUE] as const;

export type ItemSteppedPayload = z.output<typeof itemSteppedPayload>;
export type ItemOverduePayload = z.output<typeof itemOverduePayload>;
