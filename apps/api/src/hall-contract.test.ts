import { describe, expect, it } from "vitest";
import { field, json, keysOf, type Operation } from "./contract-shape.ts";
import { API_INFO, contractSources } from "./contract-sources.ts";
import { buildOpenApiDocument } from "./contract.ts";

/**
 * 名人堂极简占位模块契约测试（2026-12-10 T-0120，设计 3B §2）：
 * 核验 GET /api/v1/hall/status 只读占位契约与全文档唯一 cookieSession 安全方案锁。
 */

const doc = buildOpenApiDocument(contractSources(), API_INFO);
const paths = doc.paths ?? {};

function op(path: string, method: string): Operation {
  const operation = (paths[path] as Record<string, unknown> | undefined)?.[method];
  if (operation === undefined) throw new Error(`契约里没有 ${method.toUpperCase()} ${path}`);
  return operation as Operation;
}

describe("Hall 名人堂占位契约测试（设计 3B §2）", () => {
  it("GET /api/v1/hall/status 为 user 级 cookieSession，返回严格 3 键占位对象，顶层唯一 securityScheme 为 cookieSession", () => {
    const statusOp = op("/api/v1/hall/status", "get");
    expect(statusOp.operationId).toBe("getHallStatus");
    expect(statusOp["x-auth"]).toBe("user");
    expect(statusOp.security).toEqual([{ cookieSession: [] }]);
    expect(Object.keys(statusOp.responses).sort()).toEqual(["200", "401", "500"]);

    const res200 = json(statusOp, "200");
    expect(res200.additionalProperties).toBe(false);
    expect(keysOf(res200)).toEqual(["enabled", "status", "summary"]);
    expect(field(res200, "status").enum ?? [field(res200, "status").const]).toEqual([
      "placeholder",
    ]);
    expect(field(res200, "enabled").enum ?? [field(res200, "enabled").const]).toEqual([false]);

    expect(Object.keys(doc.components?.securitySchemes ?? {})).toEqual(["cookieSession"]);
  });
});
