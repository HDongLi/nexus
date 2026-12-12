import pino from "pino";
import { describe, expect, it } from "vitest";
import { createApp } from "./app.ts";
import { body, field, json, keysOf, type Operation } from "./contract-shape.ts";
import { API_INFO, contractSources } from "./contract-sources.ts";
import { buildOpenApiDocument } from "./contract.ts";

/**
 * 在途任务球权计分牌契约测试（2026-12-10 T-0120，设计 3A §3.1 & §3.4）：
 * 核验 7 条 /api/v1/stalker/* 路由（2026-12-12 T-0135 加子单派生）、静态路径注册顺序、唯一 cookieSession 安全方案锁，
 * 以及正式退役的旧路径 POST /api/letters 与 POST /api/receipt 不在契约内且回 404 not_found。
 */

const doc = buildOpenApiDocument(contractSources(), API_INFO);
const paths = doc.paths ?? {};

function op(path: string, method: string): Operation {
  const operation = (paths[path] as Record<string, unknown> | undefined)?.[method];
  if (operation === undefined) throw new Error(`契约里没有 ${method.toUpperCase()} ${path}`);
  return operation as Operation;
}

const STALKER_OPS: Array<[string, string, string]> = [
  ["/api/v1/stalker/my-ball", "get", "listMyBallStalkerItems"],
  ["/api/v1/stalker/overdue", "get", "listOverdueStalkerItems"],
  ["/api/v1/stalker/metrics", "get", "getStalkerMarkovMetrics"],
  ["/api/v1/stalker/steps", "post", "recordStalkerStep"],
  ["/api/v1/stalker/items", "get", "listStalkerItems"],
  ["/api/v1/stalker/items/{itemId}/subitems", "post", "createStalkerSubitem"],
  ["/api/v1/stalker/items/{itemId}", "get", "getStalkerItem"],
];

describe("Stalker 7 条路由、静态路径次序与顶层唯一安全方案锁（设计 3A §3.4）", () => {
  it("7 条路由全部为 user 级 cookieSession；静态路径全部排在 /items/{itemId} 之前；全文档唯一 securityScheme 为 cookieSession", () => {
    const stalkerPaths = Object.keys(paths).filter((p) => p.startsWith("/api/v1/stalker/"));
    expect(stalkerPaths).toEqual([
      "/api/v1/stalker/my-ball",
      "/api/v1/stalker/overdue",
      "/api/v1/stalker/metrics",
      "/api/v1/stalker/steps",
      "/api/v1/stalker/items",
      "/api/v1/stalker/items/{itemId}/subitems",
      "/api/v1/stalker/items/{itemId}",
    ]);

    for (const [path, method, operationId] of STALKER_OPS) {
      const o = op(path, method);
      expect(o.operationId).toBe(operationId);
      expect(o["x-auth"], operationId).toBe("user");
      expect(o.security, operationId).toEqual([{ cookieSession: [] }]);
    }

    expect(Object.keys(doc.components?.securitySchemes ?? {})).toEqual(["cookieSession"]);
  });

  it("正式退役旧路径 POST /api/letters 与 POST /api/receipt：OpenAPI 不声明且运行时统一回 404 not_found", async () => {
    expect(paths["/api/letters"]).toBeUndefined();
    expect(paths["/api/v1/letters"]).toBeUndefined();
    expect(paths["/api/receipt"]).toBeUndefined();

    const { app } = createApp({
      log: pino({ enabled: false }),
      modules: [],
      verify: async () => undefined,
    });

    for (const retiredPath of ["/api/letters", "/api/receipt"]) {
      const res = await app.request(retiredPath, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: "done", report: "retired" }),
      });
      expect(res.status, retiredPath).toBe(404);
      const payload = (await res.json()) as { error?: { code?: string } };
      expect(payload.error?.code, retiredPath).toBe("not_found");
    }
  });

  it("请求体与响应 Schema 严格匹配五元组、步进链与吸收马尔可夫统计形状", () => {
    const myBallRes = json(op("/api/v1/stalker/my-ball", "get"), "200");
    expect(keysOf(myBallRes)).toEqual(["counts", "items"]);
    expect(keysOf(field(myBallRes, "counts"))).toEqual(["myBall", "overdue"]);

    const metricsRes = json(op("/api/v1/stalker/metrics", "get"), "200");
    // 2026-12-12 T-0135：违约二分计数在顶层与 metrics 并列，内层形状不变
    expect(keysOf(metricsRes)).toEqual(["metrics", "pledgeBreachCount", "unacceptedTimeoutCount"]);
    expect(keysOf(field(metricsRes, "metrics"))).toEqual([
      "absorptionByState",
      "computable",
      "expectedStepsByState",
      "fundamentalMatrix",
      "reason",
      "sampleSize",
      "transitionCounts8x8",
    ]);

    const stepOp = op("/api/v1/stalker/steps", "post");
    expect(body(stepOp).additionalProperties).toBe(false);
    expect(keysOf(body(stepOp))).toEqual([
      "ballWith",
      "correlationKey",
      "deadlineAt",
      "direction",
      "idempotencyKey",
      "projectId",
      "resolution",
      "summary",
      "title",
      "toState",
    ]);
    expect(field(body(stepOp), "direction").enum).toEqual(["up", "peer", "down"]);
    expect(keysOf(json(stepOp, "201"))).toEqual(["deduplicated", "item"]);

    const itemRes = json(op("/api/v1/stalker/items/{itemId}", "get"), "200");
    expect(keysOf(itemRes)).toEqual(["item", "parent", "steps", "subitems"]);
    const itemKeys = keysOf(field(itemRes, "item"));
    for (const key of ["executionStage", "hasPledged", "breachKind", "parentItemId"]) {
      expect(itemKeys, key).toContain(key);
    }
    expect(field(field(itemRes, "item"), "ballKind").enum).toEqual([
      "system_admin",
      "project_admin",
      "agent_role",
      "submitter",
      "none",
    ]);

    const subOp = op("/api/v1/stalker/items/{itemId}/subitems", "post");
    expect(body(subOp).additionalProperties).toBe(false);
    expect(keysOf(body(subOp))).toEqual([
      "ballWith",
      "deadlineAt",
      "idempotencyKey",
      "kind",
      "summary",
      "title",
    ]);
    expect(field(body(subOp), "kind").enum).toEqual(["request", "query"]);
    expect(keysOf(json(subOp, "201"))).toEqual(["deduplicated", "item", "parent"]);
  });
});
