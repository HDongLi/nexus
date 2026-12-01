import { describe, expect, it } from "vitest";
import { API_INFO, contractSources } from "./contract-sources.ts";
import { buildOpenApiDocument } from "./contract.ts";

/**
 * 收起会话的契约（2026-12-01 T-0065，规格 A-75 到 A-77）：只读生成的接口文档，不起数据库。
 * 第十八条 DELETE 的声明、Session 第十四个键 archivedAt 的形状、带会话的几处回应是同一个形状。
 * 访问级别、参数名、键集的整表在 sessions-contract.test.ts（十八条路由、十四个键）；
 * 分文件只因为那个文件贴着 400 行的上限（同 deploy-contract-shapes.test.ts 的先例）。
 */

interface Schema {
  [key: string]: unknown;
}
interface Operation {
  operationId: string;
  "x-auth"?: string;
  security?: unknown;
  parameters?: Array<{ name: string; in: string; required?: boolean; schema?: Schema }>;
  requestBody?: { required?: boolean; content: Record<string, { schema: Schema }> };
  responses: Record<string, { content?: Record<string, { schema: Schema }> }>;
}

const SESSION = "/api/v1/projects/{projectId}/sessions/{sessionId}";
const doc = buildOpenApiDocument(contractSources(), API_INFO);
const json = (operation: Operation, status: string): Schema =>
  operation.responses[status]?.content?.["application/json"]?.schema ?? {};

function op(path: string, method: string): Operation {
  const operation = ((doc.paths ?? {}) as Record<string, Record<string, unknown> | undefined>)[
    path
  ]?.[method];
  if (operation === undefined) throw new Error(`契约里没有 ${method.toUpperCase()} ${path}`);
  return operation as Operation;
}

/** 一个字段的子 schema。契约里没有就是契约变了，直接说清楚少了哪个。 */
const field = (schema: Schema, name: string): Schema => {
  const inner = (schema.properties as Record<string, Schema> | undefined)?.[name];
  if (inner === undefined) throw new Error(`契约里没有字段 ${name}`);
  return inner;
};
const keysOf = (schema: Schema): string[] =>
  Object.keys((schema.properties as Record<string, Schema> | undefined) ?? {}).sort();

describe("第十八条 DELETE …/sessions/{sessionId}（规格 A-75 的路由表那一行）", () => {
  it("user 级、路径参数是编号、没有请求体、只声明 200 和 401/404/409/500；同一路径上的 GET 照旧在", () => {
    const archive = op(SESSION, "delete");
    expect(archive.operationId).toBe("archiveSession");
    expect(archive["x-auth"]).toBe("user");
    expect(archive.security).toEqual([{ cookieSession: [] }]);
    expect(archive.requestBody).toBeUndefined();
    const pathParams = (archive.parameters ?? []).filter((parameter) => parameter.in === "path");
    expect(pathParams.map((parameter) => parameter.name)).toEqual(["projectId", "sessionId"]);
    for (const parameter of pathParams) {
      expect(parameter.required).toBe(true);
      expect(parameter.schema).toMatchObject({ type: "string", format: "uuid" });
    }
    expect(Object.keys(archive.responses).sort()).toEqual(["200", "401", "404", "409", "500"]);
    // DELETE 是加在那条路径上的，不是替换：GET 还是原来那条。
    expect(op(SESSION, "get").operationId).toBe("getSession");
  });

  it("启动、发消息、打断三条多出 409（已收起的会话），400/404/422 这些原有的一个不少", () => {
    expect(Object.keys(op(`${SESSION}/start`, "post").responses).sort()).toEqual(
      ["200", "400", "401", "404", "409", "500"].sort(),
    );
    expect(Object.keys(op(`${SESSION}/interrupt`, "post").responses).sort()).toEqual(
      ["200", "400", "401", "404", "409", "500"].sort(),
    );
    expect(Object.keys(op(`${SESSION}/messages`, "post").responses).sort()).toEqual(
      ["201", "400", "401", "404", "409", "422", "500"].sort(),
    );
  });
});

describe("Session 的第十四个键 archivedAt（规格 A-75：收起的时刻，没收起是空串）", () => {
  it("是「空串或带时区的时间」两种字符串的并列（同发布模块 deployedAt 的记法），不是可空的字符串", () => {
    const session = field(json(op(SESSION, "get"), "200"), "session");
    const archivedAt = field(session, "archivedAt");
    expect(archivedAt.anyOf).toEqual(
      expect.arrayContaining([
        { type: "string", format: "date-time" },
        { type: "string", enum: [""] },
      ]),
    );
    expect((archivedAt.anyOf as unknown[]).length).toBe(2);
    expect(archivedAt.nullable).toBeUndefined();
  });

  it("带会话的回应都是同一个形状：收起带回的、发消息带回的、清单的每一项、总览里每个工程的主会话", () => {
    const overview = field(json(op("/api/v1/overview", "get"), "200"), "projects");
    const listed = field(
      json(op("/api/v1/projects/{projectId}/sessions", "get"), "200"),
      "sessions",
    );
    const shapes: Array<[string, Schema]> = [
      ["DELETE 的 200", field(json(op(SESSION, "delete"), "200"), "session")],
      ["发消息的 201", field(json(op(`${SESSION}/messages`, "post"), "201"), "session")],
      ["清单的每一项", listed.items as Schema],
      ["总览里的主会话", field(overview.items as Schema, "session")],
      ["停止的 200", field(json(op(`${SESSION}/stop`, "post"), "200"), "session")],
    ];
    for (const [label, shape] of shapes) {
      expect(keysOf(shape), label).toContain("archivedAt");
      expect(keysOf(shape), label).toHaveLength(14);
    }
  });
});
