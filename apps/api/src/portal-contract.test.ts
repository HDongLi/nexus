import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  core,
  field,
  fieldNames,
  json,
  keysOf,
  literal,
  namesOf,
  type Operation,
  paramsOf,
  requiredOf,
  type Schema,
} from "./contract-shape.ts";
import { API_INFO, contractSources } from "./contract-sources.ts";
import { buildOpenApiDocument } from "./contract.ts";

/**
 * 门户模块的契约测试（规格 AP-01、AP-03、AP-04、AP-11；设计 P2，2026-12-06 W2-P2-BE）。
 * 不起数据库、不起进程：钉住四条路由访问级别与严格形状、无旧路径、无路径/秘密字段，
 * 并对 infra/nginx/edge.conf.example 做静态模板校验。
 */

const doc = buildOpenApiDocument(contractSources(), API_INFO);
const paths = doc.paths ?? {};
const USER_APPS = "/api/v1/portal/apps";
const ADMIN_APPS = "/api/v1/portal/admin/apps";
const ADMIN_APP = "/api/v1/portal/admin/apps/{projectId}";

const op = (path: string, method: string): Operation => {
  const operation = (paths[path] as Record<string, unknown> | undefined)?.[method];
  if (operation === undefined) throw new Error(`契约里没有 ${method.toUpperCase()} ${path}`);
  return operation as Operation;
};

const at = (schema: Schema, ...steps: string[]): Schema => {
  let current = core(schema);
  for (const step of steps) {
    current = core(step === "[]" ? (current.items as Schema) : field(current, step));
  }
  return current;
};

const strict = (schema: Schema, keys: string[], label: string): void => {
  const sorted = [...keys].sort();
  expect(keysOf(schema), label).toEqual(sorted);
  expect(requiredOf(schema).sort(), `${label} 的 required`).toEqual(sorted);
  expect(schema.additionalProperties, `${label} 的 additionalProperties`).toBe(false);
};

const APP_ENTRY_KEYS = [
  "entryMode",
  "subpath",
  "externalUrl",
  "icon",
  "description",
  "category",
  "published",
  "sortOrder",
];
const PORTAL_APP_KEYS = [
  "projectId",
  "slug",
  "displayName",
  "avatar",
  "icon",
  "description",
  "category",
  "entryUrl",
  "entryMode",
  "health",
  "runningVersion",
  "deployedAt",
  "role",
];
const AUTHORITY_KEYS = [
  "serverId",
  "serverName",
  "health",
  "runningVersion",
  "deployedCommit",
  "deployedAt",
  "healthCheckedAt",
];
const PROD_ADMIN_APP_KEYS = [
  "projectId",
  "slug",
  "displayName",
  "avatar",
  "deployed",
  "enabledBindingCount",
  "groupCount",
  "zeroGroupWarning",
  "entry",
  "authority",
  "resolvedEntryUrl",
];

describe("四条门户路由与访问级别（AP-01、AP-03）", () => {
  it("四条操作 x-auth、operationId、cookieSession 与响应状态码均和设计 P2 契约表一致", () => {
    const listUser = op(USER_APPS, "get");
    const listAdmin = op(ADMIN_APPS, "get");
    const upsert = op(ADMIN_APP, "put");
    const reset = op(ADMIN_APP, "delete");

    expect([listUser["x-auth"], listAdmin["x-auth"], upsert["x-auth"], reset["x-auth"]]).toEqual([
      "user",
      "user",
      "user",
      "user",
    ]);
    expect([
      listUser.operationId,
      listAdmin.operationId,
      upsert.operationId,
      reset.operationId,
    ]).toEqual([
      "listPortalApps",
      "listProdAdminApps",
      "upsertPortalAppEntry",
      "resetPortalAppEntry",
    ]);

    for (const operation of [listUser, listAdmin, upsert, reset]) {
      expect(operation.security).toEqual([{ cookieSession: [] }]);
    }

    expect(paramsOf(listUser)).toEqual([]);
    expect(paramsOf(listAdmin)).toEqual([]);
    expect(paramsOf(upsert)).toEqual([["projectId", "path", true]]);
    expect(paramsOf(reset)).toEqual([["projectId", "path", true]]);
    expect(reset.requestBody).toBeUndefined();

    expect(Object.keys(listUser.responses).sort()).toEqual(["200", "401", "500"]);
    expect(Object.keys(listAdmin.responses).sort()).toEqual(["200", "401", "403", "500"]);
    expect(Object.keys(upsert.responses).sort()).toEqual([
      "200",
      "400",
      "401",
      "403",
      "404",
      "409",
      "500",
    ]);
    expect(Object.keys(reset.responses).sort()).toEqual(["200", "400", "401", "403", "404", "500"]);

    expect(doc.tags).toContainEqual({ name: "portal" });
    const portalOps: string[] = [];
    for (const [path, item] of Object.entries(paths)) {
      for (const [method, raw] of Object.entries(item as Record<string, unknown>)) {
        if ((raw as Operation).tags?.includes("portal")) {
          portalOps.push(`${method.toUpperCase()} ${path}`);
        }
      }
    }
    expect(portalOps.sort()).toEqual(
      [`GET ${USER_APPS}`, `GET ${ADMIN_APPS}`, `PUT ${ADMIN_APP}`, `DELETE ${ADMIN_APP}`].sort(),
    );
  });

  it("旧路径不在契约中（AP-03）", () => {
    for (const legacy of [
      "/api/my/apps",
      "/api/platform/prod-apps",
      "/api/dev-console-base",
      "/api/session/echo",
    ]) {
      expect(paths[legacy], legacy).toBeUndefined();
    }
  });
});

describe("严格 Schema 形状（规格「形状定义」）", () => {
  it("AppEntryConfig、PortalApp、AuthoritySnapshot、ProdAdminApp 及响应包装均为严格对象", () => {
    const userRoot = json(op(USER_APPS, "get"), "200");
    const portalApp = at(userRoot, "apps", "[]");
    strict(userRoot, ["apps"], "listPortalApps 200");
    strict(portalApp, PORTAL_APP_KEYS, "PortalApp");

    const adminRoot = json(op(ADMIN_APPS, "get"), "200");
    const adminApp = at(adminRoot, "apps", "[]");
    const adminEntry = at(adminApp, "entry");
    const authority = at(adminApp, "authority");
    strict(adminRoot, ["apps"], "listProdAdminApps 200");
    // 2026-12-10 T-0115（设计 2A §5.2、§7.2）：ProdAdminApp 12 键，其中 directUserCount 为向后兼容可选键（必填仍为原 11 键）。
    expect(keysOf(adminApp), "ProdAdminApp").toEqual(
      [...PROD_ADMIN_APP_KEYS, "directUserCount"].sort(),
    );
    expect(requiredOf(adminApp).sort(), "ProdAdminApp 的 required").toEqual(
      [...PROD_ADMIN_APP_KEYS].sort(),
    );
    expect(adminApp.additionalProperties, "ProdAdminApp 的 additionalProperties").toBe(false);
    expect(field(adminApp, "directUserCount")).toMatchObject({ type: "integer", minimum: 0 });
    strict(adminEntry, APP_ENTRY_KEYS, "ProdAdminApp.entry");
    strict(authority, AUTHORITY_KEYS, "AuthoritySnapshot");
    expect(field(adminApp, "authority").type).toContain("null");

    // 2026-12-11 T-0123（设计 §2.3）：PUT 请求体为严格对象，原 7 键必填 + category 可选（向后兼容存量 7 键调用方）。
    const putBody = op(ADMIN_APP, "put").requestBody?.content["application/json"]?.schema ?? {};
    expect(keysOf(putBody), "PUT UpsertAppEntryInput").toEqual([...APP_ENTRY_KEYS].sort());
    expect(requiredOf(putBody).sort(), "PUT UpsertAppEntryInput 的 required").toEqual(
      APP_ENTRY_KEYS.filter((key) => key !== "category").sort(),
    );
    expect(putBody.additionalProperties, "PUT UpsertAppEntryInput 的 additionalProperties").toBe(
      false,
    );
    expect(field(putBody, "category")).toMatchObject({ type: "string", maxLength: 128 });
    expect(field(adminEntry, "category")).toMatchObject({ type: "string" });
    expect(field(portalApp, "category")).toMatchObject({ type: "string" });

    const putOk = json(op(ADMIN_APP, "put"), "200");
    strict(putOk, ["entry", "resolvedEntryUrl"], "upsertPortalAppEntry 200");
    strict(at(putOk, "entry"), APP_ENTRY_KEYS, "upsertPortalAppEntry 200 entry");

    const delOk = json(op(ADMIN_APP, "delete"), "200");
    strict(delOk, ["ok"], "resetPortalAppEntry 200");
    expect(literal(field(delOk, "ok"))).toBe(true);

    // 校验可空时间（ISO datetime 或空串）与枚举约束
    const deployedAtMembers = (field(portalApp, "deployedAt").anyOf as Schema[] | undefined) ?? [];
    expect(
      deployedAtMembers.some((member) => member.type === "string" && member.format === "date-time"),
    ).toBe(true);
    expect(
      deployedAtMembers.some((member) => member.type === "string" && literal(member) === ""),
    ).toBe(true);
    expect(field(portalApp, "role")).toMatchObject({ enum: ["user", "admin"] });
    expect(field(adminEntry, "entryMode")).toMatchObject({ enum: ["subpath", "external"] });
    expect(field(adminEntry, "sortOrder")).toMatchObject({
      type: "integer",
      minimum: -10_000,
      maximum: 10_000,
    });
  });
});

describe("契约零路径与零敏感字段外泄（AP-04）", () => {
  it("四条路由的请求与响应不含服务器路径、主机连接、内部端口或秘密字段", () => {
    const forbidden = [
      "appRoot",
      "appDir",
      "dataRoot",
      "port",
      "service",
      "host",
      "connection",
      "password",
      "secret",
      "token",
      "key",
      "command",
      "stdout",
      "stderr",
    ];
    for (const operation of [
      op(USER_APPS, "get"),
      op(ADMIN_APPS, "get"),
      op(ADMIN_APP, "put"),
      op(ADMIN_APP, "delete"),
    ]) {
      const names = new Set([...namesOf(operation), ...fieldNames(json(operation, "200"))]);
      for (const bad of forbidden) {
        expect(names.has(bad), `${operation.operationId} 含禁止字段 ${bad}`).toBe(false);
      }
    }
  });
});

describe("边缘 nginx auth_request 模板静态审查（AP-11）", () => {
  it("包含 /signin-oidc、_nxauth 内部子请求、auth_request 强制覆盖身份头且无真实地址", () => {
    const templatePath = fileURLToPath(
      new URL("../../../infra/nginx/edge.conf.example", import.meta.url),
    );
    const content = readFileSync(templatePath, "utf8");

    for (const required of [
      "location = /signin-oidc",
      "proxy_pass http://<上游地址>;",
      "location @nx_login",
      "return 302 /login?next=$request_uri;",
      "location @nx_forbidden",
      "return 302 /apps?forbidden=1;",
      "location = /_nxauth_<工程短名>",
      "internal;",
      "proxy_pass http://<上游地址>/api/auth/check?app=<工程短名>;",
      "proxy_pass_request_body off;",
      'proxy_set_header Content-Length "";',
      "location /<工程子路径>/",
      "auth_request /_nxauth_<工程短名>;",
      "auth_request_set $nx_user $upstream_http_x_nexus_user;",
      "auth_request_set $nx_role $upstream_http_x_nexus_role;",
      "error_page 401 = @nx_login;",
      "error_page 403 = @nx_forbidden;",
      "proxy_set_header X-Forwarded-Prefix /<工程子路径>;",
      "proxy_set_header X-Nexus-User $nx_user;",
      "proxy_set_header X-Nexus-Role $nx_role;",
    ]) {
      expect(content, `模板缺少：${required}`).toContain(required);
    }

    // 除回环 127.0.0.1 外不得出现任何具体 IPv4 字面量
    const ipv4 = content.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g) ?? [];
    for (const addr of ipv4) {
      expect(addr, `模板含非回环 IP：${addr}`).toBe("127.0.0.1");
    }
  });
});
