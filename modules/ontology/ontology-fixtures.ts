import type { OntologyCaller } from "./index.ts";

/**
 * 客观语义本体集成测试确定性事件夹具与测试调用方身份（2026-12-12 T-0134）。
 * 从 ontology.integration.test.ts 拆出以严守单文件 <= 400 行铁律；全文件零开发依赖与零真实脱敏风险数据。
 */

export const PROJ_A = "10000000-0000-4000-8000-000000000001";
export const PROJ_B = "10000000-0000-4000-8000-000000000002";
export const PROJ_TEMP = "10000000-0000-4000-8000-000000000003";
export const HOST_SHARED = "10000000-0000-4000-8000-000000000011";
export const REL_A = "10000000-0000-4000-8000-000000000021";
export const FB_A = "10000000-0000-4000-8000-000000000031";
export const SB_A = "10000000-0000-4000-8000-000000000041";
export const PROV_1 = "10000000-0000-4000-8000-000000000051";
export const SKILL_G1 = "10000000-0000-4000-8000-000000000061";
export const SKILL_G2 = "10000000-0000-4000-8000-000000000062";
export const MCP_G1 = "10000000-0000-4000-8000-000000000071";
export const MCP_PROJ_A = "10000000-0000-4000-8000-000000000072";
export const ACTOR = "10000000-0000-4000-8000-000000000099";

export const SYS_ADMIN: OntologyCaller = { id: ACTOR, isAdmin: true, groupIds: [] };
export const PROJ_A_ADMIN: OntologyCaller = {
  id: "10000000-0000-4000-8000-000000000088",
  isAdmin: false,
  groupIds: [],
};
export const REGULAR_USER: OntologyCaller = {
  id: "10000000-0000-4000-8000-000000000077",
  isAdmin: false,
  groupIds: [],
};

export type SeedEvent = readonly [source: string, type: string, payload: unknown, subject?: string];

export const INITIAL_EVENTS: readonly SeedEvent[] = [
  [
    "projects",
    "projects.project.created",
    { projectId: PROJ_A, slug: "billing-core", actorId: ACTOR },
    PROJ_A,
  ],
  [
    "projects",
    "projects.project.updated",
    {
      projectId: PROJ_A,
      slug: "billing-core",
      actorId: ACTOR,
      changes: { displayName: { from: "billing-core", to: "结算核心系统" } },
    },
    PROJ_A,
  ],
  [
    "projects",
    "projects.project.created",
    { projectId: PROJ_B, slug: "order-portal", actorId: ACTOR },
    PROJ_B,
  ],
  [
    "servers",
    "servers.server.created",
    { serverId: HOST_SHARED, name: "shared-host-01", actorId: ACTOR },
    HOST_SHARED,
  ],
  ["servers", "servers.server.reachable", { serverId: HOST_SHARED }, HOST_SHARED],
  [
    "projects",
    "projects.project.created",
    { projectId: PROJ_TEMP, slug: "temp-lab", actorId: ACTOR },
    PROJ_TEMP,
  ],
  [
    "deploy",
    "deploy.binding.created",
    {
      bindingId: "10000000-0000-4000-8000-000000000101",
      projectId: PROJ_TEMP,
      serverId: HOST_SHARED,
      actorId: ACTOR,
    },
  ],
  [
    "projects",
    "projects.project.deleted",
    { projectId: PROJ_TEMP, slug: "temp-lab", actorId: ACTOR },
    PROJ_TEMP,
  ],
  [
    "deploy",
    "deploy.binding.created",
    {
      bindingId: "10000000-0000-4000-8000-000000000102",
      projectId: PROJ_A,
      serverId: HOST_SHARED,
      actorId: ACTOR,
    },
  ],
  [
    "deploy",
    "deploy.binding.created",
    {
      bindingId: "10000000-0000-4000-8000-000000000103",
      projectId: PROJ_B,
      serverId: HOST_SHARED,
      actorId: ACTOR,
    },
  ],
  [
    "deploy",
    "deploy.release.succeeded",
    {
      releaseId: REL_A,
      projectId: PROJ_A,
      serverId: HOST_SHARED,
      commit: "c".repeat(40),
      trigger: "person",
      durationMs: 950,
    },
    REL_A,
  ],
  [
    "feedback",
    "feedback.item.created",
    { itemId: FB_A, projectId: PROJ_A, type: "bug", actorId: ACTOR },
    FB_A,
  ],
  [
    "feedback",
    "feedback.item.completed",
    { itemId: FB_A, projectId: PROJ_A, taskId: REL_A, mergeCommit: "" },
    FB_A,
  ],
  [
    "feedback",
    "feedback.item.returned",
    { itemId: FB_A, projectId: PROJ_A, taskId: REL_A, cause: "failed" },
    FB_A,
  ],
];

export const POST_FEEDBACK_EVENTS: readonly SeedEvent[] = [
  ["feedback", "feedback.item.rejected", { itemId: FB_A, projectId: PROJ_A, actorId: ACTOR }, FB_A],
  [
    "sessions",
    "sessions.sandbox.created",
    {
      sandboxId: SB_A,
      projectId: PROJ_A,
      task: "repair-ledger",
      branch: "t-repair",
      baseCommit: "d".repeat(40),
    },
    SB_A,
  ],
  [
    "sessions",
    "sessions.sandbox.merged",
    {
      sandboxId: SB_A,
      projectId: PROJ_A,
      task: "repair-ledger",
      mergeCommit: "e".repeat(40),
      commits: 2,
    },
    SB_A,
  ],
  [
    "ai-gateway",
    "ai-gateway.provider.created",
    {
      actorId: ACTOR,
      slug: "domestic-llm",
      name: "国产主力模型商",
      baseUrl: "https://llm.internal/v1",
      apiKeyEnvVar: "",
      supportsStreamUsage: true,
      modelCount: 2,
    },
    PROV_1,
  ],
  [
    "ai-gateway",
    "ai-gateway.route.upserted",
    { actorId: ACTOR, created: true, model: "qwen-plus", providerId: PROV_1, params: {} },
    "text",
  ],
  [
    "mcp-gateway",
    "mcp-gateway.catalog.skill.upserted",
    {
      skillId: SKILL_G1,
      slug: "sql-review",
      enabled: true,
      actorId: ACTOR,
      title: "登记 sql-review",
      summary: "SQL 审查",
      severity: "info",
    },
    SKILL_G1,
  ],
  [
    "mcp-gateway",
    "mcp-gateway.catalog.skill.upserted",
    {
      skillId: SKILL_G2,
      slug: "doc-style",
      enabled: true,
      actorId: ACTOR,
      title: "登记 doc-style",
      summary: "文档规范",
      severity: "info",
    },
    SKILL_G2,
  ],
  [
    "mcp-gateway",
    "mcp-gateway.catalog.server.upserted",
    {
      serverId: MCP_G1,
      slug: "metrics-reader",
      transport: "http",
      hasSecret: false,
      enabled: true,
      mutability: "read_only",
      actorId: ACTOR,
      title: "登记 metrics-reader",
      summary: "HTTP · 指标只读",
      severity: "info",
    },
    MCP_G1,
  ],
  [
    "mcp-gateway",
    "mcp-gateway.project.server.upserted",
    {
      projectId: PROJ_A,
      serverId: MCP_PROJ_A,
      slug: "ledger-writer",
      transport: "http",
      hasSecret: true,
      enabled: true,
      mutability: "critical_write",
      targetObjectTypes: ["project", "external"],
      actorId: ACTOR,
      caseKey: `mcp:${PROJ_A}`,
      title: "登记 ledger-writer",
      summary: "HTTP · 账本写入",
      severity: "info",
    },
    MCP_PROJ_A,
  ],
  [
    "mcp-gateway",
    "mcp-gateway.project.bindings.updated",
    {
      projectId: PROJ_A,
      globalSkillIds: [SKILL_G1, SKILL_G2],
      globalServerIds: [MCP_G1],
      actorId: ACTOR,
      caseKey: `mcp:${PROJ_A}`,
      title: "初次绑定",
      summary: "3项",
      severity: "info",
    },
  ],
  [
    "mcp-gateway",
    "mcp-gateway.project.bindings.updated",
    {
      projectId: PROJ_A,
      globalSkillIds: [SKILL_G1],
      globalServerIds: [],
      actorId: ACTOR,
      caseKey: `mcp:${PROJ_A}`,
      title: "收敛绑定",
      summary: "1项",
      severity: "info",
    },
  ],
  [
    "agent-topology",
    "agent-topology.node.created",
    {
      nodeId: "func:exec-00",
      name: "总控治理岗",
      functionalRole: "executive",
      domainCategory: "finance",
      hostProjectId: null,
      responseSlaSeconds: 600,
      enabled: true,
      actorId: ACTOR,
    },
  ],
  [
    "agent-topology",
    "agent-topology.node.created",
    {
      nodeId: "func:lead-01",
      name: "结算领域负责岗",
      functionalRole: "domain_lead",
      domainCategory: "finance",
      hostProjectId: null,
      responseSlaSeconds: 1200,
      enabled: true,
      actorId: ACTOR,
    },
  ],
  [
    "agent-topology",
    "agent-topology.node.created",
    {
      nodeId: "func:ops-02",
      name: "巡检协同岗",
      functionalRole: "ops_inspector",
      domainCategory: "finance",
      hostProjectId: null,
      responseSlaSeconds: null,
      enabled: true,
      actorId: ACTOR,
    },
  ],
  [
    "agent-topology",
    "agent-topology.edge.created",
    {
      edgeId: "10000000-0000-4000-8000-000000000201",
      fromNodeId: "func:exec-00",
      toNodeId: "func:lead-01",
      edgeKind: "supervises",
      actorId: ACTOR,
    },
  ],
  [
    "agent-topology",
    "agent-topology.edge.created",
    {
      edgeId: "10000000-0000-4000-8000-000000000202",
      fromNodeId: "func:lead-01",
      toNodeId: `project:${PROJ_A}`,
      edgeKind: "supervises",
      actorId: ACTOR,
    },
  ],
  [
    "agent-topology",
    "agent-topology.edge.created",
    {
      edgeId: "10000000-0000-4000-8000-000000000203",
      fromNodeId: "func:lead-01",
      toNodeId: "func:ops-02",
      edgeKind: "collaborates",
      actorId: ACTOR,
    },
  ],
];
