import { z } from "zod";

/**
 * 控制芯核发出的领域与审计事件（2026-12-10 T-0121，设计 3B §4.1..§4.3）：
 * source 固定为 "cybernetics"，全部 payload 采用 z.strictObject 强校验，
 * 与文献馆 /why 四层（L2_judgment / L3_decision / L4_outcome）因果溯源精确对齐。
 */

export const RULE_UPDATED = "cybernetics.rule.updated" as const;
export const EVALUATION_RECORDED = "cybernetics.evaluation.recorded" as const;
export const APPROVAL_CREATED = "cybernetics.approval.created" as const;
export const APPROVAL_DECIDED = "cybernetics.approval.decided" as const;
export const APPROVAL_FAILED = "cybernetics.approval.failed" as const;
export const ROUTE_APPLIED = "cybernetics.route.applied" as const;

export const CYBERNETICS_EVENT_NAMES = [
  RULE_UPDATED,
  EVALUATION_RECORDED,
  APPROVAL_CREATED,
  APPROVAL_DECIDED,
  APPROVAL_FAILED,
  ROUTE_APPLIED,
] as const;

export type CyberneticsEventName = (typeof CYBERNETICS_EVENT_NAMES)[number];

const id = z.string().uuid();

export const evaluationVerdictValues = [
  "auto_executed",
  "approval_created",
  "alert_only",
  "breaker_cooldown",
  "breaker_hop_limit",
  "breaker_in_flight",
  "skipped_disabled",
  "guardrail_allowed",
  "guardrail_denied",
] as const;

export const actionKindValues = [
  "alert_only",
  "enqueue_project_diagnosis",
  "upsert_ai_gateway_route",
  "allow_critical_mcp_tool",
] as const;

export const ruleUpdatedPayload = z.strictObject({
  ruleId: z.string().min(1),
  version: z.number().int().min(1),
  actorId: id,
  enabled: z.boolean(),
  cooldownSeconds: z.number().int().min(0).max(86400),
  requireApproval: z.boolean(),
});

export const evaluationRecordedPayload = z.strictObject({
  evaluationId: z.number().int().min(1),
  caseKey: z.string().min(1),
  projectId: id.nullable(),
  hostNode: z.string().min(1).nullable(),
  ruleId: z.string().min(1),
  ruleVersion: z.number().int().min(1),
  causalHop: z.number().int().min(1),
  fingerprint: z.string().min(1),
  verdict: z.enum(evaluationVerdictValues),
  detail: z.string().min(1),
  taskId: id.nullable(),
  approvalId: id.nullable(),
});

export const approvalCreatedPayload = z.strictObject({
  approvalId: id,
  caseKey: z.string().min(1),
  ruleId: z.string().min(1),
  ruleVersion: z.number().int().min(1),
  actionKind: z.enum(actionKindValues),
  targetNode: z.string().min(1),
  capability: z.string().min(1).nullable(),
  projectId: id.nullable(),
  title: z.string().min(1),
  summary: z.string().min(1),
  actorId: id.nullable(),
});

export const approvalDecidedPayload = z.strictObject({
  approvalId: id,
  caseKey: z.string().min(1),
  ruleId: z.string().min(1),
  ruleVersion: z.number().int().min(1),
  targetNode: z.string().min(1),
  capability: z.string().min(1).nullable(),
  decision: z.enum(["approved", "rejected"]),
  actorId: id,
});

export const approvalFailedPayload = z.strictObject({
  approvalId: id,
  caseKey: z.string().min(1),
  ruleId: z.string().min(1),
  ruleVersion: z.number().int().min(1),
  targetNode: z.string().min(1),
  capability: z.string().min(1).nullable(),
  actorId: id,
  failCount: z.number().int().min(1),
  reason: z.string().min(1),
});

export const routeAppliedPayload = z.strictObject({
  approvalId: id,
  caseKey: z.string().min(1),
  ruleId: z.string().min(1),
  ruleVersion: z.number().int().min(1),
  targetNode: z.string().min(1),
  capability: z.string().min(1),
  providerId: id.nullable(),
  model: z.string().min(1),
  actorId: id,
  title: z.string().min(1),
  summary: z.string().min(1),
});

export const payloadSchemas: Record<CyberneticsEventName, z.ZodType> = {
  [RULE_UPDATED]: ruleUpdatedPayload,
  [EVALUATION_RECORDED]: evaluationRecordedPayload,
  [APPROVAL_CREATED]: approvalCreatedPayload,
  [APPROVAL_DECIDED]: approvalDecidedPayload,
  [APPROVAL_FAILED]: approvalFailedPayload,
  [ROUTE_APPLIED]: routeAppliedPayload,
};

export function parseCyberneticsEventPayload(
  type: CyberneticsEventName,
  payload: unknown,
): unknown {
  const parsed = payloadSchemas[type].safeParse(payload);
  if (!parsed.success) {
    throw new Error(
      `控制芯核事件 ${type} 的 payload 不合形状：${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  }
  return parsed.data;
}
