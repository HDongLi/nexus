import type { DatabaseHandle } from "@nexus/db";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, dumpWarnings, type TestApp } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";
import {
  SESSIONS,
  entryRows,
  leaksPath,
  projectFor,
  rawSession,
  sessionOf,
  sessionsEvents,
  stageSessions,
  type EntryTableRow,
} from "./testing/sessions.ts";
import {
  fakeClaudeAssistant,
  fakeClaudeWrapperInTempDir,
  getJson,
  launchesIn,
  postJson,
  readJsonl,
  stopSettled,
  waitUntil,
} from "./testing/claude.ts";

/**
 * Claude Code 适配器（2026-12-02 T-0068，设计 04b「验证」）：用假的 Claude Code（testing/fake-claude.ts，
 * 照实测的线协议说话、不起模型）走通会话的一生——就绪、发消息、工具调用的开始与结束、被拒、认证不通、
 * 打断后进程留着、停止先打断再请退、没就绪就退出时的「最后一句话」。
 * 续接、重置、续不上重起一次在 sessions-claude-resume.integration.test.ts；真件实弹在
 * sessions-claude-real.integration.test.ts（设了 NEXUS_TEST_CLAUDE=1 才跑）。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let wrapper: string;
/** 包装所在的临时目录，用完删。 */
let wrapDir: string;
/** 假的 Claude Code 的小本子目录，用完一并删。 */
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
  /** 这个会话的检出目录，也是假 Claude Code 的工作目录。 */
  workspace: string;
}

/** 装一个应用（助手是假的 Claude Code）、建一个工程和主会话。 */
async function freshClaude(extra: Parameters<typeof fakeClaudeAssistant>[2] = {}): Promise<Setup> {
  const root = await roots.fresh();
  const notebook = await mkdtemp(join(tmpdir(), "nexus-claude-notebook-"));
  notebooks.push(notebook);
  const app = await stageSessions(database.db, root, {
    assistants: [
      fakeClaudeAssistant(wrapper, notebook, { id: "claude", ...extra }),
      fakeClaudeAssistant(wrapper, notebook, {
        id: "broken",
        env: { FAKE_CLAUDE_FAIL_START: "1" },
      }),
    ],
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

const startAndWaitRunning = async (s: Setup): Promise<void> => {
  const started = await post(s.app, SESSIONS.start(s.projectId, s.sessionId), s.cookie, {});
  expect(started.status, dumpWarnings(s.app)).toBe(200);
  await until(
    "会话 running（握手回了就绪）",
    async () => (await sessionState(s)).status === "running",
  );
};

const send = async (s: Setup, text: string): Promise<void> => {
  const sent = await post(s.app, SESSIONS.messages(s.projectId, s.sessionId), s.cookie, { text });
  expect(sent.status, dumpWarnings(s.app)).toBe(201);
};

const entriesOf = (s: Setup): Promise<EntryTableRow[]> => entryRows(database.db, s.sessionId);

/** 等轨迹里出现这么多条条目（助手把这一轮说完了）。 */
const waitForEntries = (s: Setup, count: number): Promise<EntryTableRow[]> => {
  let rows: EntryTableRow[] = [];
  return until(`轨迹到 ${String(count)} 条`, async () => {
    rows = await entriesOf(s);
    return rows.length >= count;
  }).then(() => rows);
};

describe("Claude Code 适配器：一个会话的日常", () => {
  it("握手回的就是就绪；命令行按说会话拼（只读三件、关设置、--session-id）；一句「好」落成 assistant 条目", async () => {
    const s = await freshClaude({ model: "fake-model-x", effort: "low" });
    try {
      await startAndWaitRunning(s);
      const contextId = (await rawSession(database.db, s.sessionId))?.context_id as string;
      const launches = await launchesIn(s.notebook, s.workspace);
      expect(launches).toHaveLength(1);
      // 小本子记的是 node 进程的 argv（包装不在里面），从平台拼的第一个旗标起。
      expect(launches[0]).toEqual([
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--permission-prompts",
        "none",
        "--setting-sources",
        "",
        "--strict-mcp-config",
        "--tools",
        "Read,Glob,Grep",
        "--model",
        "fake-model-x",
        "--effort",
        "low",
        "--session-id",
        contextId,
      ]);
      // init 里挑出来的几样在日志里、工作目录的路径不在：见本用例末尾。
      await send(s, "只回复一个字：好");
      const rows = await waitForEntries(s, 2);
      expect(rows.map((row) => [row.kind, row.text])).toEqual([
        ["user", "只回复一个字：好"],
        ["assistant", "好"],
      ]);
      await until("状态回空闲", async () => {
        const session = await sessionState(s);
        return session.status === "running" && session.working === false;
      });
      const started = await sessionsEvents(database.db, "sessions.session.started");
      expect(started.some((e) => e.subject === s.sessionId && e.payload.cause === "person")).toBe(
        true,
      );
      const logged = s.app.log.entries().filter((e) => e.msg === "Claude Code 开始处理");
      expect(logged.length).toBe(1);
      expect(logged[0]).toMatchObject({
        permissionMode: "default",
        claudeCodeVersion: "fake-2.1.318",
        tools: ["Read", "Glob", "Grep"],
      });
      expect(JSON.stringify(logged)).not.toContain(s.root);
      expect(leaksPath(JSON.stringify(await sessionState(s)), s.root)).toBe(false);
    } finally {
      await s.app.sessions.service.shutdown();
    }
  }, 40_000);

  it("工具调用的开始与结束：两种结果（字符串、块数组）都落条目，摘要是相对路径和命令首行；几千行噪音一条不落", async () => {
    const s = await freshClaude();
    try {
      await startAndWaitRunning(s);
      await send(s, "FAKE_TOOL 看看");
      const rows = await waitForEntries(s, 6);
      await until("本轮结束", async () => (await sessionState(s)).working === false);
      expect(rows.map((row) => [row.kind, row.tool, row.text])).toEqual([
        ["user", "", "FAKE_TOOL 看看"],
        ["tool_call", "Read", "sample.txt"],
        ["tool_result", "", "1\talpha\n2\tbravo\n"],
        ["tool_call", "Bash", "printf done > out.txt"],
        ["tool_result", "", "ok"],
        ["assistant", "", "FAKE_TOOL 看看"],
      ]);
      expect((await entriesOf(s)).length).toBe(6);
    } finally {
      await s.app.sessions.service.shutdown();
    }
  }, 40_000);

  it("被拒的动作：工具结果带着出错的内容进来，本轮结束处说有几个动作被拒", async () => {
    const s = await freshClaude();
    try {
      await startAndWaitRunning(s);
      await send(s, "FAKE_DENIED 写一个");
      const rows = await waitForEntries(s, 5);
      expect(rows.map((row) => row.kind)).toEqual([
        "user",
        "tool_call",
        "tool_result",
        "assistant",
        "system",
      ]);
      expect(rows[4]?.text).toBe("有 1 个动作因权限被拒。");
      expect(rows[2]?.text).toContain("Permission to use Write has been denied");
    } finally {
      await s.app.sessions.service.shutdown();
    }
  }, 40_000);

  it("认证不通：合成的 assistant 行不进轨迹，result 的错记成「代理报错」；就绪已经过了，状态回空闲", async () => {
    const s = await freshClaude();
    try {
      await startAndWaitRunning(s);
      await send(s, "FAKE_API_ERROR");
      const rows = await waitForEntries(s, 2);
      expect(rows.map((row) => [row.kind, row.text])).toEqual([
        ["user", "FAKE_API_ERROR"],
        ["system", "代理报错：Not logged in · Please run /login"],
      ]);
      await until("状态回空闲", async () => (await sessionState(s)).working === false);
      expect((await sessionState(s)).status).toBe("running");
    } finally {
      await s.app.sessions.service.shutdown();
    }
  }, 40_000);
});

describe("打断与停止", () => {
  it("打断：控制请求发过去，本轮收场、工作态变假、系统条目一条，进程留着（再发一条照常）", async () => {
    const s = await freshClaude();
    try {
      await startAndWaitRunning(s);
      await send(s, "FAKE_LONG 慢慢想");
      await until("工作态为真", async () => (await sessionState(s)).working === true);
      const interrupted = await post(s.app, SESSIONS.interrupt(s.projectId, s.sessionId), s.cookie);
      expect(interrupted.status).toBe(200);
      const session = await sessionState(s);
      expect(session.working).toBe(false);
      expect(session.status).toBe("running");
      await until("「这一轮被打断了」落表", async () =>
        (await entriesOf(s)).some(
          (row) => row.kind === "system" && row.text === "这一轮被打断了。",
        ),
      );
      // 合成的 user 文本行没有进轨迹；被打断的 result 不另记报错。
      const rows = await entriesOf(s);
      expect(rows.some((row) => row.text.includes("Request interrupted"))).toBe(false);
      expect(rows.some((row) => row.text.includes("代理报错"))).toBe(false);
      // 进程留着：再发一条，假的 Claude Code 照常回，没有再拉起一次。
      await send(s, "还在吗");
      await until("回声到了", async () =>
        (await entriesOf(s)).some((row) => row.kind === "assistant" && row.text === "还在吗"),
      );
      expect(await launchesIn(s.notebook, s.workspace)).toHaveLength(1);
    } finally {
      await s.app.sessions.service.shutdown();
    }
  }, 40_000);

  it("停止先打断再请退：长回合里停，假的 Claude Code 先收到打断；轨迹说这一轮是被停掉的；之后进程不在了", async () => {
    const s = await freshClaude();
    try {
      await startAndWaitRunning(s);
      await send(s, "FAKE_LONG 慢慢想");
      await until("工作态为真", async () => (await sessionState(s)).working === true);
      const stopped = await post(s.app, SESSIONS.stop(s.projectId, s.sessionId), s.cookie);
      expect(stopped.status).toBe(200);
      // 落定为什么不等退出码见 stopSettled：POSIX 上人停的退出码是 null。
      await until("进程收场（人停的）", async () =>
        stopSettled(
          await sessionState(s),
          await sessionsEvents(database.db, "sessions.session.stopped"),
          s.sessionId,
        ),
      );
      const launches = await readJsonl(join(s.notebook, "launches.jsonl"));
      const pid = launches.find((row) => row.cwd === s.workspace)?.pid;
      const events = await readJsonl(join(s.notebook, "events.jsonl"));
      expect(events.some((row) => row.event === "interrupt" && row.pid === pid)).toBe(true);
      await until("「被停掉」那条落表", async () =>
        (await entriesOf(s)).some((row) =>
          row.text.includes("会话被停掉，它正在处理的那一轮被打断了"),
        ),
      );
      const rows = await entriesOf(s);
      expect(rows.some((row) => row.text.includes("进程退出了，它正在处理的那一轮没有做完"))).toBe(
        false,
      );
    } finally {
      await s.app.sessions.service.shutdown();
    }
  }, 40_000);
});

describe("退出之前的话（设计 04b）", () => {
  it("没就绪就退出：标准错误的第一行记成系统条目，全文连同会话编号进日志；原因 exited、退出码 1", async () => {
    const root = await roots.fresh();
    const notebook = await mkdtemp(join(tmpdir(), "nexus-claude-notebook-"));
    const app = await stageSessions(database.db, root, {
      assistants: [
        fakeClaudeAssistant(wrapper, notebook, { id: "claude" }),
        fakeClaudeAssistant(wrapper, notebook, {
          id: "broken",
          env: { FAKE_CLAUDE_FAIL_START: "1" },
        }),
      ],
    });
    try {
      const { cookie, projectId } = await projectFor(database.db, app);
      const created = await post(app, SESSIONS.sessionsOf(projectId), cookie, {
        kind: "chat",
        name: "broken-chat",
        assistant: "broken",
      });
      expect(created.status).toBe(201);
      const sessionId = sessionOf(created as never);
      const started = await post(app, SESSIONS.start(projectId, sessionId), cookie, {});
      expect(started.status, dumpWarnings(app)).toBe(200);
      await until("会话按 exited 收场", async () => {
        const session = (await get(app, SESSIONS.session(projectId, sessionId), cookie)).session;
        return session.status === "stopped" && session.lastExit?.reason === "exited";
      });
      const session = (await get(app, SESSIONS.session(projectId, sessionId), cookie)).session;
      expect(session.lastExit.code).toBe(1);
      const rows = await entryRows(database.db, sessionId);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.kind).toBe("system");
      expect(rows[0]?.text).toBe(
        "代理没有就绪就退出了。它说的最后一句话：fake-claude cannot start because FAKE_CLAUDE_FAIL_START is set",
      );
      const logged = app.log.entries().filter((e) => e.msg === "代理没就绪就退出了");
      expect(logged.length).toBe(1);
      expect(logged[0]?.sessionId).toBe(sessionId);
      expect(String(logged[0]?.stderr)).toContain("cannot start");
      // 没有就绪过：没有 started 事件，收起也不留检出。
      expect(
        (await sessionsEvents(database.db, "sessions.session.started")).some(
          (e) => e.subject === sessionId,
        ),
      ).toBe(false);
    } finally {
      await app.sessions.service.shutdown();
      await rm(notebook, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 40_000);
});
