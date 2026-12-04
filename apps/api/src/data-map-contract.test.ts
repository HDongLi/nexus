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
 * 数据地图的契约测试（规格 DM-01、DM-03、DM-06 的契约那一半；设计 13「契约」；2026-12-04 T-0097）：只读生成的接口文档，
 * 不起数据库、不起进程。钉住：两条操作的访问级别都是 user、/api/v1/data-map 下没有第三条操作、查询串只有可省的 projectId、
 * 八个形状都是严格对象（键不多不少、都在 required 里）、没有名字像秘密的字段、没有 appRoot / dataRoot 这类键。
 */

const doc = buildOpenApiDocument(contractSources(), API_INFO);
const paths = doc.paths ?? {};
const COLLECTION = "/api/v1/data-map";
const REFRESH = `${COLLECTION}/refresh`;

const op = (path: string, method: string): Operation => {
  const operation = (paths[path] as Record<string, unknown> | undefined)?.[method];
  if (operation === undefined) throw new Error(`契约里没有 ${method.toUpperCase()} ${path}`);
  return operation as Operation;
};

/** 顺着属性名和数组元素（"[]"）往里走，每一步都去掉 JSON Schema 的包装。 */
const at = (schema: Schema, ...steps: string[]): Schema => {
  let current = core(schema);
  for (const step of steps)
    current = core(step === "[]" ? (current.items as Schema) : field(current, step));
  return current;
};

const ROOT = json(op(COLLECTION, "get"), "200");
const PROJECT = at(ROOT, "projects", "[]");
const LOCATION = at(PROJECT, "locations", "[]");
const DECLARATION = at(LOCATION, "declaration");
/** 声明里的一条（DataPath，三个键）。 */
const DATA_PATH = at(DECLARATION, "paths", "[]");
/** 落点 paths 里的一条（DataState，八个键）。 */
const DATA_STATE = at(LOCATION, "paths", "[]");

const strict = (schema: Schema, keys: string[], label: string): void => {
  expect(keysOf(schema), label).toEqual(keys);
  expect(requiredOf(schema).sort(), `${label} 的 required`).toEqual(keys);
  expect(schema.additionalProperties, `${label} 的 additionalProperties`).toBe(false);
};

describe("两条路由（规格 DM-01、DM-03）", () => {
  it("x-auth 都是 user，operationId 逐字相同，都带 cookie 鉴权；/api/v1/data-map 下没有第三条操作", () => {
    expect([op(COLLECTION, "get")["x-auth"], op(REFRESH, "post")["x-auth"]]).toEqual([
      "user",
      "user",
    ]);
    expect([op(COLLECTION, "get").operationId, op(REFRESH, "post").operationId]).toEqual([
      "getDataMap",
      "refreshDataMap",
    ]);
    for (const operation of [op(COLLECTION, "get"), op(REFRESH, "post")])
      expect(operation.security).toEqual([{ cookieSession: [] }]);
    expect(Object.keys(paths[COLLECTION] as Record<string, unknown>)).toEqual(["get"]);
    expect(Object.keys(paths[REFRESH] as Record<string, unknown>)).toEqual(["post"]);
    for (const [path, item] of Object.entries(paths)) {
      for (const [method, raw] of Object.entries(item as Record<string, unknown>)) {
        if ((raw as Operation).tags?.includes("data-map"))
          expect([COLLECTION, REFRESH].includes(path), `${method} ${path}`).toBe(true);
      }
    }
    expect(doc.tags).toContainEqual({ name: "data-map" });
  });

  it("查询串只有可省的 projectId（UUID）；刷新没有请求体；声明的状态码和设计 13 的契约表一致", () => {
    expect(paramsOf(op(COLLECTION, "get"))).toEqual([["projectId", "query", false]]);
    const query = op(COLLECTION, "get").parameters?.find(
      (parameter) => parameter.name === "projectId",
    )?.schema;
    // 可省的查询参数在契约里是「不必填的 uuid」（生成器不写 null）。
    expect(query).toMatchObject({ type: "string", format: "uuid" });
    expect(op(REFRESH, "post").requestBody).toBeUndefined();
    expect(Object.keys(op(COLLECTION, "get").responses).sort()).toEqual([
      "200",
      "400",
      "401",
      "404",
      "500",
    ]);
    expect(Object.keys(op(REFRESH, "post").responses).sort()).toEqual(["202", "401", "403", "500"]);
  });

  it("归这一片的旧路径都不在契约里（规格 DM-03）", () => {
    for (const path of Object.keys(paths)) {
      expect(path.startsWith("/api/platform/"), path).toBe(false);
      expect(path === "/api/data/manifest" || path.endsWith("/data/manifest"), path).toBe(false);
    }
  });
});

describe("八个形状都是严格对象，键不多不少（规格「几样形状」）", () => {
  it("回应、ProjectData、authority、Location、Declaration、DataPath、DataState、sidecars、Sidecar、Audit、finding、BackupSummary", () => {
    strict(ROOT, ["generatedAt", "projects"], "回应");
    strict(PROJECT, ["authority", "displayName", "locations", "projectId", "slug"], "ProjectData");
    strict(at(PROJECT, "authority"), ["serverId", "serverName", "state"], "authority");
    strict(
      LOCATION,
      [
        "audit",
        "backup",
        "bindingId",
        "declaration",
        "deployedAt",
        "deployedCommit",
        "enabled",
        "isAuthority",
        "measuredAt",
        "paths",
        "problem",
        "serverId",
        "serverName",
      ],
      "Location",
    );
    strict(DECLARATION, ["commit", "paths", "reason", "source"], "Declaration");
    strict(DATA_PATH, ["kind", "note", "path"], "DataPath");
    strict(
      DATA_STATE,
      ["isDir", "kind", "modifiedAt", "path", "reason", "sidecars", "size", "state"],
      "DataState",
    );
    strict(at(DATA_STATE, "sidecars"), ["journal", "shm", "wal"], "sidecars");
    strict(at(DATA_STATE, "sidecars", "wal"), ["modifiedAt", "size"], "Sidecar");
    strict(at(LOCATION, "audit"), ["checkedAt", "findings", "reason"], "Audit");
    strict(at(LOCATION, "audit", "findings", "[]"), ["name", "sizeBytes"], "finding");
    strict(
      at(LOCATION, "backup"),
      ["count", "lastFailedAt", "latestAt", "latestSize"],
      "BackupSummary",
    );
    strict(json(op(REFRESH, "post"), "202"), ["ok"], "刷新的回应");
  });

  it("枚举：source 五值、state 三值、kind 两值、authority 的 state 两值；size、backup 可空；时间是带时区的 ISO 或空串", () => {
    expect(field(DECLARATION, "source")).toMatchObject({
      enum: ["deployed", "missing", "invalid", "unreadable", "not_deployed"],
    });
    expect(field(DATA_STATE, "state")).toMatchObject({
      enum: ["present", "missing", "unreadable"],
    });
    expect(field(DATA_STATE, "kind")).toMatchObject({ enum: ["file", "dir"] });
    expect(field(DATA_STATE, "size").type).toContain("null");
    expect(field(LOCATION, "backup").type).toContain("null");
    expect(field(at(PROJECT, "authority"), "state")).toMatchObject({ enum: ["single", "none"] });
    for (const [schema, name] of [
      [LOCATION, "measuredAt"],
      [LOCATION, "deployedAt"],
      [ROOT, "generatedAt"],
    ] as const) {
      const value = field(schema, name);
      // 可空的时间：anyOf 的两个成员，一个是带时区的时间，一个是空串的字面量。
      const members = (value.anyOf as Schema[] | undefined) ?? [];
      expect(
        members.some((member) => member.type === "string" && member.format === "date-time"),
        name,
      ).toBe(true);
      expect(
        members.some((member) => member.type === "string" && literal(member) === ""),
        name,
      ).toBe(true);
    }
    expect(
      ((field(LOCATION, "deployedCommit").anyOf as Schema[] | undefined) ?? []).some(
        (member) => member.pattern === "^[0-9a-f]{40}$",
      ),
    ).toBe(true);
  });
});

describe("契约里不出秘密、不出服务器上的路径（规格 DM-06）", () => {
  const SECRET_LIKE = /password|secret|key|token/i;

  it("两条路由的回应里没有名字像秘密的字段（不分大小写），没有 appRoot、dataRoot、connection、host 这类键", () => {
    for (const operation of [op(COLLECTION, "get"), op(REFRESH, "post")]) {
      const names = namesOf(operation);
      expect(
        names.filter((name) => SECRET_LIKE.test(name)),
        operation.operationId,
      ).toEqual([]);
      for (const name of [
        "appRoot",
        "dataRoot",
        "connection",
        "host",
        "port",
        "user",
        "command",
        "stdout",
        "stderr",
      ]) {
        expect(names, `${operation.operationId} 里有 ${name}`).not.toContain(name);
      }
    }
  });

  it("响应正文里名字像路径的只有声明里的相对路径（path、paths），没有 root、release、current、dataDir 这类服务器上的位置", () => {
    const names = [...new Set(fieldNames(ROOT))];
    expect(names.filter((name) => /path/i.test(name)).sort()).toEqual(["path", "paths"]);
    // isDir 是「实际是不是目录」的布尔标记（规格 DM-32），不是位置。
    expect(
      names.filter((name) => name !== "isDir" && /root|release|current|dir/i.test(name)),
    ).toEqual([]);
  });
});
