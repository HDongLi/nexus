import type { DatabaseHandle } from "@nexus/db";
import { createServersRepo } from "@nexus/servers";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, type Reply } from "./testing/kit.ts";
import { seedGroup } from "./testing/people.ts";
import {
  eventCount,
  groupServerRows,
  registeredId,
  serverCount,
  serverRow,
  serverRows,
  serversEvents,
  settingsRow,
  stageServers,
  type ServersStage,
} from "./testing/servers-stage.ts";

/**
 * 登记、名字、连接档案、改、删、设置（规格 RL-10、RL-11、RL-13、RL-17、RL-18、RL-19）：
 * 进程内的库加真路由，三张表真跑过。登记不连那台机器：全程看假执行器的调用数。
 */

const SERVER_KEYS = [
  "avatar",
  "baseUrl",
  "createdAt",
  "id",
  "lastReachableAt",
  "name",
  "note",
  "reachability",
  "reachabilityCheckedAt",
  "updatedAt",
];
const PROFILE = { user: "deploy", host: "10.0.0.1", port: 22 };

let database: DatabaseHandle;
let stage: ServersStage;
const db = () => database.db;
/** 每条用例一个没用过的名字。 */
let serial = 0;
const freshName = (prefix: string): string => `${prefix}-${String((serial += 1))}`;

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageServers(database.db);
}, 60_000);

afterAll(async () => {
  await stage.stop();
  await database.close();
});

describe("登记（规格 RL-10）", () => {
  it("建一台：201，Server 恰好十个键、逐字段对上；读表 reachability 是 unknown、没有设置行；假执行器调用数 0；一条 created 事件", async () => {
    const { chief } = stage;
    const callsBefore = stage.fake.calls.length;
    const eventsBefore = (await serversEvents(db())).length;
    const name = freshName("prod");
    const reply = await chief.register(
      {
        name: `  ${name}  `,
        baseUrl: "https://App.Example.COM:443/",
        avatar: " P ",
        note: "第一台",
      },
      "req-create-1",
    );
    expect(reply.status).toBe(201);
    const server = (reply.body as { server: Record<string, unknown> }).server;
    expect(Object.keys(server).sort()).toEqual(SERVER_KEYS);
    const at = stage.clock.now().toISOString();
    expect(server).toEqual({
      id: expect.any(String),
      name,
      baseUrl: "https://app.example.com",
      avatar: "P",
      note: "第一台",
      reachability: "unknown",
      reachabilityCheckedAt: "",
      lastReachableAt: "",
      createdAt: at,
      updatedAt: at,
    });
    const row = await serverRow(db(), server.id as string);
    expect(row).toMatchObject({
      id: server.id,
      name,
      base_url: "https://app.example.com",
      avatar: "P",
      note: "第一台",
      reachability: "unknown",
      reachability_checked_at: null,
      last_reachable_at: null,
    });
    expect(row?.created_at).toEqual(row?.updated_at);
    expect(await settingsRow(db(), server.id as string)).toBeUndefined();
    expect(stage.fake.calls.length).toBe(callsBefore);
    const events = await serversEvents(db(), "servers.server.created", server.id as string);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      source: "servers",
      subject: server.id,
      payload: { serverId: server.id, name, actorId: chief.id },
      trace_id: "req-create-1",
    });
    expect((await serversEvents(db())).length).toBe(eventsBefore + 1);
  }, 30_000);

  it("没给入口地址、头像字、备注：三样都是空串，没有就是没有", async () => {
    const reply = await stage.chief.register({ name: freshName("bare") });
    expect(reply.status).toBe(201);
    expect((reply.body as { server: Record<string, unknown> }).server).toMatchObject({
      baseUrl: "",
      avatar: "",
      note: "",
    });
  });
});

describe("名字全平台唯一，不分大小写（规格 RL-11）", () => {
  it("建 prod-x 之后再建 Prod-X、PROD-X：各 409 servers_name_taken；服务器数只多一，事件只多一", async () => {
    const { chief } = stage;
    const serversBefore = await serverCount(db());
    const eventsBefore = await eventCount(db());
    const name = freshName("Prod-X");
    expect((await chief.register({ name })).status).toBe(201);
    for (const again of [name.toLowerCase(), name.toUpperCase()]) {
      const reply = await chief.register({ name: again });
      expect(reply.status, again).toBe(409);
      expect(reply.error?.code).toBe("servers_name_taken");
    }
    expect(await serverCount(db())).toBe(serversBefore + 1);
    expect(await eventCount(db())).toBe(eventsBefore + 1);
  });

  it("把另一台改成已被占用的名字（不分大小写）：409，两台都没动", async () => {
    const { chief } = stage;
    const taken = freshName("taken");
    const one = registeredId(await chief.register({ name: taken }));
    const other = registeredId(await chief.register({ name: freshName("other") }));
    const before = await serverRow(db(), other);
    const reply = await chief.patch(other, { name: taken.toUpperCase() });
    expect(reply.status).toBe(409);
    expect(reply.error?.code).toBe("servers_name_taken");
    expect(await serverRow(db(), other)).toEqual(before);
    expect((await serverRow(db(), one))?.name).toBe(taken);
  });
});

describe("连接档案（规格 RL-13）", () => {
  it("设置后读回三个字段逐个对上，应用根目录去掉末尾斜杠；读表一致；这台的更新时间挪了", async () => {
    const { chief } = stage;
    const id = registeredId(await chief.register({ name: freshName("profiled") }));
    expect(await chief.settings(id)).toMatchObject({
      status: 200,
      body: { settings: { connection: null, appRoot: "" } },
    });
    stage.clock.tick(1_000);
    const set = await chief.setSettings(id, {
      connection: { user: PROFILE.user, host: PROFILE.host, port: PROFILE.port },
      appRoot: "/srv/app/",
    });
    expect(set.status).toBe(200);
    expect(set.body).toEqual({
      settings: { connection: PROFILE, appRoot: "/srv/app" },
    });
    expect(await chief.settings(id)).toMatchObject({
      status: 200,
      body: { settings: { connection: PROFILE, appRoot: "/srv/app" } },
    });
    expect(await settingsRow(db(), id)).toEqual({
      server_id: id,
      conn_user: "deploy",
      conn_host: "10.0.0.1",
      conn_port: 22,
      app_root: "/srv/app",
    });
    const row = await serverRow(db(), id);
    expect(row?.updated_at).toEqual(stage.clock.now());
    expect(row?.created_at).not.toEqual(row?.updated_at);
  });

  it("服务器不在：设置读、设置写、改、删、验证都 404，什么都不写", async () => {
    const { chief } = stage;
    const missing = randomUUID();
    const rowsBefore = (await serverRows(db())).length;
    const eventsBefore = await eventCount(db());
    expect((await chief.settings(missing)).status).toBe(404);
    expect((await chief.setSettings(missing, { connection: PROFILE, appRoot: "" })).status).toBe(
      404,
    );
    expect((await chief.patch(missing, { note: "x" })).status).toBe(404);
    expect((await chief.remove(missing)).status).toBe(404);
    expect((await chief.verify(missing)).status).toBe(404);
    expect((await serverRows(db())).length).toBe(rowsBefore);
    expect(await eventCount(db())).toBe(eventsBefore);
  });
});

describe("改（规格 RL-17）", () => {
  it("改备注：200，更新时间变了，一条 updated 事件只列备注、traceId 等于响应头的请求号", async () => {
    const { chief } = stage;
    const id = registeredId(await chief.register({ name: freshName("edit"), note: "旧" }));
    const before = await serverRow(db(), id);
    stage.clock.tick(1_000);
    const reply = await chief.patch(id, { note: "新" }, "req-patch-1");
    expect(reply.status).toBe(200);
    expect((reply.body as { server: { note: string; updatedAt: string } }).server).toMatchObject({
      note: "新",
      updatedAt: stage.clock.now().toISOString(),
    });
    const after = await serverRow(db(), id);
    expect(after?.updated_at).toEqual(stage.clock.now());
    expect(after?.updated_at).not.toEqual(before?.updated_at);
    const events = await serversEvents(db(), "servers.server.updated", id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      source: "servers",
      subject: id,
      payload: { serverId: id, actorId: chief.id, changes: { note: { from: "旧", to: "新" } } },
      trace_id: reply.requestId,
    });
  });

  it("原值重发：200，什么都不变（更新时间、事件数）", async () => {
    const { chief } = stage;
    const id = registeredId(await chief.register({ name: freshName("same"), note: "原样" }));
    const before = await serverRow(db(), id);
    const eventsBefore = await eventCount(db());
    stage.clock.tick(1_000);
    const reply = await chief.patch(id, {
      name: before?.name,
      note: "原样",
    });
    expect(reply.status).toBe(200);
    expect(await serverRow(db(), id)).toEqual(before);
    expect(await eventCount(db())).toBe(eventsBefore);
  });

  it("没带的键保持原值；改名之后用户组的认领关系还指得上（按编号引用）", async () => {
    const { chief } = stage;
    const name = freshName("renamed");
    const id = registeredId(
      await chief.register({
        name,
        baseUrl: "https://a.example.com",
        avatar: "A",
        note: "留着",
      }),
    );
    const group = await seedGroup(db(), { name: freshName("group") });
    expect((await chief.claim(group.id, [id])).status).toBe(200);
    const renamed = await chief.patch(id, { name: `${name}-v2` });
    expect(renamed.status).toBe(200);
    expect((renamed.body as { server: Record<string, unknown> }).server).toMatchObject({
      name: `${name}-v2`,
      baseUrl: "https://a.example.com",
      avatar: "A",
      note: "留着",
    });
    expect(await groupServerRows(db())).toEqual([{ server_id: id, group_id: group.id }]);
    expect((await chief.groupServers(group.id)).body).toEqual({ serverIds: [id] });
  });

  it("设置原样重放：200，事件数不变；两样各改一次：一条事件两样都在", async () => {
    const { chief } = stage;
    const id = registeredId(await chief.register({ name: freshName("settings-replay") }));
    await chief.setSettings(id, { connection: PROFILE, appRoot: "/srv" });
    const eventsBefore = await eventCount(db());
    expect((await chief.setSettings(id, { connection: PROFILE, appRoot: "/srv" })).status).toBe(
      200,
    );
    expect(await eventCount(db())).toBe(eventsBefore);
    const both = await chief.setSettings(
      id,
      { connection: { user: "ops", host: "10.0.0.2", port: 2222 }, appRoot: "/opt" },
      "req-settings-both",
    );
    expect(both.status).toBe(200);
    const events = await serversEvents(db(), "servers.server.updated", id);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({
      payload: {
        serverId: id,
        actorId: chief.id,
        changes: { connection: { changed: true }, appRoot: { changed: true } },
      },
      trace_id: "req-settings-both",
    });
    // 事件里不带档案的值和应用根目录（规格 RL-61）。
    expect(JSON.stringify(events)).not.toContain("10.0.0.2");
    expect(JSON.stringify(events)).not.toContain("/opt");
  });
});

describe("行级写入（规格 RL-18）", () => {
  it("两个请求同时各改一台不同服务器的备注：都 200，两条都对；同一台把自己改成只差大小写的名字不撞自己", async () => {
    const { chief } = stage;
    const one = registeredId(await chief.register({ name: freshName("row-a"), note: "一" }));
    const two = registeredId(await chief.register({ name: freshName("row-b"), note: "二" }));
    const [first, second] = await Promise.all([
      chief.patch(one, { note: "甲改的" }),
      chief.patch(two, { note: "乙改的" }),
    ]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect((await serverRow(db(), one))?.note).toBe("甲改的");
    expect((await serverRow(db(), two))?.note).toBe("乙改的");
    const lower = freshName("case").toLowerCase();
    const mine = registeredId(await chief.register({ name: lower }));
    const own = await chief.patch(mine, { name: lower.toUpperCase() });
    expect(own.status).toBe(200);
    expect((await serverRow(db(), mine))?.name).toBe(lower.toUpperCase());
    expect(await serverCount(db())).toBeGreaterThan(1);
  });
});

describe("删（规格 RL-19）", () => {
  it("没有绑定：200 { ok: true }；行、设置行、认领关系都没了（随约束）；一条 deleted 事件，不发 visibility.changed；再读 404", async () => {
    const { chief } = stage;
    const name = freshName("removed");
    const id = registeredId(await chief.register({ name }));
    await chief.setSettings(id, { connection: PROFILE, appRoot: "/srv" });
    const group = await seedGroup(db(), { name: freshName("group") });
    await chief.claim(group.id, [id]);
    const visibilityBefore = (await serversEvents(db(), "servers.visibility.changed")).length;
    const rowsBefore = await serverCount(db());
    const reply = await chief.remove(id, "req-delete-1");
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({ ok: true });
    expect(await serverRow(db(), id)).toBeUndefined();
    expect(await settingsRow(db(), id)).toBeUndefined();
    expect((await groupServerRows(db())).filter((row) => row.server_id === id)).toEqual([]);
    expect(await serverCount(db())).toBe(rowsBefore - 1);
    const events = await serversEvents(db(), "servers.server.deleted", id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      source: "servers",
      subject: id,
      payload: { serverId: id, name, actorId: chief.id },
      trace_id: "req-delete-1",
    });
    expect((await serversEvents(db(), "servers.visibility.changed")).length).toBe(visibilityBefore);
    expect((await chief.member(id)).status).toBe(404);
  });

  it("库的引用约束拒绝：翻成 409 servers_has_bindings，服务器仍在、没有事件（第一波用仓储桩打；第二波建了 bindings 表再用真外键打一次）", async () => {
    const real = createServersRepo();
    const stubbed = await stageServers(database.db, {
      repo: {
        ...real,
        async delete(...args: Parameters<typeof real.delete>) {
          // 仿 drizzle 的包法：数据库的错误码在 cause 上（进程内的库对 RESTRICT 报 23001）。
          await real.delete(...args);
          throw new Error("Failed query: delete from servers", {
            cause: Object.assign(
              new Error("update or delete on table violates foreign key constraint"),
              {
                code: "23001",
                constraint: "bindings_server_id_servers_id_fk",
              },
            ),
          });
        },
      },
    });
    try {
      const id = registeredId(await stubbed.chief.register({ name: freshName("bound") }));
      const eventsBefore = await eventCount(database.db);
      const reply: Reply = await stubbed.chief.remove(id);
      expect(reply.status).toBe(409);
      expect(reply.error?.code).toBe("servers_has_bindings");
      expect(JSON.stringify(reply.body)).not.toContain("bindings_server_id");
      // 事务回滚：桩先真删了，抛错之后那一行跟着事务回来了。
      expect(await serverRow(database.db, id)).toBeDefined();
      expect(await eventCount(database.db)).toBe(eventsBefore);
    } finally {
      await stubbed.stop();
    }
  });
});
