import type { DatabaseHandle } from "@nexus/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  GW,
  adminCookie,
  callAdmin,
  callRelayRaw,
  setupReadyGateway,
  stageAiGateway,
  type AiGatewayStage,
} from "./testing/ai-gateway-stage.ts";
import { createTestDatabase } from "./testing/kit.ts";

/**
 * 应用令牌生命周期、轮换、吊销、元数据配额原子更新、畸形/非 ASCII 防崩与 60s 节流 lastUsedAt（GW-25..GW-29、GW-31，2026-12-06）。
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

describe("应用令牌全生命周期与恒时鉴权（GW-25..GW-29、GW-31）", () => {
  it("签发明文仅回一次、库内仅存散列与前缀、重复 appSlug 回 409、轮换与吊销立死且保留历史用量", async () => {
    const { appId, token } = await setupReadyGateway(stage, { quotaDaily: 50_000 });
    expect(token).toMatch(/^nx_gw_[A-Za-z0-9_-]{43}$/);

    // GET /apps 与数据库表均不含明文
    const listed = await callAdmin(stage, GW.apps);
    expect(listed.status).toBe(200);
    expect(JSON.stringify(listed.body)).not.toContain(token);
    const dbRows = (await stage.db.execute(sql`select * from ai_gateway_apps`)).rows;
    expect(JSON.stringify(dbRows)).not.toContain(token);

    // 重名创建（大小写仅差异）回 409 ai_gateway_app_exists
    const dup = await callAdmin(stage, GW.apps, {
      method: "POST",
      body: { appSlug: "Demo-App" },
    });
    expect(dup.status).toBe(409);
    expect(dup.error?.code).toBe("ai_gateway_app_exists");

    // 跑一次中继留下历史用量
    const ok1 = await callRelayRaw(stage, GW.chatCompletions, {
      token,
      body: { model: "text", messages: [{ role: "user", content: "hello" }] },
    });
    expect(ok1.status).toBe(200);
    await ok1.text();

    // GW-31：lastUsedAt 60 秒节流刷新（拨表验证）
    await stage.app.aiGateway.service.whenIdle();
    const afterFirst = (
      (await callAdmin(stage, GW.apps)).body as {
        apps: Array<{ id: string; lastUsedAt: string | null }>;
      }
    ).apps.find((a) => a.id === appId)!;
    const t1 = afterFirst.lastUsedAt;
    expect(t1).not.toBeNull();

    // 10 秒后再次调用不改 lastUsedAt
    stage.clock.tick(10_000);
    const cap10s = await callRelayRaw(stage, GW.capabilities, { method: "GET", token });
    expect(cap10s.status).toBe(200);
    await stage.app.aiGateway.service.whenIdle();
    const after10s = (
      (await callAdmin(stage, GW.apps)).body as {
        apps: Array<{ id: string; lastUsedAt: string | null }>;
      }
    ).apps.find((a) => a.id === appId)!;
    expect(after10s.lastUsedAt).toBe(t1);

    // 拨表 61 秒后再调更新为新时刻
    stage.clock.tick(61_000);
    const cap61s = await callRelayRaw(stage, GW.capabilities, { method: "GET", token });
    expect(cap61s.status).toBe(200);
    await stage.app.aiGateway.service.whenIdle();
    const after61s = (
      (await callAdmin(stage, GW.apps)).body as {
        apps: Array<{ id: string; lastUsedAt: string | null }>;
      }
    ).apps.find((a) => a.id === appId)!;
    expect(after61s.lastUsedAt).not.toBe(t1);

    // GW-28：建第二个应用，改第一个应用的 quotaDaily 不影响第二个；传 0/-1 回 400
    const app2Res = await callAdmin(stage, GW.apps, {
      method: "POST",
      body: { appSlug: "other-app", quotaDaily: 1234 },
    });
    const app2Id = (app2Res.body as { app: { id: string } }).app.id;
    expect(
      (await callAdmin(stage, GW.app(appId), { method: "PATCH", body: { quotaDaily: 0 } })).status,
    ).toBe(400);
    expect(
      (
        await callAdmin(stage, GW.app(appId), {
          method: "PATCH",
          body: { quotaDaily: null, displayName: "新名" },
        })
      ).status,
    ).toBe(200);
    const appsAfterPatch = (
      (await callAdmin(stage, GW.apps)).body as {
        apps: Array<{ id: string; quotaDaily: number | null; displayName: string }>;
      }
    ).apps;
    expect(appsAfterPatch.find((a) => a.id === appId)).toMatchObject({
      quotaDaily: null,
      displayName: "新名",
    });
    expect(appsAfterPatch.find((a) => a.id === app2Id)?.quotaDaily).toBe(1234);

    // GW-26：轮换令牌，旧令牌立即 401，新令牌 200，历史用量与配额不受影响
    const rotated = await callAdmin(stage, GW.rotateApp(appId), { method: "POST" });
    expect(rotated.status).toBe(200);
    const newToken = (rotated.body as { token: string }).token;
    expect(newToken).not.toBe(token);
    expect((await callRelayRaw(stage, GW.capabilities, { method: "GET", token })).status).toBe(401);
    expect(
      (
        await callRelayRaw(stage, GW.chatCompletions, {
          token,
          body: { model: "text", messages: [] },
        })
      ).status,
    ).toBe(401);
    expect(
      (await callRelayRaw(stage, GW.capabilities, { method: "GET", token: newToken })).status,
    ).toBe(200);

    // GW-27：吊销后新令牌立即 401；GET /usage 仍可查到历史用量；同 appSlug 可重新签发
    expect((await callAdmin(stage, GW.app(appId), { method: "DELETE" })).status).toBe(200);
    expect(
      (await callRelayRaw(stage, GW.capabilities, { method: "GET", token: newToken })).status,
    ).toBe(401);
    const usageAfterRevoke = (await callAdmin(stage, `${GW.usage}?appSlug=demo-app`)).body as {
      summary: { totalCalls: number };
    };
    expect(usageAfterRevoke.summary.totalCalls).toBe(1);

    const reissued = await callAdmin(stage, GW.apps, {
      method: "POST",
      body: { appSlug: "demo-app" },
    });
    expect(reissued.status).toBe(201);
  });

  it("GW-29：带管理员 Cookie 无 Bearer 回 401；畸形非 JSON 体且无有效令牌或 Unicode 令牌先回 401 而非 400/500", async () => {
    const cookie = await adminCookie(stage);
    const cookieOnly = await callRelayRaw(stage, GW.chatCompletions, {
      headers: { cookie, "content-type": "application/json" },
      rawBody: "{invalid-json",
    });
    expect(cookieOnly.status).toBe(401);
    expect(((await cookieOnly.json()) as { error: { code: string } }).error.code).toBe(
      "ai_gateway_token_invalid",
    );

    // 注意 fetch/Request 构造允许 ISO-8859-1（如 ² \u00b2）进请求头，绝不抛 500
    const badHeader = await callRelayRaw(stage, GW.chatCompletions, {
      authorization: "Bearer bad-\u00b2-token",
      headers: { "content-type": "application/json" },
      rawBody: "{not-json",
    });
    expect(badHeader.status).toBe(401);
    expect(((await badHeader.json()) as { error: { code: string } }).error.code).toBe(
      "ai_gateway_token_invalid",
    );

    const basicHeader = await callRelayRaw(stage, GW.capabilities, {
      method: "GET",
      authorization: "Basic dXNlcjpwYXNz",
    });
    expect(basicHeader.status).toBe(401);
  });
});
