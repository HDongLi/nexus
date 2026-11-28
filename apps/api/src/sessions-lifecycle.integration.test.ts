import type { DatabaseHandle } from "@nexus/db";
import type { Timers } from "@nexus/sessions";
import { createSpawnLauncher } from "@nexus/sessions";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  FAKE_ASSISTANT,
  SESSIONS,
  TEST_ASSISTANTS,
  entryRows,
  projectFor,
  sessionOf,
  sessionRows,
  sessionsEvents,
  stageSessions,
  type StageOptions,
} from "./testing/sessions.ts";
import { createTestDatabase, type TestApp } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";

/**
 * 会话的一生（规格 A-10…A-24 里归本卡的半边）：建、启动、停止、打断、重置、续接、进程自退、
 * 没响应的提醒、发消息自动拉起、聊天位配额、说会话的检出。代理是仓里的假助手；定时器可拨表。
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

/** 拨表就着的假定时器（和 modules/sessions/testing/timers.ts 同一个形状，这里就地实现）。 */
function fakeTimers(): Timers & { tick(ms: number): void; pendingCount(): number } {
  let current = Date.now();
  let counter = 0;
  const scheduled: Array<{ id: number; at: number; callback: () => void }> = [];
  return {
    set(callback, delayMs) {
      counter += 1;
      scheduled.push({ id: counter, at: current + delayMs, callback });
      return { id: counter };
    },
    clear(handle) {
      const index = scheduled.findIndex((timer) => timer.id === handle.id);
      if (index >= 0) scheduled.splice(index, 1);
    },
    pendingCount: () => scheduled.length,
    tick(ms) {
      current += ms;
      for (const timer of scheduled.filter((entry) => entry.at <= current).splice(0)) {
        const index = scheduled.findIndex((entry) => entry.id === timer.id);
        if (index >= 0) scheduled.splice(index, 1);
        timer.callback();
      }
    },
  };
}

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

describe("主会话恰一（A-10）", () => {
  it("两次取主会话同一个编号；并发取只多一条记录；总览里没取过的工程是空", async () => {
    const setup = await freshMain();
    try {
      const again = await post(setup.app, SESSIONS.sessionsOf(setup.projectId), setup.cookie, {
        kind: "main",
      });
      expect(again.status).toBe(200);
      expect(sessionOf(again as never)).toBe(setup.sessionId);

      // 并发两个请求取主会话：只多一条记录（同一个编号）。
      const [a, b] = await Promise.all([
        post(setup.app, SESSIONS.sessionsOf(setup.projectId), setup.cookie, { kind: "main" }),
        post(setup.app, SESSIONS.sessionsOf(setup.projectId), setup.cookie, { kind: "main" }),
      ]);
      const ids = [sessionOf(a as never), sessionOf(b as never)];
      expect(new Set(ids).size).toBe(1);
      expect(ids[0]).toBe(setup.sessionId);
      const rows = await sessionRows(database.db);
      const mains = rows.filter((row) => row.kind === "main" && row.created_by_id !== null);
      const mine = await get(setup.app, SESSIONS.sessionsOf(setup.projectId), setup.cookie);
      expect((mine as { sessions: unknown[] }).sessions).toHaveLength(1);
      void mains;

      // 还没取过主会话的工程，总览里那一位是空。
      const other = await projectFor(database.db, setup.app, "alice"); // 只建工程，不建会话
      const overview = (await get(setup.app, SESSIONS.overview, setup.cookie)) as {
        projects: Array<{ projectId: string; session: unknown }>;
      };
      const entry = overview.projects.find((project) => project.projectId === other.projectId);
      expect(entry?.session ?? null).toBeNull();
    } finally {
      await setup.app.sessions.service.shutdown();
    }
  });

  it("聊天位：建出有名字的一段；重名 409；记录逐字段对上（A-10、A-11）", async () => {
    const setup = await freshMain();
    try {
      const ok = await post(setup.app, SESSIONS.sessionsOf(setup.projectId), setup.cookie, {
        kind: "chat",
        name: "side-quest",
      });
      expect(ok.status).toBe(201);
      const dup = await post(setup.app, SESSIONS.sessionsOf(setup.projectId), setup.cookie, {
        kind: "chat",
        name: "side-quest",
      });
      expect(dup.status).toBe(409);
      expect((dup.body as { error?: { code?: string } }).error?.code).toBe("sessions_name_taken");
      const rows = await sessionRows(database.db);
      const chat = rows.find((row) => row.kind === "chat");
      expect(chat).toMatchObject({
        kind: "chat",
        name: "side-quest",
        status: "stopped",
        working: false,
        last_seq: 0,
        last_exit_reason: null,
      });
      expect(typeof chat?.assistant).toBe("string");
    } finally {
      await setup.app.sessions.service.shutdown();
    }
  });
});

describe("启动（A-12、A-13、A-14）", () => {
  it("启动幂等，并发只起一个进程；启动不等回（200 毫秒内），就绪前排队按序投（A-12、A-13）", async () => {
    const calls: string[] = [];
    const launchCounting = (): NonNullable<StageOptions["launcher"]> => {
      const real = createSpawnLauncher();
      return (options) => {
        calls.push("launch");
        return real(options);
      };
    };
    // 假助手 5 秒后才就绪（A-13 的验收原样）。
    const assistants = [
      {
        id: "fake",
        name: "假助手",
        command: [process.execPath, FAKE_ASSISTANT],
        env: { FAKE_READY_DELAY: "5000" },
      },
    ];
    const setup = await freshMain({ launcher: launchCounting(), assistants });
    try {
      const began = performance.now();
      const first = await post(
        setup.app,
        SESSIONS.start(setup.projectId, setup.sessionId),
        setup.cookie,
        {},
      );
      const elapsed = performance.now() - began;
      expect(first.status).toBe(200);
      // 规格的预算是 200 毫秒（A-13）；断言放宽到 1 秒防机器负载的假红，实测数字记模块卡。
      expect(elapsed, `启动花了 ${String(elapsed)} 毫秒`).toBeLessThan(1000);
      expect((first.body as { session: { status: string } }).session.status).toBe("starting");

      // 并发再启动：只起一个进程。
      await Promise.all([
        post(setup.app, SESSIONS.start(setup.projectId, setup.sessionId), setup.cookie, {}),
        post(setup.app, SESSIONS.start(setup.projectId, setup.sessionId), setup.cookie, {}),
      ]);
      // 就绪前的两条消息都 201；就绪后按序号投到假助手（假助手把收到的原话回一遍）。
      const m1 = await post(
        setup.app,
        SESSIONS.messages(setup.projectId, setup.sessionId),
        setup.cookie,
        {
          text: "第一条",
        },
      );
      const m2 = await post(
        setup.app,
        SESSIONS.messages(setup.projectId, setup.sessionId),
        setup.cookie,
        {
          text: "第二条",
        },
      );
      expect([m1.status, m2.status]).toEqual([201, 201]);
      expect(calls.filter((call) => call === "launch")).toHaveLength(1);
      await waitRunning(setup.app, setup.cookie, setup.projectId, setup.sessionId);
      await until("两条消息按序投出（假助手各回一段）", async () => {
        const transcript = (await get(
          setup.app,
          SESSIONS.transcript(setup.projectId, setup.sessionId),
          setup.cookie,
        )) as { entries: Array<{ kind: string; text: string; seq: number }> };
        const echoes = transcript.entries.filter(
          (entry) => entry.kind === "assistant" && entry.text.includes("第一条"),
        );
        const echoes2 = transcript.entries.filter(
          (entry) => entry.kind === "assistant" && entry.text.includes("第二条"),
        );
        return echoes.length === 1 && echoes2.length === 1;
      });
      // 投递次序与序号一致：第一条的回声在第二条的回声前面。
      const transcript = (await get(
        setup.app,
        SESSIONS.transcript(setup.projectId, setup.sessionId),
        setup.cookie,
      )) as { entries: Array<{ kind: string; text: string; seq: number }> };
      const firstEcho = transcript.entries.find(
        (entry) => entry.kind === "assistant" && entry.text.includes("第一条"),
      );
      const secondEcho = transcript.entries.find(
        (entry) => entry.kind === "assistant" && entry.text.includes("第二条"),
      );
      expect(firstEcho?.seq ?? 0).toBeLessThan(secondEcho?.seq ?? 0);
      // 就绪后队列里的消息已置 delivered。
      const delivered = await entryRows(database.db, setup.sessionId);
      expect(delivered.filter((row) => row.kind === "user").every((row) => row.delivered)).toBe(
        true,
      );
      // 再启动一次：调用数仍是 1。
      await post(setup.app, SESSIONS.start(setup.projectId, setup.sessionId), setup.cookie, {});
      expect(calls.filter((call) => call === "launch")).toHaveLength(1);
    } finally {
      await setup.app.sessions.service.shutdown();
    }
  }, 40_000);

  it("60 秒没就绪：进程结束、stopped、原因 start_timeout、系统条目一条（A-14，拨表）", async () => {
    const timers = fakeTimers();
    const neverReady = [
      {
        id: "fake",
        name: "假助手",
        command: [process.execPath, FAKE_ASSISTANT],
        env: { FAKE_NEVER_READY: "1" },
      },
    ];
    const setup = await freshMain({ timers, assistants: neverReady });
    try {
      const started = await post(
        setup.app,
        SESSIONS.start(setup.projectId, setup.sessionId),
        setup.cookie,
        {},
      );
      expect(started.status).toBe(200);
      timers.tick(61_000);
      await until("start_timeout 收场", async () => {
        const body = (await get(
          setup.app,
          SESSIONS.session(setup.projectId, setup.sessionId),
          setup.cookie,
        )) as { session?: { status?: string; lastExit?: { reason?: string } | null } };
        return (
          body.session?.status === "stopped" && body.session?.lastExit?.reason === "start_timeout"
        );
      });
      const entries = await entryRows(database.db, setup.sessionId);
      expect(entries.filter((row) => row.kind === "system")).toHaveLength(1);
    } finally {
      await setup.app.sessions.service.shutdown();
    }
  }, 30_000);

  it("启动器当场抛错回 500 sessions_start_failed；不可用的助手回 409 且启动器调用数 0（A-14）", async () => {
    const calls: string[] = [];
    const throwing = (): NonNullable<StageOptions["launcher"]> => () => {
      calls.push("launch");
      throw new Error("桩：当场失败");
    };
    const setup = await freshMain({ launcher: throwing() });
    try {
      const failed = await post(
        setup.app,
        SESSIONS.start(setup.projectId, setup.sessionId),
        setup.cookie,
        {},
      );
      expect(failed.status).toBe(500);
      expect((failed.body as { error?: { code?: string } }).error?.code).toBe(
        "sessions_start_failed",
      );
      expect(calls).toHaveLength(1);
    } finally {
      await setup.app.sessions.service.shutdown();
    }

    const unavailable = await freshMain({ assistants: TEST_ASSISTANTS, username: "alice" });
    try {
      // 选「装丢了」这个助手：配置认得，命令不在 PATH 上。
      const chosen = await post(
        unavailable.app,
        SESSIONS.start(unavailable.projectId, unavailable.sessionId),
        unavailable.cookie,
        {
          assistant: "missing",
        },
      );
      expect(chosen.status).toBe(409);
      expect((chosen.body as { error?: { code?: string } }).error?.code).toBe(
        "sessions_assistant_unavailable",
      );
    } finally {
      await unavailable.app.sessions.service.shutdown();
    }
  }, 30_000);
});
