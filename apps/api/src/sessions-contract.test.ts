import { describe, expect, it } from "vitest";
import { API_INFO, contractSources } from "./contract-sources.ts";
import { buildOpenApiDocument } from "./contract.ts";

/**
 * 会话模块的契约测试（规格 A-01、A-02、A-39 的契约验收）：只读生成的接口文档，不起数据库。
 * 十八条路由加 SSE 流的访问级别、路径参数名、请求体里没有工作目录和启动参数、附件回没有路径。
 * 2026-12-01（T-0065）：加第十八条 DELETE …/sessions/{sessionId}（收起），Session 是十四个键。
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

const doc = buildOpenApiDocument(contractSources(), API_INFO);
const paths = doc.paths ?? {};

const UUID = { type: "string", format: "uuid" };

function op(path: string, method: string): Operation {
  const operation = (paths[path] as Record<string, unknown> | undefined)?.[method];
  if (operation === undefined) throw new Error(`契约里没有 ${method.toUpperCase()} ${path}`);
  return operation as Operation;
}

const T = {
  assistants: () => op("/api/v1/assistants", "get"),
  overview: () => op("/api/v1/overview", "get"),
  list: () => op("/api/v1/projects/{projectId}/sessions", "get"),
  create: () => op("/api/v1/projects/{projectId}/sessions", "post"),
  get: () => op("/api/v1/projects/{projectId}/sessions/{sessionId}", "get"),
  start: () => op("/api/v1/projects/{projectId}/sessions/{sessionId}/start", "post"),
  stop: () => op("/api/v1/projects/{projectId}/sessions/{sessionId}/stop", "post"),
  archive: () => op("/api/v1/projects/{projectId}/sessions/{sessionId}", "delete"),
  interrupt: () => op("/api/v1/projects/{projectId}/sessions/{sessionId}/interrupt", "post"),
  messages: () => op("/api/v1/projects/{projectId}/sessions/{sessionId}/messages", "post"),
  transcript: () => op("/api/v1/projects/{projectId}/sessions/{sessionId}/transcript", "get"),
  upload: () => op("/api/v1/projects/{projectId}/attachments", "post"),
  stream: () => op("/api/v1/projects/{projectId}/sessions/{sessionId}/stream", "get"),
  receiptIn: () => op("/api/v1/receipts", "post"),
  receiptsOut: () => op("/api/v1/receipts", "get"),
  sandboxCreate: () => op("/api/v1/projects/{projectId}/sandboxes", "post"),
  sandboxList: () => op("/api/v1/projects/{projectId}/sandboxes", "get"),
  sandboxMerge: () => op("/api/v1/projects/{projectId}/sandboxes/{sandboxId}/merge", "post"),
  sandboxDiscard: () => op("/api/v1/projects/{projectId}/sandboxes/{sandboxId}/discard", "post"),
} as const;

const USER_ROUTES = [
  "assistants",
  "overview",
  "list",
  "create",
  "get",
  "start",
  "stop",
  "archive",
  "interrupt",
  "messages",
  "transcript",
  "upload",
  "stream",
  "sandboxCreate",
  "sandboxList",
  "sandboxMerge",
  "sandboxDiscard",
  "receiptsOut",
] as const;

/** 一个字段的子 schema。契约里没有就是契约变了，直接说清楚少了哪个。 */
const field = (schema: Schema, name: string): Schema => {
  const inner = (schema.properties as Record<string, Schema> | undefined)?.[name];
  if (inner === undefined) throw new Error(`契约里没有字段 ${name}`);
  return inner;
};
/** 一份 JSON Schema 里所有「字段名」：属性名、数组元素的、嵌套对象的。 */
function fieldNames(schema: unknown, out: string[] = []): string[] {
  if (typeof schema !== "object" || schema === null) return out;
  const record = schema as { properties?: Record<string, unknown>; items?: unknown };
  for (const [name, inner] of Object.entries(record.properties ?? {})) {
    out.push(name);
    fieldNames(inner, out);
  }
  fieldNames(record.items, out);
  return out;
}

const body = (o: Operation): Schema => o.requestBody?.content["application/json"]?.schema ?? {};
const keysOf = (schema: Schema): string[] =>
  Object.keys((schema.properties as Record<string, Schema> | undefined) ?? {}).sort();

describe("十八条路由加 SSE 流的访问级别与参数名（A-01）", () => {
  it("user 级的路由都带 cookie 鉴权；交回执是 public，不挂鉴权", () => {
    for (const name of USER_ROUTES) {
      const o = T[name]();
      expect(o["x-auth"], o.operationId).toBe("user");
      expect(o.security, o.operationId).toEqual([{ cookieSession: [] }]);
    }
    expect(T.receiptIn()["x-auth"]).toBe("public");
    expect(T.receiptIn().security).toBeUndefined();
  });

  it("路径参数都是编号：projectId、sessionId，必填，是 UUID", () => {
    const withSession = [
      "get",
      "start",
      "stop",
      "archive",
      "interrupt",
      "messages",
      "transcript",
      "stream",
    ] as const;
    for (const name of withSession) {
      const o = T[name]();
      const pathParams = (o.parameters ?? []).filter((parameter) => parameter.in === "path");
      expect(
        pathParams.map((parameter) => parameter.name),
        o.operationId,
      ).toEqual(["projectId", "sessionId"]);
      for (const parameter of pathParams) {
        expect(parameter.required).toBe(true);
        expect(parameter.schema).toMatchObject(UUID);
      }
    }
    for (const name of ["list", "create", "upload"] as const) {
      const o = T[name]();
      const pathParams = (o.parameters ?? []).filter((parameter) => parameter.in === "path");
      expect(
        pathParams.map((parameter) => parameter.name),
        o.operationId,
      ).toEqual(["projectId"]);
    }
  });

  it("操作Id齐全，SSE 流的回应是 text/event-stream", () => {
    const ids = [
      T.assistants(),
      T.overview(),
      T.list(),
      T.create(),
      T.get(),
      T.start(),
      T.stop(),
      T.archive(),
      T.interrupt(),
      T.messages(),
      T.transcript(),
      T.upload(),
      T.stream(),
      T.sandboxCreate(),
      T.sandboxList(),
      T.sandboxMerge(),
      T.sandboxDiscard(),
      T.receiptIn(),
      T.receiptsOut(),
    ].map((o) => o.operationId);
    expect(ids).toEqual([
      "listAssistants",
      "getOverview",
      "listProjectSessions",
      "createSession",
      "getSession",
      "startSession",
      "stopSession",
      "archiveSession",
      "interruptSession",
      "sendMessage",
      "getTranscript",
      "uploadAttachment",
      "streamSession",
      "createSandbox",
      "listProjectSandboxes",
      "mergeSandbox",
      "discardSandbox",
      "createReceipt",
      "listReceipts",
    ]);
    expect(T.stream().responses["200"]?.content).toHaveProperty("text/event-stream");
  });

  it("沙盒四条：路径参数是编号，合入没有请求体，废弃只有 force（A-01、A-02）", () => {
    for (const name of ["sandboxCreate", "sandboxList"] as const) {
      const o = T[name]();
      const pathParams = (o.parameters ?? []).filter((parameter) => parameter.in === "path");
      expect(
        pathParams.map((parameter) => parameter.name),
        o.operationId,
      ).toEqual(["projectId"]);
    }
    for (const name of ["sandboxMerge", "sandboxDiscard"] as const) {
      const o = T[name]();
      const pathParams = (o.parameters ?? []).filter((parameter) => parameter.in === "path");
      expect(
        pathParams.map((parameter) => parameter.name),
        o.operationId,
      ).toEqual(["projectId", "sandboxId"]);
      for (const parameter of pathParams) {
        expect(parameter.required).toBe(true);
        expect(parameter.schema).toMatchObject(UUID);
      }
    }
    expect(T.sandboxMerge().requestBody).toBeUndefined();
    expect(body(T.sandboxCreate()).additionalProperties).toBe(false);
    expect(keysOf(body(T.sandboxCreate()))).toEqual(["assistant", "sourceSessionId", "task"]);
    expect(keysOf(body(T.sandboxDiscard()))).toEqual(["force"]);
  });
});

describe("请求体里没有工作目录和启动参数（A-02 的契约验收）", () => {
  it("建会话：只有 kind、name、assistant 三个键；启动：只有 assistant、reset", () => {
    expect(T.create().requestBody?.required).toBe(true);
    expect(body(T.create()).additionalProperties).toBe(false);
    expect(keysOf(body(T.create()))).toEqual(["assistant", "kind", "name"]);
    expect(body(T.start()).additionalProperties).toBe(false);
    expect(keysOf(body(T.start()))).toEqual(["assistant", "reset"]);
    // 发消息：只有 text 和 attachments；多一个 cwd 都不行。
    expect(keysOf(body(T.messages()))).toEqual(["attachments", "text"]);
  });
});

describe("Attachment 的回应没有路径字段（A-39 的契约验收）", () => {
  it("上传回应恰好四个键，没有名字像路径的；条目的 attachments 只有 id、name、size", () => {
    const attachment = field(
      T.upload().responses["201"]?.content?.["application/json"]?.schema ?? {},
      "attachment",
    );
    expect(keysOf(attachment)).toEqual(["id", "kind", "name", "size"]);
    const entry = field(
      T.messages().responses["201"]?.content?.["application/json"]?.schema ?? {},
      "entry",
    );
    const refs = field(entry, "attachments");
    expect(fieldNames(refs).sort()).toEqual(["id", "name", "size"].sort());
    // 全部回应里没有名字像路径的字段。
    for (const o of [
      T.assistants(),
      T.overview(),
      T.list(),
      T.create(),
      T.get(),
      T.messages(),
      T.upload(),
    ]) {
      for (const response of Object.values(o.responses)) {
        for (const media of Object.values(response.content ?? {})) {
          expect(
            fieldNames(media.schema).filter((name) => /root|path|dir|folder|repo/i.test(name)),
            o.operationId,
          ).toEqual([]);
        }
      }
    }
  });
});

describe("Session、Entry、Receipt 的键集（规格「路由与总则」）", () => {
  it("Session 十四个键；Entry 九个键；Inspection 两个键；Assistant 三个键；ProjectState 五个键", () => {
    const session = field(
      T.get().responses["200"]?.content?.["application/json"]?.schema ?? {},
      "session",
    );
    expect(keysOf(session)).toEqual(
      [
        "id",
        "projectId",
        "kind",
        "name",
        "assistant",
        "sandboxId",
        "status",
        "working",
        "createdById",
        "createdAt",
        "lastActivityAt",
        "lastSeq",
        "lastExit",
        // 第十四个键（2026-12-01 T-0065，规格 A-75）：收起的时刻，没收起是空串。形状与 DELETE 的声明在 sessions-archive-contract。
        "archivedAt",
      ].sort(),
    );
    const entry = field(
      T.messages().responses["201"]?.content?.["application/json"]?.schema ?? {},
      "entry",
    );
    expect(keysOf(entry)).toEqual(
      [
        "seq",
        "kind",
        "text",
        "tool",
        "callId",
        "senderId",
        "attachments",
        "at",
        "truncated",
      ].sort(),
    );
    const inspection = field(
      T.messages().responses["201"]?.content?.["application/json"]?.schema ?? {},
      "inspection",
    );
    expect(keysOf(inspection)).toEqual(["hits", "verdict"].sort());
    const assistant = field(
      T.assistants().responses["200"]?.content?.["application/json"]?.schema ?? {},
      "assistants",
    );
    expect(fieldNames(assistant).sort()).toEqual(["available", "id", "name"].sort());
    const projects = field(
      T.overview().responses["200"]?.content?.["application/json"]?.schema ?? {},
      "projects",
    );
    const state = projects.items as Schema;
    expect(keysOf(state)).toEqual(
      ["projectId", "session", "activeSandboxes", "conflictSandboxes", "runningChats"].sort(),
    );
  });

  it("Receipt 十一个键；读回执的分页三键", () => {
    const receipt = field(
      T.receiptIn().responses["201"]?.content?.["application/json"]?.schema ?? {},
      "receipt",
    );
    expect(keysOf(receipt)).toEqual(
      [
        "seq",
        "sessionId",
        "projectId",
        "sandboxId",
        "audience",
        "status",
        "report",
        "asks",
        "emits",
        "text",
        "at",
      ].sort(),
    );
    const page = T.receiptsOut().responses["200"]?.content?.["application/json"]?.schema ?? {};
    expect(keysOf(page)).toEqual(["hasMore", "nextAfter", "receipts"].sort());
  });

  it("Sandbox 十五个键（规格「路由与总则」）：ahead、behind、mergeCommit、时间三样可空", () => {
    const sandbox = field(
      T.sandboxCreate().responses["201"]?.content?.["application/json"]?.schema ?? {},
      "sandbox",
    );
    expect(keysOf(sandbox)).toEqual(
      [
        "id",
        "projectId",
        "task",
        "branch",
        "sessionId",
        "state",
        "ahead",
        "behind",
        "dirty",
        "baseCommit",
        "mergeCommit",
        "createdById",
        "createdAt",
        "mergedAt",
        "lastConflictAt",
        "sourceSessionId",
      ].sort(),
    );
    const page = T.sandboxList().responses["200"]?.content?.["application/json"]?.schema ?? {};
    expect(keysOf(page)).toEqual(["quota", "sandboxes"].sort());
  });
});
