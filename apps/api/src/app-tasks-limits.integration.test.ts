import type { DatabaseHandle } from "@nexus/db";
import type { Inspection } from "@nexus/sessions";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { shutdownApp } from "./shutdown.ts";
import {
  boot,
  call,
  clock,
  createTestDatabase,
  loginAs,
  seedUser,
  type TestApp,
} from "./testing/kit.ts";
import { cannedGit, projectRoots, seedProject } from "./testing/projects.ts";
import { queueTimers, taskCount } from "./testing/queue-stage.ts";

/**
 * 托管应用任务投递每分钟/每日两级限频、判重/拦截退还日计数、重启持久与跨窗重置集成测试（AT-14，2026-12-07）。
 */

const PASSWORD = "limits-pw-1";
const TOKENS = "/api/v1/app-tasks/tokens";
const SUBMIT = "/api/v1/app-tasks";

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;

const inspectStub: Inspection = (text) =>
  text.includes("BLOCK_ME")
    ? { text, hits: [{ type: "blocked_test", count: 1 }], verdict: "blocked" }
    : { text, hits: [], verdict: "passed" };

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
}, 30_000);

afterAll(async () => {
  await roots.removeAll();
  await database.close();
});

beforeEach(async () => {
  await database.db.execute(sql`delete from events where source in ('app-tasks', 'queue')`);
  await database.db.execute(sql`delete from queue_tasks`);
  await database.db.execute(sql`delete from app_task_tokens`);
  await database.db.execute(sql`delete from projects`);
  await database.db.execute(sql`delete from identity_sessions`);
  await database.db.execute(sql`delete from identity_users`);
});

describe("每分钟与每日限频、判重/拦截退还日计数、跨窗重置与重启持久（AT-14）", () => {
  it("分钟限 2 立即 429 带 Retry-After 拨表恢复；日限 2 判重/拦截退还、重启保留、跨 UTC 零点重置", async () => {
    const root = await roots.fresh();
    const time = clock(new Date("2026-12-07T23:58:20.000Z"));
    const bootWithClock = async (): Promise<TestApp> =>
      boot({
        db: database.db,
        clock: time,
        projectsRoot: root,
        dataDir: root,
        projects: { git: cannedGit() },
        sessions: { inspect: inspectStub },
        queue: { timers: queueTimers(time) },
      });

    let app = await bootWithClock();
    const post = (secret: string, body: unknown) =>
      call(app.app, SUBMIT, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}` },
        body,
      });

    try {
      const chief = await seedUser(database.db, {
        username: "rl-admin",
        password: PASSWORD,
        isAdmin: true,
      });
      const admin = await loginAs(app.app, "rl-admin", PASSWORD);
      const project = await seedProject(database.db, { slug: "rl-proj", createdById: chief.id });

      // 1) 分钟限 2、日限 100
      const minIssued = await call(app.app, TOKENS, {
        method: "POST",
        cookie: admin.cookie,
        body: { projectId: project.id, name: "min-token", rateLimitPerMinute: 2, dailyLimit: 100 },
      });
      const minSecret = (minIssued.body as { secret: string }).secret;

      expect((await post(minSecret, { text: "m1" })).status).toBe(201);
      expect((await post(minSecret, { text: "m2" })).status).toBe(201);
      const tasksBefore429 = await taskCount(database.db);
      const min429 = await post(minSecret, { text: "m3" });
      expect(min429.status).toBe(429);
      expect(min429.error?.code).toBe("app_tasks_rate_limited");
      expect(min429.headers.get("retry-after")).toBe("40");
      expect(min429.error?.details).toEqual({
        window: "minute",
        limit: 2,
        used: 2,
        retryAfterSeconds: 40,
      });
      expect(await taskCount(database.db)).toBe(tasksBefore429);

      // 拨表 61 秒进入下一 UTC 分钟（23:59:21Z）立即可再投
      time.tick(61_000);
      expect((await post(minSecret, { text: "m4" })).status).toBe(201);

      // 2) 日限 2（分钟限 10）：判重与安检拦截退还日计数但保留分钟计数
      const dayIssued = await call(app.app, TOKENS, {
        method: "POST",
        cookie: admin.cookie,
        body: { projectId: project.id, name: "day-token", rateLimitPerMinute: 10, dailyLimit: 2 },
      });
      const { token: dayMeta, secret: daySecret } = dayIssued.body as {
        token: { id: string };
        secret: string;
      };

      expect((await post(daySecret, { text: "d1", dedupeKey: "k-day-1" })).status).toBe(201);
      expect((await post(daySecret, { text: "d1-dup", dedupeKey: "k-day-1" })).status).toBe(200);
      expect((await post(daySecret, { text: "BLOCK_ME" })).status).toBe(422);

      const midRow = (
        await database.db.execute(
          sql`select minute_count, daily_count from app_task_tokens where id = ${dayMeta.id}`,
        )
      ).rows[0] as { minute_count: number; daily_count: number };
      expect(midRow).toEqual({ minute_count: 3, daily_count: 1 });

      expect((await post(daySecret, { text: "d2" })).status).toBe(201);

      // 重建应用实例（模拟进程重启），当日计数不丢失，第 3 条仍 429
      await shutdownApp(app, { close: async () => undefined });
      app = await bootWithClock();

      const day429 = await post(daySecret, { text: "d3" });
      expect(day429.status).toBe(429);
      expect(day429.error?.code).toBe("app_tasks_rate_limited");
      expect(Number(day429.headers.get("retry-after"))).toBeGreaterThan(0);
      expect(day429.error?.details).toMatchObject({ window: "day", limit: 2, used: 2 });

      // 拨表跨过 UTC 00:00:01（23:59:21Z + 45s = 次日 00:00:06Z）立即可再投
      time.tick(45_000);
      expect((await post(daySecret, { text: "d-next-day" })).status).toBe(201);
    } finally {
      await shutdownApp(app, { close: async () => undefined });
    }
  });

  it("队列入队抛意外异常回 500 时退还当日计数并保留分钟计数；不限令牌持续放行且记录用量", async () => {
    const root = await roots.fresh();
    const time = clock(new Date("2026-12-07T12:00:00.000Z"));
    let shouldThrow = true;
    const app = await boot({
      db: database.db,
      clock: time,
      projectsRoot: root,
      dataDir: root,
      projects: { git: cannedGit() },
      queue: { timers: queueTimers(time) },
      appTasks: {
        enqueueInternal: async (input) => {
          if (shouldThrow) throw new Error("simulated-queue-boom");
          return app.queue.service.enqueueInternal(input);
        },
      },
    });
    try {
      const chief = await seedUser(database.db, {
        username: "rl-err-admin",
        password: PASSWORD,
        isAdmin: true,
      });
      const admin = await loginAs(app.app, "rl-err-admin", PASSWORD);
      const project = await seedProject(database.db, {
        slug: "rl-err-proj",
        createdById: chief.id,
      });

      const issued = await call(app.app, TOKENS, {
        method: "POST",
        cookie: admin.cookie,
        body: {
          projectId: project.id,
          name: "unlimited-tok",
          rateLimitPerMinute: null,
          dailyLimit: null,
        },
      });
      const { token, secret } = issued.body as { token: { id: string }; secret: string };

      const boom = await call(app.app, SUBMIT, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}` },
        body: { text: "trigger-500" },
      });
      expect(boom.status).toBe(500);
      const afterBoom = (
        await database.db.execute(
          sql`select minute_count, daily_count from app_task_tokens where id = ${token.id}`,
        )
      ).rows[0] as { minute_count: number; daily_count: number };
      expect(afterBoom).toEqual({ minute_count: 1, daily_count: 0 });

      shouldThrow = false;
      for (let i = 0; i < 3; i += 1) {
        const ok = await call(app.app, SUBMIT, {
          method: "POST",
          headers: { authorization: `Bearer ${secret}` },
          body: { text: `unlimited-${String(i)}` },
        });
        expect(ok.status).toBe(201);
      }
      const listed = await call(app.app, `${TOKENS}?projectId=${project.id}`, {
        cookie: admin.cookie,
      });
      const meta = (
        listed.body as { tokens: Array<{ usedToday: number; lastUsedAt: string | null }> }
      ).tokens[0];
      expect(meta?.usedToday).toBe(3);
      expect(meta?.lastUsedAt).not.toBeNull();
    } finally {
      await shutdownApp(app, { close: async () => undefined });
    }
  });
});
