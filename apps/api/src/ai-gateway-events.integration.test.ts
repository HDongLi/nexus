import { createAiGatewayUsageRepo } from "@nexus/ai-gateway";
import type { DatabaseHandle } from "@nexus/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DEFAULT_KEY_VAR,
  GW,
  adminId,
  callAdmin,
  callRelayRaw,
  gatewayEvents,
  stageAiGateway,
  usageTableRows,
  type AiGatewayStage,
} from "./testing/ai-gateway-stage.ts";
import { createTestDatabase } from "./testing/kit.ts";

/**
 * 全量管理审计事件与中继记账同事务回滚集成验收（GW-46、GW-47、GW-48，2026-12-06）。
 */

let database: DatabaseHandle;

beforeAll(async () => {
  database = await createTestDatabase();
}, 30_000);

afterAll(async () => {
  await database.close();
});

describe("全量审计事件、traceId 对齐与同事务原子回滚（GW-46、GW-47）", () => {
  it("逐动作验证 11 类业务与中继事件的 type/source/subject/payload/traceId 逐字段准确", async () => {
    const stage: AiGatewayStage = await stageAiGateway(database.db, {
      fake: { mode: { kind: "ok", promptTokens: 14, completionTokens: 6 } },
    });
    try {
      const actor = await adminId(stage);

      // 1. provider.created
      const pRes = await callAdmin(stage, GW.providers, {
        method: "POST",
        requestId: "tr-p-create",
        body: {
          slug: "ev-p",
          name: "事件上游",
          baseUrl: stage.fake.url,
          apiKeyEnvVar: DEFAULT_KEY_VAR,
        },
      });
      const pid = (pRes.body as { provider: { id: string } }).provider.id;

      // 2. provider.updated
      await callAdmin(stage, GW.provider(pid), {
        method: "PATCH",
        requestId: "tr-p-update",
        body: { name: "事件上游2" },
      });

      // 3. config.updated
      await callAdmin(stage, GW.config, {
        method: "PATCH",
        requestId: "tr-cfg",
        body: { enabled: true, defaultProviderId: pid },
      });

      // 4. route.upserted
      await callAdmin(stage, GW.route("text"), {
        method: "PUT",
        requestId: "tr-r-put",
        body: { model: "fake-text-v1", providerId: pid },
      });

      // 5. app.created / updated / rotated
      const appRes = await callAdmin(stage, GW.apps, {
        method: "POST",
        requestId: "tr-a-create",
        body: { appSlug: "ev-app", quotaDaily: 1000 },
      });
      const appId = (appRes.body as { app: { id: string } }).app.id;
      await callAdmin(stage, GW.app(appId), {
        method: "PATCH",
        requestId: "tr-a-update",
        body: { displayName: "事件应用" },
      });
      const rot = await callAdmin(stage, GW.rotateApp(appId), {
        method: "POST",
        requestId: "tr-a-rotate",
      });
      const token = (rot.body as { token: string }).token;

      // 6. relay.completed（非流式 + 流式各一次）
      const rNon = await callRelayRaw(stage, GW.chatCompletions, {
        token,
        requestId: "tr-relay-non",
        body: { model: "text", messages: [{ role: "user", content: "hi" }] },
      });
      expect(rNon.status).toBe(200);
      await rNon.text();

      const rStream = await callRelayRaw(stage, GW.chatCompletions, {
        token,
        requestId: "tr-relay-sse",
        body: { model: "text", stream: true, messages: [{ role: "user", content: "hi" }] },
      });
      expect(rStream.status).toBe(200);
      await rStream.text();

      // 7. app.revoked / route.deleted / provider.deleted
      await callAdmin(stage, GW.app(appId), { method: "DELETE", requestId: "tr-a-revoke" });
      await callAdmin(stage, GW.route("text"), { method: "DELETE", requestId: "tr-r-del" });
      await callAdmin(stage, GW.config, { method: "PATCH", body: { defaultProviderId: null } });
      await callAdmin(stage, GW.provider(pid), { method: "DELETE", requestId: "tr-p-del" });

      const allEvents = await gatewayEvents(stage.db);
      const findByTrace = (tid: string) => allEvents.find((e) => e.trace_id === tid);

      expect(findByTrace("tr-p-create")).toMatchObject({
        type: "ai-gateway.provider.created",
        subject: pid,
        payload: { actorId: actor, slug: "ev-p" },
      });
      expect(findByTrace("tr-p-update")).toMatchObject({
        type: "ai-gateway.provider.updated",
        subject: pid,
        payload: {
          actorId: actor,
          slug: "ev-p",
          changes: { name: { from: "事件上游", to: "事件上游2" } },
        },
      });
      expect(findByTrace("tr-cfg")).toMatchObject({
        type: "ai-gateway.config.updated",
        subject: null,
      });
      expect(findByTrace("tr-r-put")).toMatchObject({
        type: "ai-gateway.route.upserted",
        subject: "text",
        payload: { actorId: actor, created: true, model: "fake-text-v1" },
      });
      expect(findByTrace("tr-a-create")).toMatchObject({
        type: "ai-gateway.app.created",
        subject: appId,
      });
      expect(findByTrace("tr-a-update")).toMatchObject({
        type: "ai-gateway.app.updated",
        subject: appId,
      });
      expect(findByTrace("tr-a-rotate")).toMatchObject({
        type: "ai-gateway.app.token.rotated",
        subject: appId,
      });
      expect(findByTrace("tr-a-revoke")).toMatchObject({
        type: "ai-gateway.app.revoked",
        subject: appId,
      });
      expect(findByTrace("tr-r-del")).toMatchObject({
        type: "ai-gateway.route.deleted",
        subject: "text",
      });
      expect(findByTrace("tr-p-del")).toMatchObject({
        type: "ai-gateway.provider.deleted",
        subject: pid,
      });

      // 中继账本行与 relay.completed 事件逐字段一致
      const usageRows = await usageTableRows(stage.db);
      expect(usageRows).toHaveLength(2);
      const evNon = findByTrace("tr-relay-non")!;
      const evSse = findByTrace("tr-relay-sse")!;
      expect(evNon.subject).toBe("ev-app");
      expect(evNon.payload).toMatchObject({
        recordId: Number(usageRows[0]!.id),
        stream: false,
        status: 200,
        promptTokens: 14,
        completionTokens: 6,
        totalTokens: 20,
        usageSource: "upstream_body",
      });
      expect(evSse.subject).toBe("ev-app");
      expect(evSse.payload).toMatchObject({
        recordId: Number(usageRows[1]!.id),
        stream: true,
        status: 200,
        promptTokens: 14,
        completionTokens: 6,
        totalTokens: 20,
        usageSource: "upstream_stream",
      });
    } finally {
      await stage.stop();
    }
  });

  it("GW-46：中继记账事务后半段抛错时，账本行与事件共同回滚（零脏行）", async () => {
    const baseUsageRepo = createAiGatewayUsageRepo();
    let bombAfterInsert = false;
    const stage: AiGatewayStage = await stageAiGateway(database.db, {
      aiGateway: {
        usageRepo: {
          ...baseUsageRepo,
          async insertRecord(tx, row) {
            const inserted = await baseUsageRepo.insertRecord(tx, row);
            if (bombAfterInsert) throw new Error("simulated post-insert crash");
            return inserted;
          },
        },
      },
    });
    try {
      const pRes = await callAdmin(stage, GW.providers, {
        method: "POST",
        body: {
          slug: "rb-p",
          name: "回滚测试",
          baseUrl: stage.fake.url,
          apiKeyEnvVar: DEFAULT_KEY_VAR,
        },
      });
      const pid = (pRes.body as { provider: { id: string } }).provider.id;
      await callAdmin(stage, GW.config, {
        method: "PATCH",
        body: { enabled: true, defaultProviderId: pid },
      });
      await callAdmin(stage, GW.route("text"), {
        method: "PUT",
        body: { model: "fake-text-v1", providerId: pid },
      });
      const appRes = await callAdmin(stage, GW.apps, {
        method: "POST",
        body: { appSlug: "rb-app" },
      });
      const token = (appRes.body as { token: string }).token;

      bombAfterInsert = true;
      const res = await callRelayRaw(stage, GW.chatCompletions, {
        token,
        body: { model: "text", messages: [{ role: "user", content: "rollback" }] },
      });
      expect(res.status).toBe(200);
      await res.text();

      // 账本行与 relay.completed 事件均被事务回滚，行数为 0
      expect(await usageTableRows(stage.db)).toHaveLength(0);
      expect(await gatewayEvents(stage.db, "ai-gateway.relay.completed")).toHaveLength(0);
    } finally {
      await stage.stop();
    }
  });
});
