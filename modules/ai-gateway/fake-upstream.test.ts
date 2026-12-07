import { createRealTimers } from "@nexus/timers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { requestJson } from "./outbound.ts";
import { startFakeUpstream, type FakeUpstream } from "./testing/fake-upstream.ts";

describe("仓内假上游服务夹具（testing/fake-upstream.ts）", () => {
  let fake: FakeUpstream;
  const timers = createRealTimers();

  beforeAll(async () => {
    fake = await startFakeUpstream({
      credential: "test-key-123",
      models: ["m-alpha", "m-beta"],
    });
  });

  afterAll(async () => {
    await fake.close();
  });

  it("核对凭据、切换 OpenAI/Ollama/裸数组清单并记录请求", async () => {
    const unauth = await requestJson({
      url: `${fake.url}/models`,
      method: "GET",
      timeoutMs: 5000,
      maxBytes: 65536,
      timers,
    });
    expect(unauth.status).toBe(401);

    const openai = await requestJson({
      url: `${fake.url}/models`,
      method: "GET",
      headers: { authorization: "Bearer test-key-123" },
      timeoutMs: 5000,
      maxBytes: 65536,
      timers,
    });
    expect(openai.status).toBe(200);
    expect(openai.json).toMatchObject({ data: [{ id: "m-alpha" }, { id: "m-beta" }] });

    fake.setModels({ format: "ollama" });
    const ollama = await requestJson({
      url: `${fake.url}/models`,
      method: "GET",
      headers: { authorization: "Bearer test-key-123" },
      timeoutMs: 5000,
      maxBytes: 65536,
      timers,
    });
    expect(ollama.json).toEqual({ models: [{ name: "m-alpha" }, { name: "m-beta" }] });

    fake.setModels({ format: "array" });
    const arr = await requestJson({
      url: `${fake.url}/models`,
      method: "GET",
      headers: { authorization: "Bearer test-key-123" },
      timeoutMs: 5000,
      maxBytes: 65536,
      timers,
    });
    expect(arr.json).toEqual([{ id: "m-alpha" }, { id: "m-beta" }]);
    expect(fake.modelsCalls()).toBe(3);
  });
});
