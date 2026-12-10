import { describe, expect, it } from "vitest";
import { API_INFO, contractSources } from "./contract-sources.ts";
import { buildOpenApiDocument } from "./contract.ts";

/**
 * 意见模块的契约测试（规格 FB-01、FB-15、FB-34 的契约验收；设计 11「验证」的契约那一行）：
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

const B = "/api/v1/feedback";
const I = `${B}/{feedbackId}`;

function op(path: string, method: string): Operation {
  const operation = (paths[path] as Record<string, unknown> | undefined)?.[method];
  if (operation === undefined) throw new Error(`契约里没有 ${method.toUpperCase()} ${path}`);
  return operation as Operation;
}

const O = {
  create: () => op(B, "post"),
  mine: () => op(`${B}/mine`, "get"),
  like: () => op(`${I}/like`, "put"),
  reply: () => op(`${I}/replies`, "post"),
  list: () => op(B, "get"),
  counts: () => op(`${B}/counts`, "get"),
  accept: () => op(`${I}/accept`, "post"),
  reject: () => op(`${I}/reject`, "post"),
  question: () => op(`${I}/question`, "post"),
  note: () => op(`${I}/note`, "post"),
} as const;

const UUID = { type: "string", format: "uuid" };
const REQUIRED_FEEDBACK_KEYS = [
  "id",
  "projectId",
  "createdById",
  "type",
  "text",
  "status",
  "taskId",
  "mergeCommit",
  "likeCount",
  "liked",
  "createdAt",
  "updatedAt",
  "posts",
].sort();
const FEEDBACK_KEYS = [...REQUIRED_FEEDBACK_KEYS, "remoteFeedbackId", "sourceNode"].sort();
const POST_KEYS = ["at", "createdById", "id", "kind", "text"];
const PUBLIC_KINDS = ["user", "answer", "notice"];
const ALL_KINDS = ["user", "answer", "notice", "internal"];

const field = (schema: Schema, name: string): Schema => {
  const inner = (schema.properties as Record<string, Schema> | undefined)?.[name];
  if (inner === undefined) throw new Error(`契约里没有字段 ${name}`);
  return inner;
};
const body = (o: Operation): Schema => o.requestBody?.content["application/json"]?.schema ?? {};
const json = (o: Operation, status: string): Schema =>
  o.responses[status]?.content?.["application/json"]?.schema ?? {};
const keysOf = (schema: Schema): string[] =>
  Object.keys((schema.properties as Record<string, Schema> | undefined) ?? {}).sort();
/** 一条意见的形状里 posts[].kind 的取值。 */
const postKinds = (item: Schema): string[] =>
  field(field(item, "posts").items as Schema, "kind").enum as string[];
const itemOf = (schema: Schema, name: string): Schema => field(schema, name);
const itemsOf = (schema: Schema): Schema => field(schema, "items").items as Schema;
const pathParams = (o: Operation) => (o.parameters ?? []).filter((p) => p.in === "path");

describe("十条操作的访问级别与参数名（FB-01）", () => {
  it("/api/v1/feedback 下恰好十条操作，没有第十一条", () => {
    const methods = Object.entries(paths)
      .filter(([path]) => path === B || path.startsWith(`${B}/`))
      .flatMap(([, item]) => Object.keys(item as Record<string, unknown>));
    expect(methods).toHaveLength(10);
  });

  it("user 四条、admin 六条，都带 cookie 鉴权；operationId 照表", () => {
    const user = [O.create, O.mine, O.like, O.reply];
    const admin = [O.list, O.counts, O.accept, O.reject, O.question, O.note];
    for (const get of user) {
      expect(get()["x-auth"], get().operationId).toBe("user");
      expect(get().security, get().operationId).toEqual([{ cookieSession: [] }]);
    }
    for (const get of admin) {
      expect(get()["x-auth"], get().operationId).toBe("admin");
      expect(get().security, get().operationId).toEqual([{ cookieSession: [] }]);
    }
    expect([...user, ...admin].map((get) => get().operationId)).toEqual([
      "createFeedback",
      "listMyFeedback",
      "setFeedbackLike",
      "replyToFeedback",
      "listFeedback",
      "getFeedbackCounts",
      "acceptFeedback",
      "rejectFeedback",
      "questionFeedback",
      "addFeedbackNote",
    ]);
  });

  it("路径参数名都是编号：六条按编号的路由只有 feedbackId，必填，是 UUID；清单的查询串三个都可省", () => {
    for (const get of [O.like, O.reply, O.accept, O.reject, O.question, O.note]) {
      const params = pathParams(get());
      expect(
        params.map((p) => p.name),
        get().operationId,
      ).toEqual(["feedbackId"]);
      expect(params[0]?.required, get().operationId).toBe(true);
      expect(params[0]?.schema, get().operationId).toMatchObject(UUID);
    }
    const query = (O.list().parameters ?? []).filter((p) => p.in === "query");
    expect(query.map((p) => p.name).sort()).toEqual(["projectId", "sourceNode", "status", "type"]);
    for (const p of query) expect(p.required, p.name).toBe(false);
    for (const p of query)
      expect(p.schema, p.name).toMatchObject(p.name === "projectId" ? UUID : { type: "string" });
  });
});

describe("Feedback 十五属性（原十三必填键 + 两个可选跨面溯源键）、用户侧的 Post 没有 internal（FB-15、T-0117）", () => {
  it("十条路由回的 Feedback 都是恰好十五个属性、必填保持原十三键，严格对象", () => {
    const shapes = [
      itemsOf(json(O.mine(), "200")),
      itemOf(json(O.create(), "201"), "item"),
      itemOf(json(O.reply(), "201"), "item"),
      itemsOf(json(O.list(), "200")),
      itemOf(json(O.accept(), "200"), "item"),
      itemOf(json(O.reject(), "200"), "item"),
      itemOf(json(O.question(), "200"), "item"),
      itemOf(json(O.note(), "200"), "item"),
    ];
    for (const shape of shapes) {
      expect(keysOf(shape)).toEqual(FEEDBACK_KEYS);
      expect(((shape.required as string[] | undefined) ?? []).slice().sort()).toEqual(
        REQUIRED_FEEDBACK_KEYS,
      );
      expect(shape.additionalProperties).toBe(false);
      expect(keysOf(field(shape, "posts").items as Schema)).toEqual(POST_KEYS);
    }
  });

  it("用户侧三条（提交、我的意见、留言）的 posts.kind 只有前三个取值；分拣侧五条的全有", () => {
    for (const shape of [
      itemsOf(json(O.mine(), "200")),
      itemOf(json(O.create(), "201"), "item"),
      itemOf(json(O.reply(), "201"), "item"),
    ]) {
      expect(postKinds(shape)).toEqual(PUBLIC_KINDS);
    }
    for (const shape of [
      itemsOf(json(O.list(), "200")),
      itemOf(json(O.accept(), "200"), "item"),
      itemOf(json(O.reject(), "200"), "item"),
      itemOf(json(O.question(), "200"), "item"),
      itemOf(json(O.note(), "200"), "item"),
    ]) {
      expect(postKinds(shape)).toEqual(ALL_KINDS);
    }
  });

  it("枚举与空串：type 三值、status 五值；taskId、mergeCommit 是字符串不是可空；通知的作者可空", () => {
    const item = itemOf(json(O.create(), "201"), "item");
    expect(field(item, "type").enum).toEqual(["bug", "idea", "question"]);
    expect(field(item, "status").enum).toEqual([
      "pending",
      "questioned",
      "queued",
      "done",
      "rejected",
    ]);
    for (const name of ["taskId", "mergeCommit"])
      expect(field(item, name).type, name).toBe("string");
    expect(field(item, "createdById")).toMatchObject(UUID);
    expect(field(field(item, "posts").items as Schema, "createdById")).toMatchObject({
      type: ["string", "null"],
    });
  });
});

describe("请求体与回应（FB-02、FB-18、FB-34）", () => {
  it("五个请求体都是严格对象：提交恰好三个键，四个动作只有 text，接受的可省", () => {
    expect(keysOf(body(O.create()))).toEqual(["projectId", "text", "type"]);
    expect(keysOf(body(O.like()))).toEqual(["liked"]);
    expect(field(body(O.like()), "liked").type).toBe("boolean");
    for (const get of [O.reply, O.reject, O.question, O.note]) {
      expect(keysOf(body(get())), get().operationId).toEqual(["text"]);
      expect(get().requestBody?.required, get().operationId).toBe(true);
    }
    expect(keysOf(body(O.accept()))).toEqual(["text"]);
    expect(O.accept().requestBody?.required).toBe(false);
    expect(body(O.accept()).required).toBeUndefined();
    for (const get of [O.create, O.like, O.reply, O.accept, O.reject, O.question, O.note]) {
      expect(body(get()).additionalProperties, get().operationId).toBe(false);
    }
  });

  it("接受回应恰好 item、task、inspection 三个键，必带前两个；task 只有 id；点赞、计数、清单的键照表", () => {
    const accept = json(O.accept(), "200");
    expect(keysOf(accept)).toEqual(["inspection", "item", "task"]);
    expect(accept.required).toEqual(["item", "task"]);
    expect(keysOf(field(accept, "task"))).toEqual(["id"]);
    expect(keysOf(field(accept, "inspection"))).toEqual(["hits"]);
    expect(keysOf(json(O.like(), "200"))).toEqual(["likeCount", "liked"]);
    expect(keysOf(json(O.counts(), "200"))).toEqual(["pending", "questioned"]);
    const list = json(O.list(), "200");
    expect(keysOf(list)).toEqual(["counts", "items"]);
    expect(keysOf(field(list, "counts"))).toEqual(["pending", "questioned"]);
    for (const get of [O.mine, O.list, O.counts, O.like]) {
      expect(json(get(), "200").additionalProperties, get().operationId).toBe(false);
    }
  });

  it("失败回应声明齐全：四个新码各在它该在的路由上", () => {
    expect(Object.keys(O.create().responses).sort()).toEqual([
      "201",
      "400",
      "401",
      "403",
      "404",
      "429",
      "500",
    ]);
    expect(Object.keys(O.reply().responses).sort()).toEqual([
      "201",
      "400",
      "401",
      "403",
      "404",
      "409",
      "429",
      "500",
    ]);
    expect(Object.keys(O.accept().responses).sort()).toEqual([
      "200",
      "400",
      "401",
      "403",
      "404",
      "409",
      "422",
      "500",
    ]);
    for (const get of [O.reject, O.question]) {
      expect(Object.keys(get().responses).sort(), get().operationId).toEqual([
        "200",
        "400",
        "401",
        "403",
        "404",
        "409",
        "500",
      ]);
    }
    expect(Object.keys(O.note().responses).sort()).toEqual([
      "200",
      "400",
      "401",
      "403",
      "404",
      "409",
      "500",
    ]);
    expect(Object.keys(O.list().responses).sort()).toEqual(["200", "400", "401", "403", "500"]);
    expect(Object.keys(O.mine().responses).sort()).toEqual(["200", "401", "500"]);
    expect(Object.keys(O.counts().responses).sort()).toEqual(["200", "401", "403", "500"]);
    expect(Object.keys(O.like().responses).sort()).toEqual([
      "200",
      "400",
      "401",
      "403",
      "404",
      "500",
    ]);
  });

  it("十条路由里没有 delete（FB-34）", () => {
    for (const [path, item] of Object.entries(paths)) {
      if (path === B || path.startsWith(`${B}/`)) {
        expect(Object.keys(item as Record<string, unknown>), path).not.toContain("delete");
      }
    }
  });
});
