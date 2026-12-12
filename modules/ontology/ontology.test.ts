import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  canonicalJson,
  createEmptyOntologySummary,
  getOntologyObjectParams,
  getOntologyObjectResponse,
  getOntologySummaryResponse,
  listOntologyObjectsQuery,
  listOntologyObjectsResponse,
  ontologyContract,
  planOntologyProjection,
} from "./index.ts";

/**
 * 客观语义本体纯函数投影规则与只读契约单元测试（2026-12-12 T-0134，设计 §2.2）。
 * 覆盖全部 10 类客观实体、6 类 O2O 关系谓词、生命周期平滑退役、自跳过与 OpenAPI 3.1 JSON Schema 转换。
 */

const PROJ_A = "00000000-0000-4000-8000-000000000001";
const PROJ_B = "00000000-0000-4000-8000-000000000002";
const HOST_1 = "00000000-0000-4000-8000-000000000011";
const REL_1 = "00000000-0000-4000-8000-000000000021";
const FB_1 = "00000000-0000-4000-8000-000000000031";
const SB_1 = "00000000-0000-4000-8000-000000000041";
const PROV_1 = "00000000-0000-4000-8000-000000000051";
const SKILL_G = "00000000-0000-4000-8000-000000000061";
const SKILL_P = "00000000-0000-4000-8000-000000000062";
const MCP_G = "00000000-0000-4000-8000-000000000071";
const MCP_P = "00000000-0000-4000-8000-000000000072";
const ACTOR = "00000000-0000-4000-8000-000000000099";

describe("ontologyContract & Zod OpenAPI 3.1 兼容性", () => {
  it("三条只读 GET user 路由静态路径严格排在参数路径之前", () => {
    expect(ontologyContract.name).toBe("ontology");
    expect(ontologyContract.routes.map((r) => [r.access, r.route.method, r.route.path])).toEqual([
      ["user", "get", "/api/v1/ontology/summary"],
      ["user", "get", "/api/v1/ontology/objects"],
      ["user", "get", "/api/v1/ontology/objects/{objectType}/{objectId}"],
    ]);
  });

  it("全部请求与响应 Schema 可无损转换为 JSON Schema 且空摘要含完整 10 类对象与 6 类谓词键", () => {
    for (const schema of [
      getOntologySummaryResponse,
      listOntologyObjectsQuery,
      listOntologyObjectsResponse,
      getOntologyObjectParams,
      getOntologyObjectResponse,
    ]) {
      expect(() => z.toJSONSchema(schema)).not.toThrow();
    }
    const empty = createEmptyOntologySummary(42);
    expect(getOntologySummaryResponse.parse(empty)).toEqual(empty);
    expect(Object.keys(empty.byObjectType)).toHaveLength(10);
    expect(Object.keys(empty.byRelation)).toHaveLength(6);
  });

  it("canonicalJson 对不同键插入顺序产出完全一致的规范串", () => {
    expect(canonicalJson({ b: 2, a: [true, { y: "1", x: "0" }], c: undefined })).toBe(
      canonicalJson({ a: [true, { x: "0", y: "1" }], b: 2 }),
    );
  });
});

describe("planOntologyProjection 纯函数事件物化规则", () => {
  it("自跳过 ontology.* 事件及未知无关事件", () => {
    expect(
      planOntologyProjection({ source: "ontology", type: "ontology.cursor.synced", payload: {} })
        .skipped,
    ).toBe(true);
    expect(
      planOntologyProjection({ source: "system", type: "system.ping.checked", payload: {} })
        .skipped,
    ).toBe(true);
  });

  it("projects 与 servers 事件覆盖创建、探活翻转与删除退役", () => {
    const created = planOntologyProjection({
      source: "projects",
      type: "projects.project.created",
      subject: PROJ_A,
      payload: { projectId: PROJ_A, slug: "billing-core", actorId: ACTOR },
    });
    expect(created.objects[0]).toMatchObject({
      uri: `nx://project/${PROJ_A}`,
      lifecycleState: "active",
      title: "billing-core",
    });

    const deleted = planOntologyProjection({
      source: "projects",
      type: "projects.project.deleted",
      payload: { projectId: PROJ_A, slug: "billing-core", actorId: ACTOR },
    });
    expect(deleted.objects[0]?.lifecycleState).toBe("retired");
    expect(deleted.retireEdges[0]).toMatchObject({
      uri: `nx://project/${PROJ_A}`,
      direction: "both",
      alsoByProjectId: PROJ_A,
    });

    const unreachable = planOntologyProjection({
      source: "servers",
      type: "servers.server.unreachable",
      payload: { serverId: HOST_1 },
    });
    expect(unreachable.objects[0]).toMatchObject({
      uri: `nx://host/${HOST_1}`,
      attributesPatch: { reachability: "unreachable" },
    });

    const hostDel = planOntologyProjection({
      source: "servers",
      type: "servers.server.deleted",
      payload: { serverId: HOST_1, name: "host-alpha", actorId: ACTOR },
    });
    expect(hostDel.objects[0]?.lifecycleState).toBe("retired");
    expect(hostDel.retireEdges[0]).toMatchObject({ uri: `nx://host/${HOST_1}`, direction: "both" });
  });

  it("deploy.binding 与 deploy.release 物化 bound_to / deployed_on 边并在 succeeded 时激活工程部署边", () => {
    const bindDel = planOntologyProjection({
      source: "deploy",
      type: "deploy.binding.deleted",
      payload: {
        bindingId: "00000000-0000-4000-8000-000000000081",
        projectId: PROJ_A,
        serverId: HOST_1,
        actorId: ACTOR,
      },
    });
    expect(bindDel.edges[0]).toMatchObject({
      fromUri: `nx://project/${PROJ_A}`,
      relation: "bound_to",
      toUri: `nx://host/${HOST_1}`,
      lifecycleState: "retired",
    });

    const relOk = planOntologyProjection({
      source: "deploy",
      type: "deploy.release.succeeded",
      payload: {
        releaseId: REL_1,
        projectId: PROJ_A,
        serverId: HOST_1,
        commit: "a".repeat(40),
        trigger: "person",
        durationMs: 1200,
      },
    });
    expect(relOk.edges.map((e) => [e.fromUri, e.relation, e.toUri])).toEqual([
      [`nx://release/${REL_1}`, "bound_to", `nx://project/${PROJ_A}`],
      [`nx://release/${REL_1}`, "deployed_on", `nx://host/${HOST_1}`],
      [`nx://project/${PROJ_A}`, "deployed_on", `nx://host/${HOST_1}`],
    ]);
  });

  it("feedback.item 与 sessions.sandbox 在完结/合入时置 retired，退回时恢复 active", () => {
    const fbDone = planOntologyProjection({
      source: "feedback",
      type: "feedback.item.completed",
      payload: { itemId: FB_1, projectId: PROJ_A, taskId: REL_1, mergeCommit: "" },
    });
    expect(fbDone.objects[0]?.lifecycleState).toBe("retired");

    const fbBack = planOntologyProjection({
      source: "feedback",
      type: "feedback.item.returned",
      payload: { itemId: FB_1, projectId: PROJ_A, taskId: REL_1, cause: "failed" },
    });
    expect(fbBack.objects[0]?.lifecycleState).toBe("active");

    const sbMerged = planOntologyProjection({
      source: "sessions",
      type: "sessions.sandbox.merged",
      payload: {
        sandboxId: SB_1,
        projectId: PROJ_A,
        task: "fix-order",
        mergeCommit: "b".repeat(40),
        commits: 1,
      },
    });
    expect(sbMerged.objects[0]).toMatchObject({
      uri: `nx://sandbox/${SB_1}`,
      lifecycleState: "retired",
    });
  });

  it("ai-gateway.route.upserted 从 subject 解析 capability 并与 cybernetics.route.applied 共建 routes_via", () => {
    const upserted = planOntologyProjection({
      source: "ai-gateway",
      type: "ai-gateway.route.upserted",
      subject: "text",
      payload: { actorId: ACTOR, created: true, model: "qwen-max", providerId: PROV_1, params: {} },
    });
    expect(upserted.objects[0]?.uri).toBe("nx://ai_route/local:text");
    expect(upserted.edges[0]).toMatchObject({
      fromUri: "nx://ai_route/local:text",
      relation: "routes_via",
      toUri: `nx://external/provider:${PROV_1}`,
      lifecycleState: "active",
    });

    const applied = planOntologyProjection({
      source: "cybernetics",
      type: "cybernetics.route.applied",
      payload: {
        approvalId: REL_1,
        caseKey: "gw:edge-01",
        ruleId: "rule-1",
        ruleVersion: 1,
        targetNode: "edge-01",
        capability: "code",
        providerId: PROV_1,
        model: "deepseek-coder",
        actorId: ACTOR,
        title: "切换路由",
        summary: "已应用",
      },
    });
    expect(applied.objects[0]?.uri).toBe("nx://ai_route/edge-01:code");
  });

  it("mcp-gateway 物化客观 mutability、exposes_tool 边与全局绑定集合同步", () => {
    const globalSkill = planOntologyProjection({
      source: "mcp-gateway",
      type: "mcp-gateway.catalog.skill.upserted",
      payload: {
        skillId: SKILL_G,
        slug: "sql-audit",
        enabled: true,
        actorId: ACTOR,
        title: "登记",
        summary: "SQL 审计",
        severity: "info",
      },
    });
    expect(globalSkill.objects[0]?.defaultAttributes).toMatchObject({
      scope: "global",
      mutability: "read_only",
    });

    const projSkillDel = planOntologyProjection({
      source: "mcp-gateway",
      type: "mcp-gateway.project.skill.deleted",
      payload: {
        projectId: PROJ_A,
        skillId: SKILL_P,
        slug: "helper",
        actorId: ACTOR,
        caseKey: `mcp:${PROJ_A}`,
        title: "移除",
        summary: "已移除",
        severity: "info",
      },
    });
    expect(projSkillDel.edges[0]?.lifecycleState).toBe("retired");

    const projServer = planOntologyProjection({
      source: "mcp-gateway",
      type: "mcp-gateway.project.server.upserted",
      payload: {
        projectId: PROJ_A,
        serverId: MCP_P,
        slug: "ledger-writer",
        transport: "http",
        hasSecret: true,
        enabled: true,
        mutability: "critical_write",
        targetObjectTypes: ["project", "external"],
        actorId: ACTOR,
        caseKey: `mcp:${PROJ_A}`,
        title: "登记高危 MCP",
        summary: "HTTP · 账本写入器",
        severity: "info",
      },
    });
    expect(projServer.objects[0]?.attributesPatch).toMatchObject({
      mutability: "critical_write",
      targetObjectTypes: ["project", "external"],
    });
    expect(projServer.edges[0]).toMatchObject({
      fromUri: `nx://project/${PROJ_A}`,
      relation: "exposes_tool",
      toUri: `nx://mcp_server/${MCP_P}`,
    });

    const bindings = planOntologyProjection({
      source: "mcp-gateway",
      type: "mcp-gateway.project.bindings.updated",
      payload: {
        projectId: PROJ_A,
        globalSkillIds: [SKILL_G],
        globalServerIds: [MCP_G],
        actorId: ACTOR,
        caseKey: `mcp:${PROJ_A}`,
        title: "绑定",
        summary: "2项",
        severity: "info",
      },
    });
    expect(bindings.syncGlobalBindings[0]?.activeGlobalToolUris).toEqual([
      `nx://skill/${SKILL_G}`,
      `nx://mcp_server/${MCP_G}`,
    ]);
  });

  it("agent-topology 映射 responseSlaSeconds、supervises -> governed_by 与 collaborates_with，遥测维护 bound_to", () => {
    const roleNode = planOntologyProjection({
      source: "agent-topology",
      type: "agent-topology.node.created",
      payload: {
        nodeId: "func:lead-01",
        name: "架构督导岗",
        functionalRole: "domain_lead",
        domainCategory: "core",
        hostProjectId: PROJ_B,
        responseSlaSeconds: 900,
        enabled: true,
        actorId: ACTOR,
      },
    });
    expect(roleNode.objects[0]).toMatchObject({
      uri: "nx://agent_role/func:lead-01",
      projectId: PROJ_B,
      attributesPatch: { responseSlaSeconds: 900 },
    });

    const supervises = planOntologyProjection({
      source: "agent-topology",
      type: "agent-topology.edge.created",
      payload: {
        edgeId: REL_1,
        fromNodeId: "func:lead-01",
        toNodeId: `project:${PROJ_A}`,
        edgeKind: "supervises",
        actorId: ACTOR,
      },
    });
    expect(supervises.edges[0]).toMatchObject({
      fromUri: `nx://project/${PROJ_A}`,
      relation: "governed_by",
      toUri: "nx://agent_role/func:lead-01",
    });

    const collaborates = planOntologyProjection({
      source: "agent-topology",
      type: "agent-topology.edge.created",
      payload: {
        edgeId: FB_1,
        fromNodeId: "func:lead-01",
        toNodeId: "func:ops-02",
        edgeKind: "collaborates",
        actorId: ACTOR,
      },
    });
    expect(collaborates.edges[0]).toMatchObject({
      fromUri: "nx://agent_role/func:lead-01",
      relation: "collaborates_with",
      toUri: "nx://agent_role/func:ops-02",
    });

    const telemetry = planOntologyProjection({
      source: "literature",
      type: "literature.telemetry.ingested",
      payload: { hostNode: "edge-node-01", projectId: PROJ_A, projectSlug: "billing-core" },
    });
    expect(telemetry.edges[0]).toMatchObject({
      fromUri: `nx://project/${PROJ_A}`,
      relation: "bound_to",
      toUri: "nx://host/edge-node-01",
    });
  });
});
