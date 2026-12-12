import { z } from "zod";

/**
 * 控制芯核 HTTP 契约纯数据 Zod Schema（2026-12-10 T-0121，设计 3B §4.4；铁律 5：仅依赖 zod，零触碰数据库与 schema.ts）。
 */

const uuid = z.string().uuid();
const datetime = z.iso.datetime();

function hasNul(value: string): boolean {
  return value.includes("\u0000");
}

const nonEmptyCleanText = (maxLen: number, label: string) =>
  z
    .string()
    .min(1)
    .max(maxLen)
    .refine((s) => !hasNul(s), `${label}不能含空字符`)
    .refine((s) => s.trim().length >= 1, `${label}不能为空`);

const cleanOptionalText = (maxLen: number, label: string) =>
  z
    .string()
    .max(maxLen)
    .refine((s) => !hasNul(s), `${label}不能含空字符`);

export const cyberneticsActionKindSchema = z.enum([
  "alert_only",
  "enqueue_project_diagnosis",
  "upsert_ai_gateway_route",
  "allow_critical_mcp_tool",
]);
export type CyberneticsActionKind = z.output<typeof cyberneticsActionKindSchema>;

export const cyberneticsEvaluationVerdictSchema = z.enum([
  "auto_executed",
  "approval_created",
  "alert_only",
  "breaker_cooldown",
  "breaker_hop_limit",
  "breaker_in_flight",
  "skipped_disabled",
  "guardrail_allowed",
  "guardrail_denied",
]);
export type CyberneticsEvaluationVerdict = z.output<typeof cyberneticsEvaluationVerdictSchema>;

export const cyberneticsApprovalStatusSchema = z.enum([
  "pending",
  "executing",
  "approved",
  "rejected",
]);
export type CyberneticsApprovalStatus = z.output<typeof cyberneticsApprovalStatusSchema>;

export const cyberneticsRouteParamsSchema = z.strictObject({
  temperature: z.number().min(0).max(2).optional(),
  topP: z.number().min(0).max(1).optional(),
  maxOutput: z.number().int().min(1).max(1_000_000).optional(),
});
export type CyberneticsRouteParams = z.output<typeof cyberneticsRouteParamsSchema>;

export const cyberneticsRuleViewSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  enabled: z.boolean(),
  triggerKind: z.string().min(1),
  actionKind: cyberneticsActionKindSchema,
  requireApproval: z.boolean(),
  approvalLocked: z.boolean(),
  cooldownSeconds: z.number().int().min(0).max(86400),
  maxHops: z.number().int().min(1).max(3),
  config: z.record(z.string(), z.unknown()),
  version: z.number().int().min(1),
  updatedById: uuid.nullable(),
  createdAt: datetime,
  updatedAt: datetime,
});
export type CyberneticsRuleView = z.output<typeof cyberneticsRuleViewSchema>;

export const cyberneticsRuleVersionViewSchema = z.strictObject({
  ruleId: z.string().min(1),
  version: z.number().int().min(1),
  snapshot: z.record(z.string(), z.unknown()),
  actorId: uuid.nullable(),
  createdAt: datetime,
});
export type CyberneticsRuleVersionView = z.output<typeof cyberneticsRuleVersionViewSchema>;

export const cyberneticsEvaluationViewSchema = z.strictObject({
  id: z.number().int().min(1),
  eventId: z.number().int().min(1).nullable(),
  caseKey: z.string().min(1),
  projectId: uuid.nullable(),
  hostNode: z.string().nullable(),
  ruleId: z.string().min(1),
  ruleVersion: z.number().int().min(1),
  causalHop: z.number().int().min(1),
  fingerprint: z.string().min(1),
  verdict: cyberneticsEvaluationVerdictSchema,
  detail: z.string(),
  taskId: uuid.nullable(),
  approvalId: uuid.nullable(),
  createdAt: datetime,
});
export type CyberneticsEvaluationView = z.output<typeof cyberneticsEvaluationViewSchema>;

export const cyberneticsApprovalViewSchema = z.strictObject({
  id: uuid,
  caseKey: z.string().min(1),
  ruleId: z.string().min(1),
  ruleVersion: z.number().int().min(1),
  actionKind: cyberneticsActionKindSchema,
  targetNode: z.string().min(1),
  capability: z.string().nullable(),
  projectId: uuid.nullable(),
  title: z.string().min(1),
  summary: z.string(),
  payload: z.record(z.string(), z.unknown()),
  status: cyberneticsApprovalStatusSchema,
  actorId: uuid.nullable(),
  decisionNote: z.string().nullable(),
  failCount: z.number().int().min(0),
  lastError: z.string().nullable(),
  appliedResult: z.record(z.string(), z.unknown()).nullable(),
  executingAt: datetime.nullable(),
  decidedAt: datetime.nullable(),
  createdAt: datetime,
  updatedAt: datetime,
});
export type CyberneticsApprovalView = z.output<typeof cyberneticsApprovalViewSchema>;

export const ruleIdParamSchema = z.strictObject({
  ruleId: z.string().min(1).max(80),
});

export const approvalIdParamSchema = z.strictObject({
  approvalId: uuid,
});

export const listCyberneticsRulesResponseSchema = z.strictObject({
  rules: z.array(cyberneticsRuleViewSchema),
  activeCooldownCount: z.number().int().min(0),
});

export const getCyberneticsRuleVersionsResponseSchema = z.strictObject({
  ruleId: z.string().min(1),
  versions: z.array(cyberneticsRuleVersionViewSchema),
});

export const updateCyberneticsRuleRequestSchema = z
  .strictObject({
    enabled: z.boolean().optional(),
    cooldownSeconds: z.number().int().min(0).max(86400).optional(),
    requireApproval: z.boolean().optional(),
    description: nonEmptyCleanText(500, "规则描述").optional(),
    config: z.record(z.string(), z.unknown()).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, "至少提供一个要修改的规则字段");
export type UpdateCyberneticsRuleInput = z.output<typeof updateCyberneticsRuleRequestSchema>;

export const updateCyberneticsRuleResponseSchema = z.strictObject({
  rule: cyberneticsRuleViewSchema,
});

export const listCyberneticsEvaluationsQuerySchema = z.strictObject({
  verdict: cyberneticsEvaluationVerdictSchema.optional(),
  ruleId: z.string().min(1).max(80).optional(),
  caseKey: z.string().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
export type ListCyberneticsEvaluationsQuery = z.output<
  typeof listCyberneticsEvaluationsQuerySchema
>;

export const listCyberneticsEvaluationsResponseSchema = z.strictObject({
  evaluations: z.array(cyberneticsEvaluationViewSchema),
});

export const listCyberneticsApprovalsQuerySchema = z.strictObject({
  status: cyberneticsApprovalStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
export type ListCyberneticsApprovalsQuery = z.output<typeof listCyberneticsApprovalsQuerySchema>;

export const listCyberneticsApprovalsResponseSchema = z.strictObject({
  approvals: z.array(cyberneticsApprovalViewSchema),
  pendingCount: z.number().int().min(0),
});

export const createCyberneticsRouteProposalRequestSchema = z.strictObject({
  targetNode: nonEmptyCleanText(40, "目标节点"),
  capability: nonEmptyCleanText(40, "能力名称"),
  providerId: uuid.nullable(),
  providerSlug: nonEmptyCleanText(40, "供应商短名").nullable().optional(),
  model: nonEmptyCleanText(160, "模型标识"),
  params: cyberneticsRouteParamsSchema.optional(),
  note: cleanOptionalText(120, "路由备注").optional(),
  summary: nonEmptyCleanText(500, "路由切换说明"),
});
export type CreateCyberneticsRouteProposalInput = z.output<
  typeof createCyberneticsRouteProposalRequestSchema
>;

export const singleApprovalResponseSchema = z.strictObject({
  approval: cyberneticsApprovalViewSchema,
});

export const approvalDecisionRequestSchema = z.strictObject({
  note: cleanOptionalText(300, "审批备注").optional(),
});
export type ApprovalDecisionInput = z.output<typeof approvalDecisionRequestSchema>;
