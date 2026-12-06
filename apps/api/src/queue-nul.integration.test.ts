import type { DatabaseHandle } from "@nexus/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  act,
  enqueue,
  enqueuedId,
  queueEvents,
  stageQueue,
  taskCount,
  type QueueStage,
} from "./testing/queue-stage.ts";
import { createTestDatabase } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";
import { projectFor } from "./testing/sessions.ts";

/**
 * 队列入队拦截 U+0000 空字符（2026-12-06 review-11-feedback D-03）：
 * Postgres 文本列拒收空字符，路由与平台内入队入口都应将其拦成 400 invalid_request / invalid，
 * 而不是流到写库一步炸成 500 internal_error。
 */

interface ValidationDetails {
  issues?: Array<{ path: string; message: string }>;
}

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

describe("队列入队拒绝 U+0000 空字符（review-11-feedback D-03）", () => {
  it("POST /api/v1/projects/:projectId/queue/tasks：text 或 dedupeKey 含空字符回 400 invalid_request，零行写入、零事件", async () => {
    const { cookie, projectId } = await projectFor(database.db, stage.app, "queue-nul-http");
    const tasksBefore = await taskCount(db());
    const eventsBefore = (await queueEvents(db())).length;

    const cases: Array<[string, Record<string, unknown>, string]> = [
      ["text 中间含空字符", { text: "前缀\u0000后缀" }, "text"],
      ["text 只有空字符", { text: "\u0000" }, "text"],
      ["text 空白夹空字符", { text: "  \u0000  " }, "text"],
      ["dedupeKey 中间含空字符", { text: "正常说明", dedupeKey: "k\u00001" }, "dedupeKey"],
      ["dedupeKey 只有空字符", { text: "正常说明", dedupeKey: "\u0000" }, "dedupeKey"],
    ];

    for (const [label, body, expectedPath] of cases) {
      const reply = await enqueue(stage.app.app, cookie, projectId, body);
      expect(reply.status, label).toBe(400);
      expect(reply.error?.code, label).toBe("invalid_request");
      const details = reply.error?.details as ValidationDetails | undefined;
      expect(
        details?.issues?.some(
          (issue) => issue.path === expectedPath && issue.message.includes("空字符"),
        ),
        `${label}: ${JSON.stringify(reply.body)}`,
      ).toBe(true);
    }

    expect(await taskCount(db())).toBe(tasksBefore);
    expect(await queueEvents(db())).toHaveLength(eventsBefore);

    // 对照：不含空字符的正常请求照常 201 入队。
    const clean = await enqueue(stage.app.app, cookie, projectId, {
      text: "不含空字符的正常任务\n第二行",
      dedupeKey: "clean-key-1",
    });
    expect(clean.status).toBe(201);
    const taskId = enqueuedId(clean);
    expect(await taskCount(db())).toBe(tasksBefore + 1);
    expect((await act(stage.app.app, cookie, projectId, taskId, "cancel")).status).toBe(200);
  }, 30_000);

  it("平台内入口 enqueueInternal：text 或 dedupeKey 含空字符回 invalid，不写库不发事件", async () => {
    const { projectId } = await projectFor(database.db, stage.app, "queue-nul-internal");
    const tasksBefore = await taskCount(db());
    const eventsBefore = (await queueEvents(db())).length;

    const badText = await stage.app.queue.service.enqueueInternal({
      projectId,
      text: "a\u0000b",
      priority: "normal",
      source: "feedback",
    });
    expect(badText.kind).toBe("invalid");
    if (badText.kind === "invalid") expect(badText.reason).toContain("空字符");

    const badKey = await stage.app.queue.service.enqueueInternal({
      projectId,
      text: "正常说明",
      priority: "low",
      source: "feedback",
      dedupeKey: "feedback:\u0000",
    });
    expect(badKey.kind).toBe("invalid");
    if (badKey.kind === "invalid") expect(badKey.reason).toContain("空字符");

    expect(await taskCount(db())).toBe(tasksBefore);
    expect(await queueEvents(db())).toHaveLength(eventsBefore);
  }, 30_000);
});
