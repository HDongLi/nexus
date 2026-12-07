import type { DatabaseHandle } from "@nexus/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DEFAULT_KEY_VAR,
  GW,
  callAdmin,
  stageAiGateway,
  usageTableRows,
  type AiGatewayStage,
} from "./testing/ai-gateway-stage.ts";
import { createTestDatabase } from "./testing/kit.ts";

/**
 * 单令牌能力路由探针（表单现值优先、错误脱敏与不写用量账本）集成验收（GW-21、GW-22，2026-12-06）。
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

describe("单令牌路由探针与表单现值优先（GW-21、GW-22）", () => {
  it("表单现值覆盖已存路由，固定 max_tokens=1/stream=false，支持省略 model 回落已存路由，不写用量账本", async () => {
    const pRes = await callAdmin(stage, GW.providers, {
      method: "POST",
      body: {
        slug: "probe-p",
        name: "探针上游",
        baseUrl: stage.fake.url,
        apiKeyEnvVar: DEFAULT_KEY_VAR,
      },
    });
    const providerId = (pRes.body as { provider: { id: string } }).provider.id;
    await callAdmin(stage, GW.config, { method: "PATCH", body: { defaultProviderId: providerId } });
    await callAdmin(stage, GW.route("text"), {
      method: "PUT",
      body: { model: "saved-model", providerId, params: { temperature: 0.5, max_tokens: 4096 } },
    });

    // 1. 不保存直接传新 model 与 temperature，断言假上游收到的是表单新值且 max_tokens 恒为 1
    const formProbe = await callAdmin(stage, GW.probeRoute, {
      method: "POST",
      body: {
        capability: "text",
        model: "unsaved-model",
        providerId: null,
        params: { temperature: 0.2, top_p: 0.8, max_tokens: 999 },
      },
    });
    expect(formProbe.status).toBe(200);
    expect(formProbe.body).toMatchObject({
      ok: true,
      model: "unsaved-model",
      responseId: "chatcmpl_fake_001",
    });
    expect(stage.fake.requests.at(-1)?.json).toEqual({
      model: "unsaved-model",
      max_tokens: 1,
      stream: false,
      messages: [{ role: "user", content: "ping" }],
      temperature: 0.2,
      top_p: 0.8,
    });

    // 2. 省略 model 回落已存路由
    const savedProbe = await callAdmin(stage, GW.probeRoute, {
      method: "POST",
      body: { capability: "text" },
    });
    expect(savedProbe.status).toBe(200);
    expect(savedProbe.body).toMatchObject({ ok: true, model: "saved-model" });
    expect(
      (stage.fake.requests.at(-1)?.json as { model: string; temperature: number } | undefined)
        ?.temperature,
    ).toBe(0.5);

    // 3. 既无表单 model 又无已存路由 -> 400；显式不存在 providerId -> 404
    expect((await callAdmin(stage, GW.probeRoute, { method: "POST", body: {} })).status).toBe(400);
    expect(
      (
        await callAdmin(stage, GW.probeRoute, {
          method: "POST",
          body: { model: "x", providerId: "99999999-0000-4000-8000-000000000009" },
        })
      ).status,
    ).toBe(404);

    // 4. 错误分支均回 200 ok=false 及准确 kind
    stage.fake.setMode({ kind: "error", status: 401 });
    const e401 = await callAdmin(stage, GW.probeRoute, {
      method: "POST",
      body: { capability: "text" },
    });
    expect(e401.status).toBe(200);
    expect(e401.body).toMatchObject({ ok: false, kind: "http_error", status: 401 });

    stage.fake.setMode({ kind: "error", status: 429 });
    const e429 = await callAdmin(stage, GW.probeRoute, {
      method: "POST",
      body: { capability: "text" },
    });
    expect(e429.status).toBe(200);
    expect(e429.body).toMatchObject({ ok: false, kind: "http_error", status: 429 });

    stage.fake.setMode({ kind: "error", status: 500 });
    const e500 = await callAdmin(stage, GW.probeRoute, {
      method: "POST",
      body: { capability: "text" },
    });
    expect(e500.status).toBe(200);
    expect(e500.body).toMatchObject({ ok: false, kind: "http_error", status: 500 });

    stage.fake.setMode({ kind: "drop" });
    const dropped = await callAdmin(stage, GW.probeRoute, {
      method: "POST",
      body: { capability: "text" },
    });
    expect(dropped.status).toBe(200);
    expect(dropped.body).toMatchObject({ ok: false, kind: "unreachable" });

    // 5. 超时 30 秒（假定时器拨表）
    stage.fake.setMode({ kind: "hang" });
    const pending = callAdmin(stage, GW.probeRoute, {
      method: "POST",
      body: { capability: "text" },
    });
    await new Promise((r) => setTimeout(r, 40));
    stage.clock.tick(30_000);
    const timedOut = await pending;
    expect(timedOut.status).toBe(200);
    expect(timedOut.body).toMatchObject({ ok: false, kind: "timeout" });
    stage.fake.releaseHanging();

    // 6. 凭据未配置与缺省供应商未配置
    const pUnset = await callAdmin(stage, GW.providers, {
      method: "POST",
      body: {
        slug: "unset-p",
        name: "无凭据",
        baseUrl: stage.fake.url,
        apiKeyEnvVar: "AI_GATEWAY_KEY_MISSING",
      },
    });
    const unsetId = (pUnset.body as { provider: { id: string } }).provider.id;
    const missCred = await callAdmin(stage, GW.probeRoute, {
      method: "POST",
      body: { model: "m1", providerId: unsetId },
    });
    expect(missCred.status).toBe(200);
    expect(missCred.body).toMatchObject({ ok: false, kind: "missing_credential" });

    await callAdmin(stage, GW.config, { method: "PATCH", body: { defaultProviderId: null } });
    const noProv = await callAdmin(stage, GW.probeRoute, {
      method: "POST",
      body: { model: "m1", providerId: null },
    });
    expect(noProv.status).toBe(200);
    expect(noProv.body).toMatchObject({ ok: false, kind: "provider_unconfigured" });

    // 7. 断言探针全程 0 写入用量账本（GW-22）
    expect(await usageTableRows(stage.db)).toHaveLength(0);
  });
});
