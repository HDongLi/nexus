import { z } from "zod";
import type {
  LiteratureCaseFeedbackRow,
  LiteratureCaseRow,
  LiteratureEntryRow,
  LiteratureSourceTokenRow,
} from "./schema.ts";
import {
  hasControlChar,
  hasNul,
  ingestCaseObjectSchema,
  taxonomyCasesQueryFields,
  taxonomySummaryFields,
  type IntentGenre,
  type LiteratureCaseObjectView,
} from "./schemas-taxonomy.ts";
import { usedTodayOf } from "./tokens.ts";

export { hasControlChar, hasNul };

/**
 * 纯粹文献馆 HTTP 契约 Schema 与行转换纯函数（2026-12-10 T-0120，2026-12-11 T-0125 扩展三层分类）。
 */

export const LITERATURE_SOURCE_PATTERN = /^[a-z][a-z0-9-]{1,47}$/;
export const RATE_LIMIT_PER_MINUTE_MIN = 1;
export const RATE_LIMIT_PER_MINUTE_MAX = 1_000;
export const DAILY_LIMIT_MIN = 1;
export const DAILY_LIMIT_MAX = 50_000;
export const TOKEN_NAME_MAX_CODEPOINTS = 64;

const uuid = z.string().uuid();
const datetime = z.iso.datetime();

export const causalLayerSchema = z.enum(["L1_signal", "L2_judgment", "L3_decision", "L4_outcome"]);
export type CausalLayer = z.output<typeof causalLayerSchema>;

export const literatureSeveritySchema = z.enum(["info", "warn", "critical"]);
export type LiteratureSeverity = z.output<typeof literatureSeveritySchema>;

export const feedbackVerdictSchema = z.enum(["valid", "false_positive"]);
export type FeedbackVerdict = z.output<typeof feedbackVerdictSchema>;

export const feedbackVerdictFilterSchema = z.enum(["untagged", "valid", "false_positive"]);
export type FeedbackVerdictFilter = z.output<typeof feedbackVerdictFilterSchema>;

export const literatureSourceSchema = z
  .string()
  .regex(LITERATURE_SOURCE_PATTERN, "事件源标识需为 2..48 位小写字母、数字或连字符且以字母开头");

export const tokenNameSchema = z
  .string()
  .transform((s) => s.trim())
  .refine((s) => s.length >= 1, "令牌名称不能为空")
  .refine((s) => [...s].length <= TOKEN_NAME_MAX_CODEPOINTS, "令牌名称最多 64 个字符")
  .refine((s) => !hasControlChar(s), "令牌名称不能包含控制字符");

const nonEmptyText = (maxLen: number, label: string) =>
  z
    .string()
    .refine((s) => !hasNul(s), `${label}不能包含空字符`)
    .refine((s) => s.trim().length >= 1, `${label}不能为空`)
    .max(maxLen);

// ---- R223 外部机器事件入库 ----

export const ingestLiteratureEventRequest = z.strictObject({
  source: literatureSourceSchema.optional(),
  externalId: nonEmptyText(256, "外部幂等编号"),
  kind: nonEmptyText(120, "事件类型"),
  severity: literatureSeveritySchema.optional(),
  correlationKey: nonEmptyText(200, "关联键").optional(),
  projectId: uuid.optional(),
  projectSlug: nonEmptyText(80, "工程短名").optional(),
  hostNode: nonEmptyText(80, "主机节点").optional(),
  traceId: nonEmptyText(128, "链路追踪号").optional(),
  title: nonEmptyText(500, "事件标题"),
  summary: z
    .string()
    .refine((s) => !hasNul(s), "事件摘要不能包含空字符")
    .max(8000)
    .optional(),
  occurredAt: datetime.optional(),
  attributes: z.record(z.string(), z.unknown()).optional(),
  objects: z.array(ingestCaseObjectSchema).max(32).optional(),
});
export type IngestLiteratureEventInput = z.output<typeof ingestLiteratureEventRequest>;

export const ingestLiteratureEventResponse = z.strictObject({
  entryId: z.number().int().min(1),
  caseId: uuid,
  caseKey: z.string(),
  deduplicated: z.boolean(),
  redacted: z.boolean(),
});
export type IngestLiteratureEventResponse = z.output<typeof ingestLiteratureEventResponse>;

// ---- 文献案卷、时间线、/why 与现实反馈打标 ----

export const literatureCaseSummarySchema = z.strictObject({
  id: uuid,
  caseKey: z.string(),
  title: z.string(),
  projectId: uuid.nullable(),
  hostNode: z.string().nullable(),
  primarySource: z.string(),
  latestKind: z.string(),
  severity: literatureSeveritySchema,
  entryCount: z.number().int().min(0),
  feedbackItemId: uuid.nullable(),
  taskId: uuid.nullable(),
  sandboxId: uuid.nullable(),
  sessionId: uuid.nullable(),
  approvalId: uuid.nullable(),
  traceId: z.string().nullable(),
  ...taxonomySummaryFields,
  feedbackVerdict: feedbackVerdictSchema.nullable(),
  feedbackNote: z.string().nullable(),
  feedbackById: uuid.nullable(),
  feedbackAt: datetime.nullable(),
  openedAt: datetime,
  lastActivityAt: datetime,
});
export type LiteratureCaseSummary = z.output<typeof literatureCaseSummarySchema>;

export const literatureEntryViewSchema = z.strictObject({
  id: z.number().int().min(1),
  caseId: uuid,
  eventId: z.number().int().min(1).nullable(),
  source: z.string(),
  externalId: z.string().nullable(),
  eventType: z.string(),
  causalLayer: causalLayerSchema,
  severity: literatureSeveritySchema,
  projectId: uuid.nullable(),
  hostNode: z.string().nullable(),
  actorId: uuid.nullable(),
  traceId: z.string().nullable(),
  title: z.string(),
  summary: z.string(),
  attributes: z.record(z.string(), z.unknown()),
  redacted: z.boolean(),
  occurredAt: datetime,
});
export type LiteratureEntryView = z.output<typeof literatureEntryViewSchema>;

export const literatureCaseFeedbackViewSchema = z.strictObject({
  id: z.number().int().min(1),
  caseId: uuid,
  verdict: feedbackVerdictSchema,
  note: z.string(),
  actorId: uuid,
  createdAt: datetime,
});
export type LiteratureCaseFeedbackView = z.output<typeof literatureCaseFeedbackViewSchema>;

export const listLiteratureCasesQuery = z.strictObject({
  q: z
    .string()
    .refine((s) => !hasNul(s), "检索词不能包含空字符")
    .max(200)
    .optional(),
  projectId: uuid.optional(),
  source: z.string().min(1).max(64).optional(),
  severity: literatureSeveritySchema.optional(),
  feedbackVerdict: feedbackVerdictFilterSchema.optional(),
  ...taxonomyCasesQueryFields,
  from: datetime.optional(),
  to: datetime.optional(),
  before: datetime.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
export type ListLiteratureCasesQuery = z.output<typeof listLiteratureCasesQuery>;

export const listLiteratureCasesResponse = z.strictObject({
  cases: z.array(literatureCaseSummarySchema),
  hasMore: z.boolean(),
});

export const caseIdParam = z.strictObject({ caseId: uuid });

export const getLiteratureCaseResponse = z.strictObject({
  case: literatureCaseSummarySchema,
  entries: z.array(literatureEntryViewSchema),
  feedbacks: z.array(literatureCaseFeedbackViewSchema),
});

export const getLiteratureCaseWhyResponse = z.strictObject({
  caseId: uuid,
  caseKey: z.string(),
  title: z.string(),
  projectId: uuid.nullable(),
  hostNode: z.string().nullable(),
  severity: literatureSeveritySchema,
  ...taxonomySummaryFields,
  feedbackVerdict: feedbackVerdictSchema.nullable(),
  feedbackNote: z.string().nullable(),
  layers: z.strictObject({
    signal: z.array(literatureEntryViewSchema),
    judgment: z.array(literatureEntryViewSchema),
    decision: z.array(literatureEntryViewSchema),
    outcome: z.array(literatureEntryViewSchema),
  }),
});
export type LiteratureCaseWhyView = z.output<typeof getLiteratureCaseWhyResponse>;

export const tagLiteratureCaseFeedbackRequest = z.strictObject({
  verdict: feedbackVerdictSchema,
  note: z
    .string()
    .refine((s) => !hasNul(s), "备注不能包含空字符")
    .max(1000)
    .optional(),
});
export type TagLiteratureCaseFeedbackInput = z.output<typeof tagLiteratureCaseFeedbackRequest>;

export const tagLiteratureCaseFeedbackResponse = z.strictObject({
  case: literatureCaseSummarySchema,
  feedback: literatureCaseFeedbackViewSchema,
});

export const updateLiteratureCaseTaxonomyResponse = z.strictObject({
  case: literatureCaseSummarySchema,
});
export type UpdateLiteratureCaseTaxonomyResponse = z.output<
  typeof updateLiteratureCaseTaxonomyResponse
>;

// ---- 5 条 admin 外部事件源令牌管理 ----

export const literatureTokenSchema = z.strictObject({
  id: uuid,
  source: z.string(),
  name: z.string(),
  defaultProjectId: uuid.nullable(),
  tokenPrefix: z.string(),
  rateLimitPerMinute: z.number().int().nullable(),
  dailyLimit: z.number().int().nullable(),
  usedToday: z.number().int().min(0),
  lastUsedAt: datetime.nullable(),
  createdById: uuid.nullable(),
  createdAt: datetime,
  updatedAt: datetime,
});
export type LiteratureTokenView = z.output<typeof literatureTokenSchema>;

export const listLiteratureTokensQuery = z.strictObject({
  source: z.string().min(1).max(64).optional(),
});

export const createLiteratureTokenRequest = z.strictObject({
  source: literatureSourceSchema,
  name: tokenNameSchema,
  defaultProjectId: uuid.nullable().optional(),
  rateLimitPerMinute: z
    .number()
    .int()
    .min(RATE_LIMIT_PER_MINUTE_MIN)
    .max(RATE_LIMIT_PER_MINUTE_MAX)
    .nullable()
    .optional(),
  dailyLimit: z.number().int().min(DAILY_LIMIT_MIN).max(DAILY_LIMIT_MAX).nullable().optional(),
});
export type CreateLiteratureTokenInput = z.output<typeof createLiteratureTokenRequest>;

export const updateLiteratureTokenRequest = z.strictObject({
  name: tokenNameSchema.optional(),
  defaultProjectId: uuid.nullable().optional(),
  rateLimitPerMinute: z
    .number()
    .int()
    .min(RATE_LIMIT_PER_MINUTE_MIN)
    .max(RATE_LIMIT_PER_MINUTE_MAX)
    .nullable()
    .optional(),
  dailyLimit: z.number().int().min(DAILY_LIMIT_MIN).max(DAILY_LIMIT_MAX).nullable().optional(),
});
export type UpdateLiteratureTokenPatch = z.output<typeof updateLiteratureTokenRequest>;

export const tokenIdParam = z.strictObject({ tokenId: uuid });
export const listLiteratureTokensResponse = z.strictObject({
  tokens: z.array(literatureTokenSchema),
});
export const issuedLiteratureTokenResponse = z.strictObject({
  token: literatureTokenSchema,
  secret: z.string().min(1),
});
export const singleLiteratureTokenResponse = z.strictObject({
  token: literatureTokenSchema,
});
export const okResponse = z.strictObject({ ok: z.literal(true) });

// ---- 视图投影 ----

export function toLiteratureCaseSummary(
  row: LiteratureCaseRow,
  objects: readonly LiteratureCaseObjectView[] = [],
): LiteratureCaseSummary {
  return {
    id: row.id,
    caseKey: row.caseKey,
    title: row.title,
    projectId: row.projectId,
    hostNode: row.hostNode,
    primarySource: row.primarySource,
    latestKind: row.latestKind,
    severity: row.severity as LiteratureSeverity,
    entryCount: row.entryCount,
    feedbackItemId: row.feedbackItemId,
    taskId: row.taskId,
    sandboxId: row.sandboxId,
    sessionId: row.sessionId,
    approvalId: row.approvalId,
    traceId: row.traceId,
    businessDomain: row.businessDomain,
    intentGenre: row.intentGenre as IntentGenre,
    taxonomyOverridden: row.taxonomyOverridden,
    objects: [...objects],
    feedbackVerdict: (row.feedbackVerdict as FeedbackVerdict | null) ?? null,
    feedbackNote: row.feedbackNote,
    feedbackById: row.feedbackById,
    feedbackAt: row.feedbackAt ? row.feedbackAt.toISOString() : null,
    openedAt: row.openedAt.toISOString(),
    lastActivityAt: row.lastActivityAt.toISOString(),
  };
}

export function toLiteratureEntryView(row: LiteratureEntryRow): LiteratureEntryView {
  return {
    id: row.id,
    caseId: row.caseId,
    eventId: row.eventId,
    source: row.source,
    externalId: row.externalId,
    eventType: row.eventType,
    causalLayer: row.causalLayer as CausalLayer,
    severity: row.severity as LiteratureSeverity,
    projectId: row.projectId,
    hostNode: row.hostNode,
    actorId: row.actorId,
    traceId: row.traceId,
    title: row.title,
    summary: row.summary,
    attributes: row.attributes ?? {},
    redacted: row.redacted,
    occurredAt: row.occurredAt.toISOString(),
  };
}

export function toLiteratureCaseFeedbackView(
  row: LiteratureCaseFeedbackRow,
): LiteratureCaseFeedbackView {
  return {
    id: row.id,
    caseId: row.caseId,
    verdict: row.verdict as FeedbackVerdict,
    note: row.note,
    actorId: row.actorId,
    createdAt: row.createdAt.toISOString(),
  };
}

export function toLiteratureTokenView(
  row: LiteratureSourceTokenRow,
  now: Date,
): LiteratureTokenView {
  return {
    id: row.id,
    source: row.source,
    name: row.name,
    defaultProjectId: row.defaultProjectId,
    tokenPrefix: row.tokenPrefix,
    rateLimitPerMinute: row.rateLimitPerMinute,
    dailyLimit: row.dailyLimit,
    usedToday: usedTodayOf(row, now),
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    createdById: row.createdById,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
