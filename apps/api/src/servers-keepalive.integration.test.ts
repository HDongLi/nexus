import { createFakeExecutor, type Executor } from "@nexus/servers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  DOWN,
  HANG,
  OK,
  OTHER,
  SECOND,
  flip,
  gatedExecutor,
  reachabilityKit,
} from "./testing/servers-reachability-kit.ts";
import {
  profiled,
  registered,
  serverRows,
  serversEvents,
  soloServers as solo,
  waitFor,
} from "./testing/servers-stage.ts";

/**
 * 验活（规格 RL-21）。2026-11-30（T-0055）从 servers-reachability.integration.test.ts 拆出来（那个文件到了 400 行的上限）：
 * 拆的时候七条只搬不改，拆完按审查 D-08 把「换了档案复位验活」那条改成真验得到复位、按审查 D-01 加了一条
 * 「一轮里探在途时换了档案」。两个文件公用的现场和读法在 testing/servers-reachability-kit.ts。
 * 验活用假定时器：等条件用拨表加 whenIdle()，不睡固定时长。
 */

const { db, reach, staged } = reachabilityKit({ afterAll, beforeAll, beforeEach, it });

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

  staged(
    "配一台：180 秒一轮，调用数每轮加一，读表随假执行器变，翻转才发事件；换了档案复位验活",
    async (stage) => {
      const id = await registered(stage.chief, "keepalive");
      // 换了档案复位验活，要在「探之前连得上」的那台上验才作数（审查 D-08，2026-11-30）：
      // 本来就停在 unknown 的那台，复位不复位读表都一样，原先那句断言是空转的。
      // 所以先让它验成通——读表 ok、两个时刻都有值——再换档案。
      await stage.chief.setSettings(id, { connection: OK, appRoot: "" });
      expect((await stage.chief.verify(id)).status).toBe(200);
      expect(await reach(id)).toEqual({
        state: "ok",
        checkedAt: stage.clock.now(),
        lastAt: stage.clock.now(),
      });
      await stage.chief.setSettings(id, { connection: DOWN, appRoot: "" });
      // 换了档案：验活复位成 unknown，两个时刻清空。
      expect(await reach(id)).toEqual({ state: "unknown", checkedAt: null, lastAt: null });
      expect(stage.timers.pendingCount(), "写完叫验活重估：约着").toBe(1);
      expect(stage.app.servers.keepalive.state()).toEqual({ scheduled: true, running: false });
      // 验证连接那一次假执行器也记下了：下面的调用数从它之后数起。
      const base = stage.fake.calls.length;
      stage.clock.tick(179_999);
      await stage.fire();
      expect(stage.fake.calls).toHaveLength(base);
      stage.clock.tick(1);
      await stage.fire();
      expect(stage.fake.calls).toHaveLength(base + 1);
      expect(await reach(id)).toEqual({
        state: "unreachable",
        checkedAt: stage.clock.now(),
        lastAt: null,
      });
      // 翻成通：reachable 事件，没有请求号（定时器发的）。
      stage.fake.script.push({ host: DOWN.host, outcome: "ok" });
      stage.clock.tick(180_000);
      await stage.fire();
      expect(stage.fake.calls).toHaveLength(base + 2);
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
      expect(stage.fake.calls).toHaveLength(base + 3);
      expect(await serversEvents(db(), "servers.server.unreachable", id)).toHaveLength(1);
      expect(stage.timers.pendingCount(), "始终只挂着下一轮那一只").toBe(1);
    },
  );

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

  // 清掉档案只是换档案的一种（审查 D-01，2026-11-30）：换成另一台时，「这台现在有档案」照样成立，
  // 光靠它拦不住旧主机的结果。一轮是先读出全部目标再逐台探的，探在途的至多 10 秒里档案可以换。

  it("一轮里探在途时换了档案：这一台这一次不记，同轮另一台照常记", async () => {
    const gate = gatedExecutor();
    const { stage, close } = await solo(db(), { executor: gate.executor });
    let round: Promise<void> | undefined;
    try {
      const one = await profiled(stage, OK, "swap-one");
      const two = await profiled(stage, SECOND, "swap-two");
      gate.arm();
      round = stage.runRound();
      await waitFor("第一条命令已经卡在执行器上", () => gate.waiting.length === 1);
      // 哪一台先探到看编号：两台主机名不同，按卡着的那一条的主机认出是哪一台，换的就是它。
      const held = gate.waiting[0];
      if (held === undefined) throw new Error("没有卡着的命令");
      const swapped = held.host === OK.host ? one : two;
      const kept = swapped === one ? two : one;
      const keptHost = swapped === one ? SECOND.host : OK.host;
      expect(
        (await stage.chief.setSettings(swapped, { connection: OTHER, appRoot: "" })).status,
      ).toBe(200);
      gate.release();
      await round;
      // 两台都探过了（同轮另一台照常探），但换了档案的那一台不记，停在 unknown、两个时刻是空。
      expect(gate.calls.map((call) => call.host)).toEqual([held.host, keptHost]);
      expect(await reach(swapped)).toEqual({ state: "unknown", checkedAt: null, lastAt: null });
      expect(await reach(kept)).toEqual({
        state: "ok",
        checkedAt: stage.clock.now(),
        lastAt: stage.clock.now(),
      });
    } finally {
      gate.release();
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
