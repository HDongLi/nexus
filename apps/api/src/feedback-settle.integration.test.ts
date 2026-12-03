import type { DatabaseHandle, Db } from "@nexus/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  FEEDBACK,
  feedbackEvents,
  fixedFacts,
  itemRow,
  person,
  stageFeedback,
  submitItem,
  triage,
  type FeedbackStage,
  type Item,
} from "./testing/feedback-stage.ts";
import { acceptOf, queueViewOf, runAccepted, settleTick } from "./testing/feedback-settle.ts";
import { sandboxDir, viewOf, waitReceipts, waitTurnEnds } from "./testing/queue-dispatch.ts";
import { act, statusOf, taskRow, type QueueStage } from "./testing/queue-stage.ts";
import { commitIn, mergeSandbox } from "./testing/sandboxes.ts";
import { call, createTestDatabase, dumpWarnings, type TestApp } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";

/**
 * 任务收场的处置（规格 FB-25、FB-26、FB-28、FB-30）：写完看一眼；完成的三种（合入、没有改动、人合入）；失败与取消回到待分拣。
 * 只认此刻指着的任务（FB-27）和启动对账（FB-29）在 feedback-reconcile.integration.test.ts（铁律 8 拆开）。
 * 假助手按任务说明里的暗号办事（FAKE_COMMIT、FAKE_FAILED），回执经回环桥真打进来。等待一律「等到条件成立」，不睡固定时长。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let stage: FeedbackStage;
const db = (): Db => database.db;
const WINDOW = 60_000;
const item = (r: { body: unknown }): Item => (r.body as { item: Item }).item;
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

describe("写完看一眼（FB-25）", () => {
  it("事实桩回「已取消」：接受返回的意见已是待分拣、taskId 空、时间线里有那条通知、事件 returned 一条；真实路径下在途的任务接受后意见是已进队列", async () => {
    const alice = await person(stage, "fb25");
    const created = await submitItem(stage, alice, "排队中被取消的");
    const facts = fixedFacts((taskId) => ({
      taskId,
      projectId: alice.projectId,
      status: "canceled" as const,
      mergeCommit: "",
      reason: "",
      source: "feedback",
      dedupeKey: `feedback:${created.id}`,
    }));
    const app = await stage.reboot({ feedback: { taskFactsOf: facts.taskFactsOf } });
    try {
      const r = await triage(app.app, stage.admin.cookie, created.id, "accept");
      expect(r.status, dumpWarnings(app)).toBe(200);
      expect(item(r).status).toBe("pending");
      expect(item(r).taskId).toBe("");
      expect(item(r).posts.map((post) => post.kind)).toEqual(["answer", "notice"]);
      expect(item(r).posts[1]?.text).toContain("被取消");
      expect(item(r).posts[1]?.createdById).toBeNull();
      expect(facts.calls()).toBeGreaterThanOrEqual(1);
      const events = await feedbackEvents(db(), "feedback.item.returned", created.id);
      expect(events).toHaveLength(1);
      expect(events[0]?.payload).toMatchObject({ cause: "canceled" });
      // 真实路径：在途的任务，接受后意见是已进队列。
      stage.clock.tick(WINDOW);
      const real = await submitItem(stage, alice, "在途的");
      const taskId = await acceptOf(stage, stage.app, real.id);
      expect((await itemRow(db(), real.id))?.status).toBe("queued");
      expect((await itemRow(db(), real.id))?.task_id).toBe(taskId);
      // 收拾：两条还在排队的任务取消掉（取消对已回到待分拣的那条是无事发生，对已进队列的那条是 FB-28 的路）。
      const queued = await db().execute(
        sql`select id from queue_tasks where project_id = ${alice.projectId} and status in ('queued', 'running', 'waiting')`,
      );
      for (const row of queued.rows as Array<{ id: string }>) {
        await act(stage.app.app, alice.cookie, alice.projectId, row.id, "cancel");
      }
      expect((await itemRow(db(), real.id))?.status).toBe("pending");
    } finally {
      await app.queue.service.shutdown();
      await app.sessions.service.shutdown();
    }
  }, 60_000);
});

describe("任务完成（FB-26、FB-30）", () => {
  it("假助手提交并交 done，跑一拍到完成：意见完结、mergeCommit 是那条合并提交、时间线多一条 notice 含提交号前七位、事件 completed 一条（不带 traceId、actorId）；收场的那一拍跑完意见已变，再拨 10 秒不变", async () => {
    const alice = await person(stage, "fb26");
    const created = await submitItem(stage, alice, "白屏");
    const taskId = await acceptOf(stage, stage.app, created.id, "修白屏 FAKE_COMMIT FAKE_ASK");
    const run = await runAccepted(stage, stage.app, taskId);
    await settleTick(stage, stage.app, run.sessionId);
    expect(await statusOf(db(), taskId), dumpWarnings(stage.app)).toBe("done");
    const row = await itemRow(db(), created.id);
    const task = await taskRow(db(), taskId);
    expect(row?.status).toBe("done");
    expect(row?.merge_commit).toBe(task?.merge_commit);
    expect(row?.task_id).toBe(taskId);
    const posts = (
      await call(stage.app.app, FEEDBACK.list({ projectId: alice.projectId }), {
        cookie: stage.admin.cookie,
      })
    ).body as { items: Item[] };
    const view = posts.items.find((i) => i.id === created.id);
    expect(view?.posts.map((post) => post.kind)).toEqual(["answer", "notice"]);
    expect(view?.posts[1]?.text).toBe(
      `你报的意见已处理：队列任务完成，改动已合入（提交 ${(task?.merge_commit ?? "").slice(0, 7)}）。`,
    );
    expect(view?.posts[1]?.createdById).toBeNull();
    const events = await feedbackEvents(db(), "feedback.item.completed", created.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      trace_id: null,
      payload: {
        itemId: created.id,
        projectId: alice.projectId,
        taskId,
        mergeCommit: task?.merge_commit,
      },
    });
    expect("actorId" in (events[0]?.payload ?? {})).toBe(false);
    const updatedAt = row?.updated_at;
    stage.clock.tick(10_000);
    expect((await itemRow(db(), created.id))?.updated_at).toBe(updatedAt);
    // 幂等：同一份通知再来一次什么都不动。
    await stage.app.feedback.service.onTaskSettled({
      taskId,
      projectId: alice.projectId,
      status: "done",
      mergeCommit: task?.merge_commit ?? "",
      reason: "",
      source: "feedback",
      dedupeKey: "",
    });
    expect(await feedbackEvents(db(), "feedback.item.completed", created.id)).toHaveLength(1);
  }, 120_000);

  it("只交 done 不提交：完结、mergeCommit 空、通知说没有改动；人在会话页合入它的沙盒同样完结", async () => {
    const alice = await person(stage, "fb26-b");
    const bare = await submitItem(stage, alice, "只交 done 的");
    const bareTask = await acceptOf(stage, stage.app, bare.id, "不用改东西 FAKE_ASK");
    const runBare = await runAccepted(stage, stage.app, bareTask);
    await settleTick(stage, stage.app, runBare.sessionId);
    expect(await statusOf(db(), bareTask)).toBe("done");
    expect(await itemRow(db(), bare.id)).toMatchObject({ status: "done", merge_commit: null });
    const mine = await call(stage.app.app, FEEDBACK.list({ projectId: alice.projectId }), {
      cookie: stage.admin.cookie,
    });
    expect(
      (mine.body as { items: Item[] }).items.find((i) => i.id === bare.id)?.posts[1]?.text ?? "",
    ).toContain("没有需要合入的改动");
    // 人合入：任务在跑、没交回执，人在会话页点两下合入它的沙盒。
    stage.clock.tick(WINDOW);
    const merged = await submitItem(stage, alice, "人合的");
    const mergedTask = await acceptOf(stage, stage.app, merged.id, "先干着，这一轮不交回执");
    const run = await runAccepted(stage, stage.app, mergedTask);
    await waitTurnEnds(qstage(), run.sandboxId);
    const view = await viewOf(qstage(), alice, run.sandboxId);
    await commitIn(sandboxDir(qstage(), alice.projectId, view.task), "沙盒里的一笔");
    expect((await mergeSandbox(stage.h, alice, run.sandboxId)).status).toBe(200);
    await stage.tick();
    expect(await statusOf(db(), mergedTask), dumpWarnings(stage.app)).toBe("done");
    const row = await itemRow(db(), merged.id);
    expect(row?.status).toBe("done");
    expect(row?.merge_commit).toMatch(/^[0-9a-f]{40}$/);
    expect(await feedbackEvents(db(), "feedback.item.completed", merged.id)).toHaveLength(1);
  }, 120_000);

  it("收场的那一拍等意见的处置落定（审查 D-06 的 M3-b）：回调卡在一个可以放开的口上，一拍就不返回、意见还是已进队列；放开了那一拍才返回、意见才完结", async () => {
    const alice = await person(stage, "fb26-await");
    const created = await submitItem(stage, alice, "要等的");
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    let live: TestApp | undefined;
    // 意见模块的处置晚一步回：回调被叫到的那一刻先放行 entered，然后等口放开才真去处置。
    const late = await stage.reboot({
      queue: {
        onSettled: (facts) => {
          entered.resolve();
          return gate.promise.then(() => {
            if (live === undefined) throw new Error("应用还没装好");
            return live.feedback.service.onTaskSettled(facts);
          });
        },
      },
    });
    live = late;
    try {
      const taskId = await acceptOf(stage, late, created.id, "做完等一等 FAKE_COMMIT FAKE_ASK");
      const run = await runAccepted(stage, late, taskId);
      await waitReceipts(qstage(), run.sessionId, 1);
      let returned = false;
      const tick = late.queue.dispatcher.runTick().then(() => {
        returned = true;
      });
      await entered.promise;
      // 给「不等回调」的那一拍足够的机会返回：到头来它还没返回才算数。
      const deadline = performance.now() + 300;
      while (!returned && performance.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(returned, "一拍在回调回来之前就返回了").toBe(false);
      expect((await itemRow(db(), created.id))?.status).toBe("queued");
      gate.resolve();
      await tick;
      expect(await statusOf(db(), taskId), dumpWarnings(late)).toBe("done");
      expect((await itemRow(db(), created.id))?.status).toBe("done");
    } finally {
      gate.resolve();
      await late.queue.service.shutdown();
      await late.sessions.service.shutdown();
    }
  }, 120_000);
});

describe("没做成的（FB-28）", () => {
  it("假助手交 failed：回到待分拣、taskId 空、时间线多一条 notice（含「会有人再看」）、事件 returned 一条且 cause 是 failed；在跑的任务被取消：同上，cause 是 canceled；计数回到待分拣", async () => {
    const alice = await person(stage, "fb28");
    // 计数数的是全池：前面的用例留了几条待分拣的，所以比「多了几条」而不是比绝对值。
    const pendingBefore = (
      (await call(stage.app.app, FEEDBACK.counts, { cookie: stage.admin.cookie })).body as {
        pending: number;
      }
    ).pending;
    const failed = await submitItem(stage, alice, "会失败的");
    const failedTask = await acceptOf(stage, stage.app, failed.id, "做不成 FAKE_FAILED");
    const run = await runAccepted(stage, stage.app, failedTask);
    await settleTick(stage, stage.app, run.sessionId);
    expect(await statusOf(db(), failedTask)).toBe("failed");
    const row = await itemRow(db(), failed.id);
    expect(row).toMatchObject({ status: "pending", task_id: null, merge_commit: null });
    const list = await call(stage.app.app, FEEDBACK.list({ projectId: alice.projectId }), {
      cookie: stage.admin.cookie,
    });
    const view = (list.body as { items: Item[]; counts: { pending: number } }).items.find(
      (i) => i.id === failed.id,
    );
    expect(view?.posts[1]).toMatchObject({ kind: "notice", createdById: null });
    expect(view?.posts[1]?.text).toContain("会有人再看");
    expect(view?.posts[1]?.text).toContain("失败");
    const returned = await feedbackEvents(db(), "feedback.item.returned", failed.id);
    expect(returned).toHaveLength(1);
    expect(returned[0]?.payload).toMatchObject({ taskId: failedTask, cause: "failed" });
    expect((list.body as { counts: { pending: number } }).counts.pending).toBe(pendingBefore + 1);
    // 在跑的任务被取消。
    stage.clock.tick(WINDOW);
    const canceled = await submitItem(stage, alice, "被取消的");
    const canceledTask = await acceptOf(stage, stage.app, canceled.id, "先干着，这一轮不交回执");
    const running = await runAccepted(stage, stage.app, canceledTask);
    await waitTurnEnds(qstage(), running.sandboxId);
    expect(
      (await act(stage.app.app, alice.cookie, alice.projectId, canceledTask, "cancel")).status,
    ).toBe(200);
    expect(await statusOf(db(), canceledTask)).toBe("canceled");
    expect(await itemRow(db(), canceled.id)).toMatchObject({ status: "pending", task_id: null });
    const events = await feedbackEvents(db(), "feedback.item.returned", canceled.id);
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({ taskId: canceledTask, cause: "canceled" });
    const mine = await call(stage.app.app, FEEDBACK.list({ projectId: alice.projectId }), {
      cookie: stage.admin.cookie,
    });
    expect(
      (mine.body as { items: Item[] }).items.find((i) => i.id === canceled.id)?.posts[1]?.text ??
        "",
    ).toContain("被取消");
    expect((mine.body as { counts: { pending: number } }).counts.pending).toBe(pendingBefore + 2);
  }, 180_000);
});
