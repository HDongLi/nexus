import type { ApiFailure, paths } from "@nexus/api-client";
import type { StatusTone } from "@nexus/ui-kit";
import type { Outcome } from "./api.ts";
import { explainFailure, type Explanation, type FailureDetails } from "./failure.ts";

/**
 * 企业纯粹客观语义本体（Is）契约派生类型、十类实体/六类 O2O 谓词/三级物理可变性标签与纯辅助函数
 * （2026-12-12 T-0138，设计 §2.1 & §6.2；全部类型由 @nexus/api-client 派生，严守单文件 ≤ 300 行）。
 */

type SummaryOk = NonNullable<
  paths["/api/v1/ontology/summary"]["get"]["responses"][200]
>["content"]["application/json"];
type ObjectsListOk = NonNullable<
  paths["/api/v1/ontology/objects"]["get"]["responses"][200]
>["content"]["application/json"];
type ObjectsListQuery = NonNullable<
  paths["/api/v1/ontology/objects"]["get"]["parameters"]["query"]
>;
type ObjectDetailOk = NonNullable<
  paths["/api/v1/ontology/objects/{objectType}/{objectId}"]["get"]["responses"][200]
>["content"]["application/json"];

export type OntologySummary = SummaryOk;
export type OntologyObject = ObjectsListOk["items"][number];
export type OntologyObjectType = OntologyObject["objectType"];
export type OntologyLifecycleState = OntologyObject["lifecycleState"];
export type OntologyRelation = keyof OntologySummary["byRelation"];
export type OntologyObjectDetail = ObjectDetailOk;
export type OntologyNeighborEdge = ObjectDetailOk["outgoingEdges"][number];
export type OntologySnapshot = ObjectDetailOk["snapshots"][number];
export type OntologyToolMutability = "read_only" | "reversible_write" | "critical_write";

export const ONTOLOGY_OBJECT_TYPE_OPTIONS: ReadonlyArray<{
  value: OntologyObjectType;
  label: string;
}> = [
  { value: "project", label: "工程" },
  { value: "host", label: "主机" },
  { value: "release", label: "发布单" },
  { value: "feedback", label: "意见反馈" },
  { value: "sandbox", label: "沙盒" },
  { value: "ai_route", label: "AI 路由" },
  { value: "mcp_server", label: "MCP 服务器" },
  { value: "skill", label: "技能" },
  { value: "agent_role", label: "智能体岗位" },
  { value: "external", label: "外部实体" },
];

export const ONTOLOGY_RELATION_OPTIONS: ReadonlyArray<{
  value: OntologyRelation;
  label: string;
}> = [
  { value: "deployed_on", label: "部署于" },
  { value: "bound_to", label: "绑定于" },
  { value: "governed_by", label: "受督导于" },
  { value: "exposes_tool", label: "装配暴露" },
  { value: "routes_via", label: "路由经由" },
  { value: "collaborates_with", label: "横向协同" },
];

export const ONTOLOGY_LIFECYCLE_OPTIONS: ReadonlyArray<{
  value: OntologyLifecycleState;
  label: string;
}> = [
  { value: "active", label: "活跃" },
  { value: "retired", label: "已退役" },
];

export const ONTOLOGY_TOOL_MUTABILITY_OPTIONS: ReadonlyArray<{
  value: OntologyToolMutability;
  label: string;
  tone: StatusTone;
  hint: string;
}> = [
  { value: "read_only", label: "只读查询", tone: "neutral", hint: "不修改外部系统持久化状态" },
  {
    value: "reversible_write",
    label: "可逆写入",
    tone: "warn",
    hint: "创建草稿、评论或可幂等回滚的常规写操作",
  },
  {
    value: "critical_write",
    label: "高危关键写",
    tone: "fail",
    hint: "不可逆删除、账本变更或生产配置改写等高影响操作",
  },
];

const OBJECT_TYPE_MAP = new Map<string, string>(
  ONTOLOGY_OBJECT_TYPE_OPTIONS.map((o) => [o.value, o.label]),
);
const RELATION_MAP = new Map<string, string>(
  ONTOLOGY_RELATION_OPTIONS.map((o) => [o.value, o.label]),
);

export const isOntologyObjectType = (value: unknown): value is OntologyObjectType =>
  typeof value === "string" && OBJECT_TYPE_MAP.has(value);
export const isOntologyRelation = (value: unknown): value is OntologyRelation =>
  typeof value === "string" && RELATION_MAP.has(value);
export const isOntologyToolMutability = (value: unknown): value is OntologyToolMutability =>
  value === "read_only" || value === "reversible_write" || value === "critical_write";
export const ontologyObjectTypeLabel = (type: OntologyObjectType): string =>
  OBJECT_TYPE_MAP.get(type) ?? type;
export const ontologyRelationLabel = (relation: OntologyRelation): string =>
  RELATION_MAP.get(relation) ?? relation;
export const ontologyLifecycleBadgeOf = (
  state: OntologyLifecycleState,
): { tone: StatusTone; label: string } =>
  state === "active" ? { tone: "ok", label: "活跃" } : { tone: "neutral", label: "已退役" };

export function mutabilityBadgeOf(mutability: OntologyToolMutability): {
  tone: StatusTone;
  label: string;
} {
  const found = ONTOLOGY_TOOL_MUTABILITY_OPTIONS.find((o) => o.value === mutability);
  return found === undefined
    ? { tone: "neutral", label: mutability }
    : { tone: found.tone, label: found.label };
}

export interface OntologyObjectRef {
  objectType: OntologyObjectType;
  objectId: string;
}

export function parseOntologyUriClient(raw: string): OntologyObjectRef | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("nx://")) return null;
  const rest = trimmed.slice(5);
  const slash = rest.indexOf("/");
  if (slash <= 0) return null;
  const objectType = rest.slice(0, slash);
  const objectId = rest.slice(slash + 1);
  if (!isOntologyObjectType(objectType) || objectId === "" || /\s/u.test(objectId)) {
    return null;
  }
  return { objectType, objectId };
}

export interface OntologySearch {
  uri?: string;
  objectType?: OntologyObjectType;
  objectId?: string;
  q?: string;
}

export function parseOntologySearch(raw: Record<string, unknown>): OntologySearch {
  const uriRaw = typeof raw.uri === "string" ? raw.uri.trim() : "";
  const uri = parseOntologyUriClient(uriRaw) !== null ? uriRaw : undefined;
  const objectType = isOntologyObjectType(raw.objectType) ? raw.objectType : undefined;
  const objectId =
    typeof raw.objectId === "string" && raw.objectId.trim() !== ""
      ? raw.objectId.trim()
      : undefined;
  const q = typeof raw.q === "string" && raw.q.trim() !== "" ? raw.q.trim() : undefined;
  return {
    ...(uri === undefined ? {} : { uri }),
    ...(objectType === undefined ? {} : { objectType }),
    ...(objectId === undefined ? {} : { objectId }),
    ...(q === undefined ? {} : { q }),
  };
}

export interface OntologyFilter {
  q: string;
  objectType: "" | OntologyObjectType;
  lifecycleState: "" | OntologyLifecycleState;
  relation: "" | OntologyRelation;
}

export const EMPTY_ONTOLOGY_FILTER: OntologyFilter = {
  q: "",
  objectType: "",
  lifecycleState: "",
  relation: "",
};

export function hasActiveOntologyFilter(filter: OntologyFilter): boolean {
  return (
    filter.q.trim() !== "" ||
    filter.objectType !== "" ||
    filter.lifecycleState !== "" ||
    filter.relation !== ""
  );
}

export function buildOntologyObjectsQuery(filter: OntologyFilter): ObjectsListQuery {
  const q = filter.q.trim();
  return {
    limit: 100,
    ...(q === "" ? {} : { q }),
    ...(filter.objectType === "" ? {} : { objectType: filter.objectType }),
    ...(filter.lifecycleState === "" ? {} : { lifecycleState: filter.lifecycleState }),
    ...(filter.relation === "" ? {} : { relation: filter.relation }),
  };
}

const ATTRIBUTE_LABELS: Readonly<Record<string, string>> = {
  slug: "短名",
  scope: "作用域",
  transport: "传输协议",
  mutability: "客观物理可变性",
  targetObjectTypes: "关联目标实体类型",
  functionalRole: "组织职能角色",
  domainCategory: "负责业务域",
  responseSlaSeconds: "岗位接球响应时限",
  enabled: "启用状态",
  reachability: "主机可达性",
  releaseStatus: "发布结果",
  commit: "提交哈希",
  trigger: "触发方式",
};

export interface OntologyAttributeDisplay {
  key: string;
  label: string;
  value: string;
}

export function formatOntologyDurationSeconds(seconds: number): string {
  if (seconds < 60) return `${String(seconds)} 秒`;
  if (seconds % 3600 === 0) return `${String(seconds)} 秒（${String(seconds / 3600)} 小时）`;
  if (seconds % 60 === 0) return `${String(seconds)} 秒（${String(seconds / 60)} 分钟）`;
  return `${String(seconds)} 秒（约 ${String(Math.ceil(seconds / 60))} 分钟）`;
}

export function formatOntologyAttributes(
  attrs: Record<string, unknown>,
): readonly OntologyAttributeDisplay[] {
  const out: OntologyAttributeDisplay[] = [];
  for (const [key, raw] of Object.entries(attrs)) {
    if (raw === null || raw === undefined || raw === "") continue;
    const label = ATTRIBUTE_LABELS[key] ?? key;
    let value: string;
    if (key === "mutability" && isOntologyToolMutability(raw)) {
      value = `${mutabilityBadgeOf(raw).label} (${raw})`;
    } else if (key === "responseSlaSeconds" && typeof raw === "number") {
      value = formatOntologyDurationSeconds(raw);
    } else if (key === "targetObjectTypes" && Array.isArray(raw)) {
      const items = raw
        .filter((v): v is OntologyObjectType => isOntologyObjectType(v))
        .map(ontologyObjectTypeLabel);
      if (items.length === 0) continue;
      value = items.join("、");
    } else if (typeof raw === "boolean") {
      value = raw ? "是" : "否";
    } else if (Array.isArray(raw)) {
      if (raw.length === 0) continue;
      value = raw.map((item) => String(item)).join("、");
    } else if (typeof raw === "object") {
      value = JSON.stringify(raw);
    } else {
      value = String(raw);
    }
    out.push({ key, label, value });
  }
  return out;
}

export function explainOntologyFailure(
  failure: ApiFailure,
  details: FailureDetails = {},
): Explanation {
  if (failure.code === "ontology_object_not_found") {
    return {
      title: "找不到该本体对象",
      detail: "该规范实体尚未物化，或不在您当前管辖工程的可见范围内。",
    };
  }
  return explainFailure(failure, details);
}

export function ontologyOutcomeFailureOf<T>(outcome: Outcome<T> | undefined): Explanation | null {
  if (outcome === undefined || outcome.ok) return null;
  const explained = explainOntologyFailure(outcome.failure, outcome.details);
  if (
    explained.requestId === undefined &&
    outcome.failure.status >= 500 &&
    outcome.failure.requestId !== "unknown"
  ) {
    return { ...explained, requestId: outcome.failure.requestId };
  }
  return explained;
}
