import type { DatabaseHandle } from "@nexus/db";
import { createSpawnLauncher } from "@nexus/sessions";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createHarness,
  createSandbox,
  credentialCount,
  newProject,
  sandboxOf,
  until,
} from "./testing/sandboxes.ts";
import {
  SESSIONS,
  entryRows,
  projectFor,
  rawSession,
  sessionOf,
  sessionsEvents,
  stageSessions,
  type StageOptions,
} from "./testing/sessions.ts";
import { createTestDatabase, type TestApp } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";

/**
 * 收起会话（规格「收起会话」一节 A-75 到 A-77 的验收栏；2026-12-01 T-0065）：第十八条路由 DELETE，只收起、
 * 记录和轨迹留着；清单和总览只含没收起的；已收起的不能再启动、发消息、打断；收起之后名字可以再用；
 * 主会话和沙盒会话不单独收起。代理是仓里的假助手。
 * 废弃沙盒时连带收起（A-57 勘误）在 sessions-sandbox-discard*.integration.test.ts；启动补账（A-78）在 sessions-reboot。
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

const HOST = { host: "127.0.0.1:4261" };

/** 打一条路由：不给方法时，有正文是 POST、没正文是 GET。带回状态、正文和请求号（事件的 traceId 对它）。 */
async function call(
  app: TestApp,
  path: string,
  cookie: string,
  init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; body: any; requestId: string }> {
  const res = await app.app.request(path, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers: {
      ...HOST,
      cookie,
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: text === "" ? undefined : (JSON.parse(text) as unknown),
    requestId: res.headers.get("x-request-id") ?? "",
  };
}

const archive = (app: TestApp, projectId: string, sessionId: string, cookie: string) =>
  call(app, SESSIONS.session(projectId, sessionId), cookie, { method: "DELETE" });

/** 装一个应用、建一个工程和它的主会话。 */
async function fresh(options: StageOptions = {}): Promise<{
  app: TestApp;
  cookie: string;
  projectId: string;
  mainId: string;
}> {
  const app = await stageSessions(database.db, await roots.fresh(), options);
  const { cookie, projectId } = await projectFor(database.db, app);
  const main = await call(app, SESSIONS.sessionsOf(projectId), cookie, { body: { kind: "main" } });
  expect(main.status).toBe(201);
  return { app, cookie, projectId, mainId: sessionOf(main as never) };
}

async function chat(
  app: TestApp,
  cookie: string,
  projectId: string,
  name: string,
): Promise<string> {
  const reply = await call(app, SESSIONS.sessionsOf(projectId), cookie, {
    body: { kind: "chat", name },
  });
  expect(reply.status, JSON.stringify(reply.body)).toBe(201);
  return sessionOf(reply as never);
}

/** 等一个会话的进程死透：凭据行随进程结束删掉（收尾的最后一步，比行上的状态硬）。 */
function waitDead(sessionId: string): Promise<void> {
  return until(
    database.db,
    "代理进程死透",
    async () => (await credentialCount(database.db, sessionId)) === 0,
  );
}

/** 清单里会话的编号，按清单的次序（主会话置顶）。 */
async function listedIds(app: TestApp, cookie: string, projectId: string): Promise<string[]> {
  const reply = await call(app, SESSIONS.sessionsOf(projectId), cookie);
  expect(reply.status).toBe(200);
  return (reply.body as { sessions: Array<{ id: string }> }).sessions.map((session) => session.id);
}

/** 总览里这个工程的在跑聊天位数。 */
async function runningChats(
  app: TestApp,
  cookie: string,
  projectId: string,
): Promise<number | undefined> {
  const reply = await call(app, SESSIONS.overview, cookie);
  expect(reply.status).toBe(200);
  return (
    reply.body as { projects: Array<{ projectId: string; runningChats: number }> }
  ).projects.find((project) => project.projectId === projectId)?.runningChats;
}

const ARCHIVED = "sessions.session.archived";

describe("收起（A-75）", () => {
  it("建聊天位、启动、收起：进程不在了、archivedAt 有值、事件一条；记录和轨迹都留着", async () => {
    const { app, cookie, projectId } = await fresh();
    try {
      const chatId = await chat(app, cookie, projectId, "side-quest");
      await call(app, SESSIONS.start(projectId, chatId), cookie, { body: {} });
      await call(app, SESSIONS.messages(projectId, chatId), cookie, {
        body: { text: "收起之前说的话" },
      });
      // 等假助手把这句回出来再数条目：收起前后的条目数才是同一个基准。
      await until(database.db, "假助手回话", async () =>
        (await entryRows(database.db, chatId)).some((entry) => entry.kind === "assistant"),
      );
      const entriesBefore = (await entryRows(database.db, chatId)).length;
      const archivedBefore = (await sessionsEvents(database.db, ARCHIVED)).length;
      expect(await credentialCount(database.db, chatId), "收起前进程在跑").toBe(1);

      const reply = await archive(app, projectId, chatId, cookie);

      expect(reply.status, JSON.stringify(reply.body)).toBe(200);
      // 回的会话是 stopped、退出原因按人停的记（和在跑的会话点停止同一条路），archivedAt 不是空串。
      expect(reply.body.session).toMatchObject({
        id: chatId,
        kind: "chat",
        name: "side-quest",
        status: "stopped",
      });
      expect(reply.body.session.archivedAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
      expect(reply.body.session.lastExit).toMatchObject({ reason: "person" });
      await waitDead(chatId);
      const row = await rawSession(database.db, chatId);
      expect(row).toMatchObject({ status: "stopped", last_exit_reason: "person" });
      expect(row?.archived_at).not.toBeNull();
      // 事件一条：类型、source、subject、键集合、traceId（A-67 的样子），操作者是收起的人。
      const archived = (await sessionsEvents(database.db, ARCHIVED)).slice(archivedBefore);
      expect(archived).toHaveLength(1);
      expect(archived[0]).toMatchObject({
        source: "sessions",
        subject: chatId,
        trace_id: reply.requestId,
      });
      expect(Object.keys(archived[0]?.payload ?? {}).sort()).toEqual(
        ["actorId", "kind", "name", "projectId", "sessionId"].sort(),
      );
      expect(archived[0]?.payload).toMatchObject({
        sessionId: chatId,
        projectId,
        kind: "chat",
        name: "side-quest",
      });
      // 操作者是收起的人：这个聊天位是他建的，所以等于行上的创建人。
      expect(archived[0]?.payload.actorId).toBe(row?.created_by_id);
      // 只收起、不删（产品负责人的裁定）：记录还在，轨迹一条不少。
      expect((await entryRows(database.db, chatId)).length).toBe(entriesBefore);
      expect(await listedIds(app, cookie, projectId)).not.toContain(chatId);
    } finally {
      await app.sessions.service.shutdown();
    }
  }, 60_000);

  it("没在跑的聊天位收起：不走停止（没有 stopped 事件）；再收一次 200、回它原样、什么都不做、不发事件", async () => {
    const { app, cookie, projectId } = await fresh();
    try {
      const chatId = await chat(app, cookie, projectId, "idle-chat");
      const baseline = (await sessionsEvents(database.db)).length;

      const first = await archive(app, projectId, chatId, cookie);
      const again = await archive(app, projectId, chatId, cookie);

      expect(first.status, JSON.stringify(first.body)).toBe(200);
      expect(again.status, JSON.stringify(again.body)).toBe(200);
      expect(again.body.session.archivedAt).toBe(first.body.session.archivedAt);
      expect(again.body.session.archivedAt).not.toBe("");
      // 整段只发了一条事件：收起的那条（没有 stopped，第二次收起也没有再发）。
      const events = (await sessionsEvents(database.db)).slice(baseline);
      expect(events.map((event) => event.type)).toEqual([ARCHIVED]);
      expect(events[0]?.trace_id).toBe(first.requestId);
      // 按编号读回它带着 archivedAt。
      const read = await call(app, SESSIONS.session(projectId, chatId), cookie);
      expect(read.status).toBe(200);
      expect(read.body.session.archivedAt).toBe(first.body.session.archivedAt);
    } finally {
      await app.sessions.service.shutdown();
    }
  }, 30_000);

  it("对主会话收起：409 sessions_main_session；主会话还在清单里，没被收起，没有事件", async () => {
    const { app, cookie, projectId, mainId } = await fresh();
    try {
      const baseline = (await sessionsEvents(database.db)).length;
      const reply = await archive(app, projectId, mainId, cookie);
      expect(reply.status).toBe(409);
      expect(reply.body.error.code).toBe("sessions_main_session");
      expect((await rawSession(database.db, mainId))?.archived_at).toBeNull();
      expect(await listedIds(app, cookie, projectId)).toEqual([mainId]);
      expect(await sessionsEvents(database.db)).toHaveLength(baseline);
    } finally {
      await app.sessions.service.shutdown();
    }
  }, 30_000);

  it("会话不在，或不属于路径里的工程：404 not_found，那个会话没被收起", async () => {
    const setup = await fresh();
    try {
      const chatId = await chat(setup.app, setup.cookie, setup.projectId, "mine");
      const elsewhere = await projectFor(database.db, setup.app);
      const stranger = await archive(setup.app, elsewhere.projectId, chatId, setup.cookie);
      expect(stranger.status).toBe(404);
      expect(stranger.body.error.code).toBe("not_found");
      const missing = await archive(setup.app, setup.projectId, randomUUID(), setup.cookie);
      expect(missing.status).toBe(404);
      expect((await rawSession(database.db, chatId))?.archived_at).toBeNull();
    } finally {
      await setup.app.sessions.service.shutdown();
    }
  }, 30_000);
});

describe("清单只列没收起的（A-76）", () => {
  it("收起后清单里没有它、总览不数它；按编号读回它、读轨迹照旧", async () => {
    const { app, cookie, projectId, mainId } = await fresh();
    try {
      const gone = await chat(app, cookie, projectId, "alpha");
      const kept = await chat(app, cookie, projectId, "beta");
      for (const id of [gone, kept])
        await call(app, SESSIONS.start(projectId, id), cookie, { body: {} });
      await until(
        database.db,
        "两个聊天位都 running（总览数到 2）",
        async () => (await runningChats(app, cookie, projectId)) === 2,
      );

      const reply = await archive(app, projectId, gone, cookie);

      expect(reply.status).toBe(200);
      await waitDead(gone);
      expect(await listedIds(app, cookie, projectId)).toEqual([mainId, kept]);
      expect(await runningChats(app, cookie, projectId)).toBe(1);
      // 按编号读、读轨迹对一个已收起的会话照旧回（带着 archivedAt）。
      const read = await call(app, SESSIONS.session(projectId, gone), cookie);
      expect(read.status).toBe(200);
      expect(read.body.session.archivedAt).not.toBe("");
      const transcript = await call(app, SESSIONS.transcript(projectId, gone), cookie);
      expect(transcript.status).toBe(200);
      expect(transcript.body).toMatchObject({ lastSeq: 0, hasMore: false });
      expect(transcript.body.entries).toEqual([]);
    } finally {
      await app.sessions.service.shutdown();
    }
  }, 60_000);

  it("对已收起的会话启动、发消息、打断各 409 sessions_session_archived；不写轨迹、不发事件、不起进程", async () => {
    const launched: string[] = [];
    const counting = (): NonNullable<StageOptions["launcher"]> => {
      const real = createSpawnLauncher();
      return (options) => {
        launched.push("launch");
        return real(options);
      };
    };
    const { app, cookie, projectId } = await fresh({ launcher: counting() });
    try {
      const chatId = await chat(app, cookie, projectId, "closed-chat");
      expect((await archive(app, projectId, chatId, cookie)).status).toBe(200);
      const baseline = (await sessionsEvents(database.db)).length;

      const started = await call(app, SESSIONS.start(projectId, chatId), cookie, { body: {} });
      const sent = await call(app, SESSIONS.messages(projectId, chatId), cookie, {
        body: { text: "还说话" },
      });
      const interrupted = await call(app, SESSIONS.interrupt(projectId, chatId), cookie, {
        method: "POST",
      });

      for (const reply of [started, sent, interrupted]) {
        expect(reply.status, JSON.stringify(reply.body)).toBe(409);
        expect(reply.body.error.code).toBe("sessions_session_archived");
      }
      expect(launched).toEqual([]);
      expect(await entryRows(database.db, chatId)).toEqual([]);
      expect(await sessionsEvents(database.db)).toHaveLength(baseline);
      // 停止不在此列：对一个已收起、本来就没在跑的会话，停止照旧回 200、什么都不做（A-17 的口径）。
      const stopped = await call(app, SESSIONS.stop(projectId, chatId), cookie, { method: "POST" });
      expect(stopped.status, JSON.stringify(stopped.body)).toBe(200);
    } finally {
      await app.sessions.service.shutdown();
    }
  }, 30_000);

  it("收起之后名字可以再用：同名再建 201；新的还在役时同名照旧 409", async () => {
    const { app, cookie, projectId, mainId } = await fresh();
    try {
      const old = await chat(app, cookie, projectId, "side-quest");
      expect((await archive(app, projectId, old, cookie)).status).toBe(200);

      const reborn = await call(app, SESSIONS.sessionsOf(projectId), cookie, {
        body: { kind: "chat", name: "side-quest" },
      });

      expect(reborn.status, JSON.stringify(reborn.body)).toBe(201);
      const newId = sessionOf(reborn as never);
      expect(newId).not.toBe(old);
      expect(reborn.body.session.archivedAt).toBe("");
      // 库里两行同名（一行收起、一行在役）：唯一索引只管没收起的，新的在役时再建同名照旧撞。
      expect(await rawSession(database.db, old)).toMatchObject({ name: "side-quest" });
      const third = await call(app, SESSIONS.sessionsOf(projectId), cookie, {
        body: { kind: "chat", name: "side-quest" },
      });
      expect(third.status).toBe(409);
      expect(third.body.error.code).toBe("sessions_name_taken");
      expect(await listedIds(app, cookie, projectId)).toEqual([mainId, newId]);
    } finally {
      await app.sessions.service.shutdown();
    }
  }, 30_000);
});

describe("沙盒会话跟着沙盒（A-77）", () => {
  it("对沙盒会话直接收起：409 sessions_sandbox_session；它还在清单里，没有收起事件", async () => {
    const root = await roots.fresh();
    const app = await stageSessions(database.db, root);
    try {
      const h = createHarness(database.db, app, root);
      const p = await newProject(h, "arch");
      const sandbox = sandboxOf(await createSandbox(h, p, "kept"));

      const reply = await archive(app, p.projectId, sandbox.sessionId, p.cookie);

      expect(reply.status, JSON.stringify(reply.body)).toBe(409);
      expect(reply.body.error.code).toBe("sessions_sandbox_session");
      expect((await rawSession(database.db, sandbox.sessionId))?.archived_at).toBeNull();
      expect(await listedIds(app, p.cookie, p.projectId)).toContain(sandbox.sessionId);
      // 沙盒会话不单独收起：它的去留跟着沙盒，废弃沙盒时才连带收起（A-57 勘误）。
      expect(
        (await sessionsEvents(database.db, ARCHIVED)).filter(
          (event) => event.subject === sandbox.sessionId,
        ),
      ).toEqual([]);
    } finally {
      await app.sessions.service.shutdown();
    }
  }, 60_000);
});
