import { describe, expect, it } from "vitest";
import { body, field, fieldNames, json, keysOf, type Operation } from "./contract-shape.ts";
import { API_INFO, contractSources } from "./contract-sources.ts";
import { buildOpenApiDocument } from "./contract.ts";

/**
 * 纯粹文献馆与 R223 外部事件入库契约测试（2026-12-10 T-0120，设计 3A §4.1 & §4.3）：
 * 核验 11 条路由（2 条 public Bearer 入库 + 4 条 user 案卷/溯源/打标 + 5 条 admin 令牌管理）、
 * 顶层唯一 cookieSession 安全方案锁及零散列/密钥字段泄漏。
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
  ["/api/v1/literature/cases", "get", "listLiteratureCases"],
  ["/api/v1/literature/cases/{caseId}", "get", "getLiteratureCase"],
  ["/api/v1/literature/cases/{caseId}/why", "get", "getLiteratureCaseWhy"],
  ["/api/v1/literature/cases/{caseId}/feedback", "put", "tagLiteratureCaseFeedback"],
];

const ADMIN_TOKEN_OPS: Array<[string, string, string]> = [
  ["/api/v1/literature/tokens", "get", "listLiteratureTokens"],
  ["/api/v1/literature/tokens", "post", "createLiteratureToken"],
  ["/api/v1/literature/tokens/{tokenId}", "patch", "updateLiteratureToken"],
  ["/api/v1/literature/tokens/{tokenId}/rotate", "post", "rotateLiteratureToken"],
  ["/api/v1/literature/tokens/{tokenId}", "delete", "revokeLiteratureToken"],
];

describe("Literature 11 条路由、访问级别与顶层唯一安全方案锁（设计 3A §4.3）", () => {
  it("2 条入库路由为 public 零 security、4 条案卷路由为 user、5 条令牌路由为 admin；全文档唯一 securityScheme 为 cookieSession", () => {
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

  it("R223 双路径请求/响应一致；/why 四层因果与人工反馈打标严格闭合", () => {
    for (const [path] of PUBLIC_INGEST_OPS) {
      const ingestOp = op(path, "post");
      expect(body(ingestOp).additionalProperties).toBe(false);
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

    const whyRes = json(op("/api/v1/literature/cases/{caseId}/why", "get"), "200");
    expect(keysOf(field(whyRes, "layers"))).toEqual(["decision", "judgment", "outcome", "signal"]);

    const tagOp = op("/api/v1/literature/cases/{caseId}/feedback", "put");
    expect(body(tagOp).additionalProperties).toBe(false);
    expect(field(body(tagOp), "verdict").enum).toEqual(["valid", "false_positive"]);
  });

  it("令牌列表、更新及案卷查询响应绝不暴露 secret 或 tokenHash", () => {
    for (const [path, method] of [
      ["/api/v1/literature/tokens", "get"],
      ["/api/v1/literature/tokens/{tokenId}", "patch"],
      ["/api/v1/literature/cases", "get"],
      ["/api/v1/literature/cases/{caseId}", "get"],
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
