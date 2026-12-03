import type { DatabaseHandle } from "@nexus/db";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, dumpWarnings } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";
import { SESSIONS, projectFor, sessionOf, stageSessions } from "./testing/sessions.ts";
import {
  fakeClaudeAssistant,
  fakeClaudeWrapperInTempDir,
  getJson,
  idleStatusStream,
  postJson,
  waitUntil,
  withTimeout,
} from "./testing/claude.ts";

/**
 * 「打断之后多久本轮结束」怎么量（2026-12-02 T-0068，设计 04b「停止」）：盯会话的实时流。
 * 打断路由会抢先把库里那一位翻假，库里看不出代理哪一刻真的停了；代理报了本轮结束、监管器再发一条 status，
 * 那才是收场的时刻。这个量法真件实弹要用（它只跑一到两次、花的是模型网关的用量），先在假的 Claude Code
 * 身上走通：它收到打断就报本轮结束。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let wrapper: string;
/** 包装所在的临时目录，用完删。 */
let wrapDir: string;
let notebook: string;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  ({ dir: wrapDir, wrapper } = await fakeClaudeWrapperInTempDir());
  notebook = await mkdtemp(join(tmpdir(), "nexus-claude-notebook-"));
}, 30_000);

afterAll(async () => {
  await roots.removeAll();
  await database.close();
  await rm(wrapDir, { recursive: true, force: true }).catch(() => undefined);
  await rm(notebook, { recursive: true, force: true }).catch(() => undefined);
});

describe("打断收场的时刻：盯实时流上「工作态为假」的 status", () => {
  it("长回合里打断：发消息一条、打断路由一条，第三条是代理报本轮结束之后的那条，2 秒内到；会话还在跑", async () => {
    const root = await roots.fresh();
    const app = await stageSessions(database.db, root, {
      assistants: [fakeClaudeAssistant(wrapper, notebook, { id: "claude" })],
    });
    const { cookie, projectId } = await projectFor(database.db, app);
    const created = await postJson(app, SESSIONS.sessionsOf(projectId), cookie, { kind: "main" });
    expect(created.status).toBe(201);
    const sessionId = sessionOf(created as never);
    const sessionState = async (): Promise<any> =>
      (await getJson(app, SESSIONS.session(projectId, sessionId), cookie)).session;
    try {
      const started = await postJson(app, SESSIONS.start(projectId, sessionId), cookie, {});
      expect(started.status, dumpWarnings(app)).toBe(200);
      await waitUntil("会话 running", async () => (await sessionState()).status === "running");
      const nextIdle = await idleStatusStream(
        app,
        `${SESSIONS.stream(projectId, sessionId)}?after=1000000`,
        cookie,
      );
      const sent = await postJson(app, SESSIONS.messages(projectId, sessionId), cookie, {
        text: "FAKE_LONG 慢慢想",
      });
      expect(sent.status).toBe(201);
      await waitUntil("工作态为真", async () => (await sessionState()).working === true);
      const cutAt = performance.now();
      const interrupted = await postJson(app, SESSIONS.interrupt(projectId, sessionId), cookie);
      expect(interrupted.status).toBe(200);
      await withTimeout(nextIdle(), 10_000, "发消息那一条 status");
      await withTimeout(nextIdle(), 10_000, "打断路由那一条 status");
      const settled = await withTimeout(nextIdle(), 10_000, "代理报本轮结束之后的那条 status");
      const cutMs = Math.round(performance.now() - cutAt);
      expect(settled.status).toBe("running");
      expect(cutMs).toBeLessThan(2_000);
      expect((await sessionState()).working).toBe(false);
    } finally {
      await app.sessions.service.shutdown();
    }
  }, 40_000);
});
