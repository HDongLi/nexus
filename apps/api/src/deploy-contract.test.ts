import { describe, expect, it } from "vitest";
import {
  fieldNames,
  namesOf,
  type Operation,
  paramsOf,
  type Schema,
  UUID,
} from "./contract-shape.ts";
import { API_INFO, contractSources } from "./contract-sources.ts";
import { buildOpenApiDocument } from "./contract.ts";

/**
 * 发布模块的契约测试，路由那一半（规格 RL-01 到 RL-03、RL-06、RL-07 的契约验收；设计 06b「契约」）：
 * 只读生成的接口文档，不起数据库、不起进程。形状那一半在 deploy-contract-shapes.test.ts。
 */

const doc = buildOpenApiDocument(contractSources(), API_INFO);
const paths = doc.paths ?? {};
const COLLECTION = "/api/v1/bindings";
const MEMBER = `${COLLECTION}/{bindingId}`;
const RELEASES = "/api/v1/releases";

/** 规格的路由表（RL-01 的后十二条）：方法、路径、访问级别、路径参数名、operationId。 */
const ROUTES: Array<[string, string, string, string | undefined, string]> = [
  ["get", COLLECTION, "user", undefined, "listBindings"],
  ["post", COLLECTION, "admin", undefined, "createBinding"],
  ["patch", MEMBER, "admin", "bindingId", "updateBinding"],
  ["post", `${MEMBER}/disable`, "admin", "bindingId", "disableBinding"],
  ["post", `${MEMBER}/enable`, "admin", "bindingId", "enableBinding"],
  ["delete", MEMBER, "admin", "bindingId", "deleteBinding"],
  ["get", `${MEMBER}/releases/preflight`, "user", "bindingId", "preflightRelease"],
  ["post", `${MEMBER}/releases`, "user", "bindingId", "startRelease"],
  ["post", `${MEMBER}/rollback`, "user", "bindingId", "rollbackBinding"],
  ["get", RELEASES, "user", undefined, "listReleases"],
  ["get", `${RELEASES}/{releaseId}`, "user", "releaseId", "getRelease"],
  ["get", `${RELEASES}/{releaseId}/log`, "user", "releaseId", "readReleaseLog"],
];

const op = (path: string, method: string): Operation => {
  const operation = (paths[path] as Record<string, unknown> | undefined)?.[method];
  if (operation === undefined) throw new Error(`契约里没有 ${method.toUpperCase()} ${path}`);
  return operation as Operation;
};
const operations = (): Operation[] => ROUTES.map(([method, path]) => op(path, method));
const querySchema = (path: string, method: string, name: string): Schema | undefined =>
  op(path, method).parameters?.find((parameter) => parameter.name === name)?.schema;

describe("十二条路由（规格 RL-01）", () => {
  it("恰好十二条，x-auth 与规格的表一致，operationId 逐字相同，都带 cookie 鉴权", () => {
    expect(
      ROUTES.map(([method, path]) => [
        method,
        path,
        op(path, method)["x-auth"],
        op(path, method).operationId,
      ]),
    ).toEqual(
      ROUTES.map(([method, path, level, _param, operationId]) => [
        method,
        path,
        level,
        operationId,
      ]),
    );
    for (const o of operations())
      expect(o.security, o.operationId).toEqual([{ cookieSession: [] }]);
    expect(doc.tags).toContainEqual({ name: "deploy" });
  });

  it("路径参数名都是编号：bindingId、releaseId，必填，是 UUID；查询串只有规格表里那几个，都可省", () => {
    const uuidQuery = (name: string): [string, string, boolean] => [name, "query", false];
    const expected: Record<string, Array<[string, string, boolean]>> = {
      listBindings: [uuidQuery("projectId"), uuidQuery("serverId")],
      createBinding: [],
      updateBinding: [["bindingId", "path", true]],
      disableBinding: [["bindingId", "path", true]],
      enableBinding: [["bindingId", "path", true]],
      deleteBinding: [["bindingId", "path", true]],
      preflightRelease: [
        ["bindingId", "path", true],
        ["mode", "query", false],
      ],
      startRelease: [["bindingId", "path", true]],
      rollbackBinding: [["bindingId", "path", true]],
      listReleases: [
        uuidQuery("cursor"),
        uuidQuery("projectId"),
        uuidQuery("serverId"),
        ["status", "query", false],
      ],
      getRelease: [["releaseId", "path", true]],
      readReleaseLog: [
        ["after", "query", false],
        ["releaseId", "path", true],
      ],
    };
    for (const o of operations()) {
      expect(paramsOf(o), o.operationId).toEqual(expected[o.operationId]);
      for (const parameter of o.parameters ?? []) {
        if (parameter.in === "path")
          expect(parameter.schema, `${o.operationId} 路径参数`).toEqual(UUID);
      }
    }
    expect(querySchema(`${MEMBER}/releases/preflight`, "get", "mode")).toMatchObject({
      enum: ["release", "rollback"],
    });
    // 可省的查询参数在契约里写成 type 数组（integer 加 null）。
    expect(querySchema(`${RELEASES}/{releaseId}/log`, "get", "after")).toMatchObject({
      minimum: 0,
    });
    expect(querySchema(`${RELEASES}/{releaseId}/log`, "get", "after")?.type).toContain("integer");
    expect(querySchema(RELEASES, "get", "status")).toMatchObject({
      enum: ["running", "succeeded", "failed", "interrupted"],
    });
  });

  it("每条路由声明的状态码和设计 06b 的契约表一致（401、500 是平台统一的）", () => {
    const expected: Record<string, string[]> = {
      listBindings: ["200", "400", "401", "500"],
      createBinding: ["200", "201", "400", "401", "403", "500"],
      updateBinding: ["200", "400", "401", "403", "404", "500"],
      disableBinding: ["200", "401", "403", "404", "500"],
      enableBinding: ["200", "401", "403", "404", "500"],
      deleteBinding: ["200", "401", "403", "404", "409", "500"],
      preflightRelease: ["200", "400", "401", "404", "500"],
      startRelease: ["202", "401", "404", "409", "422", "500"],
      rollbackBinding: ["202", "401", "404", "409", "422", "500"],
      listReleases: ["200", "400", "401", "500"],
      getRelease: ["200", "401", "404", "500"],
      readReleaseLog: ["200", "400", "401", "404", "500"],
    };
    for (const o of operations())
      expect(Object.keys(o.responses).sort(), o.operationId).toEqual(expected[o.operationId]);
  });

  it("归这一波的旧路径都不在契约里（规格 RL-03）", () => {
    for (const path of Object.keys(paths)) {
      expect(path.startsWith("/api/platform/"), path).toBe(false);
      expect(
        /^\/api\/projects\/[^/]+\/(release|release-auto|migrations\/pending)$/.test(path),
        path,
      ).toBe(false);
    }
  });
});

describe("契约里不出秘密、不出连接档案（规格 RL-02、RL-06、RL-07 的契约验收）", () => {
  const SECRET_LIKE = /password|secret|key|token/i;

  it("十二条路由的请求体和全部回应里，没有名字像秘密的字段（不分大小写）", () => {
    for (const o of operations()) {
      expect(
        namesOf(o).filter((name) => SECRET_LIKE.test(name)),
        o.operationId,
      ).toEqual([]);
    }
  });

  it("连接档案和应用根目录在发布模块的任何一条路由上都不出现（它们只住在服务器模块的管理员路由上）", () => {
    for (const o of operations()) {
      const names = namesOf(o);
      for (const name of ["connection", "appRoot", "host", "port", "user"]) {
        expect(names, `${o.operationId} 里有 ${name}`).not.toContain(name);
      }
    }
  });

  it("没有一条路由免鉴权：十二条之外，接口文档里也没有发布模块的别的操作", () => {
    const mine = new Set(ROUTES.map(([method, path]) => `${method} ${path}`));
    for (const [path, item] of Object.entries(paths)) {
      for (const [method, raw] of Object.entries(item as Record<string, unknown>)) {
        const operation = raw as Operation;
        if (operation.tags?.includes("deploy")) {
          expect(mine.has(`${method} ${path}`), `${method} ${path}`).toBe(true);
        }
      }
    }
    // 自动发布不在接口面上（规格 RL-07、RL-54）：没有哪个请求体报得出「触发」或「发起人」——触发由路由定，发起人是登录的人。
    const bodyNames = operations().flatMap((o) =>
      Object.values(o.requestBody?.content ?? {}).flatMap((media) => fieldNames(media.schema)),
    );
    expect(bodyNames).not.toContain("trigger");
    expect(bodyNames).not.toContain("actorId");
  });
});
