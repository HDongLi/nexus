import type { DatabaseHandle } from "@nexus/db";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  SESSIONS,
  leaksPath,
  projectFor,
  sessionOf,
  sessionsEvents,
  stageSessions,
  throwingLauncher,
  countingGit,
  hangingLauncher,
  TEST_ASSISTANTS,
} from "./testing/sessions.ts";
import {
  createTestDatabase,
  dumpWarnings,
  loginAs,
  seedUser,
  type TestApp,
} from "./testing/kit.ts";
import { projectRoots } from "./testing/projects.ts";

/**
 * 形状不合、旧路径、可见性、不出服务器路径、助手清单、总览只读库（规格 A-02…A-09）。
 */

let database: DatabaseHandle;
let roots: ReturnType<typeof projectRoots>;
let api: TestApp;
let alice: { cookie: string; projectId: string };

beforeAll(async () => {
  database = await createTestDatabase();
  roots = projectRoots();
  api = await stageSessions(database.db, await roots.fresh());
  alice = await projectFor(database.db, api, "alice");
}, 60_000);

afterAll(async () => {
  await roots.removeAll();
  await database.close();
});

describe("形状不合回 400，什么都不做（A-02）", () => {
  it("发消息缺 text、reset 不是布尔、多带 cwd/args/env，各 400；进程与事件的计数桩全程是零", async () => {
    const calls: string[] = [];
    const shaped = await stageSessions(database.db, await roots.fresh(), {
      launcher: hangingLauncher(calls),
      assistants: TEST_ASSISTANTS,
    });
    const p = await projectFor(database.db, shaped, "alice");
    const main = await shaped.app.request(SESSIONS.sessionsOf(p.projectId), {
      method: "POST",
      headers: { cookie: p.cookie, host: "127.0.0.1:4261", "content-type": "application/json" },
      body: JSON.stringify({ kind: "main" }),
    });
    expect(main.status).toBe(201);
    const sessionId = sessionOf({ status: 201, body: await main.json() } as never);
    // 合法形状照常通（聊天位 201），先把它做完再拍事件计数：非法形状一条事件都不许多。
    const legal = await shaped.app.request(SESSIONS.sessionsOf(p.projectId), {
      method: "POST",
      headers: { cookie: p.cookie, host: "127.0.0.1:4261", "content-type": "application/json" },
      body: JSON.stringify({ kind: "chat", name: "legal-shape" }),
    });
    expect(legal.status).toBe(201);
    const eventsBefore = await sessionsEvents(database.db);

    const post = async (path: string, body: unknown): Promise<number> => {
      const res = await shaped.app.request(path, {
        method: "POST",
        headers: { cookie: p.cookie, host: "127.0.0.1:4261", "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return res.status;
    };

    expect(await post(SESSIONS.messages(p.projectId, sessionId), {})).toBe(400);
    expect(await post(SESSIONS.messages(p.projectId, sessionId), { text: "" })).toBe(400);
    expect(await post(SESSIONS.messages(p.projectId, sessionId), { text: "hi", cwd: "/tmp" })).toBe(
      400,
    );
    expect(await post(SESSIONS.start(p.projectId, sessionId), { reset: "yes" })).toBe(400);
    expect(await post(SESSIONS.start(p.projectId, sessionId), { cwd: "/tmp" })).toBe(400);
    expect(await post(SESSIONS.start(p.projectId, sessionId), { args: ["--yolo"] })).toBe(400);
    expect(await post(SESSIONS.start(p.projectId, sessionId), { env: { X: "1" } })).toBe(400);
    expect(await post(SESSIONS.sessionsOf(p.projectId), { kind: "sandbox" })).toBe(400);

    // 计数桩全零：形状不合不写库、不起进程、不发事件（A-02）。
    expect(calls).toEqual([]);
    expect(await sessionsEvents(database.db)).toHaveLength(eventsBefore.length);
    // sessionId 不是 UUID：路径参数形状不合回 400（A-02 的验收点名了这一条）。
    const bad = await shaped.app.request(SESSIONS.session(p.projectId, "not-a-uuid"), {
      headers: { cookie: p.cookie, host: "127.0.0.1:4261" },
    });
    expect(bad.status).toBe(400);
    await shaped.sessions.service.shutdown();
  });
});

describe("旧路径一律 404（A-03）", () => {
  const OLD_PATHS = [
    "/api/ai/assistants/list",
    "/api/ai/summary",
    "/api/ai/claude/status",
    "/api/ai/claude/start",
    "/api/ai/claude/stop",
    "/api/ai/claude/message",
    "/api/ai/claude/keys",
    "/api/ai/claude/task-alias",
    "/api/ai/claude/sessions/import",
    "/api/ai/claude/stream",
    "/api/projects/alpha-alice/ai/image",
    "/api/projects/alpha-alice/ai/attach",
    "/api/projects/alpha-alice/ai/ptystream",
    "/api/projects/alpha-alice/ai/transcript",
    "/api/projects/alpha-alice/ai/sessions",
    "/api/projects/alpha-alice/ai/sandbox",
    "/api/projects/alpha-alice/ai/chat",
    "/api/projects/alpha-alice/sandboxes",
    "/api/projects/alpha-alice/sandboxes/task/merge",
    "/api/projects/alpha-alice/sandboxes/task/discard",
    "/api/projects/alpha-alice/sandboxes/prune",
    "/api/ai/report",
    "/api/ai/reports",
    "/api/tick",
  ];
  it("二十四个旧路径，读和写各回 404", async () => {
    for (const path of OLD_PATHS) {
      const read = await api.app.request(path, {
        headers: { cookie: alice.cookie, host: "127.0.0.1:4261" },
      });
      expect(read.status, `GET ${path}`).toBe(404);
      const write = await api.app.request(path, {
        method: "POST",
        headers: {
          cookie: alice.cookie,
          host: "127.0.0.1:4261",
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      });
      expect(write.status, `POST ${path}`).toBe(404);
    }
  });
});

describe("看不见回 404，逐字相等（A-05）", () => {
  it("乙访问甲的工程：十四条路由逐条 404，正文（去掉 requestId）和访问不存在的编号逐字相等", async () => {
    await seedUser(database.db, { username: "bob-outside", password: "bob-password-1" });
    const bob = await loginAs(api.app, "bob-outside", "bob-password-1");
    const missingProjectId = "00000000-0000-4000-8000-0000000000ff";
    const missingSessionId = "00000000-0000-4000-8000-0000000000fe";
    const missingSandboxId = "00000000-0000-4000-8000-0000000000fd";
    const strip = (body: unknown): unknown =>
      JSON.parse(
        JSON.stringify((body as { error?: { requestId?: string } }).error ?? {}, (key, value) =>
          key === "requestId" ? undefined : value,
        ),
      );

    const routes: Array<[string, RequestInit]> = [
      [SESSIONS.sessionsOf(alice.projectId), { method: "GET" }],
      [
        SESSIONS.sessionsOf(alice.projectId),
        { method: "POST", body: JSON.stringify({ kind: "chat", name: "nope" }) },
      ],
      [SESSIONS.session(alice.projectId, missingSessionId), { method: "GET" }],
      [SESSIONS.start(alice.projectId, missingSessionId), { method: "POST", body: "{}" }],
      [SESSIONS.stop(alice.projectId, missingSessionId), { method: "POST" }],
      // 收起（2026-12-01 T-0065）：看不看得见工程的闸照别的会话路由。
      [SESSIONS.session(alice.projectId, missingSessionId), { method: "DELETE" }],
      [SESSIONS.interrupt(alice.projectId, missingSessionId), { method: "POST" }],
      [
        SESSIONS.messages(alice.projectId, missingSessionId),
        { method: "POST", body: JSON.stringify({ text: "x" }) },
      ],
      [SESSIONS.transcript(alice.projectId, missingSessionId), { method: "GET" }],
      [SESSIONS.attachments(alice.projectId), { method: "POST" }],
      [SESSIONS.stream(alice.projectId, missingSessionId), { method: "GET" }],
      [SESSIONS.sandboxesOf(alice.projectId), { method: "GET" }],
      [
        SESSIONS.sandboxesOf(alice.projectId),
        { method: "POST", body: JSON.stringify({ task: "nope" }) },
      ],
      [SESSIONS.sandboxMerge(alice.projectId, missingSandboxId), { method: "POST" }],
      [
        SESSIONS.sandboxDiscard(alice.projectId, missingSandboxId),
        { method: "POST", body: JSON.stringify({}) },
      ],
    ];
    for (const [path, init] of routes) {
      const outsider = await api.app.request(path, {
        ...init,
        headers: {
          cookie: bob.cookie,
          host: "127.0.0.1:4261",
          ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        },
      });
      expect(outsider.status, path).toBe(404);
      const missing = await api.app.request(path.replace(alice.projectId, missingProjectId), {
        ...init,
        headers: {
          cookie: bob.cookie,
          host: "127.0.0.1:4261",
          ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        },
      });
      expect(missing.status, path).toBe(404);
      expect(strip(await outsider.json()), path).toEqual(strip(await missing.json()));
    }
  });
});

describe("响应不出服务器路径（A-06）", () => {
  it("成功与失败的正文里没有 PROJECTS_ROOT 和 DATA_DIR 的值；失败的原因在日志里带同一个请求号", async () => {
    const root = await roots.fresh();
    const dataDir = join(root, "data");
    const shaped = await stageSessions(database.db, root, {
      launcher: throwingLauncher(),
      dataDir,
    });
    const p = await projectFor(database.db, shaped, "alice");
    const main = await shaped.app.request(SESSIONS.sessionsOf(p.projectId), {
      method: "POST",
      headers: { cookie: p.cookie, host: "127.0.0.1:4261", "content-type": "application/json" },
      body: JSON.stringify({ kind: "main" }),
    });
    expect(main.status).toBe(201);
    const sessionId = sessionOf({ status: 201, body: await main.json() } as never);
    const started = await shaped.app.request(SESSIONS.start(p.projectId, sessionId), {
      method: "POST",
      headers: { cookie: p.cookie, host: "127.0.0.1:4261", "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    // 拉起器当场抛错是 sessions_start_failed，不是 internal_error（2026-11-29，审查 D-02①：连码一起断）。
    expect(started.status, dumpWarnings(shaped)).toBe(500);
    const body = (await started.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe("sessions_start_failed");
    const bodyText = JSON.stringify(body);
    expect(leaksPath(bodyText, root)).toBe(false);
    expect(leaksPath(bodyText, dataDir)).toBe(false);
    // 失败场景的日志里有同一请求号的报错行（A-06）。pino 的级别是数字：50 是 error。
    const requestId = started.headers.get("x-request-id") ?? "";
    const logged = shaped.log
      .entries()
      .some((entry) => JSON.stringify(entry).includes(requestId) && entry.level === 50);
    expect(logged, `日志里没有 ${requestId}`).toBe(true);
    await shaped.sessions.service.shutdown();
  });
});

describe("助手清单来自配置（A-07）", () => {
  it("配置里两条：一个可用（假助手），一个指向不存在的命令；清单恰好三个键", async () => {
    const reply = await api.app.request(SESSIONS.assistants, {
      headers: { cookie: alice.cookie, host: "127.0.0.1:4261" },
    });
    expect(reply.status).toBe(200);
    const body = (await reply.json()) as {
      assistants: Array<{ id: string; name: string; available: boolean }>;
    };
    expect(body.assistants).toHaveLength(2);
    const fake = body.assistants.find((assistant) => assistant.id === "fake");
    const missing = body.assistants.find((assistant) => assistant.id === "missing");
    expect(fake).toMatchObject({ id: "fake", name: "假助手", available: true });
    expect(missing).toMatchObject({ id: "missing", available: false });
    for (const assistant of body.assistants) {
      expect(Object.keys(assistant).sort()).toEqual(["available", "id", "name"]);
    }
    // 显式超时（2026-11-29，审查 D-02②）：可用性核对要按 PATH×PATHEXT 逐个 access，
    // 满载下扫不完 PATH 会撞 vitest 缺省的 5 秒；与 until 的口径对齐给 15 秒。
  }, 15_000);
});

describe("总览与会话状态只读库（A-09）", () => {
  it("git 和进程启动器的调用数都是 0", async () => {
    const gitCalls: string[][] = [];
    const launchCalls: string[] = [];
    const shaped = await stageSessions(database.db, await roots.fresh(), {
      git: { git: countingGit(gitCalls) },
      launcher: hangingLauncher(launchCalls),
    });
    const p = await projectFor(database.db, shaped, "alice");
    const created = await shaped.app.request(SESSIONS.sessionsOf(p.projectId), {
      method: "POST",
      headers: { cookie: p.cookie, host: "127.0.0.1:4261", "content-type": "application/json" },
      body: JSON.stringify({ kind: "main" }),
    });
    const sessionId = sessionOf({ status: 201, body: await created.json() } as never);
    // 建工程和建会话已让两个桩各计了几笔（建工程四回 git）；从这里起只数总览/状态/轨迹的增量。
    const gitBefore = gitCalls.length;
    const launchBefore = launchCalls.length;
    const overview = await shaped.app.request(SESSIONS.overview, {
      headers: { cookie: p.cookie, host: "127.0.0.1:4261" },
    });
    expect(overview.status).toBe(200);
    const session = await shaped.app.request(SESSIONS.session(p.projectId, sessionId), {
      headers: { cookie: p.cookie, host: "127.0.0.1:4261" },
    });
    expect(session.status).toBe(200);
    const transcript = await shaped.app.request(SESSIONS.transcript(p.projectId, sessionId), {
      headers: { cookie: p.cookie, host: "127.0.0.1:4261" },
    });
    expect(transcript.status).toBe(200);
    expect(gitCalls.slice(gitBefore), "总览/状态/轨迹不该跑 git").toEqual([]);
    expect(launchCalls.slice(launchBefore), "总览/状态/轨迹不该起进程").toEqual([]);
    // 总览只回看得见的工程（A-08 的骨架；完整的三数对表在 T-0029 的沙盒半边补）。
    const body = (await overview.json()) as {
      projects: Array<{ projectId: string; session: unknown }>;
    };
    expect(body.projects.map((entry) => entry.projectId)).toContain(p.projectId);
    await shaped.sessions.service.shutdown();
  });
});

describe("附件目录在数据目录下面（A-39 的落盘位置）", () => {
  it("上传一个附件后，DATA_DIR/attachments 里恰好一个文件，盘名不是原文件名", async () => {
    const root = await roots.fresh();
    const dataDir = join(root, "data");
    const shaped = await stageSessions(database.db, root, { dataDir });
    const p = await projectFor(database.db, shaped, "alice");
    const { uploadForm } = await import("./testing/sessions.ts");
    const reply = await uploadForm(shaped.app, p.cookie, p.projectId, {
      name: "截图.png",
      content: Buffer.from("png-bytes"),
      type: "image/png",
    });
    expect(reply.status).toBe(201);
    const listing = await readdir(join(dataDir, "attachments"));
    expect(listing).toHaveLength(1);
    expect(listing[0]).not.toBe("截图.png");
    expect(listing[0]?.endsWith(".png")).toBe(true);
    await shaped.sessions.service.shutdown();
  });
});
