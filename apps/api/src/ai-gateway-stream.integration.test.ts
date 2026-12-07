import type { DatabaseHandle } from "@nexus/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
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
 * SSE 零缓冲流式透传、流式真实 token 捕获、有界并发全生命周期占槽与下游断开联动集成验收（GW-36..GW-39，2026-12-06）。
 */

let database: DatabaseHandle;

beforeAll(async () => {
  database = await createTestDatabase();
}, 30_000);

afterAll(async () => {
  await database.close();
});

describe("SSE 零缓冲透传、流式用量记账与全生命周期并发占槽（GW-36..GW-39）", () => {
  it("Chat SSE 与 Responses SSE 捕获真实 token 标 upstream_stream；无 usage 流标 unavailable", async () => {
    const stage: AiGatewayStage = await stageAiGateway(database.db, {
      fake: { mode: { kind: "ok", promptTokens: 21, completionTokens: 14 } },
    });
    try {
      const { providerId, token } = await setupReadyGateway(stage, { supportsStreamUsage: true });

      // Chat SSE：自动注入 stream_options.include_usage=true，账本记录精确 token
      const chatRes = await callRelayRaw(stage, GW.chatCompletions, {
        token,
        requestId: "req-sse-chat",
        body: { model: "text", stream: true, messages: [{ role: "user", content: "hi" }] },
      });
      expect(chatRes.status).toBe(200);
      expect(chatRes.headers.get("content-type")).toContain("text/event-stream");
      expect(chatRes.headers.get("cache-control")).toBe("no-cache");
      expect(chatRes.headers.get("x-accel-buffering")).toBe("no");
      expect(chatRes.headers.get("x-request-id")).toBe("req-sse-chat");
      const chatText = await chatRes.text();
      expect(chatText).toContain("data: [DONE]");
      expect(stage.fake.requests.at(-1)?.json).toMatchObject({
        stream: true,
        stream_options: { include_usage: true },
      });

      // Responses SSE：从 response.completed 提取 input_tokens/output_tokens
      const respRes = await callRelayRaw(stage, GW.responses, {
        token,
        body: { model: "text", stream: true, input: "hi" },
      });
      expect(respRes.status).toBe(200);
      await respRes.text();

      // supportsStreamUsage=false 且上游不返回 usage -> 标 unavailable、令牌记 0
      await callAdmin(stage, GW.provider(providerId), {
        method: "PATCH",
        body: { supportsStreamUsage: false },
      });
      const noUsageRes = await callRelayRaw(stage, GW.chatCompletions, {
        token,
        body: { model: "text", stream: true, messages: [{ role: "user", content: "no-usage" }] },
      });
      expect(noUsageRes.status).toBe(200);
      await noUsageRes.text();

      const rows = await usageTableRows(stage.db);
      expect(rows).toHaveLength(3);
      expect(rows[0]).toMatchObject({
        stream: true,
        prompt_tokens: 21,
        completion_tokens: 14,
        total_tokens: 35,
        usage_source: "upstream_stream",
      });
      expect(rows[1]).toMatchObject({
        path: "/responses",
        stream: true,
        prompt_tokens: 21,
        completion_tokens: 14,
        total_tokens: 35,
        usage_source: "upstream_stream",
      });
      expect(rows[2]).toMatchObject({
        stream: true,
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
        usage_source: "unavailable",
      });
    } finally {
      await stage.stop();
    }
  });

  it("零缓冲首块立达、concurrency=1/maxQueued=1 流式全程占槽、第 3 路立回 503、下游断开立即中止上游并释槽", async () => {
    const stage: AiGatewayStage = await stageAiGateway(database.db, {
      limits: { concurrency: 1 },
      aiGateway: { tuning: { maxQueued: 1 } },
      fake: { mode: { kind: "manual_sse" } },
    });
    try {
      const { token } = await setupReadyGateway(stage);

      // 发起第 1 路可控慢流，验证在第二块发出前调用方已收到第一块字节（GW-36）
      const stream1Promise = stage.fake.nextStream();
      const res1Promise = callRelayRaw(stage, GW.chatCompletions, {
        token,
        body: { model: "text", stream: true, messages: [{ role: "user", content: "s1" }] },
      });
      const upstream1 = await stream1Promise;
      upstream1.push('data: {"choices":[{"delta":{"content":"chunk-1"}}]}\n\n');

      const res1 = await res1Promise;
      expect(res1.status).toBe(200);
      const reader1 = res1.body!.getReader();
      const firstChunk = await reader1.read();
      expect(firstChunk.done).toBe(false);
      expect(Buffer.from(firstChunk.value!).toString("utf8")).toContain("chunk-1");

      // 流 1 仍打开时：并发槽被占满（inFlight=1）；第 2 路排队（queued=1），第 3 路立回 503 overloaded（GW-38）
      expect(stage.app.aiGateway.service.semaphoreSnapshot()).toMatchObject({
        inFlight: 1,
        queued: 0,
      });
      const res2Promise = callRelayRaw(stage, GW.chatCompletions, {
        token,
        body: { model: "text", stream: true, messages: [{ role: "user", content: "s2" }] },
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(stage.app.aiGateway.service.semaphoreSnapshot()).toMatchObject({
        inFlight: 1,
        queued: 1,
      });
      expect(stage.fake.relayCalls()).toBe(1);

      const res3 = await callRelayRaw(stage, GW.chatCompletions, {
        token,
        body: { model: "text", stream: true, messages: [{ role: "user", content: "s3" }] },
      });
      expect(res3.status).toBe(503);
      expect(((await res3.json()) as { error: { code: string } }).error.code).toBe(
        "ai_gateway_overloaded",
      );

      // 下游中途中止第 1 路流（GW-39）：假上游收到断连、并发槽释放、排队的第 2 路立刻进入假上游
      const stream2Promise = stage.fake.nextStream();
      await reader1.cancel();
      await upstream1.closed;
      expect(stage.fake.abortedCount()).toBeGreaterThanOrEqual(1);

      const upstream2 = await stream2Promise;
      expect(stage.fake.relayCalls()).toBe(2);
      upstream2.end(
        'data: {"usage":{"prompt_tokens":5,"completion_tokens":3}}\n\ndata: [DONE]\n\n',
      );
      const res2 = await res2Promise;
      expect(res2.status).toBe(200);
      await res2.text();
      await stage.app.aiGateway.service.whenIdle();

      expect(stage.app.aiGateway.service.semaphoreSnapshot()).toMatchObject({
        inFlight: 0,
        queued: 0,
      });
      const rows = await usageTableRows(stage.db);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({ status: 499, note: "client_aborted" });
      expect(rows[1]).toMatchObject({
        status: 200,
        total_tokens: 8,
        usage_source: "upstream_stream",
      });
    } finally {
      await stage.stop();
    }
  });
});
