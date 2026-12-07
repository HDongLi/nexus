import { createAiGatewayRepo } from "@nexus/ai-gateway";
import type { DatabaseHandle } from "@nexus/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  GW,
  adminId,
  callAdmin,
  callRelayRaw,
  gatewayEvents,
  setupReadyGateway,
  stageAiGateway,
  type AiGatewayStage,
} from "./testing/ai-gateway-stage.ts";
import { createTestDatabase } from "./testing/kit.ts";

/**
 * 网关总配置落库、缺省值、原子局部更新与读失败保护集成验收（GW-07、GW-08，2026-12-06）。
 */

let database: DatabaseHandle;

beforeAll(async () => {
  database = await createTestDatabase();
}, 30_000);

afterAll(async () => {
  await database.close();
});

describe("总配置落库、跨重启持久化与原子局部更新（GW-07、GW-08）", () => {
  it("首次启动返回缺省值；单改一键不动他键；原值重发 200 不发事件；停用立拒中继 503；重建应用配置仍在", async () => {
    const stage1 = await stageAiGateway(database.db);
    try {
      const initial = await callAdmin(stage1, GW.config);
      expect(initial.status).toBe(200);
      expect(initial.body).toMatchObject({
        config: {
          enabled: false,
          defaultProviderId: null,
          defaultCapability: "text",
          strictModels: false,
        },
      });

      const { token } = await setupReadyGateway(stage1);
      const eventsBefore = (await gatewayEvents(stage1.db, "ai-gateway.config.updated")).length;

      // 原值重发：回 200，不写库、不发事件
      const noop = await callAdmin(stage1, GW.config, {
        method: "PATCH",
        body: { enabled: true },
      });
      expect(noop.status).toBe(200);
      expect((await gatewayEvents(stage1.db, "ai-gateway.config.updated")).length).toBe(
        eventsBefore,
      );

      // 单改 strictModels：其他字段保持不变，发 1 条事件且 changes 仅含 strictModels
      const patched = await callAdmin(stage1, GW.config, {
        method: "PATCH",
        body: { strictModels: true },
        requestId: "req-cfg-patch",
      });
      expect(patched.status).toBe(200);
      expect(patched.body).toMatchObject({
        config: { enabled: true, strictModels: true, defaultCapability: "text" },
      });
      const events = await gatewayEvents(stage1.db, "ai-gateway.config.updated");
      const last = events.at(-1)!;
      expect(last.trace_id).toBe("req-cfg-patch");
      expect(last.payload).toEqual({
        actorId: await adminId(stage1),
        changes: { strictModels: { from: false, to: true } },
      });

      // 不存在的 defaultProviderId -> 400
      const badProv = await callAdmin(stage1, GW.config, {
        method: "PATCH",
        body: { defaultProviderId: "99999999-0000-4000-8000-000000000009" },
      });
      expect(badProv.status).toBe(400);
      expect(badProv.error?.code).toBe("invalid_request");

      // 路由表非空（已有 text）时把 defaultCapability 改成不存在的 ocr -> 400
      const badCap = await callAdmin(stage1, GW.config, {
        method: "PATCH",
        body: { defaultCapability: "ocr" },
      });
      expect(badCap.status).toBe(400);
      expect(badCap.error?.code).toBe("invalid_request");

      // 停用后下一次中继立即回 503 ai_gateway_disabled
      expect(
        (await callAdmin(stage1, GW.config, { method: "PATCH", body: { enabled: false } })).status,
      ).toBe(200);
      const denied = await callRelayRaw(stage1, GW.chatCompletions, {
        token,
        body: { model: "text", messages: [{ role: "user", content: "hi" }] },
      });
      expect(denied.status).toBe(503);
      expect(((await denied.json()) as { error: { code: string } }).error.code).toBe(
        "ai_gateway_disabled",
      );

      // 启用后重建应用（reset: false）验证配置持久化
      await callAdmin(stage1, GW.config, { method: "PATCH", body: { enabled: true } });
    } finally {
      await stage1.stop();
    }

    const stage2: AiGatewayStage = await stageAiGateway(database.db, { reset: false });
    try {
      const persisted = await callAdmin(stage2, GW.config);
      expect(persisted.status).toBe(200);
      expect(persisted.body).toMatchObject({
        config: { enabled: true, strictModels: true, defaultCapability: "text" },
      });
    } finally {
      await stage2.stop();
    }
  });

  it("仓储读配置抛错时拒绝写入回 500 且原配置不变（GW-08）", async () => {
    const baseRepo = createAiGatewayRepo();
    let failRead = false;
    const stage = await stageAiGateway(database.db, {
      aiGateway: {
        repo: {
          ...baseRepo,
          async readConfigForUpdate(tx) {
            if (failRead) throw new Error("simulated db read failure");
            return baseRepo.readConfigForUpdate(tx);
          },
        },
      },
    });
    try {
      await callAdmin(stage, GW.config, { method: "PATCH", body: { strictModels: true } });
      failRead = true;
      const errReply = await callAdmin(stage, GW.config, {
        method: "PATCH",
        body: { strictModels: false },
      });
      expect(errReply.status).toBe(500);
      expect(errReply.error?.code).toBe("internal_error");

      failRead = false;
      const after = await callAdmin(stage, GW.config);
      expect(after.body).toMatchObject({ config: { strictModels: true } });
    } finally {
      await stage.stop();
    }
  });
});
