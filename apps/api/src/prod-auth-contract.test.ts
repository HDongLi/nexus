import { SESSION_COOKIE } from "@nexus/http-kit";
import { describe, expect, it } from "vitest";
import { API_INFO, contractSources } from "./contract-sources.ts";
import { buildOpenApiDocument } from "./contract.ts";

/**
 * 生产面认证与 OIDC 契约测试（规格 PA-01、PA-10、PA-22、PA-23，2026-12-06）。
 * 只读生成的 OpenAPI 3.1 文档，不起数据库、不起进程。
 */

interface Schema {
  [key: string]: unknown;
}
interface ResponseObject {
  description?: string;
  headers?: Record<string, { description?: string; schema?: Schema }>;
  content?: Record<string, { schema: Schema }>;
}
interface Operation {
  operationId: string;
  "x-auth"?: string;
  security?: unknown;
  parameters?: Array<{ name: string; in: string; required?: boolean; schema?: Schema }>;
  requestBody?: { required?: boolean; content: Record<string, { schema: Schema }> };
  responses: Record<string, ResponseObject>;
}

const doc = buildOpenApiDocument(contractSources(), API_INFO);

const PROD_AUTH_OPERATIONS: Array<[string, string, string, string]> = [
  ["get", "/api/auth/check", "checkAppAuth", "user"],
  ["get", "/api/v1/auth/oidc/status", "getOidcStatus", "public"],
  ["get", "/api/v1/auth/oidc/signin", "startOidcSignin", "public"],
  ["get", "/api/v1/auth/oidc/callback", "completeOidcCallback", "public"],
  ["get", "/signin-oidc", "compatOidcCallback", "public"],
  ["post", "/api/v1/auth/oidc/logout", "oidcLogout", "user"],
  ["get", "/api/v1/identity/oidc-links", "listOidcLinks", "admin"],
  ["post", "/api/v1/identity/sso-absorb", "absorbOidcAccount", "admin"],
];

function opOf(path: string, method: string): Operation {
  const op = (doc.paths?.[path] as Record<string, unknown> | undefined)?.[method];
  if (op === undefined) throw new Error(`契约里没有 ${method.toUpperCase()} ${path}`);
  return op as Operation;
}

function fieldNames(schema: unknown, out: string[] = []): string[] {
  if (typeof schema !== "object" || schema === null) return out;
  if (Array.isArray(schema)) {
    for (const item of schema) fieldNames(item, out);
    return out;
  }
  const record = schema as {
    properties?: Record<string, unknown>;
    items?: unknown;
    additionalProperties?: unknown;
    anyOf?: unknown[];
    oneOf?: unknown[];
  };
  for (const [name, inner] of Object.entries(record.properties ?? {})) {
    out.push(name);
    fieldNames(inner, out);
  }
  fieldNames(record.items, out);
  fieldNames(record.additionalProperties, out);
  fieldNames(record.anyOf, out);
  fieldNames(record.oneOf, out);
  return out;
}

const jsonBody = (path: string, method: string, status: string): Schema =>
  opOf(path, method).responses[status]?.content?.["application/json"]?.schema ?? {};

describe("生产面认证七组路由 / 八条 OpenAPI 操作（PA-01）", () => {
  it("八条操作全部存在，operationId、x-auth 与鉴权方案与规格一致，全文档唯一安全方案仍为 cookieSession", () => {
    for (const [method, path, operationId, level] of PROD_AUTH_OPERATIONS) {
      const op = opOf(path, method);
      expect(op.operationId, path).toBe(operationId);
      expect(op["x-auth"], path).toBe(level);
      if (level === "public") expect(op.security, path).toBeUndefined();
      else expect(op.security, path).toEqual([{ cookieSession: [] }]);
    }
    const schemes = doc.components?.securitySchemes as Record<string, unknown>;
    expect(Object.keys(schemes)).toEqual(["cookieSession"]);
    expect(schemes.cookieSession).toEqual({ type: "apiKey", in: "cookie", name: SESSION_COOKIE });
  });

  it("声明的响应状态码与响应头（X-Nexus-User / X-Nexus-Role / Cache-Control / Location）符合规格", () => {
    expect(Object.keys(opOf("/api/auth/check", "get").responses)).toEqual([
      "200",
      "400",
      "401",
      "403",
      "500",
    ]);
    const checkHeaders = Object.keys(
      opOf("/api/auth/check", "get").responses["200"]?.headers ?? {},
    );
    expect(checkHeaders.sort()).toEqual(["Cache-Control", "X-Nexus-Role", "X-Nexus-User"]);

    expect(Object.keys(opOf("/api/v1/auth/oidc/status", "get").responses)).toEqual(["200", "500"]);
    expect(Object.keys(opOf("/api/v1/auth/oidc/signin", "get").responses)).toEqual([
      "302",
      "400",
      "404",
      "500",
    ]);
    expect(Object.keys(opOf("/api/v1/auth/oidc/callback", "get").responses)).toEqual([
      "302",
      "500",
    ]);
    expect(Object.keys(opOf("/signin-oidc", "get").responses)).toEqual(["302", "500"]);
    expect(Object.keys(opOf("/api/v1/auth/oidc/logout", "post").responses)).toEqual([
      "200",
      "401",
      "403",
      "500",
    ]);
    expect(Object.keys(opOf("/api/v1/identity/oidc-links", "get").responses)).toEqual([
      "200",
      "401",
      "403",
      "500",
    ]);
    expect(Object.keys(opOf("/api/v1/identity/sso-absorb", "post").responses)).toEqual([
      "200",
      "400",
      "401",
      "403",
      "404",
      "409",
      "500",
    ]);
  });

  it("五种核心响应对象与请求体的键集严格匹配规格形状定义", () => {
    const statusSchema = jsonBody("/api/v1/auth/oidc/status", "get", "200");
    expect(statusSchema.additionalProperties).toBe(false);
    expect(Object.keys(statusSchema.properties as object).sort()).toEqual([
      "enabled",
      "faceMode",
      "providerName",
    ]);

    const checkSchema = jsonBody("/api/auth/check", "get", "200");
    expect(checkSchema.additionalProperties).toBe(false);
    expect(Object.keys(checkSchema.properties as object).sort()).toEqual(["role", "user"]);

    const logoutSchema = jsonBody("/api/v1/auth/oidc/logout", "post", "200");
    expect(logoutSchema.additionalProperties).toBe(false);
    expect(Object.keys(logoutSchema.properties as object).sort()).toEqual(["endSessionUrl", "ok"]);

    const linksSchema = jsonBody("/api/v1/identity/oidc-links", "get", "200");
    const linkItem = ((linksSchema.properties as Record<string, Schema>).links as Schema)
      .items as Schema;
    expect(linkItem.additionalProperties).toBe(false);
    expect(Object.keys(linkItem.properties as object).sort()).toEqual([
      "displayName",
      "hasPassword",
      "id",
      "isAdmin",
      "issuer",
      "lastLoginAt",
      "subject",
      "userId",
      "username",
    ]);

    const absorbReq = opOf("/api/v1/identity/sso-absorb", "post").requestBody?.content[
      "application/json"
    ]?.schema as Schema;
    expect(absorbReq.additionalProperties).toBe(false);
    expect(Object.keys(absorbReq.properties as object).sort()).toEqual([
      "sourceUserId",
      "targetUserId",
    ]);
    const absorbRes = jsonBody("/api/v1/identity/sso-absorb", "post", "200");
    expect(absorbRes.additionalProperties).toBe(false);
    expect(Object.keys(absorbRes.properties as object).sort()).toEqual([
      "movedGroupsCount",
      "ok",
      "targetUserId",
    ]);
  });
});

describe("全量契约凭据零泄漏扫描（PA-10、PA-23）", () => {
  const FORBIDDEN = /passwordHash|passwordSalt|salt|hash|secret|token|key|verifier|pwv/i;

  it("新增八条操作的全部请求与响应 Schema 均不含任何凭据或密钥字段", () => {
    for (const [method, path] of PROD_AUTH_OPERATIONS) {
      const op = opOf(path, method);
      const names: string[] = [];
      for (const media of Object.values(op.requestBody?.content ?? {})) {
        fieldNames(media.schema, names);
      }
      for (const res of Object.values(op.responses)) {
        for (const media of Object.values(res.content ?? {})) {
          fieldNames(media.schema, names);
        }
      }
      expect(
        names.filter((name) => FORBIDDEN.test(name)),
        `${method.toUpperCase()} ${path}`,
      ).toEqual([]);
    }
  });
});
