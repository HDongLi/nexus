import type { paths } from "@nexus/api-client";
import type { StatusTone } from "@nexus/ui-kit";
import {
  isLiteratureIntentGenre,
  isLiteratureObjectType,
  type LiteratureIntentGenre,
  type LiteratureObjectType,
} from "./literature-taxonomy.ts";
import { parseOntologyUriClient } from "./ontology.ts";

/**
 * 「文献馆」（不可篡改案卷检索、三层分面分类、轨迹时间线、/why 四层因果溯源与现实反馈打标）纯逻辑
 * （2026-12-11 T-0122，2026-12-12 T-0126 扩展三层同心圆分面与 OCEL 锚点检索）。
 */

export * from "./literature-taxonomy.ts";
export * from "./literature-tokens.ts";

type CasesListOk = NonNullable<
  paths["/api/v1/literature/cases"]["get"]["responses"][200]
>["content"]["application/json"];
type CaseDetailOk = NonNullable<
  paths["/api/v1/literature/cases/{caseId}"]["get"]["responses"][200]
>["content"]["application/json"];
type CaseWhyOk = NonNullable<
  paths["/api/v1/literature/cases/{caseId}/why"]["get"]["responses"][200]
>["content"]["application/json"];
type CasesListQuery = NonNullable<paths["/api/v1/literature/cases"]["get"]["parameters"]["query"]>;

export type LiteratureCase = CasesListOk["cases"][number];
export type LiteratureEntry = CaseDetailOk["entries"][number];
export type LiteratureCaseFeedback = CaseDetailOk["feedbacks"][number];
export type LiteratureCaseWhy = CaseWhyOk;
export type LiteratureSeverity = LiteratureCase["severity"];
export type FeedbackVerdict = NonNullable<LiteratureCase["feedbackVerdict"]>;
export type FeedbackVerdictFilter = NonNullable<CasesListQuery["feedbackVerdict"]>;
export type CausalLayer = LiteratureEntry["causalLayer"];
export type LiteratureDetailTab = "timeline" | "why";

export interface LiteratureSearch {
  q?: string;
  tab?: LiteratureDetailTab;
  businessDomain?: string;
  intentGenre?: LiteratureIntentGenre;
  objectType?: LiteratureObjectType;
  objectId?: string;
  objectUri?: string;
}

export function parseLiteratureSearch(raw: Record<string, unknown>): LiteratureSearch {
  const q = typeof raw.q === "string" && raw.q.trim() !== "" ? raw.q.trim() : undefined;
  const tab: LiteratureDetailTab | undefined =
    raw.tab === "why" || raw.tab === "timeline" ? raw.tab : undefined;
  const businessDomain =
    typeof raw.businessDomain === "string" && raw.businessDomain.trim() !== ""
      ? raw.businessDomain.trim()
      : undefined;
  const intentGenre = isLiteratureIntentGenre(raw.intentGenre) ? raw.intentGenre : undefined;
  const objectType = isLiteratureObjectType(raw.objectType) ? raw.objectType : undefined;
  const objectId =
    typeof raw.objectId === "string" && raw.objectId.trim() !== ""
      ? raw.objectId.trim()
      : undefined;
  const uriRaw = typeof raw.objectUri === "string" ? raw.objectUri.trim() : "";
  const objectUri = parseOntologyUriClient(uriRaw) !== null ? uriRaw : undefined;
  return {
    ...(q === undefined ? {} : { q }),
    ...(tab === undefined ? {} : { tab }),
    ...(businessDomain === undefined ? {} : { businessDomain }),
    ...(intentGenre === undefined ? {} : { intentGenre }),
    ...(objectType === undefined ? {} : { objectType }),
    ...(objectId === undefined ? {} : { objectId }),
    ...(objectUri === undefined ? {} : { objectUri }),
  };
}

export interface LiteratureCasesQueryInput {
  q: string;
  projectId: string;
  source: string;
  severity: "" | LiteratureSeverity;
  feedbackVerdict: "" | FeedbackVerdictFilter;
  businessDomain?: string | undefined;
  intentGenre?: "" | LiteratureIntentGenre | undefined;
  objectType?: "" | LiteratureObjectType | undefined;
  objectId?: string | undefined;
  objectUri?: string | undefined;
}

export interface LiteratureFilter extends LiteratureCasesQueryInput {
  businessDomain: string;
  intentGenre: "" | LiteratureIntentGenre;
  objectType: "" | LiteratureObjectType;
  objectId: string;
  objectLabel: string;
  objectUri: string;
}

export const EMPTY_LITERATURE_FILTER: LiteratureFilter = {
  q: "",
  projectId: "",
  source: "",
  severity: "",
  feedbackVerdict: "",
  businessDomain: "",
  intentGenre: "",
  objectType: "",
  objectId: "",
  objectLabel: "",
  objectUri: "",
};

export function mergeLiteratureSearchIntoFilter(
  base: LiteratureFilter,
  search: LiteratureSearch,
): LiteratureFilter {
  return {
    ...base,
    ...(search.q === undefined ? {} : { q: search.q }),
    ...(search.businessDomain === undefined ? {} : { businessDomain: search.businessDomain }),
    ...(search.intentGenre === undefined ? {} : { intentGenre: search.intentGenre }),
    ...(search.objectType === undefined ? {} : { objectType: search.objectType }),
    ...(search.objectId === undefined ? {} : { objectId: search.objectId }),
    ...(search.objectUri === undefined ? {} : { objectUri: search.objectUri }),
  };
}

export function hasActiveLiteratureFilter(filter: LiteratureCasesQueryInput): boolean {
  return (
    filter.q.trim() !== "" ||
    filter.projectId !== "" ||
    filter.source !== "" ||
    filter.severity !== "" ||
    filter.feedbackVerdict !== "" ||
    (filter.businessDomain ?? "") !== "" ||
    (filter.intentGenre ?? "") !== "" ||
    (filter.objectType ?? "") !== "" ||
    (filter.objectId ?? "").trim() !== "" ||
    (filter.objectUri ?? "").trim() !== ""
  );
}

export function buildLiteratureCasesQuery(filter: LiteratureCasesQueryInput): CasesListQuery {
  const q = filter.q.trim();
  const businessDomain = (filter.businessDomain ?? "").trim();
  const intentGenre = filter.intentGenre ?? "";
  const objectType = filter.objectType ?? "";
  const objectId = (filter.objectId ?? "").trim();
  const objectUri = (filter.objectUri ?? "").trim();
  return {
    limit: 50,
    ...(q === "" ? {} : { q }),
    ...(filter.projectId === "" ? {} : { projectId: filter.projectId }),
    ...(filter.source === "" ? {} : { source: filter.source }),
    ...(filter.severity === "" ? {} : { severity: filter.severity }),
    ...(filter.feedbackVerdict === "" ? {} : { feedbackVerdict: filter.feedbackVerdict }),
    ...(businessDomain === "" ? {} : { businessDomain }),
    ...(intentGenre === "" ? {} : { intentGenre }),
    ...(objectType === "" ? {} : { objectType }),
    ...(objectId === "" ? {} : { objectId }),
    ...(objectUri === "" ? {} : { objectUri }),
  };
}

export function literatureCasesKey(filter: LiteratureCasesQueryInput): string[] {
  return [
    "literature",
    "cases",
    filter.q.trim(),
    filter.projectId,
    filter.source,
    filter.severity,
    filter.feedbackVerdict,
    (filter.businessDomain ?? "").trim(),
    filter.intentGenre ?? "",
    filter.objectType ?? "",
    (filter.objectId ?? "").trim(),
    (filter.objectUri ?? "").trim(),
  ];
}

export function severityBadgeOf(severity: LiteratureSeverity): { tone: StatusTone; label: string } {
  if (severity === "critical") return { tone: "fail", label: "严重" };
  if (severity === "warn") return { tone: "warn", label: "警告" };
  return { tone: "neutral", label: "提示" };
}

export function feedbackVerdictBadgeOf(verdict: LiteratureCase["feedbackVerdict"]): {
  tone: StatusTone;
  label: string;
} {
  if (verdict === "valid") return { tone: "ok", label: "有效处置" };
  if (verdict === "false_positive") return { tone: "warn", label: "误报噪音" };
  return { tone: "neutral", label: "未打标" };
}

export interface WhyLayerDescriptor {
  key: keyof LiteratureCaseWhy["layers"];
  layer: CausalLayer;
  title: string;
  subtitle: string;
}

export const WHY_LAYER_DESCRIPTORS: readonly WhyLayerDescriptor[] = [
  {
    key: "signal",
    layer: "L1_signal",
    title: "L1 触发信号",
    subtitle: "外部监控遥测、用户意见或网关健康异动等初始触发事实",
  },
  {
    key: "judgment",
    layer: "L2_judgment",
    title: "L2 规则与熔断版本",
    subtitle: "控制芯核规则版本命中判定、三道硬熔断评估与死线违约吹哨",
  },
  {
    key: "decision",
    layer: "L3_decision",
    title: "L3 球权与人工决策",
    subtitle: "8×8 言行步轨迹推进、工程管理员预览合入与路由切换确认单裁决",
  },
  {
    key: "outcome",
    layer: "L4_outcome",
    title: "L4 回执与核销",
    subtitle: "隔离沙盒 6 键回执、七步发布结果、模型路由生效与现实反馈留痕",
  },
];

const CAUSAL_SHORT_LABELS: Readonly<Record<CausalLayer, string>> = {
  L1_signal: "L1 信号",
  L2_judgment: "L2 判定",
  L3_decision: "L3 决策",
  L4_outcome: "L4 核销",
};

export function causalLayerShortLabel(layer: CausalLayer): string {
  return CAUSAL_SHORT_LABELS[layer];
}

export const LITERATURE_SOURCE_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "", label: "全部来源" },
  { value: "kuma-bridge", label: "kuma-bridge（监控探针）" },
  { value: "cybernetics", label: "cybernetics（控制芯核）" },
  { value: "stalker", label: "stalker（球权计分牌）" },
  { value: "sessions", label: "sessions（会话与沙盒）" },
  { value: "queue", label: "queue（任务队列）" },
  { value: "feedback", label: "feedback（用户意见）" },
  { value: "deploy", label: "deploy（发布流水线）" },
  { value: "projects", label: "projects（工程与仓库）" },
  { value: "face-bridge", label: "face-bridge（跨面桥）" },
  { value: "ai-gateway", label: "ai-gateway（AI 网关）" },
  { value: "mcp-gateway", label: "mcp-gateway（能力网关）" },
  { value: "agent-topology", label: "agent-topology（组织拓扑）" },
  { value: "literature", label: "literature（人工标注）" },
];
