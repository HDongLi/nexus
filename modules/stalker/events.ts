import {
  stalkerBallKindSchema,
  stalkerBreachKindSchema,
  stalkerDirectionSchema,
  stalkerExecutionStageSchema,
  stalkerMatrixStateSchema,
  stalkerStatusSchema,
  stalkerSubitemKindSchema,
} from "@nexus/stalker";
import { z } from "zod";

/**
 * 2026-12-12 T-0135：加子单开卷 stalker.item.opened 与子单全结唤醒父单 stalker.subitem.settled；
 * 子单首条步进沿用既有 stalker.item.stepped（设计里的「step.recorded」即此事件，不另起一个同义名）。
 *
 * 在途任务球权计分牌发出的事件（2026-12-10 T-0120，设计 3A §3.3）：
 * source 固定为 "stalker"，游标消费者遇到 event.source === "stalker" 自动跳过防自激循环；
 * payload 全部采用 z.strictObject，发事件前强制校验形状。
 */

export const ITEM_STEPPED = "stalker.item.stepped" as const;
export const ITEM_OVERDUE = "stalker.item.overdue" as const;
export const ITEM_OPENED = "stalker.item.opened" as const;
export const SUBITEM_SETTLED = "stalker.subitem.settled" as const;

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
  breachKind: stalkerBreachKindSchema,
  overdueMs: z.number().int().min(0),
});

export const itemOpenedPayload = z.strictObject({
  itemId: id,
  parentItemId: id,
  correlationKey: z.string().min(1),
  projectId: id.nullable(),
  kind: stalkerSubitemKindSchema,
  ballKind: stalkerBallKindSchema,
  deadlineAt: datetime.nullable(),
  actorId: id,
});

export const subitemSettledPayload = z.strictObject({
  parentItemId: id,
  settledChildItemId: id,
  totalSubitems: z.number().int().min(1),
  projectId: id.nullable(),
  parentState: stalkerMatrixStateSchema,
  restoredExecutionStage: stalkerExecutionStageSchema,
});

export const payloadSchemas: Record<string, z.ZodType> = {
  [ITEM_STEPPED]: itemSteppedPayload,
  [ITEM_OVERDUE]: itemOverduePayload,
  [ITEM_OPENED]: itemOpenedPayload,
  [SUBITEM_SETTLED]: subitemSettledPayload,
};

export const stalkerEventNames = [
  ITEM_STEPPED,
  ITEM_OVERDUE,
  ITEM_OPENED,
  SUBITEM_SETTLED,
] as const;

export type ItemSteppedPayload = z.output<typeof itemSteppedPayload>;
export type ItemOverduePayload = z.output<typeof itemOverduePayload>;
export type ItemOpenedPayload = z.output<typeof itemOpenedPayload>;
export type SubitemSettledPayload = z.output<typeof subitemSettledPayload>;
