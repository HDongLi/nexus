import {
  STALKER_DEFAULT_MAX_HOPS,
  stalkerActorDirectionSchema,
  stalkerMatrixStateSchema,
} from "@nexus/stalker";
import { z } from "zod";

/**
 * 组织拓扑模块纯数据 HTTP 契约 Schema 与领域常量（2026-12-11 T-0129，铁律 5、设计 §2.1、§3、§4.1）。
 * 仅依赖 zod 与 @nexus/stalker，生成契约时零数据库 I/O。
 */

export const TOPOLOGY_MAX_NODE_DEPTH = 4;
export const TOPOLOGY_MAX_EDGE_HOPS = STALKER_DEFAULT_MAX_HOPS; // 3
export const RESPONSE_SLA_SECONDS_MIN = 60;
export const RESPONSE_SLA_SECONDS_MAX = 86_400;
export const responseSlaSecondsSchema = z
  .number()
  .int()
  .min(RESPONSE_SLA_SECONDS_MIN)
  .max(RESPONSE_SLA_SECONDS_MAX);

export const FUNCTIONAL_ROLES = [
  "executive",
  "domain_lead",
  "triage",
  "security_reviewer",
  "ops_inspector",
] as const;
export type FunctionalRole = (typeof FUNCTIONAL_ROLES)[number];
export const functionalRoleSchema = z.enum(FUNCTIONAL_ROLES);

export const FUNCTIONAL_ROLE_LABELS: Readonly<Record<FunctionalRole, string>> = {
  executive: "全局总控节点",
  domain_lead: "业务域主管节点",
  triage: "跨工程分诊节点",
  security_reviewer: "安全合规审查节点",
  ops_inspector: "跨机可用性巡检节点",
};

export const FUNCTIONAL_ROLE_PRIORITY: Readonly<Record<FunctionalRole, number>> = {
  executive: 0,
  domain_lead: 1,
  security_reviewer: 2,
  ops_inspector: 3,
  triage: 4,
};

export const TOPOLOGY_SWIMLANES = ["top_global", "mid_domain", "bottom_project"] as const;
export type TopologySwimlane = (typeof TOPOLOGY_SWIMLANES)[number];
export const topologySwimlaneSchema = z.enum(TOPOLOGY_SWIMLANES);

export function swimlaneForFunctionalRole(role: FunctionalRole): "top_global" | "mid_domain" {
  return role === "domain_lead" ? "mid_domain" : "top_global";
}

export const TOPOLOGY_NODE_KINDS = ["functional", "project"] as const;
export type TopologyNodeKind = (typeof TOPOLOGY_NODE_KINDS)[number];
export const topologyNodeKindSchema = z.enum(TOPOLOGY_NODE_KINDS);

export const TOPOLOGY_EDGE_KINDS = ["supervises", "collaborates"] as const;
export type TopologyEdgeKind = (typeof TOPOLOGY_EDGE_KINDS)[number];
export const topologyEdgeKindSchema = z.enum(TOPOLOGY_EDGE_KINDS);

export const dispatchPrioritySchema = z.enum(["low", "normal", "high"]);
export type DispatchPriority = z.output<typeof dispatchPrioritySchema>;

const uuid = z.string().uuid();
const datetime = z.iso.datetime();

function hasNul(value: string): boolean {
  return value.includes("\u0000");
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function codepointCount(value: string): number {
  return [...value].length;
}

const nonEmptySingleLine = (maxCodepoints: number, label: string) =>
  z
    .string()
    .refine((s) => !hasControlChar(s), `${label}不能含控制字符`)
    .refine((s) => s.trim().length >= 1, `${label}不能为空`)
    .refine(
      (s) => codepointCount(s.trim()) <= maxCodepoints,
      `${label}最多 ${String(maxCodepoints)} 个字符`,
    );

const cleanMultilineText = (maxCodepoints: number, label: string) =>
  z
    .string()
    .refine((s) => !hasNul(s), `${label}不能含空字符`)
    .refine(
      (s) => codepointCount(s.trim()) <= maxCodepoints,
      `${label}最多 ${String(maxCodepoints)} 个字符`,
    );

export const domainCategorySchema = z
  .string()
  .refine((s) => !hasControlChar(s), "业务域分类不能含控制字符")
  .refine((s) => codepointCount(s.trim()) <= 32, "业务域分类最多 32 个字符");

export const skillItemSchema = nonEmptySingleLine(64, "能力标签");
export const inheritedSkillsInputSchema = z.array(skillItemSchema).max(32);

export const topologyNodeIdSchema = z
  .string()
  .refine((s) => !hasControlChar(s), "节点标识不能含控制字符")
  .refine((s) => s.trim().length >= 1 && s.trim().length <= 100, "节点标识长度须在 1..100 之间");

export const topologyInspectionSchema = z.strictObject({
  hits: z.array(z.strictObject({ type: z.string().min(1), count: z.number().int().min(1) })),
});

export const functionalTopologyNodeSchema = z.strictObject({
  nodeId: z.string(),
  kind: z.literal("functional"),
  name: z.string(),
  functionalRole: functionalRoleSchema,
  swimlane: z.enum(["top_global", "mid_domain"]),
  domainCategory: z.string(),
  charterPrompt: z.string(),
  inheritedSkills: z.array(z.string()),
  hostProjectId: uuid.nullable(),
  responseSlaSeconds: responseSlaSecondsSchema.nullable(),
  enabled: z.boolean(),
  sortOrder: z.number().int(),
  level: z.number().int().min(1).max(TOPOLOGY_MAX_NODE_DEPTH),
  createdById: uuid.nullable(),
  createdAt: datetime,
  updatedAt: datetime,
});
export type FunctionalTopologyNodeView = z.output<typeof functionalTopologyNodeSchema>;

export const projectTopologyNodeSchema = z.strictObject({
  nodeId: z.string(),
  kind: z.literal("project"),
  projectId: uuid,
  slug: z.string(),
  name: z.string(),
  avatar: z.string(),
  swimlane: z.literal("bottom_project"),
  domainCategory: z.string(),
  enabled: z.literal(true),
  level: z.number().int().min(1).max(TOPOLOGY_MAX_NODE_DEPTH),
  openQueueCount: z.number().int().min(0),
  activeStalkerCount: z.number().int().min(0),
  pendingBallCount: z.number().int().min(0),
  overdueCount: z.number().int().min(0),
  createdAt: datetime,
  updatedAt: datetime,
});
export type ProjectTopologyNodeView = z.output<typeof projectTopologyNodeSchema>;

export const topologyNodeViewSchema = z.discriminatedUnion("kind", [
  functionalTopologyNodeSchema,
  projectTopologyNodeSchema,
]);
export type TopologyNodeView = z.output<typeof topologyNodeViewSchema>;

export const topologyEdgeViewSchema = z.strictObject({
  id: uuid,
  fromNodeId: z.string(),
  toNodeId: z.string(),
  edgeKind: topologyEdgeKindSchema,
  label: z.string(),
  createdById: uuid.nullable(),
  createdAt: datetime,
});
export type TopologyEdgeView = z.output<typeof topologyEdgeViewSchema>;

export const topologySummarySchema = z.strictObject({
  functionalNodeCount: z.number().int().min(0),
  enabledFunctionalNodeCount: z.number().int().min(0),
  projectNodeCount: z.number().int().min(0),
  supervisesEdgeCount: z.number().int().min(0),
  collaboratesEdgeCount: z.number().int().min(0),
  currentMaxNodeDepth: z.number().int().min(0).max(TOPOLOGY_MAX_NODE_DEPTH),
  maxAllowedNodeDepth: z.literal(TOPOLOGY_MAX_NODE_DEPTH),
  maxAllowedEdgeHops: z.literal(TOPOLOGY_MAX_EDGE_HOPS),
  residentProcessCount: z.literal(0),
});
export type TopologySummaryView = z.output<typeof topologySummarySchema>;

export const getAgentTopologyResponse = z.strictObject({
  nodes: z.array(topologyNodeViewSchema),
  edges: z.array(topologyEdgeViewSchema),
  summary: topologySummarySchema,
});
export type GetAgentTopologyResponse = z.output<typeof getAgentTopologyResponse>;

export const createTopologyNodeRequest = z.strictObject({
  name: nonEmptySingleLine(80, "职能节点名称"),
  functionalRole: functionalRoleSchema,
  domainCategory: domainCategorySchema.optional(),
  charterPrompt: cleanMultilineText(4_000, "职责宪章摘要").optional(),
  inheritedSkills: inheritedSkillsInputSchema.optional(),
  hostProjectId: uuid.nullable().optional(),
  responseSlaSeconds: responseSlaSecondsSchema.nullable().optional(),
  enabled: z.boolean().optional(),
  sortOrder: z.number().int().min(-10_000).max(10_000).optional(),
});
export type CreateTopologyNodeInput = z.output<typeof createTopologyNodeRequest>;

export const updateTopologyNodeRequest = z
  .strictObject({
    name: nonEmptySingleLine(80, "职能节点名称").optional(),
    functionalRole: functionalRoleSchema.optional(),
    domainCategory: domainCategorySchema.optional(),
    charterPrompt: cleanMultilineText(4_000, "职责宪章摘要").optional(),
    inheritedSkills: inheritedSkillsInputSchema.optional(),
    hostProjectId: uuid.nullable().optional(),
    responseSlaSeconds: responseSlaSecondsSchema.nullable().optional(),
    enabled: z.boolean().optional(),
    sortOrder: z.number().int().min(-10_000).max(10_000).optional(),
  })
  .refine(
    (obj) => Object.values(obj).some((val) => val !== undefined),
    "至少需要提供一个待修改字段",
  );
export type UpdateTopologyNodeInput = z.output<typeof updateTopologyNodeRequest>;

export const mutateTopologyNodeResponse = z.strictObject({
  node: functionalTopologyNodeSchema,
  inspection: topologyInspectionSchema.optional(),
});

export const deleteTopologyNodeResponse = z.strictObject({
  ok: z.literal(true),
  removedEdgeCount: z.number().int().min(0),
});

export const createTopologyEdgeRequest = z.strictObject({
  fromNodeId: topologyNodeIdSchema,
  toNodeId: topologyNodeIdSchema,
  edgeKind: topologyEdgeKindSchema,
  label: z
    .string()
    .refine((s) => !hasControlChar(s), "连线说明不能含控制字符")
    .refine((s) => codepointCount(s.trim()) <= 120, "连线说明最多 120 个字符")
    .optional(),
});
export type CreateTopologyEdgeInput = z.output<typeof createTopologyEdgeRequest>;

export const createTopologyEdgeResponse = z.strictObject({
  edge: topologyEdgeViewSchema,
});

export const deleteTopologyEdgeResponse = z.strictObject({
  ok: z.literal(true),
});

export const topologyLineageAncestorSchema = z.strictObject({
  nodeId: z.string(),
  name: z.string(),
  functionalRole: functionalRoleSchema,
  domainCategory: z.string(),
  level: z.number().int().min(1).max(TOPOLOGY_MAX_NODE_DEPTH),
  distance: z.number().int().min(1).max(TOPOLOGY_MAX_EDGE_HOPS),
  charterPrompt: z.string(),
  inheritedSkills: z.array(z.string()),
});
export type TopologyLineageAncestor = z.output<typeof topologyLineageAncestorSchema>;

export const topologyPeerCollaboratorSchema = z.strictObject({
  nodeId: z.string(),
  kind: topologyNodeKindSchema,
  name: z.string(),
  functionalRole: functionalRoleSchema.nullable(),
  domainCategory: z.string(),
  edgeId: uuid,
  label: z.string(),
});
export type TopologyPeerCollaborator = z.output<typeof topologyPeerCollaboratorSchema>;

export const topologyLineageViewSchema = z.strictObject({
  nodeId: z.string(),
  kind: topologyNodeKindSchema,
  name: z.string(),
  functionalRole: functionalRoleSchema.nullable(),
  domainCategory: z.string(),
  level: z.number().int().min(1).max(TOPOLOGY_MAX_NODE_DEPTH),
  enabled: z.boolean(),
  ancestors: z.array(topologyLineageAncestorSchema),
  peerCollaborators: z.array(topologyPeerCollaboratorSchema),
  effectiveSkills: z.array(z.string()),
  compiledCharter: z.string(),
});
export type TopologyLineageView = z.output<typeof topologyLineageViewSchema>;

export const getTopologyLineageResponse = z.strictObject({
  lineage: topologyLineageViewSchema,
});

export const dispatchTopologyTaskRequest = z.strictObject({
  fromNodeId: topologyNodeIdSchema,
  toNodeId: topologyNodeIdSchema,
  speechAct: stalkerMatrixStateSchema,
  goalSummary: cleanMultilineText(4_000, "事项执行目标").refine(
    (s) => s.trim().length >= 1,
    "事项执行目标不能为空",
  ),
  hop: z.number().int().min(1).max(20).optional(),
  deadlineMinutes: z.number().int().min(1).max(10_080).optional(),
  priority: dispatchPrioritySchema.optional(),
  dedupeKey: nonEmptySingleLine(120, "派单判重键").optional(),
});
export type DispatchTopologyTaskInput = z.output<typeof dispatchTopologyTaskRequest>;

export const topologyDispatchResultSchema = z.strictObject({
  dispatchId: uuid,
  taskId: uuid,
  caseKey: z.string(),
  projectId: uuid,
  fromNodeId: z.string(),
  toNodeId: z.string(),
  edgeId: uuid,
  edgeKind: topologyEdgeKindSchema,
  direction: stalkerActorDirectionSchema,
  speechAct: stalkerMatrixStateSchema,
  hop: z.number().int().min(1).max(TOPOLOGY_MAX_EDGE_HOPS),
  responseSlaSeconds: responseSlaSecondsSchema.nullable(),
  deadlineMinutes: z.number().int().min(1),
  deadlineAt: datetime,
  compiledText: z.string(),
  effectiveSkills: z.array(z.string()),
  deduplicated: z.boolean(),
});
export type TopologyDispatchResult = z.output<typeof topologyDispatchResultSchema>;

export const dispatchTopologyTaskResponse = z.strictObject({
  dispatch: topologyDispatchResultSchema,
  inspection: topologyInspectionSchema.optional(),
});

export const topologyEdgeIdParam = z.strictObject({ edgeId: uuid });
export const topologyProjectIdParam = z.strictObject({ projectId: uuid });
export const topologyNodeIdParam = z.strictObject({ nodeId: topologyNodeIdSchema });
