import type { paths } from "@nexus/api-client";
import type { StatusTone } from "@nexus/ui-kit";

/**
 * 文献馆三层同心圆事项分类（企业五大业务职能域 × 五大变更意图题材 × OCEL 2.0 七类多锚点对象）
 * 纯逻辑与契约派生类型（2026-12-12 T-0126，设计 §5.1–§5.2）。
 * 全部接口类型 100% 从 @nexus/api-client 契约派生，零手写接口结构。
 */

export {
  extractCaseSpeechActTrace,
  type CaseSpeechActTraceView,
  type SpeechActMarkovPrediction,
  type SpeechActTraceStep,
} from "./literature-stalker-trace.ts";

type FacetsOk = NonNullable<
  paths["/api/v1/literature/facets"]["get"]["responses"][200]
>["content"]["application/json"];
type CasesListOk = NonNullable<
  paths["/api/v1/literature/cases"]["get"]["responses"][200]
>["content"]["application/json"];

export type LiteratureFacets = FacetsOk;
export type LiteraturePhaseMatrix = LiteratureFacets["phaseMatrix"];
export type LiteratureDomainFacetBucket = LiteratureFacets["byBusinessDomain"][number];
export type LiteratureIntentGenre = CasesListOk["cases"][number]["intentGenre"];
export type LiteratureCaseObject = CasesListOk["cases"][number]["objects"][number];
export type LiteratureObjectType = LiteratureCaseObject["objectType"];
export type UpdateLiteratureTaxonomyBody = NonNullable<
  paths["/api/v1/literature/cases/{caseId}/taxonomy"]["patch"]["requestBody"]
>["content"]["application/json"];

export const LITERATURE_BUSINESS_DOMAIN_PRESETS = [
  "产品与研发",
  "销售与合同",
  "生产与质量",
  "财务与人力",
  "运营与通用",
] as const;

export const BUSINESS_DOMAIN_MAX_CODEPOINTS = 32;
export const UNCLASSIFIED_BUSINESS_DOMAIN_FILTER = "__unclassified__" as const;

const CONTROL_CHAR_RE = /[\p{Cc}\u{2028}\u{2029}]/u;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PRESET_DOMAIN_SET = new Set<string>(LITERATURE_BUSINESS_DOMAIN_PRESETS);

export const LITERATURE_INTENT_GENRE_OPTIONS: ReadonlyArray<{
  value: LiteratureIntentGenre;
  label: string;
  tone: StatusTone;
}> = [
  { value: "creation", label: "创设", tone: "ok" },
  { value: "evolution", label: "演进", tone: "neutral" },
  { value: "remediation", label: "纠偏", tone: "warn" },
  { value: "incident", label: "应急", tone: "fail" },
  { value: "governance", label: "治理", tone: "neutral" },
];

export const LITERATURE_OBJECT_TYPE_OPTIONS: ReadonlyArray<{
  value: LiteratureObjectType;
  label: string;
}> = [
  { value: "project", label: "工程" },
  { value: "host", label: "主机" },
  { value: "release", label: "发布单" },
  { value: "feedback", label: "意见单" },
  { value: "sandbox", label: "沙盒" },
  { value: "ai_route", label: "AI 路由" },
  { value: "mcp_server", label: "MCP 服务器" },
  { value: "skill", label: "技能" },
  { value: "agent_role", label: "智能体岗位" },
  { value: "external", label: "外部标识" },
];

export function isLiteratureIntentGenre(value: unknown): value is LiteratureIntentGenre {
  return LITERATURE_INTENT_GENRE_OPTIONS.some((opt) => opt.value === value);
}

export function isLiteratureObjectType(value: unknown): value is LiteratureObjectType {
  return LITERATURE_OBJECT_TYPE_OPTIONS.some((opt) => opt.value === value);
}

export function validateBusinessDomainInput(
  raw: string,
): { ok: true; value: string } | { ok: false; error: string } {
  if (CONTROL_CHAR_RE.test(raw)) {
    return { ok: false, error: "业务职能域不能包含控制字符或换行" };
  }
  const value = raw.trim();
  if ([...value].length > BUSINESS_DOMAIN_MAX_CODEPOINTS) {
    return { ok: false, error: "业务职能域最多 32 个码点" };
  }
  return { ok: true, value };
}

export function formatBusinessDomainLabel(domain: string): string {
  const trimmed = domain.trim();
  return trimmed === "" ? "未归域" : trimmed;
}

/** 提取案卷去重后的多业务域标签数组（兼容单列与 Wave 7 多业务域共归属数组）。 */
export function resolveCaseBusinessDomains(item: {
  businessDomain: string;
  businessDomains?: readonly string[] | undefined;
}): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of item.businessDomains ?? []) {
    const clean = raw.trim();
    if (clean !== "" && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  const primary = item.businessDomain.trim();
  if (primary !== "" && !seen.has(primary)) {
    out.unshift(primary);
  }
  return out;
}

/** 当立项初态与当前意图题材发生相变时返回可读演化轨迹文案，未相变返回 null。 */
export function formatIntentPhaseTransition(
  originIntent: LiteratureIntentGenre,
  intentGenre: LiteratureIntentGenre,
): string | null {
  if (originIntent === intentGenre) return null;
  return `${intentGenreBadgeOf(originIntent).label} → ${intentGenreBadgeOf(intentGenre).label}`;
}

export function intentGenreBadgeOf(genre: LiteratureIntentGenre): {
  tone: StatusTone;
  label: string;
} {
  const matched = LITERATURE_INTENT_GENRE_OPTIONS.find((opt) => opt.value === genre);
  return matched === undefined
    ? { tone: "neutral", label: "演进" }
    : { tone: matched.tone, label: matched.label };
}

export function taxonomyOriginBadgeOf(overridden: boolean): {
  tone: StatusTone;
  label: string;
} {
  return overridden ? { tone: "ok", label: "人工已校准" } : { tone: "neutral", label: "自动推导" };
}

export function objectTypeLabelOf(type: LiteratureObjectType): string {
  return LITERATURE_OBJECT_TYPE_OPTIONS.find((opt) => opt.value === type)?.label ?? type;
}

export function formatCaseObjectChipText(
  obj: Pick<LiteratureCaseObject, "objectType" | "objectId" | "label">,
  projectNames?: ReadonlyMap<string, string>,
  variant: "compact" | "full" = "compact",
): string {
  const typeLabel = objectTypeLabelOf(obj.objectType);
  const projectLabel = obj.objectType === "project" ? (projectNames?.get(obj.objectId) ?? "") : "";
  const cleanLabel = obj.label.trim() || projectLabel.trim();
  const isUuid = UUID_RE.test(obj.objectId);
  const shortId = isUuid ? obj.objectId.slice(0, 8) : obj.objectId;
  if (variant === "full" && cleanLabel !== "" && cleanLabel !== obj.objectId && !isUuid) {
    return `${typeLabel} · ${cleanLabel}（${obj.objectId}）`;
  }
  return `${typeLabel} · ${cleanLabel !== "" ? cleanLabel : shortId}`;
}

export function formatActiveObjectAnchorSummary(input: {
  objectType: "" | LiteratureObjectType;
  objectId: string;
  objectLabel?: string | undefined;
}): string {
  const prefix = input.objectType === "" ? "锚点" : objectTypeLabelOf(input.objectType);
  const label = (input.objectLabel ?? "").trim();
  const id = input.objectId.trim();
  if (label !== "" && label !== id && !UUID_RE.test(id)) {
    return `${prefix} · ${label}（${id}）`;
  }
  return `${prefix} · ${label !== "" ? label : id}`;
}

export interface BusinessDomainFacetChip {
  key: string;
  label: string;
  filterValue: string;
  count: number;
}

export function buildBusinessDomainFacetItems(
  facets: LiteratureFacets | undefined,
  activeDomainFilter: string,
): BusinessDomainFacetChip[] {
  const countMap = new Map<string, number>();
  const customBuckets: LiteratureDomainFacetBucket[] = [];
  for (const item of facets?.byBusinessDomain ?? []) {
    countMap.set(item.businessDomain, item.count);
    if (item.businessDomain !== "" && !PRESET_DOMAIN_SET.has(item.businessDomain)) {
      customBuckets.push(item);
    }
  }

  const chips: BusinessDomainFacetChip[] = [
    { key: "__all__", label: "全部业务域", filterValue: "", count: facets?.totalCases ?? 0 },
    ...LITERATURE_BUSINESS_DOMAIN_PRESETS.map((preset) => ({
      key: preset,
      label: preset,
      filterValue: preset,
      count: countMap.get(preset) ?? 0,
    })),
    ...customBuckets.map((b) => ({
      key: b.businessDomain,
      label: b.businessDomain,
      filterValue: b.businessDomain,
      count: b.count,
    })),
  ];

  if (
    activeDomainFilter !== "" &&
    activeDomainFilter !== UNCLASSIFIED_BUSINESS_DOMAIN_FILTER &&
    !chips.some((c) => c.filterValue === activeDomainFilter)
  ) {
    chips.push({
      key: activeDomainFilter,
      label: activeDomainFilter,
      filterValue: activeDomainFilter,
      count: 0,
    });
  }

  chips.push({
    key: UNCLASSIFIED_BUSINESS_DOMAIN_FILTER,
    label: "未归域",
    filterValue: UNCLASSIFIED_BUSINESS_DOMAIN_FILTER,
    count: countMap.get("") ?? 0,
  });
  return chips;
}
