import type { DatabaseHandle } from "@nexus/db";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  A,
  adminLogin,
  assistantRows,
  CONFIG_KEYS,
  fieldOf,
  keysOf,
  shapeOf,
} from "./testing/assistants.ts";
import {
  createTestDatabase,
  call,
  loginAs,
  seedUser,
  type Reply,
  type TestApp,
} from "./testing/kit.ts";
import { projectFor, sessionOf, SESSION_TEST_PASSWORD, stageSessions } from "./testing/sessions.ts";

/**
 * 助手存库与管理（设计 04b，2026-12-02 T-0067）：六条路由的访问级别、请求体严格、规则表的 400、
 * 新建/清单/改/删、两个新错误码、默认助手、删除被在用的会话拦下。进程内的库加真迁移、真路由、真 cookie、真假助手。
 * 试一下、按名字透传在 sessions-assistants-probe；种子在 sessions-assistants-seed；事件在 sessions-assistants-events。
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
  dir = await mkdtemp(join(tmpdir(), "nexus-assistants-"));
  stage = await stageSessions(db(), dir, { probeTimeoutMs: 5_000 });
  // adminLogin 的两个参数在 beforeAll 里才有：换一份真的。
  Object.assign(admin, adminLogin(db(), stage.app));
}, 60_000);

afterAll(async () => {
  await stage.sessions.service.shutdown();
  await database.close();
  await rm(dir, { recursive: true, force: true });
});

describe("访问级别（设计 04b「契约」）", () => {
  it("未登录：六条都是 401；普通用户打管理路由 403 auth_forbidden，三键清单照常 200", async () => {
    for (const [method, path] of [
      ["GET", A.configs],
      ["POST", A.list],
      ["PATCH", A.one("fake")],
      ["DELETE", A.one("fake")],
      ["POST", A.probe("fake")],
    ] as const) {
      const reply = await call(stage.app, path, {
        method,
        body: method === "POST" && path === A.list ? { name: "x", command: ["y"] } : undefined,
      });
      expect(reply.status, `${method} ${path}`).toBe(401);
      expect(reply.error?.code).toBe("auth_required");
    }
    const user = await seedUser(db(), {
      username: "assistants-alice",
      password: SESSION_TEST_PASSWORD,
    });
    const alice = (await loginAs(stage.app, user.username, SESSION_TEST_PASSWORD)).cookie;
    const list = await call(stage.app, A.list, { cookie: alice });
    expect(list.status).toBe(200);
    for (const [method, path, body] of [
      ["GET", A.configs, undefined],
      ["POST", A.list, { name: "x", command: ["y"] }],
      ["PATCH", A.one("fake"), { name: "x" }],
      ["DELETE", A.one("fake"), undefined],
      ["POST", A.probe("fake"), undefined],
    ] as const) {
      const reply = await call(stage.app, path, { method, cookie: alice, body });
      expect(reply.status, `${method} ${path}`).toBe(403);
      expect(reply.error?.code, `${method} ${path}`).toBe("auth_forbidden");
    }
    // 非管理员的一条都没改：表里还是种子的两条。
    expect((await assistantRows(db())).map((row) => row.id)).toEqual(["fake", "missing"]);
  });
});

describe("请求体严格、规则表的 400（设计 04b「规则」）", () => {
  it("多一个键 400；什么键都不带 400；改的时候一个要改的键都不带 400；编号不可改", async () => {
    const cookie = await admin.cookie();
    const post = (body: unknown): Promise<Reply> =>
      call(stage.app, A.list, { method: "POST", cookie, body });
    const extra = await post({ name: "甲", command: ["x"], cwd: "/tmp" });
    expect(extra.status).toBe(400);
    expect(extra.error?.code).toBe("invalid_request");
    expect((await post({})).status).toBe(400);
    expect(
      (await call(stage.app, A.one("fake"), { method: "PATCH", cookie, body: {} })).status,
    ).toBe(400);
    expect(
      (await call(stage.app, A.one("fake"), { method: "PATCH", cookie, body: { id: "other" } }))
        .status,
    ).toBe(400);
  });

  it("规则表逐条：编号、名字、命令（空、换行制表、超长）、环境变量的名字与值、envNames、模型、用力程度", async () => {
    const cookie = await admin.cookie();
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ["编号不合", { id: "含 空格", name: "甲", command: ["x"] }, "id"],
      ["名字空", { name: "   ", command: ["x"] }, "name"],
      ["命令空", { name: "甲", command: [] }, "command"],
      ["参数带换行", { name: "甲", command: ["node", "a\nb"] }, "command"],
      ["参数带制表", { name: "甲", command: ["node", "a\tb"] }, "command"],
      ["参数空串", { name: "甲", command: ["node", ""] }, "command"],
      ["参数超长", { name: "甲", command: ["x".repeat(4097)] }, "command"],
      ["env 名字小写", { name: "甲", command: ["x"], env: { low: "v" } }, "env"],
      ["env NEXUS_ 开头", { name: "甲", command: ["x"], env: { NEXUS_X: "v" } }, "env"],
      ["envNames 重复", { name: "甲", command: ["x"], envNames: ["A", "A"] }, "envNames"],
      [
        "envNames NEXUS_ 开头",
        { name: "甲", command: ["x"], envNames: ["NEXUS_SESSION_ID"] },
        "envNames",
      ],
      [
        "模型含空白",
        { name: "甲", adapter: "claude-code", command: ["claude"], model: "a b" },
        "model",
      ],
      [
        "用力程度不在五档",
        { name: "甲", adapter: "claude-code", command: ["claude"], effort: "ultra" },
        "effort",
      ],
    ];
    for (const [label, body, field] of cases) {
      const reply = await call(stage.app, A.list, { method: "POST", cookie, body });
      expect(reply.status, label).toBe(400);
      expect(reply.error?.code, label).toBe("invalid_request");
      expect(fieldOf(reply), label).toBe(field);
    }
    // 规则不过的写一条都没进去。
    expect((await assistantRows(db())).map((row) => row.id)).toEqual(["fake", "missing"]);
  });

  it("固定值的环境变量里出现凭据样式的值回 400，话里提示改用按名字透传（设计 04b 待裁点 1）", async () => {
    const cookie = await admin.cookie();
    const reply = await call(stage.app, A.list, {
      method: "POST",
      cookie,
      body: {
        name: "甲",
        command: ["x"],
        env: { ANTHROPIC_AUTH_TOKEN: "sk-ant-abcdefghijklmnopqrstuvwxyz" },
      },
    });
    expect(reply.status).toBe(400);
    expect(fieldOf(reply)).toBe("env");
    expect(reply.error?.message).toContain("不存密钥");
    expect(reply.error?.message).toContain("按名字透传");
    // 报错里不回显那个值。
    expect(JSON.stringify(reply.body)).not.toContain("sk-ant-");
  });

  it("这个适配器用不上的键带了就 400：ndjson 带 model/effort；claude-code 带 resume:false、命令多项", async () => {
    const cookie = await admin.cookie();
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ name: "甲", command: ["x"], model: "m" }, "model"],
      [{ name: "甲", command: ["x"], effort: "high" }, "effort"],
      [{ name: "甲", adapter: "claude-code", command: ["claude"], resume: false }, "resume"],
      [{ name: "甲", adapter: "claude-code", command: ["claude", "-p"] }, "command"],
    ];
    for (const [body, field] of cases) {
      const reply = await call(stage.app, A.list, { method: "POST", cookie, body });
      expect(reply.status, JSON.stringify(body)).toBe(400);
      expect(fieldOf(reply)).toBe(field);
    }
    // 改的路上也判：把 fake 改成 claude-code 却留着多项命令，400，表没动。
    const before = await assistantRows(db());
    const patch = await call(stage.app, A.one("fake"), {
      method: "PATCH",
      cookie,
      body: { adapter: "claude-code" },
    });
    expect(patch.status).toBe(400);
    expect(fieldOf(patch)).toBe("command");
    expect(await assistantRows(db())).toEqual(before);
  });
});

describe("新建、清单、改、删（设计 04b「契约」「表」）", () => {
  it("新建：201 回十三个键；编号省了平台铸 a- 十二位十六进制；表里已有默认时新条不自动是默认", async () => {
    const cookie = await admin.cookie();
    // 种子和这条的时刻不同：清单按创建时间升序，才分得出先后（同一个时刻只能按编号排）。
    stage.clock.tick(1_000);
    const created = await call(stage.app, A.list, {
      method: "POST",
      cookie,
      requestId: "a-create-1",
      body: { name: "  丙  ", command: ["nexus-assistant-not-installed-xyz", "--flag"] },
    });
    expect(created.status).toBe(201);
    const shape = shapeOf(created);
    expect(keysOf(shape)).toEqual(CONFIG_KEYS);
    expect(shape.id).toMatch(/^a-[0-9a-f]{12}$/);
    expect(shape.name).toBe("丙");
    expect(shape.adapter).toBe("ndjson");
    expect(shape.command).toEqual(["nexus-assistant-not-installed-xyz", "--flag"]);
    expect(shape.env).toEqual({});
    expect(shape.envNames).toEqual([]);
    expect(shape.model).toBe("");
    expect(shape.effort).toBe("");
    expect(shape.resume).toBe(true);
    expect(shape.isDefault).toBe(false);
    expect(shape.available).toBe(false);
    expect(shape.createdAt).toBe(stage.clock.now().toISOString());
    const row = (await assistantRows(db())).find((r) => r.id === shape.id);
    expect(row?.created_by_id).toBe(await admin.id());
    expect(row?.is_default).toBe(false);
  });

  it("编号被占用 409 sessions_assistant_taken：明写一个已有的编号", async () => {
    const reply = await call(stage.app, A.list, {
      method: "POST",
      cookie: await admin.cookie(),
      body: { id: "fake", name: "冒名", command: ["x"] },
    });
    expect(reply.status).toBe(409);
    expect(reply.error?.code).toBe("sessions_assistant_taken");
  });

  it("管理员的清单按创建时间升序、十三个键；三键清单恰好三个键、人人可见", async () => {
    const cookie = await admin.cookie();
    const configs = await call(stage.app, A.configs, { cookie });
    expect(configs.status).toBe(200);
    const list = (
      configs.body as { assistants: Array<{ id: string; isDefault: boolean; available: boolean }> }
    ).assistants;
    expect(list.map((a) => a.id)).toEqual(["fake", "missing", expect.stringMatching(/^a-/)]);
    // 种子的第一条是默认；可用性按命令在不在 PATH 上。
    expect(list[0]?.isDefault).toBe(true);
    expect(list[0]?.available).toBe(true);
    expect(list[1]?.available).toBe(false);
    for (const a of list) expect(keysOf(a)).toEqual(CONFIG_KEYS);
    const three = await call(stage.app, A.list, { cookie });
    for (const a of (three.body as { assistants: object[] }).assistants)
      expect(keysOf(a)).toEqual(["available", "id", "name"]);
  });

  it("改：带到的键整体替换、没带的保持原值；什么都没变也 200；把命令、env、envNames 清空", async () => {
    const cookie = await admin.cookie();
    const id = (await assistantRows(db())).find((r) => r.name === "丙")?.id ?? "";
    const renamed = await call(stage.app, A.one(id), {
      method: "PATCH",
      cookie,
      requestId: "a-update-1",
      body: { name: "丁", env: { K: "V" }, envNames: ["B", "A"] },
    });
    expect(renamed.status).toBe(200);
    const shape = shapeOf(renamed);
    expect(shape.name).toBe("丁");
    expect(shape.env).toEqual({ K: "V" });
    // 次序不讲究：存的时候排序。
    expect(shape.envNames).toEqual(["A", "B"]);
    expect(shape.command).toEqual(["nexus-assistant-not-installed-xyz", "--flag"]);
    // 什么都没变也 200，时间戳不动。
    const again = await call(stage.app, A.one(id), {
      method: "PATCH",
      cookie,
      body: { name: "丁" },
    });
    expect(again.status).toBe(200);
    expect(shapeOf(again).updatedAt).toBe(shape.updatedAt);
    const cleared = await call(stage.app, A.one(id), {
      method: "PATCH",
      cookie,
      body: { env: {}, envNames: [], command: ["other-cmd"] },
    });
    expect(shapeOf(cleared).env).toEqual({});
    expect(shapeOf(cleared).envNames).toEqual([]);
    expect(shapeOf(cleared).command).toEqual(["other-cmd"]);
  });

  it("找不到回 404 not_found：改、删、试一下", async () => {
    const cookie = await admin.cookie();
    for (const method of ["PATCH", "DELETE", "POST"] as const) {
      const path = method === "POST" ? A.probe("nope") : A.one("nope");
      const reply = await call(stage.app, path, {
        method,
        cookie,
        ...(method === "PATCH" ? { body: { name: "x" } } : {}),
      });
      expect(reply.status, method).toBe(404);
      expect(reply.error?.code, method).toBe("not_found");
    }
  });

  it("默认助手：设某一条为默认是先清后立，清单里恰一条是默认；取消默认之后表里可以一条默认都没有", async () => {
    const cookie = await admin.cookie();
    const id = (await assistantRows(db())).find((r) => r.name === "丁")?.id ?? "";
    const set = await call(stage.app, A.one(id), {
      method: "PATCH",
      cookie,
      body: { isDefault: true },
    });
    expect(shapeOf(set).isDefault).toBe(true);
    expect((await assistantRows(db())).filter((r) => r.is_default).map((r) => r.id)).toEqual([id]);
    const unset = await call(stage.app, A.one(id), {
      method: "PATCH",
      cookie,
      body: { isDefault: false },
    });
    expect(shapeOf(unset).isDefault).toBe(false);
    expect((await assistantRows(db())).filter((r) => r.is_default)).toHaveLength(0);
    // 恢复：fake 回去做默认（后面的用例靠它）。
    await call(stage.app, A.one("fake"), { method: "PATCH", cookie, body: { isDefault: true } });
  });

  it("删除：还有没收起的会话在用它 409 sessions_assistant_in_use；不在用的删得掉；收起之后就能删；删掉之后 404", async () => {
    const cookie = await admin.cookie();
    const p = await projectFor(db(), stage, "assistant-inuse");
    // 用一个聊天位（主会话不收起，A-75）：收起它之后「在用」就解除了。
    const chat = await call(stage.app, `/api/v1/projects/${p.projectId}/sessions`, {
      method: "POST",
      cookie: p.cookie,
      body: { kind: "chat", name: "uses-fake", assistant: "fake" },
    });
    expect(chat.status).toBe(201);
    const blocked = await call(stage.app, A.one("fake"), { method: "DELETE", cookie });
    expect(blocked.status).toBe(409);
    expect(blocked.error?.code).toBe("sessions_assistant_in_use");
    expect((await assistantRows(db())).some((r) => r.id === "fake")).toBe(true);
    // 不在用的删得掉；删掉之后 404。
    const spare = shapeOf(
      await call(stage.app, A.list, {
        method: "POST",
        cookie,
        body: { name: "待删", command: ["x"] },
      }),
    );
    const removed = await call(stage.app, A.one(spare.id), { method: "DELETE", cookie });
    expect(removed.status).toBe(200);
    expect(removed.body).toEqual({ ok: true });
    expect((await assistantRows(db())).some((r) => r.id === spare.id)).toBe(false);
    expect((await call(stage.app, A.one(spare.id), { method: "DELETE", cookie })).status).toBe(404);
    // 收起用它的会话之后就能删。
    const archived = await call(
      stage.app,
      `/api/v1/projects/${p.projectId}/sessions/${sessionOf(chat)}`,
      { method: "DELETE", cookie: p.cookie },
    );
    expect(archived.status).toBe(200);
    expect((await call(stage.app, A.one("fake"), { method: "DELETE", cookie })).status).toBe(200);
    expect((await assistantRows(db())).some((r) => r.id === "fake")).toBe(false);
  });
});
