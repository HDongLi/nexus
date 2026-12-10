import { describe, expect, it } from "vitest";
import { API_INFO, contractSources } from "./contract-sources.ts";
import { buildOpenApiDocument } from "./contract.ts";

/**
 * 队列模块的契约测试（规格 Q-01、Q-02、Q-43 的契约验收；设计 05「验证」的契约那一行）：
 * 只读生成的接口文档，不起数据库。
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

const T = "/api/v1/projects/{projectId}/queue/tasks";

function op(path: string, method: string): Operation {
  const operation = (paths[path] as Record<string, unknown> | undefined)?.[method];
  if (operation === undefined) throw new Error(`契约里没有 ${method.toUpperCase()} ${path}`);
  return operation as Operation;
}

const O = {
  list: () => op(T, "get"),
  enqueue: () => op(T, "post"),
  get: () => op(`${T}/{taskId}`, "get"),
  cancel: () => op(`${T}/{taskId}/cancel`, "post"),
  pin: () => op(`${T}/{taskId}/pin`, "post"),
  resume: () => op(`${T}/{taskId}/resume`, "post"),
  retry: () => op(`${T}/{taskId}/retry`, "post"),
} as const;

const UUID = { type: "string", format: "uuid" };
/** 十七个键（2026-11-30 T-0043 加了 waitingReceiptSeq，审查 D-03）：触发等人的那份回执的序号。 */
const TASK_KEYS = [
  "id",
  "projectId",
  "text",
  "priority",
  "pinnedAt",
  "status",
  "reason",
  "createdById",
  "source",
  "dedupeKey",
  "attempt",
  "sandboxId",
  "mergeCommit",
  "createdAt",
  "dispatchedAt",
  "finishedAt",
  "waitingReceiptSeq",
  "sourceSessionId",
].sort();

const field = (schema: Schema, name: string): Schema => {
  const inner = (schema.properties as Record<string, Schema> | undefined)?.[name];
  if (inner === undefined) throw new Error(`契约里没有字段 ${name}`);
  return inner;
};
const body = (o: Operation): Schema => o.requestBody?.content["application/json"]?.schema ?? {};
const json200 = (o: Operation, status: string): Schema =>
  o.responses[status]?.content?.["application/json"]?.schema ?? {};
const keysOf = (schema: Schema): string[] =>
  Object.keys((schema.properties as Record<string, Schema> | undefined) ?? {}).sort();
const pathParams = (o: Operation) =>
  (o.parameters ?? []).filter((parameter) => parameter.in === "path");

describe("七条操作的访问级别与参数名（Q-01）", () => {
  it("七条的 x-auth 都是 user，都带 cookie 鉴权", () => {
    for (const o of Object.values(O)) {
      expect(o()["x-auth"], o().operationId).toBe("user");
      expect(o().security, o().operationId).toEqual([{ cookieSession: [] }]);
    }
  });

  it("operationId 和规格的表一致", () => {
    expect(Object.values(O).map((get) => get().operationId)).toEqual([
      "listQueueTasks",
      "enqueueTask",
      "getTask",
      "cancelTask",
      "pinTask",
      "resumeTask",
      "retryTask",
    ]);
  });

  it("路径参数名都是编号：projectId、taskId，必填，是 UUID", () => {
    for (const get of [O.list, O.enqueue]) {
      expect(pathParams(get()).map((parameter) => parameter.name)).toEqual(["projectId"]);
    }
    for (const get of [O.get, O.cancel, O.pin, O.resume, O.retry]) {
      const params = pathParams(get());
      expect(
        params.map((parameter) => parameter.name),
        get().operationId,
      ).toEqual(["projectId", "taskId"]);
      for (const parameter of params) {
        expect(parameter.required).toBe(true);
        expect(parameter.schema).toMatchObject(UUID);
      }
    }
  });
});

describe("请求体（Q-02、Q-43）", () => {
  it("入队的请求体恰好 text、priority、dedupeKey 三个键，严格对象，必带；没有 source、status、createdById", () => {
    const schema = body(O.enqueue());
    expect(O.enqueue().requestBody?.required).toBe(true);
    expect(schema.additionalProperties).toBe(false);
    expect(keysOf(schema)).toEqual(["dedupeKey", "priority", "sourceSessionId", "text"]);
    expect(field(schema, "priority").enum).toEqual(["low", "normal", "high"]);
  });

  it("四个动作没有请求体，更没有 status", () => {
    for (const get of [O.cancel, O.pin, O.resume, O.retry]) {
      expect(get().requestBody, get().operationId).toBeUndefined();
    }
  });
});

describe("Task 恰好十七键（规格「路由与总则」；2026-11-30 T-0043 起十七）", () => {
  it("清单、读单条、入队、四个动作回的都是同一个 Task：十七个键，严格对象", () => {
    const listTask = field(json200(O.list(), "200"), "tasks").items as Schema;
    expect(keysOf(listTask)).toEqual(TASK_KEYS);
    expect(listTask.additionalProperties).toBe(false);
    expect(keysOf(field(json200(O.get(), "200"), "task"))).toEqual(TASK_KEYS);
    for (const status of ["201", "200"]) {
      const enqueue = json200(O.enqueue(), status);
      expect(keysOf(enqueue), status).toEqual(["inspection", "task"]);
      expect(keysOf(field(enqueue, "task")), status).toEqual(TASK_KEYS);
    }
    for (const get of [O.cancel, O.pin, O.resume, O.retry]) {
      expect(keysOf(field(json200(get(), "200"), "task")), get().operationId).toEqual(TASK_KEYS);
    }
  });

  it("状态六者、优先级三档；账号编号和三个时间可空；字符串没有是空串而不是 null", () => {
    const task = field(json200(O.get(), "200"), "task");
    expect(field(task, "status").enum).toEqual([
      "queued",
      "running",
      "waiting",
      "done",
      "failed",
      "canceled",
    ]);
    expect(field(task, "createdById")).toMatchObject({ type: ["string", "null"], format: "uuid" });
    for (const name of ["pinnedAt", "dispatchedAt", "finishedAt"]) {
      expect(field(task, name), name).toMatchObject({ type: ["string", "null"] });
    }
    for (const name of ["reason", "dedupeKey", "sandboxId", "mergeCommit", "source"]) {
      expect(field(task, name).type, name).toBe("string");
    }
    // 触发等人的回执序号（2026-11-30 T-0043，审查 D-03）：整数、从 1 起、可空（因别的原因等人的、回到在跑的是空）。
    // 空是 null 而不是缺这个键：七条操作的回应里它都在 required 里。
    const tasks = [
      field(json200(O.list(), "200"), "tasks").items as Schema,
      field(json200(O.enqueue(), "201"), "task"),
      field(json200(O.enqueue(), "200"), "task"),
      ...[O.get, O.cancel, O.pin, O.resume, O.retry].map((get) =>
        field(json200(get(), "200"), "task"),
      ),
    ];
    for (const schema of tasks) {
      expect(field(schema, "waitingReceiptSeq")).toMatchObject({
        type: ["integer", "null"],
        minimum: 1,
      });
      expect(schema.required).toContain("waitingReceiptSeq");
    }
  });

  it("入队回应的 inspection 只在脱敏时带：可选，形状同会话模块发消息那条的 hits", () => {
    const inspection = field(json200(O.enqueue(), "201"), "inspection");
    const required = (json200(O.enqueue(), "201") as { required?: string[] }).required ?? [];
    expect(required).toEqual(["task"]);
    expect(keysOf(inspection)).toEqual(["hits"]);
  });

  it("失败回应声明齐全：入队 400、401、404、422、500；动作 401、404、409、500", () => {
    expect(Object.keys(O.enqueue().responses).sort()).toEqual([
      "200",
      "201",
      "400",
      "401",
      "404",
      "422",
      "500",
    ]);
    expect(Object.keys(O.list().responses).sort()).toEqual(["200", "401", "404", "500"]);
    for (const get of [O.cancel, O.pin, O.retry]) {
      expect(Object.keys(get().responses).sort(), get().operationId).toEqual([
        "200",
        "401",
        "404",
        "409",
        "500",
      ]);
    }
  });
});
