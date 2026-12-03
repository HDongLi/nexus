import type { DatabaseHandle } from "@nexus/db";
import { platformCaller } from "@nexus/sessions";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { postJson } from "./testing/claude.ts";
import { exitingLauncher } from "./testing/inspection-stage.ts";
import { createTestDatabase, dumpWarnings, type TestApp } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";
import {
  SESSIONS,
  entryRows,
  projectFor,
  rawSession,
  sessionOf,
  sessionsEvents,
  stageSessions,
} from "./testing/sessions.ts";

/**
 * 出口多的一样用例：给一个会话追加一条系统条目（规格 IN-37；设计 12「对会话模块的只增」第一个，2026-12-03 T-0095）。
 * 直接调 `service.appendSystemEntry(platformCaller(), …)`：轨迹多一条系统条目、序号接着排、会话状态不变、事件数不变、
 * 开着的那条实时流收到它；会话编号不存在什么都不写；收起过的会话照写；空白的文本也回 missing；超长截断打标记。
 * 安检这一片调它的那一半在 inspection-model.integration.test.ts。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let app: TestApp;

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  app = await stageSessions(database.db, await roots.fresh(), { launcher: exitingLauncher() });
}, 30_000);

afterAll(async () => {
  await app.inspection.service.shutdown();
  await app.sessions.service.shutdown();
  await roots.removeAll();
  await database.close();
});

const db = () => database.db;

/** 建一个带主会话的工程。 */
async function freshChat(
  username: string,
): Promise<{ cookie: string; projectId: string; sessionId: string }> {
  const { cookie, projectId } = await projectFor(db(), app, username);
  const created = await postJson(app, SESSIONS.sessionsOf(projectId), cookie, { kind: "main" });
  expect(created.status).toBe(201);
  return { cookie, projectId, sessionId: sessionOf(created as never) };
}

describe("给一个会话追加一条系统条目（IN-37）", () => {
  it("轨迹多一条系统条目（旧的在前、序号接着排）、会话状态不变、事件数不变、开着的那条实时流收到它", async () => {
    const chat = await freshChat("notice-member");
    const eventsBefore = (await sessionsEvents(db())).length;
    // 开着的那条流：订阅在追加之前
    const received: Array<{ seq: number | undefined; kind: string | undefined }> = [];
    const unsubscribe = app.sessions.service.subscribeStream(chat.sessionId, (message) => {
      // 实时流上的条目形状不固定（unknown）：只取断言要用的两样
      if (message.kind !== "entry") return;
      const entry = message.entry as { seq?: number; kind?: string };
      received.push({ seq: entry.seq, kind: entry.kind });
    });
    // 先有一条人的消息（seq 1），系统条目接着排成 seq 2
    const sent = await postJson(
      app,
      SESSIONS.messages(chat.projectId, chat.sessionId),
      chat.cookie,
      { text: "第一句" },
    );
    expect(sent.status, dumpWarnings(app)).toBe(201);
    // 状态的基线取在追加之前（发消息那一回会拉起进程，状态本来就会动）
    const before = await rawSession(db(), chat.sessionId);
    const result = await app.sessions.service.appendSystemEntry(
      platformCaller(),
      chat.sessionId,
      "安检提示：第 1 条消息疑似含真实凭据（置信 90%）。",
    );
    expect(result).toEqual({ kind: "appended", seq: 2 });
    unsubscribe();
    const rows = await entryRows(db(), chat.sessionId);
    expect(rows.map((row) => [row.seq, row.kind, row.sender_id, row.delivered])).toEqual([
      [1, "user", expect.any(String), false],
      [2, "system", null, true],
    ]);
    expect(rows[1]?.text).toBe("安检提示：第 1 条消息疑似含真实凭据（置信 90%）。");
    // 不改会话的状态、不发会话模块的事件
    const after = await rawSession(db(), chat.sessionId);
    expect(after).toMatchObject({
      status: before?.status,
      working: before?.working,
      last_exit_reason: before?.last_exit_reason,
    });
    expect(after?.last_seq).toBe(2);
    expect((await sessionsEvents(db())).length).toBe(eventsBefore + 1);
    expect(received.some((m) => m.seq === 2 && m.kind === "system")).toBe(true);
    // 轨迹读得到（系统条目和别的条目一样）
    const read = await app.app.request(SESSIONS.transcript(chat.projectId, chat.sessionId), {
      headers: { host: "127.0.0.1:4261", cookie: chat.cookie },
    });
    const entries = ((await read.json()) as { entries: Array<{ seq: number; kind: string }> })
      .entries;
    expect(entries.map((e) => [e.seq, e.kind])).toEqual([
      [1, "user"],
      [2, "system"],
    ]);
  });

  it("会话编号不存在什么都不写；文本是空白的也回 missing", async () => {
    const missing = "00000000-0000-4000-8000-00000000dead";
    const chat = await freshChat("notice-blank");
    const eventsBefore = (await sessionsEvents(db())).length;
    expect(await app.sessions.service.appendSystemEntry(platformCaller(), missing, "提示")).toEqual(
      { kind: "missing" },
    );
    expect(
      await app.sessions.service.appendSystemEntry(platformCaller(), chat.sessionId, "   \n "),
    ).toEqual({ kind: "missing" });
    expect(await entryRows(db(), chat.sessionId)).toEqual([]);
    expect((await sessionsEvents(db())).length).toBe(eventsBefore);
  });

  it("收起过的会话照写：收起不删轨迹", async () => {
    const { cookie, projectId } = await projectFor(db(), app, "notice-archived");
    const created = await postJson(app, SESSIONS.sessionsOf(projectId), cookie, {
      kind: "chat",
      name: "archived-chat",
    });
    expect(created.status).toBe(201);
    const sessionId = sessionOf(created as never);
    const archived = await app.app.request(SESSIONS.session(projectId, sessionId), {
      method: "DELETE",
      headers: { host: "127.0.0.1:4261", cookie },
    });
    expect(archived.status).toBe(200);
    expect((await rawSession(db(), sessionId))?.archived_at).not.toBeNull();
    expect(
      await app.sessions.service.appendSystemEntry(platformCaller(), sessionId, "收起之后补的一句"),
    ).toEqual({
      kind: "appended",
      seq: 1,
    });
    expect((await entryRows(db(), sessionId))[0]?.text).toBe("收起之后补的一句");
  });

  it("超过 32000 个码点的照 A-35 截断并打标记", async () => {
    const chat = await freshChat("notice-long");
    const long = `${"字".repeat(32_000)}尾巴`;
    const result = await app.sessions.service.appendSystemEntry(
      platformCaller(),
      chat.sessionId,
      long,
    );
    expect(result).toEqual({ kind: "appended", seq: 1 });
    const [row] = await entryRows(db(), chat.sessionId);
    expect(row?.truncated).toBe(true);
    expect([...(row?.text ?? "")]).toHaveLength(32_000);
  });
});
