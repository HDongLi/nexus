import { z } from "zod";
import { LITERATURE_INTENT_GENRES } from "./taxonomy.ts";

/**
 * 纯粹文献馆发出的领域与审计事件（2026-12-10 T-0120，2026-12-11 T-0125 扩展分类校准事件）：
 * source 固定为 "literature"，全部 payload 采用 z.strictObject 强校验，零明文令牌或散列外泄。
 */

export const TELEMETRY_INGESTED = "literature.telemetry.ingested" as const;
export const CASE_TAGGED = "literature.case.tagged" as const;
export const CASE_TAXONOMY_UPDATED = "literature.case.taxonomy-updated" as const;
export const CASE_PHASE_TRANSITIONED = "literature.case.phase-transitioned" as const;
export const TOKEN_CREATED = "literature.token.created" as const;
export const TOKEN_UPDATED = "literature.token.updated" as const;
export const TOKEN_ROTATED = "literature.token.rotated" as const;
export const TOKEN_REVOKED = "literature.token.revoked" as const;

const id = z.string().uuid();
const severity = z.enum(["info", "warn", "critical"]);
const verdict = z.enum(["valid", "false_positive"]);
const intentGenre = z.enum(LITERATURE_INTENT_GENRES);

export const telemetryIngestedPayload = z.strictObject({
  entryId: z.number().int().min(1),
  caseId: id,
  caseKey: z.string().min(1),
  correlationKey: z.string().min(1),
  source: z.string().min(1),
  externalId: z.string().min(1).nullable(),
  kind: z.string().min(1),
  severity,
  projectId: id.nullable(),
  projectSlug: z.string().min(1).nullable(),
  hostNode: z.string().min(1).nullable(),
  title: z.string().min(1),
  summary: z.string(),
  causalHop: z.number().int().min(0),
  redacted: z.boolean(),
});

export const caseTaggedPayload = z.strictObject({
  caseId: id,
  caseKey: z.string().min(1),
  projectId: id.nullable(),
  verdict,
  actorId: id,
  redacted: z.boolean(),
});

export const caseTaxonomyUpdatedPayload = z.strictObject({
  caseId: id,
  caseKey: z.string().min(1),
  projectId: id.nullable(),
  businessDomain: z.string(),
  intentGenre,
  previousBusinessDomain: z.string(),
  previousIntentGenre: intentGenre,
  actorId: id,
  redacted: z.boolean(),
});

export const casePhaseTransitionedPayload = z.strictObject({
  entryId: z.number().int().min(1),
  caseId: id,
  caseKey: z.string().min(1),
  projectId: id.nullable(),
  originIntent: intentGenre,
  fromGenre: intentGenre,
  toGenre: intentGenre,
  triggerEventType: z.string().min(1),
  severity: z.enum(["info", "warn"]),
});

export const tokenCreatedPayload = z.strictObject({
  tokenId: id,
  source: z.string().min(1),
  name: z.string().min(1),
  defaultProjectId: id.nullable(),
  tokenPrefix: z.string().min(1),
  rateLimitPerMinute: z.number().int().min(1).nullable(),
  dailyLimit: z.number().int().min(1).nullable(),
  actorId: id,
});

export const tokenChangesSchema = z
  .strictObject({
    name: z.strictObject({ from: z.string(), to: z.string() }).optional(),
    defaultProjectId: z.strictObject({ from: id.nullable(), to: id.nullable() }).optional(),
    rateLimitPerMinute: z
      .strictObject({
        from: z.number().int().nullable(),
        to: z.number().int().nullable(),
      })
      .optional(),
    dailyLimit: z
      .strictObject({
        from: z.number().int().nullable(),
        to: z.number().int().nullable(),
      })
      .optional(),
  })
  .refine(
    (c) =>
      c.name !== undefined ||
      c.defaultProjectId !== undefined ||
      c.rateLimitPerMinute !== undefined ||
      c.dailyLimit !== undefined,
    { message: "changes 至少包含一处实际变更" },
  );

export type LiteratureTokenChanges = z.output<typeof tokenChangesSchema>;

export const tokenUpdatedPayload = z.strictObject({
  tokenId: id,
  source: z.string().min(1),
  actorId: id,
  changes: tokenChangesSchema,
});

export const tokenRotatedPayload = z.strictObject({
  tokenId: id,
  source: z.string().min(1),
  tokenPrefix: z.string().min(1),
  actorId: id,
});

export const tokenRevokedPayload = z.strictObject({
  tokenId: id,
  source: z.string().min(1),
  name: z.string().min(1),
  actorId: id,
});

export const payloadSchemas: Record<string, z.ZodType> = {
  [TELEMETRY_INGESTED]: telemetryIngestedPayload,
  [CASE_TAGGED]: caseTaggedPayload,
  [CASE_TAXONOMY_UPDATED]: caseTaxonomyUpdatedPayload,
  [CASE_PHASE_TRANSITIONED]: casePhaseTransitionedPayload,
  [TOKEN_CREATED]: tokenCreatedPayload,
  [TOKEN_UPDATED]: tokenUpdatedPayload,
  [TOKEN_ROTATED]: tokenRotatedPayload,
  [TOKEN_REVOKED]: tokenRevokedPayload,
};

export const literatureEventNames = [
  TELEMETRY_INGESTED,
  CASE_TAGGED,
  CASE_TAXONOMY_UPDATED,
  CASE_PHASE_TRANSITIONED,
  TOKEN_CREATED,
  TOKEN_UPDATED,
  TOKEN_ROTATED,
  TOKEN_REVOKED,
] as const;

export type TelemetryIngestedPayload = z.output<typeof telemetryIngestedPayload>;
export type CaseTaggedPayload = z.output<typeof caseTaggedPayload>;
export type CaseTaxonomyUpdatedPayload = z.output<typeof caseTaxonomyUpdatedPayload>;
export type CasePhaseTransitionedPayload = z.output<typeof casePhaseTransitionedPayload>;
