import { describe, expect, it } from "vitest";
import {
  body,
  field,
  fieldNames,
  json,
  keysOf,
  paramsOf,
  requiredOf,
  type Operation,
} from "./contract-shape.ts";
import { API_INFO, contractSources } from "./contract-sources.ts";
import { buildOpenApiDocument } from "./contract.ts";

type JsonSchema = ReturnType<typeof body>;

/**
 * 纯粹文献馆、R223 外部事件入库、相变双轨 5×5 矩阵、多业务域数组与十类 nx:// 本体对象契约测试
 * （2026-12-10 T-0120，2026-12-11 T-0125，2026-12-12 T-0136 升级至 27 键摘要、10 类对象与 phaseMatrix）：
 * 核验 13 条路由（2 条 public Bearer 入库 + 6 条 user 分面/案卷/溯源/打标/分类校准 + 5 条 admin 令牌管理）、
 * 顶层唯一 cookieSession 安全方案锁、精确 Schema 键数及零散列/密钥字段泄漏。
 */

const doc = buildOpenApiDocument(contractSources(), API_INFO);
const paths = doc.paths ?? {};

function op(path: string, method: string): Operation {
  const operation = (paths[path] as Record<string, unknown> | undefined)?.[method];
  if (operation === undefined) throw new Error(`契约里没有 ${method.toUpperCase()} ${path}`);
  return operation as Operation;
}

const PUBLIC_INGEST_OPS: Array<[string, string, string]> = [
  ["/api/v1/literature/ingest", "post", "ingestLiteratureEvent"],
  ["/api/event", "post", "ingestExternalEventCompat"],
];

const USER_CASE_OPS: Array<[string, string, string]> = [
  ["/api/v1/literature/facets", "get", "getLiteratureFacets"],
  ["/api/v1/literature/cases", "get", "listLiteratureCases"],
  ["/api/v1/literature/cases/{caseId}", "get", "getLiteratureCase"],
  ["/api/v1/literature/cases/{caseId}/why", "get", "getLiteratureCaseWhy"],
  ["/api/v1/literature/cases/{caseId}/feedback", "put", "tagLiteratureCaseFeedback"],
  ["/api/v1/literature/cases/{caseId}/taxonomy", "patch", "updateLiteratureCaseTaxonomy"],
];

const ADMIN_TOKEN_OPS: Array<[string, string, string]> = [
  ["/api/v1/literature/tokens", "get", "listLiteratureTokens"],
  ["/api/v1/literature/tokens", "post", "createLiteratureToken"],
  ["/api/v1/literature/tokens/{tokenId}", "patch", "updateLiteratureToken"],
  ["/api/v1/literature/tokens/{tokenId}/rotate", "post", "rotateLiteratureToken"],
  ["/api/v1/literature/tokens/{tokenId}", "delete", "revokeLiteratureToken"],
];

const EXPECTED_OBJECT_TYPES = [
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
];

const EXPECTED_INTENT_GENRES = ["creation", "evolution", "remediation", "incident", "governance"];

describe("Literature 13 条路由、访问级别与顶层唯一安全方案锁（设计 §4.1–§4.2）", () => {
  it("2 条入库路由为 public 零 security、6 条分面与案卷路由为 user、5 条令牌路由为 admin；唯一 securityScheme 为 cookieSession", () => {
    for (const [path, method, operationId] of PUBLIC_INGEST_OPS) {
      const o = op(path, method);
      expect(o.operationId).toBe(operationId);
      expect(o["x-auth"], operationId).toBe("public");
      expect(o.security, operationId).toBeUndefined();
    }

    for (const [path, method, operationId] of USER_CASE_OPS) {
      const o = op(path, method);
      expect(o.operationId).toBe(operationId);
      expect(o["x-auth"], operationId).toBe("user");
      expect(o.security, operationId).toEqual([{ cookieSession: [] }]);
    }

    for (const [path, method, operationId] of ADMIN_TOKEN_OPS) {
      const o = op(path, method);
      expect(o.operationId).toBe(operationId);
      expect(o["x-auth"], operationId).toBe("admin");
      expect(o.security, operationId).toEqual([{ cookieSession: [] }]);
    }

    expect(Object.keys(doc.components?.securitySchemes ?? {})).toEqual(["cookieSession"]);
  });

  it("R223 双路径请求 14 键（含 10 类本体 objects）与响应 5 键闭合；案卷摘要 27 键、查询 14 键、/why 15 键", () => {
    for (const [path] of PUBLIC_INGEST_OPS) {
      const ingestOp = op(path, "post");
      const reqBody = body(ingestOp);
      expect(reqBody.additionalProperties).toBe(false);
      expect(keysOf(reqBody)).toHaveLength(14);
      expect(requiredOf(reqBody).sort()).toEqual(["externalId", "kind", "title"]);
      const objItem = field(reqBody, "objects").items as JsonSchema;
      expect(objItem.additionalProperties).toBe(false);
      expect(keysOf(objItem)).toEqual(["label", "objectId", "objectType"]);
      expect(requiredOf(objItem).sort()).toEqual(["objectId", "objectType"]);
      expect(field(objItem, "objectType").enum).toEqual(EXPECTED_OBJECT_TYPES);

      expect(keysOf(json(ingestOp, "201"))).toEqual([
        "caseId",
        "caseKey",
        "deduplicated",
        "entryId",
        "redacted",
      ]);
      expect(Object.keys(ingestOp.responses).sort()).toEqual([
        "200",
        "201",
        "400",
        "401",
        "403",
        "413",
        "422",
        "429",
        "500",
      ]);
    }

    const listOp = op("/api/v1/literature/cases", "get");
    const queryParams = paramsOf(listOp);
    expect(queryParams).toHaveLength(14);
    const flatParamTokens = queryParams.flatMap(([a, b]) => [a, b]);
    expect(flatParamTokens).toEqual(
      expect.arrayContaining([
        "businessDomain",
        "intentGenre",
        "objectId",
        "objectType",
        "objectUri",
      ]),
    );

    const caseSummary = field(json(listOp, "200"), "cases").items as JsonSchema;
    expect(caseSummary.additionalProperties).toBe(false);
    expect(keysOf(caseSummary)).toHaveLength(27);
    expect(requiredOf(caseSummary)).toHaveLength(27);
    expect(field(caseSummary, "originIntent").enum).toEqual(EXPECTED_INTENT_GENRES);
    expect(field(caseSummary, "intentGenre").enum).toEqual(EXPECTED_INTENT_GENRES);
    expect(field(caseSummary, "businessDomains").type).toBe("array");
    const viewObj = field(caseSummary, "objects").items as JsonSchema;
    expect(keysOf(viewObj)).toEqual(["createdAt", "label", "objectId", "objectType", "objectUri"]);
    expect(requiredOf(viewObj)).toHaveLength(5);

    const whyRes = json(op("/api/v1/literature/cases/{caseId}/why", "get"), "200");
    expect(whyRes.additionalProperties).toBe(false);
    expect(keysOf(whyRes)).toHaveLength(15);
    expect(requiredOf(whyRes)).toHaveLength(15);
    expect(field(whyRes, "originIntent").enum).toEqual(EXPECTED_INTENT_GENRES);
    expect(field(whyRes, "businessDomains").type).toBe("array");
    expect(keysOf(field(whyRes, "layers"))).toEqual(["decision", "judgment", "outcome", "signal"]);

    const tagOp = op("/api/v1/literature/cases/{caseId}/feedback", "put");
    expect(body(tagOp).additionalProperties).toBe(false);
    expect(field(body(tagOp), "verdict").enum).toEqual(["valid", "false_positive"]);
  });

  it("分面聚合 GET /facets（含 10 类对象与 5×5 phaseMatrix）及 PATCH .../taxonomy 契约严格闭合", () => {
    const facetsOp = op("/api/v1/literature/facets", "get");
    expect(paramsOf(facetsOp)).toEqual([["projectId", "query", false]]);
    const facetsRes = json(facetsOp, "200");
    expect(facetsRes.additionalProperties).toBe(false);
    expect(keysOf(facetsRes)).toEqual([
      "byBusinessDomain",
      "byIntentGenre",
      "byObjectType",
      "byVerdict",
      "phaseMatrix",
      "totalCases",
    ]);
    expect(keysOf(field(facetsRes, "byIntentGenre"))).toEqual([...EXPECTED_INTENT_GENRES].sort());
    expect(keysOf(field(facetsRes, "byVerdict"))).toEqual(["false_positive", "untagged", "valid"]);
    expect(keysOf(field(facetsRes, "byObjectType"))).toEqual([...EXPECTED_OBJECT_TYPES].sort());

    const phaseMatrix = field(facetsRes, "phaseMatrix");
    expect(phaseMatrix.additionalProperties).toBe(false);
    expect(keysOf(phaseMatrix)).toEqual([
      "counts5x5",
      "escalatedCases",
      "genres",
      "probabilities5x5",
    ]);
    expect(requiredOf(phaseMatrix)).toHaveLength(4);

    const taxOp = op("/api/v1/literature/cases/{caseId}/taxonomy", "patch");
    const taxBody = body(taxOp);
    expect(taxBody.additionalProperties).toBe(false);
    expect(keysOf(taxBody)).toEqual(["businessDomain", "intentGenre"]);
    expect(Object.keys(taxOp.responses).sort()).toEqual([
      "200",
      "400",
      "401",
      "403",
      "404",
      "422",
      "500",
    ]);
    expect(keysOf(field(json(taxOp, "200"), "case"))).toHaveLength(27);
  });

  it("令牌列表、更新、分面与案卷查询/校准响应绝不暴露 secret 或 tokenHash", () => {
    for (const [path, method] of [
      ["/api/v1/literature/tokens", "get"],
      ["/api/v1/literature/tokens/{tokenId}", "patch"],
      ["/api/v1/literature/facets", "get"],
      ["/api/v1/literature/cases", "get"],
      ["/api/v1/literature/cases/{caseId}", "get"],
      ["/api/v1/literature/cases/{caseId}/why", "get"],
      ["/api/v1/literature/cases/{caseId}/feedback", "put"],
      ["/api/v1/literature/cases/{caseId}/taxonomy", "patch"],
    ] as const) {
      const o = op(path, method);
      const names = Object.values(o.responses).flatMap((r) =>
        Object.values(r.content ?? {}).flatMap((m) => fieldNames(m.schema)),
      );
      expect(names, `${method} ${path}`).not.toContain("secret");
      expect(names, `${method} ${path}`).not.toContain("tokenHash");
    }
  });
});
