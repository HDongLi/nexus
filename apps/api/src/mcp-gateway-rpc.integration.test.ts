import type { DatabaseHandle } from "@nexus/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { shutdownApp } from "./shutdown.ts";
import { boot, call, createTestDatabase, type TestApp } from "./testing/kit.ts";
import {
  CUSTOM_HEADER_SECRET,
  FIXTURE_PEM_BLOCK,
  rpcCall,
  startRealHttpMcpUpstream,
  UPSTREAM_SECRET,
  type RealUpstreamMcpServer,
} from "./testing/mcp-gateway-upstream.ts";
import { actors, projectRoots, seedProject, type Sessions } from "./testing/projects.ts";

/**
 * 统一 Skill & MCP 反向代理安全网关真上游闭环集成测试（2026-12-11 T-0127，设计 §6.2；严守单文件 ≤ 400 行）。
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
    mcpGatewayConfig: { secretKey: "integration-test-mcp-gateway-cipher-key", allowLoopback: true },
    mcpGateway: { tuning: { maxRpcBodyBytes: 4096, upstreamTimeoutMs: 400 } },
  });
  cast = await actors(database.db, stage.app);
}, 60_000);

afterAll(async () => {
  await upstream.close();
  await shutdownApp(stage, database);
  await roots.removeAll();
});

describe("mcp-gateway 真 HTTP MCP 上游全链路闭环集成测试", () => {
  it("两级目录装配、代持密钥零泄露、202 空体握手、prompts/tools 代理、双向凭据安检与文献馆审计留痕", async () => {
    const projectA = await seedProject(database.db, {
      slug: "proj-alpha",
      createdById: cast.alice.user.id,
    });
    const projectB = await seedProject(database.db, {
      slug: "proj-beta",
      createdById: cast.bob.user.id,
    });

    // 1. 系统管理员登记全局 Skill、带代持密钥的全局 HTTP MCP 与全局受控 stdio MCP
    const gSkillRes = await call(stage.app, "/api/v1/mcp-gateway/catalog/skills", {
      method: "POST",
      cookie: cast.chief.cookie,
      body: {
        slug: "review-guide",
        title: "全局审查规约",
        description: "全局基线版本",
        contentMarkdown: "# Global Review\n遵循全局编码基线。",
      },
    });
    expect(gSkillRes.status).toBe(201);
    const globalSkillId = (gSkillRes.body as { skill: { id: string } }).skill.id;

    const gHttpRes = await call(stage.app, "/api/v1/mcp-gateway/catalog/servers", {
      method: "POST",
      cookie: cast.chief.cookie,
      body: {
        slug: "shared-tools",
        title: "全局共享 HTTP 工具源",
        transport: "http",
        url: upstream.mcpUrl,
        secretValue: UPSTREAM_SECRET,
      },
    });
    expect(gHttpRes.status).toBe(201);
    const gHttpServer = (
      gHttpRes.body as { server: { id: string; hasSecret: boolean; secretMask: string } }
    ).server;
    expect(gHttpServer.hasSecret).toBe(true);
    expect(gHttpServer.secretMask).toBe("••••8821");
    expect(JSON.stringify(gHttpRes.body)).not.toContain(UPSTREAM_SECRET);

    const cipherRows = await database.db.execute(
      sql`select secret_cipher from mcp_gateway_global_servers where id = ${gHttpServer.id}::uuid`,
    );
    const storedCipher = String((cipherRows.rows[0] as { secret_cipher: string }).secret_cipher);
    expect(storedCipher.startsWith("v1:")).toBe(true);
    expect(storedCipher).not.toContain(UPSTREAM_SECRET);

    const gStdioRes = await call(stage.app, "/api/v1/mcp-gateway/catalog/servers", {
      method: "POST",
      cookie: cast.chief.cookie,
      body: {
        slug: "local-only-stdio",
        title: "仅限本机 OpenHands 的 stdio",
        transport: "stdio",
        command: "node",
        args: ["mcp-local.js"],
      },
    });
    expect(gStdioRes.status).toBe(201);
    const gStdioId = (gStdioRes.body as { server: { id: string } }).server.id;

    // 2. 工程 A 管理员勾选全局能力，校验工程 Skill 422 凭据拦截、工程 stdio 400 与 SSRF 400 拦截
    const bindRes = await call(stage.app, `/api/v1/mcp-gateway/projects/${projectA.id}/bindings`, {
      method: "PUT",
      cookie: cast.alice.cookie,
      body: { globalSkillIds: [globalSkillId], globalServerIds: [gHttpServer.id, gStdioId] },
    });
    expect(bindRes.status).toBe(200);

    const dirtySkillRes = await call(
      stage.app,
      `/api/v1/mcp-gateway/projects/${projectA.id}/skills`,
      {
        method: "POST",
        cookie: cast.alice.cookie,
        body: {
          slug: "leaked-skill",
          title: "违规规约",
          contentMarkdown: `# Bad\n${FIXTURE_PEM_BLOCK}`,
        },
      },
    );
    expect(dirtySkillRes.status).toBe(422);
    expect(dirtySkillRes.error?.code).toBe("mcp_gateway_skill_credential_blocked");

    const overrideSkillRes = await call(
      stage.app,
      `/api/v1/mcp-gateway/projects/${projectA.id}/skills`,
      {
        method: "POST",
        cookie: cast.alice.cookie,
        body: {
          slug: "review-guide",
          title: "工程 Alpha 定制审查规约",
          description: "工程专属覆盖版本",
          contentMarkdown: "# Alpha Custom Review\n严格核验单向依赖铁律。",
        },
      },
    );
    expect(overrideSkillRes.status).toBe(201);

    const projStdioRes = await call(
      stage.app,
      `/api/v1/mcp-gateway/projects/${projectA.id}/servers`,
      {
        method: "POST",
        cookie: cast.alice.cookie,
        body: { slug: "bad-stdio", title: "违规 stdio", transport: "stdio", url: upstream.mcpUrl },
      },
    );
    expect(projStdioRes.status).toBe(400);
    expect(projStdioRes.error?.code).toBe("invalid_request");

    for (const badUrl of [
      "http://169.254.169.254/latest/meta-data/",
      "http://[::ffff:169.254.169.254]/mcp",
    ]) {
      const ssrfRes = await call(stage.app, `/api/v1/mcp-gateway/projects/${projectA.id}/servers`, {
        method: "POST",
        cookie: cast.alice.cookie,
        body: { slug: "ssrf-attempt", title: "SSRF 探测", url: badUrl },
      });
      expect(ssrfRes.status, badUrl).toBe(400);
      expect(ssrfRes.error?.code, badUrl).toBe("mcp_gateway_ssrf_blocked");
    }

    const customSrvRes = await call(
      stage.app,
      `/api/v1/mcp-gateway/projects/${projectA.id}/servers`,
      {
        method: "POST",
        cookie: cast.alice.cookie,
        body: {
          slug: "alpha-ops",
          title: "工程专属 HTTP 工具源",
          url: `${upstream.baseUrl}/custom-mcp`,
          authHeaderName: "X-Upstream-Key",
          secretValue: CUSTOM_HEADER_SECRET,
        },
      },
    );
    expect(customSrvRes.status).toBe(201);
    expect(JSON.stringify(customSrvRes.body)).not.toContain(CUSTOM_HEADER_SECRET);

    await call(stage.app, `/api/v1/mcp-gateway/projects/${projectA.id}/servers`, {
      method: "POST",
      cookie: cast.alice.cookie,
      body: { slug: "redirect-srv", title: "重定向测试源", url: upstream.redirectUrl },
    });

    const tokenRes = await call(stage.app, `/api/v1/mcp-gateway/projects/${projectA.id}/tokens`, {
      method: "POST",
      cookie: cast.alice.cookie,
      body: { name: "ide-client", rateLimitPerMinute: 25 },
    });
    expect(tokenRes.status).toBe(201);
    const issued = tokenRes.body as { token: { id: string; tokenPrefix: string }; secret: string };
    expect(issued.secret.startsWith("nxgw_")).toBe(true);
    const listTokensRes = await call(
      stage.app,
      `/api/v1/mcp-gateway/projects/${projectA.id}/tokens`,
      {
        cookie: cast.alice.cookie,
      },
    );
    expect(JSON.stringify(listTokensRes.body)).not.toContain(issued.secret);
    const authHeaders = {
      authorization: `Bearer ${issued.secret}`,
      "x-nexus-project-id": projectA.id,
    };

    // 4. 标准 MCP JSON-RPC 2.0 握手与全套调用
    const initRes = await rpcCall(stage.app, authHeaders, {
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    });
    expect(initRes.status).toBe(200);
    expect(initRes.headers.get("cache-control")).toBe("no-store");
    expect(initRes.body).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: { protocolVersion: "2025-06-18", serverInfo: { name: "nexus-mcp-gateway" } },
    });

    // 无 id 的 notifications/initialized 严格返回 202 Accepted 空响应体
    const rawNotifRes = await stage.app.request("/api/v1/mcp-gateway/rpc", {
      method: "POST",
      headers: { host: "127.0.0.1:4261", "content-type": "application/json", ...authHeaders },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(rawNotifRes.status).toBe(202);
    expect(await rawNotifRes.text()).toBe("");

    const promptsList = await rpcCall(stage.app, authHeaders, { id: 2, method: "prompts/list" });
    expect(promptsList.body).toMatchObject({
      jsonrpc: "2.0",
      id: 2,
      result: { prompts: [{ name: "review-guide", title: "工程 Alpha 定制审查规约" }] },
    });

    const promptGet = await rpcCall(stage.app, authHeaders, {
      id: 3,
      method: "prompts/get",
      params: { name: "review-guide" },
    });
    expect(JSON.stringify(promptGet.body)).toContain("Alpha Custom Review");

    const toolsList = await rpcCall(stage.app, authHeaders, { id: 4, method: "tools/list" });
    const listedNames = (
      toolsList.body as { result: { tools: Array<{ name: string }> } }
    ).result.tools.map((t) => t.name);
    expect(listedNames).toEqual(
      expect.arrayContaining([
        "shared-tools__echo_status",
        "shared-tools__dump_fixture_key",
        "alpha-ops__query__status",
      ]),
    );
    expect(listedNames.some((n) => n.startsWith("local-only-stdio__"))).toBe(false);

    const callEcho = await rpcCall(stage.app, authHeaders, {
      id: 5,
      method: "tools/call",
      params: { name: "shared-tools__echo_status", arguments: { note: "clean-ping" } },
    });
    expect(JSON.stringify(callEcho.body)).toContain("upstream_ok:echo_status:clean-ping");
    expect(JSON.stringify(callEcho.body)).not.toContain(UPSTREAM_SECRET);

    const callCustom = await rpcCall(stage.app, authHeaders, {
      id: 6,
      method: "tools/call",
      params: { name: "alpha-ops__query__status", arguments: { tag: "v1" } },
    });
    expect(JSON.stringify(callCustom.body)).toContain("upstream_ok:query__status:v1");
    expect(JSON.stringify(upstream.callLog)).not.toContain(issued.secret);

    // 入参含敏感凭据：在打上游前直接阻断（上游请求计数不增）
    const countBeforeBlocked = upstream.callLog.length;
    const blockedIn = await rpcCall(stage.app, authHeaders, {
      id: 7,
      method: "tools/call",
      params: {
        name: "shared-tools__echo_status",
        arguments: { note: "leaked sk-ant-api03-FAKE00000000000000000000" },
      },
    });
    expect(blockedIn.body).toMatchObject({
      jsonrpc: "2.0",
      id: 7,
      error: { code: -32042, data: { direction: "in" } },
    });
    expect(upstream.callLog).toHaveLength(countBeforeBlocked);

    // 上游返回模拟密钥块夹具：被 inspection 出方向自动脱敏为 [REDACTED:private-key-block]
    const redactedOut = await rpcCall(stage.app, authHeaders, {
      id: 8,
      method: "tools/call",
      params: { name: "shared-tools__dump_fixture_key", arguments: {} },
    });
    const outText = JSON.stringify(redactedOut.body);
    expect(outText).toContain("[REDACTED:private-key-block]");
    expect(outText).not.toContain("FAKE_INTEGRATION_FIXTURE_MATERIAL");

    const timeoutCall = await rpcCall(stage.app, authHeaders, {
      id: 9,
      method: "tools/call",
      params: { name: "shared-tools__slow_hang", arguments: {} },
    });
    expect(timeoutCall.body).toMatchObject({ jsonrpc: "2.0", id: 9, error: { code: -32054 } });

    const redirectCall = await rpcCall(stage.app, authHeaders, {
      id: 10,
      method: "tools/call",
      params: { name: "redirect-srv__any_tool", arguments: {} },
    });
    expect(redirectCall.body).toMatchObject({ jsonrpc: "2.0", id: 10, error: { code: -32052 } });
    expect(JSON.stringify(redirectCall.body)).not.toContain("169.254.169.254");
    expect(JSON.stringify(redirectCall.body)).not.toContain(upstream.baseUrl);

    // 5. EventLog 与文献馆归卷闭环
    const gwEvents = await database.db.execute(
      sql`select type, payload from events where source = 'mcp-gateway' order by id asc`,
    );
    const eventTypes = (gwEvents.rows as Array<{ type: string }>).map((r) => r.type);
    expect(eventTypes).toEqual(
      expect.arrayContaining(["mcp-gateway.token.issued", "mcp-gateway.rpc.called"]),
    );
    expect(JSON.stringify(gwEvents.rows)).not.toContain(UPSTREAM_SECRET);
    expect(JSON.stringify(gwEvents.rows)).not.toContain(issued.secret);

    await stage.literature.service.whenIdle();
    const litRes = await call(stage.app, `/api/v1/literature/cases?projectId=${projectA.id}`, {
      cookie: cast.alice.cookie,
    });
    const litCases = (litRes.body as { cases: Array<{ caseKey: string }> }).cases;
    expect(litCases.some((c) => c.caseKey === `mcp-gateway:${projectA.id}`)).toBe(true);

    // 6. 跨工程 403、超限体 413、分钟限频 429、过期 401 与吊销 401
    const mismatchRes = await rpcCall(
      stage.app,
      { authorization: `Bearer ${issued.secret}`, "x-nexus-project-id": projectB.id },
      { id: 11, method: "ping" },
    );
    expect(mismatchRes.status).toBe(403);
    expect(mismatchRes.error?.code).toBe("mcp_gateway_project_mismatch");

    const oversizeRes = await rpcCall(stage.app, authHeaders, {
      id: 12,
      method: "tools/call",
      params: { name: "shared-tools__echo_status", arguments: { pad: "x".repeat(5_000) } },
    });
    expect(oversizeRes.status).toBe(413);
    expect(oversizeRes.error?.code).toBe("mcp_gateway_payload_too_large");

    const futureIso = new Date(stage.clock.now().getTime() + 120_000).toISOString();
    const tightTokRes = await call(
      stage.app,
      `/api/v1/mcp-gateway/projects/${projectA.id}/tokens`,
      {
        method: "POST",
        cookie: cast.alice.cookie,
        body: { name: "tight-limit", rateLimitPerMinute: 1, expiresAt: futureIso },
      },
    );
    const tightSecret = (tightTokRes.body as { secret: string }).secret;
    const tightAuth = { authorization: `Bearer ${tightSecret}` };

    expect((await rpcCall(stage.app, tightAuth, { id: 1, method: "ping" })).status).toBe(200);
    const rateLimited = await rpcCall(stage.app, tightAuth, { id: 2, method: "ping" });
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.error?.code).toBe("mcp_gateway_rate_limited");

    stage.clock.tick(180_000);
    const expiredHit = await rpcCall(stage.app, tightAuth, { id: 3, method: "ping" });
    expect(expiredHit.status).toBe(401);
    expect(expiredHit.error?.code).toBe("mcp_gateway_token_expired");

    const revokeRes = await call(
      stage.app,
      `/api/v1/mcp-gateway/projects/${projectA.id}/tokens/${issued.token.id}`,
      { method: "DELETE", cookie: cast.alice.cookie },
    );
    expect(revokeRes.status).toBe(200);

    const afterRevoke = await rpcCall(stage.app, authHeaders, { id: 99, method: "ping" });
    expect(afterRevoke.status).toBe(401);
    expect(afterRevoke.error?.code).toBe("mcp_gateway_token_invalid");
  }, 45_000);
});
