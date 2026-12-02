import type { DatabaseHandle } from "@nexus/db";
import { createSessionsModule } from "@nexus/sessions";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { A, adminLogin, assistantRows, FAKE } from "./testing/assistants.ts";
import { createTestDatabase, call, memoryLog, type Reply, type TestApp } from "./testing/kit.ts";
import { hangingLauncher, projectFor, sessionOf, stageSessions } from "./testing/sessions.ts";

/**
 * 种子（设计 04b「和启动配置的关系」、待裁点 9，2026-12-02 T-0067）：空表加启动配置灌进去、第一条是默认、
 * 坏掉的那一条跳过、启动不失败、日志有那一行；表不空配置不读；测试现场的「换成这一份」；
 * 库是唯一来路——建会话认得库里的助手、认不得已删的，不点名用默认那条。
 */

let database: DatabaseHandle;
let dir: string;
let stage: TestApp;
const db = () => database.db;
const admin = adminLogin(
  undefined as unknown as DatabaseHandle["db"],
  undefined as unknown as TestApp["app"],
);

beforeAll(async () => {
  database = await createTestDatabase();
  dir = await mkdtemp(join(tmpdir(), "nexus-assistants-seed-"));
  stage = await stageSessions(db(), dir, { probeTimeoutMs: 5_000 });
  Object.assign(admin, adminLogin(db(), stage.app));
}, 60_000);

afterAll(async () => {
  await stage.sessions.service.shutdown();
  await database.close();
  await rm(dir, { recursive: true, force: true });
});

/** 起一个应用、跑完、关掉；每条用例的种子就是它的起点。 */
async function withStage<T>(
  assistants: readonly unknown[],
  run: (app: TestApp) => Promise<T>,
): Promise<T> {
  const app = await stageSessions(
    db(),
    await mkdtemp(join(tmpdir(), "nexus-assistants-seed-run-")),
    {
      assistants,
      probeTimeoutMs: 5_000,
    },
  );
  try {
    return await run(app);
  } finally {
    await app.sessions.service.shutdown();
  }
}

describe("种子（设计 04b「和启动配置的关系」，待裁点 9）", () => {
  it("空表加启动配置：灌进去、第一条是默认、创建人是空；坏掉的那一条跳过、启动不失败、日志有那一行", async () => {
    await withStage(
      [
        { id: "seed-a", name: "甲", command: [process.execPath, FAKE] },
        { id: "坏 编号", name: "乙", command: ["x"] },
        { id: "seed-c", name: "", command: ["x"] },
        { id: "seed-a", name: "重复编号", command: ["x"] },
        {
          id: "seed-d",
          name: "丁",
          command: [process.execPath, FAKE],
          env: { FAKE_TASK_MODE: "1" },
        },
        "不是对象",
      ],
      async (seeded) => {
        const rows = await assistantRows(db());
        expect(rows.map((r) => r.id)).toEqual(["seed-a", "seed-d"]);
        expect(rows.map((r) => r.is_default)).toEqual([true, false]);
        expect(rows.every((r) => r.created_by_id === null)).toBe(true);
        const warnings = seeded.log
          .entries()
          .filter((e) => e.msg === "启动配置里的助手种子不合格，跳过了");
        // 坏 编号、seed-c（名字空）、重复的 seed-a、不是对象：四条。
        expect(warnings).toHaveLength(4);
        const texts = warnings.map((w) => JSON.stringify(w));
        for (const label of ["坏 编号", "seed-c", "seed-a", "(没有编号)"])
          expect(
            texts.some((t) => t.includes(label)),
            label,
          ).toBe(true);
        // 日志里不带命令的值；种子不发事件。
        expect(texts.join()).not.toContain(FAKE);
        const events = await db().execute(
          sql`select payload from events where type = 'sessions.assistant.created'`,
        );
        expect(JSON.stringify(events.rows)).not.toContain("seed-a");
      },
    );
  });

  it("表不空：启动配置不读，记一行信息；boot({ assistants: [] }) 是「换成空的」", async () => {
    // boot({ assistants: [] }) 的语义是「换成这一份」：先清后灌成空的；没配启动配置就不必说「忽略了」。
    await withStage([], async (again) => {
      expect(await assistantRows(db())).toEqual([]);
      expect(
        again.log.entries().some((e) => e.msg === "助手表已有记录，忽略启动配置里的助手种子"),
      ).toBe(false);
    });
    // 直接灌两条，再直接调产品的种子那一步（绕过 kit 的先清后灌）：表不空，配置不读，skipped。
    await db().execute(
      sql`insert into assistants (id, name, adapter, command, env, env_names, model, effort, resume, is_default, created_at, updated_at) values ('kept', '留着的', 'ndjson', '["x"]'::jsonb, '{}'::jsonb, '[]'::jsonb, '', '', true, true, now(), now()), ('kept2', '留着的二', 'ndjson', '["x"]'::jsonb, '{}'::jsonb, '[]'::jsonb, '', '', true, false, now(), now())`,
    );
    const memory = memoryLog();
    const module = createSessionsModule({
      db: db(),
      eventLog: {
        emit: async () => {
          throw new Error("桩：种子不该发事件");
        },
      },
      projectsRoot: dir,
      dataDir: dir,
      git: { run: async () => ({ stdout: "", stderr: "" }) },
      canSeeProject: async () => true,
      listVisibleProjects: async () => [],
      slugOf: async () => "s",
      projectRepoPath: () => join(dir, "bare.git"),
      seedAssistants: [{ id: "should-not-be-read", name: "不该被读", command: ["x"] }],
      launcher: hangingLauncher(),
      log: memory.log,
      now: () => new Date(0),
    });
    const outcome = await module.service.seedAssistantsAtBoot();
    expect(outcome).toEqual({ kind: "skipped", existing: 2 });
    expect((await assistantRows(db())).map((r) => r.id)).toEqual(["kept", "kept2"]);
    expect(memory.entries().some((e) => e.msg === "助手表已有记录，忽略启动配置里的助手种子")).toBe(
      true,
    );
  });
});

describe("库是唯一来路：建会话认得库里的助手、认不得已删的；不点名用默认那条", () => {
  it("不重启就能被会话点名；删掉之后建会话点名它 400；不点名用默认那条", async () => {
    const cookie = await admin.cookie();
    await withStage(
      [
        { id: "live", name: "活的", command: [process.execPath, FAKE] },
        { id: "gone", name: "将删", command: [process.execPath, FAKE] },
      ],
      async (fresh) => {
        const p = await projectFor(db(), fresh, "assistant-live");
        const create = (body: Record<string, unknown>): Promise<Reply> =>
          call(fresh.app, `/api/v1/projects/${p.projectId}/sessions`, {
            method: "POST",
            cookie: p.cookie,
            body,
          });
        const ok = await create({ kind: "chat", name: "c1", assistant: "gone" });
        expect(ok.status).toBe(201);
        expect((await create({ kind: "chat", name: "c2", assistant: "nope" })).status).toBe(400);
        // 不点名：用默认那条（种子的第一条 live）。
        const dflt = await create({ kind: "chat", name: "c3" });
        expect((dflt.body as { session?: { assistant?: string } }).session?.assistant).toBe("live");
        // 删掉 gone：先收起用它的 c1，再删；之后点名它 400。
        const archived = await call(
          fresh.app,
          `/api/v1/projects/${p.projectId}/sessions/${sessionOf(ok)}`,
          { method: "DELETE", cookie: p.cookie },
        );
        expect(archived.status).toBe(200);
        expect((await call(fresh.app, A.one("gone"), { method: "DELETE", cookie })).status).toBe(
          200,
        );
        expect((await create({ kind: "chat", name: "c4", assistant: "gone" })).status).toBe(400);
      },
    );
  });
});
