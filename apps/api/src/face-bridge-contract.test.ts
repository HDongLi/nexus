import { describe, expect, it } from "vitest";
import {
  body,
  field,
  json,
  keysOf,
  namesOf,
  type Operation,
  type Schema,
} from "./contract-shape.ts";
import { API_INFO, contractSources } from "./contract-sources.ts";
import { buildOpenApiDocument } from "./contract.ts";

/**
 * 跨面协同桥契约测试（2026-12-10 T-0117 & T-0121，设计 2B §5.1、§5.2 & 设计 3B §4.3）：
 * 只读生成的 OpenAPI 3.1 文档，核验 11 条 /api/v1/bridge/* 路由、单一 cookieSession 契约锁与零敏感凭据字段名。
 */

const doc = buildOpenApiDocument(contractSources(), API_INFO);
const paths = doc.paths ?? {};

function op(path: string, method: string): Operation {
  const operation = (paths[path] as Record<string, unknown> | undefined)?.[method];
  if (operation === undefined) throw new Error(`契约里没有 ${method.toUpperCase()} ${path}`);
  return operation as Operation;
}

const USER_OPS: Array<[string, string, string]> = [
  ["/api/v1/bridge/status", "get", "getBridgeStatus"],
  ["/api/v1/bridge/sso-tickets", "post", "createBridgeSsoTicket"],
  ["/api/v1/bridge/synced-users", "get", "listBridgeSyncedUsers"],
];

const ADMIN_OPS: Array<[string, string, string]> = [
  ["/api/v1/bridge/ai-gateway-nodes", "get", "listBridgeAiGatewayNodes"],
];

const PUBLIC_OPS: Array<[string, string, string]> = [
  ["/api/v1/bridge/sso-exchange", "post", "exchangeBridgeSsoTicket"],
  ["/api/v1/bridge/m2m/roster", "post", "syncBridgeRosterM2m"],
  ["/api/v1/bridge/m2m/tickets", "post", "issueBridgeTicketM2m"],
  ["/api/v1/bridge/m2m/feedback", "post", "forwardBridgeFeedbackM2m"],
  ["/api/v1/bridge/m2m/feedback-updates", "post", "writebackBridgeFeedbackM2m"],
  ["/api/v1/bridge/m2m/ai-gateway-telemetry", "post", "syncBridgeAiGatewayTelemetryM2m"],
  ["/api/v1/bridge/m2m/ai-gateway-routes", "post", "applyBridgeAiGatewayRouteM2m"],
];

describe("跨面协同桥 11 条路由、访问级别与顶层安全方案锁（设计 2B §5.1 & 设计 3B §4.3）", () => {
  it("/api/v1/bridge 下恰好 11 条操作；3 条 user 与 1 条 admin 带 cookieSession，7 条 public 零附加 securitySchemes", () => {
    const methods = Object.entries(paths)
      .filter(([path]) => path === "/api/v1/bridge" || path.startsWith("/api/v1/bridge/"))
      .flatMap(([, item]) => Object.keys(item as Record<string, unknown>));
    expect(methods).toHaveLength(11);

    for (const [path, method, operationId] of USER_OPS) {
      const o = op(path, method);
      expect(o.operationId).toBe(operationId);
      expect(o["x-auth"], operationId).toBe("user");
      expect(o.security, operationId).toEqual([{ cookieSession: [] }]);
    }
    for (const [path, method, operationId] of ADMIN_OPS) {
      const o = op(path, method);
      expect(o.operationId).toBe(operationId);
      expect(o["x-auth"], operationId).toBe("admin");
      expect(o.security, operationId).toEqual([{ cookieSession: [] }]);
    }
    for (const [path, method, operationId] of PUBLIC_OPS) {
      const o = op(path, method);
      expect(o.operationId).toBe(operationId);
      expect(o["x-auth"], operationId).toBe("public");
      expect(o.security, operationId).toBeUndefined();
    }

    const schemes = Object.keys(
      (doc.components as { securitySchemes?: Record<string, unknown> } | undefined)
        ?.securitySchemes ?? {},
    );
    expect(schemes).toEqual(["cookieSession"]);
  });

  it("各端点请求/响应 Schema 与状态码集合严格匹配设计 2B §5.1 与设计 3B §4.3", () => {
    const statusOp = op("/api/v1/bridge/status", "get");
    expect(keysOf(json(statusOp, "200"))).toEqual([
      "mode",
      "nodeId",
      "peerNodes",
      "targetDevOrigin",
    ]);
    expect(Object.keys(statusOp.responses).sort()).toEqual(["200", "401", "500"]);

    const createSso = op("/api/v1/bridge/sso-tickets", "post");
    expect(createSso.requestBody?.required).toBe(false);
    expect(keysOf(body(createSso))).toEqual(["nextPath"]);
    expect(keysOf(json(createSso, "201"))).toEqual(["expiresInSeconds", "redirectUrl"]);
    expect(Object.keys(createSso.responses).sort()).toEqual([
      "201",
      "400",
      "401",
      "403",
      "409",
      "429",
      "500",
      "502",
    ]);

    const exchangeSso = op("/api/v1/bridge/sso-exchange", "post");
    expect(exchangeSso.requestBody?.required).toBe(true);
    expect(keysOf(body(exchangeSso))).toEqual(["ticket"]);
    expect(keysOf(json(exchangeSso, "200"))).toEqual(["nextPath", "user"]);
    expect(Object.keys(exchangeSso.responses).sort()).toEqual(["200", "400", "401", "403", "500"]);

    const syncedUsers = op("/api/v1/bridge/synced-users", "get");
    const syncedUserItem = field(json(syncedUsers, "200"), "users").items as Schema;
    expect(keysOf(syncedUserItem)).toEqual(["sourceNode", "syncedAt", "userId", "username"]);
    expect(Object.keys(syncedUsers.responses).sort()).toEqual(["200", "401", "500"]);

    const gwNodes = op("/api/v1/bridge/ai-gateway-nodes", "get");
    const gwNodeItem = field(json(gwNodes, "200"), "nodes").items as Schema;
    expect(keysOf(gwNodeItem)).toEqual([
      "defaultCapability",
      "nodeId",
      "observedAt",
      "okProviders",
      "overallHealth",
      "providers",
      "routes",
      "strictModels",
      "syncedAt",
      "totalProviders",
    ]);
    const gwRouteItem = field(gwNodeItem, "routes").items as Schema;
    expect(keysOf(field(gwRouteItem, "params"))).toEqual(["maxOutput", "temperature", "topP"]);
    expect(Object.keys(gwNodes.responses).sort()).toEqual(["200", "401", "403", "500"]);

    const rosterM2m = op("/api/v1/bridge/m2m/roster", "post");
    const rosterItem = field(body(rosterM2m), "users").items as Schema;
    expect(keysOf(rosterItem)).toEqual(["displayName", "sourceNode", "status", "username"]);
    expect(keysOf(json(rosterM2m, "200"))).toEqual([
      "skippedLocal",
      "skippedPeerConflict",
      "synced",
    ]);
    expect(Object.keys(rosterM2m.responses).sort()).toEqual([
      "200",
      "400",
      "401",
      "403",
      "413",
      "500",
    ]);

    const ticketM2m = op("/api/v1/bridge/m2m/tickets", "post");
    expect(keysOf(body(ticketM2m))).toEqual(["displayName", "nextPath", "sourceNode", "username"]);
    expect(keysOf(json(ticketM2m, "201"))).toEqual(["expiresAt", "ticket"]);
    expect(Object.keys(ticketM2m.responses).sort()).toEqual([
      "201",
      "400",
      "401",
      "403",
      "413",
      "429",
      "500",
    ]);

    const forwardM2m = op("/api/v1/bridge/m2m/feedback", "post");
    expect(keysOf(json(forwardM2m, "200"))).toEqual(["deduplicated", "devFeedbackId"]);
    expect(Object.keys(forwardM2m.responses).sort()).toEqual([
      "200",
      "400",
      "401",
      "403",
      "404",
      "413",
      "500",
    ]);

    const writebackM2m = op("/api/v1/bridge/m2m/feedback-updates", "post");
    expect(keysOf(body(writebackM2m))).toEqual([
      "mergeCommit",
      "posts",
      "remoteFeedbackId",
      "status",
      "updatedAt",
    ]);
    const writebackPost = field(body(writebackM2m), "posts").items as Schema;
    expect(field(writebackPost, "kind").enum).toEqual(["answer", "notice"]);
    expect(keysOf(json(writebackM2m, "200"))).toEqual(["updated"]);
    expect(Object.keys(writebackM2m.responses).sort()).toEqual([
      "200",
      "400",
      "401",
      "403",
      "413",
      "500",
    ]);

    const telemetryM2m = op("/api/v1/bridge/m2m/ai-gateway-telemetry", "post");
    expect(keysOf(body(telemetryM2m))).toEqual([
      "defaultCapability",
      "observedAt",
      "okProviders",
      "overallHealth",
      "providers",
      "routes",
      "sourceNode",
      "strictModels",
      "totalProviders",
    ]);
    expect(keysOf(json(telemetryM2m, "200"))).toEqual(["synced"]);
    expect(Object.keys(telemetryM2m.responses).sort()).toEqual([
      "200",
      "400",
      "401",
      "403",
      "413",
      "500",
    ]);

    const applyRouteM2m = op("/api/v1/bridge/m2m/ai-gateway-routes", "post");
    expect(keysOf(body(applyRouteM2m))).toEqual([
      "actorId",
      "approvalId",
      "capability",
      "model",
      "note",
      "params",
      "providerId",
      "providerSlug",
    ]);
    expect(keysOf(field(body(applyRouteM2m), "params"))).toEqual([
      "maxOutput",
      "temperature",
      "topP",
    ]);
    expect(keysOf(json(applyRouteM2m, "200"))).toEqual(["applied", "nodeId", "route"]);
    expect(Object.keys(applyRouteM2m.responses).sort()).toEqual([
      "200",
      "400",
      "401",
      "403",
      "404",
      "413",
      "422",
      "500",
    ]);
  });

  it("全部 11 条跨面桥接口零口令/盐/散列/密钥/令牌敏感字段名", () => {
    const forbidden = /password|salt|hash|secret|token|key|verifier|pwv/i;
    for (const [path, method, operationId] of [...USER_OPS, ...ADMIN_OPS, ...PUBLIC_OPS]) {
      for (const name of namesOf(op(path, method))) {
        expect(name, `${operationId} 字段 ${name} 命中敏感词`).not.toMatch(forbidden);
      }
    }
  });
});
