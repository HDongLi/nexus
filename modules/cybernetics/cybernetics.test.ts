import { createDatabase, runMigrations, type DatabaseHandle } from "@nexus/db";
import { createEventLog, type EventLog } from "@nexus/event-log";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  APPROVAL_CREATED,
  APPROVAL_DECIDED,
  APPROVAL_FAILED,
  CYBERNETICS_CONSUMER_NAME,
  EVALUATION_RECORDED,
  ROUTE_APPLIED,
  RULE_ID_CRITICAL_MCP_GUARD,
  RULE_ID_GATEWAY_ROUTE_SWITCH,
  RULE_ID_KUMA_HOST_OFFLINE,
  RULE_ID_KUMA_SERVICE_DOWN,
  RULE_UPDATED,
  createCyberneticsApprovalsRepo,
  createCyberneticsModule,
  createCyberneticsRepo,
  cyberneticsErrorCodes,
  type CyberneticsApprovalsRepo,
  type CyberneticsCaller,
  type CyberneticsGatewayPort,
  type CyberneticsQueuePort,
  type GatewayNodeSnapshot,
} from "./index.ts";

/**
 * 控制芯核模块单元测试（仅经 ./index.ts 公开出口在内存 PGlite 上验证；2026-12-10 T-0121，设计 3B §4）。
 */

const migrationsFolder = fileURLToPath(new URL("../../apps/api/drizzle", import.meta.url));
const ADMIN: CyberneticsCaller = {
  id: "11111111-1111-4111-8111-111111111111",
  username: "chief",
  displayName: "系统管理员",
  isAdmin: true,
};
const PRIMARY_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BACKUP_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PROJ_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const GW_DEGRADED = {
  nodeId: "prod-alpha",
  from: "healthy",
  to: "degraded",
  okProviders: 1,
  totalProviders: 2,
};
const DUP_PROPOSAL = {
  targetNode: "prod-alpha",
  capability: "text",
  providerId: BACKUP_ID,
  model: "deepseek-v3",
  summary: "建单测试",
};

async function withTestDb(fn: (dbHandle: DatabaseHandle) => Promise<void>): Promise<void> {
  const dbHandle = await createDatabase({});
  await runMigrations(dbHandle, migrationsFolder);
  try {
    await fn(dbHandle);
  } finally {
    await dbHandle.close();
  }
}

async function eventTypesOf(eventLog: EventLog): Promise<string[]> {
  return (await eventLog.listAfter({ afterId: 0, limit: 500 })).map((e) => e.type);
}

function createHarness(
  dbHandle: DatabaseHandle,
  overrides?: {
    now?: () => Date;
    queue?: CyberneticsQueuePort;
    snapshot?: GatewayNodeSnapshot;
    applyRoute?: CyberneticsGatewayPort["applyRoute"];
    approvalsRepo?: CyberneticsApprovalsRepo;
  },
) {
  let currentNow = new Date("2026-12-10T12:00:00.000Z");
  const now = overrides?.now ?? (() => currentNow);
  const advanceMs = (ms: number) => {
    currentNow = new Date(currentNow.getTime() + ms);
  };
  const eventLog = createEventLog({ db: dbHandle.db });
  const tasks = new Map<string, { id: string; projectId: string; status: string }>();
  const defaultQueue: CyberneticsQueuePort = {
    async enqueueInternal(req) {
      const id = randomUUID();
      tasks.set(id, { id, projectId: req.projectId, status: "waiting" });
      return { kind: "created", taskId: id };
    },
    async taskFactsOf(taskId) {
      return tasks.get(taskId);
    },
  };
  const defaultSnap: GatewayNodeSnapshot = overrides?.snapshot ?? {
    nodeId: "prod-alpha",
    overallHealth: "degraded",
    okProviders: 1,
    totalProviders: 2,
    defaultCapability: "text",
    strictModels: false,
    providers: [
      { id: PRIMARY_ID, slug: "primary-llm", name: "主供应商", models: ["qwen-max"] },
      { id: BACKUP_ID, slug: "backup-llm", name: "备供应商", models: ["deepseek-v3"] },
    ],
    routes: [
      {
        capability: "text",
        model: "qwen-max",
        providerId: PRIMARY_ID,
        providerSlug: "primary-llm",
        params: { temperature: 0.2, maxOutput: 2048 },
        note: "初始路由",
        updatedAt: currentNow.toISOString(),
      },
    ],
  };

  const okRoute: CyberneticsGatewayPort["applyRoute"] = async (req) => ({
    kind: "ok",
    nodeId: req.targetNode,
    route: {
      capability: req.capability,
      model: req.model,
      providerId: req.providerId,
      providerSlug: req.providerSlug ?? "backup-llm",
      params: req.params ?? {},
      note: req.note,
      updatedAt: now().toISOString(),
    },
  });

  const mod = createCyberneticsModule({
    db: dbHandle.db,
    eventLog,
    approvalsRepo: overrides?.approvalsRepo,
    queue: overrides?.queue ?? defaultQueue,
    gateway: {
      getNodeSnapshot: async (node) => (node === defaultSnap.nodeId ? defaultSnap : undefined),
      applyRoute: overrides?.applyRoute ?? okRoute,
    },
    resolveProjectIdBySlug: async (slug) => (slug === "crm" ? PROJ_ID : undefined),
    now,
  });

  return { mod, eventLog, tasks, now, advanceMs, okRoute };
}

describe("内置种子规则、不可变版本链与网关强制确认铁律", () => {
  it("启动幂等灌入 3 条内置规则与 v1 快照；真修改才递增 version；二次启动不覆盖修改且锁死网关路由强制确认", async () => {
    await withTestDb(async (dbHandle) => {
      const h = createHarness(dbHandle);
      await h.mod.service.start();
      try {
        const initial = await h.mod.service.listRules();
        expect(initial.rules.map((r) => r.id)).toEqual([
          RULE_ID_GATEWAY_ROUTE_SWITCH,
          RULE_ID_KUMA_HOST_OFFLINE,
          RULE_ID_KUMA_SERVICE_DOWN,
          RULE_ID_CRITICAL_MCP_GUARD,
        ]);
        const svcId = RULE_ID_KUMA_SERVICE_DOWN;
        const gwId = RULE_ID_GATEWAY_ROUTE_SWITCH;
        const gwRule = initial.rules.find((r) => r.id === gwId)!;
        expect(gwRule).toMatchObject({ requireApproval: true, approvalLocked: true });
        expect(
          (await h.mod.service.updateRule(ADMIN, svcId, { cooldownSeconds: 1800 }))?.version,
        ).toBe(1);
        const bumped = await h.mod.service.updateRule(ADMIN, svcId, { cooldownSeconds: 600 });
        expect(bumped).toMatchObject({ version: 2, cooldownSeconds: 600 });

        await h.mod.service.shutdown();
        const h2 = createHarness(dbHandle);
        await h2.mod.service.start();
        try {
          const rules2 = (await h2.mod.service.listRules()).rules;
          expect(rules2.find((r) => r.id === svcId)?.cooldownSeconds).toBe(600);
          expect(
            (await h2.mod.service.getRuleVersions(svcId))?.versions.map((v) => v.version),
          ).toEqual([2, 1]);
          await expect(
            h2.mod.service.updateRule(ADMIN, gwId, { requireApproval: false }),
          ).rejects.toMatchObject({
            status: 422,
            code: cyberneticsErrorCodes.gatewayApprovalMandatory,
          });
          expect((await eventTypesOf(h2.eventLog)).filter((t) => t === RULE_UPDATED)).toHaveLength(
            1,
          );
        } finally {
          await h2.mod.service.shutdown();
        }
      } finally {
        await h.mod.service.shutdown();
      }
    });
  }, 30_000);
});

describe("三道防循环硬熔断与两阶段原子 CAS 路由切换确认", () => {
  it("整机离线只告警不派码；单服务掉线按序过冷却/跳数/在途三道熔断；待确认单两阶段 CAS 防并发重入与失败安全退回", async () => {
    await withTestDb(async (dbHandle) => {
      let remoteShouldFail = true;
      let applyCount = 0;
      const h = createHarness(dbHandle, {
        applyRoute: async (req) => {
          applyCount += 1;
          if (remoteShouldFail) {
            return { kind: "unreachable", status: 502, message: "生产专机隧道暂时中断" };
          }
          await new Promise((r) => setTimeout(r, 20));
          return h.okRoute(req);
        },
      });
      await h.mod.service.start();

      try {
        const emitTelemetry = async (payload: Record<string, unknown>) => {
          await h.eventLog.emit({
            type: "literature.telemetry.ingested",
            source: "literature",
            payload: {
              entryId: 1,
              caseId: randomUUID(),
              source: "kuma-bridge",
              severity: "critical",
              hostNode: "prod-alpha",
              summary: "HTTP 502",
              causalHop: 0,
              redacted: false,
              ...payload,
            },
            occurredAt: h.now().toISOString(),
          });
          await h.mod.service.syncNow();
        };

        await emitTelemetry({
          caseKey: "kuma:host:prod-alpha",
          correlationKey: "kuma:host:prod-alpha",
          externalId: "h-1",
          kind: "kuma.host.down",
          projectId: null,
          projectSlug: null,
          title: "生产服务器连接中断",
        });
        expect(h.tasks.size).toBe(0);

        const svcBase = {
          caseKey: "kuma:service:prod-alpha:crm",
          correlationKey: "kuma:service:prod-alpha:crm",
          kind: "kuma.service.down",
          projectId: PROJ_ID,
          projectSlug: "crm",
          title: "CRM 服务连续两次无响应",
        };
        await emitTelemetry({ ...svcBase, externalId: "s-1", causalHop: 0 });
        expect(h.tasks.size).toBe(1);
        h.advanceMs(5 * 60_000);
        await emitTelemetry({ ...svcBase, externalId: "s-2", causalHop: 0 });
        h.advanceMs(31 * 60_000);
        await emitTelemetry({ ...svcBase, externalId: "s-3", causalHop: 0 });
        await emitTelemetry({ ...svcBase, externalId: "s-4", causalHop: 3 });
        expect(h.tasks.size).toBe(1);

        const evals = await h.mod.service.listEvaluations({});
        expect(evals.map((e) => e.verdict).reverse()).toEqual([
          "alert_only",
          "auto_executed",
          "breaker_cooldown",
          "breaker_in_flight",
          "breaker_hop_limit",
        ]);

        await h.eventLog.emit({
          type: "face-bridge.gateway.health-changed",
          source: "face-bridge",
          payload: GW_DEGRADED,
          occurredAt: h.now().toISOString(),
        });
        await h.mod.service.syncNow();

        const { approvals, pendingCount } = await h.mod.service.listApprovals({
          status: "pending",
        });
        expect(pendingCount).toBe(1);
        const approval = approvals[0]!;
        expect(approval).toMatchObject({
          targetNode: "prod-alpha",
          capability: "text",
          payload: { model: "deepseek-v3" },
        });

        await expect(h.mod.service.createRouteProposal(ADMIN, DUP_PROPOSAL)).rejects.toMatchObject({
          status: 409,
          code: cyberneticsErrorCodes.approvalInFlight,
        });

        await expect(
          h.mod.service.approveApproval(ADMIN, approval.id, { note: "首次尝试" }),
        ).rejects.toMatchObject({ status: 502, code: cyberneticsErrorCodes.dispatchFailed });
        const reverted = (await h.mod.service.listApprovals({ status: "pending" })).approvals[0]!;
        expect(reverted.failCount).toBe(1);
        expect(reverted.lastError).toContain("隧道暂时中断");

        remoteShouldFail = false;
        const [r1, r2] = await Promise.allSettled([
          h.mod.service.approveApproval(ADMIN, approval.id, { note: "批准切换备用供应商" }),
          h.mod.service.approveApproval(ADMIN, approval.id, { note: "并发重复点击" }),
        ]);
        const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled");
        const rejected = [r1, r2].filter((r) => r.status === "rejected");
        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(1);
        expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
          status: 409,
          code: cyberneticsErrorCodes.approvalNotPending,
        });
        expect(applyCount).toBe(2);

        const types = await eventTypesOf(h.eventLog);
        for (const expected of [
          EVALUATION_RECORDED,
          APPROVAL_CREATED,
          APPROVAL_FAILED,
          APPROVAL_DECIDED,
          ROUTE_APPLIED,
        ]) {
          expect(types).toContain(expected);
        }
      } finally {
        await h.mod.service.shutdown();
      }
    });
  }, 30_000);

  it("事务内真实撞上部分唯一索引不触发 25P02 且正常记 breaker_in_flight 推进游标；阶段 2 抛未预期异常安全退回 pending 不卡死 executing", async () => {
    await withTestDb(async (dbHandle) => {
      const baseApprovalsRepo = createCyberneticsApprovalsRepo();
      let bypassPrecheckOnce = false;
      let throwUnexpectedOnce = true;
      const h = createHarness(dbHandle, {
        approvalsRepo: {
          ...baseApprovalsRepo,
          async findInFlightGatewayApproval(ex, targetNode, capability) {
            if (bypassPrecheckOnce) {
              bypassPrecheckOnce = false;
              return undefined;
            }
            return baseApprovalsRepo.findInFlightGatewayApproval(ex, targetNode, capability);
          },
        },
        applyRoute: async (req) => {
          if (throwUnexpectedOnce) {
            throwUnexpectedOnce = false;
            throw new Error("socket hang up unexpectedly");
          }
          return h.okRoute(req);
        },
      });
      await h.mod.service.start();
      try {
        const manual = await h.mod.service.createRouteProposal(ADMIN, DUP_PROPOSAL);
        bypassPrecheckOnce = true;
        await h.eventLog.emit({
          type: "face-bridge.gateway.health-changed",
          source: "face-bridge",
          payload: GW_DEGRADED,
          occurredAt: h.now().toISOString(),
        });
        await h.mod.service.syncNow();

        const evals = await h.mod.service.listEvaluations({});
        expect(evals[0]?.verdict).toBe("breaker_in_flight");
        expect(
          await createCyberneticsRepo().getCursor(dbHandle.db, CYBERNETICS_CONSUMER_NAME),
        ).toBeGreaterThan(0);

        await expect(h.mod.service.approveApproval(ADMIN, manual.id, {})).rejects.toThrow(
          "socket hang up unexpectedly",
        );
        const afterCrash = (await h.mod.service.listApprovals({ status: "pending" })).approvals[0]!;
        expect(afterCrash).toMatchObject({ id: manual.id, status: "pending", failCount: 1 });
        expect(afterCrash.lastError).toContain("socket hang up unexpectedly");

        const recovered = await h.mod.service.approveApproval(ADMIN, manual.id, {
          note: "重试成功",
        });
        expect(recovered?.status).toBe("approved");
      } finally {
        await h.mod.service.shutdown();
      }
    });
  }, 30_000);
});
