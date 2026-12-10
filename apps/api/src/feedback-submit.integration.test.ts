import type { DatabaseHandle } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  FEEDBACK,
  feedbackEvents,
  itemRow,
  itemRows,
  person,
  postRows,
  reply,
  repoWhosePostWritesFail,
  stageFeedback,
  submit,
  submitItem,
  triage,
  type FeedbackStage,
  type Item,
} from "./testing/feedback-stage.ts";
import { call, createTestDatabase, dumpWarnings } from "./testing/kit.ts";
import { taskCount } from "./testing/queue-stage.ts";
import { projectRoots } from "./testing/projects.ts";

/**
 * 用户那一侧：提交与限频（规格 FB-09、FB-10）、我的意见与内部备注不外露（FB-11、FB-15）、追加留言与重开（FB-13、FB-14）。
 * 限频靠注入的时钟拨表；这里入的队不派发。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let stage: FeedbackStage;
const db = (): DatabaseHandle["db"] => database.db;
const WINDOW = 60_000;

/** 直写表把一条意见置成某个状态（四态表驱动用；不经队列）。 */
async function forceStatus(
  id: string,
  status: string,
  extra: { taskId?: string; mergeCommit?: string } = {},
): Promise<void> {
  await db().execute(
    sql`update feedback_items set status = ${status}, task_id = ${extra.taskId ?? null}, merge_commit = ${extra.mergeCommit ?? null} where id = ${id}`,
  );
}

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  stage = await stageFeedback(database.db, await roots.fresh());
}, 30_000);

afterAll(async () => {
  await stage.stop();
  await roots.removeAll();
  await database.close();
});

describe("提交的校验与限频（FB-09）", () => {
  it("乙对看得见的工程 201、看不见的 404；同一账号连提两条第二条 429（带 retryAfterSeconds）；拨到 60 秒再提 201", async () => {
    const alice = await person(stage, "fb09-a");
    const bob = await person(stage, "fb09-b");
    const seen = await submit(stage.app.app, bob.cookie, {
      projectId: bob.projectId,
      type: "question",
      text: "怎么导入？",
    });
    expect(seen.status).toBe(201);
    const unseen = await submit(stage.app.app, bob.cookie, {
      projectId: alice.projectId,
      type: "question",
      text: "怎么导入？",
    });
    expect(unseen.status).toBe(404);
    stage.clock.tick(WINDOW);
    // 被 400 拒掉的尝试不占窗口：一条形状不合的之后，同一时刻一条合法的照常 201。
    expect(
      (
        await submit(stage.app.app, bob.cookie, {
          projectId: bob.projectId,
          type: "bug",
          text: "   ",
        })
      ).status,
    ).toBe(400);
    const first = await submit(stage.app.app, bob.cookie, {
      projectId: bob.projectId,
      type: "bug",
      text: "第一条",
    });
    expect(first.status).toBe(201);
    const second = await submit(stage.app.app, bob.cookie, {
      projectId: bob.projectId,
      type: "bug",
      text: "第二条",
    });
    expect(second.status).toBe(429);
    expect(second.error?.code).toBe("feedback_rate_limited");
    expect(second.error?.details?.retryAfterSeconds).toBe(60);
    stage.clock.tick(WINDOW);
    const third = await submit(stage.app.app, bob.cookie, {
      projectId: bob.projectId,
      type: "bug",
      text: "隔了一分钟",
    });
    expect(third.status).toBe(201);
  }, 30_000);

  it("提交后 59 秒内留言 429；拨到 60 秒留言 201（提交和留言共用一个窗口）", async () => {
    const p = await person(stage, "fb09-c");
    const item = await submitItem(stage, p, "窗口内");
    stage.clock.tick(WINDOW - 1_000);
    const early = await reply(stage.app.app, p.cookie, item.id, "等不及了");
    expect(early.status).toBe(429);
    expect(early.error?.code).toBe("feedback_rate_limited");
    expect(early.error?.details?.retryAfterSeconds).toBe(1);
    stage.clock.tick(1_000);
    const ok = await reply(stage.app.app, p.cookie, item.id, "等够了");
    expect(ok.status).toBe(201);
  }, 30_000);
});

describe("提交落下什么（FB-10）", () => {
  it("读表逐字段对上：状态待分拣、任务与提交为空、赞数 0、两个时间相等且是提交那一刻；posts 是空数组；时间线表里没有正文那一行；事件一条，traceId 等于响应头", async () => {
    const alice = await person(stage, "fb10");
    const text = "  登录之后页面是白的  ";
    const at = new Date(stage.clock.now().getTime() + 5_000);
    stage.clock.tick(5_000);
    const r = await submit(
      stage.app.app,
      alice.cookie,
      { projectId: alice.projectId, type: "bug", text },
      "req-fb10",
    );
    expect(r.status).toBe(201);
    const item = r.body as { item: Item };
    expect(item.item.posts).toEqual([]);
    expect(item.item.status).toBe("pending");
    expect(item.item.taskId).toBe("");
    expect(item.item.mergeCommit).toBe("");
    expect(item.item.likeCount).toBe(0);
    expect(item.item.liked).toBe(false);
    expect(Object.keys(item.item).sort()).toEqual([
      "createdAt",
      "createdById",
      "id",
      "likeCount",
      "liked",
      "mergeCommit",
      "posts",
      "projectId",
      "remoteFeedbackId",
      "sourceNode",
      "status",
      "taskId",
      "text",
      "type",
      "updatedAt",
    ]);
    expect(item.item.sourceNode).toBeNull();
    expect(item.item.remoteFeedbackId).toBeNull();
    const row = await itemRow(db(), item.item.id);
    expect(row).toMatchObject({
      project_id: alice.projectId,
      created_by_id: alice.userId,
      type: "bug",
      // 存去掉首尾空白后的值。
      text: "登录之后页面是白的",
      status: "pending",
      task_id: null,
      merge_commit: null,
      like_count: 0,
    });
    expect(new Date(row?.created_at ?? 0).getTime()).toBe(at.getTime());
    expect(new Date(row?.updated_at ?? 0).getTime()).toBe(at.getTime());
    expect(item.item.createdAt).toBe(at.toISOString());
    expect(await postRows(db(), item.item.id)).toEqual([]);
    expect((await postRows(db())).filter((post) => post.text === "登录之后页面是白的")).toEqual([]);
    const events = await feedbackEvents(db(), "feedback.item.created", item.item.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      source: "feedback",
      subject: item.item.id,
      trace_id: r.requestId,
    });
    expect(r.requestId).toBe("req-fb10");
    expect(Object.keys(events[0]?.payload ?? {}).sort()).toEqual([
      "actorId",
      "itemId",
      "projectId",
      "type",
    ]);
    expect(events[0]?.payload).toEqual({
      itemId: item.item.id,
      projectId: alice.projectId,
      type: "bug",
      actorId: alice.userId,
    });
  }, 30_000);
});

describe("我的意见、内部备注不外露（FB-11、FB-15）", () => {
  const SECRET = "内部备注里的暗号-FB15-7731";

  it("甲提两条、乙提一条：各人的清单只有自己的、新的在前；记了含已知串的内部备注后，mine、replies 的响应和事件表都不含那个串，分拣清单含", async () => {
    const alice = await person(stage, "fb11-a");
    const bob = await person(stage, "fb11-b");
    const a1 = await submitItem(stage, alice, "甲的第一条");
    stage.clock.tick(WINDOW);
    stage.clock.tick(1_000);
    const a2 = await submitItem(stage, alice, "甲的第二条");
    const b1 = await submitItem(stage, bob, "乙的一条");
    const mineA = await call(stage.app.app, FEEDBACK.mine, { cookie: alice.cookie });
    expect(mineA.status).toBe(200);
    expect((mineA.body as { items: Item[] }).items.map((i) => i.id)).toEqual([a2.id, a1.id]);
    const mineB = await call(stage.app.app, FEEDBACK.mine, { cookie: bob.cookie });
    expect((mineB.body as { items: Item[] }).items.map((i) => i.id)).toEqual([b1.id]);
    expect(Object.keys(mineB.body as object)).toEqual(["items"]);
    // 给甲的一条记一条含已知串的内部备注。
    const noted = await triage(stage.app.app, stage.admin.cookie, a1.id, "note", { text: SECRET });
    expect(noted.status).toBe(200);
    expect((noted.body as { item: Item }).item.posts.map((p) => p.kind)).toEqual(["internal"]);
    const mineAfter = await call(stage.app.app, FEEDBACK.mine, { cookie: alice.cookie });
    expect(JSON.stringify(mineAfter.body)).not.toContain(SECRET);
    expect(
      (mineAfter.body as { items: Item[] }).items.find((i) => i.id === a1.id)?.posts ?? [],
    ).toEqual([]);
    stage.clock.tick(WINDOW);
    const replied = await reply(stage.app.app, alice.cookie, a1.id, "甲的留言");
    expect(replied.status).toBe(201);
    expect(JSON.stringify(replied.body)).not.toContain(SECRET);
    expect((replied.body as { item: Item }).item.posts.map((p) => p.kind)).toEqual(["user"]);
    expect(JSON.stringify(await feedbackEvents(db()))).not.toContain(SECRET);
    const pool = await call(stage.app.app, FEEDBACK.list({ projectId: alice.projectId }), {
      cookie: stage.admin.cookie,
    });
    expect(JSON.stringify(pool.body)).toContain(SECRET);
    const posts = await postRows(db(), a1.id);
    expect(posts.map((p) => p.kind).sort()).toEqual(["internal", "user"]);
    expect(posts.find((p) => p.kind === "internal")?.created_by_id).toBe(stage.admin.user.id);
  }, 30_000);

  it("写时间线时写库失败：备注回 500、整笔回滚，回应和应用日志都不含备注里的暗号；日志里那一行错误只有类型、表、错误码、约束名和调用帧（审查 D-04）", async () => {
    const alice = await person(stage, "fb15-db");
    const created = await submitItem(stage, alice, "备注会炸的那条");
    const failing = await stage.reboot({ feedback: { repo: repoWhosePostWritesFail() } });
    try {
      const r = await triage(failing.app, stage.admin.cookie, created.id, "note", { text: SECRET });
      expect(r.status).toBe(500);
      expect(r.error?.code).toBe("internal_error");
      expect(JSON.stringify(r.body)).not.toContain(SECRET);
      expect(await postRows(db(), created.id)).toEqual([]);
      const line = failing.log.entries().find((entry) => entry.msg === "请求处理失败");
      expect(line, dumpWarnings(failing)).toBeDefined();
      expect(line?.err).toMatchObject({ type: "QueryError", table: "feedback_posts" });
      expect(Object.keys(line?.err as object).sort()).toEqual([
        "code",
        "constraint",
        "stack",
        "table",
        "type",
      ]);
      // 事务回滚、意见模块自己也没留下什么：整个应用的日志里没有那个串。
      expect(JSON.stringify(failing.log.entries())).not.toContain(SECRET);
    } finally {
      await failing.queue.service.shutdown();
      await failing.sessions.service.shutdown();
    }
  }, 30_000);
});

describe("追加留言与重开（FB-13、FB-14）", () => {
  it("追加后时间线多一条 user，作者是提交人；空正文、2001 个码点各 400（details.field 是 text）；不是提交人 404", async () => {
    const alice = await person(stage, "fb13");
    const item = await submitItem(stage, alice, "留言前");
    stage.clock.tick(WINDOW);
    const r = await reply(stage.app.app, alice.cookie, item.id, "  补一句  ");
    expect(r.status).toBe(201);
    const posts = await postRows(db(), item.id);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ kind: "user", created_by_id: alice.userId, text: "补一句" });
    const events = await feedbackEvents(db(), "feedback.item.replied", item.id);
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({
      itemId: item.id,
      reopened: false,
      actorId: alice.userId,
    });
    expect(events[0]?.trace_id).toBe(r.requestId);
    stage.clock.tick(WINDOW);
    const empty = await reply(stage.app.app, alice.cookie, item.id, " \n ");
    expect(empty.status).toBe(400);
    expect(empty.error?.code).toBe("invalid_request");
    expect(empty.error?.details?.field).toBe("text");
    const long = await reply(stage.app.app, alice.cookie, item.id, "字".repeat(2001));
    expect(long.status).toBe(400);
    expect(long.error?.details?.field).toBe("text");
    expect((await reply(stage.app.app, alice.cookie, item.id, "字".repeat(2000))).status).toBe(201);
    const bob = await person(stage, "fb13-b");
    expect((await reply(stage.app.app, bob.cookie, item.id, "乙想替甲说")).status).toBe(404);
  }, 30_000);

  it("表驱动四态：待分拣不变（更新时间不动）；追问中、完结、已驳回回到待分拣且各一条 reopened 真的事件，完结的重开后任务编号和合并提交是空；已进队列 409，时间线和事件数不变", async () => {
    const cases: Array<{
      label: string;
      status: string;
      reopened: boolean;
      clear?: { taskId: string; mergeCommit: string };
    }> = [
      { label: "待分拣", status: "pending", reopened: false },
      { label: "追问中", status: "questioned", reopened: true },
      {
        label: "完结",
        status: "done",
        reopened: true,
        clear: { taskId: randomUUID(), mergeCommit: "a".repeat(40) },
      },
      { label: "已驳回", status: "rejected", reopened: true },
    ];
    for (const c of cases) {
      const p = await person(stage, `fb14-${c.status}`);
      const item = await submitItem(stage, p, `${c.label}的那条`);
      if (c.clear !== undefined) await forceStatus(item.id, c.status, c.clear);
      else await forceStatus(item.id, c.status);
      const before = await itemRow(db(), item.id);
      const eventsBefore = (await feedbackEvents(db())).length;
      const postsBefore = (await postRows(db(), item.id)).length;
      stage.clock.tick(WINDOW);
      const r = await reply(stage.app.app, p.cookie, item.id, `${c.label}下留的言`);
      expect(r.status, c.label).toBe(201);
      const after = await itemRow(db(), item.id);
      expect(after?.status, c.label).toBe("pending");
      expect((await postRows(db(), item.id)).length, c.label).toBe(postsBefore + 1);
      if (c.reopened) {
        expect(new Date(after?.updated_at ?? 0).getTime(), c.label).toBe(
          stage.clock.now().getTime(),
        );
      } else {
        expect(after?.updated_at, c.label).toBe(before?.updated_at);
      }
      if (c.clear !== undefined) {
        expect(after?.task_id, c.label).toBeNull();
        expect(after?.merge_commit, c.label).toBeNull();
        expect((r.body as { item: Item }).item.taskId).toBe("");
        expect((r.body as { item: Item }).item.mergeCommit).toBe("");
      }
      const events = await feedbackEvents(db(), "feedback.item.replied", item.id);
      expect(events, c.label).toHaveLength(1);
      expect(events[0]?.payload, c.label).toMatchObject({ reopened: c.reopened });
      expect((await feedbackEvents(db())).length, c.label).toBe(eventsBefore + 1);
    }
    // 已进队列：409，时间线不变、不发事件。
    const p = await person(stage, "fb14-queued");
    const item = await submitItem(stage, p, "排队中的那条");
    const taskId = randomUUID();
    await forceStatus(item.id, "queued", { taskId, mergeCommit: "b".repeat(40) });
    const eventsBefore = (await feedbackEvents(db())).length;
    const postsBefore = (await postRows(db(), item.id)).length;
    stage.clock.tick(WINDOW);
    const r = await reply(stage.app.app, p.cookie, item.id, "想插一句");
    expect(r.status).toBe(409);
    expect(r.error?.code).toBe("feedback_item_queued");
    expect((await postRows(db(), item.id)).length).toBe(postsBefore);
    expect((await feedbackEvents(db())).length).toBe(eventsBefore);
    expect(await itemRows(db(), item.projectId)).toHaveLength(1);
    expect(await taskCount(db())).toBe(0);
  }, 60_000);
});
