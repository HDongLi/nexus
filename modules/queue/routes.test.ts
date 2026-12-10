import { describe, expect, it } from "vitest";
import { queueContract } from "./routes.ts";
import {
  enqueueTaskRequest,
  taskSchema,
  TASK_TEXT_MAX_CODEPOINTS,
  DEDUPE_MAX_CODEPOINTS,
} from "./schemas.ts";

/**
 * 七条路由的声明（规格 Q-01、Q-02、Q-43 的契约那一半）：只读声明本身，不起数据库。
 * 生成的接口文档那一侧的验收（x-auth、路径参数名、请求体里没有 source）在 apps/api 的 queue-contract.test.ts。
 */

const P = "/api/v1/projects/{projectId}/queue/tasks";

describe("七条路由（规格 Q-01）", () => {
  it("方法、路径、operationId 和规格的表逐行对得上，访问级别都是 user", () => {
    expect(
      queueContract.routes.map((route) => [
        route.access,
        route.route.method,
        route.route.path,
        route.route.operationId,
      ]),
    ).toEqual([
      ["user", "get", P, "listQueueTasks"],
      ["user", "post", P, "enqueueTask"],
      ["user", "get", `${P}/{taskId}`, "getTask"],
      ["user", "post", `${P}/{taskId}/cancel`, "cancelTask"],
      ["user", "post", `${P}/{taskId}/pin`, "pinTask"],
      ["user", "post", `${P}/{taskId}/resume`, "resumeTask"],
      ["user", "post", `${P}/{taskId}/retry`, "retryTask"],
    ]);
    expect(queueContract.name).toBe("queue");
  });

  it("路径参数都是编号：projectId，带 taskId 的那五条多一个 taskId", () => {
    for (const declared of queueContract.routes) {
      const params = declared.route.request?.params as
        | { shape?: Record<string, unknown> }
        | undefined;
      const withTask = declared.route.path.includes("{taskId}");
      expect(Object.keys(params?.shape ?? {}).sort(), declared.route.operationId).toEqual(
        withTask ? ["projectId", "taskId"] : ["projectId"],
      );
    }
  });

  it("四个动作没有请求体；入队的请求体是严格对象，没有 source、status、createdById", () => {
    const [, enqueue, , cancel, pin, resume, retry] = queueContract.routes;
    for (const action of [cancel, pin, resume, retry]) {
      const request = action?.route.request as { body?: unknown } | undefined;
      expect(request?.body, action?.route.operationId).toBeUndefined();
    }
    expect(enqueue?.route.request?.body?.required).toBe(true);
    expect(Object.keys(enqueueTaskRequest.shape).sort()).toEqual([
      "dedupeKey",
      "priority",
      "sourceSessionId",
      "text",
    ]);
    // 严格对象：多一个键不过。
    expect(enqueueTaskRequest.safeParse({ text: "x", extra: 1 }).success).toBe(false);
  });
});

describe("Task 恰好十七个键（规格「路由与总则」；2026-11-30 T-0043 加了触发等人的回执序号），严格对象", () => {
  it("键集合逐个对上；优先级三档、状态六者、账号编号和时间可空", () => {
    expect(Object.keys(taskSchema.shape).sort()).toEqual(
      [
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
      ].sort(),
    );
    const parsed = taskSchema.safeParse({
      id: "00000000-0000-4000-8000-000000000001",
      projectId: "00000000-0000-4000-8000-000000000002",
      text: "x",
      priority: "normal",
      pinnedAt: null,
      status: "queued",
      reason: "",
      createdById: null,
      source: "api",
      dedupeKey: "",
      attempt: 1,
      sandboxId: "",
      mergeCommit: "",
      createdAt: "2026-11-29T00:00:00.000Z",
      dispatchedAt: null,
      finishedAt: null,
      waitingReceiptSeq: null,
    });
    expect(parsed.success).toBe(true);
    expect(taskSchema.safeParse({ ...parsed.data, extra: 1 }).success).toBe(false);
    expect(taskSchema.safeParse({ ...parsed.data, priority: "urgent" }).success).toBe(false);
    expect(taskSchema.safeParse({ ...parsed.data, status: "preview" }).success).toBe(false);
  });

  it("触发等人的回执序号：空，或从 1 起的整数；0、小数、字符串、缺这个键都不合", () => {
    const base = {
      id: "00000000-0000-4000-8000-000000000001",
      projectId: "00000000-0000-4000-8000-000000000002",
      text: "x",
      priority: "normal",
      pinnedAt: null,
      status: "waiting",
      reason: "",
      createdById: null,
      source: "api",
      dedupeKey: "",
      attempt: 1,
      sandboxId: "00000000-0000-4000-8000-000000000003",
      mergeCommit: "",
      createdAt: "2026-11-29T00:00:00.000Z",
      dispatchedAt: null,
      finishedAt: null,
    };
    const seq = (value: unknown) => taskSchema.safeParse({ ...base, waitingReceiptSeq: value });
    expect(seq(null).success).toBe(true);
    expect(seq(7).success).toBe(true);
    expect(seq(Number.MAX_SAFE_INTEGER).success).toBe(true);
    // 缺这个键：不合（空要写 null，不靠缺省）。
    expect(taskSchema.safeParse(base).success).toBe(false);
    for (const bad of [0, -1, 1.5, "7", Number.NaN])
      expect(seq(bad).success, String(bad)).toBe(false);
  });
});

describe("入队体的形状校验（规格 Q-02、Q-08、Q-12）", () => {
  const ok = { text: "把登录页改一下" };

  it("合格的放行：缺省不带优先级和判重键", () => {
    const parsed = enqueueTaskRequest.safeParse(ok);
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data).toEqual(ok);
  });

  it("表驱动：这些都不合，各回 400 的理由", () => {
    const bad: Array<[string, unknown]> = [
      ["缺 text", {}],
      ["priority 不在三种之内", { ...ok, priority: "urgent" }],
      ["带 source", { ...ok, source: "dev" }],
      ["带 status", { ...ok, status: "running" }],
      ["带 createdById", { ...ok, createdById: "00000000-0000-4000-8000-000000000001" }],
      ["空串", { text: "" }],
      ["全是空白", { text: "  \n\t " }],
      ["20001 个字符", { text: "x".repeat(TASK_TEXT_MAX_CODEPOINTS + 1) }],
      ["判重键超长", { ...ok, dedupeKey: "k".repeat(DEDUPE_MAX_CODEPOINTS + 1) }],
      ["判重键是空串", { ...ok, dedupeKey: "" }],
      ["任务说明含空字符", { text: "a\u0000b" }],
      ["任务说明只有空字符", { text: "\u0000" }],
      ["任务说明空白夹空字符", { text: " \u0000 " }],
      ["判重键含空字符", { ...ok, dedupeKey: "k\u00001" }],
      ["判重键只有空字符", { ...ok, dedupeKey: "\u0000" }],
    ];
    for (const [label, body] of bad) {
      expect(enqueueTaskRequest.safeParse(body).success, label).toBe(false);
    }
  });

  it("含空字符（U+0000）的报错挂在对应字段上，并说清不能含空字符（2026-12-06 review-11-feedback D-03）", () => {
    const badText = enqueueTaskRequest.safeParse({ text: "前缀\u0000后缀" });
    expect(badText.success).toBe(false);
    if (!badText.success) {
      expect(badText.error.issues[0]?.path).toEqual(["text"]);
      expect(badText.error.issues[0]?.message).toContain("空字符");
    }
    const badKey = enqueueTaskRequest.safeParse({ ...ok, dedupeKey: "key\u00001" });
    expect(badKey.success).toBe(false);
    if (!badKey.success) {
      expect(badKey.error.issues[0]?.path).toEqual(["dedupeKey"]);
      expect(badKey.error.issues[0]?.message).toContain("空字符");
    }
  });

  it("边界放行：一个字符、20000 个汉字、首尾带空白按去掉后算、判重键 128 个", () => {
    expect(enqueueTaskRequest.safeParse({ text: "字" }).success).toBe(true);
    expect(enqueueTaskRequest.safeParse({ text: "字".repeat(20_000) }).success).toBe(true);
    expect(enqueueTaskRequest.safeParse({ text: `  ${"字".repeat(20_000)}  ` }).success).toBe(true);
    expect(
      enqueueTaskRequest.safeParse({ ...ok, priority: "high", dedupeKey: "k".repeat(128) }).success,
    ).toBe(true);
  });
});
