import { createDatabase, runMigrations, type DatabaseHandle } from "@nexus/db";
import { createEventLog } from "@nexus/event-log";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  APPROVAL_CREATED,
  APPROVAL_DECIDED,
  EVALUATION_RECORDED,
  RULE_ID_CRITICAL_MCP_GUARD,
  createCyberneticsGuardrailRepo,
  createCyberneticsModule,
  parseGuardrailRuleConfig,
  type CyberneticsCaller,
  type CyberneticsGuardrailRepo,
  type ToolGuardrailInput,
} from "./index.ts";

/**
 * 控制芯核 MCP 高危工具统一护栏闭环单元测试（2026-12-12 T-0137，设计 §5.3）。
 */

const migrationsFolder = fileURLToPath(new URL("../../apps/api/drizzle", import.meta.url));
const ADMIN: CyberneticsCaller = {
  id: "11111111-1111-4111-8111-111111111111",
  username: "chief",
  displayName: "系统管理员",
  isAdmin: true,
};
const PROJ_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PROJ_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

async function withDb(fn: (dbHandle: DatabaseHandle) => Promise<void>): Promise<void> {
  const dbHandle = await createDatabase({});
  await runMigrations(dbHandle, migrationsFolder);
  try {
    await fn(dbHandle);
  } finally {
    await dbHandle.close();
  }
}

function makeInput(overrides?: Partial<ToolGuardrailInput>): ToolGuardrailInput {
  return {
    projectId: PROJ_A,
    tokenId: randomUUID(),
    tokenPrefix: "nxgw_abc123",
    serverId: randomUUID(),
    serverSlug: "ledger-ops",
    sourceScope: "project",
    toolName: "ledger-ops__transfer_funds",
    rawToolName: "transfer_funds",
    mutability: "critical_write",
    targetObjectTypes: ["external"],
    traceId: "req-guard-1",
    ...overrides,
  };
}

function buildHarness(
  dbHandle: DatabaseHandle,
  overrides?: { guardrailRepo?: CyberneticsGuardrailRepo },
) {
  let currentNow = new Date("2026-12-12T10:00:00.000Z");
  const now = () => currentNow;
  const advanceSec = (sec: number) => {
    currentNow = new Date(currentNow.getTime() + sec * 1_000);
  };
  const eventLog = createEventLog({ db: dbHandle.db });
  const mod = createCyberneticsModule({
    db: dbHandle.db,
    eventLog,
    guardrailRepo: overrides?.guardrailRepo,
    queue: {
      enqueueInternal: async () => ({ kind: "invalid", reason: "unused" }),
      taskFactsOf: async () => undefined,
    },
    gateway: {
      getNodeSnapshot: async () => undefined,
      applyRoute: async () => ({ kind: "rejected", status: 422, message: "unused" }),
    },
    resolveProjectIdBySlug: async () => undefined,
    now,
  });
  return { mod, eventLog, now, advanceSec };
}

describe("控制芯核 MCP 工具统一护栏规则配置与裁决闭环（T-0137）", () => {
  it("parseGuardrailRuleConfig 规范解析目标可变性、模式与有效期", () => {
    expect(parseGuardrailRuleConfig({}, true)).toEqual({
      targetMutabilities: ["critical_write"],
      mode: "require_approval",
      grantTtlSeconds: 3600,
    });
    expect(
      parseGuardrailRuleConfig(
        { targetMutabilities: ["critical_write", "bad"], mode: "deny", grantTtlSeconds: 120 },
        true,
      ),
    ).toEqual({
      targetMutabilities: ["critical_write"],
      mode: "deny",
      grantTtlSeconds: 120,
    });
    expect(parseGuardrailRuleConfig({ mode: "require_approval" }, false).mode).toBe("deny");
    expect(parseGuardrailRuleConfig({ mode: "allow" }, false).mode).toBe("allow");
  });

  it("read_only / reversible_write 零写表放行；critical_write 幂等建单→批准后同作用域有效期内放行→过期再拦；支持 mode=deny 硬阻断", async () => {
    await withDb(async (dbHandle) => {
      const h = buildHarness(dbHandle);
      await h.mod.service.start();
      try {
        // 1. 默认 read_only 与 reversible_write 直接放行，不写评估表也不建审批单
        const ro = await h.mod.service.evaluateToolGuardrail(
          makeInput({ mutability: "read_only", toolName: "ledger-ops__list_rows" }),
        );
        const rw = await h.mod.service.evaluateToolGuardrail(
          makeInput({ mutability: "reversible_write", toolName: "ledger-ops__draft" }),
        );
        expect(ro).toEqual({ verdict: "allow", ruleId: RULE_ID_CRITICAL_MCP_GUARD });
        expect(rw).toEqual({ verdict: "allow", ruleId: RULE_ID_CRITICAL_MCP_GUARD });
        expect(await h.mod.service.listEvaluations({})).toHaveLength(0);

        // 2. critical_write 首次调用建待确认单，二次调用幂等复用同一单号（不重复写评估/审批单）
        const callA = makeInput();
        const first = await h.mod.service.evaluateToolGuardrail(callA);
        expect(first.verdict).toBe("require_approval");
        if (first.verdict !== "require_approval") throw new Error("expected require_approval");
        const second = await h.mod.service.evaluateToolGuardrail(callA);
        expect(second).toMatchObject({
          verdict: "require_approval",
          approvalId: first.approvalId,
          ruleId: RULE_ID_CRITICAL_MCP_GUARD,
        });
        expect((await h.mod.service.listApprovals({ status: "pending" })).pendingCount).toBe(1);

        // 3. 系统管理员批准：不碰 AI 网关，直接落 approved + expiresAt + cybernetics.approval.decided
        const approved = await h.mod.service.approveApproval(ADMIN, first.approvalId, {
          note: "核验通过，放行 1 小时",
        });
        expect(approved).toMatchObject({
          id: first.approvalId,
          status: "approved",
          actionKind: "allow_critical_mcp_tool",
          appliedResult: {
            kind: "mcp_tool_grant",
            projectId: PROJ_A,
            serverSlug: "ledger-ops",
            toolName: "ledger-ops__transfer_funds",
            grantTtlSeconds: 3600,
          },
        });

        // 4. 同 (projectId, toolName) 有效期内放行并记 guardrail_allowed；另一工程仍需独立审批
        const allowed = await h.mod.service.evaluateToolGuardrail(callA);
        expect(allowed).toEqual({
          verdict: "allow",
          ruleId: RULE_ID_CRITICAL_MCP_GUARD,
          approvalId: first.approvalId,
        });
        const otherProj = await h.mod.service.evaluateToolGuardrail(
          makeInput({ projectId: PROJ_B }),
        );
        expect(otherProj.verdict).toBe("require_approval");

        // 5. 超过 3600 秒有效期后同作用域再次被拦截建新单
        h.advanceSec(3601);
        const expired = await h.mod.service.evaluateToolGuardrail(callA);
        expect(expired.verdict).toBe("require_approval");
        if (expired.verdict === "require_approval") {
          expect(expired.approvalId).not.toBe(first.approvalId);
        }

        // 6. 切换规则 mode = "deny" → 版本递增至 v2，高危调用直接硬阻断并记 guardrail_denied
        const bumped = await h.mod.service.updateRule(ADMIN, RULE_ID_CRITICAL_MCP_GUARD, {
          config: {
            targetMutabilities: ["critical_write"],
            mode: "deny",
            grantTtlSeconds: 3600,
          },
        });
        expect(bumped?.version).toBe(2);
        const denied = await h.mod.service.evaluateToolGuardrail(callA);
        expect(denied).toMatchObject({
          verdict: "deny",
          ruleId: RULE_ID_CRITICAL_MCP_GUARD,
        });

        // 7. 停用规则后放行
        await h.mod.service.updateRule(ADMIN, RULE_ID_CRITICAL_MCP_GUARD, { enabled: false });
        expect(await h.mod.service.evaluateToolGuardrail(callA)).toEqual({
          verdict: "allow",
          ruleId: RULE_ID_CRITICAL_MCP_GUARD,
        });

        const evalVerdicts = (await h.mod.service.listEvaluations({})).map((e) => e.verdict);
        expect(evalVerdicts).toEqual(
          expect.arrayContaining(["approval_created", "guardrail_allowed", "guardrail_denied"]),
        );
        const eventTypes = (await h.eventLog.listAfter({ afterId: 0, limit: 200 })).map(
          (e) => e.type,
        );
        expect(eventTypes).toEqual(
          expect.arrayContaining([APPROVAL_CREATED, APPROVAL_DECIDED, EVALUATION_RECORDED]),
        );
      } finally {
        await h.mod.service.shutdown();
      }
    });
  }, 30_000);

  it("并发撞上 mcp_tool_inflight 部分唯一索引时零 25P02 报错并复用既有待确认单", async () => {
    await withDb(async (dbHandle) => {
      const base = createCyberneticsGuardrailRepo();
      let skipOnce = false;
      const h = buildHarness(dbHandle, {
        guardrailRepo: {
          ...base,
          async findInFlightMcpToolApproval(ex, projectId, toolName) {
            if (skipOnce) {
              skipOnce = false;
              return undefined;
            }
            return base.findInFlightMcpToolApproval(ex, projectId, toolName);
          },
        },
      });
      await h.mod.service.start();
      try {
        const req = makeInput();
        const first = await h.mod.service.evaluateToolGuardrail(req);
        if (first.verdict !== "require_approval") throw new Error("expected require_approval");
        skipOnce = true;
        const raced = await h.mod.service.evaluateToolGuardrail(req);
        expect(raced).toMatchObject({
          verdict: "require_approval",
          approvalId: first.approvalId,
        });
      } finally {
        await h.mod.service.shutdown();
      }
    });
  }, 30_000);
});
