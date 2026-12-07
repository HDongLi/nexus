import type { DatabaseHandle } from "@nexus/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DEFAULT_KEY_SECRET,
  DEFAULT_KEY_VAR,
  GW,
  callAdmin,
  callRelayRaw,
  setupReadyGateway,
  stageAiGateway,
  usageTableRows,
  type AiGatewayStage,
} from "./testing/ai-gateway-stage.ts";
import { createTestDatabase } from "./testing/kit.ts";

/**
 * 应用侧能力探查、5 条中继端点、严格/宽限模式、参数补缺、无损限体 413 与上游故障映射集成验收（GW-23、GW-24、GW-32..GW-35、GW-40，2026-12-06）。
 */

let database: DatabaseHandle;
let stage: AiGatewayStage;

beforeAll(async () => {
  database = await createTestDatabase();
  // 配一个 4 KiB 请求体上限方便在集成测试中快速验证 413（含 Content-Length 与分块传输）
  stage = await stageAiGateway(database.db, {
    limits: { maxBodyBytes: 4096, relayTimeoutMs: 5_000 },
  });
}, 30_000);

afterAll(async () => {
  await stage.stop();
  await database.close();
});

describe("OpenAI 兼容中继、能力清单、限体与故障映射（GW-23、GW-24、GW-32..GW-35、GW-40）", () => {
  it("5 条中继端点全通、/capabilities 零泄露、参数补缺不覆盖、扩展字段原样透传、无损限体 413", async () => {
    const { token } = await setupReadyGateway(stage, {
      routeParams: { temperature: 0.7, top_p: 0.9, max_tokens: 512 },
    });

    // GW-32：/capabilities 不暴露 baseUrl / apiKeyEnvVar / 密钥
    const capRes = await callRelayRaw(stage, GW.capabilities, { method: "GET", token });
    expect(capRes.status).toBe(200);
    const capText = await capRes.text();
    expect(capText).not.toContain(stage.fake.url);
    expect(capText).not.toContain(DEFAULT_KEY_VAR);
    expect(capText).not.toContain(DEFAULT_KEY_SECRET);
    expect(JSON.parse(capText)).toEqual({
      app: "demo-app",
      enabled: true,
      capabilities: ["text"],
      models: { text: "fake-text-v1" },
      defaultCapability: "text",
      strictModels: false,
    });

    // GW-33：路由表非空时 GET /relay/models 直接合成能力清单，不调假上游
    const modelsBefore = stage.fake.modelsCalls();
    const relayModels = await callRelayRaw(stage, GW.relayModels, { method: "GET", token });
    expect(relayModels.status).toBe(200);
    expect(await relayModels.json()).toEqual({
      object: "list",
      data: [{ id: "text", object: "model", owned_by: "nexus" }],
    });
    expect(stage.fake.modelsCalls()).toBe(modelsBefore);

    // GW-23 & GW-35：chat/completions（显式传 temperature: 0 不覆盖，补 top_p/max_tokens，透传 tools/response_format）
    const chatRes = await callRelayRaw(stage, GW.chatCompletions, {
      token,
      body: {
        model: "text",
        temperature: 0,
        messages: [{ role: "user", content: "hello" }],
        tools: [{ type: "function", function: { name: "ping" } }],
        response_format: { type: "json_object" },
      },
    });
    expect(chatRes.status).toBe(200);
    await chatRes.json();
    expect(stage.fake.requests.at(-1)?.json).toEqual({
      model: "fake-text-v1",
      temperature: 0,
      top_p: 0.9,
      max_tokens: 512,
      messages: [{ role: "user", content: "hello" }],
      tools: [{ type: "function", function: { name: "ping" } }],
      response_format: { type: "json_object" },
    });

    // embeddings、completions、responses 全部连通
    for (const [path, body] of [
      [GW.embeddings, { model: "text", input: "hello" }],
      [GW.completions, { model: "text", prompt: "hello" }],
      [GW.responses, { model: "text", input: "hello" }],
    ] as const) {
      const r = await callRelayRaw(stage, path, { token, body });
      expect(r.status, path).toBe(200);
      await r.json();
    }

    // GW-35：分块传输（无 Content-Length）合法体经过 hono/body-limit 重建 c.req.raw 后仍正常过 jsonBodyGuard 与 handler（不报 Body already read）
    const smallPayload = JSON.stringify({
      model: "text",
      messages: [{ role: "user", content: "chunked-ok" }],
    });
    const okStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from(smallPayload.slice(0, 20), "utf8"));
        controller.enqueue(Buffer.from(smallPayload.slice(20), "utf8"));
        controller.close();
      },
    });
    const chunkedOk = await callRelayRaw(stage, GW.chatCompletions, {
      token,
      headers: { "content-type": "application/json" },
      rawBody: okStream,
    });
    expect(chunkedOk.status).toBe(200);
    await chunkedOk.json();

    // GW-35：超限请求体（带 Content-Length 与分块无 Content-Length 均回 413 ai_gateway_payload_too_large 且不发上游）
    const callsBeforeBig = stage.fake.relayCalls();
    const bigJson = JSON.stringify({ model: "text", pad: "x".repeat(5000) });
    const bigWithCl = await callRelayRaw(stage, GW.chatCompletions, {
      token,
      headers: { "content-type": "application/json", "content-length": String(bigJson.length) },
      rawBody: bigJson,
    });
    expect(bigWithCl.status).toBe(413);
    expect(((await bigWithCl.json()) as { error: { code: string } }).error.code).toBe(
      "ai_gateway_payload_too_large",
    );

    const bigChunkedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from(bigJson, "utf8"));
        controller.close();
      },
    });
    const bigChunked = await callRelayRaw(stage, GW.chatCompletions, {
      token,
      headers: { "content-type": "application/json" },
      rawBody: bigChunkedStream,
    });
    expect(bigChunked.status).toBe(413);
    expect(((await bigChunked.json()) as { error: { code: string } }).error.code).toBe(
      "ai_gateway_payload_too_large",
    );
    expect(stage.fake.relayCalls()).toBe(callsBeforeBig);
  });

  it("严格/宽限模式、停用/未配快拒与上游 400/429/500/拒连/超时全量记账（GW-24、GW-34、GW-40）", async () => {
    const appsRes = await callAdmin(stage, GW.apps);
    const appId = (appsRes.body as { apps: Array<{ id: string }> }).apps[0]!.id;
    const rotated = await callAdmin(stage, GW.rotateApp(appId), { method: "POST" });
    const token = (rotated.body as { token: string }).token;

    // 宽限模式（strictModels=false）：未知能力回落 defaultCapability 并在账本记 coerced:gpt-4->text
    const coerced = await callRelayRaw(stage, GW.chatCompletions, {
      token,
      body: { model: "gpt-4", messages: [{ role: "user", content: "hi" }] },
    });
    expect(coerced.status).toBe(200);
    await coerced.json();
    const rowsAfterCoerce = await usageTableRows(stage.db);
    expect(rowsAfterCoerce.at(-1)?.note).toBe("coerced:gpt-4->text");

    // 严格模式（strictModels=true）：未知能力回 400 ai_gateway_unknown_capability 附 allowed，不发上游、不记账
    await callAdmin(stage, GW.config, { method: "PATCH", body: { strictModels: true } });
    const rowsBeforeStrict = (await usageTableRows(stage.db)).length;
    const strictReject = await callRelayRaw(stage, GW.chatCompletions, {
      token,
      body: { model: "gpt-4", messages: [] },
    });
    expect(strictReject.status).toBe(400);
    expect(await strictReject.json()).toMatchObject({
      error: { code: "ai_gateway_unknown_capability", details: { allowed: ["text"] } },
    });
    expect((await usageTableRows(stage.db)).length).toBe(rowsBeforeStrict);

    // 上游 400 JSON、429 JSON、500 非 JSON、拒连 502、超时 504 均留一条账本记录
    const beforeFaultRows = (await usageTableRows(stage.db)).length;

    stage.fake.setMode({ kind: "error", status: 400, body: { error: { message: "bad prompt" } } });
    const r400 = await callRelayRaw(stage, GW.chatCompletions, { token, body: { model: "text" } });
    expect(r400.status).toBe(400);
    expect(await r400.json()).toEqual({ error: { message: "bad prompt" } });

    stage.fake.setMode({
      kind: "error",
      status: 429,
      body: { error: { message: "rate limited" } },
    });
    const r429 = await callRelayRaw(stage, GW.chatCompletions, { token, body: { model: "text" } });
    expect(r429.status).toBe(429);
    await r429.json();

    stage.fake.setMode({ kind: "error", status: 500, rawBody: "Internal Error Plain Text" });
    const r500 = await callRelayRaw(stage, GW.chatCompletions, { token, body: { model: "text" } });
    expect(r500.status).toBe(500);
    expect(
      ((await r500.json()) as { error: { code: string; requestId: string } }).error.requestId,
    ).toBeTruthy();

    stage.fake.setMode({ kind: "drop" });
    const r502 = await callRelayRaw(stage, GW.chatCompletions, { token, body: { model: "text" } });
    expect(r502.status).toBe(502);
    expect(((await r502.json()) as { error: { code: string } }).error.code).toBe(
      "ai_gateway_upstream_unreachable",
    );

    stage.fake.setMode({ kind: "hang" });
    const pending504 = callRelayRaw(stage, GW.chatCompletions, { token, body: { model: "text" } });
    await new Promise((r) => setTimeout(r, 40));
    stage.clock.tick(5_000);
    const r504 = await pending504;
    expect(r504.status).toBe(504);
    expect(((await r504.json()) as { error: { code: string } }).error.code).toBe(
      "ai_gateway_upstream_timeout",
    );
    stage.fake.releaseHanging();

    const afterFaultRows = await usageTableRows(stage.db);
    expect(afterFaultRows.length - beforeFaultRows).toBe(5);
    expect(afterFaultRows.slice(-5).map((r) => Number(r.status))).toEqual([
      400, 429, 500, 502, 504,
    ]);

    // 环境变量缺失 -> 503 ai_gateway_provider_unconfigured；空路由透传（GW-24、GW-33）；停用态 /capabilities 仍 200 enabled=false，/relay/* 全 503
    stage.fake.setMode({ kind: "ok" });
    stage.env[DEFAULT_KEY_VAR] = undefined;
    const noCred = await callRelayRaw(stage, GW.chatCompletions, {
      token,
      body: { model: "text" },
    });
    expect(noCred.status).toBe(503);
    expect(((await noCred.json()) as { error: { code: string } }).error.code).toBe(
      "ai_gateway_provider_unconfigured",
    );
    stage.env[DEFAULT_KEY_VAR] = DEFAULT_KEY_SECRET;

    // 删除所有路由进入空路由透传态：GET /relay/models 与 POST 均原样透传至缺省供应商（GW-24、GW-33）
    expect((await callAdmin(stage, GW.route("text"), { method: "DELETE" })).status).toBe(200);
    await stage.app.aiGateway.service.whenIdle();
    const modelsBeforePass = stage.fake.modelsCalls();
    const passModels = await callRelayRaw(stage, GW.relayModels, { method: "GET", token });
    expect(passModels.status).toBe(200);
    expect(stage.fake.modelsCalls()).toBe(modelsBeforePass + 1);
    const passChat = await callRelayRaw(stage, GW.chatCompletions, {
      token,
      body: { model: "raw-passthrough-model", messages: [{ role: "user", content: "pass" }] },
    });
    expect(passChat.status).toBe(200);
    await passChat.json();
    expect((stage.fake.requests.at(-1)?.json as { model: string } | undefined)?.model).toBe(
      "raw-passthrough-model",
    );

    await callAdmin(stage, GW.config, { method: "PATCH", body: { enabled: false } });
    const capDisabled = await callRelayRaw(stage, GW.capabilities, { method: "GET", token });
    expect(capDisabled.status).toBe(200);
    expect(((await capDisabled.json()) as { enabled: boolean }).enabled).toBe(false);
    expect((await callRelayRaw(stage, GW.relayModels, { method: "GET", token })).status).toBe(503);
  });
});
