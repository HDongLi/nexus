import { startFakeUpstream } from "@nexus/ai-gateway";
import type { DatabaseHandle } from "@nexus/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DEFAULT_KEY_VAR,
  GW,
  callAdmin,
  stageAiGateway,
  type AiGatewayStage,
} from "./testing/ai-gateway-stage.ts";
import { createTestDatabase } from "./testing/kit.ts";

/**
 * 上游模型清单拉取（表单现值覆盖、多形态解析与全错误分支分级提示）集成验收（GW-15、GW-16，2026-12-06）。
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

describe("按表单现值拉取模型清单与多形态解析（GW-15、GW-16）", () => {
  it("表单现值覆盖已存供应商地址与凭据，省略 baseUrl 回落已存配置，兼容 OpenAI/Ollama/裸数组", async () => {
    const saved = await callAdmin(stage, GW.providers, {
      method: "POST",
      body: {
        slug: "disc-main",
        name: "主上游",
        baseUrl: stage.fake.url,
        apiKeyEnvVar: DEFAULT_KEY_VAR,
      },
    });
    const providerId = (saved.body as { provider: { id: string } }).provider.id;

    // 省略 baseUrl 与 apiKeyEnvVar，回落已存供应商（OpenAI 格式）
    const r1 = await callAdmin(stage, GW.discoverModels, {
      method: "POST",
      body: { providerId },
    });
    expect(r1.status).toBe(200);
    expect(r1.body).toMatchObject({
      ok: true,
      count: 3,
      models: ["fake-embed-v1", "fake-text-v1", "fake-vision-v1"],
    });

    // 另起一个无密钥 Ollama 假上游，传表单新 baseUrl + apiKeyEnvVar: "" 覆盖已存值
    const ollamaFake = await startFakeUpstream({
      models: ["qwen2.5:7b", "llama3:8b"],
      modelsFormat: "ollama",
    });
    try {
      const r2 = await callAdmin(stage, GW.discoverModels, {
        method: "POST",
        body: { providerId, baseUrl: ollamaFake.url, apiKeyEnvVar: "" },
      });
      expect(r2.status).toBe(200);
      expect(r2.body).toMatchObject({
        ok: true,
        count: 2,
        models: ["llama3:8b", "qwen2.5:7b"],
      });

      // 裸数组形态
      ollamaFake.setModels({ format: "array", models: ["z-m", "a-m"] });
      const r3 = await callAdmin(stage, GW.discoverModels, {
        method: "POST",
        body: { baseUrl: ollamaFake.url, apiKeyEnvVar: "" },
      });
      expect(r3.status).toBe(200);
      expect(r3.body).toMatchObject({ ok: true, count: 2, models: ["a-m", "z-m"] });
    } finally {
      await ollamaFake.close();
    }

    // 既无 baseUrl 又无 providerId -> 400；providerId 不存在 -> 404
    expect((await callAdmin(stage, GW.discoverModels, { method: "POST", body: {} })).status).toBe(
      400,
    );
    expect(
      (
        await callAdmin(stage, GW.discoverModels, {
          method: "POST",
          body: { providerId: "99999999-0000-4000-8000-000000000009" },
        })
      ).status,
    ).toBe(404);
  });

  it("环境变量缺失、401、403、404、500、非 JSON、拒连与假定时器超时均回 200 ok=false 及准确 kind", async () => {
    // 1. 环境变量未设置
    const miss = await callAdmin(stage, GW.discoverModels, {
      method: "POST",
      body: { baseUrl: stage.fake.url, apiKeyEnvVar: "AI_GATEWAY_KEY_NOT_EXIST" },
    });
    expect(miss.status).toBe(200);
    expect(miss.body).toMatchObject({ ok: false, kind: "missing_credential" });

    // 2. 401（空密钥访问需凭据上游）
    const auth401 = await callAdmin(stage, GW.discoverModels, {
      method: "POST",
      body: { baseUrl: stage.fake.url, apiKeyEnvVar: "" },
    });
    expect(auth401.status).toBe(200);
    expect(auth401.body).toMatchObject({ ok: false, kind: "auth_error", status: 401 });

    // 3. 403
    stage.fake.setModels({ status: 403 });
    const auth403 = await callAdmin(stage, GW.discoverModels, {
      method: "POST",
      body: { baseUrl: stage.fake.url, apiKeyEnvVar: DEFAULT_KEY_VAR },
    });
    expect(auth403.status).toBe(200);
    expect(auth403.body).toMatchObject({ ok: false, kind: "auth_error", status: 403 });

    // 4. 404（带中文指引）
    stage.fake.setModels({ status: 404 });
    const nf404 = await callAdmin(stage, GW.discoverModels, {
      method: "POST",
      body: { baseUrl: stage.fake.url, apiKeyEnvVar: DEFAULT_KEY_VAR },
    });
    expect(nf404.status).toBe(200);
    expect(nf404.body).toMatchObject({ ok: false, kind: "not_found", status: 404 });
    expect((nf404.body as { reason: string }).reason).toContain("/models");

    // 5. 500
    stage.fake.setModels({ status: 500 });
    const err500 = await callAdmin(stage, GW.discoverModels, {
      method: "POST",
      body: { baseUrl: stage.fake.url, apiKeyEnvVar: DEFAULT_KEY_VAR },
    });
    expect(err500.status).toBe(200);
    expect(err500.body).toMatchObject({ ok: false, kind: "http_error", status: 500 });

    // 6. 非 JSON
    stage.fake.setModels({ status: 200, rawBody: "<html>not json</html>" });
    const badJson = await callAdmin(stage, GW.discoverModels, {
      method: "POST",
      body: { baseUrl: stage.fake.url, apiKeyEnvVar: DEFAULT_KEY_VAR },
    });
    expect(badJson.status).toBe(200);
    expect(badJson.body).toMatchObject({ ok: false, kind: "invalid_response", status: 200 });

    // 7. 拒连
    const refused = await callAdmin(stage, GW.discoverModels, {
      method: "POST",
      body: { baseUrl: "http://127.0.0.1:9/v1", apiKeyEnvVar: "" },
    });
    expect(refused.status).toBe(200);
    expect(refused.body).toMatchObject({ ok: false, kind: "unreachable" });

    // 8. 挂起 10 秒（假定时器拨表，不真等 10 秒）
    stage.fake.setModels({ status: 200, rawBody: undefined, hang: true });
    const pending = callAdmin(stage, GW.discoverModels, {
      method: "POST",
      body: { baseUrl: stage.fake.url, apiKeyEnvVar: DEFAULT_KEY_VAR },
    });
    await new Promise((r) => setTimeout(r, 40));
    stage.clock.tick(10_000);
    const timedOut = await pending;
    expect(timedOut.status).toBe(200);
    expect(timedOut.body).toMatchObject({ ok: false, kind: "timeout" });
    stage.fake.setModels({ hang: false });
    stage.fake.releaseHanging();
  });
});
