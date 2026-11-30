import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Reply } from "./testing/kit.ts";
import {
  BAD_KEY,
  DOWN,
  HANG,
  NO_HOST,
  OK,
  OTHER,
  flip,
  gatedExecutor,
  reachabilityKit,
} from "./testing/servers-reachability-kit.ts";
import {
  eventCount,
  profiled,
  registered,
  serverRow,
  serversEvents,
  soloServers as solo,
  waitFor,
} from "./testing/servers-stage.ts";

/**
 * 钥匙不进库不进接口（规格 RL-14）、验证连接（规格 RL-20）。
 * 验活（规格 RL-21）在 servers-keepalive.integration.test.ts——2026-11-30（T-0055）从这个文件拆出去的：它到了 400 行的上限，
 * 审查 D-01、D-08 要补的用例加不进来。两个文件公用的现场和读法在 testing/servers-reachability-kit.ts。
 * 等条件用拨表，不睡固定时长；起进程的用例不在这里（在 servers-executor）。
 */

const { db, reach, staged } = reachabilityKit({ afterAll, beforeAll, beforeEach, it });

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

  // 探在途时换档案（审查 D-01，2026-11-30）：验证连接先读档案、再探（至多 10 秒）、最后才记。
  // 「记」的条件除了「这台现在有档案」，还要是「档案还是探的那一份」——三个值逐个相等。
  // 用扣住假执行器的闸把「在途」定格住，等执行器收到了再换档案。

  it("探在途时换了连接档案：执行器收到之后把档案整体换成另一台，放行——这一次的结果不记，读表还是 unknown、两个时刻都是空；执行器只被问过旧主机", async () => {
    const gate = gatedExecutor();
    const { stage, close } = await solo(db(), { executor: gate.executor });
    let pending: Promise<Reply> | undefined;
    try {
      const id = await profiled(stage, OK, "verify-swap");
      gate.arm();
      pending = stage.chief.verify(id, "req-swap");
      await waitFor("执行器收到了这一条", () => gate.waiting.length === 1);
      // 探还在路上（至多 10 秒）：管理员把这台的档案整体换成另一台。换完是 unknown、两个时刻是空（换了档案先复位）。
      expect((await stage.chief.setSettings(id, { connection: OTHER, appRoot: "" })).status).toBe(
        200,
      );
      expect(await reach(id)).toEqual({ state: "unknown", checkedAt: null, lastAt: null });
      gate.release();
      const reply = await pending;
      // 点的人点的是旧档案那一台：这一次的探测结果照旧回给他（规格 RL-20），只是不落库。
      expect(reply.status).toBe(200);
      expect(reply.body).toMatchObject({ ok: true });
      // 旧主机这一次的结果没有记到新档案上：新主机等下一轮。
      expect(await reach(id)).toEqual({ state: "unknown", checkedAt: null, lastAt: null });
      expect(gate.calls.map((call) => call.host)).toEqual([OK.host]);
    } finally {
      // 中间哪一步红了，都先放行卡着的那一条再收现场：不然关停等那一条等到用例超时，把真正的红盖掉。
      gate.release();
      await pending?.catch(() => undefined);
      await close();
    }
  });

  it("探之前连得上：再验一次，在途时换了档案，放行——换了档案先复位，旧结果不许再记回去", async () => {
    const gate = gatedExecutor();
    const { stage, close } = await solo(db(), { executor: gate.executor });
    let pending: Promise<Reply> | undefined;
    try {
      const id = await profiled(stage, OK, "verify-swap-after-ok");
      // 先验成通：读表 ok、两个时刻都有值。
      expect((await stage.chief.verify(id, "req-1")).status).toBe(200);
      expect(await reach(id)).toEqual({
        state: "ok",
        checkedAt: stage.clock.now(),
        lastAt: stage.clock.now(),
      });
      gate.arm();
      pending = stage.chief.verify(id, "req-2");
      await waitFor("执行器收到了这一条", () => gate.waiting.length === 1);
      expect((await stage.chief.setSettings(id, { connection: OTHER, appRoot: "" })).status).toBe(
        200,
      );
      gate.release();
      expect((await pending).status).toBe(200);
      // 新档案那一台还没探过：停在 unknown，等下一轮。旧主机这一次的「通」没有记回去。
      expect(await reach(id)).toEqual({ state: "unknown", checkedAt: null, lastAt: null });
      expect(gate.calls.map((call) => call.host)).toEqual([OK.host, OK.host]);
    } finally {
      gate.release();
      await pending?.catch(() => undefined);
      await close();
    }
  });

  it("档案原样重放（三个值都没变）：在途的那一次结果照记，别把正常的也丢了", async () => {
    const gate = gatedExecutor();
    const { stage, close } = await solo(db(), { executor: gate.executor });
    let pending: Promise<Reply> | undefined;
    try {
      const id = await profiled(stage, OK, "verify-replay");
      gate.arm();
      pending = stage.chief.verify(id, "req-replay");
      await waitFor("执行器收到了这一条", () => gate.waiting.length === 1);
      // 原样重放：200，不写、不复位（规格 RL-17）。
      expect((await stage.chief.setSettings(id, { connection: OK, appRoot: "" })).status).toBe(200);
      gate.release();
      expect((await pending).status).toBe(200);
      expect(await reach(id)).toEqual({
        state: "ok",
        checkedAt: stage.clock.now(),
        lastAt: stage.clock.now(),
      });
      expect(gate.calls.map((call) => call.host)).toEqual([OK.host]);
    } finally {
      gate.release();
      await pending?.catch(() => undefined);
      await close();
    }
  });
});
