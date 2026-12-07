import type { DatabaseHandle } from "@nexus/db";
import { sql } from "drizzle-orm";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeApp } from "./compose.ts";
import { shutdownApp } from "./shutdown.ts";
import {
  GW,
  callRelayRaw,
  gatewayEvents,
  setupReadyGateway,
  stageAiGateway,
  usageTableRows,
  type AiGatewayStage,
} from "./testing/ai-gateway-stage.ts";
import { call, clock, createTestDatabase, memoryLog } from "./testing/kit.ts";
import { signIn } from "./testing/projects.ts";
import { queueTimers } from "./testing/queue-stage.ts";

/**
 * 平台关停干净收场（在途探活 + 在途 SSE 流 2 秒内落定且定时器清零）与每日留存清扫集成验收（GW-45、GW-50，2026-12-06）。
 */

let database: DatabaseHandle;

beforeAll(async () => {
  database = await createTestDatabase();
}, 30_000);

afterAll(async () => {
  await database.close();
});

describe("关停收场与定时留存清扫（GW-45、GW-50）", () => {
  it("在途挂起探活 + 在途 SSE 流期间调 shutdown()：2 秒内落定且 timers.pendingCount() === 0", async () => {
    const stage: AiGatewayStage = await stageAiGateway(database.db, {
      fake: { mode: { kind: "manual_sse" } },
    });
    const { token } = await setupReadyGateway(stage);

    // 1. 起一路在途 SSE 流保持打开
    const streamPromise = stage.fake.nextStream();
    const resPromise = callRelayRaw(stage, GW.chatCompletions, {
      token,
      body: { model: "text", stream: true, messages: [{ role: "user", content: "hang-sse" }] },
    });
    const upstream = await streamPromise;
    upstream.push('data: {"choices":[{"delta":{"content":"open"}}]}\n\n');
    const res = await resPromise;
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    await reader.read();

    // 2. 同时让探活挂起并启动一轮巡检
    stage.fake.setModels({ hang: true });
    const probeRound = stage.app.aiGateway.service.runRound();
    await new Promise((r) => setTimeout(r, 30));

    // 3. 调用关停：必须在 2 秒内完成，且假定时器队列彻底归零
    const started = performance.now();
    await stage.app.aiGateway.service.shutdown();
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(2_000);
    expect(stage.timers.pendingCount()).toBe(0);

    // 关停后新中继立回 503 ai_gateway_disabled
    const afterStop = await callRelayRaw(stage, GW.chatCompletions, {
      token,
      body: { model: "text", messages: [] },
    });
    expect(afterStop.status).toBe(503);
    expect(((await afterStop.json()) as { error: { code: string } }).error.code).toBe(
      "ai_gateway_disabled",
    );

    await probeRound.catch(() => undefined);
    await reader.cancel().catch(() => undefined);
    stage.fake.releaseHanging();
    await stage.stop();
  });

  it("留存清扫定时器拨表后删除超过 retentionDays 的旧明细，保留新明细与全部事件日志（GW-50）", async () => {
    const stage: AiGatewayStage = await stageAiGateway(database.db, {
      limits: { usageRetentionDays: 90 },
      aiGateway: { tuning: { sweepBatchSize: 2 } },
    });
    try {
      const { token } = await setupReadyGateway(stage);

      // 第 0 天跑 3 次调用
      for (let i = 0; i < 3; i += 1) {
        const r = await callRelayRaw(stage, GW.chatCompletions, {
          token,
          body: { model: "text", messages: [{ role: "user", content: `old-${String(i)}` }] },
        });
        expect(r.status).toBe(200);
        await r.text();
      }
      const eventsBefore = (await gatewayEvents(stage.db, "ai-gateway.relay.completed")).length;
      expect(eventsBefore).toBe(3);

      // 把这 3 条的 occurred_at 拨回 95 天前，另在第 0 天再写 1 条新记录
      const oldAt = new Date(stage.clock.now().getTime() - 95 * 86_400_000);
      await stage.db.execute(sql`update ai_gateway_usage_records set occurred_at = ${oldAt}`);

      const rNew = await callRelayRaw(stage, GW.chatCompletions, {
        token,
        body: { model: "text", messages: [{ role: "user", content: "fresh" }] },
      });
      expect(rNew.status).toBe(200);
      await rNew.text();
      expect(await usageTableRows(stage.db)).toHaveLength(4);

      // 拨表 24 小时触发留存清扫定时器（分批每批 2 行删光 3 条过期记录，保留 1 条新记录）
      await stage.advance(24 * 60 * 60 * 1000);
      const remaining = await usageTableRows(stage.db);
      expect(remaining).toHaveLength(1);
      // 事件日志不受清扫影响（4 条全部仍在）
      expect(await gatewayEvents(stage.db, "ai-gateway.relay.completed")).toHaveLength(4);
    } finally {
      await stage.stop();
    }
  });

  it("NEXUS_FACE_MODE=prod 生产面正常挂载 AI 网关全部路由、中继守卫与后台定时器，并随 shutdownApp 清零", async () => {
    const own = await createTestDatabase();
    const time = clock();
    const timers = queueTimers(time);
    const tmp = join(tmpdir(), `nexus-ai-gw-prod-${String(process.pid)}-${String(Date.now())}`);
    let closed = false;
    const composed = await composeApp({
      db: own.db,
      log: memoryLog().log,
      version: "9.9.9",
      runtime: "vtest",
      passwordMinLength: 8,
      now: time.now,
      projectsRoot: join(tmp, "projects"),
      dataDir: join(tmp, "data"),
      projectDocsRoot: join(tmp, "docs"),
      faceMode: "prod",
      aiGateway: { timers, env: () => undefined },
    });
    try {
      // 生产面启动后留存清扫定时器即已挂起，且巡检器正常工作
      expect(timers.pendingCount()).toBeGreaterThanOrEqual(1);

      // 1. 应用侧路由在 prod 面由 aiGatewayRelayGuard 守卫，无 Bearer 令牌立回 401
      const unauthCaps = await call(composed.app, GW.capabilities);
      expect(unauthCaps.status).toBe(401);
      expect(unauthCaps.error?.code).toBe("ai_gateway_token_invalid");

      // 2. 管理面路由在 prod 面正常挂载，管理员可读取配置并签发应用令牌
      const admin = await signIn(own.db, composed.app, "prod-gw-admin", true);
      const cfg = await call(composed.app, GW.config, { cookie: admin.cookie });
      expect(cfg.status).toBe(200);
      const created = await call(composed.app, GW.apps, {
        method: "POST",
        cookie: admin.cookie,
        body: { appSlug: "prod-app", displayName: "Prod App" },
      });
      expect(created.status).toBe(201);
      const token = (created.body as { token: string }).token;

      // 3. 持有效 Bearer 令牌可访问 /capabilities
      const authCaps = await call(composed.app, GW.capabilities, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(authCaps.status).toBe(200);

      // 4. shutdownApp 干净清零 AI 网关定时器
      await shutdownApp(composed, {
        close: async () => {
          await own.close();
          closed = true;
        },
      });
      expect(timers.pendingCount()).toBe(0);
    } finally {
      if (!closed) {
        await composed.aiGateway.service.shutdown();
        await own.close();
      }
    }
  });
});
