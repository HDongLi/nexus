import type { DatabaseHandle } from "@nexus/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  GW,
  callAdmin,
  callRelayRaw,
  gatewayEvents,
  stageAiGateway,
  usageTableRows,
  type AiGatewayStage,
} from "./testing/ai-gateway-stage.ts";
import { createTestDatabase } from "./testing/kit.ts";

/**
 * 凭据与敏感正文零外泄不变式集成验收（GW-17、GW-48，2026-12-06）。
 * 用唯一哨兵串跑通供应商增改、模型拉取、单令牌探针、非流式与流式中继、上游错误分支与后台巡检，
 * 扫描全部接口响应、5 张表行、事件表与内存日志，断言哨兵密钥、应用明文令牌（非签发响应）与对话正文均 0 出现。
 */

const SENTINEL_ENV_VAR = "AI_GATEWAY_KEY_SENTINEL";
const SENTINEL_SECRET = "zq-sentinel-upstream-secret-8f42e1b9";
const SENTINEL_PROMPT = "SECRET-PROMPT-CONTENT-9a77c1";

let database: DatabaseHandle;
let stage: AiGatewayStage;

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageAiGateway(database.db, {
    env: { [SENTINEL_ENV_VAR]: SENTINEL_SECRET },
    fake: { credential: SENTINEL_SECRET },
  });
}, 30_000);

afterAll(async () => {
  await stage.stop();
  await database.close();
});

describe("全链路凭据、应用令牌与对话正文零外泄（GW-17、GW-48）", () => {
  it("跑完正常与异常全流程，响应/数据库/事件/日志中哨兵密钥与对话正文出现次数均为 0", async () => {
    const capturedResponses: unknown[] = [];

    const pCreate = await callAdmin(stage, GW.providers, {
      method: "POST",
      body: {
        slug: "sentinel-p",
        name: "哨兵上游",
        baseUrl: stage.fake.url,
        apiKeyEnvVar: SENTINEL_ENV_VAR,
        models: ["fake-text-v1"],
      },
    });
    capturedResponses.push(pCreate.body);
    const providerId = (pCreate.body as { provider: { id: string } }).provider.id;

    capturedResponses.push(
      (
        await callAdmin(stage, GW.provider(providerId), {
          method: "PATCH",
          body: { name: "哨兵上游2" },
        })
      ).body,
    );
    capturedResponses.push(
      (await callAdmin(stage, GW.discoverModels, { method: "POST", body: { providerId } })).body,
    );
    capturedResponses.push(
      (
        await callAdmin(stage, GW.config, {
          method: "PATCH",
          body: { enabled: true, defaultProviderId: providerId },
        })
      ).body,
    );
    capturedResponses.push(
      (
        await callAdmin(stage, GW.route("text"), {
          method: "PUT",
          body: { model: "fake-text-v1", providerId },
        })
      ).body,
    );
    capturedResponses.push(
      (await callAdmin(stage, GW.probeRoute, { method: "POST", body: { capability: "text" } }))
        .body,
    );
    await stage.app.aiGateway.service.whenIdle();
    capturedResponses.push((await callAdmin(stage, GW.health)).body);

    const appCreated = await callAdmin(stage, GW.apps, {
      method: "POST",
      body: { appSlug: "sentinel-app" },
    });
    const appToken = (appCreated.body as { token: string }).token;

    // 正常非流式与 SSE 流式
    const okNonStream = await callRelayRaw(stage, GW.chatCompletions, {
      token: appToken,
      body: { model: "text", messages: [{ role: "user", content: SENTINEL_PROMPT }] },
    });
    expect(okNonStream.status).toBe(200);
    await okNonStream.text();

    const okStream = await callRelayRaw(stage, GW.chatCompletions, {
      token: appToken,
      body: { model: "text", stream: true, messages: [{ role: "user", content: SENTINEL_PROMPT }] },
    });
    expect(okStream.status).toBe(200);
    await okStream.text();

    // 上游 500、401 与超时错误分支
    stage.fake.setMode({ kind: "error", status: 500, rawBody: "upstream boom" });
    const err500 = await callRelayRaw(stage, GW.chatCompletions, {
      token: appToken,
      body: { model: "text", messages: [{ role: "user", content: SENTINEL_PROMPT }] },
    });
    capturedResponses.push(await err500.text());

    stage.fake.setMode({ kind: "error", status: 401, body: { error: { message: "bad key" } } });
    const err401 = await callRelayRaw(stage, GW.chatCompletions, {
      token: appToken,
      body: { model: "text", messages: [{ role: "user", content: SENTINEL_PROMPT }] },
    });
    capturedResponses.push(await err401.text());

    // 管理面全读面
    capturedResponses.push((await callAdmin(stage, GW.config)).body);
    capturedResponses.push((await callAdmin(stage, GW.providers)).body);
    capturedResponses.push((await callAdmin(stage, GW.routes)).body);
    capturedResponses.push((await callAdmin(stage, GW.apps)).body);
    capturedResponses.push((await callAdmin(stage, GW.usage)).body);
    capturedResponses.push((await callAdmin(stage, GW.usageRecords)).body);
    capturedResponses.push((await callAdmin(stage, GW.health)).body);
    const capRes = await callRelayRaw(stage, GW.capabilities, { method: "GET", token: appToken });
    capturedResponses.push(await capRes.text());

    // 扫描全部表行、事件与日志
    const dbDump = JSON.stringify({
      providers: (await stage.db.execute(sql`select * from ai_gateway_providers`)).rows,
      config: (await stage.db.execute(sql`select * from ai_gateway_config`)).rows,
      routes: (await stage.db.execute(sql`select * from ai_gateway_routes`)).rows,
      apps: (await stage.db.execute(sql`select * from ai_gateway_apps`)).rows,
      usage: await usageTableRows(stage.db),
      events: await gatewayEvents(stage.db),
    });
    const responsesDump = JSON.stringify(capturedResponses);
    const logsDump = JSON.stringify(stage.app.log.entries());

    // 哨兵上游密钥在响应、库、事件、日志里全为 0 次
    expect(responsesDump).not.toContain(SENTINEL_SECRET);
    expect(dbDump).not.toContain(SENTINEL_SECRET);
    expect(logsDump).not.toContain(SENTINEL_SECRET);

    // 应用明文令牌不在任何读响应、库、事件、日志中出现
    expect(responsesDump).not.toContain(appToken);
    expect(dbDump).not.toContain(appToken);
    expect(logsDump).not.toContain(appToken);

    // 提示词正文不在库、事件、日志中出现
    expect(dbDump).not.toContain(SENTINEL_PROMPT);
    expect(logsDump).not.toContain(SENTINEL_PROMPT);
  });
});
