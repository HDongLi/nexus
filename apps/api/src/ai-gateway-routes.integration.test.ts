import type { DatabaseHandle } from "@nexus/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DEFAULT_KEY_VAR,
  GW,
  callAdmin,
  callRelayRaw,
  gatewayEvents,
  stageAiGateway,
  type AiGatewayStage,
} from "./testing/ai-gateway-stage.ts";
import { createTestDatabase } from "./testing/kit.ts";

/**
 * 能力路由表、目录权威、空表首条自动对准缺省能力、删除保护与换模型热切换集成验收（GW-18..GW-20，2026-12-06）。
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

describe("能力路由表 CRUD、目录权威与缺省能力守恒（GW-18..GW-20）", () => {
  it("空表首条写入 vision 自动将 defaultCapability 对准 vision 并发配置更新事件；删除缺省能力保护 409", async () => {
    const p1Res = await callAdmin(stage, GW.providers, {
      method: "POST",
      body: {
        slug: "strict-cat",
        name: "严格目录上游",
        baseUrl: stage.fake.url,
        apiKeyEnvVar: DEFAULT_KEY_VAR,
        models: ["model-a", "model-b"],
      },
    });
    const pStrictId = (p1Res.body as { provider: { id: string } }).provider.id;

    const p2Res = await callAdmin(stage, GW.providers, {
      method: "POST",
      body: {
        slug: "free-cat",
        name: "自由手填上游",
        baseUrl: stage.fake.url,
        apiKeyEnvVar: DEFAULT_KEY_VAR,
        models: [],
      },
    });
    const pFreeId = (p2Res.body as { provider: { id: string } }).provider.id;

    await callAdmin(stage, GW.config, {
      method: "PATCH",
      body: { enabled: true, defaultProviderId: pStrictId },
    });

    // 指名不存在供应商 -> 400
    expect(
      (
        await callAdmin(stage, GW.route("vision"), {
          method: "PUT",
          body: { model: "model-a", providerId: "99999999-0000-4000-8000-000000000009" },
        })
      ).status,
    ).toBe(400);

    // 不在指名供应商清单 -> 400；不在缺省供应商清单（providerId=null）-> 400
    expect(
      (
        await callAdmin(stage, GW.route("vision"), {
          method: "PUT",
          body: { model: "unknown-model", providerId: pStrictId },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await callAdmin(stage, GW.route("vision"), {
          method: "PUT",
          body: { model: "unknown-model", providerId: null },
        })
      ).status,
    ).toBe(400);

    // 清单为空的供应商允许自由手填；且能力名大写归一化为 vision；空表首条写入自动对准 defaultCapability
    const putVision = await callAdmin(stage, GW.route("Vision"), {
      method: "PUT",
      body: {
        model: "any-custom-vision",
        providerId: pFreeId,
        params: { temperature: 0.3, top_p: 0.9, max_tokens: 2048 },
        note: "视觉理解",
      },
    });
    expect(putVision.status).toBe(200);
    expect(putVision.body).toMatchObject({
      route: {
        capability: "vision",
        model: "any-custom-vision",
        providerId: pFreeId,
        params: { temperature: 0.3, top_p: 0.9, max_tokens: 2048 },
        note: "视觉理解",
      },
    });

    const cfgAfterFirst = (await callAdmin(stage, GW.config)).body as {
      config: { defaultCapability: string };
    };
    expect(cfgAfterFirst.config.defaultCapability).toBe("vision");
    const cfgEvents = await gatewayEvents(stage.db, "ai-gateway.config.updated");
    expect(cfgEvents.at(-1)?.payload).toMatchObject({
      changes: { defaultCapability: { from: "text", to: "vision" } },
    });

    // 重复同值 PUT -> 200 且不多发 route.upserted 事件
    const upEventsBefore = (await gatewayEvents(stage.db, "ai-gateway.route.upserted")).length;
    const noopPut = await callAdmin(stage, GW.route("vision"), {
      method: "PUT",
      body: {
        model: "any-custom-vision",
        providerId: pFreeId,
        params: { temperature: 0.3, top_p: 0.9, max_tokens: 2048 },
        note: "视觉理解",
      },
    });
    expect(noopPut.status).toBe(200);
    expect((await gatewayEvents(stage.db, "ai-gateway.route.upserted")).length).toBe(
      upEventsBefore,
    );

    // 再加 text 路由（命中缺省供应商清单 model-a）
    expect(
      (await callAdmin(stage, GW.route("text"), { method: "PUT", body: { model: "model-a" } }))
        .status,
    ).toBe(200);

    // 删除当前缺省能力 vision 且仍有 text -> 409 ai_gateway_default_capability_in_use
    const delBlocked = await callAdmin(stage, GW.route("vision"), { method: "DELETE" });
    expect(delBlocked.status).toBe(409);
    expect(delBlocked.error?.code).toBe("ai_gateway_default_capability_in_use");

    // 切换 defaultCapability 为 text 后再删 vision -> 200
    expect(
      (await callAdmin(stage, GW.config, { method: "PATCH", body: { defaultCapability: "text" } }))
        .status,
    ).toBe(200);
    expect((await callAdmin(stage, GW.route("vision"), { method: "DELETE" })).status).toBe(200);

    // 热切换 text 模型从 model-a 到 model-b，应用仍传 model: "text" 立即可命中 model-b（GW-18）
    const appRes = await callAdmin(stage, GW.apps, {
      method: "POST",
      body: { appSlug: "swap-app" },
    });
    const token = (appRes.body as { token: string }).token;

    const r1 = await callRelayRaw(stage, GW.chatCompletions, {
      token,
      body: { model: "text", messages: [{ role: "user", content: "one" }] },
    });
    expect(r1.status).toBe(200);
    expect((stage.fake.requests.at(-1)?.json as { model: string } | undefined)?.model).toBe(
      "model-a",
    );

    expect(
      (await callAdmin(stage, GW.route("text"), { method: "PUT", body: { model: "model-b" } }))
        .status,
    ).toBe(200);
    const r2 = await callRelayRaw(stage, GW.chatCompletions, {
      token,
      body: { model: "text", messages: [{ role: "user", content: "two" }] },
    });
    expect(r2.status).toBe(200);
    expect((stage.fake.requests.at(-1)?.json as { model: string } | undefined)?.model).toBe(
      "model-b",
    );

    // 删除最后一条路由 text 允许（路由表变空）
    expect((await callAdmin(stage, GW.route("text"), { method: "DELETE" })).status).toBe(200);
    const listed = (await callAdmin(stage, GW.routes)).body as { routes: unknown[] };
    expect(listed.routes).toEqual([]);
  });
});
