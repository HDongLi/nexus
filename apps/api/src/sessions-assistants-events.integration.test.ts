import type { DatabaseHandle } from "@nexus/db";
import type { SessionsRepo } from "@nexus/sessions";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import {
  createTestDatabase,
  call,
  loginAs,
  seedUser,
  type Reply,
  type TestApp,
} from "./testing/kit.ts";
import { assistantRepoThatThrowsAfter } from "./testing/assistants.ts";
import { FAKE_ASSISTANT, stageSessions } from "./testing/sessions.ts";

/**
 * 助手管理的三个事件（设计 04b「事件」，2026-12-02 T-0067）：信封——类型、source、subject、payload 的键集合、
 * traceId 等于请求号；changes 不带命令和环境变量的值；写库和发事件同一个事务——仓储在写入之后抛错，四个场景各回滚一次；
 * 没变的写不发；种子灌进去的不发；试一下不发。
 *
 * 每条用例各起一个应用（都对着同一个库）：测试现场「给了清单就先清后灌」，所以每个应用从一份自己的种子开始。
 */

const PASSWORD = "assistants-events-pw";
const COMMAND_SECRET = "zq-command-arg-5b2e";
const ENV_SECRET = "zq-env-value-9c1d";

const A = {
  list: "/api/v1/assistants",
  one: (id: string): string => `/api/v1/assistants/${id}`,
  probe: (id: string): string => `/api/v1/assistants/${id}/probe`,
} as const;

const keys = (text: string): string[] => text.split(" ").sort();
const keysOf = (event: { payload: Record<string, unknown> }): string[] =>
  Object.keys(event.payload).sort();

interface AssistantEventRow {
  type: string;
  source: string;
  subject: string | null;
  payload: Record<string, unknown>;
  trace_id: string | null;
}
/** 会话模块里助手那三个事件的全部行（三个名字前缀相同，别的 sessions 事件不会撞）。 */
async function assistantEvents(db: DatabaseHandle["db"]): Promise<AssistantEventRow[]> {
  const rows = await db.execute(
    sql`select type, source, subject, payload, trace_id from events where source = 'sessions' and type like 'sessions.assistant.%' order by id`,
  );
  return rows.rows as unknown as AssistantEventRow[];
}
const eventCount = async (db: DatabaseHandle["db"]): Promise<number> =>
  ((await db.execute(sql`select count(*)::int as n from events`)).rows as Array<{ n: number }>)[0]
    ?.n ?? 0;
const assistantCount = async (db: DatabaseHandle["db"]): Promise<number> =>
  (
    (await db.execute(sql`select count(*)::int as n from assistants`)).rows as Array<{ n: number }>
  )[0]?.n ?? 0;

let database: DatabaseHandle;
let dir: string;
const db = () => database.db;
/** 管理员只种一次（用户名全库唯一），cookie 给每个应用的登录都用。 */
let admin: { id: string; cookie: string };

/** 起一个带会话模块的应用：种子就是这条用例的起点；可换仓储。调用方负责 shutdown。
 *  每条用例从干净的事件开始：先把助手那三个事件清掉（kit 的 boot 只清助手表）。 */
async function stageWith(assistants: readonly unknown[], repo?: SessionsRepo): Promise<TestApp> {
  await db().execute(
    sql`delete from events where source = 'sessions' and type like 'sessions.assistant.%'`,
  );
  const app = await stageSessions(db(), dir, {
    assistants,
    probeTimeoutMs: 5_000,
    ...(repo === undefined ? {} : { repo }),
  });
  return app;
}

beforeAll(async () => {
  database = await createTestDatabase();
  dir = await mkdtemp(join(tmpdir(), "nexus-assistant-events-"));
  // 先起一个空的应用只为登录管理员：cookie 是身份模块的，对同一个库的别的应用照样有效。
  const boot = await stageWith([]);
  const user = await seedUser(db(), {
    username: "assistants-events-admin",
    password: PASSWORD,
    isAdmin: true,
  });
  admin = { id: user.id, cookie: (await loginAs(boot.app, user.username, PASSWORD)).cookie };
  await boot.sessions.service.shutdown();
}, 60_000);

afterAll(async () => {
  await database.close();
  await rm(dir, { recursive: true, force: true });
});

/** 管理员打一条助手路由：请求号有才带（exactOptionalPropertyTypes）。 */
const send = (
  app: TestApp["app"],
  method: "POST" | "PATCH" | "DELETE",
  path: string,
  body?: Record<string, unknown>,
  requestId?: string,
): Promise<Reply> =>
  call(app, path, {
    method,
    cookie: admin.cookie,
    ...(body === undefined ? {} : { body }),
    ...(requestId === undefined ? {} : { requestId }),
  });
const createAssistant = (
  app: TestApp["app"],
  body: Record<string, unknown>,
  requestId?: string,
): Promise<Reply> => send(app, "POST", A.list, body, requestId);
const patch = (
  app: TestApp["app"],
  id: string,
  body: Record<string, unknown>,
  requestId?: string,
): Promise<Reply> => send(app, "PATCH", A.one(id), body, requestId);
const remove = (app: TestApp["app"], id: string, requestId?: string): Promise<Reply> =>
  send(app, "DELETE", A.one(id), undefined, requestId);

describe("三个事件逐场景（设计 04b「事件」）", () => {
  it("登记、改名加设默认、删：类型、source、subject、payload 的键集合、traceId 等于响应头的请求号，逐条照表", async () => {
    const stage = await stageWith([]);
    try {
      const created = await createAssistant(
        stage.app,
        { id: "ev-1", name: "甲", command: ["x", COMMAND_SECRET] },
        "ev-create",
      );
      expect(created.status).toBe(201);
      expect(created.requestId).toBe("ev-create");
      // 表里一条默认都没有时第一条自动是默认（设计 04b「形状」）：这里取消它的默认，和改名同一次。
      const updated = await patch(stage.app, "ev-1", { name: "乙", isDefault: false }, "ev-update");
      expect(updated.status).toBe(200);
      const deleted = await remove(stage.app, "ev-1", "ev-delete");
      expect(deleted.status).toBe(200);

      const events = await assistantEvents(db());
      expect(
        events.map((event) => [
          event.type,
          event.source,
          event.subject,
          keysOf(event),
          event.trace_id,
        ]),
      ).toEqual([
        [
          "sessions.assistant.created",
          "sessions",
          "ev-1",
          keys("assistantId name adapter actorId"),
          "ev-create",
        ],
        [
          "sessions.assistant.updated",
          "sessions",
          "ev-1",
          keys("assistantId actorId changes"),
          "ev-update",
        ],
        [
          "sessions.assistant.deleted",
          "sessions",
          "ev-1",
          keys("assistantId name actorId"),
          "ev-delete",
        ],
      ]);
      expect(events[0]?.payload).toEqual({
        assistantId: "ev-1",
        name: "甲",
        adapter: "ndjson",
        actorId: admin.id,
      });
      expect(events[1]?.payload).toEqual({
        assistantId: "ev-1",
        actorId: admin.id,
        changes: { name: { from: "甲", to: "乙" }, isDefault: { from: true, to: false } },
      });
      expect(events[2]?.payload).toEqual({ assistantId: "ev-1", name: "乙", actorId: admin.id });
    } finally {
      await stage.sessions.service.shutdown();
    }
  });

  it("changes 只列真变了的键：命令、env、envNames、续接只记 changed: true，不带值；整份 400 的改什么都不发", async () => {
    const stage = await stageWith([{ id: "ev-2", name: "丙", command: ["x"] }]);
    try {
      // claude-code 不许 resume: false：整份 400，什么都不写、不发。
      const rejected = await patch(
        stage.app,
        "ev-2",
        {
          command: ["y", COMMAND_SECRET],
          env: { K: ENV_SECRET },
          envNames: ["ZQ_NAME"],
          adapter: "claude-code",
          model: "claude-sonnet-4-5",
          effort: "high",
          resume: false,
        },
        "ev-update-2",
      );
      expect(rejected.status).toBe(400);
      expect(await assistantEvents(db())).toEqual([]);
      const ok = await patch(
        stage.app,
        "ev-2",
        {
          command: ["y", COMMAND_SECRET],
          env: { K: ENV_SECRET },
          envNames: ["ZQ_NAME"],
          resume: false,
        },
        "ev-update-3",
      );
      expect(ok.status).toBe(200);
      const events = await assistantEvents(db());
      expect(events.map((e) => [e.type, e.trace_id])).toEqual([
        ["sessions.assistant.updated", "ev-update-3"],
      ]);
      expect(events[0]?.payload).toEqual({
        assistantId: "ev-2",
        actorId: admin.id,
        changes: {
          command: { changed: true },
          env: { changed: true },
          envNames: { changed: true },
          resume: { changed: true },
        },
      });
      // 事件序列化后不含命令的参数、环境变量的值、透传的名字。
      const text = JSON.stringify([events[0]?.subject, events[0]?.payload]);
      for (const forbidden of [COMMAND_SECRET, ENV_SECRET, "ZQ_NAME"])
        expect(text).not.toContain(forbidden);
    } finally {
      await stage.sessions.service.shutdown();
    }
  });

  it("试一下不发事件；种子灌进去的不发事件", async () => {
    const stage = await stageWith([{ id: "ev-seed", name: "种子", command: ["x"] }]);
    try {
      expect(await assistantEvents(db())).toEqual([]);
      const created = await createAssistant(stage.app, {
        id: "ev-3",
        name: "丁",
        command: [process.execPath, FAKE_ASSISTANT],
      });
      expect(created.status).toBe(201);
      expect(await assistantEvents(db())).toHaveLength(1);
      const before = await eventCount(db());
      const probe = await call(stage.app, A.probe("ev-3"), {
        method: "POST",
        cookie: admin.cookie,
        requestId: "ev-probe",
      });
      expect(probe.status).toBe(200);
      expect(await eventCount(db())).toBe(before);
      // 全部事件里没有种子的编号。
      expect(JSON.stringify((await assistantEvents(db())).map((e) => e.payload))).not.toContain(
        "ev-seed",
      );
    } finally {
      await stage.sessions.service.shutdown();
    }
  });
});

describe("同事务（规格 A-69）", () => {
  it("登记：写进去之后抛错——回滚后助手数、事件数都不变", async () => {
    const roll = await stageWith([], assistantRepoThatThrowsAfter("insert"));
    try {
      const eventsBefore = await eventCount(db());
      const reply = await createAssistant(
        roll.app,
        { id: "rb-1", name: "回滚", command: ["x"] },
        "rb-1",
      );
      expect(reply.status).toBe(500);
      expect(reply.error?.code).toBe("internal_error");
      expect(await assistantCount(db())).toBe(0);
      expect(await eventCount(db())).toBe(eventsBefore);
    } finally {
      await roll.sessions.service.shutdown();
    }
  });

  it("改：写入之后抛错——名字没变、更新时间没动，没有新事件", async () => {
    const roll = await stageWith(
      [{ id: "rb-2", name: "旧", command: ["x"] }],
      assistantRepoThatThrowsAfter("update"),
    );
    try {
      const before = (
        await db().execute(sql`select name, updated_at from assistants where id = 'rb-2'`)
      ).rows;
      const eventsBefore = await eventCount(db());
      const reply = await patch(roll.app, "rb-2", { name: "新" });
      expect(reply.status).toBe(500);
      expect(
        (await db().execute(sql`select name, updated_at from assistants where id = 'rb-2'`)).rows,
      ).toEqual(before);
      expect(await eventCount(db())).toBe(eventsBefore);
    } finally {
      await roll.sessions.service.shutdown();
    }
  });

  it("设默认：先清后立之后抛错——默认标志回到原来那样，没有新事件", async () => {
    const roll = await stageWith(
      [
        { id: "rb-3", name: "甲", command: ["x"] },
        { id: "rb-4", name: "乙", command: ["x"] },
      ],
      assistantRepoThatThrowsAfter("setDefault"),
    );
    try {
      // 种子的第一条是默认。
      const eventsBefore = await eventCount(db());
      const reply = await patch(roll.app, "rb-4", { isDefault: true });
      expect(reply.status).toBe(500);
      const rows = await db().execute(sql`select id, is_default from assistants order by id`);
      expect(rows.rows).toEqual([
        { id: "rb-3", is_default: true },
        { id: "rb-4", is_default: false },
      ]);
      expect(await eventCount(db())).toBe(eventsBefore);
    } finally {
      await roll.sessions.service.shutdown();
    }
  });

  it("删：写入之后抛错——行还在，没有新事件", async () => {
    const roll = await stageWith(
      [{ id: "rb-5", name: "留", command: ["x"] }],
      assistantRepoThatThrowsAfter("delete"),
    );
    try {
      const eventsBefore = await eventCount(db());
      const reply = await remove(roll.app, "rb-5");
      expect(reply.status).toBe(500);
      expect(await assistantCount(db())).toBe(1);
      expect(await eventCount(db())).toBe(eventsBefore);
    } finally {
      await roll.sessions.service.shutdown();
    }
  });
});

describe("没变的写不发（设计 04b「表」：真变了才写）", () => {
  it("原值重发的改：事件数不变、更新时间不动；换了 envNames 的次序不算变", async () => {
    const live = await stageWith([
      { id: "same", name: "原样", command: ["x"], envNames: ["B", "A"] },
    ]);
    try {
      const before = (await db().execute(sql`select updated_at from assistants where id = 'same'`))
        .rows;
      const eventsBefore = await eventCount(db());
      expect((await patch(live.app, "same", { name: "原样" })).status).toBe(200);
      // 存的时候排序：次序换了等于没变。
      expect((await patch(live.app, "same", { envNames: ["A", "B"] })).status).toBe(200);
      expect(
        (await db().execute(sql`select updated_at from assistants where id = 'same'`)).rows,
      ).toEqual(before);
      expect(await eventCount(db())).toBe(eventsBefore);
    } finally {
      await live.sessions.service.shutdown();
    }
  });
});
