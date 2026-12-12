import { ONTOLOGY_OBJECT_TYPES, ONTOLOGY_RELATIONS } from "@nexus/ontology";
import { describe, expect, it } from "vitest";
import {
  field,
  fieldNames,
  json,
  keysOf,
  paramsOf,
  type Operation,
  type Schema,
} from "./contract-shape.ts";
import { API_INFO, contractSources } from "./contract-sources.ts";
import { buildOpenApiDocument } from "./contract.ts";

/**
 * 企业纯粹客观语义本体（Is）OpenAPI 3.1 契约测试（2026-12-12 T-0137，设计 §2.2.3）：
 * 核验 3 条只读 GET user 级路由、零写操作方法、十类实体/六类 O2O 关系谓词枚举、
 * 休谟法则零权限/策略/审批字段与全文档唯一 cookieSession 安全方案锁。
 */

const doc = buildOpenApiDocument(contractSources(), API_INFO);
const paths = doc.paths ?? {};

function op(path: string, method: string): Operation {
  const operation = (paths[path] as Record<string, unknown> | undefined)?.[method];
  if (operation === undefined) throw new Error(`契约里没有 ${method.toUpperCase()} ${path}`);
  return operation as Operation;
}

const ONTOLOGY_OPS: Array<[string, string, string]> = [
  ["/api/v1/ontology/summary", "get", "getOntologySummary"],
  ["/api/v1/ontology/objects", "get", "listOntologyObjects"],
  ["/api/v1/ontology/objects/{objectType}/{objectId}", "get", "getOntologyObject"],
];

describe("客观语义本体 3 条只读路由、休谟法则边界与安全方案锁（设计 §2.2.3）", () => {
  it("/api/v1/ontology 下恰好 3 条只读 GET user 级操作，无任何写方法且全文档唯一 securityScheme 为 cookieSession", () => {
    const entries = Object.entries(paths).filter(
      ([path]) => path === "/api/v1/ontology" || path.startsWith("/api/v1/ontology/"),
    );
    const methods = entries.flatMap(([, item]) => Object.keys(item as Record<string, unknown>));
    expect(methods).toEqual(["get", "get", "get"]);

    for (const [path, method, operationId] of ONTOLOGY_OPS) {
      const o = op(path, method);
      expect(o.operationId).toBe(operationId);
      expect(o["x-auth"], operationId).toBe("user");
      expect(o.security, operationId).toEqual([{ cookieSession: [] }]);
    }

    expect(Object.keys(doc.components?.securitySchemes ?? {})).toEqual(["cookieSession"]);
  });

  it("summary、objects 列表与单对象详情 Schema 覆盖十类实体与六类 O2O 谓词且零权限/策略字段", () => {
    const summaryOp = op("/api/v1/ontology/summary", "get");
    const summary200 = json(summaryOp, "200");
    expect(keysOf(summary200)).toEqual([
      "activeObjects",
      "byObjectType",
      "byRelation",
      "lastProjectedEventId",
      "retiredObjects",
      "totalActiveEdges",
      "totalObjects",
    ]);
    expect(keysOf(field(summary200, "byObjectType"))).toEqual([...ONTOLOGY_OBJECT_TYPES].sort());
    expect(keysOf(field(summary200, "byRelation"))).toEqual([...ONTOLOGY_RELATIONS].sort());
    expect(Object.keys(summaryOp.responses).sort()).toEqual(["200", "401", "500"]);

    const listOp = op("/api/v1/ontology/objects", "get");
    expect(paramsOf(listOp)).toEqual([
      ["lifecycleState", "query", false],
      ["limit", "query", false],
      ["objectType", "query", false],
      ["projectId", "query", false],
      ["q", "query", false],
      ["relation", "query", false],
    ]);
    const listItem = field(json(listOp, "200"), "items").items as Schema;
    expect(keysOf(listItem)).toEqual([
      "attributes",
      "createdAt",
      "firstEventId",
      "lastEventId",
      "lifecycleState",
      "objectId",
      "objectType",
      "projectId",
      "subtitle",
      "title",
      "updatedAt",
      "uri",
    ]);
    expect(Object.keys(listOp.responses).sort()).toEqual(["200", "400", "401", "500"]);

    const detailOp = op("/api/v1/ontology/objects/{objectType}/{objectId}", "get");
    expect(paramsOf(detailOp)).toEqual([
      ["objectId", "path", true],
      ["objectType", "path", true],
    ]);
    expect(keysOf(json(detailOp, "200"))).toEqual([
      "incomingEdges",
      "object",
      "outgoingEdges",
      "snapshots",
    ]);
    expect(Object.keys(detailOp.responses).sort()).toEqual(["200", "400", "401", "404", "500"]);

    // 休谟法则：本体层所有响应契约严禁出现权限/策略/审批字段
    const forbidden = ["role", "permission", "policy", "approval", "approvalId", "verdict"];
    for (const [path, method, operationId] of ONTOLOGY_OPS) {
      const names = fieldNames(json(op(path, method), "200"));
      for (const word of forbidden) {
        expect(names, `${operationId} 不应包含规范裁决字段 ${word}`).not.toContain(word);
      }
    }
  });
});
