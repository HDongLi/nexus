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
  UUID,
} from "./contract-shape.ts";
import { API_INFO, contractSources } from "./contract-sources.ts";
import { buildOpenApiDocument } from "./contract.ts";

/**
 * 工程文档模块的契约测试（规格 PD-01、PD-02、PD-04 的契约验收；设计 10「契约测试怎么钉住」，2026-12-03 T-0091）：
 * 只读生成的接口文档，不起数据库、不起进程。十八条的 x-auth、路径参数名、Entry 七键、UploadRecord 十键、
 * 十七条不出位置、追加一片的请求体类型，都在这里钉住。
 */

const doc = buildOpenApiDocument(contractSources(), API_INFO);
const paths = doc.paths ?? {};
const BASE = "/api/v1/projects/{projectId}/docs";
const ENTRIES = `${BASE}/entries`;
const UPLOADS = `${BASE}/uploads`;
const MEMBER = `${UPLOADS}/{uploadId}`;

/** 设计 10「十八条路由」的表：方法、路径、路径参数名、operationId、声明的状态码（升序）。访问级别十八条都是 user。 */
const ROUTES: Array<[string, string, string[], string, string[]]> = [
  ["get", ENTRIES, ["projectId"], "listDocEntries", ["200", "400", "401", "404", "500"]],
  ["get", `${BASE}/tree`, ["projectId"], "listDocFolders", ["200", "400", "401", "404", "500"]],
  [
    "post",
    `${BASE}/directories`,
    ["projectId"],
    "createDocDirectory",
    ["201", "400", "401", "403", "404", "409", "500"],
  ],
  [
    "post",
    `${BASE}/files`,
    ["projectId"],
    "createDocFile",
    ["201", "400", "401", "403", "404", "500"],
  ],
  ["patch", ENTRIES, ["projectId"], "renameDocEntry", ["200", "400", "401", "403", "404", "500"]],
  [
    "post",
    `${ENTRIES}/copy`,
    ["projectId"],
    "copyDocEntry",
    ["201", "400", "401", "403", "404", "500"],
  ],
  [
    "post",
    `${ENTRIES}/move`,
    ["projectId"],
    "moveDocEntry",
    ["200", "400", "401", "403", "404", "500"],
  ],
  ["delete", ENTRIES, ["projectId"], "deleteDocEntry", ["200", "400", "401", "403", "404", "500"]],
  [
    "get",
    `${BASE}/download`,
    ["projectId"],
    "downloadDocFile",
    ["200", "400", "401", "404", "500"],
  ],
  [
    "get",
    `${BASE}/content`,
    ["projectId"],
    "readDocContent",
    ["200", "400", "401", "404", "413", "422", "500"],
  ],
  [
    "put",
    `${BASE}/content`,
    ["projectId"],
    "writeDocContent",
    ["200", "400", "401", "403", "404", "413", "500"],
  ],
  ["get", `${BASE}/search`, ["projectId"], "searchDocEntries", ["200", "400", "401", "404", "500"]],
  [
    "get",
    `${BASE}/location`,
    ["projectId"],
    "readDocLocation",
    ["200", "400", "401", "404", "500"],
  ],
  ["get", UPLOADS, ["projectId"], "probeDocUpload", ["200", "400", "401", "404", "500"]],
  [
    "post",
    UPLOADS,
    ["projectId"],
    "beginDocUpload",
    ["200", "201", "400", "401", "403", "404", "500"],
  ],
  [
    "post",
    `${MEMBER}/chunks`,
    ["projectId", "uploadId"],
    "appendDocUploadChunk",
    ["200", "400", "401", "403", "404", "409", "413", "500"],
  ],
  [
    "post",
    `${MEMBER}/finish`,
    ["projectId", "uploadId"],
    "finishDocUpload",
    ["200", "400", "401", "403", "404", "409", "500"],
  ],
  [
    "post",
    `${MEMBER}/fail`,
    ["projectId", "uploadId"],
    "failDocUpload",
    ["200", "400", "401", "403", "404", "500"],
  ],
];
const OPERATION: Record<string, [string, string]> = Object.fromEntries(
  ROUTES.map(([method, path, , operationId]) => [operationId, [method, path]]),
);
const op = (operationId: string): Operation => {
  const found = OPERATION[operationId];
  if (found === undefined) throw new Error(`表里没有 ${operationId}`);
  const operation = (paths[found[1]] as Record<string, unknown> | undefined)?.[found[0]];
  if (operation === undefined) throw new Error(`契约里没有 ${found[0].toUpperCase()} ${found[1]}`);
  return operation as Operation;
};
const success = (operationId: string): Schema => json(op(operationId), "200");
const requestBody = (operationId: string): Schema =>
  core(op(operationId).requestBody?.content["application/json"]?.schema ?? {});

describe("十八条路由（规格 PD-01）", () => {
  it("恰好十八条，x-auth 都是 user，operationId 逐字相同，都带 cookie 鉴权，标签 project-docs 下恰是这十八条", () => {
    expect(
      ROUTES.map(([method, path, , operationId]) => [
        method,
        path,
        op(operationId)["x-auth"],
        op(operationId).operationId,
        op(operationId).tags,
      ]),
    ).toEqual(
      ROUTES.map(([method, path, , operationId]) => [
        method,
        path,
        "user",
        operationId,
        ["project-docs"],
      ]),
    );
    for (const [, , , operationId] of ROUTES)
      expect(op(operationId).security, operationId).toEqual([{ cookieSession: [] }]);
    expect(doc.tags).toContainEqual({ name: "project-docs" });
    const mine = new Set(ROUTES.map(([method, path]) => `${method} ${path}`));
    for (const [path, item] of Object.entries(paths)) {
      for (const [method, raw] of Object.entries(item as Record<string, unknown>)) {
        if ((raw as Operation).tags?.includes("project-docs"))
          expect(mine.has(`${method} ${path}`), `${method} ${path}`).toBe(true);
      }
    }
  });

  it("路径参数名是 projectId、uploadId，必填、是 UUID；查询串只有表里那几个", () => {
    const expected: Record<string, Array<[string, string, boolean]>> = {
      listDocEntries: [
        ["path", "query", false],
        ["projectId", "path", true],
      ],
      listDocFolders: [
        ["path", "query", false],
        ["projectId", "path", true],
      ],
      createDocDirectory: [["projectId", "path", true]],
      createDocFile: [["projectId", "path", true]],
      renameDocEntry: [["projectId", "path", true]],
      copyDocEntry: [["projectId", "path", true]],
      moveDocEntry: [["projectId", "path", true]],
      deleteDocEntry: [
        ["path", "query", true],
        ["projectId", "path", true],
      ],
      downloadDocFile: [
        ["path", "query", true],
        ["projectId", "path", true],
      ],
      readDocContent: [
        ["path", "query", true],
        ["projectId", "path", true],
      ],
      writeDocContent: [["projectId", "path", true]],
      searchDocEntries: [
        ["projectId", "path", true],
        ["q", "query", true],
      ],
      readDocLocation: [["projectId", "path", true]],
      probeDocUpload: [
        ["path", "query", true],
        ["projectId", "path", true],
      ],
      beginDocUpload: [["projectId", "path", true]],
      appendDocUploadChunk: [
        ["offset", "query", true],
        ["projectId", "path", true],
        ["replace", "query", false],
        ["uploadId", "path", true],
      ],
      finishDocUpload: [
        ["projectId", "path", true],
        ["uploadId", "path", true],
      ],
      failDocUpload: [
        ["projectId", "path", true],
        ["uploadId", "path", true],
      ],
    };
    for (const [, , , operationId] of ROUTES) {
      const o = op(operationId);
      expect(paramsOf(o), operationId).toEqual(expected[operationId]);
      for (const parameter of o.parameters ?? [])
        if (parameter.in === "path")
          expect(parameter.schema, `${operationId} 路径参数`).toEqual(UUID);
    }
  });

  it("每条路由声明的状态码和设计 10 的契约表一致（401、500 是平台统一的）", () => {
    for (const [, , , operationId, codes] of ROUTES)
      expect(Object.keys(op(operationId).responses).sort(), operationId).toEqual(codes);
  });

  it("归这一片的旧路径都不在契约里", () => {
    for (const path of Object.keys(paths))
      expect(path.startsWith("/api/projects/"), path).toBe(false);
  });
});

describe("几样形状（规格「几样形状」；设计 10「契约」）", () => {
  it("Entry 恰好七个键：path、name、kind、size、modifiedAt、mimeType、hasChildren；kind 两值；多一个键不许", () => {
    const entry = field(success("listDocEntries"), "entries").items as Schema;
    expect(keysOf(entry)).toEqual([
      "hasChildren",
      "kind",
      "mimeType",
      "modifiedAt",
      "name",
      "path",
      "size",
    ]);
    expect(requiredOf(entry).sort()).toEqual(keysOf(entry));
    expect(entry.additionalProperties).toBe(false);
    expect(field(entry, "kind").enum).toEqual(["directory", "file"]);
    expect(field(entry, "size")).toMatchObject({ type: "integer", minimum: 0 });
    expect(field(entry, "mimeType").type).toBe("string");
    expect(field(entry, "hasChildren").type).toBe("boolean");
    // 十八条里回条目的那几条都是同一个 Entry
    const entryOf = (operationId: string): string[] =>
      keysOf(
        field(
          json(
            op(operationId),
            ["createDocDirectory", "createDocFile", "copyDocEntry"].includes(operationId)
              ? "201"
              : "200",
          ),
          "entry",
        ),
      );
    for (const operationId of [
      "createDocDirectory",
      "renameDocEntry",
      "moveDocEntry",
      "writeDocContent",
    ]) {
      expect(entryOf(operationId), operationId).toEqual(keysOf(entry));
    }
  });

  it("UploadRecord 恰好十个键；status 四值；finishedAt 可空；列目录另带 truncated", () => {
    const record = field(json(op("beginDocUpload"), "201"), "upload");
    expect(keysOf(record)).toEqual([
      "createdAt",
      "createdById",
      "declaredBytes",
      "finishedAt",
      "id",
      "path",
      "projectId",
      "reason",
      "receivedBytes",
      "status",
    ]);
    expect(requiredOf(record).sort()).toEqual(keysOf(record));
    expect(field(record, "status").enum).toEqual(["uploading", "done", "failed", "canceled"]);
    expect(field(record, "finishedAt").type).toEqual(["string", "null"]);
    expect(keysOf(success("listDocEntries"))).toEqual(["entries", "truncated"]);
    expect(keysOf(field(success("finishDocUpload"), "upload"))).toEqual(keysOf(record));
    expect(keysOf(field(success("failDocUpload"), "upload"))).toEqual(keysOf(record));
  });

  it("开传的 200 按 conflict 分两支：冲突是 upload 为 null、conflict 真、size；续传是记录、conflict 假、size、offset", () => {
    const branches = json(op("beginDocUpload"), "200").oneOf as Schema[];
    expect(branches).toHaveLength(2);
    const [conflict, resumed] = branches as [Schema, Schema];
    expect(literal(field(conflict, "conflict"))).toBe(true);
    expect(field(conflict, "upload").type).toBe("null");
    expect(keysOf(conflict)).toEqual(["conflict", "size", "upload"]);
    expect(literal(field(resumed, "conflict"))).toBe(false);
    expect(keysOf(resumed)).toEqual(["conflict", "offset", "size", "upload"]);
  });

  it("删除回种类、件数、字节数；读文本回 path 和 content；探测和追加一片只回 size；给出位置只回 location", () => {
    expect(field(success("deleteDocEntry"), "removed").enum).toEqual(["directory", "file"]);
    expect(keysOf(success("deleteDocEntry"))).toEqual(["bytes", "files", "removed"]);
    expect(keysOf(success("readDocContent"))).toEqual(["content", "path"]);
    expect(keysOf(success("probeDocUpload"))).toEqual(["size"]);
    expect(keysOf(success("appendDocUploadChunk"))).toEqual(["size"]);
    expect(keysOf(success("readDocLocation"))).toEqual(["location"]);
  });

  it("十七条路由的请求体和全部回应里没有名字含 root、dir、absolute 的字段，也没有 location；只有给出位置那一条有 location（规格 PD-04）", () => {
    const LOCATION_LIKE = /root|dir|absolute/i;
    for (const [, , , operationId] of ROUTES) {
      const names = namesOf(op(operationId));
      expect(
        names.filter((name) => LOCATION_LIKE.test(name)),
        operationId,
      ).toEqual([]);
      expect(names.includes("location"), operationId).toBe(operationId === "readDocLocation");
    }
  });

  it("请求体和查询串都是严格对象；destination、overwrite、size（收口）、error 可省；追加一片的请求体是 application/octet-stream 的原始字节", () => {
    for (const operationId of [
      "createDocDirectory",
      "createDocFile",
      "renameDocEntry",
      "copyDocEntry",
      "moveDocEntry",
      "writeDocContent",
      "beginDocUpload",
      "finishDocUpload",
      "failDocUpload",
    ]) {
      expect(requestBody(operationId).additionalProperties, operationId).toBe(false);
    }
    expect(requiredOf(requestBody("copyDocEntry"))).toEqual(["path"]);
    expect(requiredOf(requestBody("moveDocEntry"))).toEqual(["path"]);
    expect(requiredOf(requestBody("beginDocUpload"))).toEqual(["path", "size"]);
    expect(field(requestBody("beginDocUpload"), "overwrite").type).toBe("boolean");
    expect(requiredOf(requestBody("finishDocUpload"))).toEqual([]);
    expect(field(requestBody("finishDocUpload"), "size")).toMatchObject({
      type: "integer",
      minimum: 0,
    });
    expect(field(requestBody("failDocUpload"), "error")).toMatchObject({
      type: "string",
      maxLength: 200,
    });
    expect(keysOf(requestBody("writeDocContent"))).toEqual(["content", "path"]);
    const chunk = op("appendDocUploadChunk").requestBody;
    expect(Object.keys(chunk?.content ?? {})).toEqual(["application/octet-stream"]);
    expect(chunk?.content["application/octet-stream"]?.schema).toEqual({
      type: "string",
      format: "binary",
    });
    expect(chunk?.required).toBe(true);
  });

  it("接口文档里也不出位置：路径模板里只有 projectId、uploadId 两个参数，字段名里没有盘上路径那种东西", () => {
    for (const path of Object.keys(paths)) {
      if (!path.includes("/docs")) continue;
      const names = [...path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]);
      expect(
        names.every((name) => name === "projectId" || name === "uploadId"),
        path,
      ).toBe(true);
    }
    const all = ROUTES.flatMap(([, , , operationId]) =>
      fieldNames(op(operationId).requestBody?.content ?? {}).concat(namesOf(op(operationId))),
    );
    for (const name of all)
      expect(name, name).not.toMatch(/absolutePath|filePath|storedPath|disk/i);
  });
});
