import type { DatabaseHandle, Db } from "@nexus/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activeSandboxes, waitTaskRunning } from "./testing/queue-dispatch.ts";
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
import { startReceiptBridge, taskAssistants, type ReceiptBridge } from "./testing/queue.ts";
import { projectRoots } from "./testing/projects.ts";
import { createSandbox, discardSandbox, newProject, sandboxOf } from "./testing/sandboxes.ts";
import {
  capturingLauncher,
  hangingLauncher,
  throwingLauncher,
  TEST_ASSISTANTS,
} from "./testing/sessions.ts";

/**
 * 派不成的两种（规格 Q-20、Q-21）：配额满——留在排队、原因写明在等工位、不算失败；
 * 派发的一步没有成——回排队、原因写明哪一步、连续三次置失败，人工重试换新沙盒。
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
  it("助手用不了 → 没就绪 → 没就绪：三次置失败（事件 queue.task.failed），沙盒数仍是 1；点重试后下一拍在跑，用的是新的沙盒", async () => {
    const own = await createTestDatabase();
    const root = await roots.fresh();
    try {
      // 第 1 次：配置里的第一个助手不可用，启动器一次没调。
      const launched: Array<NodeJS.ProcessEnv> = [];
      const blind = await stageQueue(own.db, root, {
        apiBase: bridge.base,
        assistants: [...TEST_ASSISTANTS.filter((one) => one.id === "missing"), ...taskAssistants()],
        sessions: { launcher: capturingLauncher(launched) },
      });
      const p = await newProject(blind.h, "q21");
      const taskId = enqueuedId(
        await enqueue(blind.app.app, p.cookie, p.projectId, { text: "FAKE_ASK 会三次派不成" }),
      );
      await blind.fire();
      let row = await taskRow(own.db, taskId);
      expect(row).toMatchObject({ status: "queued", dispatch_failures: 1 });
      expect(row?.reason).toContain("用不了");
      expect(launched).toHaveLength(0);
      await blind.stop();

      // 第 2、3 次：换回可用的，启动器换成永不就绪的桩；拨过 60 秒再看。
      const stuck = await stageQueue(own.db, root, {
        apiBase: bridge.base,
        sessions: { launcher: hangingLauncher() },
        tuning: { readyWaitMs: 300, readyPollMs: 50 },
      });
      await stuck.fire();
      row = await taskRow(own.db, taskId);
      expect(row?.status).toBe("queued");
      expect(row?.reason).toBe("等代理就绪");
      expect(row?.sandbox_id).not.toBeNull();
      expect(await activeSandboxes(own.db, p.projectId)).toBe(1);
      const oldSandbox = row?.sandbox_id ?? "";
      stuck.clock.tick(66_000);
      await stuck.tick();
      row = await taskRow(own.db, taskId);
      expect(row).toMatchObject({ status: "queued", dispatch_failures: 2, sandbox_id: oldSandbox });
      expect(row?.reason).toContain("没有就绪");
      expect(await activeSandboxes(own.db, p.projectId)).toBe(1);
      stuck.clock.tick(66_000);
      await stuck.tick();
      row = await taskRow(own.db, taskId);
      expect(row).toMatchObject({ status: "failed", dispatch_failures: 3, sandbox_id: oldSandbox });
      expect(row?.reason).toContain("连续 3 次没有派成");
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
});
