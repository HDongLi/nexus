import type { DatabaseHandle } from "@nexus/db";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { A, adminLogin } from "./testing/assistants.ts";
import {
  fakeClaudeAssistant,
  fakeClaudeWrapperInTempDir,
  getJson,
  launchesIn,
  postJson,
  waitUntil,
} from "./testing/claude.ts";
import { call, createTestDatabase, dumpWarnings, type TestApp } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";
import {
  SESSIONS,
  entryRows,
  projectFor,
  rawSession,
  sessionOf,
  sessionsEvents,
  stageSessions,
  type EntryTableRow,
} from "./testing/sessions.ts";

/**
 * Claude Code 适配器的续接这一路（2026-12-02 T-0068，设计 04b 待裁点 3、规格 A-19、A-20）：续接走命令行的 --resume、
 * 重置换标识走 --session-id、续不上换标识重起一次（只一次）；沙盒会话的命令行；试一下接上了 claude-code。
 * 代理是假的 Claude Code（testing/fake-claude.ts），它的小本子上有编号才续得上。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let wrapper: string;
/** 包装所在的临时目录，用完删。 */
let wrapDir: string;
const notebooks: string[] = [];

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  ({ dir: wrapDir, wrapper } = await fakeClaudeWrapperInTempDir());
}, 30_000);

afterAll(async () => {
  await roots.removeAll();
  await database.close();
  await rm(wrapDir, { recursive: true, force: true }).catch(() => undefined);
  for (const dir of notebooks)
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
});

/** 等一个条件成立；超时把最近的事件摊开（证据先行）。打请求的两个在 testing/claude.ts。 */
const until = (what: string, probe: () => Promise<boolean>, timeoutMs = 20_000): Promise<void> =>
  waitUntil(
    what,
    probe,
    async () => `；最近的事件：${JSON.stringify(await sessionsEvents(database.db)).slice(-600)}`,
    timeoutMs,
  );
const post = postJson;
const get = getJson;

interface Setup {
  app: TestApp;
  cookie: string;
  projectId: string;
  sessionId: string;
  root: string;
  notebook: string;
  workspace: string;
}

/** 装一个应用（助手是假的 Claude Code 的三种）、建一个工程和主会话。 */
async function freshClaude(): Promise<Setup> {
  const root = await roots.fresh();
  const notebook = await mkdtemp(join(tmpdir(), "nexus-claude-notebook-"));
  notebooks.push(notebook);
  const app = await stageSessions(database.db, root, {
    assistants: [
      fakeClaudeAssistant(wrapper, notebook, { id: "claude" }),
      fakeClaudeAssistant(wrapper, notebook, {
        id: "broken",
        env: { FAKE_CLAUDE_FAIL_START: "1" },
      }),
      fakeClaudeAssistant(wrapper, notebook, {
        id: "noauth",
        env: { FAKE_CLAUDE_API_ERROR: "1" },
      }),
    ],
    probeTimeoutMs: 15_000,
  });
  const { cookie, projectId } = await projectFor(database.db, app);
  const created = await post(app, SESSIONS.sessionsOf(projectId), cookie, { kind: "main" });
  expect(created.status).toBe(201);
  const sessionId = sessionOf(created as never);
  return {
    app,
    cookie,
    projectId,
    sessionId,
    root,
    notebook,
    workspace: join(root, ".workspaces", sessionId),
  };
}

const sessionState = async (s: Setup): Promise<any> =>
  (await get(s.app, SESSIONS.session(s.projectId, s.sessionId), s.cookie)).session;

const contextIdOf = async (s: Setup): Promise<string> =>
  (await rawSession(database.db, s.sessionId))?.context_id as string;

const startAndWaitRunning = async (s: Setup, body: Record<string, unknown> = {}): Promise<void> => {
  const started = await post(s.app, SESSIONS.start(s.projectId, s.sessionId), s.cookie, body);
  expect(started.status, dumpWarnings(s.app)).toBe(200);
  await until("会话 running", async () => (await sessionState(s)).status === "running");
};

const stopAndWait = async (s: Setup): Promise<void> => {
  const stopped = await post(s.app, SESSIONS.stop(s.projectId, s.sessionId), s.cookie);
  expect(stopped.status).toBe(200);
  // 停止路由先把状态落库、退出码等进程真的死了再补：等退出码有了，收尾序列（发 stopped 事件）也就走完了。
  await until("会话 stopped（人停的）且进程落定", async () => {
    const session = await sessionState(s);
    return (
      session.status === "stopped" &&
      session.lastExit?.reason === "person" &&
      session.lastExit?.code !== null
    );
  });
};

const send = async (s: Setup, text: string): Promise<void> => {
  const sent = await post(s.app, SESSIONS.messages(s.projectId, s.sessionId), s.cookie, { text });
  expect(sent.status, dumpWarnings(s.app)).toBe(201);
};

/** 等这个会话里出现一条这样文字的 assistant 条目，回全部条目。 */
async function waitAssistant(s: Setup, text: string): Promise<EntryTableRow[]> {
  let rows: EntryTableRow[] = [];
  await until(`assistant 条目「${text}」`, async () => {
    rows = await entryRows(database.db, s.sessionId);
    return rows.some((row) => row.kind === "assistant" && row.text === text);
  });
  return rows;
}

describe("续接、重置、续不上（规格 A-19、A-20）", () => {
  it("停了再启动带 --resume，答得上上一句；重置换标识走 --session-id，答不上来", async () => {
    const s = await freshClaude();
    try {
      await startAndWaitRunning(s);
      const first = await contextIdOf(s);
      await send(s, "旧话");
      await waitAssistant(s, "旧话");
      await stopAndWait(s);
      // 续接：命令行带 --resume <上下文标识>，不带 --session-id；假的 Claude Code 在小本子上找得到，答得出上一句。
      await startAndWaitRunning(s);
      const resumed = (await launchesIn(s.notebook, s.workspace)).at(-1) ?? [];
      expect(resumed).toContain("--resume");
      expect(resumed.at(resumed.indexOf("--resume") + 1)).toBe(first);
      expect(resumed).not.toContain("--session-id");
      await send(s, "FAKE_PREVIOUS 上一句是什么");
      await waitAssistant(s, "上一句是：旧话");
      expect(
        (await entryRows(database.db, s.sessionId)).some((row) => row.text.includes("不支持续接")),
      ).toBe(false);
      // 重置：标识换新，新进程按首次启动走（--session-id），看不到上面的对话。
      await startAndWaitRunning(s, { reset: true });
      const second = await contextIdOf(s);
      expect(second).not.toBe(first);
      const reset = (await launchesIn(s.notebook, s.workspace)).at(-1) ?? [];
      expect(reset).toContain("--session-id");
      expect(reset.at(reset.indexOf("--session-id") + 1)).toBe(second);
      expect(reset).not.toContain("--resume");
      await send(s, "FAKE_PREVIOUS 上一句是什么");
      await waitAssistant(s, "上一句是：（没有上一句）");
      expect(
        (await entryRows(database.db, s.sessionId)).some(
          (row) => row.kind === "system" && row.text.includes("重置了"),
        ),
      ).toBe(true);
    } finally {
      await s.app.sessions.service.shutdown();
    }
  }, 60_000);

  it("续不上：记一条说明、换标识重起一次（--session-id 新标识）、会话照常在跑；不发多余的 stopped 事件", async () => {
    const s = await freshClaude();
    try {
      await startAndWaitRunning(s);
      await send(s, "记不住的话");
      await waitAssistant(s, "记不住的话");
      await stopAndWait(s);
      const before = await contextIdOf(s);
      const launchesBefore = (await launchesIn(s.notebook, s.workspace)).length;
      const stoppedBefore = (await sessionsEvents(database.db, "sessions.session.stopped")).filter(
        (e) => e.subject === s.sessionId,
      ).length;
      const startedBefore = (await sessionsEvents(database.db, "sessions.session.started")).filter(
        (e) => e.subject === s.sessionId,
      ).length;
      // 把假的 Claude Code 的记录清掉：它续不上，回「No conversation found」的那行 result。
      await rm(join(s.notebook, "sessions", `${before}.json`), { force: true });
      await startAndWaitRunning(s);
      const after = await contextIdOf(s);
      expect(after).not.toBe(before);
      const launches = await launchesIn(s.notebook, s.workspace);
      expect(launches).toHaveLength(launchesBefore + 2);
      expect(launches.at(-2)).toContain("--resume");
      expect(launches.at(-2)?.at((launches.at(-2)?.indexOf("--resume") ?? -2) + 1)).toBe(before);
      expect(launches.at(-1)).toContain("--session-id");
      expect(launches.at(-1)?.at((launches.at(-1)?.indexOf("--session-id") ?? -2) + 1)).toBe(after);
      const notes = (await entryRows(database.db, s.sessionId)).filter((row) =>
        row.text.includes("接不上原来的对话"),
      );
      expect(notes).toHaveLength(1);
      // 对外面看这是一次启动：failed 的那一次没有 ready，不发 started；内部的收场不发 stopped。
      const stoppedAfter = (await sessionsEvents(database.db, "sessions.session.stopped")).filter(
        (e) => e.subject === s.sessionId,
      ).length;
      const startedAfter = (await sessionsEvents(database.db, "sessions.session.started")).filter(
        (e) => e.subject === s.sessionId,
      ).length;
      expect(stoppedAfter).toBe(stoppedBefore);
      expect(startedAfter).toBe(startedBefore + 1);
      // 重起的进程照常干活。
      await send(s, "重起之后");
      await waitAssistant(s, "重起之后");
      expect(s.app.log.entries().some((e) => e.msg === "续不上原来的对话，换了标识重起一次")).toBe(
        true,
      );
    } finally {
      await s.app.sessions.service.shutdown();
    }
  }, 60_000);
});

describe("沙盒会话的命令行与试一下", () => {
  it("沙盒会话：--permission-mode bypassPermissions、不带 --tools，站在任务工作树里", async () => {
    const s = await freshClaude();
    try {
      const created = await post(s.app, SESSIONS.sandboxesOf(s.projectId), s.cookie, {
        task: "with-claude",
        assistant: "claude",
      });
      expect(created.status, dumpWarnings(s.app)).toBe(201);
      const sessionId = (created.body as { sandbox: { sessionId: string } }).sandbox.sessionId;
      await until("沙盒会话 running", async () => {
        const session = (await get(s.app, SESSIONS.session(s.projectId, sessionId), s.cookie))
          .session;
        return session.status === "running";
      });
      const worktree = join(s.root, ".sandboxes", s.projectId, "with-claude");
      const argv = (await launchesIn(s.notebook, worktree)).at(-1) ?? [];
      expect(argv).toContain("--permission-mode");
      expect(argv.at(argv.indexOf("--permission-mode") + 1)).toBe("bypassPermissions");
      expect(argv).not.toContain("--tools");
      expect(argv).toContain("--session-id");
      // init 每轮消息到达后才来一行（不等第一条消息时一行都没有）：发一句，日志里才有它挑出来的几样。
      await post(s.app, SESSIONS.messages(s.projectId, sessionId), s.cookie, {
        text: "沙盒里说一句",
      });
      await until("日志里有 init", async () =>
        s.app.log.entries().some((e) => e.msg === "Claude Code 开始处理"),
      );
      const logged = s.app.log.entries().filter((e) => e.msg === "Claude Code 开始处理");
      expect(logged.at(-1)).toMatchObject({ permissionMode: "bypassPermissions" });
    } finally {
      await s.app.sessions.service.shutdown();
    }
  }, 60_000);

  it("试一下接上了 claude-code：通带回话；起不来的、连不上模型的各回一句人话", async () => {
    const s = await freshClaude();
    try {
      const admin = adminLogin(database.db, s.app.app);
      const cookie = await admin.cookie();
      const ok = await call(s.app.app, A.probe("claude"), { method: "POST", cookie });
      expect(ok.status).toBe(200);
      expect(ok.body).toMatchObject({ ok: true, reply: "好" });
      expect((ok.body as { latencyMs: number }).latencyMs).toBeLessThan(15_000);
      const broken = await call(s.app.app, A.probe("broken"), { method: "POST", cookie });
      expect(broken.body).toEqual({ ok: false, reason: "起不来：找不到命令，或者起不来" });
      const noauth = await call(s.app.app, A.probe("noauth"), { method: "POST", cookie });
      expect(noauth.body).toEqual({
        ok: false,
        reason: "代理连不上模型：Not logged in · Please run /login",
      });
      // 试一下的命令行：工具全关，不带续接。
      const probeLaunch = (await launchesIn(s.notebook, process.cwd())).at(-1) ?? [];
      expect(probeLaunch).toContain("--tools");
      expect(probeLaunch.at(probeLaunch.indexOf("--tools") + 1)).toBe("");
      expect(probeLaunch).not.toContain("--session-id");
      expect(probeLaunch).not.toContain("--resume");
      // 不通的那一次，标准错误的末尾在日志里。
      expect(s.app.log.entries().some((e) => e.msg === "试一下：标准错误的末尾")).toBe(true);
    } finally {
      await s.app.sessions.service.shutdown();
    }
  }, 60_000);
});
