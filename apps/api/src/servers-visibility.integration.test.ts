import type { DatabaseHandle } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDatabase } from "./testing/kit.ts";
import { PEOPLE, seedGroup } from "./testing/people.ts";
import {
  clearServers,
  eventCount,
  groupServerRows,
  registeredId,
  serversEvents,
  stageServers,
  type Person,
  type ServersStage,
} from "./testing/servers-stage.ts";

/**
 * 谁看得见（规格 RL-15）、用户组看得见的服务器（规格 RL-16）、两根桩（规格 RL-08、RL-09 的验收）。
 * 认领制（规格裁决题 7）：没被任何组认领的服务器人人看得见；被认领的只有那个组的成员和管理员看得见。
 * 组名全平台唯一（不分大小写），每条用例现起一个没用过的。
 */

let database: DatabaseHandle;
let stage: ServersStage;
const db = () => database.db;
let serial = 0;
const freshName = (prefix: string): string => `${prefix}-${String((serial += 1))}`;

/** 这个人的清单里有哪些服务器，按次序。 */
const idsOf = async (person: Person): Promise<string[]> =>
  ((await person.list()).body as { servers: Array<{ id: string }> }).servers.map(
    (server) => server.id,
  );

/** 管理员替一个组认领，只回状态码。 */
const claimStatus = (groupId: string, serverIds: string[]): Promise<number> =>
  stage.chief.claim(groupId, serverIds).then((reply) => reply.status);

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageServers(database.db);
}, 60_000);

afterAll(async () => {
  await stage.stop();
  await database.close();
});

beforeEach(async () => {
  await clearServers(database.db);
});

describe("谁看得见（规格 RL-15）", () => {
  it("甲的组认领了 alpha、乙的组认领了 Beta、zed 没人认领：甲见 alpha 和 zed，乙见 Beta 和 zed，不在任何组的丙只见 zed，管理员全见；甲按编号读 Beta 得 404", async () => {
    const { alice, bob, carol, chief } = stage;
    const groupA = await seedGroup(db(), { name: freshName("team-a"), memberIds: [alice.id] });
    const groupB = await seedGroup(db(), { name: freshName("team-b"), memberIds: [bob.id] });
    // 大写开头的 Beta 排在小写开头的 alpha 之后：清单是按不分大小写的名字升序，不是按字节。
    const alpha = registeredId(await chief.register({ name: "alpha" }));
    const beta = registeredId(await chief.register({ name: "Beta" }));
    const zed = registeredId(await chief.register({ name: "zed" }));
    expect(await claimStatus(groupA.id, [alpha])).toBe(200);
    expect(await claimStatus(groupB.id, [beta])).toBe(200);

    expect(await idsOf(alice)).toEqual([alpha, zed]);
    expect(await idsOf(bob)).toEqual([beta, zed]);
    expect(await idsOf(carol)).toEqual([zed]);
    expect(await idsOf(chief)).toEqual([alpha, beta, zed]);

    const denied = await alice.member(beta);
    expect(denied.status).toBe(404);
    expect(denied.error?.code).toBe("not_found");
    // 读回来的必须正是要读的那一台：可见性条件和「编号等于」拼在一起，不能被 or 拆开串到别的服务器上
    // （2026-11-30 实弹：拆开时甲读乙的组认领的那台，回的是甲自己那台的 200）。
    expect(await alice.member(alpha)).toMatchObject({
      status: 200,
      body: { server: { id: alpha } },
    });
    expect(await carol.member(zed)).toMatchObject({
      status: 200,
      body: { server: { id: zed } },
    });
    expect(await chief.member(beta)).toMatchObject({
      status: 200,
      body: { server: { id: beta } },
    });
  });

  it("用户组变了，下一个请求就生效：甲被移出组，清单里不再有 alpha、按编号读 404", async () => {
    const { alice, bob, chief } = stage;
    const groupA = await seedGroup(db(), {
      name: freshName("team-a"),
      memberIds: [alice.id, bob.id],
    });
    const alpha = registeredId(await chief.register({ name: "alpha" }));
    expect(await claimStatus(groupA.id, [alpha])).toBe(200);
    expect(await idsOf(alice)).toEqual([alpha]);

    const removed = await chief.request(PEOPLE.members(groupA.id), {
      body: { userIds: [bob.id] },
      method: "PUT",
    });
    expect(removed.status).toBe(200);
    expect(await idsOf(alice)).toEqual([]);
    expect((await alice.member(alpha)).status).toBe(404);
    expect(await idsOf(bob)).toEqual([alpha]);
  });

  it("「看不看得见」换成恒假的桩（认领制下不含任何组）：被认领的那台按编号读一律 404，清单里没有；换成恒真就都看得见", async () => {
    const group = await seedGroup(db(), { name: freshName("team") });
    const claimedServer = registeredId(await stage.chief.register({ name: "claimed" }));
    expect(await claimStatus(group.id, [claimedServer])).toBe(200);

    const blind = await stageServers(database.db, {
      canSee: () => ({ kind: "claimed", groupIds: [] }),
    });
    const truthy = await stageServers(database.db, { canSee: () => ({ kind: "all" }) });
    try {
      for (const person of [blind.alice, blind.bob, blind.carol, blind.chief]) {
        expect((await person.member(claimedServer)).status).toBe(404);
      }
      expect((await blind.chief.list()).body).toEqual({ servers: [] });
      for (const person of [truthy.alice, truthy.carol]) {
        expect((await person.member(claimedServer)).status).toBe(200);
      }
    } finally {
      await blind.stop();
      await truthy.stop();
    }
  });
});

describe("用户组看得见的服务器（规格 RL-16）", () => {
  it("给一个不存在的编号得 400，整份不生效；换成子集读表只剩它；换成空集关系表也空", async () => {
    const { chief } = stage;
    const group = await seedGroup(db(), { name: freshName("team") });
    const one = registeredId(await chief.register({ name: "one" }));
    const two = registeredId(await chief.register({ name: "two" }));
    expect(await claimStatus(group.id, [one, two])).toBe(200);
    expect(await groupServerRows(db())).toHaveLength(2);

    const unknown = await chief.claim(group.id, [one, randomUUID()]);
    expect(unknown.status).toBe(400);
    expect(unknown.error?.code).toBe("invalid_request");
    expect((await groupServerRows(db())).map((row) => row.server_id).sort()).toEqual(
      [one, two].sort(),
    );

    expect(await claimStatus(group.id, [two])).toBe(200);
    expect(await groupServerRows(db())).toEqual([{ server_id: two, group_id: group.id }]);
    expect(await claimStatus(group.id, [])).toBe(200);
    expect(await groupServerRows(db())).toEqual([]);
  });

  it("[甲, 乙] 换成 [乙, 甲] 得 200，事件数不变，关系表不变；变了发一条事件记全量的 from 和 to", async () => {
    const { chief } = stage;
    const group = await seedGroup(db(), { name: freshName("team") });
    const one = registeredId(await chief.register({ name: "one" }));
    const two = registeredId(await chief.register({ name: "two" }));
    const eventsBefore = await eventCount(db());
    const first = await chief.claim(group.id, [two, one], "req-claim-1");
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ serverIds: [two, one] });
    expect(await eventCount(db())).toBe(eventsBefore + 1);
    expect(
      await groupServerRows(db()).then((rows) => rows.map((row) => row.server_id).sort()),
    ).toEqual([one, two].sort());

    const rowsBefore = await groupServerRows(db());
    const swapped = await chief.claim(group.id, [one, two]);
    expect(swapped.status).toBe(200);
    // 回的是存下来的次序（按编号排），不是请求里的次序。
    expect(swapped.body).toEqual({ serverIds: [one, two].sort() });
    expect(await eventCount(db())).toBe(eventsBefore + 1);
    expect(await groupServerRows(db())).toEqual(rowsBefore);

    const subset = await chief.claim(group.id, [one], "req-claim-2");
    expect(subset.status).toBe(200);
    const events = await serversEvents(db(), "servers.visibility.changed", group.id);
    expect(events).toHaveLength(2);
    expect(events[0]?.payload).toEqual({
      groupId: group.id,
      actorId: chief.id,
      changes: { serverIds: { from: [], to: [two, one] } },
    });
    expect(events[0]?.trace_id).toBe("req-claim-1");
    expect(events[1]?.payload).toEqual({
      groupId: group.id,
      actorId: chief.id,
      changes: { serverIds: { from: [one, two].sort(), to: [one] } },
    });
    // 读回来也一致
    expect((await chief.groupServers(group.id)).body).toEqual({ serverIds: [one] });
  });

  it("删组后关系表的行随约束没，不发 servers.visibility.changed；组不在时读、写都 404，什么都不写", async () => {
    const { chief } = stage;
    const group = await seedGroup(db(), { name: freshName("team") });
    const one = registeredId(await chief.register({ name: "one" }));
    expect(await claimStatus(group.id, [one])).toBe(200);
    const visibilityBefore = (await serversEvents(db(), "servers.visibility.changed")).length;

    const deleted = await chief.request(PEOPLE.group(group.id), { method: "DELETE" });
    expect(deleted.status).toBe(200);
    expect(await groupServerRows(db())).toEqual([]);
    expect((await serversEvents(db(), "servers.visibility.changed")).length).toBe(visibilityBefore);
    // 没人认领了：人人看得见。
    expect(await idsOf(stage.carol)).toEqual([one]);

    const missing = randomUUID();
    const read = await chief.groupServers(missing);
    expect(read.status).toBe(404);
    expect(read.error?.code).toBe("not_found");
    const eventsBefore = await eventCount(db());
    const write = await chief.claim(missing, [one]);
    expect(write.status).toBe(404);
    expect(await eventCount(db())).toBe(eventsBefore);
    expect(await groupServerRows(db())).toEqual([]);
  });

  it("「组在不在」换成恒假的桩：在的组读和整体替换都 404；换成恒真就照常", async () => {
    const group = await seedGroup(db(), { name: freshName("team") });
    const one = registeredId(await stage.chief.register({ name: "one" }));
    const blind = await stageServers(database.db, { groupExists: async () => false });
    const truthy = await stageServers(database.db, { groupExists: async () => true });
    try {
      expect((await blind.chief.groupServers(group.id)).status).toBe(404);
      const blocked = await blind.chief.claim(group.id, [one]);
      expect(blocked.status).toBe(404);
      expect(await groupServerRows(database.db)).toEqual([]);
      expect((await truthy.chief.claim(group.id, [one])).status).toBe(200);
      expect(await groupServerRows(database.db)).toEqual([{ server_id: one, group_id: group.id }]);
    } finally {
      await blind.stop();
      await truthy.stop();
    }
  });
});
