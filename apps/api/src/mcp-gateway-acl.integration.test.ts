import type { DatabaseHandle } from "@nexus/db";
import { startFakeOpenhandsServer, type FakeOpenhandsServer } from "@nexus/sessions";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { shutdownApp } from "./shutdown.ts";
import { boot, call, createTestDatabase, type TestApp } from "./testing/kit.ts";
import { actors, projectRoots, seedProject, signIn, type Sessions } from "./testing/projects.ts";
import {
  createHarness,
  newProject,
  stopSession,
  until,
  type Harness,
} from "./testing/sandboxes.ts";
import { SESSIONS } from "./testing/sessions.ts";

/**
 * 统一 Skill & MCP 网关两级权限隔离、删工程级联、prod 部署面隔离与常驻 OpenHands 双路径能力注入集成测试
 * （2026-12-11 T-0127，设计 §1.5、§2.1、§4 & §6.2）。
 */

const OH_LOOPBACK_KEY = "oh-gw-test-loopback-key-7731";
const GW_UPSTREAM_SECRET = "oh-injected-mcp-secret-3318";

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let projectsRoot: string;
let dataDir: string;
let fakeOh: FakeOpenhandsServer;
let stage: TestApp;
let cast: Sessions;
let h: Harness;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  projectsRoot = await roots.fresh();
  dataDir = await mkdtemp(join(tmpdir(), "nexus-mcp-gw-oh-"));
  fakeOh = await startFakeOpenhandsServer({ apiKey: OH_LOOPBACK_KEY });
  stage = await boot({
    db: database.db,
    projectsRoot,
    dataDir,
    mcpGatewayConfig: {
      secretKey: "acl-and-openhands-integration-cipher-key",
      allowLoopback: true,
    },
    openhands: {
      serverUrl: fakeOh.url,
      apiKey: OH_LOOPBACK_KEY,
      requestTimeoutMs: 4_000,
      healthTimeoutMs: 500,
    },
    assistants: [
      {
        id: "oh",
        name: "OpenHands",
        adapter: "openhands",
        model: "claude-sonnet-4-5",
        effort: "high",
        isDefault: true,
      },
    ],
  });
  cast = await actors(database.db, stage.app);
  h = createHarness(database.db, stage, projectsRoot);
}, 60_000);

afterAll(async () => {
  await fakeOh.close();
  await shutdownApp(stage, database);
  await roots.removeAll();
  await rm(dataDir, { recursive: true, force: true });
});

describe("mcp-gateway 两级 ACL、删工程级联、prod 面隔离与 OpenHands 双路径挂载", () => {
  it("MG-01 & MG-02：两级管理权限矩阵（404 / 403）、删工程 ON DELETE CASCADE 与 prod 面全路由 404", async () => {
    const plainUser = await signIn(database.db, stage.app, "plain_dev", false);

    // 纯普通用户（无管辖工程）读全局目录回 403，写全局目录回 403
    const plainCatalog = await call(stage.app, "/api/v1/mcp-gateway/catalog", {
      cookie: plainUser.cookie,
    });
    expect(plainCatalog.status).toBe(403);
    expect(plainCatalog.error?.code).toBe("mcp_gateway_forbidden");

    const projectA = await seedProject(
      database.db,
      { slug: "acl-proj-a", createdById: cast.alice.user.id },
      projectsRoot,
    );
    const projectB = await seedProject(
      database.db,
      { slug: "acl-proj-b", createdById: cast.bob.user.id },
      projectsRoot,
    );

    // 工程管理员可读全局目录（200），但写全局目录回 403
    const aliceCatalogGet = await call(stage.app, "/api/v1/mcp-gateway/catalog", {
      cookie: cast.alice.cookie,
    });
    expect(aliceCatalogGet.status).toBe(200);

    const aliceCatalogWrite = await call(stage.app, "/api/v1/mcp-gateway/catalog/skills", {
      method: "POST",
      cookie: cast.alice.cookie,
      body: { slug: "unauth-global", title: "越权全局", contentMarkdown: "# No" },
    });
    expect(aliceCatalogWrite.status).toBe(403);

    // 工程 B 管理员跨工程访问不可见工程 A -> 404 not_found
    const bobReadInvisibleA = await call(stage.app, `/api/v1/mcp-gateway/projects/${projectA.id}`, {
      cookie: cast.bob.cookie,
    });
    expect(bobReadInvisibleA.status).toBe(404);
    expect(bobReadInvisibleA.error?.code).toBe("not_found");

    // 将 bob 设为工程 A 的普通编辑协作者（canEdit=true，但非工程管理员）-> 访问工程 A 能力网关回 403 mcp_gateway_forbidden
    const addCollab = await call(stage.app, `/api/v1/projects/${projectA.id}/collaborators`, {
      method: "PUT",
      cookie: cast.alice.cookie,
      body: { userIds: [cast.bob.user.id] },
    });
    expect(addCollab.status).toBe(200);

    for (const [method, path, body] of [
      ["GET", `/api/v1/mcp-gateway/projects/${projectA.id}`, undefined],
      [
        "POST",
        `/api/v1/mcp-gateway/projects/${projectA.id}/skills`,
        { slug: "s1", title: "S1", contentMarkdown: "# S1" },
      ],
      ["POST", `/api/v1/mcp-gateway/projects/${projectA.id}/tokens`, { name: "t1" }],
    ] as const) {
      const forbiddenRes = await call(stage.app, path, {
        method,
        cookie: cast.bob.cookie,
        ...(body === undefined ? {} : { body }),
      });
      expect(forbiddenRes.status, `${method} ${path}`).toBe(403);
      expect(forbiddenRes.error?.code, `${method} ${path}`).toBe("mcp_gateway_forbidden");
    }

    // 工程 A 挂载能力与令牌后删除工程：ON DELETE CASCADE 不阻塞删除且令牌自动失效
    await call(stage.app, `/api/v1/mcp-gateway/projects/${projectA.id}/skills`, {
      method: "POST",
      cookie: cast.alice.cookie,
      body: { slug: "cascade-skill", title: "级联清理测试", contentMarkdown: "# Cascade" },
    });
    const tokRes = await call(stage.app, `/api/v1/mcp-gateway/projects/${projectA.id}/tokens`, {
      method: "POST",
      cookie: cast.alice.cookie,
      body: { name: "cascade-tok" },
    });
    const cascadeSecret = (tokRes.body as { secret: string }).secret;

    const delProj = await call(stage.app, `/api/v1/projects/${projectA.id}`, {
      method: "DELETE",
      cookie: cast.alice.cookie,
    });
    expect(delProj.status).toBe(200);

    const rpcAfterDelete = await call(stage.app, "/api/v1/mcp-gateway/rpc", {
      method: "POST",
      headers: { authorization: `Bearer ${cascadeSecret}` },
      body: { jsonrpc: "2.0", id: 1, method: "ping" },
    });
    expect(rpcAfterDelete.status).toBe(401);

    // NEXUS_FACE_MODE=prod 纯生产面：整组路由与守卫均不挂载，一律返回 404
    const prodApp = await boot({
      db: database.db,
      projectsRoot,
      dataDir,
      faceMode: "prod",
    });
    for (const [method, path, body] of [
      ["GET", "/api/v1/mcp-gateway/catalog", undefined],
      ["GET", `/api/v1/mcp-gateway/projects/${projectB.id}`, undefined],
      ["POST", "/api/v1/mcp-gateway/rpc", { jsonrpc: "2.0", id: 1, method: "ping" }],
    ] as const) {
      const res = await call(prodApp.app, path, {
        method,
        cookie: cast.chief.cookie,
        ...(body === undefined ? {} : { body }),
      });
      expect(res.status, `prod face ${method} ${path}`).toBe(404);
    }
    await shutdownApp(prodApp, { close: async () => undefined });
  }, 30_000);

  it("OpenHands 双路径挂载：首次创建（POST /api/conversations）与唤醒续接（POST /api/conversations/{id}/resume）同步注入生效工程 skills 与 mcp_config", async () => {
    const p = await newProject(h);

    // 系统管理员创建全局受控 stdio MCP + 工程管理员勾选并创建工程专属 Skill 与带密钥的工程 HTTP MCP
    const gStdio = await call(stage.app, "/api/v1/mcp-gateway/catalog/servers", {
      method: "POST",
      cookie: cast.chief.cookie,
      body: {
        slug: "gw-stdio",
        title: "全局受控 Stdio 工具",
        transport: "stdio",
        command: "node",
        args: ["stdio-worker.js"],
      },
    });
    const gStdioId = (gStdio.body as { server: { id: string } }).server.id;

    await call(stage.app, `/api/v1/mcp-gateway/projects/${p.projectId}/bindings`, {
      method: "PUT",
      cookie: p.cookie,
      body: { globalSkillIds: [], globalServerIds: [gStdioId] },
    });
    await call(stage.app, `/api/v1/mcp-gateway/projects/${p.projectId}/skills`, {
      method: "POST",
      cookie: p.cookie,
      body: {
        slug: "arch-rules",
        title: "架构铁律",
        contentMarkdown: "# Arch Rules\n严守单向依赖。",
      },
    });
    await call(stage.app, `/api/v1/mcp-gateway/projects/${p.projectId}/servers`, {
      method: "POST",
      cookie: p.cookie,
      body: {
        slug: "proj-http-mcp",
        title: "工程 HTTP MCP",
        url: "http://127.0.0.1:19876/mcp",
        secretValue: GW_UPSTREAM_SECRET,
      },
    });

    // 1. 首次启动会话（走 POST /api/conversations）
    const created = await call(stage.app, SESSIONS.sessionsOf(p.projectId), {
      method: "POST",
      cookie: p.cookie,
      body: { kind: "main" },
    });
    const sessionId = (created.body as { session: { id: string } }).session.id;

    await call(stage.app, SESSIONS.messages(p.projectId, sessionId), {
      method: "POST",
      cookie: p.cookie,
      body: { text: "第一轮启动检查" },
    });
    await until(database.db, "OpenHands 第一轮完成", async () => {
      const s = await call(stage.app, SESSIONS.session(p.projectId, sessionId), {
        cookie: p.cookie,
      });
      const sess = (s.body as { session: { status: string; working: boolean; lastSeq: number } })
        .session;
      return sess.status === "running" && !sess.working && sess.lastSeq >= 4;
    });

    const contextId = (
      (
        await database.db.execute(
          sql`select context_id from sessions where id = ${sessionId}::uuid`,
        )
      ).rows[0] as { context_id: string }
    ).context_id;

    const conv1 = fakeOh.conversations().get(contextId)!;
    expect(JSON.stringify(conv1.skills)).toContain(".nexus/mcp-gateway/skills/arch-rules/SKILL.md");
    expect(JSON.stringify(conv1.mcpConfig)).toContain("gw-stdio");
    expect(JSON.stringify(conv1.mcpConfig)).toContain(`Bearer ${GW_UPSTREAM_SECRET}`);

    // 2. 停掉会话后为工程新绑第二个 HTTP MCP 与新 Skill，再发消息触发 /resume 唤醒续接
    await stopSession(h, p, sessionId);

    await call(stage.app, `/api/v1/mcp-gateway/projects/${p.projectId}/skills`, {
      method: "POST",
      cookie: p.cookie,
      body: {
        slug: "resume-skill",
        title: "唤醒新增规约",
        contentMarkdown: "# Resume Skill\n唤醒后生效。",
      },
    });
    await call(stage.app, `/api/v1/mcp-gateway/projects/${p.projectId}/servers`, {
      method: "POST",
      cookie: p.cookie,
      body: {
        slug: "resumed-http-mcp",
        title: "唤醒后新增 MCP",
        url: "http://127.0.0.1:19877/mcp",
      },
    });

    await call(stage.app, SESSIONS.messages(p.projectId, sessionId), {
      method: "POST",
      cookie: p.cookie,
      body: { text: "唤醒第二轮检查" },
    });
    await until(database.db, "OpenHands resume 第二轮完成", async () => {
      const tr = await call(stage.app, SESSIONS.transcript(p.projectId, sessionId), {
        cookie: p.cookie,
      });
      const entries = (tr.body as { entries: Array<{ kind: string; text: string }> }).entries;
      return entries.some((e) => e.kind === "assistant" && e.text.includes("第 2 轮"));
    });

    const conv2 = fakeOh.conversations().get(contextId)!;
    expect(conv2.resumeCount).toBe(1);
    expect(JSON.stringify(conv2.skills)).toContain("resume-skill");
    expect(JSON.stringify(conv2.mcpConfig)).toContain("resumed-http-mcp");

    const resumeReq = fakeOh.requests.find(
      (r) => r.method === "POST" && r.path === `/api/conversations/${contextId}/resume`,
    );
    expect(resumeReq).toBeDefined();
    const resumeBody = JSON.parse(resumeReq!.body) as {
      mcp_config?: unknown[];
      skills?: unknown[];
    };
    expect(Array.isArray(resumeBody.mcp_config)).toBe(true);
    expect(JSON.stringify(resumeBody.mcp_config)).toContain("resumed-http-mcp");

    await stopSession(h, p, sessionId);
  }, 45_000);
});
