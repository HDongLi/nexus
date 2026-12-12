import type { DatabaseHandle } from "@nexus/db";
import { RULE_ID_CRITICAL_MCP_GUARD } from "@nexus/cybernetics";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { shutdownApp } from "./shutdown.ts";
import { boot, call, createTestDatabase, type TestApp } from "./testing/kit.ts";
import {
  CUSTOM_HEADER_SECRET,
  rpcCall,
  startRealHttpMcpUpstream,
  UPSTREAM_SECRET,
  type RealUpstreamMcpServer,
} from "./testing/mcp-gateway-upstream.ts";
import { actors, projectRoots, seedProject, type Sessions } from "./testing/projects.ts";

/**
 * 控制芯核统一高危 MCP 工具护栏真本地上游闭环集成测试（2026-12-12 T-0137，设计 §5.1 & §5.3）：
 * 验证：① 高危关键写（critical_write）被控制芯核物理拦截（零上游请求，JSON-RPC -32044）并幂等建待确认单；
 * ② 系统管理员批准后同一 (projectId, toolName) 作用域有效期内重试放行且记 guardrail_allowed，跨工具/跨工程/过期后重新拦截；
 * ③ 规则切换 mode='deny' 硬阻断返回 JSON-RPC -32043 且零上游请求、记 guardrail_denied 与版本快照；
 * ④ 保留 cybernetics_rules_gateway_approval_mandatory 数据库级必审硬约束。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let upstream: RealUpstreamMcpServer;
let stage: TestApp;
let cast: Sessions;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  const projectsRoot = await roots.fresh();
  upstream = await startRealHttpMcpUpstream();
  stage = await boot({
    db: database.db,
    projectsRoot,
    mcpGatewayConfig: { secretKey: "guardrail-integration-cipher-key", allowLoopback: true },
  });
  cast = await actors(database.db, stage.app);
}, 60_000);

afterAll(async () => {
  await upstream.close();
  await shutdownApp(stage, database);
  await roots.removeAll();
});

describe("控制芯核 × MCP 网关统一工具护栏真上游集成闭环（T-0137）", () => {
  it("覆盖 read_only 放行、critical_write -32044 幂等建单→批准后放行→过期重拦、mode=deny -32043 零上游请求与 DB 必审硬锁", async () => {
    const projectA = await seedProject(database.db, {
      slug: "guard-alpha",
      createdById: cast.alice.user.id,
    });
    const projectB = await seedProject(database.db, {
      slug: "guard-beta",
      createdById: cast.bob.user.id,
    });

    // 1. 核验内置 4 条种子规则及 DB 级 AI 网关必审硬约束原样保留
    const rulesRes = await call(stage.app, "/api/v1/cybernetics/rules", {
      cookie: cast.chief.cookie,
    });
    expect(rulesRes.status).toBe(200);
    const guardRule = (
      rulesRes.body as { rules: Array<{ id: string; actionKind: string; maxHops: number }> }
    ).rules.find((r) => r.id === RULE_ID_CRITICAL_MCP_GUARD);
    expect(guardRule).toMatchObject({
      id: RULE_ID_CRITICAL_MCP_GUARD,
      actionKind: "allow_critical_mcp_tool",
      maxHops: 3,
    });
    await expect(
      database.db.execute(
        sql`update cybernetics_rules set require_approval = false where action_kind = 'upsert_ai_gateway_route'`,
      ),
    ).rejects.toThrow();

    // 2. 为工程 A 注册一个只读服务与一个高危关键写（critical_write）服务，为工程 B 注册同名高危服务并签发令牌
    const roRes = await call(stage.app, `/api/v1/mcp-gateway/projects/${projectA.id}/servers`, {
      method: "POST",
      cookie: cast.alice.cookie,
      body: {
        slug: "safe-query",
        title: "只读查询 MCP",
        url: upstream.mcpUrl,
        secretValue: UPSTREAM_SECRET,
        mutability: "read_only",
        targetObjectTypes: ["project"],
      },
    });
    expect(roRes.status).toBe(201);
    expect((roRes.body as { server: { mutability: string } }).server.mutability).toBe("read_only");

    const critARes = await call(stage.app, `/api/v1/mcp-gateway/projects/${projectA.id}/servers`, {
      method: "POST",
      cookie: cast.alice.cookie,
      body: {
        slug: "prod-ledger",
        title: "高危账本写 MCP",
        url: `${upstream.baseUrl}/custom-mcp`,
        authHeaderName: "X-Upstream-Key",
        secretValue: CUSTOM_HEADER_SECRET,
        mutability: "critical_write",
        targetObjectTypes: ["external", "project"],
      },
    });
    expect(critARes.status).toBe(201);
    expect(critARes.body).toMatchObject({
      server: { mutability: "critical_write", targetObjectTypes: ["external", "project"] },
    });

    const critBRes = await call(stage.app, `/api/v1/mcp-gateway/projects/${projectB.id}/servers`, {
      method: "POST",
      cookie: cast.bob.cookie,
      body: {
        slug: "prod-ledger",
        title: "工程 B 高危账本写 MCP",
        url: `${upstream.baseUrl}/custom-mcp`,
        authHeaderName: "X-Upstream-Key",
        secretValue: CUSTOM_HEADER_SECRET,
        mutability: "critical_write",
      },
    });
    expect(critBRes.status).toBe(201);

    const tokARes = await call(stage.app, `/api/v1/mcp-gateway/projects/${projectA.id}/tokens`, {
      method: "POST",
      cookie: cast.alice.cookie,
      body: { name: "guard-tok-a" },
    });
    const tokBRes = await call(stage.app, `/api/v1/mcp-gateway/projects/${projectB.id}/tokens`, {
      method: "POST",
      cookie: cast.bob.cookie,
      body: { name: "guard-tok-b" },
    });
    const authA = {
      authorization: `Bearer ${(tokARes.body as { secret: string }).secret}`,
      "x-nexus-project-id": projectA.id,
    };
    const authB = {
      authorization: `Bearer ${(tokBRes.body as { secret: string }).secret}`,
      "x-nexus-project-id": projectB.id,
    };

    // 3. read_only 工具直接放行并命中真上游
    const okRead = await rpcCall(stage.app, authA, {
      id: 1,
      method: "tools/call",
      params: { name: "safe-query__echo_status", arguments: { note: "ro-ok" } },
    });
    expect(okRead.status).toBe(200);
    expect(JSON.stringify(okRead.body)).toContain("upstream_ok:echo_status:ro-ok");
    expect(upstream.callLog).toHaveLength(1);

    // 4. critical_write 工具首次调用被控制芯核拦截：零上游请求、回 JSON-RPC -32044、建待确认单
    const callsBeforeBlock = upstream.callLog.length;
    const blocked1 = await rpcCall(stage.app, authA, {
      id: 2,
      method: "tools/call",
      params: { name: "prod-ledger__query__status", arguments: { tag: "write-1" } },
    });
    expect(blocked1.status).toBe(200);
    expect(upstream.callLog).toHaveLength(callsBeforeBlock);
    const err1 = (
      blocked1.body as {
        error: {
          code: number;
          data: { verdict: string; approvalId: string; ruleId: string; mutability: string };
        };
      }
    ).error;
    expect(err1.code).toBe(-32044);
    expect(err1.data).toMatchObject({
      verdict: "require_approval",
      ruleId: RULE_ID_CRITICAL_MCP_GUARD,
      mutability: "critical_write",
    });
    const approvalId = err1.data.approvalId;
    expect(approvalId).toBeTruthy();

    // 重复调用幂等复用同一待确认单，仍零上游请求
    const blocked2 = await rpcCall(stage.app, authA, {
      id: 3,
      method: "tools/call",
      params: { name: "prod-ledger__query__status", arguments: { tag: "write-2" } },
    });
    expect(upstream.callLog).toHaveLength(callsBeforeBlock);
    expect(blocked2.body).toMatchObject({
      error: { code: -32044, data: { approvalId, ruleId: RULE_ID_CRITICAL_MCP_GUARD } },
    });
    const pendingRes = await call(stage.app, "/api/v1/cybernetics/approvals?status=pending", {
      cookie: cast.chief.cookie,
    });
    expect((pendingRes.body as { pendingCount: number }).pendingCount).toBe(1);

    // 5. 系统管理员批准待确认单 → 同 (projectA, prod-ledger__query__status) 重试放行打通真上游
    const approveRes = await call(
      stage.app,
      `/api/v1/cybernetics/approvals/${approvalId}/approve`,
      { method: "POST", cookie: cast.chief.cookie, body: { note: "审批放行本次账本写操作" } },
    );
    expect(approveRes.status).toBe(200);
    expect(approveRes.body).toMatchObject({
      approval: {
        id: approvalId,
        status: "approved",
        actionKind: "allow_critical_mcp_tool",
        appliedResult: { kind: "mcp_tool_grant", projectId: projectA.id },
      },
    });

    const allowedRetry = await rpcCall(stage.app, authA, {
      id: 4,
      method: "tools/call",
      params: { name: "prod-ledger__query__status", arguments: { tag: "approved-ok" } },
    });
    expect(allowedRetry.status).toBe(200);
    expect(JSON.stringify(allowedRetry.body)).toContain("upstream_ok:query__status:approved-ok");
    expect(upstream.callLog).toHaveLength(callsBeforeBlock + 1);

    // 工程 B 调用同名工具仍在独立作用域，被 -32044 拦截且零上游请求
    const countBeforeB = upstream.callLog.length;
    const blockedB = await rpcCall(stage.app, authB, {
      id: 5,
      method: "tools/call",
      params: { name: "prod-ledger__query__status", arguments: { tag: "cross-proj" } },
    });
    expect(upstream.callLog).toHaveLength(countBeforeB);
    expect(blockedB.body).toMatchObject({ error: { code: -32044 } });

    // 拨快时钟超出 3600 秒有效期后，工程 A 再次调用重新被 -32044 拦截
    stage.clock.tick(3_601_000);
    const afterExpire = await rpcCall(stage.app, authA, {
      id: 6,
      method: "tools/call",
      params: { name: "prod-ledger__query__status", arguments: { tag: "expired" } },
    });
    expect(upstream.callLog).toHaveLength(countBeforeB);
    expect(afterExpire.body).toMatchObject({ error: { code: -32044 } });

    // 6. 管理员将规则切换为 mode='deny' 代码级硬阻断 → JSON-RPC -32043、零上游请求、规则版本 v2
    const patchDeny = await call(
      stage.app,
      `/api/v1/cybernetics/rules/${RULE_ID_CRITICAL_MCP_GUARD}`,
      {
        method: "PATCH",
        cookie: cast.chief.cookie,
        body: {
          config: { targetMutabilities: ["critical_write"], mode: "deny", grantTtlSeconds: 3600 },
        },
      },
    );
    expect(patchDeny.status).toBe(200);
    expect((patchDeny.body as { rule: { version: number } }).rule.version).toBe(2);

    const hardDenied = await rpcCall(stage.app, authA, {
      id: 7,
      method: "tools/call",
      params: { name: "prod-ledger__query__status", arguments: { tag: "hard-deny" } },
    });
    expect(hardDenied.status).toBe(200);
    expect(upstream.callLog).toHaveLength(countBeforeB);
    expect(hardDenied.body).toMatchObject({
      jsonrpc: "2.0",
      id: 7,
      error: {
        code: -32043,
        data: {
          verdict: "deny",
          ruleId: RULE_ID_CRITICAL_MCP_GUARD,
          mutability: "critical_write",
        },
      },
    });

    // 7. 核验控制芯核审计评估与 mcp-gateway.rpc.called 事件均完整落账
    const evalAllowed = await call(
      stage.app,
      "/api/v1/cybernetics/evaluations?verdict=guardrail_allowed",
      { cookie: cast.chief.cookie },
    );
    expect((evalAllowed.body as { evaluations: unknown[] }).evaluations.length).toBeGreaterThan(0);

    const evalDenied = await call(
      stage.app,
      "/api/v1/cybernetics/evaluations?verdict=guardrail_denied",
      { cookie: cast.chief.cookie },
    );
    expect(
      (evalDenied.body as { evaluations: Array<{ ruleVersion: number }> }).evaluations[0]
        ?.ruleVersion,
    ).toBe(2);

    const rpcEvents = await database.db.execute(
      sql`select payload->>'outcome' as outcome from events where type = 'mcp-gateway.rpc.called'`,
    );
    const outcomes = (rpcEvents.rows as Array<{ outcome: string }>).map((r) => r.outcome);
    expect(outcomes).toEqual(
      expect.arrayContaining(["ok", "approval_required", "guardrail_denied"]),
    );
  }, 45_000);
});
