import { startFakeUpstream, type FakeUpstream } from "@nexus/ai-gateway";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ALPHA_NODE,
  BETA_NODE,
  BETA_SECRET,
  createDualBridgeWorld,
  httpJson,
  signedM2mCall,
  type DualBridgeWorld,
} from "./testing/face-bridge-stage.ts";

/**
 * 双独立 PGlite 实例（Prod + Dev）+ 真实 127.0.0.1 HTTP HMAC-SHA256 跨面 AI 网关遥测同步与
 * 模型路由切换两阶段确认闭环集成测试（2026-12-10 T-0121，设计 3B §4.3、§6.2）。
 */

const HEAVY = 90_000;

let world: DualBridgeWorld;
let primaryUpstream: FakeUpstream;
let backupUpstream: FakeUpstream;

beforeAll(async () => {
  [world, primaryUpstream, backupUpstream] = await Promise.all([
    createDualBridgeWorld(),
    startFakeUpstream({ credential: undefined, models: ["qwen-primary"] }),
    startFakeUpstream({ credential: undefined, models: ["deepseek-backup", "glm-backup"] }),
  ]);
}, HEAVY);

afterAll(async () => {
  await Promise.all([primaryUpstream?.close(), backupUpstream?.close()]);
  await world?.cleanup();
});

describe("双专机跨面修改 Prod 机 ai-gateway 模型路由表与文献馆 /why 四层核销闭环", () => {
  it(
    "覆盖部署面 404/403 边界、Prod→Dev 网关健康遥测同步、健康恶化自动建单与同能力 409 互斥、离线退回 pending、并发 CAS 批准防重入、Prod 即时切换生效及 Dev 文献馆 /why L1..L4",
    async () => {
      const prodOrigin = world.prodServer.origin;
      const devOrigin = world.devServer.origin;
      const nowSec = () => Math.floor(world.time.now().getTime() / 1000);

      // 1. 部署面与权限边界核验
      for (const p of ["/api/v1/cybernetics/rules", "/api/v1/bridge/ai-gateway-nodes"]) {
        expect((await httpJson(prodOrigin, p, { cookie: world.prodAdmin.cookie })).status).toBe(
          404,
        );
        expect((await httpJson(devOrigin, p, { cookie: world.devLead.cookie })).status).toBe(403);
      }
      expect(
        (
          await httpJson(devOrigin, "/api/v1/bridge/m2m/ai-gateway-routes", {
            method: "POST",
            body: {},
          })
        ).status,
      ).toBe(404);

      const forgedFromBeta = await signedM2mCall(
        prodOrigin,
        "/api/v1/bridge/m2m/ai-gateway-routes",
        { nodeId: BETA_NODE, secret: BETA_SECRET, timestampSeconds: nowSec(), body: {} },
      );
      expect(forgedFromBeta.status).toBe(401);

      // 数据库级 CHECK 锁死网关路由切换规则 require_approval = true，绕过 API 也无法置 false
      await expect(
        world.devDb.db.execute(
          sql`update cybernetics_rules set require_approval = false where action_kind = 'upsert_ai_gateway_route'`,
        ),
      ).rejects.toThrow();

      // 2. Prod 启用网关、配置主/备供应商与初始 text/embed 能力路由，跑首轮巡检建立 healthy 基线并同步至 Dev
      const enableGw = await httpJson(prodOrigin, "/api/v1/ai-gateway/config", {
        method: "PATCH",
        cookie: world.prodAdmin.cookie,
        body: { enabled: true },
      });
      expect(enableGw.status).toBe(200);

      const p1Res = await httpJson(prodOrigin, "/api/v1/ai-gateway/providers", {
        method: "POST",
        cookie: world.prodAdmin.cookie,
        body: {
          slug: "primary-llm",
          name: "生产主推理集群",
          baseUrl: primaryUpstream.url,
          models: ["qwen-primary"],
        },
      });
      const primaryProviderId = (p1Res.body as { provider: { id: string } }).provider.id;

      const p2Res = await httpJson(prodOrigin, "/api/v1/ai-gateway/providers", {
        method: "POST",
        cookie: world.prodAdmin.cookie,
        body: {
          slug: "backup-llm",
          name: "生产备推理集群",
          baseUrl: backupUpstream.url,
          models: ["deepseek-backup", "glm-backup"],
        },
      });
      const backupProviderId = (p2Res.body as { provider: { id: string } }).provider.id;

      await httpJson(prodOrigin, "/api/v1/ai-gateway/routes/text", {
        method: "PUT",
        cookie: world.prodAdmin.cookie,
        body: {
          providerId: primaryProviderId,
          model: "qwen-primary",
          params: { temperature: 0.2, max_tokens: 2048 },
          note: "初始生产文本主路由",
        },
      });
      await httpJson(prodOrigin, "/api/v1/ai-gateway/routes/embed", {
        method: "PUT",
        cookie: world.prodAdmin.cookie,
        body: { providerId: backupProviderId, model: "glm-backup", note: "辅助探活路由" },
      });

      const settleProdHealth = async () => {
        await world.prodApi.aiGateway.service.whenIdle();
        await world.prodApi.aiGateway.service.runRound();
        await world.prodApi.aiGateway.service.whenIdle();
      };
      await settleProdHealth();
      expect(world.prodApi.aiGateway.service.health().overall).toBe("healthy");
      await world.flushProdToDev();
      await world.devApi.literature.service.syncNow();
      await world.devApi.cybernetics.service.syncNow();

      const nodesBefore = await httpJson(devOrigin, "/api/v1/bridge/ai-gateway-nodes", {
        cookie: world.devAdmin.cookie,
      });
      const alphaSnapBefore = (
        nodesBefore.body as {
          nodes: Array<{
            nodeId: string;
            overallHealth: string;
            routes: Array<{ capability: string; model: string; params: Record<string, unknown> }>;
          }>;
        }
      ).nodes.find((n) => n.nodeId === ALPHA_NODE);
      expect(alphaSnapBefore?.overallHealth).toBe("healthy");
      expect(alphaSnapBefore?.routes.find((r) => r.capability === "text")).toMatchObject({
        model: "qwen-primary",
        params: { temperature: 0.2, maxOutput: 2048 },
      });

      // 3. 模拟 Prod 主推理上游故障（502）→ Prod 健康跃迁为 degraded → 遥测同步至 Dev → Dev 自动生成待确认单
      primaryUpstream.setModels({ status: 502 });
      await settleProdHealth();
      expect(world.prodApi.aiGateway.service.health().overall).toBe("degraded");

      await world.flushProdToDev();
      await world.devApi.literature.service.syncNow();
      await world.devApi.cybernetics.service.syncNow();
      await world.devApi.literature.service.syncNow();

      const approvalsRes = await httpJson(
        devOrigin,
        "/api/v1/cybernetics/approvals?status=pending",
        { cookie: world.devAdmin.cookie },
      );
      const pendingList = approvalsRes.body as {
        pendingCount: number;
        approvals: Array<{
          id: string;
          caseKey: string;
          targetNode: string;
          capability: string | null;
          status: string;
          payload: Record<string, unknown>;
        }>;
      };
      expect(pendingList.pendingCount).toBe(1);
      const autoApproval = pendingList.approvals[0]!;
      expect(autoApproval).toMatchObject({
        caseKey: `gateway:${ALPHA_NODE}`,
        targetNode: ALPHA_NODE,
        capability: "text",
        status: "pending",
      });
      expect(autoApproval.payload).toMatchObject({
        providerId: backupProviderId,
        providerSlug: "backup-llm",
        model: "deepseek-backup",
      });

      // 全空白字段或含 \u0000 文本被契约校验稳定拦在 400（不落入事件校验 500）
      for (const badBody of [
        { targetNode: "   ", capability: "code", providerId: null, model: "m", summary: "ok" },
        {
          targetNode: ALPHA_NODE,
          capability: "code",
          providerId: null,
          model: "m",
          summary: "a\u0000b",
        },
      ]) {
        const badRes = await httpJson(devOrigin, "/api/v1/cybernetics/route-proposals", {
          method: "POST",
          cookie: world.devAdmin.cookie,
          body: badBody,
        });
        expect(badRes.status).toBe(400);
      }

      // 同节点同能力重复主动拟定建单 → 409 cybernetics_approval_in_flight
      const dupProposal = await httpJson(devOrigin, "/api/v1/cybernetics/route-proposals", {
        method: "POST",
        cookie: world.devAdmin.cookie,
        body: {
          targetNode: ALPHA_NODE,
          capability: "text",
          providerId: backupProviderId,
          model: "glm-backup",
          summary: "重复切换请求",
        },
      });
      expect(dupProposal.status).toBe(409);
      expect(dupProposal.error?.code).toBe("cybernetics_approval_in_flight");

      // 不同能力（code）拟定建单成功 201 并可正常驳回
      const codeProposal = await httpJson(devOrigin, "/api/v1/cybernetics/route-proposals", {
        method: "POST",
        cookie: world.devAdmin.cookie,
        body: {
          targetNode: ALPHA_NODE,
          capability: "code",
          providerId: null,
          providerSlug: "backup-llm",
          model: "glm-backup",
          params: { temperature: 0.1, topP: 0.95, maxOutput: 4096 },
          summary: "拟新增代码补全路由",
        },
      });
      expect(codeProposal.status).toBe(201);
      const codeApprovalId = (codeProposal.body as { approval: { id: string } }).approval.id;
      const rejectCode = await httpJson(
        devOrigin,
        `/api/v1/cybernetics/approvals/${codeApprovalId}/reject`,
        { method: "POST", cookie: world.devAdmin.cookie, body: { note: "暂不启用独立代码路由" } },
      );
      expect(rejectCode.status).toBe(200);

      // 4. 模拟 Prod 暂时断网时点批准 → 安全退回 pending 并记 failCount=1 与脱敏 lastError
      world.prodServer.setOffline(true);
      const offlineApprove = await httpJson(
        devOrigin,
        `/api/v1/cybernetics/approvals/${autoApproval.id}/approve`,
        { method: "POST", cookie: world.devAdmin.cookie, body: { note: "断网时尝试下发" } },
      );
      expect(offlineApprove.status).toBe(502);
      expect(offlineApprove.error?.code).toBe("cybernetics_dispatch_failed");

      const afterOffline = (
        (
          await httpJson(devOrigin, "/api/v1/cybernetics/approvals?status=pending", {
            cookie: world.devAdmin.cookie,
          })
        ).body as {
          approvals: Array<{
            id: string;
            status: string;
            failCount: number;
            lastError: string | null;
          }>;
        }
      ).approvals.find((a) => a.id === autoApproval.id);
      expect(afterOffline).toMatchObject({ status: "pending", failCount: 1 });
      expect(afterOffline?.lastError).toBeTruthy();

      // 5. 恢复 Prod 连接并并发发起两次批准：两阶段原子 CAS 保证唯一一次跨面下发，并发第二次回 409
      world.prodServer.setOffline(false);
      const [approveA, approveB] = await Promise.all([
        httpJson(devOrigin, `/api/v1/cybernetics/approvals/${autoApproval.id}/approve`, {
          method: "POST",
          cookie: world.devAdmin.cookie,
          body: { note: "两步确认批准切换至备用集群" },
        }),
        httpJson(devOrigin, `/api/v1/cybernetics/approvals/${autoApproval.id}/approve`, {
          method: "POST",
          cookie: world.devAdmin.cookie,
          body: { note: "并发双击请求" },
        }),
      ]);
      expect([approveA.status, approveB.status].sort()).toEqual([200, 409]);
      const winner = approveA.status === 200 ? approveA : approveB;
      const loser = approveA.status === 409 ? approveA : approveB;
      expect(loser.error?.code).toBe("cybernetics_approval_not_pending");
      expect(winner.body).toMatchObject({
        approval: {
          id: autoApproval.id,
          status: "approved",
          actorId: world.devAdmin.id,
          lastError: null,
        },
      });

      // 6. 验证 Prod 数据库 ai_gateway_routes 已即时切换为备选供应商新模型且发出 ai-gateway.route.upserted
      const prodRouteRow = (
        await world.prodDb.db.execute(
          sql`select capability, provider_id, model, params from ai_gateway_routes where capability = 'text'`,
        )
      ).rows[0] as Record<string, unknown>;
      expect(prodRouteRow).toMatchObject({
        capability: "text",
        provider_id: backupProviderId,
        model: "deepseek-backup",
        params: { temperature: 0.2, max_tokens: 2048 },
      });

      const prodUpserted = (
        await world.prodDb.db.execute(
          sql`select payload from events where type = 'ai-gateway.route.upserted' and subject = 'text' order by id desc`,
        )
      ).rows as Array<{ payload: Record<string, unknown> }>;
      expect(prodUpserted[0]?.payload).toMatchObject({
        actorId: world.devAdmin.id,
        model: "deepseek-backup",
        providerId: backupProviderId,
      });

      await world.flushProdToDev();
      await world.devApi.literature.service.syncNow();

      // 7. 验证 Dev 文献馆同案卷 /why 完整出现 L1 健康异动、L2 规则版本、L3 管理员批准、L4 生效核销四层记录
      const casesRes = await httpJson(devOrigin, "/api/v1/literature/cases", {
        cookie: world.devAdmin.cookie,
      });
      const gatewayCase = (
        casesRes.body as { cases: Array<{ id: string; caseKey: string }> }
      ).cases.find((c) => c.caseKey === `gateway:${ALPHA_NODE}`);
      expect(gatewayCase).toBeDefined();

      const whyRes = await httpJson(devOrigin, `/api/v1/literature/cases/${gatewayCase!.id}/why`, {
        cookie: world.devAdmin.cookie,
      });
      expect(whyRes.status).toBe(200);
      const whyBody = whyRes.body as {
        layers: {
          signal: Array<{ eventType: string }>;
          judgment: Array<{ eventType: string; attributes: Record<string, unknown> }>;
          decision: Array<{
            eventType: string;
            actorId: string | null;
            attributes: Record<string, unknown>;
          }>;
          outcome: Array<{ eventType: string; actorId: string | null }>;
        };
      };
      expect(
        whyBody.layers.signal.some((e) => e.eventType === "face-bridge.gateway.health-changed"),
      ).toBe(true);
      expect(
        whyBody.layers.judgment.some(
          (e) =>
            e.eventType === "cybernetics.evaluation.recorded" &&
            e.attributes.ruleId === "ai-gateway-health-route-switch" &&
            e.attributes.ruleVersion === 1,
        ),
      ).toBe(true);
      expect(
        whyBody.layers.decision.some(
          (e) =>
            e.eventType === "cybernetics.approval.decided" &&
            e.actorId === world.devAdmin.id &&
            e.attributes.decision === "approved",
        ),
      ).toBe(true);
      expect(
        whyBody.layers.outcome.some(
          (e) => e.eventType === "cybernetics.route.applied" && e.actorId === world.devAdmin.id,
        ),
      ).toBe(true);
    },
    HEAVY,
  );
});
