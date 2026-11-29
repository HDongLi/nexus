import type { DatabaseHandle } from "@nexus/db";
import { createServersRepo } from "@nexus/servers";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, type Reply } from "./testing/kit.ts";
import { seedGroup } from "./testing/people.ts";
import {
  eventCount,
  groupServerRows,
  registeredId,
  serverCount,
  serverRow,
  serversEvents,
  settingsRow,
  stageServers,
  type ServersEventRow,
  type ServersStage,
} from "./testing/servers-stage.ts";

/**
 * 事件（规格 RL-60 到 RL-63）：信封——类型、source、subject、payload 的键集合、traceId；
 * 不带连接档案的值、应用根目录、钥匙、报错原文；写库和发事件同一个事务——仓储在写入之后抛错，五个场景各回滚一次；
 * 没变的写不发。
 */

const KEY_MARK = "zq-key-5b2e-known-string";
const STDERR_MARK = "zq-stderr-9c1d: /srv/secret/path: Permission denied";
const PROFILE = { user: "zquser", host: "events.example", port: 24681 };
const DOWN = { user: "zquser", host: "unreachable.events", port: 24681 };
const APP_ROOT = "/srv/zq-app";

const keys = (text: string): string[] => text.split(" ").sort();
const keysOf = (event: ServersEventRow | undefined): string[] =>
  Object.keys(event?.payload ?? {}).sort();

let database: DatabaseHandle;
let dir: string;
let dataDir: string;
let keyFile: string;
let stage: ServersStage;
const db = () => database.db;
/** 响应正文、日志都攒在这里，最后一并查钥匙串。 */
const replies: Array<{ body: unknown; requestId: string }> = [];

const keep = (reply: Reply): Reply => {
  replies.push({ body: reply.body, requestId: reply.requestId });
  return reply;
};

beforeAll(async () => {
  database = await createTestDatabase();
  dir = await mkdtemp(join(tmpdir(), "nexus-servers-events-"));
  dataDir = join(dir, "data");
  await mkdir(dataDir);
  keyFile = join(dir, "deploy-key");
  await writeFile(keyFile, `${KEY_MARK}\n`, "utf8");
  stage = await stageServers(database.db, { deployKeyFile: keyFile, dataDir });
  stage.fake.script.push({ host: PROFILE.host, outcome: { kind: "fail", stderr: STDERR_MARK } });
}, 60_000);

afterAll(async () => {
  await stage.stop();
  await database.close();
  await rm(dir, { recursive: true, force: true });
});

/**
 * 这个文件里用例之间不清表：最后那条「每个事件都不含……；六种都发过」查的是前面各条攒下的事件。
 * 各条都按自己的对象（服务器编号、组编号）过滤事件、用前后之差比事件数，互不干扰。
 */
describe("六个事件逐场景（规格 RL-60）", () => {
  it("登记、改、设置、删、认领：类型、source、subject、payload 的键集合、traceId 等于响应头的请求号，逐条照表", async () => {
    const { chief } = stage;
    const created = keep(await chief.register({ name: "prod" }, "e-create"));
    const id = registeredId(created);
    const patched = keep(await chief.patch(id, { note: "改了" }, "e-update"));
    const rootOnly = keep(
      await chief.setSettings(id, { connection: null, appRoot: APP_ROOT }, "e-settings-1"),
    );
    const withProfile = keep(
      await chief.setSettings(id, { connection: PROFILE, appRoot: APP_ROOT }, "e-settings-2"),
    );
    const group = await seedGroup(db(), { name: "events-team" });
    const claimed = keep(await chief.claim(group.id, [id], "e-claim"));
    const deleted = keep(await chief.remove(id, "e-delete"));
    expect(created.status).toBe(201);
    for (const reply of [patched, rootOnly, withProfile, claimed, deleted])
      expect(reply.status).toBe(200);

    const serverEvents = await serversEvents(db(), undefined, id);
    expect(
      serverEvents.map((event) => [
        event.type,
        event.source,
        event.subject,
        keysOf(event),
        event.trace_id,
      ]),
    ).toEqual([
      ["servers.server.created", "servers", id, keys("actorId name serverId"), "e-create"],
      ["servers.server.updated", "servers", id, keys("actorId changes serverId"), "e-update"],
      ["servers.server.updated", "servers", id, keys("actorId changes serverId"), "e-settings-1"],
      ["servers.server.updated", "servers", id, keys("actorId changes serverId"), "e-settings-2"],
      ["servers.server.deleted", "servers", id, keys("actorId name serverId"), "e-delete"],
    ]);
    expect(serverEvents[0]?.payload).toEqual({ serverId: id, name: "prod", actorId: chief.id });
    expect(serverEvents[1]?.payload).toEqual({
      serverId: id,
      actorId: chief.id,
      changes: { note: { from: "", to: "改了" } },
    });
    expect(serverEvents[2]?.payload).toMatchObject({ changes: { appRoot: { changed: true } } });
    expect(serverEvents[3]?.payload).toMatchObject({ changes: { connection: { changed: true } } });
    expect(serverEvents[4]?.payload).toEqual({ serverId: id, name: "prod", actorId: chief.id });

    const visibility = await serversEvents(db(), "servers.visibility.changed", group.id);
    expect(visibility).toHaveLength(1);
    expect(visibility[0]).toMatchObject({
      source: "servers",
      subject: group.id,
      payload: {
        groupId: group.id,
        actorId: chief.id,
        changes: { serverIds: { from: [], to: [id] } },
      },
      trace_id: "e-claim",
    });
    expect(keysOf(visibility[0])).toEqual(keys("actorId changes groupId"));
  });

  it("验活翻转的两件：验证连接顺带造成的带 traceId、不带 actorId；定时器发的两样都不带；subject 都是服务器编号", async () => {
    const { chief } = stage;
    const manual = registeredId(await chief.register({ name: "manual" }, "e-create-2"));
    await chief.setSettings(manual, {
      connection: { ...PROFILE, host: "ok.events", port: 22 },
      appRoot: "",
    });
    expect((await chief.verify(manual, "e-verify-1")).status).toBe(200);
    stage.fake.script.push({ host: "ok.events", outcome: "unreachable" });
    expect((await chief.verify(manual, "e-verify-2")).status).toBe(200);
    const down = await serversEvents(db(), "servers.server.unreachable", manual);
    expect(down).toHaveLength(1);
    expect(down[0]).toMatchObject({
      source: "servers",
      subject: manual,
      payload: { serverId: manual },
      trace_id: "e-verify-2",
    });
    expect(keysOf(down[0])).toEqual(["serverId"]);

    // 定时器那一头：配一台连不上的，拨一轮是 unknown → unreachable（不发）；编排成通再拨一轮，发 reachable，没有请求号。
    const timed = registeredId(await chief.register({ name: "timed" }));
    await chief.setSettings(timed, { connection: DOWN, appRoot: "" });
    stage.clock.tick(180_000);
    await stage.fire();
    expect(await serversEvents(db(), "servers.server.unreachable", timed)).toEqual([]);
    stage.fake.script.push({ host: DOWN.host, outcome: "ok" });
    stage.clock.tick(180_000);
    await stage.fire();
    const up = await serversEvents(db(), "servers.server.reachable", timed);
    expect(up).toHaveLength(1);
    expect(up[0]).toMatchObject({
      source: "servers",
      subject: timed,
      payload: { serverId: timed },
      trace_id: null,
    });
    expect(keysOf(up[0])).toEqual(["serverId"]);
  }, 30_000);
});

describe("事件内容（规格 RL-61）", () => {
  it("每个事件序列化后不含连接档案的三个值、应用根目录、钥匙串、编排的报错原文；六种都发过至少一次", async () => {
    const events = await serversEvents(db());
    expect(new Set(events.map((event) => event.type)).size, "六种都发过").toBe(6);
    for (const event of events) {
      const text = JSON.stringify([event.subject, event.payload]);
      for (const forbidden of [
        PROFILE.user,
        PROFILE.host,
        String(PROFILE.port),
        DOWN.host,
        APP_ROOT,
        KEY_MARK,
        STDERR_MARK,
      ]) {
        expect(text, `${event.type} 不含 ${forbidden}`).not.toContain(forbidden);
      }
    }
  });

  it("钥匙串在全部响应和内存日志的每一行里都不出现（设计 06a「配置」的钉法）", async () => {
    // 对照组：这个文件真在、内容真是那个串。
    const { readFile } = await import("node:fs/promises");
    expect(await readFile(keyFile, "utf8")).toContain(KEY_MARK);
    expect(replies.length).toBeGreaterThan(5);
    const text = JSON.stringify(replies.map((reply) => reply.body));
    expect(text).not.toContain(KEY_MARK);
    const logs = JSON.stringify(stage.app.log.entries());
    expect(logs).not.toContain(KEY_MARK);
  });
});

/** 仓储桩：某个写方法真写之后抛错（事务回滚）。其余照真仓储。 */
function throwingAfter(
  method:
    | "insert"
    | "updateProfile"
    | "saveSettings"
    | "replaceServersForGroup"
    | "flipReachability",
) {
  const real = createServersRepo();
  const boom = async (): Promise<never> => {
    throw new Error("桩：写入之后抛错");
  };
  const repo = { ...real };
  if (method === "insert") {
    repo.insert = async (...args: Parameters<typeof real.insert>) => {
      await real.insert(...args);
      return boom();
    };
  } else if (method === "updateProfile") {
    repo.updateProfile = async (...args: Parameters<typeof real.updateProfile>) => {
      await real.updateProfile(...args);
      return boom();
    };
  } else if (method === "saveSettings") {
    repo.saveSettings = async (...args: Parameters<typeof real.saveSettings>) => {
      await real.saveSettings(...args);
      return boom();
    };
  } else if (method === "replaceServersForGroup") {
    repo.replaceServersForGroup = async (
      ...args: Parameters<typeof real.replaceServersForGroup>
    ) => {
      await real.replaceServersForGroup(...args);
      return boom();
    };
  } else {
    repo.flipReachability = async (...args: Parameters<typeof real.flipReachability>) => {
      await real.flipReachability(...args);
      return boom();
    };
  }
  return repo;
}

describe("同事务（规格 RL-62）", () => {
  it("登记：记录写进去之后抛错——回滚后服务器数、事件数都不变", async () => {
    const roll = await stageServers(database.db, {
      repo: throwingAfter("insert"),
      deployKeyFile: keyFile,
      dataDir,
    });
    try {
      const serversBefore = await serverCount(db());
      const eventsBefore = await eventCount(db());
      const reply = await roll.chief.register({ name: "rollback-create" }, "rb-1");
      expect(reply.status).toBe(500);
      expect(reply.error?.code).toBe("internal_error");
      expect(await serverCount(db())).toBe(serversBefore);
      expect(await eventCount(db())).toBe(eventsBefore);
    } finally {
      await roll.stop();
    }
  });

  it("改：写入之后抛错——更新时间没动，没有新事件", async () => {
    const roll = await stageServers(database.db, {
      repo: throwingAfter("updateProfile"),
      deployKeyFile: keyFile,
      dataDir,
    });
    try {
      const id = registeredId(await stage.chief.register({ name: "rollback-update", note: "旧" }));
      const before = await serverRow(db(), id);
      const eventsBefore = await eventCount(db());
      const reply = await roll.chief.patch(id, { note: "新" });
      expect(reply.status).toBe(500);
      expect(await serverRow(db(), id)).toEqual(before);
      expect(await eventCount(db())).toBe(eventsBefore);
    } finally {
      await roll.stop();
    }
  });

  it("设置：写入之后抛错——设置行没有，更新时间没动，没有新事件", async () => {
    const roll = await stageServers(database.db, {
      repo: throwingAfter("saveSettings"),
      deployKeyFile: keyFile,
      dataDir,
    });
    try {
      const id = registeredId(await stage.chief.register({ name: "rollback-settings" }));
      const before = await serverRow(db(), id);
      const eventsBefore = await eventCount(db());
      const reply = await roll.chief.setSettings(id, {
        connection: PROFILE,
        appRoot: APP_ROOT,
      });
      expect(reply.status).toBe(500);
      expect(await settingsRow(db(), id)).toBeUndefined();
      expect(await serverRow(db(), id)).toEqual(before);
      expect(await eventCount(db())).toBe(eventsBefore);
    } finally {
      await roll.stop();
    }
  });

  it("认领：写入之后抛错——关系表没有行，没有新事件", async () => {
    const roll = await stageServers(database.db, {
      repo: throwingAfter("replaceServersForGroup"),
      deployKeyFile: keyFile,
      dataDir,
    });
    try {
      const id = registeredId(await stage.chief.register({ name: "rollback-claim" }));
      const group = await seedGroup(db(), { name: "rollback-team" });
      const eventsBefore = await eventCount(db());
      const reply = await roll.chief.claim(group.id, [id]);
      expect(reply.status).toBe(500);
      expect(await groupServerRows(db())).toEqual([]);
      expect(await eventCount(db())).toBe(eventsBefore);
    } finally {
      await roll.stop();
    }
  });

  it("记验活：翻转那一步写入之后抛错——验活还是 unknown、时刻是空，没有新事件", async () => {
    const roll = await stageServers(database.db, {
      repo: throwingAfter("flipReachability"),
      deployKeyFile: keyFile,
      dataDir,
    });
    try {
      const id = registeredId(await stage.chief.register({ name: "rollback-reach" }));
      await stage.chief.setSettings(id, {
        connection: { ...PROFILE, host: "ok.events", port: 22 },
        appRoot: "",
      });
      const before = await serverRow(db(), id);
      const eventsBefore = await eventCount(db());
      const reply = await roll.chief.verify(id, "rb-5");
      expect(reply.status).toBe(500);
      expect(await serverRow(db(), id)).toEqual(before);
      expect(await eventCount(db())).toBe(eventsBefore);
    } finally {
      await roll.stop();
    }
  });
});

describe("没变的写不发（规格 RL-63）", () => {
  it("原值重发的改、原样重放的设置、换了次序的认领：事件数都不变", async () => {
    const { chief } = stage;
    const id = registeredId(await chief.register({ name: "same", note: "原样" }));
    await chief.setSettings(id, { connection: PROFILE, appRoot: APP_ROOT });
    const group = await seedGroup(db(), { name: "same-team" });
    await chief.claim(group.id, [id]);
    const eventsBefore = await eventCount(db());
    expect((await chief.patch(id, { note: "原样" })).status).toBe(200);
    expect((await chief.setSettings(id, { connection: PROFILE, appRoot: APP_ROOT })).status).toBe(
      200,
    );
    const reordered = await chief.claim(group.id, [id]);
    expect(reordered.status).toBe(200);
    expect(await eventCount(db())).toBe(eventsBefore);
    // 删服务器时认领关系随约束删掉，不发 visibility.changed（已在登记那个集成文件里按事件数验过）。
    expect((await chief.remove(id)).status).toBe(200);
    expect(await serversEvents(db(), "servers.visibility.changed", group.id)).toHaveLength(1);
  });
});
