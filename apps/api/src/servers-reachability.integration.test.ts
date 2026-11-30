import type { DatabaseHandle } from "@nexus/db";
import { createFakeExecutor, type Executor } from "@nexus/servers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDatabase } from "./testing/kit.ts";
import {
  clearServers,
  eventCount,
  profiled,
  registered,
  serverRow,
  serverRows,
  serversEvents,
  soloServers as solo,
  waitFor,
  type ServersStage,
  type ServersStageOptions,
} from "./testing/servers-stage.ts";

/**
 * 钥匙不进库不进接口（规格 RL-14）、验证连接（规格 RL-20）、验活（规格 RL-21）。
 * 验活用假定时器：等条件用拨表加 whenIdle()，不睡固定时长；起进程的用例不在这里（在 servers-executor）。
 */

const OK = { user: "deploy", host: "app.example", port: 22 };
const BAD_KEY = { user: "deploy", host: "badkey.example", port: 22 };
const DOWN = { user: "deploy", host: "unreachable.example", port: 22 };
const NO_HOST = { user: "deploy", host: "nohost.example", port: 22 };
const HANG = { user: "deploy", host: "hang.example", port: 22 };

let database: DatabaseHandle;
const db = () => database.db;

/** 读一台的验活三样（规格 Server 的三个键）：状态、最近一次验活的时刻、上一次通的时刻。 */
const reach = async (
  id: string,
): Promise<{ state: string; checkedAt: Date | null; lastAt: Date | null }> => {
  const row = await serverRow(db(), id);
  return {
    state: row?.reachability ?? "(没有这一行)",
    checkedAt: row?.reachability_checked_at ?? null,
    lastAt: row?.last_reachable_at ?? null,
  };
};

/** 一条验活翻转事件该有的样子（规格 RL-60、RL-61）：来源、对象、payload 只有 serverId、请求号（定时器发的是 null）。 */
const flip = (id: string, traceId: string | null) => ({
  source: "servers",
  subject: id,
  payload: { serverId: id },
  trace_id: traceId,
});

beforeAll(async () => {
  database = await createTestDatabase();
}, 60_000);

afterAll(async () => {
  await database.close();
});

/**
 * 每条用例从空表开始。验活看的是「库里有没有配了档案的服务器」：上一条留下的服务器会让下一条的
 * 定时器约上、一轮里多探几台（留下的挂起主机还会让一轮收不了场）——2026-11-30 实弹，七条成片超时。
 */
beforeEach(async () => {
  await clearServers(database.db);
});

/** 一条用例自己一个现场（缺省是仓里的假执行器），用完自动收，红了也收。 */
function staged(
  name: string,
  body: (stage: ServersStage) => Promise<void>,
  options: ServersStageOptions = {},
): void {
  it(name, async () => {
    const { stage, close } = await solo(db(), options);
    try {
      await body(stage);
    } finally {
      await close();
    }
  });
}

describe("钥匙不进库、不进接口（规格 RL-14）", () => {
  staged(
    "没配钥匙：登记照常 201，验证连接 409 servers_unconfigured，这台的状态不变",
    async ({ chief }) => {
      const id = await registered(chief, "no-key");
      expect((await chief.setSettings(id, { connection: OK, appRoot: "" })).status).toBe(200);
      const eventsBefore = await eventCount(db());
      const reply = await chief.verify(id, "req-unconfigured");
      expect(reply.status).toBe(409);
      expect(reply.error?.code).toBe("servers_unconfigured");
      expect(await eventCount(db())).toBe(eventsBefore);
      expect(await reach(id)).toEqual({ state: "unknown", checkedAt: null, lastAt: null });
    },
    { unconfigured: true },
  );

  staged("配了钥匙但这台没配档案：也 409；配上档案就能验", async ({ chief, fake }) => {
    const id = await registered(chief, "no-profile");
    const reply = await chief.verify(id);
    expect(reply.status).toBe(409);
    expect(reply.error?.code).toBe("servers_unconfigured");
    expect(fake.calls).toEqual([]);
    await chief.setSettings(id, { connection: OK, appRoot: "" });
    expect((await chief.verify(id)).status).toBe(200);
  });
});

describe("验证连接（规格 RL-20）", () => {
  staged("回成功：ok 真、latencyMs 非负整数；读表 ok、两个时刻都写；不发事件", async (stage) => {
    const id = await profiled(stage, OK, "verify-ok");
    const eventsBefore = await eventCount(db());
    const reply = await stage.chief.verify(id, "req-ok");
    expect(reply.status).toBe(200);
    const body = reply.body as { ok: boolean; latencyMs: number };
    expect(Object.keys(body).sort()).toEqual(["latencyMs", "ok"]);
    expect(body.ok).toBe(true);
    expect(Number.isInteger(body.latencyMs)).toBe(true);
    expect(body.latencyMs).toBeGreaterThanOrEqual(0);
    expect(stage.fake.calls).toEqual([{ host: OK.host, command: ["true"], at: expect.any(Date) }]);
    expect(await reach(id)).toEqual({
      state: "ok",
      checkedAt: stage.clock.now(),
      lastAt: stage.clock.now(),
    });
    expect(await eventCount(db())).toBe(eventsBefore);
  });

  staged("回认不过钥匙：ok 假，reason 含「钥匙」不含原文；读表 unreachable", async (stage) => {
    const id = await profiled(stage, BAD_KEY, "verify-badkey");
    const reply = await stage.chief.verify(id);
    expect(reply.status).toBe(200);
    const body = reply.body as { ok: boolean; reason: string };
    expect(Object.keys(body).sort()).toEqual(["ok", "reason"]);
    expect(body.ok).toBe(false);
    expect(body.reason).toContain("钥匙");
    expect(body.reason).not.toContain("Permission denied");
    expect(body.reason).not.toContain(BAD_KEY.host);
    expect(await reach(id)).toMatchObject({ state: "unreachable", lastAt: null });
  });

  staged("四种不通：各一句人话，都记成 unreachable，都不带原文", async (stage) => {
    stage.fake.script.push({ host: "hostkey.example", outcome: "host_key_mismatch" });
    stage.fake.script.push({
      host: "fails.example",
      outcome: { kind: "fail", stderr: "/srv/secret: boom" },
    });
    const cases: Array<[string, string, string]> = [
      [DOWN.host, "连不上", "连不上"],
      [NO_HOST.host, "解析不出", "解析不出"],
      ["hostkey.example", "主机密钥变了", "主机身份"],
      ["fails.example", "远端命令失败", "没有跑成"],
    ];
    for (const [host, label, word] of cases) {
      const id = await profiled(stage, { user: "deploy", host, port: 22 }, `verify-${host}`);
      const reply = await stage.chief.verify(id);
      expect(reply.status, label).toBe(200);
      const body = reply.body as { ok: boolean; reason: string };
      expect(body.ok, label).toBe(false);
      expect(body.reason, label).toContain(word);
      expect(body.reason, label).not.toContain("/srv/secret");
      expect((await reach(id)).state, label).toBe("unreachable");
    }
  });

  staged("挂起：拨到 10 秒回超时那句，读表 unreachable；没到 10 秒之前不落定", async (stage) => {
    const id = await profiled(stage, HANG, "verify-hang");
    const pending = stage.chief.verify(id);
    await waitFor("执行器收到了这一条", () => stage.fake.calls.length === 1);
    stage.clock.tick(9_999);
    expect((await reach(id)).state).toBe("unknown");
    // 假定时器拨了表还要放：超时那一只到点了。
    stage.clock.tick(1);
    await stage.fire();
    const reply = await pending;
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({ ok: false, reason: "10 秒内没有回应" });
    expect((await reach(id)).state).toBe("unreachable");
  });

  staged("翻转才发事件：带请求号、不带操作者；没翻的那次不发", async (stage) => {
    const { chief } = stage;
    const id = await profiled(stage, OK, "verify-flips");
    expect((await chief.verify(id, "t1")).status).toBe(200);
    expect((await chief.verify(id, "t1-again")).status).toBe(200);
    stage.fake.script.push({ host: OK.host, outcome: "auth_rejected" });
    expect((await chief.verify(id, "t2")).status).toBe(200);
    stage.fake.script.length = 0;
    expect((await chief.verify(id, "t3")).status).toBe(200);
    const flips: Array<[string, string | null]> = [
      ["servers.server.unreachable", "t2"],
      ["servers.server.reachable", "t3"],
    ];
    for (const [type, traceId] of flips) {
      const events = await serversEvents(db(), type, id);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject(flip(id, traceId));
    }
    // 没翻的那次（ok → ok）只挪「最近一次验活的时刻」，更新时间不动。
    stage.clock.tick(1_000);
    const before = await serverRow(db(), id);
    await chief.verify(id, "t4");
    const after = await serverRow(db(), id);
    expect(after?.reachability_checked_at).toEqual(stage.clock.now());
    expect(after?.updated_at).toEqual(before?.updated_at);
  });
});

describe("验活（规格 RL-21）", () => {
  it("没有配了档案的服务器：定时器队列是空的；登记一台但不配档案也空；没配部署钥匙也空", async () => {
    const bare = await solo(db());
    const keyed = await solo(db(), { unconfigured: true });
    try {
      expect(bare.stage.timers.pendingCount()).toBe(0);
      expect(bare.stage.app.servers.keepalive.state()).toEqual({
        scheduled: false,
        running: false,
      });
      await registered(bare.stage.chief, "bare");
      await bare.stage.fire();
      expect(bare.stage.timers.pendingCount()).toBe(0);
      // 配了钥匙（假执行器恒真）但没有档案的：不约
      const rootOnly = await registered(bare.stage.chief, "root-only");
      await bare.stage.chief.setSettings(rootOnly, { connection: null, appRoot: "/srv" });
      expect(bare.stage.timers.pendingCount()).toBe(0);
      // 配了档案但平台没配钥匙：也不约（裁决第 9 题）
      const id = await registered(keyed.stage.chief, "no-key");
      await keyed.stage.chief.setSettings(id, { connection: OK, appRoot: "" });
      expect(keyed.stage.timers.pendingCount()).toBe(0);
      await keyed.stage.fire();
      expect(keyed.stage.timers.pendingCount()).toBe(0);
    } finally {
      await bare.close();
      await keyed.close();
    }
  });

  staged("配一台：180 秒一轮，调用数每轮加一，读表随假执行器变，翻转才发事件", async (stage) => {
    const id = await registered(stage.chief, "keepalive");
    await stage.chief.setSettings(id, { connection: DOWN, appRoot: "" });
    // 档案变了：验活复位成 unknown，两个时刻清空。
    expect(await reach(id)).toEqual({ state: "unknown", checkedAt: null, lastAt: null });
    expect(stage.timers.pendingCount(), "写完叫验活重估：约着").toBe(1);
    expect(stage.app.servers.keepalive.state()).toEqual({ scheduled: true, running: false });
    stage.clock.tick(179_999);
    await stage.fire();
    expect(stage.fake.calls).toHaveLength(0);
    stage.clock.tick(1);
    await stage.fire();
    expect(stage.fake.calls).toHaveLength(1);
    expect(await reach(id)).toEqual({
      state: "unreachable",
      checkedAt: stage.clock.now(),
      lastAt: null,
    });
    // 翻成通：reachable 事件，没有请求号（定时器发的）。
    stage.fake.script.push({ host: DOWN.host, outcome: "ok" });
    stage.clock.tick(180_000);
    await stage.fire();
    expect(stage.fake.calls).toHaveLength(2);
    expect(await reach(id)).toEqual({
      state: "ok",
      checkedAt: stage.clock.now(),
      lastAt: stage.clock.now(),
    });
    const events = await serversEvents(db(), "servers.server.reachable", id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject(flip(id, null));
    // 再翻回连不上：unreachable 事件。
    stage.fake.script.length = 0;
    stage.clock.tick(180_000);
    await stage.fire();
    expect(stage.fake.calls).toHaveLength(3);
    expect(await serversEvents(db(), "servers.server.unreachable", id)).toHaveLength(1);
    expect(stage.timers.pendingCount(), "始终只挂着下一轮那一只").toBe(1);
  });

  it("两台里一台抛错：另一台照常更新；错误日志带 serverId 和这一轮的编号", async () => {
    const inner = createFakeExecutor();
    const boom: Executor = {
      ...inner.executor,
      run: (target, command, options) =>
        target.host === "boom.example"
          ? Promise.reject(new Error("桩：这一台炸了"))
          : inner.executor.run(target, command, options),
    };
    const { stage, close } = await solo(db(), { executor: boom });
    try {
      const bad = await profiled(stage, { user: "deploy", host: "boom.example", port: 22 }, "boom");
      const good = await profiled(stage, OK, "good");
      await stage.runRound();
      expect((await reach(good)).state).toBe("ok");
      expect(await reach(bad)).toEqual({ state: "unknown", checkedAt: null, lastAt: null });
      const errors = stage.app.log.entries().filter((entry) => entry.level === 50);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({ serverId: bad });
      expect(errors[0]?.roundId).toMatch(/^[0-9a-f-]{36}$/);
      expect(errors[0]?.err).toMatchObject({ message: expect.stringContaining("这一台炸了") });
    } finally {
      await close();
    }
  });

  it("轮到它时档案刚被清掉的那一台：这一轮不记它，另一台照记", async () => {
    const inner = createFakeExecutor();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = 0;
    const slow: Executor = {
      ...inner.executor,
      async run(target, command, options) {
        // 第一条命令卡住，等测试把另一台的档案清掉。
        if (held === 0) {
          held += 1;
          await gate;
        }
        return inner.executor.run(target, command, options);
      },
    };
    const { stage, close } = await solo(db(), { executor: slow });
    let round: Promise<void> | undefined;
    try {
      const one = await profiled(stage, OK, "race-one");
      const two = await profiled(stage, OK, "race-two");
      round = stage.runRound();
      await waitFor("第一条命令已经卡在执行器上", () => held === 1);
      // 一台卡着的时候清掉另一台的档案。哪一台先探到看编号，不影响结论：
      // 被清掉档案的那一台要么还没轮到（读出来已经没有档案），要么探完了才轮到记（记的条件里有「现在有档案」）。
      await stage.chief.setSettings(two, { connection: null, appRoot: "" });
      release();
      await round;
      expect(inner.calls).toHaveLength(2);
      expect((await reach(one)).state).toBe("ok");
      expect(await reach(two)).toEqual({ state: "unknown", checkedAt: null, lastAt: null });
    } finally {
      // 中间哪一步红了，都先放行卡着的那一条再收现场：不然关停等那一轮等到用例超时，把真正的红盖掉。
      release();
      await round;
      await close();
    }
  });

  staged("读清单、详情、设置时假执行器的调用数是 0；清掉档案后约着的定时器收掉", async (stage) => {
    const id = await profiled(stage, OK, "reads");
    await stage.runRound();
    const calls = stage.fake.calls.length;
    for (const person of [stage.chief, stage.alice]) {
      expect((await person.list()).status).toBe(200);
    }
    expect((await stage.chief.member(id)).status).toBe(200);
    expect((await stage.chief.settings(id)).status).toBe(200);
    expect(stage.fake.calls.length, "读路由不探远端").toBe(calls);
    expect(stage.timers.pendingCount()).toBe(1);
    await stage.chief.setSettings(id, { connection: null, appRoot: "" });
    expect(stage.timers.pendingCount(), "没有可探的了").toBe(0);
  });

  it("平台重启时已经有配了档案的服务器：启动后看一眼就约上，第一轮在 180 秒之后", async () => {
    const before = await solo(db());
    const id = await profiled(before.stage, OK, "reboot");
    await before.close();
    const after = await solo(db());
    try {
      expect(after.stage.timers.pendingCount(), "启动后约着").toBe(1);
      expect(after.stage.fake.calls).toHaveLength(0);
      after.stage.clock.tick(179_999);
      await after.stage.fire();
      expect(after.stage.fake.calls).toHaveLength(0);
      after.stage.clock.tick(1);
      await after.stage.fire();
      expect(after.stage.fake.calls).toHaveLength(1);
      expect((await reach(id)).state).toBe("ok");
    } finally {
      await after.close();
    }
  });

  staged("关停：清定时器、中止在跑的那一轮，谁的状态都不改；之后不再约", async (stage) => {
    await profiled(stage, HANG, "shutdown-one");
    await profiled(stage, HANG, "shutdown-two");
    expect(stage.timers.pendingCount()).toBe(1);
    const round = stage.runRound();
    await waitFor("第一台挂起了", () => stage.fake.calls.length === 1);
    expect(stage.app.servers.keepalive.state().running).toBe(true);
    await stage.app.servers.service.shutdown();
    await round;
    await stage.app.servers.keepalive.whenIdle();
    expect(stage.timers.pendingCount()).toBe(0);
    expect(stage.app.servers.keepalive.state()).toEqual({ scheduled: false, running: false });
    expect(stage.fake.calls).toHaveLength(1);
    expect((await serverRows(db())).map((row) => row.reachability)).toEqual(["unknown", "unknown"]);
    await stage.app.servers.service.startKeepalive();
    expect(stage.timers.pendingCount(), "关停之后不再约").toBe(0);
  });
});
