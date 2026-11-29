import { eventName } from "@nexus/contracts";
import { describe, expect, it } from "vitest";
import {
  SERVER_CREATED,
  SERVER_DELETED,
  SERVER_REACHABLE,
  SERVER_UNREACHABLE,
  SERVER_UPDATED,
  VISIBILITY_CHANGED,
  payloadSchemas,
} from "./events.ts";

/**
 * 六个事件（规格 RL-60 到 RL-61 的单元验收）：名字都过 eventName，模块名是 servers；
 * payload 都是严格对象——多一个键当场抛，RL-61（不带连接档案的值、应用根目录、钥匙、报错原文）靠这道闸保住。
 */

const SIX = [
  SERVER_CREATED,
  SERVER_UPDATED,
  SERVER_DELETED,
  SERVER_UNREACHABLE,
  SERVER_REACHABLE,
  VISIBILITY_CHANGED,
] as const;

const S = "00000000-0000-4000-8000-000000000001";
const G = "00000000-0000-4000-8000-000000000002";
const A = "00000000-0000-4000-8000-000000000003";

const check = (name: string, payload: unknown): boolean | undefined =>
  payloadSchemas[name]?.safeParse(payload).success;

describe("六个事件的名字（规格 RL-60）", () => {
  it("全是三段，模块名是 servers，登记里恰好这六个", () => {
    for (const name of SIX) {
      expect(eventName.safeParse(name).success, name).toBe(true);
      expect(name.startsWith("servers."), name).toBe(true);
    }
    expect(Object.keys(payloadSchemas).sort()).toEqual([...SIX].sort());
  });

  it("名字和规格的事件表逐字相同", () => {
    expect([...SIX]).toEqual([
      "servers.server.created",
      "servers.server.updated",
      "servers.server.deleted",
      "servers.server.unreachable",
      "servers.server.reachable",
      "servers.visibility.changed",
    ]);
  });
});

describe("payload 的形状闸（规格 RL-61）", () => {
  const change = { from: "旧", to: "新" };

  it("created、deleted：编号、名字、操作者三个键，不多不少", () => {
    for (const name of [SERVER_CREATED, SERVER_DELETED]) {
      expect(check(name, { serverId: S, name: "prod-a", actorId: A }), name).toBe(true);
      expect(check(name, { serverId: S, name: "prod-a" }), name).toBe(false);
      expect(check(name, { serverId: S, name: "prod-a", actorId: A, baseUrl: "" }), name).toBe(
        false,
      );
    }
  });

  it("updated：changes 只列真变了的键，至少一处；四个带值的键各是 from 和 to", () => {
    const base = { serverId: S, actorId: A };
    expect(check(SERVER_UPDATED, { ...base, changes: { note: change } })).toBe(true);
    expect(
      check(SERVER_UPDATED, {
        ...base,
        changes: { name: change, baseUrl: change, avatar: change, note: change },
      }),
    ).toBe(true);
    expect(check(SERVER_UPDATED, { ...base, changes: {} }), "一处改动都没有").toBe(false);
    expect(check(SERVER_UPDATED, { ...base, changes: { note: { from: "旧" } } })).toBe(false);
  });

  it("updated：连接档案和应用根目录只许是 { changed: true }，带值就过不去", () => {
    const base = { serverId: S, actorId: A };
    expect(
      check(SERVER_UPDATED, {
        ...base,
        changes: { connection: { changed: true }, appRoot: { changed: true } },
      }),
    ).toBe(true);
    expect(
      check(SERVER_UPDATED, { ...base, changes: { connection: { from: "a", to: "b" } } }),
      "档案带了值",
    ).toBe(false);
    expect(check(SERVER_UPDATED, { ...base, changes: { appRoot: { changed: false } } })).toBe(
      false,
    );
    expect(
      check(SERVER_UPDATED, {
        ...base,
        changes: { connection: { changed: true, user: "deploy" } },
      }),
      "档案多带了一个键",
    ).toBe(false);
  });

  it("unreachable、reachable：只有 serverId 一个键（验活和验证连接都不带操作者）", () => {
    for (const name of [SERVER_UNREACHABLE, SERVER_REACHABLE]) {
      expect(check(name, { serverId: S }), name).toBe(true);
      expect(check(name, { serverId: S, actorId: A }), name).toBe(false);
      expect(check(name, { serverId: S, reason: "连不上" }), name).toBe(false);
    }
  });

  it("visibility.changed：组编号、操作者、serverIds 的 from 和 to 全量", () => {
    expect(
      check(VISIBILITY_CHANGED, {
        groupId: G,
        actorId: A,
        changes: { serverIds: { from: [], to: [S] } },
      }),
    ).toBe(true);
    expect(
      check(VISIBILITY_CHANGED, {
        groupId: G,
        actorId: A,
        changes: { serverIds: { from: [], to: [] } },
      }),
    ).toBe(true);
    expect(
      check(VISIBILITY_CHANGED, {
        groupId: G,
        actorId: A,
        changes: { projectIds: { from: [], to: [] } },
      }),
    ).toBe(false);
    expect(
      check(VISIBILITY_CHANGED, {
        groupId: G,
        actorId: A,
        changes: { serverIds: { from: [], to: [S] } },
        cause: "admin",
      }),
      "规格的事件表没有 cause",
    ).toBe(false);
  });

  it("每个事件多带一段档案、路径或报错原文都过不去（RL-61 的闸对六个都在）", () => {
    const samples: Record<string, Record<string, unknown>> = {
      [SERVER_CREATED]: { serverId: S, name: "prod-a", actorId: A },
      [SERVER_UPDATED]: { serverId: S, actorId: A, changes: { note: change } },
      [SERVER_DELETED]: { serverId: S, name: "prod-a", actorId: A },
      [SERVER_UNREACHABLE]: { serverId: S },
      [SERVER_REACHABLE]: { serverId: S },
      [VISIBILITY_CHANGED]: {
        groupId: G,
        actorId: A,
        changes: { serverIds: { from: [], to: [S] } },
      },
    };
    expect(Object.keys(samples)).toHaveLength(6);
    for (const [name, payload] of Object.entries(samples)) {
      expect(check(name, payload), name).toBe(true);
      for (const smuggled of [
        { user: "deploy" },
        { host: "10.0.0.1" },
        { appRoot: "/srv/app" },
        { stderr: "Permission denied" },
      ]) {
        expect(
          check(name, { ...payload, ...smuggled }),
          `${name} ${Object.keys(smuggled)[0]}`,
        ).toBe(false);
      }
    }
  });
});
