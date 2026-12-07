import type { DatabaseHandle } from "@nexus/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  GW,
  callRelayRaw,
  setupReadyGateway,
  stageAiGateway,
  usageTableRows,
  type AiGatewayStage,
} from "./testing/ai-gateway-stage.ts";
import { createTestDatabase } from "./testing/kit.ts";

/**
 * 日配额实时执行（含流式真实 token 记账）与 UTC 跨日零点自动重置集成验收（GW-30，2026-12-06）。
 */

let database: DatabaseHandle;
let stage: AiGatewayStage;

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageAiGateway(database.db, {
    startAt: new Date("2026-12-06T23:55:00.000Z"),
    fake: { mode: { kind: "ok", promptTokens: 60, completionTokens: 40 } },
  });
}, 30_000);

afterAll(async () => {
  await stage.stop();
  await database.close();
});

describe("UTC 日配额实时执行与跨日重置（GW-30）", () => {
  it("配额 100：跑一次消耗 100 token 的流式调用后再发立回 429 且不发上游；跨 UTC 零点后回 200", async () => {
    const { token } = await setupReadyGateway(stage, { quotaDaily: 100 });

    // 第 1 次流式调用：消耗 60 + 40 = 100 token
    const r1 = await callRelayRaw(stage, GW.chatCompletions, {
      token,
      body: { model: "text", stream: true, messages: [{ role: "user", content: "hi" }] },
    });
    expect(r1.status).toBe(200);
    await r1.text();
    const callsAfterFirst = stage.fake.relayCalls();
    expect(callsAfterFirst).toBe(1);

    // 第 2 次调用立回 429 ai_gateway_quota_exceeded，上游调用数与账本行数均不增
    const r2 = await callRelayRaw(stage, GW.chatCompletions, {
      token,
      body: { model: "text", messages: [{ role: "user", content: "again" }] },
    });
    expect(r2.status).toBe(429);
    const body2 = (await r2.json()) as {
      error: { code: string; details: { quotaDaily: number; usedToday: number } };
    };
    expect(body2.error.code).toBe("ai_gateway_quota_exceeded");
    expect(body2.error.details).toEqual({ quotaDaily: 100, usedToday: 100 });
    expect(stage.fake.relayCalls()).toBe(callsAfterFirst);
    expect(await usageTableRows(stage.db)).toHaveLength(1);

    // 把时钟拨到次日 UTC 00:00:01（+5 分 01 秒）后再次调用回 200
    stage.clock.tick(5 * 60 * 1000 + 1000);
    const r3 = await callRelayRaw(stage, GW.chatCompletions, {
      token,
      body: { model: "text", messages: [{ role: "user", content: "next day" }] },
    });
    expect(r3.status).toBe(200);
    await r3.text();
    expect(stage.fake.relayCalls()).toBe(2);
  });
});
