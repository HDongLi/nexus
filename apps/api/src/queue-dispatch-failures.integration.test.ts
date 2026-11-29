import type { DatabaseHandle, Db } from "@nexus/db";
import { dispatchText, type QueueSessions } from "@nexus/queue";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activeSandboxes, stuckLauncher, waitTaskRunning } from "./testing/queue-dispatch.ts";
import {
  act,
  enqueue,
  enqueuedId,
  queueEvents,
  stageQueue,
  statusOf,
  taskRow,
  type QueueStage,
} from "./testing/queue-stage.ts";
import { createTestDatabase, dumpWarnings } from "./testing/kit.ts";
import {
  sandboxRowOf,
  startReceiptBridge,
  taskAssistants,
  type ReceiptBridge,
} from "./testing/queue.ts";
import { projectRoots } from "./testing/projects.ts";
import { createSandbox, discardSandbox, newProject, sandboxOf } from "./testing/sandboxes.ts";
import {
  capturingLauncher,
  entryRows,
  throwingLauncher,
  TEST_ASSISTANTS,
} from "./testing/sessions.ts";

/**
 * 派不成的两种（规格 Q-20、Q-21）：配额满——留在排队、原因写明在等工位、不算失败；
 * 派发的一步没有成——回排队、原因写明哪一步、连续三次置失败，人工重试换新沙盒。
 * 「三次」数的是三次真尝试，不是三拍看到同一个失败（2026-11-30 T-0041，审查 D-02）：哪一拍真动手了，
 * 用启动器、停会话的调用数和会话里任务说明的条数断言出来。过了就绪窗还卡在启动中时先强停再重发，也在本文件；
 * 说明没投进去、启动器各拍被调、沙盒被废弃后的重建，在 queue-dispatch-retry。
 * 每一景自己一个现场（Q-21 要换三台应用：同一个库、同一个仓库根）。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let bridge: ReceiptBridge;
let stage: QueueStage;
const db = (): Db => database.db;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  bridge = await startReceiptBridge(() => stage.app.app);
  stage = await stageQueue(database.db, await roots.fresh(), { apiBase: bridge.base });
}, 30_000);

afterAll(async () => {
  await stage.stop();
  await bridge.close();
  await roots.removeAll();
  await database.close();
});

describe("配额满（Q-20）", () => {
  it("配额设 1，人建一个沙盒占满：连跑三拍任务仍在排队、原因含「配额」、没有再拉起进程、没有失败；人废弃后下一拍派出", async () => {
    const launched: Array<NodeJS.ProcessEnv> = [];
    const tight = await stageQueue(database.db, await roots.fresh(), {
      apiBase: bridge.base,
      sandboxQuota: 1,
      sessions: { launcher: capturingLauncher(launched) },
    });
    try {
      const p = await newProject(tight.h, "q20");
      const personBox = sandboxOf(await createSandbox(tight.h, p, "person-box"));
      expect(launched).toHaveLength(1);
      const taskId = enqueuedId(
        await enqueue(tight.app.app, p.cookie, p.projectId, { text: "FAKE_ASK 等工位的活" }),
      );
      await tight.fire();
      for (let i = 0; i < 2; i += 1) await tight.tick();
      const row = await taskRow(db(), taskId);
      expect(row?.status).toBe("queued");
      expect(row?.reason).toContain("配额");
      expect(row?.reason).toContain("1 个在役");
      expect(row?.dispatch_failures).toBe(0);
      expect(launched, "建沙盒的调用数是 0").toHaveLength(1);
      expect(await queueEvents(db(), "queue.task.failed", taskId)).toEqual([]);
      expect((await discardSandbox(tight.h, p, personBox.id, { force: true })).status).toBe(200);
      await tight.tick();
      await waitTaskRunning(tight, taskId);
      expect(await statusOf(db(), taskId), dumpWarnings(tight.app)).toBe("running");
    } finally {
      await tight.stop();
    }
  }, 90_000);
});

describe("拉起当场失败（Q-21 的一种：代理没有起来）", () => {
  it("启动器当场抛错（可用性核过、踢进程那一刻坏了）：任务回排队，原因写明没有起来，启动器调过，沙盒只建了一个", async () => {
    const own = await createTestDatabase();
    const launched: string[] = [];
    const blind = await stageQueue(own.db, await roots.fresh(), {
      sessions: { launcher: throwingLauncher(launched) },
      tuning: { readyWaitMs: 300, readyPollMs: 50 },
    });
    try {
      const p = await newProject(blind.h, "q21throw");
      const taskId = enqueuedId(
        await enqueue(blind.app.app, p.cookie, p.projectId, { text: "踢不出来进程的活" }),
      );
      await blind.fire();
      const row = await taskRow(own.db, taskId);
      expect(row?.status, dumpWarnings(blind.app)).toBe("queued");
      expect(row?.reason).toContain("没有起来");
      expect(row?.dispatch_failures).toBe(1);
      // 记失败时在途标记一起清掉（T-0041）：下一拍才会真的重发、重拉，而不是只读快照。
      expect(row?.dispatch_started_at).toBeNull();
      expect(launched.length).toBeGreaterThanOrEqual(1);
      expect(await activeSandboxes(own.db, p.projectId)).toBe(1);
      expect(await queueEvents(own.db, "queue.task.dispatched", taskId)).toEqual([]);
    } finally {
      await blind.stop();
      await own.close();
    }
  }, 60_000);
});

describe("派不成怎么办（Q-21）", () => {
  it("助手用不了 → 过了就绪窗 → 过了就绪窗：三次各是一次真尝试，第三次之后置失败（事件 queue.task.failed），沙盒数仍是 1；点重试后下一拍在跑，用的是新的沙盒", async () => {
    const own = await createTestDatabase();
    const root = await roots.fresh();
    const launchCalls: string[] = [];
    let stops = 0;
    try {
      // 第 1 次尝试卡在建沙盒：配置里的第一个助手不可用，启动器一次没调、沙盒没建。
      const launched: Array<NodeJS.ProcessEnv> = [];
      const blind = await stageQueue(own.db, root, {
        apiBase: bridge.base,
        assistants: [...TEST_ASSISTANTS.filter((one) => one.id === "missing"), ...taskAssistants()],
        sessions: { launcher: capturingLauncher(launched) },
      });
      const p = await newProject(blind.h, "q21");
      const text = "FAKE_ASK 会三次派不成";
      const taskId = enqueuedId(await enqueue(blind.app.app, p.cookie, p.projectId, { text }));
      await blind.fire();
      let row = await taskRow(own.db, taskId);
      expect(row).toMatchObject({
        status: "queued",
        dispatch_failures: 1,
        sandbox_id: null,
        dispatch_started_at: null,
      });
      expect(row?.reason).toContain("用不了");
      expect(launched).toHaveLength(0);
      await blind.stop();

      // 第 2 次尝试走到发话、等就绪：换回可用的，启动器换成永不就绪的桩（请它退出就退）。
      const stuck = await stageQueue(own.db, root, {
        apiBase: bridge.base,
        sessions: { launcher: stuckLauncher(launchCalls) },
        tuning: { readyWaitMs: 300, readyPollMs: 50 },
        wrapSessions: (real) => ({
          ...real,
          async stopSession(...args: Parameters<QueueSessions["stopSession"]>) {
            stops += 1;
            return real.stopSession(...args);
          },
        }),
      });
      await stuck.fire();
      row = await taskRow(own.db, taskId);
      expect(row?.status).toBe("queued");
      expect(row?.reason).toBe("等代理就绪");
      expect(row?.sandbox_id).not.toBeNull();
      expect(await activeSandboxes(own.db, p.projectId)).toBe(1);
      const oldSandbox = row?.sandbox_id ?? "";
      const sessionId = (await sandboxRowOf(own.db, oldSandbox))?.session_id ?? "";
      // 这一次尝试真动了手：拉起过一次，说明发了一遍。
      expect(launchCalls).toHaveLength(1);
      expect(
        (await entryRows(own.db, sessionId)).filter(
          (entry) => entry.kind === "user" && entry.text === dispatchText(text),
        ),
      ).toHaveLength(1);
      // 第 2 次尝试到期：拨过 60 秒再看，记一次没派成。
      stuck.clock.tick(66_000);
      await stuck.tick();
      const expired = await taskRow(own.db, taskId);
      expect(expired).toMatchObject({
        status: "queued",
        dispatch_failures: 2,
        sandbox_id: oldSandbox,
      });
      expect(expired?.reason).toContain("没有就绪");
      expect(launchCalls, "到期的那一拍只记账，不动进程").toHaveLength(1);
      // 第 3 次尝试是真的重试：卡在启动中的会话先被强停，说明再发一遍，启动器又拉了一次。
      await stuck.tick();
      expect(stops, "重发之前先强停卡在启动中的会话").toBe(1);
      expect(launchCalls, "重试的那一拍启动器又被调了一次").toHaveLength(2);
      expect(expired?.dispatch_started_at, "记失败时在途标记一起清掉").toBeNull();
      row = await taskRow(own.db, taskId);
      expect(row).toMatchObject({
        status: "queued",
        reason: "等代理就绪",
        dispatch_failures: 2,
        sandbox_id: oldSandbox,
      });
      expect(
        (await entryRows(own.db, sessionId)).filter(
          (entry) => entry.kind === "user" && entry.text === dispatchText(text),
        ),
      ).toHaveLength(2);
      // 第 3 次尝试也到期：满 3 次，置失败。
      stuck.clock.tick(66_000);
      await stuck.tick();
      row = await taskRow(own.db, taskId);
      expect(row).toMatchObject({
        status: "failed",
        dispatch_failures: 3,
        sandbox_id: oldSandbox,
      });
      expect(row?.reason).toBe("连续 3 次没有派成：代理 60 秒内没有就绪");
      expect((await queueEvents(own.db, "queue.task.failed", taskId))[0]?.payload).toMatchObject({
        cause: "dispatch",
      });
      expect(await activeSandboxes(own.db, p.projectId)).toBe(1);
      await stuck.stop();

      // 点重试：回到排队、尝试次数 2；换成正常的，下一拍派出（拍内没等到代理就绪的，之后各拍才置在跑），用的是新的沙盒；旧的那个零提交又干净，按 Q-35 被队列废弃。
      const sane = await stageQueue(own.db, root, { apiBase: bridge.base });
      const retried = await act(sane.app.app, p.cookie, p.projectId, taskId, "retry");
      expect(retried.status).toBe(200);
      expect(retried.body).toMatchObject({ task: { status: "queued", attempt: 2, sandboxId: "" } });
      await sane.fire();
      row = await waitTaskRunning(sane, taskId);
      expect(row?.status, dumpWarnings(sane.app)).toBe("running");
      expect(row?.attempt).toBe(2);
      expect(row?.sandbox_id).not.toBeNull();
      expect(row?.sandbox_id).not.toBe(oldSandbox);
      expect(
        (await queueEvents(own.db, "queue.task.dispatched", taskId)).at(-1)?.payload,
      ).toMatchObject({ attempt: 2 });
      const old = await own.db.execute(
        sql`select discarded_at from sandboxes where id = ${oldSandbox}`,
      );
      expect((old.rows as Array<{ discarded_at: string | null }>)[0]?.discarded_at).not.toBeNull();
      await sane.stop();
    } finally {
      await own.close();
    }
  }, 180_000);

  it("过了就绪窗还卡在启动中：记一次「代理 60 秒内没有就绪」、在途标记清掉；下一拍先强停它、再把说明发第二遍，启动器又拉了一次", async () => {
    const launches: string[] = [];
    let stops = 0;
    const stuck = await stageQueue(database.db, stage.h.root, {
      sessions: { launcher: stuckLauncher(launches) },
      tuning: { readyWaitMs: 300, readyPollMs: 50 },
      wrapSessions: (real) => ({
        ...real,
        async stopSession(...args: Parameters<QueueSessions["stopSession"]>) {
          stops += 1;
          return real.stopSession(...args);
        },
      }),
    });
    try {
      const p = await newProject(stuck.h, "q21window");
      const text = "代理过了 60 秒还没就绪的活";
      const taskId = enqueuedId(await enqueue(stuck.app.app, p.cookie, p.projectId, { text }));
      // 第 1 次尝试：建沙盒、拉起、发话，拍内没等到就绪——留在排队等；说明发了一遍。
      await stuck.tick();
      const waiting = await taskRow(db(), taskId);
      expect(waiting, dumpWarnings(stuck.app)).toMatchObject({
        status: "queued",
        reason: "等代理就绪",
        dispatch_failures: 0,
        dispatch_started_at: expect.any(String),
      });
      const sandboxId = waiting?.sandbox_id ?? "";
      const sessionId = (await sandboxRowOf(db(), sandboxId))?.session_id ?? "";
      const sends = async (): Promise<number> =>
        (await entryRows(db(), sessionId)).filter(
          (entry) => entry.kind === "user" && entry.text === dispatchText(text),
        ).length;
      expect(launches).toHaveLength(1);
      expect(await sends()).toBe(1);
      // 拨过就绪窗再跑一拍：这次尝试到期，记一次没派成；那一拍只记账，不动进程。
      stuck.clock.tick(66_000);
      await stuck.tick();
      const expired = await taskRow(db(), taskId);
      expect(expired).toMatchObject({ status: "queued", dispatch_failures: 1 });
      expect(expired?.reason).toBe("没有派成（第 1 次）：代理 60 秒内没有就绪");
      expect(stops).toBe(0);
      expect(launches).toHaveLength(1);
      // 下一拍：会话还卡在启动中——先强停它，再重发；发消息把会话重新拉起来。
      await stuck.tick();
      expect(stops, "重发之前先强停卡在启动中的会话").toBe(1);
      expect(launches, "重发时启动器又被调了一次").toHaveLength(2);
      expect(await sends(), "说明发了第二遍").toBe(2);
      expect(expired?.dispatch_started_at, "记失败时在途标记一起清掉").toBeNull();
      expect(await taskRow(db(), taskId)).toMatchObject({
        status: "queued",
        reason: "等代理就绪",
        dispatch_failures: 1,
        dispatch_started_at: expect.any(String),
        sandbox_id: sandboxId,
      });
      // 新的一次尝试还在途：再跑一拍只读快照，不再强停、不再重发。
      await stuck.tick();
      expect(stops).toBe(1);
      expect(launches).toHaveLength(2);
      expect(await sends()).toBe(2);
      // 收尾：取消（停会话走的是同一个桩，当场报退出），下一拍处置它零提交的沙盒。
      expect((await act(stuck.app.app, p.cookie, p.projectId, taskId, "cancel")).status).toBe(200);
      await stuck.tick();
      expect(await activeSandboxes(db(), p.projectId)).toBe(0);
    } finally {
      await stuck.stop();
    }
  }, 120_000);
});
