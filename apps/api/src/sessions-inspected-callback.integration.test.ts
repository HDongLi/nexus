import type { DatabaseHandle } from "@nexus/db";
import type { MessageInspected } from "@nexus/sessions";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { postJson } from "./testing/claude.ts";
import { createTestDatabase, call, dumpWarnings, type TestApp } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";
import {
  SESSIONS,
  blockingInspection,
  entryRows,
  hangingLauncher,
  projectFor,
  sessionOf,
  stageSessions,
} from "./testing/sessions.ts";

/**
 * 会话模块多出的可省回调 `onMessageInspected`（设计 12 裁决 1 的 A，只增；2026-12-03 T-0095）：
 * 给了记数的桩，一条 201 的消息叫一声，带会话编号、工程、序号、落库的文本、命中和请求号；422 和 400 的不叫；
 * 桩抛错消息照常 201。不给时 sendMessage 一字不变——既有的会话集成全绿是证据。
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

const db = () => database.db;

async function chat(
  app: TestApp,
  username: string,
): Promise<{ cookie: string; projectId: string; sessionId: string }> {
  const { cookie, projectId } = await projectFor(db(), app, username);
  const created = await postJson(app, SESSIONS.sessionsOf(projectId), cookie, { kind: "main" });
  expect(created.status).toBe(201);
  return { cookie, projectId, sessionId: sessionOf(created as never) };
}

const post = (
  app: TestApp,
  c: { cookie: string; projectId: string; sessionId: string },
  body: unknown,
  requestId?: string,
) =>
  call(app.app, SESSIONS.messages(c.projectId, c.sessionId), {
    method: "POST",
    cookie: c.cookie,
    body,
    ...(requestId === undefined ? {} : { requestId }),
  });

describe("落轨迹之后的那一声 onMessageInspected", () => {
  it("给了记数的桩：一条 201 的消息叫一声，带会话、工程、序号、落库的文本、命中和请求号；脱敏时文本是脱敏版、命中是规则层的", async () => {
    const calls: MessageInspected[] = [];
    const app = await stageSessions(db(), await roots.fresh(), {
      launcher: hangingLauncher(),
      onMessageInspected: (input) => calls.push(input),
    });
    try {
      const c = await chat(app, "inspected-ok");
      const clean = await post(app, c, { text: "把端口改成 9000" }, "req-inspected-1");
      expect(clean.status, dumpWarnings(app)).toBe(201);
      expect(calls).toEqual([
        {
          sessionId: c.sessionId,
          projectId: c.projectId,
          seq: 1,
          text: "把端口改成 9000",
          hits: [],
          traceId: "req-inspected-1",
        },
      ]);
      const secret = "token ghp_abcdefghijklmnopqrstuvwxyz012345 过期了";
      const redacted = await post(app, c, { text: secret }, "req-inspected-2");
      expect(redacted.status).toBe(201);
      expect(calls).toHaveLength(2);
      expect(calls[1]).toMatchObject({
        sessionId: c.sessionId,
        seq: 2,
        text: "token [REDACTED:github-token] 过期了",
        hits: [{ type: "github-token", count: 1 }],
        traceId: "req-inspected-2",
      });
      // 叫那一声的时候条目已经落库（事务提交之后）
      expect((await entryRows(db(), c.sessionId)).map((row) => row.seq)).toEqual([1, 2]);
    } finally {
      await app.inspection.service.shutdown();
      await app.sessions.service.shutdown();
    }
  });

  it("422（检查件判了拦截）和 400（附件编号不对）的不叫；被拦下那条什么都不落", async () => {
    const calls: MessageInspected[] = [];
    const app = await stageSessions(db(), await roots.fresh(), {
      inspect: blockingInspection,
      onMessageInspected: (input) => calls.push(input),
    });
    try {
      const c = await chat(app, "inspected-blocked");
      const blocked = await post(app, c, { text: "拦我" });
      expect(blocked.status).toBe(422);
      expect(calls).toEqual([]);
      // 附件编号不对：换回规则层再试（检查件是构造参数，这里只能整个应用换）
      expect(await entryRows(db(), c.sessionId)).toEqual([]);
    } finally {
      await app.inspection.service.shutdown();
      await app.sessions.service.shutdown();
    }
    const app2 = await stageSessions(db(), await roots.fresh(), {
      launcher: hangingLauncher(),
      onMessageInspected: (input) => calls.push(input),
    });
    try {
      const c = await chat(app2, "inspected-attachment");
      const bad = await post(app2, c, {
        text: "带一个不存在的附件",
        attachments: ["00000000-0000-4000-8000-00000000dead"],
      });
      expect(bad.status).toBe(400);
      expect(calls).toEqual([]);
      expect(await entryRows(db(), c.sessionId)).toEqual([]);
    } finally {
      await app2.inspection.service.shutdown();
      await app2.sessions.service.shutdown();
    }
  });

  it("桩抛错：消息照常 201，错误进日志", async () => {
    const app = await stageSessions(db(), await roots.fresh(), {
      launcher: hangingLauncher(),
      onMessageInspected: () => {
        throw new Error("安检的那一头炸了");
      },
    });
    try {
      const c = await chat(app, "inspected-throws");
      const sent = await post(app, c, { text: "照常发" });
      expect(sent.status, dumpWarnings(app)).toBe(201);
      const errors = app.log
        .entries()
        .filter((e) => e.level === 50)
        .map((e) => JSON.stringify(e));
      expect(
        errors.some((line) => line.includes("那一声没有叫成") && line.includes("安检的那一头炸了")),
        errors.join("\n"),
      ).toBe(true);
      expect((await entryRows(db(), c.sessionId)).map((row) => row.text)).toEqual(["照常发"]);
    } finally {
      await app.inspection.service.shutdown();
      await app.sessions.service.shutdown();
    }
  });
});
