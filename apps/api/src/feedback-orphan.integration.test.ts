import type { DatabaseHandle } from "@nexus/db";
import type { QueuePort } from "@nexus/feedback";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  dbThatLosesReceiptOnce,
  feedbackEvents,
  itemRow,
  person,
  postRows,
  repoThatThrowsAfterWrite,
  stageFeedback,
  submitItem,
  triage,
  type FeedbackStage,
  type Item,
} from "./testing/feedback-stage.ts";
import { fireOn } from "./testing/feedback-settle.ts";
import { boot, createTestDatabase, dumpWarnings, type Reply, type TestApp } from "./testing/kit.ts";
import { taskAssistants } from "./testing/queue.ts";
import { queueEvents, taskRow } from "./testing/queue-stage.ts";
import { projectRoots, signIn } from "./testing/projects.ts";

/**
 * 没有意见指着的任务（规格 FB-24 的两条缝；2026-12-03 T-0093 审查的观察 a、b 加复核，编排者定）：
 * 请求里入队成了、改意见却没成（输给了几毫秒里驳回它的另一位管理员，或者写库抛错）——刚入的那条任务当场取消；
 * 改意见的事务「提交成了、回执丢了」不算没成（T-0103，复核二的观察三）——意见已写成，照 200 往下走、不取消；
 * 进程死在两步之间——重启后启动对账把排队中的孤儿取消掉，有主的、在途的、入队时没记触发人的、人重试过的不动。
 * 这里入的队不派发：定时器是假的。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let stage: FeedbackStage;
const db = (): DatabaseHandle["db"] => database.db;
const WINDOW = 60_000;
const LOST = "意见已经被别人处理，这次接受作废";
const UNWRITTEN = "意见那边没有记下这次接受，这次接受作废";
const RECONCILED = "对账：没有意见指着这条任务";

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

describe("改意见那一步没成：刚入的那条任务当场取消（观察 a、复核）", () => {
  it("两个请求交错——入队成了之后、改意见之前，另一位管理员把意见驳回：接受回 409，意见是已驳回，那条任务已取消（原因写明、事件的操作者是入队的人），没有 accepted 事件", async () => {
    const p = await person(stage, "orphan-race");
    const created = await submitItem(stage, p, "两位分拣人同时动手的");
    const other = await signIn(stage.db, stage.app.app, "other-chief", true);
    const replies: Reply[] = [];
    // 入队用例的桩：包着这个应用自己的真用例；它返回之前，另一位管理员的驳回插进来。
    // 那一刻入队的事务已经提交、改意见的事务还没开——没有打开着的事务，另一个请求读写得进（进程内的库只有一条连接）。
    let live: TestApp | undefined;
    const interleave = {
      enqueueInternal: (async (input) => {
        if (live === undefined) throw new Error("应用还没装好");
        const result = await live.queue.service.enqueueInternal(input);
        replies.push(
          await triage(stage.app.app, other.cookie, created.id, "reject", { text: "重复了" }),
        );
        return result;
      }) satisfies QueuePort["enqueueInternal"],
    };
    const app = await stage.reboot({ feedback: interleave });
    live = app;
    try {
      const r = await triage(app.app, stage.admin.cookie, created.id, "accept");
      expect(r.status).toBe(409);
      expect(r.error?.code).toBe("feedback_not_pending");
      // 插进来的那一次驳回是成了的，不是被接受挡回去的。
      expect(replies.map((one) => one.status)).toEqual([200]);
      expect(await itemRow(db(), created.id)).toMatchObject({ status: "rejected", task_id: null });
      expect(
        (await postRows(db(), created.id)).map((post) => [post.kind, post.created_by_id]),
      ).toEqual([["answer", other.user.id]]);
      const tasks = (
        await db().execute(
          sql`select id, status, reason, source, dedupe_key, created_by_id from queue_tasks where project_id = ${p.projectId}`,
        )
      ).rows as Array<{
        id: string;
        status: string;
        reason: string;
        source: string;
        dedupe_key: string | null;
        created_by_id: string | null;
      }>;
      // 任务留了一条（没删），但已经是已取消：派发器不会再派它。
      expect(tasks).toHaveLength(1);
      expect(tasks[0]).toMatchObject({
        status: "canceled",
        reason: LOST,
        source: "feedback",
        dedupe_key: `feedback:${created.id}`,
        created_by_id: stage.admin.user.id,
      });
      expect(await queueEvents(db(), "queue.task.canceled", tasks[0]?.id)).toEqual([
        {
          type: "queue.task.canceled",
          source: "queue",
          subject: tasks[0]?.id,
          payload: {
            taskId: tasks[0]?.id,
            projectId: p.projectId,
            sandboxId: "",
            actorId: stage.admin.user.id,
          },
          trace_id: null,
        },
      ]);
      expect(await feedbackEvents(db(), "feedback.item.accepted", created.id)).toEqual([]);
      expect(await feedbackEvents(db(), "feedback.item.rejected", created.id)).toHaveLength(1);
      const line = app.log
        .entries()
        .find((entry) => entry.msg === "没有意见指着这条排队任务：已取消");
      expect(line, dumpWarnings(app)).toMatchObject({ itemId: created.id, taskId: tasks[0]?.id });
    } finally {
      await app.queue.service.shutdown();
      await app.sessions.service.shutdown();
    }
  }, 60_000);

  it("改意见那一步写库抛错：接受回 500，意见仍待分拣，刚入的那条任务在同一个请求里已取消（原因写明、事件的操作者是入队的人），没有 accepted 事件；放一拍也不会去派它", async () => {
    const p = await person(stage, "orphan-500");
    const created = await submitItem(stage, p, "改意见会炸的那条");
    const throwing = repoThatThrowsAfterWrite();
    const app = await stage.reboot({ feedback: { repo: throwing.repo } });
    try {
      throwing.arm();
      const r = await triage(app.app, stage.admin.cookie, created.id, "accept", {
        text: "会派不出去的 FAKE_COMMIT FAKE_ASK",
      });
      throwing.disarm();
      expect(r.status).toBe(500);
      expect(r.error?.code).toBe("internal_error");
      expect(await itemRow(db(), created.id)).toMatchObject({ status: "pending", task_id: null });
      expect(await postRows(db(), created.id)).toEqual([]);
      const ids = (
        await db().execute(sql`select id from queue_tasks where project_id = ${p.projectId}`)
      ).rows as Array<{ id: string }>;
      expect(ids).toHaveLength(1);
      const taskId = ids[0]?.id ?? "";
      expect(await taskRow(db(), taskId)).toMatchObject({
        status: "canceled",
        reason: UNWRITTEN,
        source: "feedback",
        created_by_id: stage.admin.user.id,
      });
      expect(await queueEvents(db(), "queue.task.canceled", taskId)).toEqual([
        expect.objectContaining({
          payload: expect.objectContaining({
            projectId: p.projectId,
            actorId: stage.admin.user.id,
          }),
        }),
      ]);
      expect(await feedbackEvents(db(), "feedback.item.accepted", created.id)).toEqual([]);
      // 入队时叫醒的那一拍放出去：已取消的不会被派。
      await fireOn(stage, app);
      expect((await taskRow(db(), taskId))?.status).toBe("canceled");
      expect((await taskRow(db(), taskId))?.sandbox_id).toBeNull();
      const line = app.log
        .entries()
        .find((entry) => entry.msg === "没有意见指着这条排队任务：已取消");
      expect(line, dumpWarnings(app)).toMatchObject({
        itemId: created.id,
        taskId,
        reason: UNWRITTEN,
      });
    } finally {
      throwing.disarm();
      await app.queue.service.shutdown();
      await app.sessions.service.shutdown();
    }
  }, 60_000);
});

describe("改意见的事务报了错，可意见其实写成了（复核二的观察三，T-0103）", () => {
  it("提交成了、回执丢了：接受照 200 走完，意见已进队列、指着那条任务，任务没被取消，没有 returned 事件，答复只有一条", async () => {
    const p = await person(stage, "orphan-receipt");
    const created = await submitItem(stage, p, "回执会丢的那条");
    // 另起一个应用，整个应用拿到包了一层的库句柄：改意见的事务一提交、回话之前抛一次。
    const lost = dbThatLosesReceiptOnce(db(), created.id);
    const app = await boot({
      db: lost.db,
      projectsRoot: stage.h.root,
      dataDir: stage.h.root,
      clock: stage.clock,
      assistants: taskAssistants(),
      queue: { timers: stage.timers },
    });
    try {
      const r = await triage(app.app, stage.admin.cookie, created.id, "accept", {
        text: "照常做完 FAKE_COMMIT FAKE_ASK",
      });
      // 桩确实抛过：不然这一幕没演到，下面几条是白绿的。
      expect(lost.thrown()).toBe(true);
      expect(r.status, dumpWarnings(app)).toBe(200);
      const body = r.body as { item: Item; task: { id: string } };
      const taskId = body.task.id;
      expect(body.item).toMatchObject({ status: "queued", taskId });
      expect(body.item.posts.map((post) => post.kind)).toEqual(["answer"]);
      expect(await itemRow(db(), created.id)).toMatchObject({ status: "queued", task_id: taskId });
      // 任务没被取消：还在排队，原因空白；队列没有取消事件。
      expect(await taskRow(db(), taskId)).toMatchObject({ status: "queued", reason: "" });
      expect(await queueEvents(db(), "queue.task.canceled", taskId)).toEqual([]);
      // 接受的事件只有一条，没有被退回；时间线上只有那一条答复。
      expect(await feedbackEvents(db(), "feedback.item.accepted", created.id)).toHaveLength(1);
      expect(await feedbackEvents(db(), "feedback.item.returned", created.id)).toEqual([]);
      expect((await postRows(db(), created.id)).map((post) => post.kind)).toEqual(["answer"]);
      // 没有走「取消孤儿任务」那两条日志。
      expect(
        app.log.entries().filter((entry) => String(entry.msg).includes("没有意见指着")),
      ).toEqual([]);
    } finally {
      await app.queue.service.shutdown();
      await app.sessions.service.shutdown();
    }
  }, 60_000);
});

describe("启动对账把没有意见指着的排队任务取消掉（观察 b）", () => {
  /** 直写一条任务（不派发）：来源是意见，判重键、入队的人、尝试次数由调用方给。 */
  async function seedTask(
    p: { projectId: string; userId: string },
    input: {
      status: string;
      dedupeKey: string;
      creator: string | null;
      attempt?: number;
    },
  ): Promise<string> {
    const id = randomUUID();
    await db().execute(
      sql`insert into queue_tasks (id, project_id, text, priority, status, reason, source, dedupe_key, attempt, created_by_id, created_at, dispatch_failures, receipt_seq, conflict_rounds, merge_failures)
          values (${id}, ${p.projectId}, '直写的任务', 'normal', ${input.status}, '', 'feedback', ${input.dedupeKey}, ${input.attempt ?? 1}, ${input.creator}, now(), 0, 0, 0, 0)`,
    );
    return id;
  }

  it("直写任务表造五条再 boot 一次：排队中的孤儿已取消、原因写明、事件的操作者是入队的人、意见不变；有意见指着的不动；在跑的不动（只被队列自己的对账置成等人）；入队时没记触发人的不动；人在队列页重试过的（attempt 是 2）不动", async () => {
    const p = await person(stage, "orphan-boot");
    // 进程死在入队和改意见之间：这几条意见停在待分拣，它们名下的任务却在排队（或在跑）。
    // 每条任务各归一条意见：判重的唯一索引不许同一个工程里两条在途的任务用同一个判重键。
    const orphan = await submitItem(stage, p, "进程死在两步之间的");
    stage.clock.tick(WINDOW);
    const owned = await submitItem(stage, p, "有主的那条");
    stage.clock.tick(WINDOW);
    const runningItem = await submitItem(stage, p, "任务在跑的那条");
    stage.clock.tick(WINDOW);
    const nameless = await submitItem(stage, p, "入队时没记人的那条");
    stage.clock.tick(WINDOW);
    const retriedItem = await submitItem(stage, p, "人重试过的那条");
    const ids = {
      orphan: await seedTask(p, {
        status: "queued",
        dedupeKey: `feedback:${orphan.id}`,
        creator: p.userId,
      }),
      owned: await seedTask(p, {
        status: "queued",
        dedupeKey: `feedback:${owned.id}`,
        creator: p.userId,
      }),
      running: await seedTask(p, {
        status: "running",
        dedupeKey: `feedback:${runningItem.id}`,
        creator: p.userId,
      }),
      noCreator: await seedTask(p, {
        status: "queued",
        dedupeKey: `feedback:${nameless.id}`,
        creator: null,
      }),
      retried: await seedTask(p, {
        status: "queued",
        dedupeKey: `feedback:${retriedItem.id}`,
        creator: p.userId,
        attempt: 2,
      }),
    };
    // 有主的那条：意见已进队列、指着它的任务。
    await db().execute(
      sql`update feedback_items set status = 'queued', task_id = ${ids.owned} where id = ${owned.id}`,
    );
    const eventsBefore = (await queueEvents(db())).length;
    const app = await stage.reboot();
    try {
      expect(await taskRow(db(), ids.orphan)).toMatchObject({
        status: "canceled",
        reason: RECONCILED,
      });
      // 意见不变：仍待分拣、时间线是空的、意见模块没有为它发事件。
      expect(await itemRow(db(), orphan.id)).toMatchObject({ status: "pending", task_id: null });
      expect(await postRows(db(), orphan.id)).toEqual([]);
      expect(await feedbackEvents(db(), "feedback.item.returned", orphan.id)).toEqual([]);
      expect(await taskRow(db(), ids.owned)).toMatchObject({ status: "queued", reason: "" });
      expect(await itemRow(db(), owned.id)).toMatchObject({ status: "queued", task_id: ids.owned });
      expect(await taskRow(db(), ids.running)).toMatchObject({ status: "waiting" });
      expect(await taskRow(db(), ids.noCreator)).toMatchObject({ status: "queued" });
      // 人重试过的那条：没有意见指着它也不清扫，还在排队。
      expect(await taskRow(db(), ids.retried)).toMatchObject({ status: "queued", attempt: 2 });
      for (const untouched of [runningItem, nameless, retriedItem]) {
        expect(await itemRow(db(), untouched.id)).toMatchObject({
          status: "pending",
          task_id: null,
        });
      }
      // 队列的事件只多两条：队列自己对账把在跑的置等人，意见的对账取消那一条（操作者是入队的人，不带请求号）。
      const added = (await queueEvents(db())).slice(eventsBefore);
      expect(added.map((one) => one.type)).toEqual(["queue.task.waiting", "queue.task.canceled"]);
      expect(added[1]).toMatchObject({
        subject: ids.orphan,
        payload: { actorId: p.userId, sandboxId: "" },
        trace_id: null,
      });
      const lines = app.log.entries().filter((entry) => String(entry.msg).includes("没有意见指着"));
      expect(lines).toHaveLength(2);
      expect(lines.find((line) => line.outcome === undefined)).toMatchObject({
        itemId: orphan.id,
        taskId: ids.orphan,
        reason: RECONCILED,
      });
      expect(lines.find((line) => line.outcome === "no_creator")).toMatchObject({
        itemId: nameless.id,
        taskId: ids.noCreator,
      });
    } finally {
      // 收拾：直写的四条还在途或排队，删掉，不给同一个库里后面的用例留下活。
      await db().execute(
        sql`delete from queue_tasks where id in (${ids.owned}, ${ids.running}, ${ids.noCreator}, ${ids.retried})`,
      );
      await app.queue.service.shutdown();
      await app.sessions.service.shutdown();
    }
  }, 60_000);
});
