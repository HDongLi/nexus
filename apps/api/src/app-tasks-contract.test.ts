import { describe, expect, it } from "vitest";
import {
  body,
  field,
  fieldNames,
  isNullable,
  json,
  keysOf,
  requiredOf,
  type Operation,
} from "./contract-shape.ts";
import { API_INFO, contractSources } from "./contract-sources.ts";
import { buildOpenApiDocument } from "./contract.ts";

/**
 * 托管应用任务投递入口契约测试（AT-01、AT-02、AT-04、AT-05..07、AT-11、AT-13，2026-12-07）。
 * 只读生成的 OpenAPI 3.1 文档，不起数据库。
 */

const doc = buildOpenApiDocument(contractSources(), API_INFO);
const paths = doc.paths ?? {};

function op(path: string, method: string): Operation {
  const operation = (paths[path] as Record<string, unknown> | undefined)?.[method];
  if (operation === undefined) throw new Error(`契约里没有 ${method.toUpperCase()} ${path}`);
  return operation as Operation;
}

const ADMIN_OPS: Array<[string, string, string]> = [
  ["/api/v1/app-tasks/tokens", "get", "listAppTaskTokens"],
  ["/api/v1/app-tasks/tokens", "post", "createAppTaskToken"],
  ["/api/v1/app-tasks/tokens/{tokenId}", "patch", "updateAppTaskToken"],
  ["/api/v1/app-tasks/tokens/{tokenId}/rotate", "post", "rotateAppTaskToken"],
  ["/api/v1/app-tasks/tokens/{tokenId}", "delete", "revokeAppTaskToken"],
];

const TOKEN_KEYS = [
  "createdAt",
  "createdById",
  "dailyLimit",
  "id",
  "lastUsedAt",
  "name",
  "projectId",
  "rateLimitPerMinute",
  "tokenPrefix",
  "updatedAt",
  "usedToday",
];

const RECEIPT_KEYS = ["createdAt", "dedupeKey", "id", "priority", "projectId", "status"];

describe("6 条路由、访问级别与唯一安全方案（AT-01）", () => {
  it("5 条管理路由 x-auth=admin 且挂 cookieSession；投递路由 x-auth=public 无 security；全文档唯一安全方案为 cookieSession", () => {
    for (const [path, method, operationId] of ADMIN_OPS) {
      const o = op(path, method);
      expect(o.operationId).toBe(operationId);
      expect(o["x-auth"], operationId).toBe("admin");
      expect(o.security, operationId).toEqual([{ cookieSession: [] }]);
    }

    const submit = op("/api/v1/app-tasks", "post");
    expect(submit.operationId).toBe("submitAppTask");
    expect(submit["x-auth"]).toBe("public");
    expect(submit.security).toBeUndefined();

    expect(Object.keys(doc.components?.securitySchemes ?? {})).toEqual(["cookieSession"]);
  });

  it("错误状态码声明齐全，轮换与吊销无请求体", () => {
    expect(Object.keys(op("/api/v1/app-tasks/tokens", "get").responses).sort()).toEqual([
      "200",
      "400",
      "401",
      "403",
      "500",
    ]);
    expect(Object.keys(op("/api/v1/app-tasks/tokens", "post").responses).sort()).toEqual([
      "201",
      "400",
      "401",
      "403",
      "404",
      "409",
      "500",
    ]);
    expect(Object.keys(op("/api/v1/app-tasks/tokens/{tokenId}", "patch").responses).sort()).toEqual(
      ["200", "400", "401", "403", "404", "409", "500"],
    );
    expect(
      Object.keys(op("/api/v1/app-tasks/tokens/{tokenId}/rotate", "post").responses).sort(),
    ).toEqual(["200", "400", "401", "403", "404", "500"]);
    expect(
      Object.keys(op("/api/v1/app-tasks/tokens/{tokenId}", "delete").responses).sort(),
    ).toEqual(["200", "400", "401", "403", "404", "500"]);
    expect(Object.keys(op("/api/v1/app-tasks", "post").responses).sort()).toEqual([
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
    expect(op("/api/v1/app-tasks/tokens/{tokenId}/rotate", "post").requestBody).toBeUndefined();
    expect(op("/api/v1/app-tasks/tokens/{tokenId}", "delete").requestBody).toBeUndefined();
  });
});

describe("严格入参、11 键令牌与 6 键最小回执、零敏感键（AT-02、AT-04、AT-05..07、AT-13）", () => {
  it("所有请求体均严格 additionalProperties=false", () => {
    for (const [path, method] of [
      ["/api/v1/app-tasks/tokens", "post"],
      ["/api/v1/app-tasks/tokens/{tokenId}", "patch"],
      ["/api/v1/app-tasks", "post"],
    ] as const) {
      const schema = body(op(path, method));
      expect(schema.additionalProperties, `${method} ${path}`).toBe(false);
    }
    expect(keysOf(body(op("/api/v1/app-tasks", "post")))).toEqual([
      "dedupeKey",
      "priority",
      "sourceSessionId",
      "text",
    ]);
  });

  it("AppTaskToken 恰好 11 键、IssuedAppTaskToken 恰好 2 键、AppTaskReceipt 恰好 6 键", () => {
    const listToken = field(json(op("/api/v1/app-tasks/tokens", "get"), "200"), "tokens")
      .items as Record<string, unknown>;
    expect(keysOf(listToken)).toEqual(TOKEN_KEYS);
    expect(listToken.additionalProperties).toBe(false);
    expect(isNullable(field(listToken, "rateLimitPerMinute"))).toBe(true);
    expect(isNullable(field(listToken, "dailyLimit"))).toBe(true);
    expect(isNullable(field(listToken, "lastUsedAt"))).toBe(true);
    expect(isNullable(field(listToken, "createdById"))).toBe(true);

    const created = json(op("/api/v1/app-tasks/tokens", "post"), "201");
    expect(keysOf(created)).toEqual(["secret", "token"]);
    expect(keysOf(field(created, "token"))).toEqual(TOKEN_KEYS);

    const rotated = json(op("/api/v1/app-tasks/tokens/{tokenId}/rotate", "post"), "200");
    expect(keysOf(rotated)).toEqual(["secret", "token"]);

    for (const status of ["201", "200"] as const) {
      const submitRes = json(op("/api/v1/app-tasks", "post"), status);
      expect(keysOf(submitRes), status).toEqual(["deduplicated", "inspection", "task"]);
      expect(requiredOf(submitRes).sort(), status).toEqual(["deduplicated", "task"]);
      const receipt = field(submitRes, "task");
      expect(keysOf(receipt), status).toEqual(RECEIPT_KEYS);
      expect(receipt.additionalProperties, status).toBe(false);
    }
  });

  it("读清单、局部更新与投递回执 Schema 绝不含 secret/tokenHash/password/path/root 及任务正文", () => {
    for (const [path, method] of [
      ["/api/v1/app-tasks/tokens", "get"],
      ["/api/v1/app-tasks/tokens/{tokenId}", "patch"],
      ["/api/v1/app-tasks", "post"],
    ] as const) {
      const o = op(path, method);
      const responseNames = Object.values(o.responses).flatMap((response) =>
        Object.values(response.content ?? {}).flatMap((media) => fieldNames(media.schema)),
      );
      for (const forbidden of [
        "secret",
        "tokenHash",
        "password",
        "path",
        "root",
        "sandboxId",
        "waitingReceiptSeq",
      ]) {
        expect(responseNames, `${method} ${path} 响应不应含 ${forbidden}`).not.toContain(forbidden);
      }
      if (path === "/api/v1/app-tasks") {
        expect(responseNames).not.toContain("text");
        expect(responseNames).not.toContain("createdById");
        expect(responseNames).not.toContain("reason");
      }
    }
  });
});
