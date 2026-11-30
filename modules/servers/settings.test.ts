import { describe, expect, it } from "vitest";
import { SERVER_UPDATED } from "./events.ts";
import { createHarness, registered } from "./testing/fake-repo.ts";

/**
 * 设置的读和整体替换（规格 RL-13、RL-17；设计 06a「用例」的 setSettings 一行），不碰数据库。
 */

const U = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const chief = { id: U(1), isAdmin: true, groupIds: [] as string[] };
const PROFILE = { user: "deploy", host: "10.0.0.1", port: 22 };
const OTHER = { user: "ops", host: "10.0.0.2", port: 2222 };

describe("读（规格 RL-13）", () => {
  it("没有行回「都没配」；配了读回三个字段和应用根目录", async () => {
    const h = createHarness();
    const server = await registered(h);
    expect(await h.module.service.getSettings(server.id)).toEqual({
      connection: null,
      appRoot: "",
    });
    expect(await h.module.service.connectionOf(server.id)).toBeUndefined();
    await h.module.service.setSettings(chief.id, server.id, {
      connection: PROFILE,
      appRoot: "/srv/app/",
    });
    expect(await h.module.service.getSettings(server.id)).toEqual({
      connection: PROFILE,
      appRoot: "/srv/app",
    });
    expect(await h.module.service.connectionOf(server.id)).toEqual(PROFILE);
  });

  it("服务器不在：读回 undefined", async () => {
    const h = createHarness();
    expect(await h.module.service.getSettings(U(99))).toBeUndefined();
  });

  it("只配了应用根目录：档案是没有，connectionOf 回 undefined，验活不探它", async () => {
    const h = createHarness();
    const server = await registered(h);
    await h.module.service.setSettings(chief.id, server.id, { connection: null, appRoot: "/srv" });
    expect(await h.module.service.getSettings(server.id)).toEqual({
      connection: null,
      appRoot: "/srv",
    });
    expect(await h.module.service.connectionOf(server.id)).toBeUndefined();
    expect(h.repo.settings.has(server.id), "有应用根目录就有行").toBe(true);
    expect(h.timers.pendingCount(), "没有档案不约").toBe(0);
  });
});

describe("整体替换（规格 RL-17）", () => {
  it("第一次设置：插一行、更新时间挪了、一条 updated 事件只说两样「变了」；验活重估后约着", async () => {
    const h = createHarness();
    const server = await registered(h);
    h.clock.tick(60_000);
    const result = await h.module.service.setSettings(
      chief.id,
      server.id,
      { connection: PROFILE, appRoot: "/srv/app" },
      "trace-1",
    );
    expect(result).toEqual({ kind: "ok", settings: { connection: PROFILE, appRoot: "/srv/app" } });
    expect(h.repo.writes.saveSettings).toBe(1);
    expect(h.repo.writes.touch).toBe(1);
    expect(h.repo.rows[0]?.updatedAt).toEqual(h.clock.now());
    expect(h.events.at(-1)).toMatchObject({
      type: SERVER_UPDATED,
      subject: server.id,
      payload: {
        serverId: server.id,
        actorId: chief.id,
        changes: { connection: { changed: true }, appRoot: { changed: true } },
      },
      traceId: "trace-1",
    });
    expect(h.timers.pendingCount(), "写完叫验活重估").toBe(1);
  });

  it("原样重放：回 ok，不写不发", async () => {
    const h = createHarness();
    const server = await registered(h);
    await h.module.service.setSettings(chief.id, server.id, {
      connection: PROFILE,
      appRoot: "/srv",
    });
    const events = h.events.length;
    const again = await h.module.service.setSettings(chief.id, server.id, {
      connection: PROFILE,
      appRoot: "/srv",
    });
    expect(again).toEqual({ kind: "ok", settings: { connection: PROFILE, appRoot: "/srv" } });
    expect(h.repo.writes.saveSettings).toBe(1);
    expect(h.repo.writes.touch).toBe(1);
    expect(h.events).toHaveLength(events);
  });

  it("只改应用根目录：事件里只有 appRoot；档案没变，验活不复位", async () => {
    const h = createHarness();
    const server = await registered(h);
    await h.module.service.setSettings(chief.id, server.id, {
      connection: PROFILE,
      appRoot: "/srv",
    });
    await h.module.service.setSettings(chief.id, server.id, {
      connection: PROFILE,
      appRoot: "/opt",
    });
    expect(h.events.at(-1)?.payload).toMatchObject({
      changes: { appRoot: { changed: true } },
    });
    // 只有第一次设置（档案从没有到有）复位过一回。
    expect(h.repo.writes.resetReachability).toBe(1);
  });

  it("档案变了：事件里只有 connection（不带值），验活复位", async () => {
    const h = createHarness();
    const server = await registered(h);
    await h.module.service.setSettings(chief.id, server.id, {
      connection: PROFILE,
      appRoot: "/srv",
    });
    await h.module.service.setSettings(chief.id, server.id, { connection: OTHER, appRoot: "/srv" });
    expect(h.events.at(-1)?.payload).toMatchObject({
      changes: { connection: { changed: true } },
    });
    expect(JSON.stringify(h.events)).not.toContain("10.0.0.2");
    // 第一次设置一回、这次换档案一回。
    expect(h.repo.writes.resetReachability).toBe(2);
  });

  it("清掉档案和应用根目录：那一行删了，一条事件两样都在", async () => {
    const h = createHarness();
    const server = await registered(h);
    await h.module.service.setSettings(chief.id, server.id, {
      connection: PROFILE,
      appRoot: "/srv",
    });
    expect(h.timers.pendingCount()).toBe(1);
    const cleared = await h.module.service.setSettings(chief.id, server.id, {
      connection: null,
      appRoot: "",
    });
    expect(cleared).toEqual({ kind: "ok", settings: { connection: null, appRoot: "" } });
    expect(h.repo.settings.has(server.id)).toBe(false);
    expect(h.repo.writes.clearSettings).toBe(1);
    expect(h.events.at(-1)?.payload).toMatchObject({
      changes: { connection: { changed: true }, appRoot: { changed: true } },
    });
    expect(h.timers.pendingCount(), "没有可探的了：约着的定时器收掉").toBe(0);
  });

  it("服务器不在：not_found，不写不发", async () => {
    const h = createHarness();
    expect(
      await h.module.service.setSettings(chief.id, U(99), { connection: PROFILE, appRoot: "" }),
    ).toEqual({
      kind: "not_found",
    });
    expect(h.repo.writes.saveSettings).toBe(0);
  });

  it("形状不合（用例这一层再判一遍）：档案的登录名不合规、上限调低后应用根目录超长，各回 invalid", async () => {
    const h = createHarness({ tuning: { limits: { appRootMax: 3 } } });
    const server = await registered(h);
    const badUser = await h.module.service.setSettings(chief.id, server.id, {
      connection: { user: "-x", host: "h", port: 22 },
      appRoot: "",
    });
    expect(badUser).toEqual({ kind: "invalid", field: "connection" });
    const badPort = await h.module.service.setSettings(chief.id, server.id, {
      connection: { user: "deploy", host: "h.example", port: 70000 },
      appRoot: "",
    });
    expect(badPort).toEqual({ kind: "invalid", field: "connection" });
    const longRoot = await h.module.service.setSettings(chief.id, server.id, {
      connection: null,
      appRoot: "/srv",
    });
    expect(longRoot).toEqual({ kind: "invalid", field: "appRoot" });
    expect(h.repo.writes.saveSettings).toBe(0);
  });
});

describe("登记的两样事实（设计 06b 裁决第 9 题，2026-11-30 只增）", () => {
  it("factsOf 回服务器的名字和应用根目录；没配应用根目录是空串；服务器不在回 undefined", async () => {
    const h = createHarness();
    const server = await registered(h, { name: "prod-a" });
    expect(await h.module.service.factsOf(server.id)).toEqual({ name: "prod-a", appRoot: "" });
    await h.module.service.setSettings(chief.id, server.id, {
      connection: PROFILE,
      appRoot: "/srv/apps",
    });
    expect(await h.module.service.factsOf(server.id)).toEqual({
      name: "prod-a",
      appRoot: "/srv/apps",
    });
    expect(await h.module.service.factsOf(U(99))).toBeUndefined();
  });

  it("只读：不写库、不探远端", async () => {
    const h = createHarness();
    const server = await registered(h);
    const before = { ...h.repo.writes };
    await h.module.service.factsOf(server.id);
    await h.module.service.factsOf(U(99));
    expect(h.repo.writes).toEqual(before);
    expect(h.fake.calls).toEqual([]);
    expect(h.timers.pendingCount()).toBe(0);
  });
});
