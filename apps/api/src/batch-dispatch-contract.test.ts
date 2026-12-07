import { describe, expect, it } from "vitest";
import {
  body,
  field,
  json,
  keysOf,
  literal,
  requiredOf,
  type Operation,
} from "./contract-shape.ts";
import { API_INFO, contractSources } from "./contract-sources.ts";
import { buildOpenApiDocument } from "./contract.ts";

/**
 * 多工程批量派单契约测试（BD-01、BD-02、BD-04、BD-05..BD-08，2026-12-07）。
 * 只读生成的 OpenAPI 3.1 文档，不起数据库。
 */

const doc = buildOpenApiDocument(contractSources(), API_INFO);
const paths = doc.paths ?? {};

function op(path: string, method: string): Operation {
  const operation = (paths[path] as Record<string, unknown> | undefined)?.[method];
  if (operation === undefined) throw new Error(`契约里没有 ${method.toUpperCase()} ${path}`);
  return operation as Operation;
}

/** 递归收集 JSON Schema 内所有属性名（覆盖 properties、items、anyOf 与 discriminatedUnion 产出的 oneOf）。 */
function collectAllFieldNames(schema: unknown, out: string[] = []): string[] {
  if (typeof schema !== "object" || schema === null) return out;
  const record = schema as {
    properties?: Record<string, unknown>;
    items?: unknown;
    anyOf?: unknown[];
    oneOf?: unknown[];
  };
  for (const [name, inner] of Object.entries(record.properties ?? {})) {
    out.push(name);
    collectAllFieldNames(inner, out);
  }
  collectAllFieldNames(record.items, out);
  for (const member of record.anyOf ?? []) collectAllFieldNames(member, out);
  for (const member of record.oneOf ?? []) collectAllFieldNames(member, out);
  return out;
}

const TASK_SUMMARY_KEYS = [
  "createdAt",
  "dedupeKey",
  "id",
  "priority",
  "projectId",
  "source",
  "status",
];

describe("单条路由、访问级别与唯一安全方案（BD-01）", () => {
  it("POST /api/v1/batch-dispatch 为 user + cookieSession，全文档仅 cookieSession 一种安全方案", () => {
    const o = op("/api/v1/batch-dispatch", "post");
    expect(o.operationId).toBe("createBatchDispatch");
    expect(o["x-auth"]).toBe("user");
    expect(o.security).toEqual([{ cookieSession: [] }]);
    expect(Object.keys(doc.components?.securitySchemes ?? {})).toEqual(["cookieSession"]);
    expect(Object.keys(o.responses).sort()).toEqual(["200", "400", "401", "422", "500"]);
  });
});

describe("严格入参、5 键响应与 7 键任务摘要、零敏感键（BD-02、BD-04）", () => {
  it("请求体严格 additionalProperties=false，projectIds 为 1..20 UUID 数组，不含伪造控制键", () => {
    const o = op("/api/v1/batch-dispatch", "post");
    expect(o.requestBody?.required).toBe(true);
    const req = body(o);
    expect(req.additionalProperties).toBe(false);
    expect(keysOf(req)).toEqual(["dedupeKey", "priority", "projectIds", "text"]);
    expect(requiredOf(req).sort()).toEqual(["projectIds", "text"]);

    const projectIds = field(req, "projectIds");
    expect(projectIds.type).toBe("array");
    expect(projectIds.minItems).toBe(1);
    expect(projectIds.maxItems).toBe(20);
    expect(projectIds.items).toMatchObject({ type: "string", format: "uuid" });
    expect(field(req, "priority").enum).toEqual(["low", "normal", "high"]);
  });

  it("200 响应严格 5 键、summary 严格 6 键、5 种 outcome 分支齐全且 BatchTaskSummary 严格 7 键", () => {
    const o = op("/api/v1/batch-dispatch", "post");
    const res200 = json(o, "200");
    expect(res200.additionalProperties).toBe(false);
    expect(keysOf(res200)).toEqual(["batchId", "dedupeKey", "priority", "results", "summary"]);
    expect(requiredOf(res200).sort()).toEqual([
      "batchId",
      "dedupeKey",
      "priority",
      "results",
      "summary",
    ]);

    const summary = field(res200, "summary");
    expect(summary.additionalProperties).toBe(false);
    expect(keysOf(summary)).toEqual([
      "blocked",
      "created",
      "deduplicated",
      "failed",
      "notFound",
      "requested",
    ]);

    const results = field(res200, "results");
    const itemSchema = results.items as Record<string, unknown>;
    const branches = (itemSchema.oneOf ?? itemSchema.anyOf) as Array<Record<string, unknown>>;
    expect(Array.isArray(branches)).toBe(true);
    expect(branches).toHaveLength(5);

    const byOutcome = new Map<string, Record<string, unknown>>();
    for (const branch of branches) {
      expect(branch.additionalProperties).toBe(false);
      const outcome = literal(field(branch, "outcome"));
      expect(typeof outcome).toBe("string");
      byOutcome.set(String(outcome), branch);
    }
    expect([...byOutcome.keys()].sort()).toEqual([
      "blocked",
      "created",
      "deduplicated",
      "failed",
      "not_found",
    ]);

    for (const outcome of ["created", "deduplicated"] as const) {
      const taskSchema = field(byOutcome.get(outcome)!, "task");
      expect(taskSchema.additionalProperties).toBe(false);
      expect(keysOf(taskSchema)).toEqual(TASK_SUMMARY_KEYS);
    }
  });

  it("响应 Schema 全分支绝不含 text/path/root/secret/createdById/sandboxId/waitingReceiptSeq/reason", () => {
    const o = op("/api/v1/batch-dispatch", "post");
    const responseFields = Object.values(o.responses).flatMap((response) =>
      Object.values(response.content ?? {}).flatMap((media) => collectAllFieldNames(media.schema)),
    );
    for (const forbidden of [
      "text",
      "path",
      "root",
      "secret",
      "createdById",
      "sandboxId",
      "waitingReceiptSeq",
      "reason",
    ]) {
      expect(responseFields, `响应 Schema 不应含 ${forbidden}`).not.toContain(forbidden);
    }
  });
});
