import type { DatabaseHandle } from "@nexus/db";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  FAKE_ASSISTANT,
  SESSIONS,
  entryRows,
  projectFor,
  sessionOf,
  sessionsEvents,
  stageSessions,
  type EntryTableRow,
  type StageOptions,
} from "./testing/sessions.ts";
import { createTestDatabase, dumpWarnings, type TestApp } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";

/**
 * 会话的一生（规格 A-16…A-20、A-15，自 A-10…A-14 的文件分出来只因为行数上限）：
 * 停止、打断、重置、续接，和说会话的检出。代理是仓里的假助手。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
}, 30_000);

afterAll(async () => {
  await roots.removeAll();
  await database.close();
});

/** 等一个条件成立；超时把最近的事件摊开（证据先行）。 */
async function until(
  what: string,
  probe: () => Promise<boolean>,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    if (await probe()) return;
    if (performance.now() > deadline) {
      throw new Error(
        `等不到「${what}」；最近的事件：${JSON.stringify(await sessionsEvents(database.db)).slice(-600)}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
}

const post = async (
  app: TestApp,
  path: string,
  cookie: string,
  body?: unknown,
): Promise<{ status: number; body: any; requestId: string }> => {
  const res = await app.app.request(path, {
    method: "POST",
    headers: {
      cookie,
      host: "127.0.0.1:4261",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: text === "" ? undefined : (JSON.parse(text) as unknown),
    requestId: res.headers.get("x-request-id") ?? "",
  };
};

const get = async (app: TestApp, path: string, cookie: string): Promise<any> => {
  const res = await app.app.request(path, {
    headers: { cookie, host: "127.0.0.1:4261" },
  });
  return JSON.parse(await res.text()) as unknown;
};

/** 装一个应用、建一个工程和主会话，返回全套。 */
async function freshMain(options: StageOptions & { username?: string } = {}): Promise<{
  app: TestApp;
  cookie: string;
  projectId: string;
  sessionId: string;
  root: string;
}> {
  const root = await roots.fresh();
  const app = await stageSessions(database.db, root, options);
  const { cookie, projectId } = await projectFor(database.db, app, options.username ?? "alice");
  const created = await post(app, SESSIONS.sessionsOf(projectId), cookie, { kind: "main" });
  expect(created.status).toBe(201);
  return {
    app,
    cookie,
    projectId,
    sessionId: sessionOf(created as never),
    root,
  };
}

/** 等会话跑起来（状态 running）。 */
function waitRunning(app: TestApp, cookie: string, projectId: string, sessionId: string) {
  return until("会话 running", async () => {
    const body = (await get(app, SESSIONS.session(projectId, sessionId), cookie)) as {
      session?: { status?: string };
    };
    return body.session?.status === "running";
  });
}

describe("停止、打断、重置、续接（A-16…A-20）", () => {
  it("工作态由代理的事件决定：长回合里为真，打断后为假、进程还在（A-16、A-18）", async () => {
    const longTurn = [
      {
        id: "fake",
        name: "假助手",
        command: [process.execPath, FAKE_ASSISTANT],
        env: { FAKE_MODE: "long_turn" },
      },
    ];
    const setup = await freshMain({ assistants: longTurn });
    try {
      const started = await post(
        setup.app,
        SESSIONS.start(setup.projectId, setup.sessionId),
        setup.cookie,
        {},
      );
      expect(started.status).toBe(200);
      await waitRunning(setup.app, setup.cookie, setup.projectId, setup.sessionId);
      await post(setup.app, SESSIONS.messages(setup.projectId, setup.sessionId), setup.cookie, {
        text: "慢慢想",
      });
      await until("工作态为真", async () => {
        const body = (await get(
          setup.app,
          SESSIONS.session(setup.projectId, setup.sessionId),
          setup.cookie,
        )) as {
          session?: { working?: boolean };
        };
        return body.session?.working === true;
      });
      const interrupted = await post(
        setup.app,
        SESSIONS.interrupt(setup.projectId, setup.sessionId),
        setup.cookie,
      );
      expect(interrupted.status).toBe(200);
      const body = (await get(
        setup.app,
        SESSIONS.session(setup.projectId, setup.sessionId),
        setup.cookie,
      )) as {
        session?: { working?: boolean; status?: string };
      };
      expect(body.session?.working).toBe(false);
      expect(body.session?.status).toBe("running");
      const entries = await entryRows(database.db, setup.sessionId);
      expect(entries.some((row) => row.kind === "system")).toBe(true);
      // 进程还在：再发一条消息，长回合的假助手照常接（不打断到进程层）。
      expect(
        (
          await post(setup.app, SESSIONS.messages(setup.projectId, setup.sessionId), setup.cookie, {
            text: "还在吗",
          })
        ).status,
      ).toBe(201);
    } finally {
      await setup.app.sessions.service.shutdown();
    }
  }, 30_000);

  it("停止：立即回 200，之后进程不在；记录和轨迹都留着（A-17）", async () => {
    const ignoring = [
      {
        id: "fake",
        name: "假助手",
        command: [process.execPath, FAKE_ASSISTANT],
        env: { FAKE_IGNORE_TERM: "1" },
      },
    ];
    const setup = await freshMain({ assistants: ignoring });
    try {
      await post(setup.app, SESSIONS.start(setup.projectId, setup.sessionId), setup.cookie, {});
      await waitRunning(setup.app, setup.cookie, setup.projectId, setup.sessionId);
      const before = await entryRows(database.db, setup.sessionId);
      const began = performance.now();
      const stopped = await post(
        setup.app,
        SESSIONS.stop(setup.projectId, setup.sessionId),
        setup.cookie,
      );
      expect(performance.now() - began).toBeLessThan(15_000);
      expect(stopped.status).toBe(200);
      expect((stopped.body as { session: { status: string } }).session.status).toBe("stopped");
      await until("进程不在了", async () => {
        const body = (await get(
          setup.app,
          SESSIONS.session(setup.projectId, setup.sessionId),
          setup.cookie,
        )) as {
          session?: { status?: string; lastExit?: { reason?: string } | null };
        };
        return body.session?.status === "stopped" && body.session?.lastExit?.reason === "person";
      });
      const after = await entryRows(database.db, setup.sessionId);
      expect(after).toHaveLength(before.length);
      // 本来就没在跑的再停一次：200，什么都不做。
      const idle = await post(
        setup.app,
        SESSIONS.stop(setup.projectId, setup.sessionId),
        setup.cookie,
      );
      expect(idle.status).toBe(200);
    } finally {
      await setup.app.sessions.service.shutdown();
    }
  }, 30_000);

  it("重置：轨迹不删、多一条系统条目，新进程收不到之前的消息；续接标识只在重置时换新（A-19、A-20）", async () => {
    const resumeEcho = [
      {
        id: "fake",
        name: "假助手",
        command: [process.execPath, FAKE_ASSISTANT],
        env: { FAKE_RESUME_ECHO: "1" },
      },
    ];
    const setup = await freshMain({ assistants: resumeEcho });
    try {
      await post(setup.app, SESSIONS.start(setup.projectId, setup.sessionId), setup.cookie, {});
      await waitRunning(setup.app, setup.cookie, setup.projectId, setup.sessionId);
      await post(setup.app, SESSIONS.messages(setup.projectId, setup.sessionId), setup.cookie, {
        text: "旧话一",
      });
      await post(setup.app, SESSIONS.messages(setup.projectId, setup.sessionId), setup.cookie, {
        text: "旧话二",
      });
      await until("两条都回了", async () => {
        const transcript = (await get(
          setup.app,
          SESSIONS.transcript(setup.projectId, setup.sessionId),
          setup.cookie,
        )) as { entries: Array<{ kind: string }> };
        return transcript.entries.filter((entry) => entry.kind === "assistant").length >= 2;
      });
      const before = await entryRows(database.db, setup.sessionId);
      const reset = await post(
        setup.app,
        SESSIONS.start(setup.projectId, setup.sessionId),
        setup.cookie,
        {
          reset: true,
        },
      );
      expect(reset.status).toBe(200);
      await waitRunning(setup.app, setup.cookie, setup.projectId, setup.sessionId);
      // 续接的回声条目是异步落的（2026-11-29，审查 D-02③）：包进 until，等它落表再数。
      let after: EntryTableRow[] = [];
      await until("续接回声条目落表", async () => {
        after = await entryRows(database.db, setup.sessionId);
        return after.length >= before.length + 2;
      });
      // 轨迹一条不删，多一条系统条目（重置的说明）加一条续接标识的回声（假助手把收到的标识原样交回）。
      expect(after.length).toBe(before.length + 2);
      expect(after.filter((row) => row.kind === "system")).toHaveLength(1);
      // 新进程收不到之前那两条：新的 assistant 条目只有续接标识的回声，没有旧话。
      const newEchoes = after
        .filter((row) => row.kind === "assistant")
        .filter((row) => row.text.includes("续接标识"));
      expect(newEchoes).toHaveLength(1);
      expect(
        after.filter((row) => row.seq > before.length).some((row) => row.text.includes("旧话")),
      ).toBe(false);
    } finally {
      await setup.app.sessions.service.shutdown();
    }
  }, 30_000);

  it("助手声明不支持续接：每次启动记一条系统条目（A-20）", async () => {
    const noResume = [
      {
        id: "fake",
        name: "假助手",
        command: [process.execPath, FAKE_ASSISTANT],
        env: { FAKE_MODE: "silent" },
        resume: false,
      },
    ];
    const setup = await freshMain({ assistants: noResume });
    try {
      await post(setup.app, SESSIONS.messages(setup.projectId, setup.sessionId), setup.cookie, {
        text: "先说一句",
      });
      await waitRunning(setup.app, setup.cookie, setup.projectId, setup.sessionId);
      // 第一次启动（发消息带起的）：有历史（1 条），支持续接与否看这条系统条目。
      await post(setup.app, SESSIONS.stop(setup.projectId, setup.sessionId), setup.cookie);
      const restart = await post(
        setup.app,
        SESSIONS.start(setup.projectId, setup.sessionId),
        setup.cookie,
        {},
      );
      // 这里意外红了多半是「停完立刻起」的时敏缝（审查 D-02①）：红时把 warn/error 日志摊开当现场。
      expect(restart.status, dumpWarnings(setup.app)).toBe(200);
      await waitRunning(setup.app, setup.cookie, setup.projectId, setup.sessionId);
      const entries = await entryRows(database.db, setup.sessionId);
      // 两次启动都有历史（第一次启动时那条消息已经落库），每次各记一条（A-20：每次启动都记）。
      expect(
        entries.filter((row) => row.kind === "system" && row.text.includes("不支持续接")),
      ).toHaveLength(2);
    } finally {
      await setup.app.sessions.service.shutdown();
    }
  }, 30_000);
});

describe("说会话的检出（A-15）", () => {
  it("启动后目录的清单等于默认分支；里面改文件不动工程；停会话目录收回", async () => {
    const setup = await freshMain();
    try {
      const started = await post(
        setup.app,
        SESSIONS.start(setup.projectId, setup.sessionId),
        setup.cookie,
        {},
      );
      expect(started.status).toBe(200);
      const workspaceDir = join(setup.root, ".workspaces", setup.sessionId);
      await until("检出目录出现了", async () => {
        try {
          const listing = await readdir(workspaceDir);
          return listing.length > 0;
        } catch {
          return false;
        }
      });
      // 平台给的目录里有默认分支的文件（工程模块的初始三件）。
      const listing = await readdir(workspaceDir);
      expect(listing).toContain("README.md");
      // 代理在里面改了什么，平台一概不收：改文件，工程详情的最新提交不变。
      const headBefore = (await get(
        setup.app,
        `/api/v1/projects/${setup.projectId}`,
        setup.cookie,
      )) as { project: { head: { commitId: string } } };
      await writeFile(join(workspaceDir, "README.md"), "代理乱改的", "utf8");
      const headAfter = (await get(
        setup.app,
        `/api/v1/projects/${setup.projectId}`,
        setup.cookie,
      )) as { project: { head: { commitId: string } } };
      expect(headAfter.project.head.commitId).toBe(headBefore.project.head.commitId);
      expect(await readFile(join(workspaceDir, "README.md"), "utf8")).toBe("代理乱改的");
      // 停会话：目录收回。
      await post(setup.app, SESSIONS.stop(setup.projectId, setup.sessionId), setup.cookie);
      await until("工作目录收回", async () => {
        try {
          await readdir(workspaceDir);
          return false;
        } catch {
          return true;
        }
      });
    } finally {
      await setup.app.sessions.service.shutdown();
    }
  }, 40_000);
});
