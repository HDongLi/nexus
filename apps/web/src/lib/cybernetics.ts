import type { paths } from "@nexus/api-client";
import type { StatusTone } from "@nexus/ui-kit";
import type { FieldErrors } from "./field-errors.ts";

/**
 * 「控制芯核」（版本化规则、三道硬熔断透明审计流与跨面 AI 网关模型路由切换确认单）纯逻辑（2026-12-11 T-0122）。
 * 严禁使用任何禁用公文隐喻词；唯一默认需人工两步确认的高危动作为修改 AI 网关模型路由表。
 */

type RulesOk = NonNullable<
  paths["/api/v1/cybernetics/rules"]["get"]["responses"][200]
>["content"]["application/json"];
type RuleVersionsOk = NonNullable<
  paths["/api/v1/cybernetics/rules/{ruleId}/versions"]["get"]["responses"][200]
>["content"]["application/json"];
type EvaluationsOk = NonNullable<
  paths["/api/v1/cybernetics/evaluations"]["get"]["responses"][200]
>["content"]["application/json"];
type ApprovalsOk = NonNullable<
  paths["/api/v1/cybernetics/approvals"]["get"]["responses"][200]
>["content"]["application/json"];
type CreateProposalBody = NonNullable<
  paths["/api/v1/cybernetics/route-proposals"]["post"]["requestBody"]
>["content"]["application/json"];
type BridgeNodesOk = NonNullable<
  paths["/api/v1/bridge/ai-gateway-nodes"]["get"]["responses"][200]
>["content"]["application/json"];

export type CyberneticsRule = RulesOk["rules"][number];
export type CyberneticsRuleVersion = RuleVersionsOk["versions"][number];
export type CyberneticsEvaluation = EvaluationsOk["evaluations"][number];
export type CyberneticsApproval = ApprovalsOk["approvals"][number];
export type CyberneticsActionKind = CyberneticsRule["actionKind"];
export type CyberneticsEvaluationVerdict = CyberneticsEvaluation["verdict"];
export type CyberneticsApprovalStatus = CyberneticsApproval["status"];
export type CreateRouteProposalInput = CreateProposalBody;
export type BridgeGatewayNodeSnapshot = BridgeNodesOk["nodes"][number];
export type BridgeGatewayProviderItem = BridgeGatewayNodeSnapshot["providers"][number];

export const CYBERNETICS_POLL_MS = 60_000;

export function cyberneticsActionLabel(kind: CyberneticsActionKind): string {
  switch (kind) {
    case "alert_only":
      return "整机仅归卷告警（不派代码沙盒）";
    case "enqueue_project_diagnosis":
      return "零前置审批自动入队唤醒沙盒排障";
    case "upsert_ai_gateway_route":
      return "切换 AI 网关模型路由（强制两步确认）";
    case "allow_critical_mcp_tool":
      return "高危关键写 MCP 工具调用护栏确认";
  }
}

export function evaluationVerdictBadgeOf(verdict: CyberneticsEvaluationVerdict): {
  tone: StatusTone;
  label: string;
} {
  switch (verdict) {
    case "auto_executed":
      return { tone: "ok", label: "自动派单执行" };
    case "approval_created":
      return { tone: "warn", label: "已建待确认单" };
    case "alert_only":
      return { tone: "neutral", label: "整机仅告警" };
    case "breaker_cooldown":
      return { tone: "warn", label: "第一道熔断：冷却窗折叠" };
    case "breaker_hop_limit":
      return { tone: "fail", label: "第二道熔断：因果跳数超限" };
    case "breaker_in_flight":
      return { tone: "warn", label: "第三道熔断：在途互斥拦截" };
    case "skipped_disabled":
      return { tone: "neutral", label: "规则已停用跳过" };
    case "guardrail_allowed":
      return { tone: "ok", label: "护栏授权放行" };
    case "guardrail_denied":
      return { tone: "fail", label: "护栏硬阻断" };
  }
}

export const EVALUATION_VERDICT_OPTIONS: ReadonlyArray<{
  value: "" | CyberneticsEvaluationVerdict;
  label: string;
}> = [
  { value: "", label: "全部判定结论" },
  { value: "auto_executed", label: "自动派单执行" },
  { value: "approval_created", label: "已建待确认单" },
  { value: "guardrail_allowed", label: "护栏授权放行" },
  { value: "guardrail_denied", label: "护栏硬阻断" },
  { value: "alert_only", label: "整机仅告警" },
  { value: "breaker_cooldown", label: "第一道熔断：冷却窗折叠" },
  { value: "breaker_hop_limit", label: "第二道熔断：因果跳数超限" },
  { value: "breaker_in_flight", label: "第三道熔断：在途互斥拦截" },
  { value: "skipped_disabled", label: "规则已停用跳过" },
];

export function approvalStatusBadgeOf(status: CyberneticsApprovalStatus): {
  tone: StatusTone;
  label: string;
} {
  switch (status) {
    case "pending":
      return { tone: "warn", label: "待人工两步确认" };
    case "executing":
      return { tone: "warn", label: "正在跨面下发" };
    case "approved":
      return { tone: "ok", label: "已批准并生效" };
    case "rejected":
      return { tone: "neutral", label: "已驳回" };
  }
}

export function bridgeNodeHealthBadgeOf(health: BridgeGatewayNodeSnapshot["overallHealth"]): {
  tone: StatusTone;
  label: string;
} {
  switch (health) {
    case "healthy":
      return { tone: "ok", label: "健康" };
    case "degraded":
      return { tone: "warn", label: "降级" };
    case "down":
      return { tone: "fail", label: "离线" };
    case "disabled":
      return { tone: "neutral", label: "已停用" };
    case "unconfigured":
      return { tone: "neutral", label: "未配置" };
    case "unknown":
      return { tone: "neutral", label: "探测中" };
  }
}

export interface ApprovalRoutePayloadSummary {
  providerLabel: string;
  modelLabel: string;
  note: string | null;
}

/** 从确认单结构化 payload 中安全提取目标供应商与目标模型展示文案。 */
export function extractApprovalRouteTarget(
  payload: Record<string, unknown>,
): ApprovalRoutePayloadSummary {
  const slug = typeof payload.providerSlug === "string" ? payload.providerSlug.trim() : "";
  const providerId = typeof payload.providerId === "string" ? payload.providerId.trim() : "";
  const model = typeof payload.model === "string" ? payload.model.trim() : "";
  const note = typeof payload.note === "string" && payload.note.trim() !== "" ? payload.note : null;

  return {
    providerLabel: slug !== "" ? slug : providerId !== "" ? providerId.slice(0, 8) : "默认供应商",
    modelLabel: model !== "" ? model : "未声明模型",
    note,
  };
}

export function summarizeRuleVersionSnapshot(snapshot: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof snapshot.enabled === "boolean") {
    parts.push(snapshot.enabled ? "启用" : "停用");
  }
  if (typeof snapshot.cooldownSeconds === "number") {
    parts.push(`冷却 ${String(snapshot.cooldownSeconds)} 秒`);
  }
  if (typeof snapshot.requireApproval === "boolean") {
    parts.push(snapshot.requireApproval ? "需两步确认" : "免审批自动执行");
  }
  if (typeof snapshot.maxHops === "number") {
    parts.push(`跳数上限 ${String(snapshot.maxHops)}`);
  }
  return parts.length > 0 ? parts.join(" · ") : "初始版本快照";
}

export type RouteProposalField = "targetNode" | "capability" | "model" | "summary" | "note";

export interface RouteProposalDraft {
  targetNode: string;
  capability: string;
  providerId: string;
  providerSlug: string;
  model: string;
  note: string;
  summary: string;
}

export function initialProposalDraftFrom(
  nodes: readonly BridgeGatewayNodeSnapshot[],
): RouteProposalDraft {
  const first = nodes[0];
  const prov = first?.providers[0];
  return {
    targetNode: first?.nodeId ?? "local",
    capability: first?.defaultCapability ?? "text",
    providerId: prov?.id ?? "",
    providerSlug: prov?.slug ?? "",
    model: prov?.models[0] ?? "",
    note: "",
    summary: "",
  };
}

/** 仅在网关节点快照首次非空到达或所选节点失效时对齐默认值，绝不覆写管理员主动清空的默认供应商选择。 */
export function reconcileProposalDraftOnNodesLoad(
  prev: RouteProposalDraft,
  nodes: readonly BridgeGatewayNodeSnapshot[],
  alreadySeeded: boolean,
): { draft: RouteProposalDraft; seeded: boolean } {
  if (nodes.length === 0) return { draft: prev, seeded: alreadySeeded };
  const matched = nodes.find((n) => n.nodeId === prev.targetNode);
  if (!alreadySeeded || matched === undefined) {
    const target = matched ?? nodes[0]!;
    const prov = target.providers[0];
    return {
      seeded: true,
      draft: {
        ...prev,
        targetNode: target.nodeId,
        capability: target.defaultCapability || prev.capability || "text",
        providerId:
          prev.providerId !== "" && matched !== undefined ? prev.providerId : (prov?.id ?? ""),
        providerSlug:
          prev.providerId !== "" && matched !== undefined ? prev.providerSlug : (prov?.slug ?? ""),
        model: prev.model !== "" && matched !== undefined ? prev.model : (prov?.models[0] ?? ""),
      },
    };
  }
  return { draft: prev, seeded: true };
}

export function capabilityOptionsForNode(
  node: BridgeGatewayNodeSnapshot | undefined,
): readonly string[] {
  const set = new Set<string>(["text", "embed"]);
  if (node !== undefined) {
    if (node.defaultCapability !== "") set.add(node.defaultCapability);
    for (const r of node.routes) set.add(r.capability);
  }
  return [...set];
}

export function validateRouteProposalDraft(draft: RouteProposalDraft): {
  parsed?: CreateRouteProposalInput;
  errors: FieldErrors<RouteProposalField>;
} {
  const errors: FieldErrors<RouteProposalField> = {};
  const targetNode = draft.targetNode.trim();
  const capability = draft.capability.trim();
  const model = draft.model.trim();
  const summary = draft.summary.trim();
  const note = draft.note.trim();

  if (targetNode === "") errors.targetNode = "请选择或填写目标节点";
  else if (targetNode.length > 40) errors.targetNode = "目标节点标识最多 40 个字符";

  if (capability === "") errors.capability = "请选择或填写目标能力";
  else if (capability.length > 40) errors.capability = "能力名称最多 40 个字符";

  if (model === "") errors.model = "请选择或填写目标模型标识";
  else if (model.length > 160) errors.model = "模型标识最多 160 个字符";

  if (summary === "") errors.summary = "请填写路由切换说明";
  else if (summary.length > 500) errors.summary = "路由切换说明最多 500 个字符";

  if (note.length > 120) errors.note = "路由备注最多 120 个字符";

  if (
    errors.targetNode !== undefined ||
    errors.capability !== undefined ||
    errors.model !== undefined ||
    errors.summary !== undefined ||
    errors.note !== undefined
  ) {
    return { errors };
  }

  return {
    parsed: {
      targetNode,
      capability,
      providerId: draft.providerId === "" ? null : draft.providerId,
      ...(draft.providerSlug.trim() === "" ? {} : { providerSlug: draft.providerSlug.trim() }),
      model,
      ...(note === "" ? {} : { note }),
      summary,
    },
    errors: {},
  };
}

export function parseCooldownSecondsInput(raw: string): { value?: number; error?: string } {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return { error: "冷却秒数须为 0 到 86400 的整数" };
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < 0 || num > 86_400) {
    return { error: "冷却秒数须在 0 到 86400 之间" };
  }
  return { value: num };
}
