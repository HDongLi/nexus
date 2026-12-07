import { isForeignKeyViolation } from "@nexus/db";
import type { DatabaseHandle } from "@nexus/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DEFAULT_KEY_SECRET,
  DEFAULT_KEY_VAR,
  GW,
  callAdmin,
  gatewayEvents,
  stageAiGateway,
  type AiGatewayStage,
} from "./testing/ai-gateway-stage.ts";
import { createTestDatabase } from "./testing/kit.ts";

/**
 * 上游供应商统一单表 CRUD、凭据环境变量校验、目录一致性与外键删除保护集成验收（GW-09..GW-14，2026-12-06）。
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

describe("上游供应商生命周期与不变式（GW-09..GW-14）", () => {
  it("大小写仅差异 slug 冲突回 409；非法 URL 与非白名单环境变量名回 400；credentialSet 实时反映且零密钥外泄", async () => {
    for (const bad of [
      { slug: "bad1", name: "Bad", baseUrl: "ftp://example.com/v1" },
      { slug: "bad2", name: "Bad", baseUrl: "https://example.com/v1?k=1" },
      { slug: "bad3", name: "Bad", baseUrl: "https://user:pass@example.com/v1" },
      { slug: "bad4", name: "Bad", baseUrl: stage.fake.url, apiKeyEnvVar: "DATABASE_URL" },
      { slug: "bad5", name: "Bad", baseUrl: stage.fake.url, apiKeyEnvVar: "OPENAI_API_KEY" },
    ]) {
      const r = await callAdmin(stage, GW.providers, { method: "POST", body: bad });
      expect(r.status, JSON.stringify(bad)).toBe(400);
    }

    const p1 = await callAdmin(stage, GW.providers, {
      method: "POST",
      body: {
        slug: "Provider-A",
        name: "供应商甲",
        baseUrl: `${stage.fake.url}/`,
        apiKeyEnvVar: DEFAULT_KEY_VAR,
        models: ["model-b", "model-a", "model-a"],
      },
    });
    expect(p1.status).toBe(201);
    const providerA = (p1.body as { provider: Record<string, unknown> }).provider;
    expect(providerA).toMatchObject({
      slug: "provider-a",
      baseUrl: stage.fake.url,
      apiKeyEnvVar: DEFAULT_KEY_VAR,
      credentialSet: true,
      models: ["model-a", "model-b"],
      isDefault: false,
      referencedCapabilities: [],
      referencedByCount: 0,
    });
    expect(JSON.stringify(p1.body)).not.toContain(DEFAULT_KEY_SECRET);

    // 大小写仅差异重复创建回 409 ai_gateway_provider_slug_taken
    const dup = await callAdmin(stage, GW.providers, {
      method: "POST",
      body: { slug: "provider-a", name: "重复", baseUrl: stage.fake.url },
    });
    expect(dup.status).toBe(409);
    expect(dup.error?.code).toBe("ai_gateway_provider_slug_taken");

    // 未配置的环境变量 credentialSet=false
    const p2 = await callAdmin(stage, GW.providers, {
      method: "POST",
      body: {
        slug: "provider-b",
        name: "供应商乙",
        baseUrl: stage.fake.url,
        apiKeyEnvVar: "AI_GATEWAY_KEY_UNSET",
      },
    });
    expect(p2.status).toBe(201);
    expect((p2.body as { provider: { credentialSet: boolean } }).provider.credentialSet).toBe(
      false,
    );
  });

  it("清单引用状态、目录一致性冲突 409、被引用/缺省禁删 409 与底层外键 RESTRICT 兜底（GW-12..GW-14）", async () => {
    const listBefore = (await callAdmin(stage, GW.providers)).body as {
      providers: Array<{ id: string; slug: string }>;
    };
    const idA = listBefore.providers.find((p) => p.slug === "provider-a")!.id;
    const idB = listBefore.providers.find((p) => p.slug === "provider-b")!.id;

    // 设乙为缺省，路由 text 指名甲的 model-a
    expect(
      (await callAdmin(stage, GW.config, { method: "PATCH", body: { defaultProviderId: idB } }))
        .status,
    ).toBe(200);
    expect(
      (
        await callAdmin(stage, GW.route("text"), {
          method: "PUT",
          body: { model: "model-a", providerId: idA },
        })
      ).status,
    ).toBe(200);

    // GW-12：甲 referencedByCount=1 且带 text；乙 isDefault=true
    const listed = (await callAdmin(stage, GW.providers)).body as {
      providers: Array<{
        id: string;
        isDefault: boolean;
        referencedCapabilities: string[];
        referencedByCount: number;
      }>;
    };
    expect(listed.providers.find((p) => p.id === idA)).toMatchObject({
      isDefault: false,
      referencedCapabilities: ["text"],
      referencedByCount: 1,
    });
    expect(listed.providers.find((p) => p.id === idB)).toMatchObject({
      isDefault: true,
      referencedCapabilities: [],
      referencedByCount: 0,
    });

    // GW-13：把甲的 models 改成不含 model-a 的非空清单 -> 409 点名 text
    const conflict = await callAdmin(stage, GW.provider(idA), {
      method: "PATCH",
      body: { models: ["model-b"] },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.error?.code).toBe("ai_gateway_provider_models_conflict");
    expect(conflict.error?.details).toEqual({ capabilities: ["text"] });

    // 把甲的 models 清空 []（退回自由手填）允许；原值重发 200 不发事件
    expect(
      (await callAdmin(stage, GW.provider(idA), { method: "PATCH", body: { models: [] } })).status,
    ).toBe(200);
    const evCount = (await gatewayEvents(stage.db, "ai-gateway.provider.updated")).length;
    expect(
      (await callAdmin(stage, GW.provider(idA), { method: "PATCH", body: { models: [] } })).status,
    ).toBe(200);
    expect((await gatewayEvents(stage.db, "ai-gateway.provider.updated")).length).toBe(evCount);

    // GW-14：被路由引用时删甲 -> 409；设为缺省时删乙 -> 409
    const delA = await callAdmin(stage, GW.provider(idA), { method: "DELETE" });
    expect(delA.status).toBe(409);
    expect(delA.error?.code).toBe("ai_gateway_provider_in_use");
    expect(delA.error?.details).toEqual({ isDefault: false, capabilities: ["text"] });

    const delB = await callAdmin(stage, GW.provider(idB), { method: "DELETE" });
    expect(delB.status).toBe(409);
    expect(delB.error?.code).toBe("ai_gateway_provider_in_use");
    expect(delB.error?.details).toEqual({ isDefault: true, capabilities: [] });

    // 绕过服务直删表行被库外键 ON DELETE RESTRICT 拒绝（SQLSTATE 23001/23503）
    const fkErr = await stage.db
      .execute(sql`delete from ai_gateway_providers where id = ${idA}`)
      .catch((e: unknown) => e);
    expect(isForeignKeyViolation(fkErr)).toBe(true);

    // 解除引用与缺省后再删均回 200
    expect((await callAdmin(stage, GW.route("text"), { method: "DELETE" })).status).toBe(200);
    expect(
      (await callAdmin(stage, GW.config, { method: "PATCH", body: { defaultProviderId: null } }))
        .status,
    ).toBe(200);
    expect((await callAdmin(stage, GW.provider(idA), { method: "DELETE" })).status).toBe(200);
    expect((await callAdmin(stage, GW.provider(idB), { method: "DELETE" })).status).toBe(200);
  });
});
