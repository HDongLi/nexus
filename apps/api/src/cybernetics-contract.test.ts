import { describe, expect, it } from "vitest";
import { body, field, json, keysOf, type Operation, type Schema } from "./contract-shape.ts";
import { API_INFO, contractSources } from "./contract-sources.ts";
import { buildOpenApiDocument } from "./contract.ts";

/**
 * 去官僚化控制芯核契约测试（2026-12-10 T-0121，设计 3B §4.4）：
 * 只读生成的 OpenAPI 3.1 文档，核验 8 条 /api/v1/cybernetics/* admin 路由、
 * 请求/响应严格 Schema 与顶层唯一 cookieSession 安全方案锁。
 */

const doc = buildOpenApiDocument(contractSources(), API_INFO);
const paths = doc.paths ?? {};

function op(path: string, method: string): Operation {
  const operation = (paths[path] as Record<string, unknown> | undefined)?.[method];
  if (operation === undefined) throw new Error(`契约里没有 ${method.toUpperCase()} ${path}`);
  return operation as Operation;
}

const CYBERNETICS_OPS: Array<[string, string, string]> = [
  ["/api/v1/cybernetics/rules", "get", "listCyberneticsRules"],
  ["/api/v1/cybernetics/rules/{ruleId}/versions", "get", "getCyberneticsRuleVersions"],
  ["/api/v1/cybernetics/rules/{ruleId}", "patch", "updateCyberneticsRule"],
  ["/api/v1/cybernetics/evaluations", "get", "listCyberneticsEvaluations"],
  ["/api/v1/cybernetics/approvals", "get", "listCyberneticsApprovals"],
  ["/api/v1/cybernetics/route-proposals", "post", "createCyberneticsRouteProposal"],
  ["/api/v1/cybernetics/approvals/{approvalId}/approve", "post", "approveCyberneticsApproval"],
  ["/api/v1/cybernetics/approvals/{approvalId}/reject", "post", "rejectCyberneticsApproval"],
];

describe("控制芯核 8 条路由、访问级别与顶层唯一安全方案锁（设计 3B §4.4）", () => {
  it("/api/v1/cybernetics 下恰好 8 条操作，全部为 admin 级 cookieSession，全文档唯一 securityScheme 为 cookieSession", () => {
    const methods = Object.entries(paths)
      .filter(([path]) => path === "/api/v1/cybernetics" || path.startsWith("/api/v1/cybernetics/"))
      .flatMap(([, item]) => Object.keys(item as Record<string, unknown>));
    expect(methods).toHaveLength(8);

    for (const [path, method, operationId] of CYBERNETICS_OPS) {
      const o = op(path, method);
      expect(o.operationId).toBe(operationId);
      expect(o["x-auth"], operationId).toBe("admin");
      expect(o.security, operationId).toEqual([{ cookieSession: [] }]);
    }

    expect(Object.keys(doc.components?.securitySchemes ?? {})).toEqual(["cookieSession"]);
  });

  it("规则、评估与两阶段确认单请求/响应 Schema 及状态码严格匹配设计 3B §4.4", () => {
    const listRules = op("/api/v1/cybernetics/rules", "get");
    expect(keysOf(json(listRules, "200"))).toEqual(["activeCooldownCount", "rules"]);
    const ruleItem = field(json(listRules, "200"), "rules").items as Schema;
    expect(keysOf(ruleItem)).toEqual([
      "actionKind",
      "approvalLocked",
      "config",
      "cooldownSeconds",
      "createdAt",
      "description",
      "enabled",
      "id",
      "maxHops",
      "name",
      "requireApproval",
      "triggerKind",
      "updatedAt",
      "updatedById",
      "version",
    ]);

    expect(field(ruleItem, "actionKind").enum).toEqual([
      "alert_only",
      "enqueue_project_diagnosis",
      "upsert_ai_gateway_route",
      "allow_critical_mcp_tool",
    ]);

    const ruleVersions = op("/api/v1/cybernetics/rules/{ruleId}/versions", "get");
    expect(keysOf(json(ruleVersions, "200"))).toEqual(["ruleId", "versions"]);
    expect(Object.keys(ruleVersions.responses).sort()).toEqual([
      "200",
      "400",
      "401",
      "403",
      "404",
      "500",
    ]);

    const patchRule = op("/api/v1/cybernetics/rules/{ruleId}", "patch");
    expect(body(patchRule).additionalProperties).toBe(false);
    expect(keysOf(body(patchRule))).toEqual([
      "config",
      "cooldownSeconds",
      "description",
      "enabled",
      "requireApproval",
    ]);
    expect(Object.keys(patchRule.responses).sort()).toEqual([
      "200",
      "400",
      "401",
      "403",
      "404",
      "422",
      "500",
    ]);

    const listEvals = op("/api/v1/cybernetics/evaluations", "get");
    const evalItem = field(json(listEvals, "200"), "evaluations").items as Schema;
    expect(field(evalItem, "verdict").enum).toEqual([
      "auto_executed",
      "approval_created",
      "alert_only",
      "breaker_cooldown",
      "breaker_hop_limit",
      "breaker_in_flight",
      "skipped_disabled",
      "guardrail_allowed",
      "guardrail_denied",
    ]);

    const listApprovals = op("/api/v1/cybernetics/approvals", "get");
    expect(keysOf(json(listApprovals, "200"))).toEqual(["approvals", "pendingCount"]);
    const approvalItem = field(json(listApprovals, "200"), "approvals").items as Schema;
    expect(field(approvalItem, "status").enum).toEqual([
      "pending",
      "executing",
      "approved",
      "rejected",
    ]);

    const createProposal = op("/api/v1/cybernetics/route-proposals", "post");
    expect(body(createProposal).additionalProperties).toBe(false);
    expect(keysOf(body(createProposal))).toEqual([
      "capability",
      "model",
      "note",
      "params",
      "providerId",
      "providerSlug",
      "summary",
      "targetNode",
    ]);
    expect(keysOf(json(createProposal, "201"))).toEqual(["approval"]);
    expect(Object.keys(createProposal.responses).sort()).toEqual([
      "201",
      "400",
      "401",
      "403",
      "409",
      "422",
      "500",
    ]);

    const approveOp = op("/api/v1/cybernetics/approvals/{approvalId}/approve", "post");
    expect(approveOp.requestBody?.required).toBe(false);
    expect(Object.keys(approveOp.responses).sort()).toEqual([
      "200",
      "400",
      "401",
      "403",
      "404",
      "409",
      "422",
      "500",
      "502",
    ]);

    const rejectOp = op("/api/v1/cybernetics/approvals/{approvalId}/reject", "post");
    expect(rejectOp.requestBody?.required).toBe(false);
    expect(Object.keys(rejectOp.responses).sort()).toEqual([
      "200",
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
