import { startFakeUpstream } from "@nexus/ai-gateway";
import type { DatabaseHandle } from "@nexus/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DEFAULT_KEY_VAR,
  GW,
  callAdmin,
  gatewayEvents,
  stageAiGateway,
  type AiGatewayStage,
} from "./testing/ai-gateway-stage.ts";
import { createTestDatabase } from "./testing/kit.ts";

/**
 * 后台异步健康巡检：零请求路径阻塞、去重定时、红黄绿语义与健康跃迁事件集成验收（GW-41..GW-44，2026-12-06）。
 */

let database: DatabaseHandle;
let stage: AiGatewayStage;

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageAiGateway(database.db);
}, 30_000);

afterAll(async () => {
  await stage.stop();
  await database.close();
});

describe("后台异步健康巡检与跃迁事件（GW-41..GW-44）", () => {
  it("GET /health 零上游请求；双路由同供应商去重只探 1 次；拨表 60s 再探 1 次；跃迁不刷屏；停用清定时器复位", async () => {
    const p1Res = await callAdmin(stage, GW.providers, {
      method: "POST",
      body: { slug: "hp1", name: "上游1", baseUrl: stage.fake.url, apiKeyEnvVar: DEFAULT_KEY_VAR },
    });
    const p1Id = (p1Res.body as { provider: { id: string } }).provider.id;
    await callAdmin(stage, GW.route("text"), {
      method: "PUT",
      body: { model: "m1", providerId: p1Id },
    });
    await callAdmin(stage, GW.route("vision"), {
      method: "PUT",
      body: { model: "m2", providerId: p1Id },
    });

    // 停用态健康为 disabled
    expect((await callAdmin(stage, GW.health)).body).toMatchObject({
      health: { enabled: false, overall: "disabled", probes: [] },
    });

    // 启用网关唤醒首轮：两个路由指向同一家供应商 -> 去重仅发 1 探（GW-42）
    const callsBeforeEnable = stage.fake.modelsCalls();
    await callAdmin(stage, GW.config, {
      method: "PATCH",
      body: { enabled: true, defaultProviderId: p1Id },
    });
    await stage.app.aiGateway.service.whenIdle();
    expect(stage.fake.modelsCalls() - callsBeforeEnable).toBe(1);

    // GW-41：连续读 GET /health 5 次，假上游探活计数增量为 0
    for (let i = 0; i < 5; i += 1) {
      const h = await callAdmin(stage, GW.health);
      expect(h.status).toBe(200);
      expect(h.body).toMatchObject({
        health: { enabled: true, overall: "healthy", totalProviders: 1, okProviders: 1 },
      });
    }
    expect(stage.fake.modelsCalls() - callsBeforeEnable).toBe(1);

    // 首轮仅建立基线，不发跃迁事件（GW-44）
    expect(await gatewayEvents(stage.db, "ai-gateway.health.changed")).toHaveLength(0);

    // 拨表 60 秒再探 1 次，状态未变仍 0 条跃迁事件
    await stage.advance(60_000);
    expect(stage.fake.modelsCalls() - callsBeforeEnable).toBe(2);
    expect(await gatewayEvents(stage.db, "ai-gateway.health.changed")).toHaveLength(0);

    // 假上游切 401 -> 下一轮变为 down（带 httpStatus=401）并发 1 条 healthy -> down
    stage.fake.setModels({ status: 401 });
    await stage.advance(60_000);
    const hDown = (await callAdmin(stage, GW.health)).body as {
      health: { overall: string; probes: Array<{ status: string; httpStatus: number | null }> };
    };
    expect(hDown.health.overall).toBe("down");
    expect(hDown.health.probes[0]).toMatchObject({ status: "down", httpStatus: 401 });

    // 连续故障 3 轮仍只有 1 条跃迁事件
    await stage.advance(60_000);
    await stage.advance(60_000);
    await stage.advance(60_000);
    const after3Down = await gatewayEvents(stage.db, "ai-gateway.health.changed");
    expect(after3Down).toHaveLength(1);
    expect(after3Down[0]?.payload).toEqual({
      from: "healthy",
      to: "down",
      okProviders: 0,
      totalProviders: 1,
    });

    // 假上游切 404（上游无 /models 但网络可达 -> up / healthy），发第 2 条 down -> healthy（GW-43、GW-44）
    stage.fake.setModels({ status: 404 });
    await stage.advance(60_000);
    const h404 = (await callAdmin(stage, GW.health)).body as {
      health: {
        overall: string;
        probes: Array<{ status: string; httpStatus: number | null; reason: string }>;
      };
    };
    expect(h404.health.overall).toBe("healthy");
    expect(h404.health.probes[0]).toMatchObject({ status: "up", httpStatus: 404 });
    const afterRecover = await gatewayEvents(stage.db, "ai-gateway.health.changed");
    expect(afterRecover).toHaveLength(2);
    expect(afterRecover[1]?.payload).toEqual({
      from: "down",
      to: "healthy",
      okProviders: 1,
      totalProviders: 1,
    });

    // 加第二家不可达供应商 -> degraded；加第三家缺少环境变量 -> unconfigured（不发网络请求）
    const fake2 = await startFakeUpstream();
    const deadUrl = fake2.url;
    await fake2.close();
    const pDeadRes = await callAdmin(stage, GW.providers, {
      method: "POST",
      body: { slug: "hp-dead", name: "死上游", baseUrl: deadUrl, apiKeyEnvVar: "" },
    });
    const pDeadId = (pDeadRes.body as { provider: { id: string } }).provider.id;
    await callAdmin(stage, GW.route("ocr"), {
      method: "PUT",
      body: { model: "m-ocr", providerId: pDeadId },
    });
    await stage.app.aiGateway.service.whenIdle();
    expect((await callAdmin(stage, GW.health)).body).toMatchObject({
      health: { overall: "degraded", totalProviders: 2, okProviders: 1 },
    });

    const pUnsetRes = await callAdmin(stage, GW.providers, {
      method: "POST",
      body: {
        slug: "hp-unset",
        name: "缺凭据",
        baseUrl: stage.fake.url,
        apiKeyEnvVar: "AI_GATEWAY_KEY_MISSING",
      },
    });
    const pUnsetId = (pUnsetRes.body as { provider: { id: string } }).provider.id;
    await callAdmin(stage, GW.route("embedding"), {
      method: "PUT",
      body: { model: "m-emb", providerId: pUnsetId },
    });
    await stage.app.aiGateway.service.whenIdle();
    const hMixed = (await callAdmin(stage, GW.health)).body as {
      health: { overall: string; probes: Array<{ slug: string; status: string }> };
    };
    expect(hMixed.health.overall).toBe("degraded");
    expect(hMixed.health.probes.find((p) => p.slug === "hp-unset")?.status).toBe("unconfigured");

    // 停用网关后巡检定时器清空，旧快照复位为 disabled（GW-42）
    await callAdmin(stage, GW.config, { method: "PATCH", body: { enabled: false } });
    await stage.app.aiGateway.service.whenIdle();
    expect((await callAdmin(stage, GW.health)).body).toMatchObject({
      health: { enabled: false, overall: "disabled", probes: [] },
    });
    // 只有留存清扫 1 只定时器仍在挂，巡检定时器已清
    expect(stage.timers.pendingCount()).toBe(1);
  });
});
