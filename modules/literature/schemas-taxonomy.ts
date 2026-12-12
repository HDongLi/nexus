import { z } from "zod";
import type { LiteratureCaseObjectRow } from "./schema.ts";
import {
  LITERATURE_INTENT_GENRES,
  LITERATURE_OBJECT_TYPES,
  hasForbiddenControlChars,
  type CaseObjectType,
  type IntentGenre,
} from "./taxonomy.ts";

/**
 * 文献馆三层分类、OCEL 2.0 多锚点对象、实时分面聚合与分类校准 HTTP 契约 Schema
 * （2026-12-11 T-0125，铁律 5、设计 §4.2）。
 */

const uuid = z.string().uuid();
const datetime = z.iso.datetime();

export function hasNul(value: string): boolean {
  return value.includes("\u0000");
}

export function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

const nonEmptyControlFreeText = (maxLen: number, label: string) =>
  z
    .string()
    .max(maxLen)
    .refine((s) => !hasForbiddenControlChars(s), `${label}不能包含控制字符或换行`)
    .refine((s) => s.trim().length >= 1, `${label}不能为空`);

const controlFreeText = (maxLen: number, label: string) =>
  z
    .string()
    .max(maxLen)
    .refine((s) => !hasForbiddenControlChars(s), `${label}不能包含控制字符或换行`);

export const intentGenreSchema = z.enum(LITERATURE_INTENT_GENRES);
export const caseObjectTypeSchema = z.enum(LITERATURE_OBJECT_TYPES);

export const ingestCaseObjectSchema = z.strictObject({
  objectType: caseObjectTypeSchema,
  objectId: nonEmptyControlFreeText(160, "锚点对象标识"),
  label: controlFreeText(200, "锚点对象标签").optional(),
});
export type IngestCaseObjectInput = z.output<typeof ingestCaseObjectSchema>;

export const literatureCaseObjectViewSchema = z.strictObject({
  objectType: caseObjectTypeSchema,
  objectId: z.string(),
  label: z.string(),
  createdAt: datetime,
});
export type LiteratureCaseObjectView = z.output<typeof literatureCaseObjectViewSchema>;

export const taxonomySummaryFields = {
  businessDomain: z.string(),
  intentGenre: intentGenreSchema,
  taxonomyOverridden: z.boolean(),
  objects: z.array(literatureCaseObjectViewSchema),
} as const;

export const taxonomyCasesQueryFields = {
  businessDomain: z
    .string()
    .refine((s) => !hasNul(s), "业务职能域不能包含空字符")
    .max(128)
    .optional(),
  intentGenre: intentGenreSchema.optional(),
  objectType: caseObjectTypeSchema.optional(),
  objectId: z
    .string()
    .refine((s) => !hasNul(s), "锚点对象标识不能包含空字符")
    .max(160)
    .optional(),
} as const;

export const getLiteratureFacetsQuery = z.strictObject({
  projectId: uuid.optional(),
});
export type GetLiteratureFacetsQuery = z.output<typeof getLiteratureFacetsQuery>;

export const businessDomainFacetItemSchema = z.strictObject({
  businessDomain: z.string(),
  count: z.number().int().min(0),
});
export type BusinessDomainFacetItem = z.output<typeof businessDomainFacetItemSchema>;

export const intentGenreFacetsSchema = z.strictObject({
  creation: z.number().int().min(0),
  evolution: z.number().int().min(0),
  remediation: z.number().int().min(0),
  incident: z.number().int().min(0),
  governance: z.number().int().min(0),
});
export type IntentGenreFacets = z.output<typeof intentGenreFacetsSchema>;

export const verdictFacetsSchema = z.strictObject({
  untagged: z.number().int().min(0),
  valid: z.number().int().min(0),
  false_positive: z.number().int().min(0),
});
export type VerdictFacets = z.output<typeof verdictFacetsSchema>;

export const objectTypeFacetsSchema = z.strictObject({
  project: z.number().int().min(0),
  host: z.number().int().min(0),
  release: z.number().int().min(0),
  feedback: z.number().int().min(0),
  sandbox: z.number().int().min(0),
  ai_route: z.number().int().min(0),
  external: z.number().int().min(0),
});
export type ObjectTypeFacets = z.output<typeof objectTypeFacetsSchema>;

export const getLiteratureFacetsResponse = z.strictObject({
  totalCases: z.number().int().min(0),
  byBusinessDomain: z.array(businessDomainFacetItemSchema),
  byIntentGenre: intentGenreFacetsSchema,
  byVerdict: verdictFacetsSchema,
  byObjectType: objectTypeFacetsSchema,
});
export type LiteratureFacetsView = z.output<typeof getLiteratureFacetsResponse>;

export const updateLiteratureCaseTaxonomyRequest = z
  .strictObject({
    businessDomain: z.string().max(128).optional(),
    intentGenre: intentGenreSchema.optional(),
  })
  .refine((v) => v.businessDomain !== undefined || v.intentGenre !== undefined, {
    message: "至少需提供 businessDomain 或 intentGenre 之一",
  });
export type UpdateLiteratureCaseTaxonomyInput = z.output<
  typeof updateLiteratureCaseTaxonomyRequest
>;

export function toLiteratureCaseObjectView(row: LiteratureCaseObjectRow): LiteratureCaseObjectView {
  return {
    objectType: row.objectType as CaseObjectType,
    objectId: row.objectId,
    label: row.label,
    createdAt: row.createdAt.toISOString(),
  };
}

export type { CaseObjectType, IntentGenre };
