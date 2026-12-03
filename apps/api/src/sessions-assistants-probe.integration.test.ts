import type { DatabaseHandle } from "@nexus/db";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import {
  A,
  adminLogin,
  assistantRows,
  ENV_NAME,
  FAKE,
  KNOWN,
  keysOf,
  shapeOf,
} from "./testing/assistants.ts";
import { createTestDatabase, call, type Reply, type TestApp } from "./testing/kit.ts";
import { stageSessions } from "./testing/sessions.ts";

/**
 * 试一下（设计 04b 待裁点 10，2026-12-02 T-0067；通用线协议这条路）与按名字透传的值不进任何出口（待裁点 1 的「怎么钉」）。
 * 进程内的库加真迁移、真路由、真 cookie、真假助手（真起进程）。试一下的上界在测试现场拨到 5 秒。
 */

let database: DatabaseHandle;
let dir: string;
let stage: TestApp;
const db = () => database.db;
const admin = adminLogin(
  undefined as unknown as DatabaseHandle["db"],
  undefined as unknown as TestApp["app"],
);
/** 响应正文攒在这里，最后一并查已知串。 */
const replies: Reply[] = [];
const keep = (reply: Reply): Reply => {
  replies.push(reply);
  return reply;
};

beforeAll(async () => {
  database = await createTestDatabase();
  dir = await mkdtemp(join(tmpdir(), "nexus-assistants-probe-"));
  // 环境变量 ENV_NAME 在进程环境里：按名字透传要从平台自己的环境取值。
  process.env[ENV_NAME] = KNOWN;
  stage = await stageSessions(db(), dir, { probeTimeoutMs: 5_000 });
  Object.assign(admin, adminLogin(db(), stage.app));
}, 60_000);

afterAll(async () => {
  await stage.sessions.service.shutdown();
  await database.close();
  await rm(dir, { recursive: true, force: true });
  delete process.env[ENV_NAME];
});

describe("试一下（设计 04b 待裁点 10；通用线协议这条路）", () => {
  it("假助手：ok 真带 latencyMs 与回话（回声「只回复一个字：好」）；不发事件、不改表", async () => {
    const cookie = await admin.cookie();
    const rowsBefore = await assistantRows(db());
    const eventsBefore = (await db().execute(sql`select count(*)::int as n from events`)).rows;
    const probe = keep(
      await call(stage.app, A.probe("fake"), { method: "POST", cookie, requestId: "a-probe-1" }),
    );
    expect(probe.status).toBe(200);
    const result = probe.body as { ok: boolean; latencyMs?: number; reply?: string };
    expect(result.ok).toBe(true);
    expect(keysOf(result)).toEqual(["latencyMs", "ok", "reply"]);
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(result.latencyMs).toBeLessThan(5_000);
    expect(result.reply).toBe("只回复一个字：好");
    expect(await assistantRows(db())).toEqual(rowsBefore);
    expect((await db().execute(sql`select count(*)::int as n from events`)).rows).toEqual(
      eventsBefore,
    );
  });

  it("指向不存在命令的助手：ok 假加一句人话；reason 里没有服务器路径", async () => {
    const cookie = await admin.cookie();
    const probe = keep(
      await call(stage.app, A.probe("missing"), { method: "POST", cookie, requestId: "a-probe-2" }),
    );
    expect(probe.status).toBe(200);
    const result = probe.body as { ok: boolean; reason?: string };
    expect(result.ok).toBe(false);
    expect(keysOf(result)).toEqual(["ok", "reason"]);
    expect(result.reason).toContain("找不到命令");
    expect(JSON.stringify(result)).not.toContain(dir);
    expect(JSON.stringify(result)).not.toContain(dir.split("\\").join("/"));
  });

  it("拉起后不就绪（永不报 ready 的假助手）：到点收进程，ok 假；单次上界是现场拨的那个数", async () => {
    const cookie = await admin.cookie();
    const neverReady = shapeOf(
      keep(
        await call(stage.app, A.list, {
          method: "POST",
          cookie,
          body: {
            id: "never-ready",
            name: "不就绪",
            command: [process.execPath, FAKE],
            env: { FAKE_NEVER_READY: "1" },
          },
        }),
      ),
    );
    const started = Date.now();
    const probe = keep(
      await call(stage.app, A.probe(neverReady.id), {
        method: "POST",
        cookie,
        requestId: "a-probe-3",
      }),
    );
    const elapsed = Date.now() - started;
    const result = probe.body as { ok: boolean; reason?: string };
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("没有就绪");
    // 拨到 5 秒的上界：不早于 4.5 秒、不晚于 15 秒（留足慢机器的余量）。
    expect(elapsed).toBeGreaterThanOrEqual(4_500);
    expect(elapsed).toBeLessThan(15_000);
    await call(stage.app, A.one(neverReady.id), { method: "DELETE", cookie });
  }, 30_000);

  it("claude-code 的助手：命令不在时试一下照实说「起不来」（T-0068 起这条路接上了适配器，2026-12-03 改写）", async () => {
    const cookie = await admin.cookie();
    const claude = shapeOf(
      keep(
        await call(stage.app, A.list, {
          method: "POST",
          cookie,
          // 可执行文件故意不存在：装着 claude 的机器上也不去碰真的（它要走模型网关、花用量）。
          body: {
            id: "claude",
            name: "Claude",
            adapter: "claude-code",
            command: ["nexus-assistant-not-installed-xyz"],
          },
        }),
      ),
    );
    const probe = keep(await call(stage.app, A.probe(claude.id), { method: "POST", cookie }));
    expect(probe.status).toBe(200);
    // 不再是「还没接进来」：适配器接上了，起不来就照实说起不来。
    const result = probe.body as { ok: boolean; reason?: string };
    expect(result.ok).toBe(false);
    expect(result.reason).not.toBe("这种助手还没接进来，试不了");
    expect(result.reason).toMatch(/起不来|没有就绪/u);
    await call(stage.app, A.one(claude.id), { method: "DELETE", cookie });
  });
});

describe("按名字透传的值不进库、不进接口、不进事件、不进日志（设计 04b 待裁点 1 的「怎么钉」）", () => {
  it("登记、读、改、试一下、删走完：响应正文、事件表、内存日志都不含那个串；库里 env_names 只有名字", async () => {
    const cookie = await admin.cookie();
    const created = keep(
      await call(stage.app, A.list, {
        method: "POST",
        cookie,
        requestId: "a-envnames-1",
        body: {
          id: "passthrough",
          name: "透传",
          command: [process.execPath, FAKE],
          envNames: [ENV_NAME, "ZQ_NOT_SET_ANYWHERE"],
          env: { FAKE_REPORT_ENV_NAME: ENV_NAME },
        },
      }),
    );
    expect(created.status).toBe(201);
    expect(shapeOf(created).envNames).toEqual(["ZQ_NOT_SET_ANYWHERE", ENV_NAME].sort());
    const configs = keep(await call(stage.app, A.configs, { cookie }));
    expect(configs.status).toBe(200);
    const patched = keep(
      await call(stage.app, A.one("passthrough"), {
        method: "PATCH",
        cookie,
        body: { name: "透传2" },
      }),
    );
    expect(patched.status).toBe(200);
    // 试一下：假助手在就绪后报 ENV_NAME 这一个在不在（FAKE_REPORT_ENV_NAME）：值到了子进程，回话里只有「有」、没有值。
    const probe = keep(
      await call(stage.app, A.probe("passthrough"), {
        method: "POST",
        cookie,
        requestId: "a-probe-env",
      }),
    );
    const result = probe.body as { ok: boolean; reply?: string };
    expect(result.ok).toBe(true);
    expect(result.reply).toContain(`环境变量 ${ENV_NAME}：有`);
    expect(result.reply).not.toContain(KNOWN);
    // 库里（删之前读）：env_names 只有名字；整行序列化后不含那个串。
    const rows = await db().execute(sql`select * from assistants where id = 'passthrough'`);
    const stored = JSON.stringify(rows.rows);
    expect(stored).toContain(ENV_NAME);
    expect(stored).not.toContain(KNOWN);
    const removed = keep(await call(stage.app, A.one("passthrough"), { method: "DELETE", cookie }));
    expect(removed.status).toBe(200);

    // 对照组：那个串真在进程环境里、探的一次真把它交给了子进程（上面那句「有」就是证据）。
    expect(process.env[ENV_NAME]).toBe(KNOWN);
    // 全部响应正文、事件表、内存日志的每一行。
    expect(JSON.stringify(replies.map((r) => r.body))).not.toContain(KNOWN);
    const events = await db().execute(sql`select payload from events`);
    expect(JSON.stringify(events.rows)).not.toContain(KNOWN);
    expect(JSON.stringify(stage.log.entries())).not.toContain(KNOWN);
    // 取不到的那个名字记了一行警告，警告里只有名字。
    const warned = stage.log
      .entries()
      .filter((e) => e.msg === "按名字透传的环境变量在平台的环境里找不到，跳过了");
    expect(warned.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(warned)).toContain("ZQ_NOT_SET_ANYWHERE");
    expect(JSON.stringify(warned)).not.toContain(KNOWN);
  });
});
