import type { DatabaseHandle } from "@nexus/db";
import type { Inspection } from "@nexus/sessions";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  FEEDBACK,
  countingFacts,
  countingQueueRepo,
  feedbackEventCount,
  feedbackEvents,
  itemRow,
  itemRows,
  person,
  postRows,
  repoThatThrowsAfterWrite,
  stageFeedback,
  submitItem,
  triage,
  type FeedbackStage,
  type Item,
} from "./testing/feedback-stage.ts";
import { call, createTestDatabase, dumpWarnings } from "./testing/kit.ts";
import { taskCount as queueTaskCount } from "./testing/queue-stage.ts";
import { PROJECTS, projectRoots } from "./testing/projects.ts";

/**
 * 分拣的四个动作（规格 FB-16 到 FB-21、FB-23 到 FB-25、FB-31、FB-32）：接受进队列（任务表六样、两步、恒拦、脱敏、工程已删）、
 * 驳回、追问、内部备注、状态闸、清单与计数。这里入的队不派发：定时器是假的。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let stage: FeedbackStage;
let enqueues: () => number;
let facts: ReturnType<typeof countingFacts>;
const db = (): DatabaseHandle["db"] => database.db;
const WINDOW = 60_000;

/** 直写表把一条意见置成某个状态（清单筛选、备注的用例用；不经队列）。 */
async function forceStatus(id: string, status: string): Promise<void> {
  await db().execute(sql`update feedback_items set status = ${status} where id = ${id}`);
}

const item = (r: { body: unknown }): Item => (r.body as { item: Item }).item;
const short = (id: string): string => id.slice(0, 8);

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  const counted = countingQueueRepo();
  enqueues = counted.inserts;
  facts = countingFacts();
  stage = await stageFeedback(database.db, await roots.fresh(), {
    queue: { repo: counted.repo },
    feedback: { taskFactsOf: facts.taskFactsOf },
  });
  facts.attach(stage.app.queue.service);
}, 30_000);

afterAll(async () => {
  await stage.stop();
  await roots.removeAll();
  await database.close();
});

describe("接受进队列（FB-18、FB-23）", () => {
  it("带改写后的文本接受：200，已进队列、taskId 等于 task.id，时间线多一条 answer（含工程短名和任务前八位）；队列里多一条任务、正文是改写后的；读任务表六个字段逐个对上；事件一条", async () => {
    const alice = await person(stage, "fb18");
    const created = await submitItem(stage, alice, "登录之后页面是白的");
    const tasksBefore = await queueTaskCount(db());
    const enqBefore = enqueues();
    const r = await triage(
      stage.app.app,
      stage.admin.cookie,
      created.id,
      "accept",
      { text: "  把登录后的白屏修掉 FAKE_COMMIT  " },
      "req-accept-1",
    );
    expect(r.status, dumpWarnings(stage.app)).toBe(200);
    const body = r.body as { item: Item; task: { id: string }; inspection?: unknown };
    expect(body.item.status).toBe("queued");
    expect(body.item.taskId).toBe(body.task.id);
    expect(body.inspection).toBeUndefined();
    expect(body.item.posts).toHaveLength(1);
    expect(body.item.posts[0]).toMatchObject({ kind: "answer", createdById: stage.admin.user.id });
    expect(body.item.posts[0]?.text).toBe(
      `已接受，已进入工程 ${alice.slug} 的队列（任务 ${short(body.task.id)}）。做完后会在这里通知。`,
    );
    const tasks = await db().execute(
      sql`select id, project_id, text, priority, status, source, dedupe_key, created_by_id from queue_tasks where id = ${body.task.id}`,
    );
    expect(tasks.rows).toEqual([
      {
        id: body.task.id,
        project_id: alice.projectId,
        text: "把登录后的白屏修掉 FAKE_COMMIT",
        priority: "normal",
        status: "queued",
        source: "feedback",
        dedupe_key: `feedback:${created.id}`,
        created_by_id: stage.admin.user.id,
      },
    ]);
    expect(await queueTaskCount(db())).toBe(tasksBefore + 1);
    expect(enqueues()).toBe(enqBefore + 1);
    const events = await feedbackEvents(db(), "feedback.item.accepted", created.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      source: "feedback",
      subject: created.id,
      trace_id: "req-accept-1",
    });
    expect(r.requestId).toBe("req-accept-1");
    expect(Object.keys(events[0]?.payload ?? {}).sort()).toEqual([
      "actorId",
      "itemId",
      "projectId",
      "taskId",
    ]);
    expect((await itemRow(db(), created.id))?.task_id).toBe(body.task.id);
  }, 30_000);

  it("不带文本、只给空白：任务正文等于意见正文；接受不带体也行", async () => {
    const p = await person(stage, "fb18-plain");
    const one = await submitItem(stage, p, "原文一");
    stage.clock.tick(WINDOW);
    const two = await submitItem(stage, p, "原文二");
    const r1 = await triage(stage.app.app, stage.admin.cookie, one.id, "accept");
    expect(r1.status, dumpWarnings(stage.app)).toBe(200);
    const r2 = await triage(stage.app.app, stage.admin.cookie, two.id, "accept", { text: " \t " });
    expect(r2.status).toBe(200);
    const rows = await db().execute(
      sql`select text from queue_tasks where id in (${item(r1).taskId}, ${item(r2).taskId}) order by text`,
    );
    expect(rows.rows).toEqual([{ text: "原文一" }, { text: "原文二" }]);
  }, 30_000);

  it("改写的文本超长 400（details.field 是 text），意见不变、任务数不变", async () => {
    const p = await person(stage, "fb18-long");
    const created = await submitItem(stage, p);
    const before = enqueues();
    const r = await triage(stage.app.app, stage.admin.cookie, created.id, "accept", {
      text: "字".repeat(2001),
    });
    expect(r.status).toBe(400);
    expect(r.error?.details?.field).toBe("text");
    expect((await itemRow(db(), created.id))?.status).toBe("pending");
    expect(enqueues()).toBe(before);
  }, 30_000);

  it("脱敏的桩：任务正文是脱敏版，响应带 inspection.hits；只在脱敏时带", async () => {
    const redacting: Inspection = (text) => ({
      text: text.replace("口令", "[REDACTED:test]"),
      hits: [{ type: "test", count: 1 }],
      verdict: "redacted",
    });
    const p = await person(stage, "fb18-redact");
    const created = await submitItem(stage, p, "把口令换掉");
    const app = await stage.reboot({ sessions: { inspect: redacting } });
    try {
      const r = await triage(app.app, stage.admin.cookie, created.id, "accept");
      expect(r.status).toBe(200);
      const body = r.body as { item: Item; task: { id: string }; inspection: { hits: unknown } };
      expect(body.inspection).toEqual({ hits: [{ type: "test", count: 1 }] });
      const rows = await db().execute(sql`select text from queue_tasks where id = ${body.task.id}`);
      expect(rows.rows).toEqual([{ text: "把[REDACTED:test]换掉" }]);
    } finally {
      await app.queue.service.shutdown();
      await app.sessions.service.shutdown();
    }
  }, 30_000);

  it("接受已删除工程的意见：404（句子说工程已经删除），入队用例的调用数不变", async () => {
    const p = await person(stage, "fb18-deleted");
    const created = await submitItem(stage, p);
    const removed = await call(stage.app.app, PROJECTS.member(p.projectId), {
      method: "DELETE",
      cookie: p.cookie,
    });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    const before = enqueues();
    const r = await triage(stage.app.app, stage.admin.cookie, created.id, "accept");
    expect(r.status).toBe(404);
    expect(r.error?.code).toBe("not_found");
    expect(r.error?.message).toContain("已经删除");
    expect(enqueues()).toBe(before);
    expect((await itemRow(db(), created.id))?.status).toBe("pending");
    // 驳回照常可以：工程删了，待分拣的只能驳回或放着。
    expect(
      (await triage(stage.app.app, stage.admin.cookie, created.id, "reject", { text: "工程没了" }))
        .status,
    ).toBe(200);
  }, 60_000);
});

describe("驳回、追问、内部备注（FB-19、FB-20、FB-21）与状态闸（FB-16、FB-17）", () => {
  it("带理由驳回 200：已驳回、答复是理由、事件一条（traceId、actorId）；不带理由 400，意见不变", async () => {
    const p = await person(stage, "fb19");
    const created = await submitItem(stage, p);
    const noReason = await triage(stage.app.app, stage.admin.cookie, created.id, "reject", {
      text: "",
    });
    expect(noReason.status).toBe(400);
    expect(noReason.error?.details?.field).toBe("text");
    expect((await itemRow(db(), created.id))?.status).toBe("pending");
    expect(await postRows(db(), created.id)).toEqual([]);
    const r = await triage(
      stage.app.app,
      stage.admin.cookie,
      created.id,
      "reject",
      { text: "  重复了，见上一条  " },
      "req-reject-1",
    );
    expect(r.status).toBe(200);
    expect(item(r).status).toBe("rejected");
    expect(item(r).posts).toEqual([
      expect.objectContaining({
        kind: "answer",
        text: "重复了，见上一条",
        createdById: stage.admin.user.id,
      }),
    ]);
    const events = await feedbackEvents(db(), "feedback.item.rejected", created.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      trace_id: "req-reject-1",
      payload: { itemId: created.id, projectId: p.projectId, actorId: stage.admin.user.id },
    });
  }, 30_000);

  it("追问 200 追问中；接着驳回 409；提交人留言后待分拣，这时驳回 200", async () => {
    const p = await person(stage, "fb20");
    const created = await submitItem(stage, p);
    const q = await triage(stage.app.app, stage.admin.cookie, created.id, "question", {
      text: "哪个页面？",
    });
    expect(q.status).toBe(200);
    expect(item(q).status).toBe("questioned");
    expect(item(q).posts.map((post) => post.kind)).toEqual(["answer"]);
    const blocked = await triage(stage.app.app, stage.admin.cookie, created.id, "reject", {
      text: "理由",
    });
    expect(blocked.status).toBe(409);
    expect(blocked.error?.code).toBe("feedback_not_pending");
    stage.clock.tick(WINDOW);
    const answered = await call(stage.app.app, FEEDBACK.replies(created.id), {
      method: "POST",
      cookie: p.cookie,
      body: { text: "登录那个" },
    });
    expect(answered.status).toBe(201);
    expect((await itemRow(db(), created.id))?.status).toBe("pending");
    expect(
      (await triage(stage.app.app, stage.admin.cookie, created.id, "reject", { text: "知道了" }))
        .status,
    ).toBe(200);
  }, 30_000);

  it("状态闸：对追问中的接受 409、对完结的追问 409；意见数、任务数、事件数不变", async () => {
    const p = await person(stage, "fb17");
    const a = await submitItem(stage, p, "一条");
    stage.clock.tick(WINDOW);
    const b = await submitItem(stage, p, "两条");
    expect(
      (await triage(stage.app.app, stage.admin.cookie, a.id, "question", { text: "？" })).status,
    ).toBe(200);
    await forceStatus(b.id, "done");
    const before = {
      items: (await itemRows(db())).length,
      tasks: await queueTaskCount(db()),
      events: await feedbackEventCount(db()),
    };
    const r1 = await triage(stage.app.app, stage.admin.cookie, a.id, "accept");
    expect(r1.status).toBe(409);
    expect(r1.error?.code).toBe("feedback_not_pending");
    const r2 = await triage(stage.app.app, stage.admin.cookie, b.id, "question", { text: "？" });
    expect(r2.status).toBe(409);
    expect(r2.error?.code).toBe("feedback_not_pending");
    const after = {
      items: (await itemRows(db())).length,
      tasks: await queueTaskCount(db()),
      events: await feedbackEventCount(db()),
    };
    expect(after).toEqual(before);
  }, 30_000);

  it("对完结的意见记备注：200，状态和更新时间不变，时间线多一条 internal，事件 noted 的键恰是 itemId、actorId", async () => {
    const p = await person(stage, "fb21");
    const created = await submitItem(stage, p);
    await forceStatus(created.id, "done");
    const before = await itemRow(db(), created.id);
    const r = await triage(
      stage.app.app,
      stage.admin.cookie,
      created.id,
      "note",
      { text: "等下一版再看" },
      "req-note-1",
    );
    expect(r.status).toBe(200);
    expect(item(r).status).toBe("done");
    expect(item(r).posts.map((post) => post.kind)).toEqual(["internal"]);
    const after = await itemRow(db(), created.id);
    expect(after?.status).toBe("done");
    expect(after?.updated_at).toBe(before?.updated_at);
    const events = await feedbackEvents(db(), "feedback.item.noted", created.id);
    expect(events).toHaveLength(1);
    expect(Object.keys(events[0]?.payload ?? {}).sort()).toEqual(["actorId", "itemId"]);
    expect(events[0]).toMatchObject({
      trace_id: "req-note-1",
      payload: { itemId: created.id, actorId: stage.admin.user.id },
    });
  }, 30_000);
});

describe("先入队、后改意见（FB-24）", () => {
  it("意见模块的仓储在写入后抛错：回 500，回滚后意见仍待分拣、事件不多；刚入的那条任务当场取消（原因写明）；再接受一次 200，另起一条任务，意见指着新的那条", async () => {
    const p = await person(stage, "fb24");
    const created = await submitItem(stage, p, "会炸的那条");
    const throwing = repoThatThrowsAfterWrite();
    const app = await stage.reboot({ feedback: { repo: throwing.repo } });
    try {
      const tasksBefore = await queueTaskCount(db());
      const eventsBefore = await feedbackEventCount(db());
      throwing.arm();
      const failed = await triage(app.app, stage.admin.cookie, created.id, "accept");
      expect(failed.status).toBe(500);
      expect(failed.error?.code).toBe("internal_error");
      throwing.disarm();
      expect((await itemRow(db(), created.id))?.status).toBe("pending");
      expect((await itemRow(db(), created.id))?.task_id).toBeNull();
      expect(await postRows(db(), created.id)).toEqual([]);
      expect(await feedbackEventCount(db())).toBe(eventsBefore);
      expect(await queueTaskCount(db())).toBe(tasksBefore + 1);
      // 刚入的那条任务在同一个请求里当场取消（2026-12-03 复核，编排者定）：行留着，已是已取消。
      const canceled = (
        await db().execute(
          sql`select id, status, reason from queue_tasks where project_id = ${p.projectId}`,
        )
      ).rows[0] as { id: string; status: string; reason: string } | undefined;
      expect(canceled).toMatchObject({
        status: "canceled",
        reason: "意见那边没有记下这次接受，这次接受作废",
      });
      // 再点一次接受：已取消的那条不算在途，判重不命中，另起一条新任务，意见这才置已进队列、指着新的那条。
      const again = await triage(app.app, stage.admin.cookie, created.id, "accept");
      expect(again.status, dumpWarnings(app)).toBe(200);
      expect(item(again).taskId).not.toBe(canceled?.id);
      expect(item(again).status).toBe("queued");
      expect(await queueTaskCount(db())).toBe(tasksBefore + 2);
      expect(item(again).posts).toHaveLength(1);
      expect(await feedbackEvents(db(), "feedback.item.accepted", created.id)).toHaveLength(1);
    } finally {
      throwing.disarm();
      await app.queue.service.shutdown();
      await app.sessions.service.shutdown();
    }
  }, 60_000);
});
