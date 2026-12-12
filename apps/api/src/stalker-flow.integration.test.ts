import type { DatabaseHandle } from "@nexus/db";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { shutdownApp } from "./shutdown.ts";
import { call, clock, createTestDatabase } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";
import {
  clearWave3Tables,
  emitQueuedSandboxBlocked,
  mountWave3Face,
  seedWave3Actors,
  withThreeWave3Faces,
} from "./testing/wave3-stage.ts";

/**
 * Stalker 在途任务球权计分牌、8×8 矩阵守卫、死线吹哨人、马尔可夫指标与 Hall 三面挂载集成测试
 * （2026-12-10 T-0120，设计 3A §3 & 设计 3B §2）。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
}, 30_000);

afterAll(async () => {
  await roots.removeAll();
  await database.close();
});

beforeEach(async () => {
  await clearWave3Tables(database);
});

describe("部署面边界、退役路径 404 与 Hall 三面挂载", () => {
  it("prod 面屏蔽全部 /api/v1/stalker/* 且零后台定时器；Hall 在 all/dev/prod 常挂；POST /api/letters 与 /api/receipt 恒回 404", async () => {
    const root = await roots.fresh();
    await withThreeWave3Faces(
      database.db,
      root,
      "iso-chief",
      async ({ allM, devM, prodM, cookie }) => {
        expect(prodM.timers.pendingCount()).toBe(0);

        for (const [label, m] of [
          ["all", allM],
          ["dev", devM],
          ["prod", prodM],
        ] as const) {
          const hallRes = await call(m.composed.app, "/api/v1/hall/status", { cookie });
          expect(hallRes.status, `hall on ${label}`).toBe(200);
          expect(hallRes.body).toEqual({
            status: "placeholder",
            enabled: false,
            summary: "名人堂模块处于规划占位阶段，暂未开放提名与投票。",
          });

          for (const retired of ["/api/letters", "/api/receipt"]) {
            const r = await call(m.composed.app, retired, {
              method: "POST",
              cookie,
              body: { status: "done", report: "retired" },
            });
            expect(r.status, `${label} ${retired}`).toBe(404);
            expect(r.error?.code).toBe("not_found");
          }
        }

        expect((await call(allM.composed.app, "/api/v1/stalker/my-ball", { cookie })).status).toBe(
          200,
        );
        expect((await call(devM.composed.app, "/api/v1/stalker/my-ball", { cookie })).status).toBe(
          200,
        );

        for (const [method, path] of [
          ["GET", "/api/v1/stalker/my-ball"],
          ["GET", "/api/v1/stalker/overdue"],
          ["GET", "/api/v1/stalker/metrics"],
          ["GET", "/api/v1/stalker/items"],
          ["GET", `/api/v1/stalker/items/${randomUUID()}`],
          ["POST", "/api/v1/stalker/steps"],
          ["POST", `/api/v1/stalker/items/${randomUUID()}/subitems`],
        ] as const) {
          const body = {
            correlationKey: "k",
            toState: "opinion",
            direction: "peer",
            summary: "s",
            idempotencyKey: "ik",
          };
          const res = await call(prodM.composed.app, path, {
            method,
            cookie,
            ...(method === "POST" ? { body } : {}),
          });
          expect(res.status, `prod ${method} ${path}`).toBe(404);
          expect(res.error?.code).toBe("not_found");
        }
      },
    );
  });
});

describe("两级管理员球权流转、8×8 矩阵守卫过闸、死线吹哨与吸收马尔可夫指标", () => {
  it("覆盖意见→队列→沙盒→回执→Kuma 恢复全链路归并、409 矩阵守卫、403 editor 权限、clock 超期吹哨与马尔可夫指标", async () => {
    const root = await roots.fresh();
    const clk = clock(new Date("2026-12-10T10:00:00.000Z"));
    const mounted = await mountWave3Face(database.db, "all", root, { time: clk });
    const { app, eventLog, stalker } = mounted.composed;

    try {
      const { chiefCookie, aliceCookie, bobCookie, eveCookie, proj } = await seedWave3Actors(
        database.db,
        app,
        root,
        { prefix: "stk", slug: "stk-crm", grantEveViewer: true },
      );

      // 1. 意见创建 → 追问：球在 system_admin 与 submitter 之间精确切换
      const fbCreated = await call(app, "/api/v1/feedback", {
        method: "POST",
        cookie: eveCookie,
        body: { projectId: proj.id, type: "bug", text: "订单导出按钮无响应" },
      });
      expect(fbCreated.status).toBe(201);
      const fbId = (fbCreated.body as { item: { id: string } }).item.id;

      const chiefBall1 = await call(app, "/api/v1/stalker/my-ball", { cookie: chiefCookie });
      expect(
        (chiefBall1.body as { items: Array<{ matrixState: string }> }).items.some(
          (i) => i.matrixState === "opinion",
        ),
      ).toBe(true);

      await call(app, `/api/v1/feedback/${fbId}/question`, {
        method: "POST",
        cookie: chiefCookie,
        body: { text: "请补充浏览器控制台截图" },
      });
      const eveBall = await call(app, "/api/v1/stalker/my-ball", { cookie: eveCookie });
      expect(
        (eveBall.body as { items: Array<{ matrixState: string; ballKind: string }> }).items[0],
      ).toMatchObject({ matrixState: "query", ballKind: "submitter" });

      // 连续第 2、3 次追问触发 queryStreak >= 2，经 Qu -> Op -> Dr 合法两步升格回系统管理员
      for (let q = 2; q <= 3; q++) {
        await eventLog.emit({
          type: "feedback.item.questioned",
          source: "feedback",
          subject: fbId,
          payload: { itemId: fbId, projectId: proj.id },
          occurredAt: clk.now().toISOString(),
        });
      }
      const escalated = (
        (await call(app, `/api/v1/stalker/items?projectId=${proj.id}`, { cookie: aliceCookie }))
          .body as {
          items: Array<{ feedbackItemId: string | null; matrixState: string; ballKind: string }>;
        }
      ).items.find((i) => i.feedbackItemId === fbId);
      expect(escalated).toMatchObject({ matrixState: "directive", ballKind: "system_admin" });

      // 非管理员省略 projectId 建步进回 403；传 idempotencyKey = "ev:1" 不会跨项命中已有自动投射步进
      const noProjStep = await call(app, "/api/v1/stalker/steps", {
        method: "POST",
        cookie: bobCookie,
        body: {
          correlationKey: "custom:no-proj",
          toState: "opinion",
          direction: "peer",
          summary: "s",
          idempotencyKey: "np-1",
        },
      });
      expect(noProjStep.status).toBe(403);
      expect(noProjStep.error?.code).toBe("stalker_forbidden");

      const evKeyProbe = await call(app, "/api/v1/stalker/steps", {
        method: "POST",
        cookie: bobCookie,
        body: {
          correlationKey: "custom:ev-isolated",
          projectId: proj.id,
          toState: "opinion",
          direction: "peer",
          summary: "隔离校验",
          idempotencyKey: "ev:1",
        },
      });
      expect(evKeyProbe.status).toBe(201);
      expect(evKeyProbe.body).toMatchObject({
        deduplicated: false,
        item: { correlationKey: "custom:ev-isolated" },
      });

      // 2. 队列→沙盒→blocked(asks) 回执：按 sandbox_task_tag 归并同项，球切工程管理员 alice
      const nowIso = clk.now().toISOString();
      await emitQueuedSandboxBlocked(eventLog, proj.id, nowIso);

      const aliceBall = await call(app, `/api/v1/stalker/my-ball?projectId=${proj.id}`, {
        cookie: aliceCookie,
      });
      expect(aliceBall.status).toBe(200);
      expect(
        (aliceBall.body as { items: Array<{ matrixState: string; ballKind: string }> }).items[0],
      ).toMatchObject({ matrixState: "request", ballKind: "project_admin" });

      // viewer 用户 eve 无研发编辑权，查询工程追溯列表回 404
      expect(
        (await call(app, `/api/v1/stalker/items?projectId=${proj.id}`, { cookie: eveCookie }))
          .status,
      ).toBe(404);

      // 3. Kuma 掉线在 Pl 执行态收到恢复信号 → 自动经 Pl -> Rp -> Dc 两步过闸结案
      const kumaKey = "kuma:service:prod-node:stk-crm";
      const kumaBase = {
        caseId: randomUUID(),
        caseKey: kumaKey,
        correlationKey: kumaKey,
        source: "kuma-bridge",
        projectId: proj.id,
        projectSlug: "stk-crm",
        hostNode: "prod-node",
        causalHop: 0,
        redacted: false,
      };
      await eventLog.emit({
        type: "literature.telemetry.ingested",
        source: "literature",
        payload: {
          ...kumaBase,
          entryId: 1,
          externalId: "kd-1",
          kind: "kuma.service.down",
          severity: "critical",
          title: "服务探测掉线",
          summary: "连续两次无响应",
        },
        occurredAt: nowIso,
      });
      await stalker.service.syncNow();
      await mounted.composed.cybernetics.service.syncNow();
      await stalker.service.syncNow();
      const stepToPledge = await call(app, "/api/v1/stalker/steps", {
        method: "POST",
        cookie: aliceCookie,
        body: {
          correlationKey: kumaKey,
          projectId: proj.id,
          toState: "pledge",
          direction: "up",
          deadlineAt: new Date(clk.now().getTime() + 1_800_000).toISOString(),
          summary: "排障沙盒启动立约",
          idempotencyKey: "kuma-pledge-1",
        },
      });
      expect(stepToPledge.status).toBe(201);
      const kumaItemId = (stepToPledge.body as { item: { id: string } }).item.id;

      // 违反 A[Pl,Dc]=0 自判完结回 409 并携带 expectedNext
      const illegalPlDc = await call(app, "/api/v1/stalker/steps", {
        method: "POST",
        cookie: aliceCookie,
        body: {
          correlationKey: kumaKey,
          projectId: proj.id,
          toState: "declare",
          direction: "down",
          summary: "试图跳过汇报自判宣告",
          idempotencyKey: "illegal-pl-dc",
        },
      });
      expect(illegalPlDc.status).toBe(409);
      expect(illegalPlDc.error?.code).toBe("stalker_illegal_transition");
      expect(illegalPlDc.error?.details?.expectedNext).toEqual([
        "query",
        "request",
        "directive",
        "report",
      ]);

      await eventLog.emit({
        type: "literature.telemetry.ingested",
        source: "literature",
        payload: {
          ...kumaBase,
          entryId: 2,
          externalId: "kr-1",
          kind: "kuma.service.recovered",
          severity: "info",
          title: "服务探测恢复绿灯",
          summary: "持续 90 秒后恢复",
        },
        occurredAt: nowIso,
      });
      await stalker.service.syncNow();
      const kumaClosed = await call(app, `/api/v1/stalker/items/${kumaItemId}`, {
        cookie: aliceCookie,
      });
      expect(
        (kumaClosed.body as { steps: Array<{ toState: string }> }).steps.map((s) => s.toState),
      ).toEqual(["opinion", "directive", "pledge", "report", "declare"]);

      // 4. 死线吹哨 + 普通 editor 403 + 救援后 breachedAt 永久锁死 + 吸收马尔可夫指标
      const shortCreated = await call(app, "/api/v1/stalker/steps", {
        method: "POST",
        cookie: bobCookie,
        body: {
          correlationKey: "custom:short-deadline",
          title: "短死线施工承诺",
          projectId: proj.id,
          toState: "pledge",
          direction: "up",
          deadlineAt: new Date(clk.now().getTime() + 30_000).toISOString(),
          summary: "30 秒死线承诺",
          idempotencyKey: "short-dl-1",
        },
      });
      const shortId = (shortCreated.body as { item: { id: string } }).item.id;

      clk.tick(60_000);
      await stalker.service.scanOverdueNow();

      const overdueRes = await call(app, `/api/v1/stalker/overdue?projectId=${proj.id}`, {
        cookie: aliceCookie,
      });
      const breachedItem = (
        overdueRes.body as { items: Array<{ id: string; breachedAt: string | null }> }
      ).items.find((i) => i.id === shortId);
      expect(breachedItem?.breachedAt).toBeTruthy();

      expect(
        (await database.db.execute(sql`select 1 from events where type = 'stalker.item.overdue'`))
          .rows.length,
      ).toBeGreaterThanOrEqual(1);

      const bobForbid = await call(app, "/api/v1/stalker/steps", {
        method: "POST",
        cookie: bobCookie,
        body: {
          correlationKey: "custom:short-deadline",
          projectId: proj.id,
          toState: "declare",
          direction: "down",
          summary: "协作者试图越权收口",
          idempotencyKey: "bob-forbid-1",
        },
      });
      expect(bobForbid.status).toBe(403);
      expect(bobForbid.error?.code).toBe("stalker_forbidden");

      const aliceRescue = await call(app, "/api/v1/stalker/steps", {
        method: "POST",
        cookie: aliceCookie,
        body: {
          correlationKey: "custom:short-deadline",
          projectId: proj.id,
          toState: "declare",
          direction: "down",
          resolution: "completed",
          summary: "工程管理员核验救援收口",
          idempotencyKey: "alice-rescue-1",
        },
      });
      expect(aliceRescue.status).toBe(201);
      expect((aliceRescue.body as { item: { breachedAt: string | null } }).item.breachedAt).toBe(
        breachedItem!.breachedAt,
      );

      const metricsRes = await call(app, `/api/v1/stalker/metrics?projectId=${proj.id}`, {
        cookie: aliceCookie,
      });
      expect(metricsRes.status).toBe(200);
      const metricsBody = metricsRes.body as {
        metrics: { computable: boolean; sampleSize: number };
        unacceptedTimeoutCount: number;
        pledgeBreachCount: number;
      };
      expect(metricsBody.metrics).toMatchObject({ computable: true });
      // 2026-12-12 T-0135：30 秒承诺超期 → 立约后违约，计入顶层 pledgeBreachCount
      expect(metricsBody.pledgeBreachCount).toBeGreaterThanOrEqual(1);
      expect((aliceRescue.body as { item: { breachKind: string | null } }).item.breachKind).toBe(
        "pledge_breach",
      );
    } finally {
      await shutdownApp(mounted.composed, { close: async () => undefined });
    }
  });
});
