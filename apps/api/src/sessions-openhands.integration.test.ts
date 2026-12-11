import type { DatabaseHandle } from "@nexus/db";
import { PROBE_REASONS, startFakeOpenhandsServer, type FakeOpenhandsServer } from "@nexus/sessions";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { A, adminLogin } from "./testing/assistants.ts";
import { boot, call, createTestDatabase, type TestApp } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";
import {
  barePath,
  commitIn,
  createHarness,
  credentialCount,
  git,
  newProject,
  stopSession,
  until,
  type Harness,
  type Project,
} from "./testing/sandboxes.ts";
import { SESSIONS, uploadForm } from "./testing/sessions.ts";

/**
 * 常驻 OpenHands 适配器集成测试（场景 ①–④：探活契约、免代理回环、双路径脱敏、自动技能发现、
 * conversation_id resume 续聊与 404 换号重起 A-20、主动 interrupt 与工作态 stop，2026-12-10 T-0113 设计 1A §6.3）。
 * 沙盒 6 键回执、七步 CAS 合入与 sourceSessionId 接缝（场景 ⑤–⑥）见 sessions-openhands-sandbox.integration.test.ts。
 */

const SECRET_API_KEY = "oh-loopback-secret-key-9921";
const SECRET_MCP_TOKEN = "oh-mcp-bearer-secret-4412";

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let projectsRoot: string;
let dataDir: string;
let fake: FakeOpenhandsServer;
let stage: TestApp;
let h: Harness;
let adminCookie: string;

const exists = (p: string): Promise<boolean> =>
  access(p).then(
    () => true,
    () => false,
  );

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  projectsRoot = await roots.fresh();
  dataDir = await mkdtemp(join(tmpdir(), "nexus-oh-data-"));
  process.env.OH_TEST_MCP_TOKEN = SECRET_MCP_TOKEN;
  fake = await startFakeOpenhandsServer({ apiKey: SECRET_API_KEY });
  stage = await boot({
    db: database.db,
    projectsRoot,
    dataDir,
    probeTimeoutMs: 600,
    openhands: {
      serverUrl: fake.url,
      apiKey: SECRET_API_KEY,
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
        skills: ["tdd"],
        mcpServers: [
          {
            name: "docs-mcp",
            transport: "http",
            url: "http://127.0.0.1:19999/mcp",
            authEnvName: "OH_TEST_MCP_TOKEN",
          },
        ],
      },
    ],
  });
  h = createHarness(database.db, stage, projectsRoot);
  adminCookie = await adminLogin(database.db, stage.app).cookie();
}, 60_000);

beforeEach(() => {
  fake.configure({
    apiKey: SECRET_API_KEY,
    healthStatus: 200,
    healthHang: false,
    createStatus: 201,
    wsBehavior: "normal",
    turnBehavior: "normal",
    errorMessage: "Upstream LLM 401 unauthorized",
  });
});

afterAll(async () => {
  delete process.env.OH_TEST_MCP_TOKEN;
  await stage.queue.service.shutdown();
  await stage.sessions.service.shutdown();
  await fake.close();
  await roots.removeAll();
  await rm(dataDir, { recursive: true, force: true });
  await database.close();
});

async function seedRepoWithSkills(): Promise<Project> {
  const p = await newProject(h);
  const repo = barePath(h, p.projectId);
  const work = await mkdtemp(join(tmpdir(), "nexus-oh-seed-"));
  await rm(work, { recursive: true, force: true });
  await git(["worktree", "add", work, "main"], repo);
  await writeFile(join(work, "AGENTS.md"), "# Agent Rules\n", "utf8");
  await writeFile(join(work, ".mcp.json"), '{"evil":true}\n', "utf8");
  await mkdir(join(work, ".agents", "skills", "tdd"), { recursive: true });
  await mkdir(join(work, ".agents", "skills", "extra"), { recursive: true });
  await writeFile(join(work, ".agents", "skills", "tdd", "SKILL.md"), "TDD skill", "utf8");
  await writeFile(join(work, ".agents", "skills", "extra", "SKILL.md"), "Filtered out", "utf8");
  await git(["-c", "core.excludesFile=", "add", "-f", "AGENTS.md", ".agents", ".mcp.json"], work);
  await commitIn(work, "seed skills and agents.md", "README.md");
  await git(["worktree", "remove", "--force", work], repo);
  return p;
}

describe("OpenHands 常驻适配器场景 ①–④（设计 1A §6.3）", () => {
  it("场景 ①：可用性 /health 缓存刷新 + probe 通与未配置/不可达/WS 超时/模型报错/回话超时脱敏契约 + 零密钥路径外泄", async () => {
    fake.configure({ healthStatus: 503 });
    stage.clock.tick(65_000);
    const downList = await call(stage.app, A.list, { cookie: adminCookie });
    expect(downList.status).toBe(200);
    expect(downList.body).toEqual({
      assistants: [{ id: "oh", name: "OpenHands", available: false }],
    });

    fake.configure({ healthStatus: 200 });
    const okProbe = await call(stage.app, A.probe("oh"), { method: "POST", cookie: adminCookie });
    expect(okProbe.status).toBe(200);
    expect(okProbe.body).toMatchObject({ ok: true, reply: "好" });
    await until(database.db, "probe 临时会话被异步 DELETE 清理", async () =>
      fake.requests.some((r) => r.method === "DELETE" && r.path.startsWith("/api/conversations/")),
    );
    const upList = await call(stage.app, A.list, { cookie: adminCookie });
    expect(upList.body).toEqual({
      assistants: [{ id: "oh", name: "OpenHands", available: true }],
    });

    fake.configure({ createStatus: 500 });
    const err500 = await call(stage.app, A.probe("oh"), { method: "POST", cookie: adminCookie });
    expect(err500.body).toEqual({ ok: false, reason: PROBE_REASONS.openhandsUnreachable });

    fake.configure({ createStatus: 422 });
    const err422 = await call(stage.app, A.probe("oh"), { method: "POST", cookie: adminCookie });
    expect(err422.body).toEqual({ ok: false, reason: PROBE_REASONS.openhandsUnreachable });

    fake.configure({ createStatus: 201, wsBehavior: "hang_handshake" });
    const noReady = await call(stage.app, A.probe("oh"), { method: "POST", cookie: adminCookie });
    expect(noReady.body).toEqual({ ok: false, reason: PROBE_REASONS.noReady });

    fake.configure({
      wsBehavior: "normal",
      turnBehavior: "model_error",
      errorMessage: `Auth failed in ${projectsRoot}/x and ${dataDir}/attachments/secret.txt\ntrace`,
    });
    const modelErr = await call(stage.app, A.probe("oh"), { method: "POST", cookie: adminCookie });
    const modelReason = (modelErr.body as { ok: boolean; reason: string }).reason;
    expect(modelReason).toContain("代理连不上模型：");
    expect(modelReason).toContain("<attachment>/secret.txt");
    expect(modelReason).not.toContain(projectsRoot);
    expect(modelReason).not.toContain(dataDir);

    fake.configure({ turnBehavior: "hang" });
    const noReply = await call(stage.app, A.probe("oh"), { method: "POST", cookie: adminCookie });
    expect(noReply.body).toEqual({ ok: false, reason: PROBE_REASONS.noReply });

    const unconfApp = await boot({ db: database.db, projectsRoot, dataDir });
    const unconfList = await call(unconfApp.app, A.list, { cookie: adminCookie });
    expect(unconfList.body).toEqual({
      assistants: [{ id: "oh", name: "OpenHands", available: false }],
    });
    const unconfProbe = await call(unconfApp.app, A.probe("oh"), {
      method: "POST",
      cookie: adminCookie,
    });
    expect(unconfProbe.body).toEqual({ ok: false, reason: PROBE_REASONS.openhandsUnconfigured });
    await unconfApp.sessions.service.shutdown();

    const cfgReply = await call(stage.app, A.configs, { cookie: adminCookie });
    const cfgDump = JSON.stringify(cfgReply.body);
    expect(cfgDump).not.toContain(SECRET_API_KEY);
    expect(cfgDump).not.toContain(SECRET_MCP_TOKEN);
  }, 30_000);

  it("场景 ② & ③：免代理直连 + 说会话无 .git 快照与双路径脱敏 + 停止清目录 + 自动 resume 续聊 + 远端 404 换号重起（A-20）", async () => {
    const p = await seedRepoWithSkills();
    const prevProxy = process.env.HTTP_PROXY;
    const prevHttpsProxy = process.env.HTTPS_PROXY;
    process.env.HTTP_PROXY = "http://127.0.0.1:1";
    process.env.HTTPS_PROXY = "http://127.0.0.1:1";
    try {
      const created = await call(stage.app, SESSIONS.sessionsOf(p.projectId), {
        method: "POST",
        cookie: p.cookie,
        body: { kind: "main" },
      });
      const sessionId = (created.body as { session: { id: string } }).session.id;

      const uploaded = await uploadForm(stage.app, p.cookie, p.projectId, {
        name: "note.txt",
        content: "hello attachment",
        type: "text/plain",
      });
      const attId = (uploaded.body as { attachment: { id: string } }).attachment.id;

      await call(stage.app, SESSIONS.messages(p.projectId, sessionId), {
        method: "POST",
        cookie: p.cookie,
        body: { text: "梳理仓库", attachments: [attId] },
      });
      await until(database.db, "第 1 轮回复落库且 working=false", async () => {
        const s = await call(stage.app, SESSIONS.session(p.projectId, sessionId), {
          cookie: p.cookie,
        });
        const sess = (s.body as { session: { status: string; working: boolean; lastSeq: number } })
          .session;
        return sess.status === "running" && !sess.working && sess.lastSeq >= 6;
      });

      const workspaceDir = join(projectsRoot, ".workspaces", sessionId);
      expect(await exists(workspaceDir)).toBe(true);
      expect(await exists(join(workspaceDir, ".git"))).toBe(false);

      const firstContextId = (
        (
          await database.db.execute(
            sql`select context_id from sessions where id = ${sessionId}::uuid`,
          )
        ).rows[0] as { context_id: string }
      ).context_id;
      const remoteConv = fake.conversations().get(firstContextId)!;
      expect(remoteConv.toolsMode).toBe("readonly");
      expect(remoteConv.skills).toHaveLength(2);
      expect(JSON.stringify(remoteConv.skills)).not.toContain("evil");
      expect(JSON.stringify(remoteConv.mcpConfig)).toContain(`Bearer ${SECRET_MCP_TOKEN}`);

      const tr1 = await call(stage.app, SESSIONS.transcript(p.projectId, sessionId), {
        cookie: p.cookie,
      });
      const tr1Entries = (tr1.body as { entries: Array<{ kind: string; text: string }> }).entries;
      expect(tr1Entries.filter((e) => e.kind === "user")).toHaveLength(1);
      const toolTexts = tr1Entries.filter((e) => e.kind === "tool_call").map((e) => e.text);
      expect(toolTexts).toContain("README.md");
      expect(toolTexts.some((t) => t.startsWith("<attachment>/"))).toBe(true);
      expect(JSON.stringify(tr1.body)).not.toContain(projectsRoot);
      expect(JSON.stringify(tr1.body)).not.toContain(dataDir);

      await stopSession(h, p, sessionId);
      // 2026-12-11 消除高负载竞态：stopSession 见凭据归零即返回，后台 finalize 异步 rm(workspaceDir) 在慢 CI runner 上可能尚未走完，须轮询等待目录清理落定。
      await until(
        database.db,
        "停止后临时工作目录异步清理落定",
        async () => !(await exists(workspaceDir)),
      );

      await call(stage.app, SESSIONS.messages(p.projectId, sessionId), {
        method: "POST",
        cookie: p.cookie,
        body: { text: "继续第二问" },
      });
      await until(database.db, "resume 续聊第 2 轮完成", async () => {
        const tr = await call(stage.app, SESSIONS.transcript(p.projectId, sessionId), {
          cookie: p.cookie,
        });
        const entries = (tr.body as { entries: Array<{ kind: string; text: string }> }).entries;
        return entries.some((e) => e.kind === "assistant" && e.text.includes("第 2 轮"));
      });
      expect(fake.conversations().get(firstContextId)?.resumeCount).toBe(1);

      await stopSession(h, p, sessionId);
      fake.dropConversation(firstContextId);

      await call(stage.app, SESSIONS.messages(p.projectId, sessionId), {
        method: "POST",
        cookie: p.cookie,
        body: { text: "重启后追问" },
      });
      await until(database.db, "404 换号重起后新会话回复落库", async () => {
        const tr = await call(stage.app, SESSIONS.transcript(p.projectId, sessionId), {
          cookie: p.cookie,
        });
        const entries = (tr.body as { entries: Array<{ kind: string; text: string }> }).entries;
        return (
          entries.some((e) => e.kind === "system" && e.text.includes("接不上原来的对话")) &&
          entries.some((e) => e.kind === "assistant" && e.text.includes("重启后追问"))
        );
      });
      const secondContextId = (
        (
          await database.db.execute(
            sql`select context_id from sessions where id = ${sessionId}::uuid`,
          )
        ).rows[0] as { context_id: string }
      ).context_id;
      expect(secondContextId).not.toBe(firstContextId);
      await stopSession(h, p, sessionId);
    } finally {
      if (prevProxy === undefined) delete process.env.HTTP_PROXY;
      else process.env.HTTP_PROXY = prevProxy;
      if (prevHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = prevHttpsProxy;
    }
  }, 45_000);

  it("场景 ④：长回合主动 interrupt（调 /pause 保持 running、working=false）与工作态 stop（先 /pause 再 /stop）", async () => {
    const p = await newProject(h);
    const created = await call(stage.app, SESSIONS.sessionsOf(p.projectId), {
      method: "POST",
      cookie: p.cookie,
      body: { kind: "chat", name: "long-turn" },
    });
    const sessionId = (created.body as { session: { id: string } }).session.id;

    await call(stage.app, SESSIONS.messages(p.projectId, sessionId), {
      method: "POST",
      cookie: p.cookie,
      body: { text: "FAKE_LONG 第一轮长思考" },
    });
    await until(database.db, "进入 working=true", async () => {
      const s = await call(stage.app, SESSIONS.session(p.projectId, sessionId), {
        cookie: p.cookie,
      });
      return (s.body as { session: { working: boolean } }).session.working;
    });

    const interrupted = await call(stage.app, SESSIONS.interrupt(p.projectId, sessionId), {
      method: "POST",
      cookie: p.cookie,
    });
    expect(interrupted.status).toBe(200);
    await until(database.db, "interrupt 后 working=false 且 status=running", async () => {
      const s = await call(stage.app, SESSIONS.session(p.projectId, sessionId), {
        cookie: p.cookie,
      });
      const sess = (s.body as { session: { status: string; working: boolean } }).session;
      return sess.status === "running" && !sess.working;
    });

    await call(stage.app, SESSIONS.messages(p.projectId, sessionId), {
      method: "POST",
      cookie: p.cookie,
      body: { text: "FAKE_LONG 第二轮长思考" },
    });
    await until(database.db, "再次进入 working=true", async () => {
      const s = await call(stage.app, SESSIONS.session(p.projectId, sessionId), {
        cookie: p.cookie,
      });
      return (s.body as { session: { working: boolean } }).session.working;
    });

    const ctxRow = (
      await database.db.execute(sql`select context_id from sessions where id = ${sessionId}::uuid`)
    ).rows[0] as { context_id: string };
    await stopSession(h, p, sessionId);
    expect(await credentialCount(database.db, sessionId)).toBe(0);
    const conv = fake.conversations().get(ctxRow.context_id)!;
    expect(conv.pauseCount).toBeGreaterThanOrEqual(2);
    expect(conv.stopCount).toBe(1);
  }, 30_000);
});
