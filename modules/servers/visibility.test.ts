import { describe, expect, it } from "vitest";
import { VISIBILITY_CHANGED } from "./events.ts";
import { createHarness, registered } from "./testing/fake-repo.ts";

/**
 * 一个组看得见的服务器（规格 RL-16；设计 06a「用例」的两条）：不碰数据库。
 * 「组在不在」换成恒假的桩，两条组的路由都 404（规格 RL-08 的验收）。
 */

const U = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const GROUP = U(20);
const OTHER_GROUP = U(21);

describe("一个组看得见的服务器（规格 RL-16）", () => {
  it("读：组不在回 not_found；在就回编号的集合，按编号排", async () => {
    const h = createHarness();
    const a = await registered(h);
    const b = await registered(h);
    h.groups.add(GROUP);
    expect(await h.module.service.listGroupServers(OTHER_GROUP)).toEqual({ kind: "not_found" });
    const set = await h.module.service.setGroupServers(U(1), GROUP, [b.id, a.id]);
    expect(set.kind).toBe("ok");
    expect(await h.module.service.listGroupServers(GROUP)).toEqual({
      kind: "ok",
      serverIds: [a.id, b.id].sort(),
    });
  });

  it("整体替换：变了删再插，一条事件记全量的 from 和 to，带操作者和请求号", async () => {
    const h = createHarness();
    const a = await registered(h);
    const b = await registered(h);
    h.groups.add(GROUP);
    const result = await h.module.service.setGroupServers(U(1), GROUP, [b.id, a.id], "trace-1");
    expect(result).toEqual({ kind: "ok", serverIds: [b.id, a.id] });
    expect(h.repo.claims.map((claim) => `${claim.serverId}:${claim.groupId}`).sort()).toEqual(
      [`${a.id}:${GROUP}`, `${b.id}:${GROUP}`].sort(),
    );
    expect(h.events.at(-1)).toEqual({
      type: VISIBILITY_CHANGED,
      source: "servers",
      subject: GROUP,
      payload: {
        groupId: GROUP,
        actorId: U(1),
        changes: { serverIds: { from: [], to: [b.id, a.id] } },
      },
      traceId: "trace-1",
      occurredAt: expect.any(String),
    });
  });

  it("换完和原来一样（不看顺序）：回 no_change 和存下来的次序，不写不发", async () => {
    const h = createHarness();
    const a = await registered(h);
    const b = await registered(h);
    h.groups.add(GROUP);
    await h.module.service.setGroupServers(U(1), GROUP, [a.id, b.id]);
    const events = h.events.length;
    const swapped = await h.module.service.setGroupServers(U(1), GROUP, [b.id, a.id]);
    expect(swapped).toEqual({ kind: "no_change", serverIds: [a.id, b.id].sort() });
    expect(h.repo.writes.replaceServersForGroup).toBe(1);
    expect(h.events).toHaveLength(events);
  });

  it("换成子集：读表只剩它；换成空集也行", async () => {
    const h = createHarness();
    const a = await registered(h);
    const b = await registered(h);
    h.groups.add(GROUP);
    await h.module.service.setGroupServers(U(1), GROUP, [a.id, b.id]);
    await h.module.service.setGroupServers(U(1), GROUP, [a.id]);
    expect(h.repo.claims).toEqual([{ serverId: a.id, groupId: GROUP }]);
    expect(h.events.at(-1)?.payload).toMatchObject({
      changes: { serverIds: { from: [a.id, b.id].sort(), to: [a.id] } },
    });
    expect(await h.module.service.setGroupServers(U(1), GROUP, [])).toEqual({
      kind: "ok",
      serverIds: [],
    });
    expect(h.repo.claims).toEqual([]);
  });

  it("编号里有不存在的服务器：unknown_server，整份不生效", async () => {
    const h = createHarness();
    const a = await registered(h);
    h.groups.add(GROUP);
    const result = await h.module.service.setGroupServers(U(1), GROUP, [a.id, U(99)]);
    expect(result).toEqual({ kind: "unknown_server" });
    expect(h.repo.writes.replaceServersForGroup).toBe(0);
    expect(h.repo.claims).toEqual([]);
  });

  it("组不在：not_found，不写不发", async () => {
    const h = createHarness();
    const a = await registered(h);
    expect(await h.module.service.setGroupServers(U(1), GROUP, [a.id])).toEqual({
      kind: "not_found",
    });
    expect(h.repo.writes.replaceServersForGroup).toBe(0);
  });

  it("「组在不在」换成恒假的桩：在的组也回 not_found；换成恒真就照常", async () => {
    const h = createHarness({ groupExists: async () => false });
    const a = await registered(h);
    h.groups.add(GROUP);
    expect(await h.module.service.listGroupServers(GROUP)).toEqual({ kind: "not_found" });
    expect(await h.module.service.setGroupServers(U(1), GROUP, [a.id])).toEqual({
      kind: "not_found",
    });
    const truthy = createHarness({ groupExists: async () => true });
    const b = await registered(truthy);
    expect(await truthy.module.service.setGroupServers(U(1), U(77), [b.id])).toMatchObject({
      kind: "ok",
    });
  });
});
