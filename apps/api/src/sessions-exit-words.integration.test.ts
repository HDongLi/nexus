import type { DatabaseHandle } from "@nexus/db";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  fakeClaudeAssistant,
  fakeClaudeWrapperInTempDir,
  postJson,
  waitUntil,
} from "./testing/claude.ts";
import { createTestDatabase, dumpWarnings } from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";
import {
  SESSIONS,
  entryRows,
  projectFor,
  sessionOf,
  sessionsEvents,
  stageSessions,
} from "./testing/sessions.ts";

/**
 * 报错不是凭据（规格 IN-21 的集成那一条，并入 A-21 的场景；设计 12「named-secret 的收紧」，2026-12-03 T-0095）：
 * 假助手以一行 `Error: …` 没就绪就退出，「退出之前的话」那条系统条目里读得出原句——收紧之前这一句会被整句脱敏成
 * `[REDACTED:named-secret]`（2026-12-02 实弹）。`FAKE_CLAUDE_FAIL_START=error` 是新加的取值；原来的 `1` 和断言它的用例
 * （sessions-claude-adapter）一个字不动。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let wrapper: string;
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

describe("没就绪就退出时说的是一行报错", () => {
  it("系统条目是「代理没有就绪就退出了。它说的最后一句话：Error: fake-claude: cannot start (exit 1)」，原句读得出来", async () => {
    const root = await roots.fresh();
    const notebook = join(root, ".notebook");
    const app = await stageSessions(database.db, root, {
      assistants: [
        fakeClaudeAssistant(wrapper, notebook, { id: "claude" }),
        fakeClaudeAssistant(wrapper, notebook, {
          id: "broken",
          env: { FAKE_CLAUDE_FAIL_START: "error" },
        }),
      ],
    });
    try {
      const { cookie, projectId } = await projectFor(database.db, app, "exit-words");
      const created = await postJson(app, SESSIONS.sessionsOf(projectId), cookie, {
        kind: "chat",
        name: "broken-words",
        assistant: "broken",
      });
      expect(created.status).toBe(201);
      const sessionId = sessionOf(created as never);
      const started = await postJson(app, SESSIONS.start(projectId, sessionId), cookie, {});
      expect(started.status, dumpWarnings(app)).toBe(200);
      // 等会话行收场（状态 stopped、原因 exited），不拿退出码当判据（见 testing/claude.ts 的 stopSettled）。
      await waitUntil("会话按 exited 收场", async () => {
        const res = await app.app.request(SESSIONS.session(projectId, sessionId), {
          headers: { host: "127.0.0.1:4261", cookie },
        });
        const session = (
          (await res.json()) as {
            session: { status: string; lastExit: { reason: string } | null };
          }
        ).session;
        return session.status === "stopped" && session.lastExit?.reason === "exited";
      });
      const rows = await entryRows(database.db, sessionId);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.kind).toBe("system");
      expect(rows[0]?.text).toBe(
        "代理没有就绪就退出了。它说的最后一句话：Error: fake-claude: cannot start (exit 1)",
      );
      expect(rows[0]?.text).not.toContain("[REDACTED:");
      // 出方向那一遍安检没有留命中
      expect(
        (await sessionsEvents(database.db, "sessions.message.redacted")).some(
          (e) => e.subject === sessionId,
        ),
      ).toBe(false);
    } finally {
      await app.inspection.service.shutdown();
      await app.sessions.service.shutdown();
    }
  }, 40_000);
});
