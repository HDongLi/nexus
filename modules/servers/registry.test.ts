import { describe, expect, it } from "vitest";
import { SERVER_CREATED, SERVER_DELETED, SERVER_UPDATED } from "./events.ts";
import { createHarness, pgError, registered } from "./testing/fake-repo.ts";

/**
 * 登记、改、删、清单、读单条的用例（规格 RL-10、RL-11、RL-15、RL-17、RL-18、RL-19），不碰数据库。
 * 库层的保证（不分大小写的唯一索引、随删的引用约束）在集成测试里用真库打；这里打的是用例的分支：
 * 撞唯一约束翻成 name_taken、被引用约束拦下翻成 has_bindings（设计 06a 裁决第 7 题：第一波用仓储桩打一次）。
 */

const U = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const chief = { id: U(1), isAdmin: true, groupIds: [] as string[] };

describe("登记（规格 RL-10、RL-11）", () => {
  it("落下一条记录：名字去掉首尾空白、其余三样空、验活 unknown、两个时刻是空；一条 created 事件；不连那台机器", async () => {
    const h = createHarness();
    const result = await h.module.service.create(chief, { name: "  prod-a  " }, "trace-1");
    expect(result.kind).toBe("ok");
    const server = result.kind === "ok" ? result.server : undefined;
    expect(server).toMatchObject({
      name: "prod-a",
      baseUrl: "",
      avatar: "",
      note: "",
      reachability: "unknown",
      reachabilityCheckedAt: null,
      lastReachableAt: null,
    });
    expect(server?.createdAt).toEqual(h.clock.now());
    expect(server?.updatedAt).toEqual(server?.createdAt);
    expect(h.repo.settings.size).toBe(0);
    expect(h.events).toEqual([
      {
        type: SERVER_CREATED,
        source: "servers",
        subject: server?.id,
        payload: { serverId: server?.id, name: "prod-a", actorId: chief.id },
        traceId: "trace-1",
        occurredAt: expect.any(String),
      },
    ]);
    expect(h.fake.calls, "登记不连那台机器").toEqual([]);
  });

  it("建 prod-a 之后再建 Prod-A：name_taken；没有第二行，没有第二条事件", async () => {
    const h = createHarness();
    await h.module.service.create(chief, { name: "prod-a" });
    const second = await h.module.service.create(chief, { name: "Prod-A" });
    expect(second).toEqual({ kind: "name_taken" });
    expect(h.repo.rows).toHaveLength(1);
    expect(h.events).toHaveLength(1);
  });

  it("上限从构造参数调低：超了回 invalid 并点名是哪一项，不写不发", async () => {
    const h = createHarness({ tuning: { limits: { nameMax: 3 } } });
    const result = await h.module.service.create(chief, { name: "abcd" });
    expect(result).toEqual({ kind: "invalid", field: "name" });
    expect(h.repo.rows).toEqual([]);
    expect(h.events).toEqual([]);
  });
});

describe("改（规格 RL-17、RL-18）", () => {
  it("改备注：写了、更新时间挪了、一条 updated 事件只列备注；没带的键保持原值", async () => {
    const h = createHarness();
    const server = await registered(h, { name: "prod-a", note: "旧" });
    h.clock.tick(60_000);
    const result = await h.module.service.update(chief, server.id, { note: "新" }, "trace-2");
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.server).toMatchObject({ name: "prod-a", note: "新", updatedAt: h.clock.now() });
    expect(h.repo.writes.updateProfile).toBe(1);
    expect(h.events.at(-1)).toMatchObject({
      type: SERVER_UPDATED,
      subject: server.id,
      payload: {
        serverId: server.id,
        actorId: chief.id,
        changes: { note: { from: "旧", to: "新" } },
      },
      traceId: "trace-2",
    });
  });

  it("原值重发：回 ok，什么都不写、不发，更新时间不动", async () => {
    const h = createHarness();
    const server = await registered(h, { name: "prod-a", note: "旧" });
    h.clock.tick(60_000);
    const result = await h.module.service.update(chief, server.id, { note: "旧" });
    expect(result).toMatchObject({
      kind: "ok",
      server: { note: "旧", updatedAt: server.updatedAt },
    });
    expect(h.repo.writes.updateProfile).toBe(0);
    expect(h.events).toHaveLength(1);
  });

  it("同一台把自己从 prod-a 改成 Prod-A：不撞自己，正常改；改成别的服务器名字（不分大小写）才回 name_taken", async () => {
    const h = createHarness();
    const one = await registered(h, { name: "prod-a" });
    await registered(h, { name: "prod-b" });
    const own = await h.module.service.update(chief, one.id, { name: "Prod-A" });
    expect(own).toMatchObject({ kind: "ok", server: { name: "Prod-A" } });
    const clash = await h.module.service.update(chief, one.id, { name: "PROD-B" });
    expect(clash).toEqual({ kind: "name_taken" });
    expect(h.repo.rows.find((row) => row.id === one.id)?.name).toBe("Prod-A");
  });

  it("不在的服务器：not_found，不写不发", async () => {
    const h = createHarness();
    expect(await h.module.service.update(chief, U(99), { note: "新" })).toEqual({
      kind: "not_found",
    });
    expect(h.events).toEqual([]);
  });
});

describe("删（规格 RL-19）", () => {
  it("没有绑定：删掉，设置和认领关系一并没，一条 deleted 事件，不发 visibility.changed", async () => {
    const h = createHarness();
    const server = await registered(h, { name: "prod-a" });
    await h.module.service.setSettings(chief.id, server.id, {
      connection: { user: "deploy", host: "h.example", port: 22 },
      appRoot: "/srv/app",
    });
    h.groups.add(U(20));
    await h.module.service.setGroupServers(chief.id, U(20), [server.id]);
    expect(h.timers.pendingCount(), "配了档案，验活约着").toBe(1);

    const result = await h.module.service.remove(chief, server.id, "trace-3");
    expect(result).toEqual({ kind: "ok" });
    expect(h.repo.rows).toEqual([]);
    expect(h.repo.settings.size).toBe(0);
    expect(h.repo.claims).toEqual([]);
    expect(h.events.map((event) => event.type)).toEqual([
      SERVER_CREATED,
      SERVER_UPDATED,
      "servers.visibility.changed",
      SERVER_DELETED,
    ]);
    expect(h.events.at(-1)).toMatchObject({
      subject: server.id,
      payload: { serverId: server.id, name: "prod-a", actorId: chief.id },
      traceId: "trace-3",
    });
    expect(h.timers.pendingCount(), "删完叫验活重估：没有可探的了").toBe(0);
  });

  it.each([
    ["RESTRICT，新版 Postgres 报 23001", "23001"],
    ["一般的外键拒绝 23503", "23503"],
  ])("库的引用约束拒绝（%s）：翻成 has_bindings，不发事件", async (_label, code) => {
    const h = createHarness({
      wrap: (repo) => ({
        ...repo,
        async delete(..._args: Parameters<typeof repo.delete>) {
          throw pgError(code, "bindings_server_id_servers_id_fk");
        },
      }),
    });
    const server = await registered(h);
    const result = await h.module.service.remove(chief, server.id);
    expect(result).toEqual({ kind: "has_bindings" });
    expect(h.repo.rows).toHaveLength(1);
    expect(h.events.map((event) => event.type)).toEqual([SERVER_CREATED]);
  });

  it("别的错原样往上抛，不翻成 has_bindings", async () => {
    const h = createHarness({
      wrap: (repo) => ({
        ...repo,
        async delete(..._args: Parameters<typeof repo.delete>) {
          throw new Error("磁盘满了");
        },
      }),
    });
    const server = await registered(h);
    await expect(h.module.service.remove(chief, server.id)).rejects.toThrow("磁盘满了");
  });

  it("不在的服务器：not_found", async () => {
    const h = createHarness();
    expect(await h.module.service.remove(chief, U(99))).toEqual({ kind: "not_found" });
  });
});

describe("清单与读单条（规格 RL-15）", () => {
  it("范围由构造参数交出：换成恒假的桩（认领制下不含任何组），被认领的那台清单里没有、按编号读是 undefined、canSee 假", async () => {
    const h = createHarness({ canSee: () => ({ kind: "claimed", groupIds: [] }) });
    const server = await registered(h);
    h.repo.claims.push({ serverId: server.id, groupId: U(20) });
    expect(await h.module.service.list(chief)).toEqual([]);
    expect(await h.module.service.get(chief, server.id)).toBeUndefined();
    expect(await h.module.service.canSee(chief, server.id)).toBe(false);
  });

  it("缺省的判定：管理员全部；不在组的人看得见没被认领的，看不见被认领的", async () => {
    const h = createHarness();
    const open = await registered(h, { name: "open" });
    const claimedServer = await registered(h, { name: "claimed" });
    h.repo.claims.push({ serverId: claimedServer.id, groupId: U(20) });
    const outsider = { id: U(2), isAdmin: false, groupIds: [] as string[] };
    const member = { id: U(3), isAdmin: false, groupIds: [U(20)] };
    expect((await h.module.service.list(outsider)).map((row) => row.id)).toEqual([open.id]);
    expect((await h.module.service.list(member)).map((row) => row.id).sort()).toEqual(
      [open.id, claimedServer.id].sort(),
    );
    expect((await h.module.service.list(chief)).map((row) => row.id)).toHaveLength(2);
    expect(await h.module.service.canSee(member, claimedServer.id)).toBe(true);
    expect(await h.module.service.canSee(outsider, claimedServer.id)).toBe(false);
    expect(await h.module.service.canSee(outsider, U(99))).toBe(false);
  });
});
