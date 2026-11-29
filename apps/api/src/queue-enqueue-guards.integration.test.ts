import type { DatabaseHandle } from "@nexus/db";
import { createQueueRepo, type QueueRepo } from "@nexus/queue";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  act,
  enqueue,
  enqueuedId,
  queueEvents,
  stageQueue,
  taskCount,
  taskRow,
  type QueueStage,
} from "./testing/queue-stage.ts";
import { createTestDatabase } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";
import { blockingInspection, projectFor } from "./testing/sessions.ts";

/**
 * 入队的两处护栏（2026-11-30 T-0041，审查 D-13、D-14）。行为原先就是对的，缺的是用例：改坏了没人知道。
 * 平台内那扇门过不过检查件（规格 Q-10 后半句）；判重撞上唯一索引之后、读赢家之前它恰好收场了（规格 Q-12）。
 * 入队用的拍由用例决定（假定时器），这里的任务不派发。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let stage: QueueStage;
const db = (): DatabaseHandle["db"] => database.db;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  stage = await stageQueue(database.db, await roots.fresh());
}, 30_000);

afterAll(async () => {
  await stage.stop();
  await roots.removeAll();
  await database.close();
});

async function shutdown(app: QueueStage): Promise<void> {
  await app.app.queue.service.shutdown();
  await app.app.sessions.service.shutdown();
}

describe("平台内那扇门过检查件（Q-10 后半句，审查 D-13）", () => {
  it("带凭据样式的说明：库里是脱敏版、回的命中数对得上；恒拦的桩下回 blocked，任务数、事件数不变", async () => {
    const secret = "别外传 ghp_abcdefghijklmnopqrstuvwxyz012345";
    const p = await projectFor(database.db, stage.app, "guard-internal");
    const own = await stage.app.queue.service.enqueueInternal({
      projectId: p.projectId,
      text: secret,
      priority: "low",
      source: "feedback",
    });
    if (own.kind !== "created") throw new Error(`平台内入队没有成：${own.kind}`);
    expect(own.task.text).toBe("别外传 [REDACTED:github-token]");
    expect(own.hits).toEqual([{ type: "github-token", count: 1 }]);
    expect((await taskRow(db(), own.task.id))?.text).toBe("别外传 [REDACTED:github-token]");
    expect((await act(stage.app.app, p.cookie, p.projectId, own.task.id, "cancel")).status).toBe(
      200,
    );

    const blockedApp = await stageQueue(database.db, await roots.fresh(), {
      sessions: { inspect: blockingInspection },
    });
    try {
      const bp = await projectFor(database.db, blockedApp.app, "guard-blocked");
      const tasksBefore = await taskCount(db());
      const eventsBefore = (await queueEvents(db())).length;
      const reply = await blockedApp.app.queue.service.enqueueInternal({
        projectId: bp.projectId,
        text: "带凭据样式的说明",
        priority: "normal",
        source: "feedback",
      });
      expect(reply).toEqual({ kind: "blocked", hits: [{ type: "everything", count: 1 }] });
      expect(await taskCount(db())).toBe(tasksBefore);
      expect(await queueEvents(db())).toHaveLength(eventsBefore);
    } finally {
      await shutdown(blockedApp);
    }
  }, 60_000);
});

describe("判重的窄窗口（Q-12，审查 D-14）", () => {
  it("撞上唯一索引之后、读赢家之前它恰好收场了（读不到）：把插入再试一回，回 201，不回 500", async () => {
    const real = createQueueRepo();
    let raced = false;
    const repo: QueueRepo = {
      ...real,
      async findOpenByDedupeKey(ex, projectId, dedupeKey) {
        if (!raced) {
          // 第一次读赢家：它在这几毫秒里被人取消了——库里照实改掉，于是读不到。
          raced = true;
          await ex.execute(
            sql`update queue_tasks set status = 'canceled' where project_id = ${projectId} and dedupe_key = ${dedupeKey} and status in ('queued', 'running', 'waiting')`,
          );
          return undefined;
        }
        return real.findOpenByDedupeKey(ex, projectId, dedupeKey);
      },
    };
    const racing = await stageQueue(database.db, await roots.fresh(), { repo });
    try {
      const p = await projectFor(database.db, racing.app, "guard-race");
      const before = await taskCount(db());
      const first = enqueuedId(
        await enqueue(racing.app.app, p.cookie, p.projectId, {
          text: "第一遍",
          dedupeKey: "race-1",
        }),
      );
      const second = await enqueue(racing.app.app, p.cookie, p.projectId, {
        text: "第二遍",
        dedupeKey: "race-1",
      });
      expect(second.status, `第二次入队回了 ${JSON.stringify(second.body)}`).toBe(201);
      const secondId = enqueuedId(second);
      expect(secondId).not.toBe(first);
      expect(await taskCount(db())).toBe(before + 2);
      // 赢家确实收场了（桩改的）；再插进去的是「第二遍」那一条。
      expect(raced).toBe(true);
      expect((await taskRow(db(), first))?.status).toBe("canceled");
      expect((await taskRow(db(), secondId))?.text).toBe("第二遍");
      expect((await act(racing.app.app, p.cookie, p.projectId, secondId, "cancel")).status).toBe(
        200,
      );
    } finally {
      await shutdown(racing);
    }
  }, 60_000);
});
