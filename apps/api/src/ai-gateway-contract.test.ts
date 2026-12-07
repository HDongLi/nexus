import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { aiGatewayLimitsOf, loadConfig } from "./config.ts";
import { field, json, keysOf, namesOf, type Operation } from "./contract-shape.ts";
import { API_INFO, contractSources } from "./contract-sources.ts";
import { buildOpenApiDocument } from "./contract.ts";

/**
 * AI 网关契约测试（GW-01、GW-02、GW-05、GW-09 与 AI_GATEWAY_* 配置项，2026-12-06）。
 * 只读生成的 OpenAPI 3.1 文档与 config 校验，不起数据库。
 */

const doc = buildOpenApiDocument(contractSources(), API_INFO);
const paths = doc.paths ?? {};

function op(path: string, method: string): Operation {
  const operation = (paths[path] as Record<string, unknown> | undefined)?.[method];
  if (operation === undefined) throw new Error(`契约里没有 ${method.toUpperCase()} ${path}`);
  return operation as Operation;
}

const ADMIN_OPS: Array<[string, string, string]> = [
  ["/api/v1/ai-gateway/config", "get", "getAiGatewayConfig"],
  ["/api/v1/ai-gateway/config", "patch", "updateAiGatewayConfig"],
  ["/api/v1/ai-gateway/providers", "get", "listAiGatewayProviders"],
  ["/api/v1/ai-gateway/providers", "post", "createAiGatewayProvider"],
  ["/api/v1/ai-gateway/providers/{providerId}", "patch", "updateAiGatewayProvider"],
  ["/api/v1/ai-gateway/providers/{providerId}", "delete", "deleteAiGatewayProvider"],
  ["/api/v1/ai-gateway/providers/discover-models", "post", "discoverAiGatewayProviderModels"],
  ["/api/v1/ai-gateway/routes", "get", "listAiGatewayRoutes"],
  ["/api/v1/ai-gateway/routes/{capability}", "put", "upsertAiGatewayRoute"],
  ["/api/v1/ai-gateway/routes/{capability}", "delete", "deleteAiGatewayRoute"],
  ["/api/v1/ai-gateway/routes/probe", "post", "probeAiGatewayRoute"],
  ["/api/v1/ai-gateway/apps", "get", "listAiGatewayApps"],
  ["/api/v1/ai-gateway/apps", "post", "createAiGatewayApp"],
  ["/api/v1/ai-gateway/apps/{appId}", "patch", "updateAiGatewayApp"],
  ["/api/v1/ai-gateway/apps/{appId}/rotate", "post", "rotateAiGatewayAppToken"],
  ["/api/v1/ai-gateway/apps/{appId}", "delete", "revokeAiGatewayApp"],
  ["/api/v1/ai-gateway/usage", "get", "getAiGatewayUsage"],
  ["/api/v1/ai-gateway/usage/records", "get", "listAiGatewayUsageRecords"],
  ["/api/v1/ai-gateway/health", "get", "getAiGatewayHealth"],
];

const PUBLIC_OPS: Array<[string, string, string]> = [
  ["/api/v1/ai-gateway/capabilities", "get", "getAiGatewayCapabilities"],
  ["/api/v1/ai-gateway/relay/models", "get", "relayAiGatewayModels"],
  ["/api/v1/ai-gateway/relay/chat/completions", "post", "relayAiGatewayChatCompletions"],
  ["/api/v1/ai-gateway/relay/embeddings", "post", "relayAiGatewayEmbeddings"],
  ["/api/v1/ai-gateway/relay/completions", "post", "relayAiGatewayCompletions"],
  ["/api/v1/ai-gateway/relay/responses", "post", "relayAiGatewayResponses"],
];

describe("25 条路由、访问级别与 operationId（GW-01）", () => {
  it("19 条管理操作 x-auth=admin 并挂 cookieSession；6 条应用侧操作 x-auth=public 无 cookieSession", () => {
    expect(ADMIN_OPS).toHaveLength(19);
    expect(PUBLIC_OPS).toHaveLength(6);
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
  });

  it("4 条 POST 中继端点声明完整错误码集合（含 originGuard 403 与 413/429/502/503/504）", () => {
    for (const path of [
      "/api/v1/ai-gateway/relay/chat/completions",
      "/api/v1/ai-gateway/relay/embeddings",
      "/api/v1/ai-gateway/relay/completions",
      "/api/v1/ai-gateway/relay/responses",
    ]) {
      expect(Object.keys(op(path, "post").responses).sort()).toEqual([
        "200",
        "400",
        "401",
        "403",
        "413",
        "429",
        "500",
        "502",
        "503",
        "504",
      ]);
    }
  });
});

describe("零明文密钥键、零服务器路径键、单表供应商形状（GW-02、GW-05、GW-09）", () => {
  it("GET /config 不含 usage_file/usageFile 与重复供应商字段，恰好 5 个键", () => {
    const configSchema = field(json(op("/api/v1/ai-gateway/config", "get"), "200"), "config");
    expect(keysOf(configSchema)).toEqual([
      "defaultCapability",
      "defaultProviderId",
      "enabled",
      "strictModels",
      "updatedAt",
    ]);
  });

  it("配置与供应商接口的请求与响应不含 apiKey/api_key/secret/password 键", () => {
    for (const [path, method] of [
      ["/api/v1/ai-gateway/config", "get"],
      ["/api/v1/ai-gateway/config", "patch"],
      ["/api/v1/ai-gateway/providers", "get"],
      ["/api/v1/ai-gateway/providers", "post"],
      ["/api/v1/ai-gateway/providers/{providerId}", "patch"],
      ["/api/v1/ai-gateway/providers/discover-models", "post"],
    ] as const) {
      const names = namesOf(op(path, method));
      for (const forbidden of [
        "apiKey",
        "api_key",
        "secret",
        "password",
        "usage_file",
        "usageFile",
      ]) {
        expect(names, `${method} ${path} 不应含 ${forbidden}`).not.toContain(forbidden);
      }
    }
  });

  it("AI_GATEWAY_* 环境变量缺省值、换算与越界拦截", () => {
    const def = loadConfig({});
    expect(aiGatewayLimitsOf(def)).toEqual({
      concurrency: 4,
      relayTimeoutMs: 600_000,
      maxBodyBytes: 20 * 1024 * 1024,
      usageRetentionDays: 90,
    });
    const custom = loadConfig({
      AI_GATEWAY_CONCURRENCY: "8",
      AI_GATEWAY_RELAY_TIMEOUT_SECONDS: "120",
      AI_GATEWAY_MAX_BODY_MIB: "5",
      AI_GATEWAY_USAGE_RETENTION_DAYS: "30",
    });
    expect(aiGatewayLimitsOf(custom)).toEqual({
      concurrency: 8,
      relayTimeoutMs: 120_000,
      maxBodyBytes: 5 * 1024 * 1024,
      usageRetentionDays: 30,
    });
    for (const [k, v] of [
      ["AI_GATEWAY_CONCURRENCY", "0"],
      ["AI_GATEWAY_CONCURRENCY", "129"],
      ["AI_GATEWAY_RELAY_TIMEOUT_SECONDS", "9"],
      ["AI_GATEWAY_MAX_BODY_MIB", "0"],
      ["AI_GATEWAY_USAGE_RETENTION_DAYS", "6"],
    ] as const) {
      expect(() => loadConfig({ [k]: v }), `${k}=${v}`).toThrow(new RegExp(k));
    }
  });

  it("边缘 nginx 模板包含 /api/v1/ai-gateway/relay 流式透传段（关闭缓冲、600s 超时、无真实地址）", async () => {
    const template = await readFile(
      new URL("../../../infra/nginx/edge.conf.example", import.meta.url),
      "utf8",
    );
    const start = template.indexOf("location /api/v1/ai-gateway/relay {");
    expect(start).toBeGreaterThan(-1);
    const end = template.indexOf("}", start);
    const block = template.slice(start, end + 1);
    for (const directive of [
      "proxy_pass http://127.0.0.1:<隧道落点端口>;",
      "proxy_http_version 1.1;",
      "proxy_set_header Authorization $http_authorization;",
      "proxy_request_buffering off;",
      "proxy_buffering off;",
      "proxy_cache off;",
      "proxy_read_timeout 600s;",
      "proxy_send_timeout 600s;",
      "client_max_body_size 24m;",
    ]) {
      expect(block, `缺少指令 ${directive}`).toContain(directive);
    }
  });
});
