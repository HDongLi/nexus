import { describe, expect, it } from "vitest";
import {
  body,
  field,
  json,
  keysOf,
  paramsOf,
  type Operation,
  type Schema,
} from "./contract-shape.ts";
import { API_INFO, contractSources } from "./contract-sources.ts";
import { buildOpenApiDocument } from "./contract.ts";

/**
 * 全系统职能 Agent 组织拓扑 OpenAPI 3.1 契约测试（2026-12-11 T-0129，设计 §4.1）：
 * 只读生成的契约文档、零数据库启动，核验 9 条 /api/v1/agent-topology* 路由、x-auth 访问级别、
 * 请求/响应严格 Schema 键集合与全文档唯一 cookieSession 安全方案锁。
 */

const doc = buildOpenApiDocument(contractSources(), API_INFO);
const paths = doc.paths ?? {};

function op(path: string, method: string): Operation {
  const operation = (paths[path] as Record<string, unknown> | undefined)?.[method];
  if (operation === undefined) throw new Error(`契约里没有 ${method.toUpperCase()} ${path}`);
  return operation as Operation;
}

const TOPOLOGY_OPS: Array<[string, string, string, "admin" | "user"]> = [
  ["/api/v1/agent-topology", "get", "getAgentTopology", "admin"],
  ["/api/v1/agent-topology/dispatch", "post", "dispatchAgentTopologyTask", "admin"],
  ["/api/v1/agent-topology/edges", "post", "createAgentTopologyEdge", "admin"],
  ["/api/v1/agent-topology/edges/{edgeId}", "delete", "deleteAgentTopologyEdge", "admin"],
  [
    "/api/v1/agent-topology/projects/{projectId}/lineage",
    "get",
    "getProjectAgentTopologyLineage",
    "user",
  ],
  ["/api/v1/agent-topology/nodes", "post", "createAgentTopologyNode", "admin"],
  ["/api/v1/agent-topology/nodes/{nodeId}/lineage", "get", "getNodeAgentTopologyLineage", "user"],
  ["/api/v1/agent-topology/nodes/{nodeId}", "patch", "updateAgentTopologyNode", "admin"],
  ["/api/v1/agent-topology/nodes/{nodeId}", "delete", "deleteAgentTopologyNode", "admin"],
];

describe("组织拓扑 9 条路由、两级访问级别与顶层唯一安全方案锁（design.md §4.1）", () => {
  it("/api/v1/agent-topology 下恰好 9 条操作，x-auth 精确匹配且全文档唯一 securityScheme 为 cookieSession", () => {
    const methods = Object.entries(paths)
      .filter(
        ([path]) => path === "/api/v1/agent-topology" || path.startsWith("/api/v1/agent-topology/"),
      )
      .flatMap(([, item]) => Object.keys(item as Record<string, unknown>));
    expect(methods).toHaveLength(9);

    for (const [path, method, operationId, expectedAuth] of TOPOLOGY_OPS) {
      const o = op(path, method);
      expect(o.operationId).toBe(operationId);
      expect(o["x-auth"], operationId).toBe(expectedAuth);
      expect(o.security, operationId).toEqual([{ cookieSession: [] }]);
    }

    expect(Object.keys(doc.components?.securitySchemes ?? {})).toEqual(["cookieSession"]);
  });

  it("全图、职能节点/拓扑边 CRUD、血缘查询与受控派单请求/响应严格对象及状态码匹配 design.md §4.1", () => {
    const getTopo = op("/api/v1/agent-topology", "get");
    expect(keysOf(json(getTopo, "200"))).toEqual(["edges", "nodes", "summary"]);
    expect(keysOf(field(json(getTopo, "200"), "summary"))).toEqual([
      "collaboratesEdgeCount",
      "currentMaxNodeDepth",
      "enabledFunctionalNodeCount",
      "functionalNodeCount",
      "maxAllowedEdgeHops",
      "maxAllowedNodeDepth",
      "projectNodeCount",
      "residentProcessCount",
      "supervisesEdgeCount",
    ]);
    expect(Object.keys(getTopo.responses).sort()).toEqual(["200", "401", "403", "500"]);

    const createNode = op("/api/v1/agent-topology/nodes", "post");
    expect(body(createNode).additionalProperties).toBe(false);
    expect(keysOf(body(createNode))).toEqual([
      "charterPrompt",
      "domainCategory",
      "enabled",
      "functionalRole",
      "hostProjectId",
      "inheritedSkills",
      "name",
      "responseSlaSeconds",
      "sortOrder",
    ]);
    expect(field(body(createNode), "functionalRole").enum).toEqual([
      "executive",
      "domain_lead",
      "triage",
      "security_reviewer",
      "ops_inspector",
    ]);
    expect(keysOf(json(createNode, "201"))).toEqual(["inspection", "node"]);
    expect(Object.keys(createNode.responses).sort()).toEqual([
      "201",
      "400",
      "401",
      "403",
      "409",
      "422",
      "500",
    ]);

    const patchNode = op("/api/v1/agent-topology/nodes/{nodeId}", "patch");
    expect(paramsOf(patchNode)).toEqual([["nodeId", "path", true]]);
    expect(body(patchNode).additionalProperties).toBe(false);
    expect(Object.keys(patchNode.responses).sort()).toEqual([
      "200",
      "400",
      "401",
      "403",
      "404",
      "409",
      "422",
      "500",
    ]);

    const delNode = op("/api/v1/agent-topology/nodes/{nodeId}", "delete");
    expect(keysOf(json(delNode, "200"))).toEqual(["ok", "removedEdgeCount"]);
    expect(Object.keys(delNode.responses).sort()).toEqual([
      "200",
      "400",
      "401",
      "403",
      "404",
      "500",
    ]);

    const createEdge = op("/api/v1/agent-topology/edges", "post");
    expect(body(createEdge).additionalProperties).toBe(false);
    expect(keysOf(body(createEdge))).toEqual(["edgeKind", "fromNodeId", "label", "toNodeId"]);
    expect(field(body(createEdge), "edgeKind").enum).toEqual(["supervises", "collaborates"]);
    expect(Object.keys(createEdge.responses).sort()).toEqual([
      "201",
      "400",
      "401",
      "403",
      "404",
      "409",
      "500",
    ]);

    const delEdge = op("/api/v1/agent-topology/edges/{edgeId}", "delete");
    expect(paramsOf(delEdge)).toEqual([["edgeId", "path", true]]);
    expect(keysOf(json(delEdge, "200"))).toEqual(["ok"]);

    for (const lineageOp of [
      op("/api/v1/agent-topology/projects/{projectId}/lineage", "get"),
      op("/api/v1/agent-topology/nodes/{nodeId}/lineage", "get"),
    ]) {
      const lineageSchema = field(json(lineageOp, "200"), "lineage") as Schema;
      expect(keysOf(lineageSchema)).toEqual([
        "ancestors",
        "compiledCharter",
        "domainCategory",
        "effectiveSkills",
        "enabled",
        "functionalRole",
        "kind",
        "level",
        "name",
        "nodeId",
        "peerCollaborators",
      ]);
      expect(Object.keys(lineageOp.responses).sort()).toEqual([
        "200",
        "400",
        "401",
        "403",
        "404",
        "500",
      ]);
    }

    const dispatchOp = op("/api/v1/agent-topology/dispatch", "post");
    expect(body(dispatchOp).additionalProperties).toBe(false);
    expect(keysOf(body(dispatchOp))).toEqual([
      "deadlineMinutes",
      "dedupeKey",
      "fromNodeId",
      "goalSummary",
      "hop",
      "priority",
      "speechAct",
      "toNodeId",
    ]);
    expect(keysOf(field(json(dispatchOp, "201"), "dispatch"))).toEqual([
      "caseKey",
      "compiledText",
      "deadlineAt",
      "deadlineMinutes",
      "deduplicated",
      "direction",
      "dispatchId",
      "edgeId",
      "edgeKind",
      "effectiveSkills",
      "fromNodeId",
      "hop",
      "projectId",
      "responseSlaSeconds",
      "speechAct",
      "taskId",
      "toNodeId",
    ]);
    expect(Object.keys(dispatchOp.responses).sort()).toEqual([
      "200",
      "201",
      "400",
      "401",
      "403",
      "404",
      "409",
      "422",
      "500",
    ]);
  });
});
