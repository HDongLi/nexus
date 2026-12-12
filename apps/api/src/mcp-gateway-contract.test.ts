import { describe, expect, it } from "vitest";
import { body, field, fieldNames, json, keysOf, type Operation } from "./contract-shape.ts";
import { API_INFO, contractSources } from "./contract-sources.ts";
import { buildOpenApiDocument } from "./contract.ts";

/**
 * 统一 Skill & MCP 反向代理安全网关 OpenAPI 3.1 契约测试（2026-12-11 T-0127，设计 §4 & §6.2）：
 * 核验 19 条路由访问级别、/rpc 200+202 响应声明、顶层唯一 cookieSession 安全方案锁、
 * 5 类核心 DTO 精确键表与 18 个非签发响应零 secret/secretValue/secretCipher/tokenHash/password 字段。
 */

const doc = buildOpenApiDocument(contractSources(), API_INFO);
const paths = doc.paths ?? {};

function op(path: string, method: string): Operation {
  const operation = (paths[path] as Record<string, unknown> | undefined)?.[method];
  if (operation === undefined) throw new Error(`契约里没有 ${method.toUpperCase()} ${path}`);
  return operation as Operation;
}

const ADMIN_OPS: Array<[string, string, string]> = [
  ["/api/v1/mcp-gateway/catalog/skills", "post", "createGlobalSkill"],
  ["/api/v1/mcp-gateway/catalog/skills/{skillId}", "patch", "updateGlobalSkill"],
  ["/api/v1/mcp-gateway/catalog/skills/{skillId}", "delete", "deleteGlobalSkill"],
  ["/api/v1/mcp-gateway/catalog/servers", "post", "createGlobalMcpServer"],
  ["/api/v1/mcp-gateway/catalog/servers/{serverId}", "patch", "updateGlobalMcpServer"],
  ["/api/v1/mcp-gateway/catalog/servers/{serverId}", "delete", "deleteGlobalMcpServer"],
];

const USER_OPS: Array<[string, string, string]> = [
  ["/api/v1/mcp-gateway/catalog", "get", "getMcpGatewayCatalog"],
  ["/api/v1/mcp-gateway/projects/{projectId}", "get", "getProjectMcpCapabilities"],
  ["/api/v1/mcp-gateway/projects/{projectId}/bindings", "put", "setProjectMcpBindings"],
  ["/api/v1/mcp-gateway/projects/{projectId}/skills", "post", "createProjectSkill"],
  ["/api/v1/mcp-gateway/projects/{projectId}/skills/{skillId}", "patch", "updateProjectSkill"],
  ["/api/v1/mcp-gateway/projects/{projectId}/skills/{skillId}", "delete", "deleteProjectSkill"],
  ["/api/v1/mcp-gateway/projects/{projectId}/servers", "post", "createProjectMcpServer"],
  [
    "/api/v1/mcp-gateway/projects/{projectId}/servers/{serverId}",
    "patch",
    "updateProjectMcpServer",
  ],
  [
    "/api/v1/mcp-gateway/projects/{projectId}/servers/{serverId}",
    "delete",
    "deleteProjectMcpServer",
  ],
  ["/api/v1/mcp-gateway/projects/{projectId}/tokens", "get", "listMcpGatewayTokens"],
  ["/api/v1/mcp-gateway/projects/{projectId}/tokens", "post", "createMcpGatewayToken"],
  ["/api/v1/mcp-gateway/projects/{projectId}/tokens/{tokenId}", "delete", "revokeMcpGatewayToken"],
];

const GLOBAL_SKILL_KEYS = [
  "contentMarkdown",
  "createdAt",
  "createdById",
  "description",
  "enabled",
  "id",
  "mutability",
  "slug",
  "targetObjectTypes",
  "title",
  "updatedAt",
];

const GLOBAL_SERVER_KEYS = [
  "args",
  "authHeaderName",
  "command",
  "createdAt",
  "createdById",
  "description",
  "enabled",
  "envNames",
  "hasSecret",
  "id",
  "mutability",
  "secretMask",
  "slug",
  "targetObjectTypes",
  "title",
  "transport",
  "updatedAt",
  "url",
];

const PROJECT_SKILL_KEYS = [
  "contentMarkdown",
  "createdAt",
  "createdById",
  "description",
  "enabled",
  "id",
  "mutability",
  "projectId",
  "slug",
  "targetObjectTypes",
  "title",
  "updatedAt",
];

const PROJECT_SERVER_KEYS = [
  "authHeaderName",
  "createdAt",
  "createdById",
  "description",
  "enabled",
  "hasSecret",
  "id",
  "mutability",
  "projectId",
  "secretMask",
  "slug",
  "targetObjectTypes",
  "title",
  "transport",
  "updatedAt",
  "url",
];

const TOKEN_KEYS = [
  "createdAt",
  "createdById",
  "expired",
  "expiresAt",
  "id",
  "lastUsedAt",
  "name",
  "projectId",
  "rateLimitPerMinute",
  "tokenPrefix",
];

describe("mcp-gateway 19 条路由、访问级别与顶层唯一 cookieSession 安全方案锁", () => {
  it("6 条全局写路由为 admin、12 条目录读与工程管理路由为 user、1 条 /rpc 路由为 public 零 security", () => {
    for (const [path, method, operationId] of ADMIN_OPS) {
      const o = op(path, method);
      expect(o.operationId).toBe(operationId);
      expect(o["x-auth"], operationId).toBe("admin");
      expect(o.security, operationId).toEqual([{ cookieSession: [] }]);
    }

    for (const [path, method, operationId] of USER_OPS) {
      const o = op(path, method);
      expect(o.operationId).toBe(operationId);
      expect(o["x-auth"], operationId).toBe("user");
      expect(o.security, operationId).toEqual([{ cookieSession: [] }]);
    }

    const rpc = op("/api/v1/mcp-gateway/rpc", "post");
    expect(rpc.operationId).toBe("callMcpGatewayRpc");
    expect(rpc["x-auth"]).toBe("public");
    expect(rpc.security).toBeUndefined();
    expect(Object.keys(rpc.responses).sort()).toEqual([
      "200",
      "202",
      "400",
      "401",
      "403",
      "413",
      "429",
      "500",
    ]);
    expect(rpc.responses["202"]?.content).toBeUndefined();

    expect(Object.keys(doc.components?.securitySchemes ?? {})).toEqual(["cookieSession"]);
  });

  it("所有带请求体的操作均严格 additionalProperties=false", () => {
    for (const [path, method] of [
      ["/api/v1/mcp-gateway/catalog/skills", "post"],
      ["/api/v1/mcp-gateway/catalog/skills/{skillId}", "patch"],
      ["/api/v1/mcp-gateway/catalog/servers", "post"],
      ["/api/v1/mcp-gateway/catalog/servers/{serverId}", "patch"],
      ["/api/v1/mcp-gateway/projects/{projectId}/bindings", "put"],
      ["/api/v1/mcp-gateway/projects/{projectId}/skills", "post"],
      ["/api/v1/mcp-gateway/projects/{projectId}/skills/{skillId}", "patch"],
      ["/api/v1/mcp-gateway/projects/{projectId}/servers", "post"],
      ["/api/v1/mcp-gateway/projects/{projectId}/servers/{serverId}", "patch"],
      ["/api/v1/mcp-gateway/projects/{projectId}/tokens", "post"],
      ["/api/v1/mcp-gateway/rpc", "post"],
    ] as const) {
      const schema = body(op(path, method));
      expect(schema.additionalProperties, `${method} ${path}`).toBe(false);
    }
  });

  it("5 类核心输出 DTO 精确键表与零敏感字段泄漏锁（设计 §4）", () => {
    const catalog = json(op("/api/v1/mcp-gateway/catalog", "get"), "200");
    const globalSkill = field(catalog, "skills").items as Record<string, unknown>;
    const globalServer = field(catalog, "servers").items as Record<string, unknown>;
    expect(keysOf(globalSkill)).toEqual(GLOBAL_SKILL_KEYS);
    expect(keysOf(globalServer)).toEqual(GLOBAL_SERVER_KEYS);

    const projCap = json(op("/api/v1/mcp-gateway/projects/{projectId}", "get"), "200");
    const projSkill = field(projCap, "customSkills").items as Record<string, unknown>;
    const projServer = field(projCap, "customServers").items as Record<string, unknown>;
    expect(keysOf(projSkill)).toEqual(PROJECT_SKILL_KEYS);
    expect(keysOf(projServer)).toEqual(PROJECT_SERVER_KEYS);

    const tokenList = json(op("/api/v1/mcp-gateway/projects/{projectId}/tokens", "get"), "200");
    const tokenItem = field(tokenList, "tokens").items as Record<string, unknown>;
    expect(keysOf(tokenItem)).toEqual(TOKEN_KEYS);

    const issuedToken = json(op("/api/v1/mcp-gateway/projects/{projectId}/tokens", "post"), "201");
    expect(keysOf(issuedToken)).toEqual(["secret", "token"]);

    const forbiddenKeys = ["secret", "secretValue", "secretCipher", "tokenHash", "password"];
    const allOps: Array<[string, string, string]> = [
      ...ADMIN_OPS,
      ...USER_OPS,
      ["/api/v1/mcp-gateway/rpc", "post", "callMcpGatewayRpc"],
    ];

    for (const [path, method, operationId] of allOps) {
      const o = op(path, method);
      for (const [status, response] of Object.entries(o.responses)) {
        if (operationId === "createMcpGatewayToken" && status === "201") {
          const names201 = Object.values(response.content ?? {}).flatMap((m) =>
            fieldNames(m.schema),
          );
          expect(names201).not.toContain("tokenHash");
          expect(names201).not.toContain("secretCipher");
          continue;
        }
        const names = Object.values(response.content ?? {}).flatMap((media) =>
          fieldNames(media.schema),
        );
        for (const forbidden of forbiddenKeys) {
          expect(names, `${operationId} (${status}) 响应不应含敏感字段 ${forbidden}`).not.toContain(
            forbidden,
          );
        }
      }
    }
  });
});
