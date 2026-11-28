import type { DatabaseHandle } from "@nexus/db";
import type { Timers } from "@nexus/sessions";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  FAKE_ASSISTANT,
  SESSIONS,
  entryRows,
  projectFor,
  sessionOf,
  sessionsEvents,
  stageSessions,
  type StageOptions,
} from "./testing/sessions.ts";
import { createTestDatabase, type TestApp } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";

/**
 * 会话的一生（规格 A-21…A-24、A-15，自 A-10…A-20 的文件分出来只因为行数上限）：
 * 进程自退、没响应的提醒、发消息自动拉起、聊天位配额、说会话的检出。代理是仓里的假助手。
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

describe("进程自退、没响应提醒、自动拉起、配额（A-21…A-24）", () => {
  it("假助手处理到一半自己退出：stopped、原因 exited、退出码对上、系统条目一条（A-21）", async () => {
    const selfExit = [
      {
        id: "fake",
        name: "假助手",
        command: [process.execPath, FAKE_ASSISTANT],
        env: { FAKE_MODE: "self_exit" },
      },
    ];
    const setup = await freshMain({ assistants: selfExit });
    try {
      await post(setup.app, SESSIONS.start(setup.projectId, setup.sessionId), setup.cookie, {});
      await waitRunning(setup.app, setup.cookie, setup.projectId, setup.sessionId);
      await post(setup.app, SESSIONS.messages(setup.projectId, setup.sessionId), setup.cookie, {
        text: "送你去退出",
      });
      await until("进程退出被如实记录", async () => {
        const body = (await get(
          setup.app,
          SESSIONS.session(setup.projectId, setup.sessionId),
          setup.cookie,
        )) as {
          session?: {
            status?: string;
            lastExit?: { reason?: string; code?: number | null } | null;
          };
        };
        return body.session?.status === "stopped" && body.session?.lastExit?.reason === "exited";
      });
      const body = (await get(
        setup.app,
        SESSIONS.session(setup.projectId, setup.sessionId),
        setup.cookie,
      )) as {
        session?: { lastExit?: { code?: number | null } | null };
      };
      expect(body.session?.lastExit?.code).toBe(7);
      const entries = await entryRows(database.db, setup.sessionId);
      expect(entries.filter((row) => row.kind === "system")).toHaveLength(1);
    } finally {
      await setup.app.sessions.service.shutdown();
    }
  }, 30_000);

  it("投出去 60 秒没有开始处理：系统条目一条；正常应答时没有（A-22，拨表）", async () => {
    const timers = fakeTimers();
    const silent = [
      {
        id: "fake",
        name: "假助手",
        command: [process.execPath, FAKE_ASSISTANT],
        env: { FAKE_MODE: "silent" },
      },
    ];
    const setup = await freshMain({ assistants: silent, timers });
    try {
      await post(setup.app, SESSIONS.start(setup.projectId, setup.sessionId), setup.cookie, {});
      await waitRunning(setup.app, setup.cookie, setup.projectId, setup.sessionId);
      const sent = await post(
        setup.app,
        SESSIONS.messages(setup.projectId, setup.sessionId),
        setup.cookie,
        {
          text: "等 60 秒",
        },
      );
      expect(sent.status).toBe(201);
      timers.tick(61_000);
      await until("没响应的提醒落了轨迹", async () => {
        const entries = await entryRows(database.db, setup.sessionId);
        return entries.some((row) => row.kind === "system" && row.text.includes("60 秒"));
      });
    } finally {
      await setup.app.sessions.service.shutdown();
    }

    // 对照组：正常应答的假助手不产生这条。
    const normal = await freshMain({ username: "alice" });
    try {
      await post(normal.app, SESSIONS.start(normal.projectId, normal.sessionId), normal.cookie, {});
      await waitRunning(normal.app, normal.cookie, normal.projectId, normal.sessionId);
      await post(normal.app, SESSIONS.messages(normal.projectId, normal.sessionId), normal.cookie, {
        text: "你好",
      });
      await until("回话来了", async () => {
        const entries = await entryRows(database.db, normal.sessionId);
        return entries.some((row) => row.kind === "assistant");
      });
      expect(
        (await entryRows(database.db, normal.sessionId)).filter((row) => row.kind === "system"),
      ).toHaveLength(0);
    } finally {
      await normal.app.sessions.service.shutdown();
    }
  }, 40_000);

  it("往没在跑的会话发消息：先拉起再投递；踢不起来也不影响 201（A-23）", async () => {
    const setup = await freshMain();
    try {
      await post(setup.app, SESSIONS.start(setup.projectId, setup.sessionId), setup.cookie, {});
      await waitRunning(setup.app, setup.cookie, setup.projectId, setup.sessionId);
      await post(setup.app, SESSIONS.stop(setup.projectId, setup.sessionId), setup.cookie);
      const sent = await post(
        setup.app,
        SESSIONS.messages(setup.projectId, setup.sessionId),
        setup.cookie,
        {
          text: "把我叫起来",
        },
      );
      expect(sent.status).toBe(201);
      const body = (await get(
        setup.app,
        SESSIONS.session(setup.projectId, setup.sessionId),
        setup.cookie,
      )) as {
        session?: { status?: string };
      };
      expect(["starting", "running"]).toContain(body.session?.status);
      await waitRunning(setup.app, setup.cookie, setup.projectId, setup.sessionId);
      await until("消息送到了（假助手回了原话）", async () => {
        const transcript = (await get(
          setup.app,
          SESSIONS.transcript(setup.projectId, setup.sessionId),
          setup.cookie,
        )) as { entries: Array<{ kind: string; text: string }> };
        return transcript.entries.some(
          (entry) => entry.kind === "assistant" && entry.text.includes("把我叫起来"),
        );
      });
    } finally {
      await setup.app.sessions.service.shutdown();
    }

    // 助手不可用：消息照样 201，轨迹里跟一条没送达。
    const broken = await freshMain({
      assistants: [{ id: "ghost", name: "没装的", command: ["nexus-assistant-not-installed-xyz"] }],
      username: "alice",
    });
    try {
      const sent = await post(
        broken.app,
        SESSIONS.messages(broken.projectId, broken.sessionId),
        broken.cookie,
        {
          text: "送不出去",
        },
      );
      expect(sent.status).toBe(201);
      await until("没送达的说明落了轨迹", async () => {
        const entries = await entryRows(database.db, broken.sessionId);
        return entries.some((row) => row.kind === "system" && row.text.includes("没有送达"));
      });
    } finally {
      await broken.app.sessions.service.shutdown();
    }
  }, 40_000);

  it("聊天位配额：在跑的到上限 409；已在跑的再启动不占位；停一个再开（A-24）", async () => {
    const setup = await freshMain({ chatQuota: 2 });
    try {
      // 主会话不算聊天位的配额（A-24 数的是在跑的聊天位）；建三个聊天位。
      const slots: string[] = [];
      for (const name of ["slot-1", "slot-2", "slot-3"]) {
        const created = await post(setup.app, SESSIONS.sessionsOf(setup.projectId), setup.cookie, {
          kind: "chat",
          name,
        });
        expect(created.status).toBe(201);
        slots.push(sessionOf(created as never));
      }
      expect(
        (
          await post(
            setup.app,
            SESSIONS.start(setup.projectId, slots[0] as string),
            setup.cookie,
            {},
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await post(
            setup.app,
            SESSIONS.start(setup.projectId, slots[1] as string),
            setup.cookie,
            {},
          )
        ).status,
      ).toBe(200);
      const fourth = await post(
        setup.app,
        SESSIONS.start(setup.projectId, slots[2] as string),
        setup.cookie,
        {},
      );
      expect(fourth.status).toBe(409);
      expect((fourth.body as { error?: { code?: string } }).error?.code).toBe(
        "sessions_quota_exceeded",
      );
      // 已在跑的位再启动：200，不占新位。
      expect(
        (
          await post(
            setup.app,
            SESSIONS.start(setup.projectId, slots[0] as string),
            setup.cookie,
            {},
          )
        ).status,
      ).toBe(200);
      // 停掉一个再开：201 建出的新位起得来。
      await post(setup.app, SESSIONS.stop(setup.projectId, slots[0] as string), setup.cookie);
      const fresh = await post(setup.app, SESSIONS.sessionsOf(setup.projectId), setup.cookie, {
        kind: "chat",
        name: "slot-4",
      });
      expect(fresh.status).toBe(201);
      const freshId = sessionOf(fresh as never);
      expect(
        (await post(setup.app, SESSIONS.start(setup.projectId, freshId), setup.cookie, {})).status,
      ).toBe(200);
    } finally {
      await setup.app.sessions.service.shutdown();
    }
  }, 40_000);
});
