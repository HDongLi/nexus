import {
  stalkerActorDirectionSchema,
  stalkerBallHolderSchema,
  stalkerBallKindSchema,
  stalkerBreachKindSchema,
  stalkerDirectionSchema,
  stalkerExecutionStageSchema,
  stalkerMatrixStateSchema,
  stalkerResolutionSchema,
  stalkerStatusSchema,
  stalkerSubitemKindSchema,
  type StalkerBallKind,
  type StalkerBreachKind,
  type StalkerDirection,
  type StalkerExecutionStage,
  type StalkerGuardTuple,
  type StalkerMatrixState,
  type StalkerResolution,
  type StalkerStatus,
} from "@nexus/stalker";
import { z } from "zod";
import type { StalkerItemRow, StalkerStepRow } from "./schema.ts";

/**
 * 在途任务球权计分牌 HTTP 契约 Schema 与行转换纯函数（2026-12-10 T-0120，设计 3A §3.4）。
 * 只依赖 @nexus/stalker、zod 与表行类型，生成契约时零 I/O。
 * 2026-12-12 T-0135：追溯项视图暴露 executionStage / hasPledged / breachKind，新增子单派生契约。
 */

const uuid = z.string().uuid();
const datetime = z.iso.datetime();

function hasNul(value: string): boolean {
  return value.includes("\u0000");
}

const nonEmptyCleanText = (maxLen: number, label: string) =>
  z
    .string()
    .refine((s) => !hasNul(s), `${label}不能含空字符`)
    .refine((s) => s.trim().length >= 1, `${label}不能为空`)
    .max(maxLen);

const booleanQueryParam = z
  .union([z.boolean(), z.enum(["true", "false"])])
  .transform((val) => val === true || val === "true");

const limitQueryParam = z.coerce.number().int().min(1).max(100);

export const stalkerItemViewSchema = z.strictObject({
  id: uuid,
  correlationKey: z.string(),
  parentItemId: uuid.nullable(),
  sourceKind: z.string(),
  title: z.string(),
  projectId: uuid.nullable(),
  feedbackItemId: uuid.nullable(),
  taskId: uuid.nullable(),
  sandboxId: uuid.nullable(),
  sessionId: uuid.nullable(),
  submitterId: uuid.nullable(),
  hostNode: z.string().nullable(),
  matrixState: stalkerMatrixStateSchema,
  status: stalkerStatusSchema,
  resolution: stalkerResolutionSchema.nullable(),
  ballKind: stalkerBallKindSchema,
  ballTargetId: z.string().nullable(),
  ballLabel: z.string(),
  ballWith: stalkerBallHolderSchema,
  expectedNext: z.array(stalkerMatrixStateSchema),
  queryStreak: z.number().int().min(0).max(2),
  hopCount: z.number().int().min(0).max(5),
  maxHops: z.number().int().min(1).max(5),
  deadlineAt: datetime.nullable(),
  breachedAt: datetime.nullable(),
  isTerminal: z.boolean(),
  executionStage: stalkerExecutionStageSchema,
  hasPledged: z.boolean(),
  breachKind: stalkerBreachKindSchema.nullable(),
  createdAt: datetime,
  updatedAt: datetime,
});
export type StalkerItemView = z.output<typeof stalkerItemViewSchema>;

export const stalkerStepViewSchema = z.strictObject({
  id: z.number().int().min(1),
  itemId: uuid,
  projectId: uuid.nullable(),
  eventId: z.number().int().min(1).nullable(),
  fromState: stalkerMatrixStateSchema.nullable(),
  toState: stalkerMatrixStateSchema,
  direction: stalkerDirectionSchema,
  fromStatus: stalkerStatusSchema.nullable(),
  toStatus: stalkerStatusSchema,
  ballKind: stalkerBallKindSchema,
  ballLabel: z.string(),
  queryStreak: z.number().int().min(0).max(2),
  hopCount: z.number().int().min(0).max(5),
  summary: z.string(),
  actorId: uuid.nullable(),
  occurredAt: datetime,
});
export type StalkerStepView = z.output<typeof stalkerStepViewSchema>;

const markovStateAbsorptionSchema = z.strictObject({
  declareProbability: z.number().min(0).max(1),
  expiredProbability: z.number().min(0).max(1),
  observedSamples: z.number().int().min(0),
});

export const stalkerMarkovMetricsViewSchema = z.strictObject({
  computable: z.boolean(),
  reason: z.enum(["empty_samples", "singular_matrix"]).nullable(),
  sampleSize: z.number().int().min(0),
  fundamentalMatrix: z.array(z.array(z.number())).nullable(),
  expectedStepsByState: z
    .strictObject({
      opinion: z.number().min(0),
      query: z.number().min(0),
      request: z.number().min(0),
      directive: z.number().min(0),
      pledge: z.number().min(0),
      report: z.number().min(0),
    })
    .nullable(),
  absorptionByState: z
    .strictObject({
      opinion: markovStateAbsorptionSchema,
      query: markovStateAbsorptionSchema,
      request: markovStateAbsorptionSchema,
      directive: markovStateAbsorptionSchema,
      pledge: markovStateAbsorptionSchema,
      report: markovStateAbsorptionSchema,
    })
    .nullable(),
  transitionCounts8x8: z.array(z.array(z.number().int().min(0))),
});
export type StalkerMarkovMetricsView = z.output<typeof stalkerMarkovMetricsViewSchema>;

export const listMyBallQuery = z.strictObject({
  projectId: uuid.optional(),
  includeExpired: booleanQueryParam.optional(),
  limit: limitQueryParam.optional(),
});
export type ListMyBallQuery = z.output<typeof listMyBallQuery>;

export const listStalkerItemsQuery = z.strictObject({
  projectId: uuid.optional(),
  status: stalkerStatusSchema.optional(),
  activeOnly: booleanQueryParam.optional(),
  limit: limitQueryParam.optional(),
});
export type ListStalkerItemsQuery = z.output<typeof listStalkerItemsQuery>;

export const listOverdueQuery = z.strictObject({
  projectId: uuid.optional(),
  limit: limitQueryParam.optional(),
});
export type ListOverdueQuery = z.output<typeof listOverdueQuery>;

export const getMarkovMetricsQuery = z.strictObject({
  projectId: uuid.optional(),
});
export type GetMarkovMetricsQuery = z.output<typeof getMarkovMetricsQuery>;

export const stalkerItemIdParam = z.strictObject({ itemId: uuid });

export const recordStalkerStepRequest = z.strictObject({
  correlationKey: nonEmptyCleanText(160, "关联键"),
  title: nonEmptyCleanText(240, "标题").optional(),
  projectId: uuid.nullable().optional(),
  toState: stalkerMatrixStateSchema,
  direction: stalkerActorDirectionSchema,
  summary: nonEmptyCleanText(2000, "步进摘要"),
  ballWith: stalkerBallHolderSchema.optional(),
  deadlineAt: datetime.nullable().optional(),
  resolution: stalkerResolutionSchema.optional(),
  idempotencyKey: nonEmptyCleanText(160, "幂等键"),
});
export type RecordStalkerStepInput = z.output<typeof recordStalkerStepRequest>;

export const listMyBallResponse = z.strictObject({
  items: z.array(stalkerItemViewSchema),
  counts: z.strictObject({
    myBall: z.number().int().min(0),
    overdue: z.number().int().min(0),
  }),
});

export const listStalkerItemsResponse = z.strictObject({
  items: z.array(stalkerItemViewSchema),
});

export const listOverdueResponse = z.strictObject({
  items: z.array(stalkerItemViewSchema),
});

// 2026-12-12 T-0135：违约二分计数放顶层、与 metrics 并列，不动内层 stalkerMarkovMetricsViewSchema
// （前端夹具按内层形状写死，设计 §1.3 第 3 条②）。
export const getMarkovMetricsResponse = z.strictObject({
  metrics: stalkerMarkovMetricsViewSchema,
  unacceptedTimeoutCount: z.number().int().min(0),
  pledgeBreachCount: z.number().int().min(0),
});
export type GetMarkovMetricsResult = z.output<typeof getMarkovMetricsResponse>;

export const getStalkerItemResponse = z.strictObject({
  item: stalkerItemViewSchema,
  steps: z.array(stalkerStepViewSchema),
  parent: stalkerItemViewSchema.nullable(),
  subitems: z.array(stalkerItemViewSchema),
});
export type GetStalkerItemResult = z.output<typeof getStalkerItemResponse>;

export const createStalkerSubitemRequest = z.strictObject({
  kind: stalkerSubitemKindSchema,
  title: nonEmptyCleanText(240, "标题"),
  summary: nonEmptyCleanText(2000, "摘要"),
  ballWith: stalkerBallHolderSchema.optional(),
  deadlineAt: datetime.nullable().optional(),
  idempotencyKey: nonEmptyCleanText(160, "幂等键"),
});
export type CreateStalkerSubitemInput = z.output<typeof createStalkerSubitemRequest>;

export const createStalkerSubitemResponse = z.strictObject({
  item: stalkerItemViewSchema,
  parent: stalkerItemViewSchema,
  deduplicated: z.boolean(),
});

export const recordStalkerStepResponse = z.strictObject({
  item: stalkerItemViewSchema,
  deduplicated: z.boolean(),
});

export function toStalkerItemView(row: StalkerItemRow): StalkerItemView {
  const ballKind = row.ballKind as StalkerBallKind;
  return {
    id: row.id,
    correlationKey: row.correlationKey,
    parentItemId: row.parentItemId,
    sourceKind: row.sourceKind,
    title: row.title,
    projectId: row.projectId,
    feedbackItemId: row.feedbackItemId,
    taskId: row.taskId,
    sandboxId: row.sandboxId,
    sessionId: row.sessionId,
    submitterId: row.submitterId,
    hostNode: row.hostNode,
    matrixState: row.matrixState as StalkerMatrixState,
    status: row.status as StalkerStatus,
    resolution: (row.resolution as StalkerResolution | null) ?? null,
    ballKind,
    ballTargetId: row.ballTargetId,
    ballLabel: row.ballLabel,
    ballWith: {
      kind: ballKind,
      targetId: row.ballTargetId,
      label: row.ballLabel,
    },
    expectedNext: row.expectedNext,
    queryStreak: row.queryStreak,
    hopCount: row.hopCount,
    maxHops: row.maxHops,
    deadlineAt: row.deadlineAt ? row.deadlineAt.toISOString() : null,
    breachedAt: row.breachedAt ? row.breachedAt.toISOString() : null,
    isTerminal: row.isTerminal,
    executionStage: row.executionStage as StalkerExecutionStage,
    hasPledged: row.hasPledged,
    breachKind: (row.breachKind as StalkerBreachKind | null) ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toStalkerStepView(row: StalkerStepRow): StalkerStepView {
  return {
    id: row.id,
    itemId: row.itemId,
    projectId: row.projectId,
    eventId: row.eventId,
    fromState: (row.fromState as StalkerMatrixState | null) ?? null,
    toState: row.toState as StalkerMatrixState,
    direction: row.direction as StalkerDirection,
    fromStatus: (row.fromStatus as StalkerStatus | null) ?? null,
    toStatus: row.toStatus as StalkerStatus,
    ballKind: row.ballKind as StalkerBallKind,
    ballLabel: row.ballLabel,
    queryStreak: row.queryStreak,
    hopCount: row.hopCount,
    summary: row.summary,
    actorId: row.actorId,
    occurredAt: row.occurredAt.toISOString(),
  };
}

export function rowToGuardTuple(row: StalkerItemRow): StalkerGuardTuple {
  return {
    state: row.matrixState as StalkerMatrixState,
    ballWith: {
      kind: row.ballKind as StalkerBallKind,
      targetId: row.ballTargetId,
      label: row.ballLabel,
    },
    deadlineAt: row.deadlineAt ? row.deadlineAt.toISOString() : null,
    queryStreak: row.queryStreak,
    hopCount: row.hopCount,
    maxHops: row.maxHops,
    breachedAt: row.breachedAt ? row.breachedAt.toISOString() : null,
    resolution: (row.resolution as StalkerResolution | null) ?? null,
    lastReportOutcome:
      row.matrixState === "report" ? (row.status === "blocked" ? "failed" : "done") : null,
    executionStage: row.executionStage as StalkerExecutionStage,
    hasPledged: row.hasPledged,
    breachKind: (row.breachKind as StalkerBreachKind | null) ?? null,
  };
}
