import type { DatabaseHandle } from "@nexus/db";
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
import { createTestDatabase, type Reply } from "./testing/kit.ts";
import {
  allStatus,
  block,
  conditions,
  fireTimes,
  stats,
  steady,
  type Named,
} from "./testing/perf-kit.ts";

/**
 * AI 网关性能量测（GW-55；设计 P5「性能预算与例外」，2026-12-06）。
 * 住进量测套件（pnpm gate:perf），不进合并闸；断言只设宽线，数字用于抄进模块卡。
 */

const SAMPLES = 20;
const WARMUP = 3;
const WIDE_MS = 2_000;

let database: DatabaseHandle;
let stage: AiGatewayStage;
let cookie = "";
let appToken = "";
let header = "";

async function toReply(res: Response): Promise<Reply> {
  const text = await res.text();
  const body = text === "" ? undefined : (JSON.parse(text) as unknown);
  return {
    status: res.status,
    headers: res.headers,
    body,
    error: (body as { error?: Reply["error"] } | undefined)?.error,
    setCookies: res.headers.getSetCookie(),
    requestId: res.headers.get("x-request-id") ?? "",
  };
}

beforeAll(async () => {
  header = await conditions();
  database = await createTestDatabase();
  stage = await stageAiGateway(database.db);
  cookie = await adminCookie(stage);
  const setup = await setupReadyGateway(stage);
  appToken = setup.token;
}, 60_000);

afterAll(async () => {
  await stage.stop();
  await database.close();
});

describe("AI 网关：读接口、配置写接口与中继开销（毫秒）", () => {
  it("读接口（预算 p95 ≤ 100 ms）：config、providers、routes、apps、health、usage、capabilities", async () => {
    console.log(`PERF 条件 ${header}`);
    const getAdmin = (path: string) => () => callAdmin(stage, path, { cookie });
    const getCap = async () =>
      toReply(await callRelayRaw(stage, GW.capabilities, { method: "GET", token: appToken }));

    const cases: Array<[string, () => Promise<Reply>]> = [
      ["GET /config", getAdmin(GW.config)],
      ["GET /providers", getAdmin(GW.providers)],
      ["GET /routes", getAdmin(GW.routes)],
      ["GET /apps", getAdmin(GW.apps)],
      ["GET /health", getAdmin(GW.health)],
      ["GET /usage", getAdmin(GW.usage)],
      ["GET /capabilities", getCap],
    ];

    const measured: Named[] = [];
    for (const [label, fn] of cases) {
      const samples = await fireTimes(SAMPLES + WARMUP, fn);
      allStatus(samples, 200);
      measured.push([label, stats(steady(samples, WARMUP))]);
    }
    console.log(block("AI 网关 读接口（毫秒；预算 p95 ≤ 100）", measured));
    for (const [, numbers] of measured) expect(numbers.p95, "宽线").toBeLessThan(WIDE_MS);
  }, 60_000);

  it("写接口（预算 p95 ≤ 200 ms）与本地假上游非流式中继开销", async () => {
    let toggle = false;
    const writes = await fireTimes(SAMPLES + WARMUP, () => {
      toggle = !toggle;
      return callAdmin(stage, GW.config, {
        method: "PATCH",
        cookie,
        body: { strictModels: toggle },
      });
    });
    allStatus(writes, 200);
    await callAdmin(stage, GW.config, { method: "PATCH", cookie, body: { strictModels: false } });

    const relays = await fireTimes(SAMPLES + WARMUP, async () =>
      toReply(
        await callRelayRaw(stage, GW.chatCompletions, {
          token: appToken,
          body: { model: "text", messages: [{ role: "user", content: "perf" }] },
        }),
      ),
    );
    allStatus(relays, 200);

    const measured: Named[] = [
      ["PATCH /config", stats(steady(writes, WARMUP))],
      ["POST /relay/chat/completions（本地假上游）", stats(steady(relays, WARMUP))],
    ];
    console.log(block("AI 网关 写接口与中继（毫秒）", measured));
    for (const [, numbers] of measured) expect(numbers.p95, "宽线").toBeLessThan(WIDE_MS);
  }, 60_000);
});
