import { describe, expect, it } from "vitest";
import { API_INFO, contractSources } from "./contract-sources.ts";
import { buildOpenApiDocument } from "./contract.ts";

/**
 * 数据工单模块的契约测试（规格 DJ-01、DJ-03、DJ-05、DJ-59、DJ-63、DJ-64、DJ-65 的契约验收；设计 09「契约」，2026-12-03 T-0089）。
 * 只读生成的接口文档，不起数据库。页面一族五条按新版的习惯；兼容面九条照旧契约（规格「外部契约（兼容）」甲的表），
 * 成功体多出来的键可以有、少的和改名的不行（规格 DJ-64）。
 */

interface Schema {
  [key: string]: unknown;
}
interface Operation {
  operationId: string;
  "x-auth"?: string;
  security?: unknown;
  tags?: string[];
  parameters?: Array<{ name: string; in: string; required?: boolean; schema?: Schema }>;
  requestBody?: { required?: boolean; content: Record<string, { schema: Schema }> };
  responses: Record<string, { content?: Record<string, { schema: Schema }> }>;
}

const doc = buildOpenApiDocument(contractSources(), API_INFO);
const paths = doc.paths ?? {};
const COLLECTION = "/api/v1/projects/{projectId}/data-jobs";
const MEMBER = "/api/v1/data-jobs/{dataJobId}";
const BASE = "/api/datajobs";
const CHUNK = `${BASE}/chunk`;

/** 页面一族五条（规格「路由与总则」）：方法、路径、路径参数名、operationId。 */
const PAGE: Array<[string, string, string, string]> = [
  ["get", COLLECTION, "projectId", "listDataJobs"],
  ["get", MEMBER, "dataJobId", "getDataJob"],
  ["get", `${MEMBER}/download`, "dataJobId", "downloadDataJob"],
  ["post", `${MEMBER}/cancel`, "dataJobId", "cancelDataJob"],
  ["post", `${MEMBER}/retry`, "dataJobId", "retryDataJob"],
];
/** 兼容面九条（规格「外部契约（兼容）」甲的表）：方法、路径、查询参数名、operationId。 */
const COMPAT: Array<[string, string, string[], string]> = [
  ["post", BASE, ["app", "filename"], "compatCreateDataJob"],
  ["get", BASE, ["app", "limit"], "compatListDataJobs"],
  ["post", `${BASE}/export`, ["app", "filename"], "compatEnqueueExport"],
  ["get", `${BASE}/{job}/download`, [], "compatDownloadDataJob"],
  ["post", `${CHUNK}/begin`, ["app", "filename", "size"], "compatBeginChunkSession"],
  ["get", CHUNK, ["sid"], "compatProbeChunkSession"],
  ["post", CHUNK, ["sid", "offset"], "compatAppendChunk"],
  ["post", `${CHUNK}/finish`, ["sid", "size"], "compatFinishChunkSession"],
  ["post", `${CHUNK}/abort`, ["sid"], "compatAbortChunkSession"],
];

const op = (path: string, method: string): Operation => {
  const operation = (paths[path] as Record<string, unknown> | undefined)?.[method];
  if (operation === undefined) throw new Error(`契约里没有 ${method.toUpperCase()} ${path}`);
  return operation as Operation;
};
const UUID = { type: "string", format: "uuid" };
const INTEGER = { type: "integer", minimum: 0 };
function literal(schema: Schema): unknown {
  if (schema.const !== undefined) return schema.const;
  const choices = schema.enum as unknown[] | undefined;
  return choices !== undefined && choices.length === 1 ? choices[0] : undefined;
}
function isNullable(schema: Schema): boolean {
  const types = schema.type as unknown;
  if (Array.isArray(types) && types.includes("null")) return true;
  return ((schema.anyOf as Schema[] | undefined) ?? []).some((member) => member.type === "null");
}
/** 去掉 JSON Schema 的包装：zod 的 union 写成 anyOf，里面只有一个「真」成员时就是它。 */
function core(schema: Schema): Schema {
  const anyOf = schema.anyOf as Schema[] | undefined;
  if (anyOf === undefined) return schema;
  const real = anyOf.filter((member) => member.type !== "null" && literal(member) !== "");
  return real.length === 1 && real[0] !== undefined ? core(real[0]) : schema;
}
const properties = (schema: Schema): Record<string, Schema> =>
  (schema.properties as Record<string, Schema>) ?? {};
const keysOf = (schema: Schema): string[] => Object.keys(properties(schema)).sort();
const requiredOf = (schema: Schema): string[] => (schema.required as string[] | undefined) ?? [];
const field = (schema: Schema, name: string): Schema => {
  const inner = properties(schema)[name];
  if (inner === undefined) throw new Error(`契约里没有字段 ${name}`);
  return inner;
};
const json = (o: Operation, status: string): Schema =>
  core(o.responses[status]?.content?.["application/json"]?.schema ?? {});
const paramsIn = (o: Operation, place: "path" | "query") =>
  (o.parameters ?? []).filter((parameter) => parameter.in === place);
/** 一个字段在契约里的名字列表：属性名、数组元素的、嵌套对象的（不管 additionalProperties 里面的）。 */
function fieldNames(schema: unknown, out: string[] = []): string[] {
  if (typeof schema !== "object" || schema === null) return out;
  const record = schema as {
    properties?: Record<string, unknown>;
    items?: unknown;
    anyOf?: unknown[];
  };
  for (const [name, inner] of Object.entries(record.properties ?? {})) {
    out.push(name);
    fieldNames(inner, out);
  }
  fieldNames(record.items, out);
  for (const member of record.anyOf ?? []) fieldNames(member, out);
  return out;
}
const expectKeys = (schema: Schema, keys: string[], label: string): void => {
  expect(schema.additionalProperties, label).toBe(false);
  expect(keysOf(schema), label).toEqual([...keys].sort());
  expect(requiredOf(schema).sort(), label).toEqual([...keys].sort());
};

describe("十四条路由都挂在访问闸之后（规格 DJ-01、DJ-59、DJ-63）", () => {
  it("页面一族五条：x-auth 都是 user、带 cookie 鉴权、路径参数名照表且是 UUID、operationId 逐字相同；清单只有 limit 一个查询参数", () => {
    for (const [method, path, param, operationId] of PAGE) {
      const o = op(path, method);
      expect(o["x-auth"], operationId).toBe("user");
      expect(o.security, operationId).toEqual([{ cookieSession: [] }]);
      expect(o.tags, operationId).toContain("data-jobs");
      expect(paramsIn(o, "path"), operationId).toEqual([
        { schema: UUID, required: true, name: param, in: "path" },
      ]);
      expect(paramsIn(o, "query"), operationId).toEqual(
        operationId === "listDataJobs"
          ? [expect.objectContaining({ name: "limit", in: "query" })]
          : [],
      );
    }
    expect(PAGE.map(([method, path]) => op(path, method).operationId)).toEqual(
      PAGE.map((row) => row[3]),
    );
  });

  it("兼容面九条：方法、路径、查询参数名逐条对表，x-auth 都是 user、带 cookie 鉴权，标签 data-jobs-compat；/api/datajobs 下恰好九条", () => {
    for (const [method, path, query, operationId] of COMPAT) {
      const o = op(path, method);
      expect(o["x-auth"], operationId).toBe("user");
      expect(o.security, operationId).toEqual([{ cookieSession: [] }]);
      expect(o.tags, operationId).toEqual(["data-jobs-compat"]);
      expect(
        paramsIn(o, "query")
          .map((parameter) => parameter.name)
          .sort(),
        operationId,
      ).toEqual([...query].sort());
      if (path.includes("{job}"))
        expect(paramsIn(o, "path"), operationId).toEqual([
          { schema: { type: "string" }, required: true, name: "job", in: "path" },
        ]);
    }
    const underCompat = Object.entries(paths)
      .filter(([path]) => path === BASE || path.startsWith(`${BASE}/`))
      .flatMap(([, item]) => Object.keys(item as Record<string, unknown>));
    expect(underCompat).toHaveLength(9);
  });

  it("两条收字节的路由请求体是 octet-stream，导出的请求体可省，其余六条没有请求体；offset 在式子里是必给的整数", () => {
    // 生成器把查询参数一律写成可省（仓里别的路由也一样，比如会话转写的 limit）：必不必给由式子在请求时拦，
    // 这里只认参数名（上一条）和 offset 的类型；「offset 缺了 400」在集成测试里验（规格 DJ-65）。
    const offset = paramsIn(op(CHUNK, "post"), "query").find(
      (parameter) => parameter.name === "offset",
    );
    expect(offset?.schema?.type).toEqual(["integer", "null"]);
    const media = (
      operationId: string,
    ): { required?: boolean; content: Record<string, { schema: Schema }> } => {
      const row = COMPAT.find((item) => item[3] === operationId);
      if (row === undefined) throw new Error(`没有 ${operationId}`);
      const request = op(row[1], row[0]).requestBody;
      if (request === undefined) throw new Error(`${operationId} 没有请求体`);
      return {
        ...(request.required === undefined ? {} : { required: request.required }),
        content: request.content,
      };
    };
    for (const operationId of ["compatCreateDataJob", "compatAppendChunk"]) {
      expect(media(operationId).required, operationId).toBe(false);
      expect(media(operationId).content, operationId).toEqual({
        "application/octet-stream": { schema: { type: "string" } },
      });
    }
    expect(media("compatEnqueueExport").required).toBe(false);
    expect(Object.keys(media("compatEnqueueExport").content)).toEqual(["application/json"]);
    expect(media("compatEnqueueExport").content["application/json"]?.schema.type).toBe("object");
    for (const operationId of [
      "compatListDataJobs",
      "compatDownloadDataJob",
      "compatBeginChunkSession",
      "compatProbeChunkSession",
      "compatFinishChunkSession",
      "compatAbortChunkSession",
    ])
      expect(
        op(
          COMPAT.find((item) => item[3] === operationId)?.[1] ?? "",
          COMPAT.find((item) => item[3] === operationId)?.[0] ?? "",
        ).requestBody,
        operationId,
      ).toBeUndefined();
  });
});

describe("DataJob 恰好十五个键（规格「几样形状」）", () => {
  const KEYS = [
    "attempt",
    "createdById",
    "createdAt",
    "declaredBytes",
    "filename",
    "finishedAt",
    "id",
    "kind",
    "params",
    "projectId",
    "reason",
    "serverName",
    "size",
    "startedAt",
    "status",
  ];

  it("清单、读一条、取消、重试回的都是同一个 DataJob：严格对象、十五个键全必填、没有嵌套多出来的名字", () => {
    const shapes: Array<[string, Schema]> = [
      ["清单", field(json(op(COLLECTION, "get"), "200"), "dataJobs").items as Schema],
      ["读", field(json(op(MEMBER, "get"), "200"), "dataJob")],
      ["取消", field(json(op(`${MEMBER}/cancel`, "post"), "200"), "dataJob")],
      ["重试", field(json(op(`${MEMBER}/retry`, "post"), "200"), "dataJob")],
    ];
    for (const [label, job] of shapes) expectKeys(job, KEYS, label);
  });

  it("枚举和空值：kind 两种、status 六种；没有的时间是 null 不是空串；createdById 可空；params 是可空的对象", () => {
    const job = field(json(op(MEMBER, "get"), "200"), "dataJob");
    expect(field(job, "kind").enum).toEqual(["ingest", "export"]);
    expect(field(job, "status").enum).toEqual([
      "receiving",
      "queued",
      "running",
      "done",
      "failed",
      "canceled",
    ]);
    for (const name of ["id", "projectId"]) expect(field(job, name), name).toMatchObject(UUID);
    for (const name of ["size", "declaredBytes"])
      expect(field(job, name), name).toMatchObject(INTEGER);
    for (const name of ["createdAt"])
      expect(field(job, name), name).toMatchObject({ type: "string", format: "date-time" });
    for (const name of ["startedAt", "finishedAt", "createdById", "params"])
      expect(isNullable(field(job, name)), name).toBe(true);
    expect(field(job, "attempt").minimum).toBe(1);
    expect([field(job, "params").type].flat(), "params").toContain("object");
  });
});

describe("兼容面成功回应的形状（规格 DJ-64）", () => {
  const success = (operationId: string): Schema => {
    const row = COMPAT.find((item) => item[3] === operationId);
    if (row === undefined) throw new Error(`没有 ${operationId}`);
    return json(op(row[1], row[0]), "200");
  };
  const isTrue = (schema: Schema): boolean => literal(schema) === true;

  it("七条有 JSON 成功体的：键名和类型逐条对表，都是严格对象、键全必填", () => {
    const created = success("compatCreateDataJob");
    expectKeys(created, ["ok", "job", "size"], "整包上传");
    expect(isTrue(field(created, "ok"))).toBe(true);
    expect(field(created, "job")).toMatchObject(INTEGER);
    expect(field(created, "size")).toMatchObject(INTEGER);

    expectKeys(success("compatEnqueueExport"), ["ok", "job"], "请求导出");
    const begin = success("compatBeginChunkSession");
    expectKeys(begin, ["ok", "sid", "offset"], "开会话");
    expect(field(begin, "sid").type).toBe("string");
    expect(field(begin, "offset")).toMatchObject(INTEGER);
    for (const [operationId, label] of [
      ["compatProbeChunkSession", "探测"],
      ["compatAppendChunk", "追加一片"],
    ] as const) {
      const size = success(operationId);
      expectKeys(size, ["ok", "size"], label);
      expect(field(size, "size"), label).toMatchObject(INTEGER);
    }
    const finished = success("compatFinishChunkSession");
    expectKeys(finished, ["ok", "job", "size"], "收口");
    expectKeys(success("compatAbortChunkSession"), ["ok"], "放弃");
    expect(isTrue(field(success("compatAbortChunkSession"), "ok"))).toBe(true);
  });

  it("清单条目恰好十个键：id 整数、ts 串、status 五种、progress 三个键且 phase 六种、error 和 note 是串", () => {
    const entry = field(success("compatListDataJobs"), "jobs").items as Schema;
    expectKeys(
      entry,
      ["app", "error", "filename", "id", "kind", "note", "progress", "size", "status", "ts"],
      "清单条目",
    );
    expect(field(entry, "id")).toEqual({ type: "integer" });
    expect(field(entry, "size")).toMatchObject(INTEGER);
    for (const name of ["app", "error", "filename", "note", "ts"])
      expect(field(entry, name).type, name).toBe("string");
    expect(field(entry, "kind").enum).toEqual(["ingest", "export"]);
    expect(field(entry, "status").enum).toEqual([
      "queued",
      "running",
      "done",
      "failed",
      "canceled",
    ]);
    const progress = field(entry, "progress");
    expectKeys(progress, ["done", "phase", "total"], "progress");
    expect(field(progress, "phase").enum).toEqual([
      "receiving",
      "queued",
      "ingesting",
      "exporting",
      "done",
      "ready",
    ]);
    for (const name of ["done", "total"])
      expect(field(progress, name), name).toMatchObject(INTEGER);
  });

  it("取件回的是字节流：200 和 206 两种，application/octet-stream；页面一族的取件也是", () => {
    for (const [method, path] of [
      ["get", `${BASE}/{job}/download`],
      ["get", `${MEMBER}/download`],
    ] as const) {
      const responses = op(path, method).responses;
      for (const status of ["200", "206"]) {
        expect(
          Object.keys(responses[status]?.content ?? {}),
          `${method} ${path} ${status}`,
        ).toEqual(["application/octet-stream"]);
      }
    }
  });
});

describe("状态码与失败体（规格 DJ-65）", () => {
  it("十四条路由声明的状态码：兼容面照旧契约那张表，页面一族按设计 09 的契约表；401、500 是平台统一的", () => {
    const expected: Record<string, string[]> = {
      compatCreateDataJob: ["200", "400", "401", "403", "404", "500"],
      compatListDataJobs: ["200", "400", "401", "403", "404"],
      compatEnqueueExport: ["200", "400", "401", "403", "404", "500"],
      compatDownloadDataJob: ["200", "206", "400", "401", "403", "404", "410", "416"],
      compatBeginChunkSession: ["200", "400", "401", "403", "404"],
      compatProbeChunkSession: ["200", "400", "401", "403", "404"],
      compatAppendChunk: ["200", "400", "401", "403", "404", "409", "413"],
      compatFinishChunkSession: ["200", "400", "401", "403", "404"],
      compatAbortChunkSession: ["200", "401", "403", "404"],
      listDataJobs: ["200", "400", "401", "404", "500"],
      getDataJob: ["200", "400", "401", "404", "500"],
      downloadDataJob: ["200", "206", "400", "401", "404", "409", "410", "416", "500"],
      cancelDataJob: ["200", "400", "401", "403", "404", "409", "500"],
      retryDataJob: ["200", "400", "401", "403", "404", "409", "500"],
    };
    for (const [method, path, , operationId] of [...PAGE, ...COMPAT])
      expect(Object.keys(op(path, method).responses).sort(), operationId).toEqual(
        expected[operationId],
      );
  });

  it("失败体是平台统一的形状 { error: { code, message, requestId } }；十四条路由的响应里没有名字含 path、staging、dir 的字段（规格 DJ-05）", () => {
    for (const [method, path, , operationId] of [...PAGE, ...COMPAT]) {
      const o = op(path, method);
      for (const [status, response] of Object.entries(o.responses)) {
        if (status === "200" || status === "206") continue;
        const names = Object.values(response.content ?? {}).flatMap((media) =>
          fieldNames(media.schema),
        );
        expect(names.sort(), `${operationId} ${status}`).toEqual([
          "code",
          "details",
          "error",
          "message",
          "requestId",
        ]);
      }
      const all = [
        ...Object.values(o.requestBody?.content ?? {}).flatMap((media) => fieldNames(media.schema)),
        ...Object.values(o.responses).flatMap((response) =>
          Object.values(response.content ?? {}).flatMap((media) => fieldNames(media.schema)),
        ),
      ];
      expect(
        all.filter((name) => /path|staging|dir/iu.test(name)),
        `${operationId} 的字段名`,
      ).toEqual([]);
    }
    expect(
      Object.keys(paths).filter((path) => path.includes("staging") || path.includes("handoff")),
    ).toEqual([]);
  });
});
