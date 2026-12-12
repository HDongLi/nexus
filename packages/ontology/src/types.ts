/**
 * 企业纯粹客观事实本体（Is）核心分类与物理属性枚举（2026-12-12 T-0133，设计 §2.1）。
 * 严守休谟法则：本包仅描述客观实体类型、O2O 拓扑关系谓词、延续体生命周期与工具对外部状态的物理改变分级，
 * 不承载任何角色策略、调用放行规则或人工确认状态。
 */
import { z } from "zod";

/** 十类规范客观实体延续体类型（覆盖既有 7 类锚点并扩展能力目录与组织岗位 3 类）。 */
export const ONTOLOGY_OBJECT_TYPES = [
  "project",
  "host",
  "release",
  "feedback",
  "sandbox",
  "ai_route",
  "mcp_server",
  "skill",
  "agent_role",
  "external",
] as const;

export type OntologyObjectType = (typeof ONTOLOGY_OBJECT_TYPES)[number];

export const ONTOLOGY_OBJECT_TYPE_LABELS: Readonly<Record<OntologyObjectType, string>> =
  Object.freeze({
    project: "工程",
    host: "主机",
    release: "发布单",
    feedback: "意见反馈",
    sandbox: "沙盒",
    ai_route: "AI 路由",
    mcp_server: "MCP 服务器",
    skill: "技能",
    agent_role: "智能体岗位",
    external: "外部实体",
  });

export const ontologyObjectTypeSchema = z.enum(ONTOLOGY_OBJECT_TYPES);

const ONTOLOGY_OBJECT_TYPE_SET: ReadonlySet<string> = new Set<string>(ONTOLOGY_OBJECT_TYPES);

export function isOntologyObjectType(value: unknown): value is OntologyObjectType {
  return typeof value === "string" && ONTOLOGY_OBJECT_TYPE_SET.has(value);
}

/** 六类对象对对象（O2O）有向客观语义关系谓词。 */
export const ONTOLOGY_RELATIONS = [
  "deployed_on", // 发布单/工程 部署于 主机
  "bound_to", // 发布单/意见/沙盒/职能节点/绑定 归属或绑定于 工程/主机
  "governed_by", // 下级工程或职能节点 受督导于 上级职能节点
  "exposes_tool", // 工程 装配暴露 MCP 服务器或 Skill
  "routes_via", // AI 路由对象 经由 模型提供商路由
  "collaborates_with", // 组织拓扑节点 横向协同 另一节点
] as const;

export type OntologyRelation = (typeof ONTOLOGY_RELATIONS)[number];

export const ONTOLOGY_RELATION_LABELS: Readonly<Record<OntologyRelation, string>> = Object.freeze({
  deployed_on: "部署于",
  bound_to: "绑定于",
  governed_by: "受督导于",
  exposes_tool: "装配暴露",
  routes_via: "路由经由",
  collaborates_with: "横向协同",
});

export const ontologyRelationSchema = z.enum(ONTOLOGY_RELATIONS);

const ONTOLOGY_RELATION_SET: ReadonlySet<string> = new Set<string>(ONTOLOGY_RELATIONS);

export function isOntologyRelation(value: unknown): value is OntologyRelation {
  return typeof value === "string" && ONTOLOGY_RELATION_SET.has(value);
}

/** 延续体（Continuant）生命周期客观存续状态。 */
export const ONTOLOGY_LIFECYCLE_STATES = ["active", "retired"] as const;

export type OntologyLifecycleState = (typeof ONTOLOGY_LIFECYCLE_STATES)[number];

export const ONTOLOGY_LIFECYCLE_STATE_LABELS: Readonly<Record<OntologyLifecycleState, string>> =
  Object.freeze({
    active: "活跃",
    retired: "已退役",
  });

export const ontologyLifecycleStateSchema = z.enum(ONTOLOGY_LIFECYCLE_STATES);

const ONTOLOGY_LIFECYCLE_STATE_SET: ReadonlySet<string> = new Set<string>(
  ONTOLOGY_LIFECYCLE_STATES,
);

export function isOntologyLifecycleState(value: unknown): value is OntologyLifecycleState {
  return typeof value === "string" && ONTOLOGY_LIFECYCLE_STATE_SET.has(value);
}

/**
 * 工具客观物理可变性分级（2026-12-12 T-0133）：
 * 纯事实属性，仅刻画调用该工具对外部持久化状态造成的物理作用性质，不含谁可调用的规范裁决。
 */
export const ONTOLOGY_TOOL_MUTABILITIES = [
  "read_only", // 只读查询：不修改外部系统持久化状态
  "reversible_write", // 可逆写入：创建草稿、发评论或可幂等回滚的常规写操作
  "critical_write", // 高危关键写：不可逆删除、资金/账本变更、生产配置改写等高影响写操作
] as const;

export type OntologyToolMutability = (typeof ONTOLOGY_TOOL_MUTABILITIES)[number];

export const ONTOLOGY_TOOL_MUTABILITY_LABELS: Readonly<Record<OntologyToolMutability, string>> =
  Object.freeze({
    read_only: "只读查询",
    reversible_write: "可逆写入",
    critical_write: "高危关键写",
  });

export const ontologyToolMutabilitySchema = z.enum(ONTOLOGY_TOOL_MUTABILITIES);

const ONTOLOGY_TOOL_MUTABILITY_SET: ReadonlySet<string> = new Set<string>(
  ONTOLOGY_TOOL_MUTABILITIES,
);

export function isOntologyToolMutability(value: unknown): value is OntologyToolMutability {
  return typeof value === "string" && ONTOLOGY_TOOL_MUTABILITY_SET.has(value);
}
