import type { DatabaseHandle } from "@nexus/db";
import { startFakeOpenhandsServer, type FakeOpenhandsServer } from "@nexus/sessions";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { boot, call, createTestDatabase, type TestApp } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";
import { startReceiptBridge, type ReceiptBridge } from "./testing/queue.ts";
import { bareMain, createHarness, newProject, until, type Harness } from "./testing/sandboxes.ts";
import { SESSIONS, sessionsEvents } from "./testing/sessions.ts";

/**
 * 常驻 OpenHands 适配器沙盒与讨论转沙盒接缝集成测试（场景 ⑤–⑥，2026-12-10 T-0113 设计 1A §6.3）：
 * - 场景 ⑤：sandbox 持 32 字节一次性回执令牌打 POST /api/v1/receipts 6 键回执落库 + 七步 CAS 合入 + onMerged 回调 + 停止后令牌吊销；
 * - 场景 ⑥：sourceSessionId 同工程 main/chat 校验（sandboxes 与 queue/tasks → dispatch 透传）及跨工程/沙盒会话/不存在 400 拦截。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let projectsRoot: string;
let dataDir: string;
let fake: FakeOpenhandsServer;
let bridge: ReceiptBridge;
let stage: TestApp;
let h: Harness;
const mergedCommits: Array<{ projectId: string; commit: string }> = [];

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  projectsRoot = await roots.fresh();
  dataDir = await mkdtemp(join(tmpdir(), "nexus-oh-sb-data-"));
  fake = await startFakeOpenhandsServer();
  bridge = await startReceiptBridge(() => stage.app);
  stage = await boot({
    db: database.db,
    projectsRoot,
    dataDir,
    apiBase: bridge.base,
    openhands: {
      serverUrl: fake.url,
      requestTimeoutMs: 4_000,
      healthTimeoutMs: 500,
    },
    assistants: [
      {
        id: "oh",
        name: "OpenHands",
        adapter: "openhands",
        model: "claude-sonnet-4-5",
        isDefault: true,
      },
    ],
    sessions: {
      onMerged: (info) => mergedCommits.push(info),
    },
  });
  h = createHarness(database.db, stage, projectsRoot);
}, 60_000);

afterAll(async () => {
  await stage.queue.service.shutdown();
  await stage.sessions.service.shutdown();
  await bridge.close();
  await fake.close();
  await roots.removeAll();
  await rm(dataDir, { recursive: true, force: true });
  await database.close();
});

describe("OpenHands 沙盒 6 键回执、七步合入与 sourceSessionId 接缝（设计 1A §6.3 场景 ⑤–⑥）", () => {
  it("场景 ⑥ 前置守卫：跨工程、不存在或沙盒类型的 sourceSessionId 一律回 400 invalid_request；不可见工程仍回 404", async () => {
    const p1 = await newProject(h);
    const p2 = await newProject(h);

    const talk2 = await call(stage.app, SESSIONS.sessionsOf(p2.projectId), {
      method: "POST",
      cookie: p2.cookie,
      body: { kind: "main" },
    });
    const talk2Id = (talk2.body as { session: { id: string } }).session.id;
    const missingId = "00000000-0000-4000-8000-000000009999";

    for (const badId of [talk2Id, missingId]) {
      const badSb = await call(stage.app, SESSIONS.sandboxesOf(p1.projectId), {
        method: "POST",
        cookie: p1.cookie,
        body: { task: "cross-sb", sourceSessionId: badId },
      });
      expect(badSb.status, badId).toBe(400);
      expect(badSb.error?.code).toBe("invalid_request");

      const badQueue = await call(stage.app, `/api/v1/projects/${p1.projectId}/queue/tasks`, {
        method: "POST",
        cookie: p1.cookie,
        body: { text: "跨工程入队", sourceSessionId: badId },
      });
      expect(badQueue.status, badId).toBe(400);
      expect(badQueue.error?.code).toBe("invalid_request");
    }

    // p1 用户访问不可见的 p2 工程：可见性 404 优先于 sourceSessionId 400，零枚举泄露
    const invisible = await call(stage.app, SESSIONS.sandboxesOf(p2.projectId), {
      method: "POST",
      cookie: p1.cookie,
      body: { task: "unseen", sourceSessionId: missingId },
    });
    expect(invisible.status).toBe(404);
  });

  it("场景 ⑤ & ⑥：同工程 sourceSessionId 直建沙盒与队列派发透传 + 32 字节一次性令牌 6 键回执落库 + 七步 CAS 合入 + onMerged + 令牌吊销", async () => {
    const p = await newProject(h);
    const talk = await call(stage.app, SESSIONS.sessionsOf(p.projectId), {
      method: "POST",
      cookie: p.cookie,
      body: { kind: "chat", name: "arch-discuss" },
    });
    const talkId = (talk.body as { session: { id: string } }).session.id;

    const headBefore = await bareMain(h, p.projectId);
    const sbCreated = await call(stage.app, SESSIONS.sandboxesOf(p.projectId), {
      method: "POST",
      cookie: p.cookie,
      body: { task: "feat-handoff", sourceSessionId: talkId },
    });
    expect(sbCreated.status).toBe(201);
    const sb = (
      sbCreated.body as {
        sandbox: { id: string; sessionId: string; sourceSessionId: string | null };
      }
    ).sandbox;
    expect(sb.sourceSessionId).toBe(talkId);
    const sbEvents = await sessionsEvents(database.db, "sessions.sandbox.created");
    expect(sbEvents.find((e) => e.subject === sb.id)?.payload).toMatchObject({
      sandboxId: sb.id,
      sourceSessionId: talkId,
    });

    // 沙盒会话自身不能当另一个沙盒的 sourceSessionId（仅允许 main / chat）
    const fromSandbox = await call(stage.app, SESSIONS.sandboxesOf(p.projectId), {
      method: "POST",
      cookie: p.cookie,
      body: { task: "from-sb", sourceSessionId: sb.sessionId },
    });
    expect(fromSandbox.status).toBe(400);

    await call(stage.app, SESSIONS.messages(p.projectId, sb.sessionId), {
      method: "POST",
      cookie: p.cookie,
      body: { text: "实现沙盒功能并交 6 键回执" },
    });
    await until(database.db, "沙盒本轮完成并写下 6 键回执", async () => {
      const r = await call(stage.app, `${SESSIONS.receipts}?projectId=${p.projectId}`, {
        cookie: p.cookie,
      });
      const list = (r.body as { receipts: Array<{ sessionId: string; status: string }> }).receipts;
      const s = await call(stage.app, SESSIONS.session(p.projectId, sb.sessionId), {
        cookie: p.cookie,
      });
      const working = (s.body as { session: { working: boolean } }).session.working;
      return (
        !working && list.some((item) => item.sessionId === sb.sessionId && item.status === "done")
      );
    });

    const sbCtx = (
      await database.db.execute(
        sql`select context_id from sessions where id = ${sb.sessionId}::uuid`,
      )
    ).rows[0] as { context_id: string };
    const sbConv = fake.conversations().get(sbCtx.context_id)!;
    expect(sbConv.toolsMode).toBe("full");
    expect(sbConv.systemPromptAppend).toContain("POST /api/v1/receipts");
    const issuedCred = sbConv.sessionEnv.NEXUS_SESSION_CREDENTIAL!;
    expect(issuedCred.length).toBeGreaterThanOrEqual(40);

    const mergedCountBefore = mergedCommits.length;
    const merged = await call(stage.app, SESSIONS.sandboxMerge(p.projectId, sb.id), {
      method: "POST",
      cookie: p.cookie,
    });
    expect(merged.status).toBe(200);
    expect(
      (merged.body as { sandbox: { state: string; sourceSessionId: string } }).sandbox,
    ).toMatchObject({
      state: "merged",
      sourceSessionId: talkId,
    });
    expect(await bareMain(h, p.projectId)).not.toBe(headBefore);
    expect(mergedCommits.length).toBe(mergedCountBefore + 1);
    expect(
      await fake.postReceipt(bridge.base, issuedCred, { status: "done", report: "过期重放" }),
    ).toBe(401);

    // 队列入队携带 sourceSessionId → 派发 tick 透传给新建沙盒并自动合入收场
    const enq = await call(stage.app, `/api/v1/projects/${p.projectId}/queue/tasks`, {
      method: "POST",
      cookie: p.cookie,
      body: { text: "队列转化任务", sourceSessionId: talkId },
    });
    expect(enq.status).toBe(201);
    const queuedTask = (enq.body as { task: { id: string; sourceSessionId: string | null } }).task;
    expect(queuedTask.sourceSessionId).toBe(talkId);

    await stage.queue.service.tick();
    await until(database.db, "队列任务派发并完成合入", async () => {
      await stage.queue.service.tick();
      const t = await call(
        stage.app,
        `/api/v1/projects/${p.projectId}/queue/tasks/${queuedTask.id}`,
        { cookie: p.cookie },
      );
      return (t.body as { task: { status: string } }).task.status === "done";
    });
    const afterTickTask = (
      (
        await call(stage.app, `/api/v1/projects/${p.projectId}/queue/tasks/${queuedTask.id}`, {
          cookie: p.cookie,
        })
      ).body as { task: { sandboxId: string; sourceSessionId: string | null } }
    ).task;
    expect(afterTickTask.sourceSessionId).toBe(talkId);
    const sbRow = (
      await database.db.execute(
        sql`select source_session_id from sandboxes where id = ${afterTickTask.sandboxId}::uuid`,
      )
    ).rows[0] as { source_session_id: string | null };
    expect(sbRow.source_session_id).toBe(talkId);
  }, 60_000);
});
