import type { DatabaseHandle, Db } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  FEEDBACK,
  feedbackEvents,
  itemRow,
  person,
  stageFeedback,
  submitItem,
  triage,
  type FeedbackStage,
  type Item,
} from "./testing/feedback-stage.ts";
import { acceptOf, queueViewOf, runAccepted, settleTick } from "./testing/feedback-settle.ts";
import { waitReceipts } from "./testing/queue-dispatch.ts";
import { act, statusOf, taskCount, type QueueStage } from "./testing/queue-stage.ts";
import { call, createTestDatabase, dumpWarnings } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";

/**
 * 只认此刻指着的任务（规格 FB-27）和启动对账（规格 FB-29）：旧任务的通知对不上就不动；对账补上回调丢掉的，对账在听端口之前；
 * 回调抛错的，任务照常收场、意见没动，再启动一次补上。从 feedback-settle 拆开只因为铁律 8 的行数上限。
 * 假助手按任务说明里的暗号办事（FAKE_COMMIT），回执经回环桥真打进来。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let stage: FeedbackStage;
const db = (): Db => database.db;
const WINDOW = 60_000;
const item = (r: { body: unknown }): Item => (r.body as { item: Item }).item;
const COMMIT = "d".repeat(40);
const qstage = (): QueueStage => queueViewOf(stage);

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  stage = await stageFeedback(database.db, await roots.fresh(), { bridge: true });
}, 30_000);

afterAll(async () => {
  await stage.stop();
  await roots.removeAll();
  await database.close();
});

describe("只认此刻指着的任务（FB-27）", () => {
  it("直接调处置带一个旧任务的编号、意见指着另一条（或已回到待分拣）：意见不动、事件不多", async () => {
    const alice = await person(stage, "fb27");
    const a = await submitItem(stage, alice, "指着新任务的");
    const taskA = await acceptOf(stage, stage.app, a.id);
    const eventsBefore = (await feedbackEvents(db())).length;
    const ghost = {
      projectId: alice.projectId,
      mergeCommit: "",
      reason: "",
      source: "feedback",
      dedupeKey: "",
    };
    await stage.app.feedback.service.onTaskSettled({
      ...ghost,
      taskId: randomUUID(),
      status: "done",
    });
    await stage.app.feedback.service.onTaskSettled({
      ...ghost,
      taskId: randomUUID(),
      status: "failed",
    });
    expect(await itemRow(db(), a.id)).toMatchObject({ status: "queued", task_id: taskA });
    expect((await feedbackEvents(db())).length).toBe(eventsBefore);
    // 它自己那条完成了：完结。之后再来的旧通知（比如同一任务被人重试后完成）对不上，不动。
    await stage.app.feedback.service.onTaskSettled({
      ...ghost,
      taskId: taskA,
      status: "done",
      mergeCommit: COMMIT,
    });
    expect((await itemRow(db(), a.id))?.status).toBe("done");
    const afterDone = (await feedbackEvents(db())).length;
    await stage.app.feedback.service.onTaskSettled({ ...ghost, taskId: taskA, status: "failed" });
    expect((await itemRow(db(), a.id))?.status).toBe("done");
    expect((await feedbackEvents(db())).length).toBe(afterDone);
    // 取消排队中的那条任务收个尾（意见已完结、不再指着它：不动）。
    await act(stage.app.app, alice.cookie, alice.projectId, taskA, "cancel");
    expect((await itemRow(db(), a.id))?.status).toBe("done");
  }, 60_000);

  it("走得通的两条路：旧任务在新任务收场之后被重试并完成，意见（已回到待分拣）不动；回到待分拣后旧任务被重试、再点接受：判重键命中旧任务，意见指回它，任务数不加", async () => {
    const alice = await person(stage, "fb27-b");
    const b = await submitItem(stage, alice, "重试的那条");
    const oldTask = await acceptOf(stage, stage.app, b.id, "第一次 FAKE_COMMIT FAKE_ASK");
    // 旧任务在排队中被取消：意见回到待分拣。
    expect(
      (await act(stage.app.app, alice.cookie, alice.projectId, oldTask, "cancel")).status,
    ).toBe(200);
    expect(await itemRow(db(), b.id)).toMatchObject({ status: "pending", task_id: null });
    // 旧任务被人重试（回到排队，判重键不变），再点接受：命中它，意见指回它，任务数不加。
    const tasksBefore = await taskCount(db());
    expect((await act(stage.app.app, alice.cookie, alice.projectId, oldTask, "retry")).status).toBe(
      200,
    );
    const again = await triage(stage.app.app, stage.admin.cookie, b.id, "accept");
    expect(again.status).toBe(200);
    expect(item(again).taskId).toBe(oldTask);
    expect(await taskCount(db())).toBe(tasksBefore);
    expect(await itemRow(db(), b.id)).toMatchObject({ status: "queued", task_id: oldTask });
    // 派出去做完：意见完结（它此刻就指着这条）。
    const run = await runAccepted(stage, stage.app, oldTask);
    await settleTick(stage, stage.app, run.sessionId);
    expect(await statusOf(db(), oldTask)).toBe("done");
    expect((await itemRow(db(), b.id))?.status).toBe("done");
    // 另一条：意见经 FB-28 回到待分拣后接受了一条新任务；新任务收场后，旧任务被重试并完成——意见不动。
    stage.clock.tick(WINDOW);
    const c = await submitItem(stage, alice, "新旧两条的");
    const first = await acceptOf(stage, stage.app, c.id, "旧的那次 FAKE_COMMIT FAKE_ASK");
    expect((await act(stage.app.app, alice.cookie, alice.projectId, first, "cancel")).status).toBe(
      200,
    );
    expect((await itemRow(db(), c.id))?.status).toBe("pending");
    const second = await acceptOf(stage, stage.app, c.id, "新的那次 FAKE_COMMIT FAKE_ASK");
    expect(second).not.toBe(first);
    expect((await act(stage.app.app, alice.cookie, alice.projectId, second, "cancel")).status).toBe(
      200,
    );
    expect(await itemRow(db(), c.id)).toMatchObject({ status: "pending", task_id: null });
    const eventsBefore = (await feedbackEvents(db())).length;
    expect((await act(stage.app.app, alice.cookie, alice.projectId, first, "retry")).status).toBe(
      200,
    );
    const rerun = await runAccepted(stage, stage.app, first);
    await settleTick(stage, stage.app, rerun.sessionId);
    expect(await statusOf(db(), first), dumpWarnings(stage.app)).toBe("done");
    expect(await itemRow(db(), c.id)).toMatchObject({ status: "pending", task_id: null });
    expect((await feedbackEvents(db())).length).toBe(eventsBefore);
  }, 180_000);
});

describe("启动对账（FB-29）", () => {
  /** 直写表造一条已进队列的意见，指着给定的任务。 */
  async function seedQueued(
    p: { userId: string; projectId: string },
    taskId: string,
    at: Date,
  ): Promise<string> {
    const id = randomUUID();
    await db().execute(
      sql`insert into feedback_items (id, project_id, created_by_id, type, text, status, task_id, merge_commit, like_count, created_at, updated_at)
          values (${id}, ${p.projectId}, ${p.userId}, 'bug', '直写的', 'queued', ${taskId}, null, 0, ${at}, ${at})`,
    );
    return id;
  }

  it("直写表造三条已进队列的意见，任务分别是完成、失败、在跑：再 boot 一次，boot() 返回时前两条已补上、第三条不动；任务找不到的回到待分拣且通知写明；对账之后才听端口", async () => {
    const alice = await person(stage, "fb29");
    // 三个真任务（直写队列表，不派发），状态分别是完成、失败、在跑。
    const ids = {
      done: randomUUID(),
      failed: randomUUID(),
      running: randomUUID(),
      missing: randomUUID(),
    };
    const at = new Date(stage.clock.now().getTime());
    for (const [status, id] of Object.entries(ids)) {
      if (status === "missing") continue;
      await db().execute(
        sql`insert into queue_tasks (id, project_id, text, priority, status, reason, source, dedupe_key, attempt, created_by_id, created_at, dispatch_failures, receipt_seq, conflict_rounds, merge_failures)
            values (${id}, ${alice.projectId}, '直写的任务', 'normal', ${status}, ${status === "failed" ? "代理报告失败" : ""}, 'feedback', ${`feedback:${id}`}, 1, ${alice.userId}, ${at}, 0, 0, 0, 0)`,
      );
    }
    await db().execute(sql`update queue_tasks set merge_commit = ${COMMIT} where id = ${ids.done}`);
    const seeded = {
      done: await seedQueued(alice, ids.done, at),
      failed: await seedQueued(alice, ids.failed, at),
      running: await seedQueued(alice, ids.running, at),
      missing: await seedQueued(alice, ids.missing, at),
    };
    const app = await stage.reboot();
    try {
      // boot() 返回时已经补上（对账在 composeApp 里 await，排在 createApp 之前）。
      expect(await itemRow(db(), seeded.done)).toMatchObject({
        status: "done",
        merge_commit: COMMIT,
      });
      expect(await itemRow(db(), seeded.failed)).toMatchObject({
        status: "pending",
        task_id: null,
      });
      expect(await itemRow(db(), seeded.running)).toMatchObject({
        status: "queued",
        task_id: ids.running,
      });
      expect(await itemRow(db(), seeded.missing)).toMatchObject({
        status: "pending",
        task_id: null,
      });
      expect((await feedbackEvents(db(), "feedback.item.completed", seeded.done)).length).toBe(1);
      expect(
        (await feedbackEvents(db(), "feedback.item.returned", seeded.failed))[0]?.payload,
      ).toMatchObject({ cause: "failed" });
      const missingEvent = (
        await feedbackEvents(db(), "feedback.item.returned", seeded.missing)
      )[0];
      expect(missingEvent?.payload).toMatchObject({ taskId: ids.missing, cause: "missing" });
      const list = await call(app.app, FEEDBACK.list({ projectId: alice.projectId }), {
        cookie: stage.admin.cookie,
      });
      const views = (list.body as { items: Item[] }).items;
      expect(views.find((i) => i.id === seeded.missing)?.posts[0]?.text).toContain("找不到了");
      expect(views.find((i) => i.id === seeded.failed)?.posts[0]?.text).toContain("会有人再看");
      // 没有事件的那一条（在跑的）时间线是空的。
      expect(views.find((i) => i.id === seeded.running)?.posts).toEqual([]);
    } finally {
      await app.queue.service.shutdown();
      await app.sessions.service.shutdown();
    }
  }, 60_000);

  it("对账没做完 boot() 不返回（审查 D-06 的 M8）：事实桩卡在一个可以放开的口上，放开之前意见还没补上、boot() 没返回；放开之后两样才完成", async () => {
    const alice = await person(stage, "fb29-await");
    // 一条已完成的任务（直写队列表），和一条指着它的已进队列的意见。
    const taskId = randomUUID();
    const at = new Date(stage.clock.now().getTime());
    await db().execute(
      sql`insert into queue_tasks (id, project_id, text, priority, status, reason, source, dedupe_key, attempt, created_by_id, created_at, dispatch_failures, receipt_seq, conflict_rounds, merge_failures)
          values (${taskId}, ${alice.projectId}, '直写的任务', 'normal', 'done', '', 'feedback', ${`feedback:${taskId}`}, 1, ${alice.userId}, ${at}, 0, 0, 0, 0)`,
    );
    await db().execute(sql`update queue_tasks set merge_commit = ${COMMIT} where id = ${taskId}`);
    const seeded = await seedQueued(alice, taskId, at);
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    // 事实桩：被叫到的那一刻放行 entered，然后等口放开才去读真的事实。
    const slow = async (id: string) => {
      entered.resolve();
      await gate.promise;
      return stage.app.queue.service.taskFactsOf(id);
    };
    let returned = false;
    const booting = stage.reboot({ feedback: { taskFactsOf: slow } }).then((app) => {
      returned = true;
      return app;
    });
    await entered.promise;
    // 给「不等对账」的 boot() 足够的机会返回：到头来它还没返回才算数。
    const deadline = performance.now() + 300;
    while (!returned && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(returned, "boot() 在对账做完之前就返回了").toBe(false);
    expect(await itemRow(db(), seeded)).toMatchObject({ status: "queued", task_id: taskId });
    gate.resolve();
    const app = await booting;
    try {
      expect(await itemRow(db(), seeded)).toMatchObject({ status: "done", merge_commit: COMMIT });
    } finally {
      await app.queue.service.shutdown();
      await app.sessions.service.shutdown();
    }
  }, 60_000);

  it("把队列的回调换成抛错的桩：任务照常收场、意见没动，日志里有带任务编号的那一行；再 boot 一次（不换桩）后补上", async () => {
    const alice = await person(stage, "fb29-b");
    const created = await submitItem(stage, alice, "回调会炸的");
    const seen: string[] = [];
    const throwing = await stage.reboot({
      queue: {
        onSettled: (facts) => {
          seen.push(facts.taskId);
          return Promise.reject(new Error("桩：回调抛错"));
        },
      },
    });
    try {
      const taskId = await acceptOf(stage, throwing, created.id, "照常做完 FAKE_COMMIT FAKE_ASK");
      const run = await runAccepted(stage, throwing, taskId);
      await waitReceipts(qstage(), run.sessionId, 1);
      await throwing.queue.dispatcher.runTick();
      expect(await statusOf(db(), taskId)).toBe("done");
      expect(seen).toEqual([taskId]);
      expect((await itemRow(db(), created.id))?.status).toBe("queued");
      const line = throwing.log
        .entries()
        .find((entry) => entry.level === 50 && entry.taskId === taskId);
      expect(line, dumpWarnings(throwing)).toBeDefined();
      expect(JSON.stringify(line)).toContain("回调");
      // 再 boot 一次（缺省的回调）：启动对账补上。
      const healed = await stage.reboot();
      try {
        expect((await itemRow(db(), created.id))?.status).toBe("done");
        expect(await feedbackEvents(db(), "feedback.item.completed", created.id)).toHaveLength(1);
      } finally {
        await healed.queue.service.shutdown();
        await healed.sessions.service.shutdown();
      }
    } finally {
      await throwing.queue.service.shutdown();
      await throwing.sessions.service.shutdown();
    }
  }, 120_000);
});
