import type { DatabaseHandle } from "@nexus/db";
import { authErrorCodes } from "@nexus/identity";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  FEEDBACK,
  countingQueueRepo,
  feedbackEventCount,
  ghostId,
  itemCount,
  itemRow,
  like,
  person,
  reply,
  stageFeedback,
  submit,
  submitItem,
  triage,
  type FeedbackStage,
} from "./testing/feedback-stage.ts";
import { call, createTestDatabase, dumpWarnings, type Reply } from "./testing/kit.ts";
import { HOST, taskCount } from "./testing/queue-stage.ts";
import { projectRoots } from "./testing/projects.ts";
import { blockingInspection } from "./testing/sessions.ts";

/**
 * 意见的路由护栏（规格 FB-02 到 FB-05、FB-08、FB-33、FB-34 的 HTTP 那一半）：旧路径 404、看不见 404 且和不存在分不出、
 * 未登录 401、非管理员 403、形状不合 400；四个新错误码每个至少被一条断言打到（FB-04）。
 * 这里入的队不派发：定时器是假的。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let stage: FeedbackStage;
let enqueues: () => number;
const db = (): DatabaseHandle["db"] => database.db;

/** 去掉请求号之后的失败体（「逐字相等」的比法，规格 FB-05）。 */
const strip = (r: Reply | undefined): unknown => ({
  code: r?.error?.code,
  message: r?.error?.message,
});
const jsonInit = (init: RequestInit): RequestInit => ({
  ...init,
  headers: { ...HOST, ...(init.body === undefined ? {} : { "content-type": "application/json" }) },
});
const codeOf = async (res: Response): Promise<string> =>
  ((await res.json()) as { error: { code: string } }).error.code;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  const counted = countingQueueRepo();
  enqueues = counted.inserts;
  stage = await stageFeedback(database.db, await roots.fresh(), { queue: { repo: counted.repo } });
}, 30_000);

afterAll(async () => {
  await stage.stop();
  await roots.removeAll();
  await database.close();
});

describe("形状不合 400（FB-02）", () => {
  it("缺 text、type 是 urgent、projectId 不是 UUID、带 status、liked 不是布尔、查询串带别的键、编号不是 UUID 各回 400；意见数、任务数、事件数不变", async () => {
    const alice = await person(stage, "fb02");
    const before = {
      items: await itemCount(db()),
      tasks: await taskCount(db()),
      events: await feedbackEventCount(db()),
    };
    const bad: Array<[string, () => Promise<Reply>]> = [
      [
        "缺 text",
        () => submit(stage.app.app, alice.cookie, { projectId: alice.projectId, type: "bug" }),
      ],
      [
        "type 是 urgent",
        () =>
          submit(stage.app.app, alice.cookie, {
            projectId: alice.projectId,
            type: "urgent",
            text: "x",
          }),
      ],
      [
        "projectId 不是 UUID",
        () => submit(stage.app.app, alice.cookie, { projectId: "demo", type: "bug", text: "x" }),
      ],
      [
        "带 status",
        () =>
          submit(stage.app.app, alice.cookie, {
            projectId: alice.projectId,
            type: "bug",
            text: "x",
            status: "done",
          }),
      ],
      [
        "带 taskId",
        () =>
          submit(stage.app.app, alice.cookie, {
            projectId: alice.projectId,
            type: "bug",
            text: "x",
            taskId: randomUUID(),
          }),
      ],
      [
        "liked 不是布尔",
        () =>
          call(stage.app.app, FEEDBACK.like(randomUUID()), {
            method: "PUT",
            cookie: alice.cookie,
            body: { liked: "yes" },
          }),
      ],
      [
        "查询串带别的键",
        () => call(stage.app.app, FEEDBACK.list({ page: "2" }), { cookie: stage.admin.cookie }),
      ],
      [
        "查询串的 status 不在词表",
        () =>
          call(stage.app.app, FEEDBACK.list({ status: "finished" }), {
            cookie: stage.admin.cookie,
          }),
      ],
      [
        "feedbackId 不是 UUID",
        () => triage(stage.app.app, stage.admin.cookie, "not-a-uuid", "note", { text: "x" }),
      ],
      ["驳回缺 text", () => triage(stage.app.app, stage.admin.cookie, randomUUID(), "reject", {})],
      [
        "接受带 status",
        () =>
          triage(stage.app.app, stage.admin.cookie, randomUUID(), "accept", {
            text: "x",
            status: "queued",
          }),
      ],
    ];
    for (const [label, hit] of bad) {
      const r = await hit();
      expect(r.status, label).toBe(400);
      expect(r.error?.code, label).toBe("invalid_request");
    }
    expect(await itemCount(db())).toBe(before.items);
    expect(await taskCount(db())).toBe(before.tasks);
    expect(await feedbackEventCount(db())).toBe(before.events);
  }, 30_000);
});

describe("旧路径不保留、没有免鉴权的机器入口（FB-03、FB-08）", () => {
  it("七个旧路径读和写各回 404 not_found；带旧的时间戳和签名两个请求头打两条旧机器接口也是 404", async () => {
    const alice = await person(stage, "legacy");
    const fid = randomUUID();
    const headers = { ...HOST, cookie: alice.cookie, "content-type": "application/json" };
    const cases: Array<[string, RequestInit]> = [
      ["/api/feedback/list", { method: "GET", headers }],
      ["/api/feedback/list", { method: "POST", headers, body: "{}" }],
      [
        `/api/feedback/${fid}/triage`,
        { method: "POST", headers, body: JSON.stringify({ action: "accept" }) },
      ],
      [`/api/feedback/${fid}/triage`, { method: "GET", headers }],
      ["/api/my/feedback", { method: "GET", headers }],
      ["/api/my/feedback", { method: "POST", headers, body: "{}" }],
      [`/api/my/feedback/${fid}/like`, { method: "POST", headers, body: "{}" }],
      [
        `/api/my/feedback/${fid}/reply`,
        { method: "POST", headers, body: JSON.stringify({ text: "x" }) },
      ],
      ["/api/feedback/export", { method: "GET", headers }],
      ["/api/feedback/update", { method: "POST", headers, body: "{}" }],
    ];
    for (const [path, init] of cases) {
      const res = await stage.app.app.request(path, init);
      expect(res.status, `${String(init.method)} ${path}`).toBe(404);
      expect(await codeOf(res), path).toBe("not_found");
    }
    // 旧的签名通道：时间戳加签名两个请求头（正负五分钟内有效的那个族）。路径都不在，头再多也是 404。
    const signed = {
      ...headers,
      "x-fb-timestamp": String(Math.floor(Date.now() / 1000)),
      "x-fb-signature": "deadbeef".repeat(8),
      "x-forwarded-for": "127.0.0.1",
    };
    for (const [path, init] of [
      ["/api/feedback/export", { method: "GET", headers: signed }],
      ["/api/feedback/update", { method: "POST", headers: signed, body: "{}" }],
    ] as Array<[string, RequestInit]>) {
      const res = await stage.app.app.request(path, init);
      expect(res.status, path).toBe(404);
      expect(await codeOf(res), path).toBe("not_found");
    }
  }, 30_000);

  it("十条路由未登录一律 401（带 X-Forwarded-For 为回环地址、旧的签名头也一样）；入队用例的调用数是 0", async () => {
    const before = enqueues();
    const id = randomUUID();
    const body = (value: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(value) });
    const routes: Array<[string, RequestInit]> = [
      [FEEDBACK.create, body({ projectId: randomUUID(), type: "bug", text: "x" })],
      [FEEDBACK.mine, { method: "GET" }],
      [FEEDBACK.like(id), { method: "PUT", body: JSON.stringify({ liked: true }) }],
      [FEEDBACK.replies(id), body({ text: "x" })],
      [FEEDBACK.list(), { method: "GET" }],
      [FEEDBACK.counts, { method: "GET" }],
      [FEEDBACK.accept(id), body({ text: "x" })],
      [FEEDBACK.reject(id), body({ text: "x" })],
      [FEEDBACK.question(id), body({ text: "x" })],
      [FEEDBACK.note(id), body({ text: "x" })],
    ];
    const headers: Array<[string, Record<string, string>]> = [
      ["什么都不带", {}],
      ["回环地址", { "x-forwarded-for": "127.0.0.1", "x-real-ip": "127.0.0.1" }],
      ["乱填的 Bearer", { authorization: `Bearer ${randomUUID()}${randomUUID()}` }],
      [
        "旧的时间戳和签名",
        {
          "x-fb-timestamp": "1",
          "x-fb-signature": "ff".repeat(32),
          "x-forwarded-for": "127.0.0.1",
        },
      ],
    ];
    for (const [label, extra] of headers) {
      for (const [path, init] of routes) {
        const res = await stage.app.app.request(path, {
          ...jsonInit(init),
          headers: { ...(jsonInit(init).headers as Record<string, string>), ...extra },
        });
        expect(res.status, `${label}：${String(init.method)} ${path}`).toBe(401);
        expect(await codeOf(res), `${label}：${path}`).toBe(authErrorCodes.required);
      }
    }
    expect(enqueues()).toBe(before);
  }, 30_000);
});

describe("看不见回 404（FB-05）", () => {
  it("乙对看得见的工程提交 201；对看不见的、不存在的都 404，去掉请求号后逐字相等、不含工程名", async () => {
    const alice = await person(stage, "fb05-a");
    const bob = await person(stage, "fb05-b");
    const ok = await submit(stage.app.app, bob.cookie, {
      projectId: bob.projectId,
      type: "idea",
      text: "乙自己的",
    });
    expect(ok.status).toBe(201);
    const unseen = await submit(stage.app.app, bob.cookie, {
      projectId: alice.projectId,
      type: "idea",
      text: "乙想提",
    });
    const missing = await submit(stage.app.app, bob.cookie, {
      projectId: ghostId(),
      type: "idea",
      text: "乙想提",
    });
    expect(unseen.status).toBe(404);
    expect(unseen.error?.code).toBe("not_found");
    expect(missing.status).toBe(404);
    expect(strip(unseen)).toEqual(strip(missing));
    expect(JSON.stringify(unseen.body)).not.toContain(alice.slug);
  }, 30_000);

  it("六条按编号的路由对不存在的编号 404；乙对甲的意见留言、点赞：404，和编号不存在时一样", async () => {
    const alice = await person(stage, "fb05-c");
    const bob = await person(stage, "fb05-d");
    const item = await submitItem(stage, alice);
    const ghost = ghostId();
    type Hit = (cookie: string, id: string) => Promise<Reply>;
    const userRoutes: Array<[string, Hit]> = [
      ["点赞", (cookie, id) => like(stage.app.app, cookie, id, true)],
      ["留言", (cookie, id) => reply(stage.app.app, cookie, id, "乙想说的话")],
    ];
    for (const [label, hit] of userRoutes) {
      const seen = await hit(bob.cookie, item.id);
      const miss = await hit(bob.cookie, ghost);
      expect(seen.status, label).toBe(404);
      expect(strip(seen), label).toEqual(strip(miss));
    }
    const adminRoutes: Array<[string, Hit]> = [
      ["接受", (cookie, id) => triage(stage.app.app, cookie, id, "accept")],
      ["驳回", (cookie, id) => triage(stage.app.app, cookie, id, "reject", { text: "理由" })],
      ["追问", (cookie, id) => triage(stage.app.app, cookie, id, "question", { text: "问题" })],
      ["内部备注", (cookie, id) => triage(stage.app.app, cookie, id, "note", { text: "备注" })],
    ];
    for (const [label, hit] of adminRoutes) {
      const r = await hit(stage.admin.cookie, ghost);
      expect(r.status, label).toBe(404);
      expect(r.error?.code, label).toBe("not_found");
    }
    // 本人给不存在的编号留言、点赞也是 404（不是 401、403）。
    expect((await reply(stage.app.app, alice.cookie, ghost, "x")).status).toBe(404);
    expect((await like(stage.app.app, alice.cookie, ghost, true)).status).toBe(404);
  }, 30_000);
});

describe("分拣只有管理员；四个码各打到一次（FB-04、FB-33、FB-34）", () => {
  it("未登录、非管理员打接受 401、403；六条分拣路由对非管理员都 403；任务数不变", async () => {
    const alice = await person(stage, "fb33");
    const item = await submitItem(stage, alice);
    const before = await taskCount(db());
    const anon = await stage.app.app.request(
      FEEDBACK.accept(item.id),
      jsonInit({ method: "POST", body: "{}" }),
    );
    expect(anon.status).toBe(401);
    const bob = await person(stage, "fb33-b");
    const forbidden = await triage(stage.app.app, bob.cookie, item.id, "accept", { text: "x" });
    expect(forbidden.status).toBe(403);
    expect(forbidden.error?.code).toBe(authErrorCodes.forbidden);
    for (const verb of ["reject", "question", "note"] as const) {
      expect(
        (await triage(stage.app.app, bob.cookie, item.id, verb, { text: "x" })).status,
        verb,
      ).toBe(403);
    }
    expect((await call(stage.app.app, FEEDBACK.list(), { cookie: bob.cookie })).status).toBe(403);
    expect((await call(stage.app.app, FEEDBACK.counts, { cookie: bob.cookie })).status).toBe(403);
    expect(await taskCount(db())).toBe(before);
    expect(enqueues()).toBe(0);
  }, 30_000);

  it("feedback_not_pending（追问中的接受）、feedback_item_queued（已进队列的留言）、feedback_text_blocked（恒拦的检查件）、feedback_rate_limited（连提两条）各打到一次", async () => {
    const alice = await person(stage, "fb04");
    const item = await submitItem(stage, alice);
    // 追问 → 对追问中的接受 409 not_pending。
    expect(
      (await triage(stage.app.app, stage.admin.cookie, item.id, "question", { text: "哪个页面？" }))
        .status,
    ).toBe(200);
    const notPending = await triage(stage.app.app, stage.admin.cookie, item.id, "accept");
    expect(notPending.status).toBe(409);
    expect(notPending.error?.code).toBe("feedback_not_pending");
    // 提交人回话 → 待分拣 → 接受进队列 → 留言 409 item_queued。
    stage.clock.tick(60_000);
    expect((await reply(stage.app.app, alice.cookie, item.id, "登录之后的那个")).status).toBe(201);
    const accepted = await triage(stage.app.app, stage.admin.cookie, item.id, "accept");
    expect(accepted.status, dumpWarnings(stage.app)).toBe(200);
    stage.clock.tick(60_000);
    const queued = await reply(stage.app.app, alice.cookie, item.id, "再补一句");
    expect(queued.status).toBe(409);
    expect(queued.error?.code).toBe("feedback_item_queued");
    expect(queued.error?.message).toContain("另提一条");
    // 恒拦的检查件：换一个应用接受另一条 → 422 text_blocked，意见不变、任务数不变。
    const other = await person(stage, "fb04-b");
    const second = await submitItem(stage, other);
    const tasksBefore = await taskCount(db());
    const blocked = await stage.reboot({ sessions: { inspect: blockingInspection } });
    try {
      const r = await triage(blocked.app, stage.admin.cookie, second.id, "accept", {
        text: "看着像凭据",
      });
      expect(r.status).toBe(422);
      expect(r.error?.code).toBe("feedback_text_blocked");
      expect(r.error?.details?.hits).toEqual([{ type: "everything", count: 1 }]);
    } finally {
      await blocked.queue.service.shutdown();
      await blocked.sessions.service.shutdown();
    }
    expect((await itemRow(db(), second.id))?.status).toBe("pending");
    expect(await taskCount(db())).toBe(tasksBefore);
    // feedback_rate_limited：同一账号连提两条。
    stage.clock.tick(60_000);
    const first = await submit(stage.app.app, other.cookie, {
      projectId: other.projectId,
      type: "bug",
      text: "第一条",
    });
    expect(first.status).toBe(201);
    const limited = await submit(stage.app.app, other.cookie, {
      projectId: other.projectId,
      type: "bug",
      text: "第二条",
    });
    expect(limited.status).toBe(429);
    expect(limited.error?.code).toBe("feedback_rate_limited");
    expect(typeof limited.error?.details?.retryAfterSeconds).toBe("number");
  }, 60_000);
});
