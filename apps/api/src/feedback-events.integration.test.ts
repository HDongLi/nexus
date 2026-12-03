import type { DatabaseHandle } from "@nexus/db";
import { ITEM_NOTED, createFeedbackContext, resolveFeedbackDeps } from "@nexus/feedback";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  feedbackEventCount,
  feedbackEvents,
  itemCount,
  itemRow,
  person,
  postRows,
  reply,
  repoThatThrowsAfterWrite,
  stageFeedback,
  submit,
  submitItem,
  triage,
  type EventRow,
  type FeedbackStage,
  type Item,
} from "./testing/feedback-stage.ts";
import { createTestDatabase, dumpWarnings } from "./testing/kit.ts";
import { taskCount } from "./testing/queue-stage.ts";
import { projectRoots } from "./testing/projects.ts";

/**
 * 事件（规格 FB-35 到 FB-37）：八个事件逐场景断言类型、source、subject、键集合；人触发的六个 traceId 等于响应头、
 * actorId 是操作者，平台写的两个两样都不带；序列化后不含任何一段正文。写库和发事件同一个事务——仓储在写入之后抛错，
 * 七个场景各回滚一次。发事件之前先过形状那道闸本身（多一个键当场抛、整段回滚）由直调 emit 的一条够着（审查 D-06 的 M9）。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let stage: FeedbackStage;
const db = (): DatabaseHandle["db"] => database.db;
const WINDOW = 60_000;

/** 只在正文里出现的记号：事件的 subject 和 payload 里一个都不许有。 */
const MARK = "FB36-mimi-7f3a";
const TEXTS = [
  `${MARK} 提交的正文`,
  `${MARK} 追问的问题`,
  `${MARK} 留言`,
  `${MARK} 改写后的任务文本`,
  `${MARK} 驳回的理由`,
  `${MARK} 内部备注`,
];
const COMMIT = "c".repeat(40);
const item = (r: { body: unknown }): Item => (r.body as { item: Item }).item;
const keysOf = (event: EventRow | undefined): string[] => Object.keys(event?.payload ?? {}).sort();
const keys = (text: string): string[] => text.split(" ").sort();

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

describe("八个事件（FB-35、FB-36）", () => {
  it("一条意见走过六个由人触发的事件：类型、source、subject、键集合照表，traceId 等于响应头、actorId 是操作者", async () => {
    const alice = await person(stage, "fb35");
    const adminId = stage.admin.user.id;
    const created = await submit(
      stage.app.app,
      alice.cookie,
      { projectId: alice.projectId, type: "bug", text: TEXTS[0] ?? "" },
      "req-created",
    );
    const id = item(created).id;
    expect(created.status).toBe(201);
    expect(await feedbackEvents(db(), "feedback.item.created", id)).toHaveLength(1);
    const expectEvent = async (type: string, traceId: string, payload: Record<string, unknown>) => {
      const events = await feedbackEvents(db(), type, id);
      expect(events, type).toHaveLength(1);
      expect(events[0], type).toMatchObject({
        source: "feedback",
        subject: id,
        trace_id: traceId,
        payload,
      });
    };
    await expectEvent("feedback.item.created", "req-created", {
      itemId: id,
      projectId: alice.projectId,
      type: "bug",
      actorId: alice.userId,
    });
    const asked = await triage(
      stage.app.app,
      stage.admin.cookie,
      id,
      "question",
      { text: TEXTS[1] },
      "req-question",
    );
    expect(asked.status).toBe(200);
    await expectEvent("feedback.item.questioned", "req-question", {
      itemId: id,
      projectId: alice.projectId,
      actorId: adminId,
    });
    stage.clock.tick(WINDOW);
    const said = await reply(stage.app.app, alice.cookie, id, TEXTS[2], "req-reply");
    expect(said.status).toBe(201);
    await expectEvent("feedback.item.replied", "req-reply", {
      itemId: id,
      projectId: alice.projectId,
      reopened: true,
      actorId: alice.userId,
    });
    const accepted = await triage(
      stage.app.app,
      stage.admin.cookie,
      id,
      "accept",
      { text: TEXTS[3] },
      "req-accept",
    );
    expect(accepted.status, dumpWarnings(stage.app)).toBe(200);
    const taskId = (accepted.body as { task: { id: string } }).task.id;
    await expectEvent("feedback.item.accepted", "req-accept", {
      itemId: id,
      projectId: alice.projectId,
      taskId,
      actorId: adminId,
    });
    const noted = await triage(
      stage.app.app,
      stage.admin.cookie,
      id,
      "note",
      { text: TEXTS[5] },
      "req-note",
    );
    expect(noted.status).toBe(200);
    await expectEvent("feedback.item.noted", "req-note", { itemId: id, actorId: adminId });
    // 驳回在另一条上。
    stage.clock.tick(WINDOW);
    const other = await submitItem(stage, alice, "会被驳回的");
    const rejected = await triage(
      stage.app.app,
      stage.admin.cookie,
      other.id,
      "reject",
      { text: TEXTS[4] },
      "req-reject",
    );
    expect(rejected.status).toBe(200);
    const rejectedEvents = await feedbackEvents(db(), "feedback.item.rejected", other.id);
    expect(rejectedEvents).toHaveLength(1);
    expect(rejectedEvents[0]).toMatchObject({
      source: "feedback",
      subject: other.id,
      trace_id: "req-reject",
      payload: { itemId: other.id, projectId: alice.projectId, actorId: adminId },
    });
    expect(keysOf(rejectedEvents[0])).toEqual(keys("actorId itemId projectId"));
  }, 30_000);

  it("平台写的两个：completed、returned 不带 traceId、不带 actorId；payload 的键照表", async () => {
    const p = await person(stage, "fb35-platform");
    const one = await submitItem(stage, p, "会做完的");
    stage.clock.tick(WINDOW);
    const two = await submitItem(stage, p, "会没做成的");
    const a = await triage(stage.app.app, stage.admin.cookie, one.id, "accept", {
      text: "FAKE_COMMIT",
    });
    const b = await triage(stage.app.app, stage.admin.cookie, two.id, "accept", {
      text: "FAKE_FAILED",
    });
    const facts = (taskId: string, status: "done" | "failed", mergeCommit = "", reason = "") => ({
      taskId,
      projectId: p.projectId,
      status,
      mergeCommit,
      reason,
      source: "feedback",
      dedupeKey: `feedback:${status}`,
    });
    await stage.app.feedback.service.onTaskSettled(facts(item(a).taskId, "done", COMMIT));
    await stage.app.feedback.service.onTaskSettled(
      facts(item(b).taskId, "failed", "", "代理报告失败"),
    );
    const completed = await feedbackEvents(db(), "feedback.item.completed", one.id);
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ source: "feedback", subject: one.id, trace_id: null });
    expect(completed[0]?.payload).toEqual({
      itemId: one.id,
      projectId: p.projectId,
      taskId: item(a).taskId,
      mergeCommit: COMMIT,
    });
    expect("actorId" in (completed[0]?.payload ?? {})).toBe(false);
    const returned = await feedbackEvents(db(), "feedback.item.returned", two.id);
    expect(returned).toHaveLength(1);
    expect(returned[0]).toMatchObject({ source: "feedback", subject: two.id, trace_id: null });
    expect(returned[0]?.payload).toEqual({
      itemId: two.id,
      projectId: p.projectId,
      taskId: item(b).taskId,
      cause: "failed",
    });
    expect((await itemRow(db(), one.id))?.status).toBe("done");
    expect((await itemRow(db(), two.id))?.status).toBe("pending");
    // 八个名字都发过一遍了。
    const types = new Set((await feedbackEvents(db())).map((event) => event.type));
    expect([...types].sort()).toEqual([
      "feedback.item.accepted",
      "feedback.item.completed",
      "feedback.item.created",
      "feedback.item.noted",
      "feedback.item.questioned",
      "feedback.item.rejected",
      "feedback.item.replied",
      "feedback.item.returned",
    ]);
  }, 30_000);

  it("每个事件序列化后不含提交、留言、答复、内部备注的任何一段正文", async () => {
    const events = await feedbackEvents(db());
    expect(events.length).toBeGreaterThanOrEqual(10);
    for (const event of events) {
      const text = JSON.stringify(event);
      for (const leak of TEXTS) expect(text, event.type).not.toContain(leak ?? "");
      expect(text, event.type).not.toContain(MARK);
      expect(text, event.type).not.toContain("会被驳回的");
    }
  }, 30_000);
});

describe("同一个事务（FB-37）", () => {
  it("仓储在写入后抛错：提交、留言、接受、驳回、追问、备注、任务完成各回滚一次，意见表、时间线表、事件表都没有新行", async () => {
    const throwing = repoThatThrowsAfterWrite();
    const app = await stage.reboot({ feedback: { repo: throwing.repo } });
    try {
      const alice = await person(stage, "fb37");
      const pending = await submitItem(stage, alice, "留着给动作用的");
      stage.clock.tick(WINDOW);
      const done = await submitItem(stage, alice, "给任务完成用的");
      stage.clock.tick(WINDOW);
      const queueItem = await submitItem(stage, alice, "给接受用的");
      const snapshot = async () => ({
        items: await itemCount(db()),
        posts: (await postRows(db())).length,
        events: await feedbackEventCount(db()),
        tasks: await taskCount(db()),
      });
      /** 武装桩、打一下：走应用的几条回 500，直调的处置抛出去；之后意见的三张表什么都没多。 */
      const scene = async (label: string, hit: () => Promise<unknown>, enqueuesFirst = false) => {
        const before = await snapshot();
        throwing.arm();
        const outcome = await hit().then(
          (value) => ({ ok: true as const, value }),
          (err: unknown) => ({ ok: false as const, err }),
        );
        throwing.disarm();
        if (outcome.ok) {
          expect((outcome.value as { status?: number }).status, label).toBe(500);
          expect((outcome.value as { error?: { code?: string } }).error?.code, label).toBe(
            "internal_error",
          );
        } else {
          expect(outcome.err, label).toBeInstanceOf(Error);
        }
        const after = await snapshot();
        // 接受是「先入队、后改意见」（规格 FB-24）：入队那一步在意见的事务之外，回滚的只有意见这一头；
        // 任务的行留在队列表里（同一个请求里当场取消，已是已取消），所以任务数多一。
        expect(after, label).toEqual(
          enqueuesFirst ? { ...before, tasks: before.tasks + 1 } : before,
        );
      };
      await scene("提交", () =>
        submit(app.app, alice.cookie, {
          projectId: alice.projectId,
          type: "bug",
          text: "会炸的提交",
        }),
      );
      // 留言（重开那一种：先把它置成追问中；限频的窗口也拨过去）。
      await db().execute(
        sql`update feedback_items set status = 'questioned' where id = ${pending.id}`,
      );
      stage.clock.tick(WINDOW);
      await scene("留言", () => reply(app.app, alice.cookie, pending.id, "会炸的留言"));
      await scene(
        "接受",
        () => triage(app.app, stage.admin.cookie, queueItem.id, "accept", { text: "FAKE_COMMIT" }),
        true,
      );
      // 驳回、追问只对待分拣的：直写表把它拨回待分拣（留言那一步回滚了，状态还停在追问中）。
      await db().execute(
        sql`update feedback_items set status = 'pending' where id = ${pending.id}`,
      );
      await scene("驳回", () =>
        triage(app.app, stage.admin.cookie, pending.id, "reject", { text: "会炸的理由" }),
      );
      await scene("追问", () =>
        triage(app.app, stage.admin.cookie, pending.id, "question", { text: "会炸的问题" }),
      );
      await scene("备注", () =>
        triage(app.app, stage.admin.cookie, pending.id, "note", { text: "会炸的备注" }),
      );
      // 任务完成：直调处置。
      const taskId = randomUUID();
      await db().execute(
        sql`update feedback_items set status = 'queued', task_id = ${taskId} where id = ${done.id}`,
      );
      await scene("任务完成", () =>
        app.feedback.service.onTaskSettled({
          taskId,
          projectId: alice.projectId,
          status: "done",
          mergeCommit: COMMIT,
          reason: "",
          source: "feedback",
          dedupeKey: "feedback:x",
        }),
      );
      expect((await itemRow(db(), done.id))?.status).toBe("queued");
      expect((await itemRow(db(), queueItem.id))?.status).toBe("pending");
      expect((await itemRow(db(), pending.id))?.status).toBe("pending");
    } finally {
      throwing.disarm();
      await app.queue.service.shutdown();
      await app.sessions.service.shutdown();
    }
  }, 60_000);
});

describe("发事件之前先过形状（FB-36；审查 D-06 的 M9）", () => {
  it("直调用例内部的 emit 带一个多出来的键：当场抛，同一事务里先写的时间线回滚、事件表不多行；键对了照常发出", async () => {
    // 用例代码从不带多余的键，这道闸只能直调才够得着（改坏它，别的用例照样绿）。
    const p = await person(stage, "fb36-gate");
    const created = await submitItem(stage, p);
    const ctx = createFeedbackContext(
      resolveFeedbackDeps({
        db: db(),
        eventLog: stage.app.eventLog,
        canSeeProject: () => Promise.resolve(true),
        slugOf: async () => undefined,
        queue: stage.app.queue.service,
      }),
    );
    const eventsBefore = await feedbackEventCount(db());
    await expect(
      db().transaction(async (tx) => {
        await ctx.deps.repo.insertPost(tx, {
          id: randomUUID(),
          itemId: created.id,
          kind: "internal",
          createdById: stage.admin.user.id,
          text: "先写的一行",
          at: new Date(stage.clock.now()),
        });
        await ctx.emit(
          tx,
          ITEM_NOTED,
          created.id,
          { itemId: created.id, actorId: stage.admin.user.id, text: "多出来的键" },
          undefined,
        );
      }),
    ).rejects.toThrow(/不合形状/);
    expect(await postRows(db(), created.id)).toEqual([]);
    expect(await feedbackEventCount(db())).toBe(eventsBefore);
    // 对照：键对了照常发出。
    await db().transaction((tx) =>
      ctx.emit(
        tx,
        ITEM_NOTED,
        created.id,
        { itemId: created.id, actorId: stage.admin.user.id },
        undefined,
      ),
    );
    expect(await feedbackEvents(db(), "feedback.item.noted", created.id)).toHaveLength(1);
  }, 30_000);
});
