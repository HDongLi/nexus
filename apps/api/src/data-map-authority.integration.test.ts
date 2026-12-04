import type { ProjectDataShape } from "@nexus/data-map";
import type { DatabaseHandle, Db } from "@nexus/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bindingIdOf, bindingRow } from "./testing/deploy-tables.ts";
import { declaration, type DeployStage, stageDeploy } from "./testing/deploy-stage.ts";
import { fresh, ownHost } from "./testing/deploy-flow.ts";
import {
  TWO_PATHS,
  dataDeclaration,
  dataMapEventCount,
  locationOf,
  measureRound,
  projectOf,
  readMap,
} from "./testing/data-map-stage.ts";
import { createTestDatabase, dumpWarnings, type Reply } from "./testing/kit.ts";

/**
 * 权威库怎么推、推不出来怎么说、随绑定变（规格 DM-20 到 DM-22）。推导不落库、不发事件，每次读的时候算：
 * 算数的只有发成过的启用绑定，多条取最近一次发成的（回退也是一次发成）。时刻靠拨表分开先后。
 */

let database: DatabaseHandle;
let stage: DeployStage;
const db = (): Db => database.db;

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageDeploy(database.db);
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

interface Bound {
  projectId: string;
  serverA: string;
  serverB: string;
  nameA: string;
  nameB: string;
}

/** 一个带声明的工程、管理员登记的两台服务器（自己的主机名），还没绑。 */
async function projectWithTwoServers(prefix: string): Promise<Bound> {
  const projectId = await stage.alice.newProject(fresh(`${prefix}-proj`));
  await stage.pushFiles(projectId, {
    "nexus.deploy.json": declaration(),
    "nexus.data.json": TWO_PATHS,
    "README.md": "# hello\n",
  });
  const nameA = fresh(`${prefix}-a-srv`);
  const nameB = fresh(`${prefix}-b-srv`);
  const serverA = await stage.chief.server(nameA, { connection: ownHost(`${prefix}-a`) });
  const serverB = await stage.chief.server(nameB, { connection: ownHost(`${prefix}-b`) });
  return { projectId, serverA, serverB, nameA, nameB };
}

/** 拨一格再发：发成的时刻有先后。 */
async function releaseLater(bindingId: string): Promise<void> {
  stage.clock.tick(1000);
  releaseOk(await stage.alice.release(bindingId));
  await stage.settled();
}

const dataOf = async (projectId: string): Promise<ProjectDataShape> =>
  projectOf(await readMap(stage, stage.alice, projectId), projectId);

describe("由绑定推（规格 DM-20、DM-21）", () => {
  it("绑一台、没发：none；再绑一台、都没发：none、两处都不是权威库；发成第一台：single 是它；后发成第二台：换成后发的那台；把后发的那条停用：换回第一台，停用的那一处照常量", async () => {
    const bound = await projectWithTwoServers("dm20");
    const { projectId } = bound;
    // 没有绑定的工程：locations 是空数组、state 是 none，工程仍在清单上。
    const empty = await dataOf(projectId);
    expect(empty).toMatchObject({
      projectId,
      authority: { state: "none", serverId: "", serverName: "" },
    });
    expect(empty.locations).toEqual([]);

    const bindingA = bindingIdOf(await stage.chief.bind(projectId, bound.serverA));
    expect((await dataOf(projectId)).authority).toEqual({
      state: "none",
      serverId: "",
      serverName: "",
    });
    expect((await dataOf(projectId)).locations.map((location) => location.isAuthority)).toEqual([
      false,
    ]);

    const bindingB = bindingIdOf(await stage.chief.bind(projectId, bound.serverB));
    const none = await dataOf(projectId);
    expect(none.authority).toEqual({ state: "none", serverId: "", serverName: "" });
    expect(none.locations.map((location) => location.isAuthority)).toEqual([false, false]);
    expect(none.locations.map((location) => location.declaration.source)).toEqual([
      "not_deployed",
      "not_deployed",
    ]);

    await releaseLater(bindingA);
    const first = await dataOf(projectId);
    expect(first.authority).toEqual({
      state: "single",
      serverId: bound.serverA,
      serverName: bound.nameA,
    });
    expect(first.locations.map((location) => location.isAuthority)).toEqual([true, false]);
    expect(first.locations[0]?.paths).toHaveLength(2);

    await releaseLater(bindingB);
    const second = await dataOf(projectId);
    expect(second.authority).toEqual({
      state: "single",
      serverId: bound.serverB,
      serverName: bound.nameB,
    });
    // 两处的 paths 都有；后发成的那处 isAuthority 真、另一处假。
    expect(second.locations.map((location) => location.isAuthority)).toEqual([false, true]);
    expect(second.locations.every((location) => location.paths.length === 2)).toBe(true);

    expect((await stage.chief.disable(bindingB)).status).toBe(200);
    const back = await dataOf(projectId);
    expect(back.authority).toEqual({
      state: "single",
      serverId: bound.serverA,
      serverName: bound.nameA,
    });
    expect(back.locations.map((location) => location.isAuthority)).toEqual([true, false]);
    expect(back.locations[1]).toMatchObject({ enabled: false, serverId: bound.serverB });
    // 停用的那一处照常量：下一轮它的 measuredAt 跟着走。
    await measureRound(stage);
    const measured = await dataOf(projectId);
    expect(measured.locations.map((location) => location.measuredAt)).toEqual([
      stage.clock.now().toISOString(),
      stage.clock.now().toISOString(),
    ]);
    // 推导不落库、不发事件。
    expect(await dataMapEventCount(db())).toBe(0);
  }, 120_000);

  it("两条在同一时刻发成：权威库取绑定编号小的那台（DM-20 并列取小，只在理论上出现、只为结果确定）", async () => {
    const bound = await projectWithTwoServers("dm20tie");
    const bindingA = bindingIdOf(await stage.chief.bind(bound.projectId, bound.serverA));
    const bindingB = bindingIdOf(await stage.chief.bind(bound.projectId, bound.serverB));
    // 先正常发成第一条（等它收场），再把表拨回它发成的那一刻发第二条：两条的 deployed_at 逐字相同
    //（合并 T-0097 的 2026-12-04 用例——并列的挑法住在 repo 那一句的次序第二键 id ASC 里，
    // 数据工单派工与数据地图权威库共用这一把尺子；拨负数是集成测试的时钟本来就支持的事）。
    releaseOk(await stage.alice.release(bindingA));
    await stage.settled();
    const rowA = await bindingRow(db(), bindingA);
    const at = rowA?.deployed_at;
    if (typeof at !== "string" || at === "") throw new Error("第一条没有记下发成时刻");
    stage.clock.tick(new Date(at).getTime() - stage.clock.now().getTime());
    releaseOk(await stage.alice.release(bindingB));
    await stage.settled();
    // 前提的自证：两条的发成时刻确实相同。
    const rowB = await bindingRow(db(), bindingB);
    expect(rowB?.deployed_at).toBe(at);
    const winnerIsA = bindingA < bindingB;
    const data = await dataOf(bound.projectId);
    expect(data.authority).toEqual({
      state: "single",
      serverId: winnerIsA ? bound.serverA : bound.serverB,
      serverName: winnerIsA ? bound.nameA : bound.nameB,
    });
    expect(data.locations.every((location) => location.paths.length === 2)).toBe(true);
  }, 120_000);
});

describe("随绑定变（规格 DM-22）", () => {
  it("两条发成过的启用绑定，权威库是后发的那台：往先发的那台再发成一个新提交——换到它；停用它——换到另一台；移除它——只剩一处，是它", async () => {
    const bound = await projectWithTwoServers("dm22");
    const { projectId } = bound;
    const bindingA = bindingIdOf(await stage.chief.bind(projectId, bound.serverA));
    const bindingB = bindingIdOf(await stage.chief.bind(projectId, bound.serverB));
    await releaseLater(bindingA);
    await releaseLater(bindingB);
    expect((await dataOf(projectId)).authority.serverId).toBe(bound.serverB);

    await stage.pushFiles(projectId, { "README.md": "# 新提交\n" });
    await releaseLater(bindingA);
    expect((await dataOf(projectId)).authority).toEqual({
      state: "single",
      serverId: bound.serverA,
      serverName: bound.nameA,
    });

    expect((await stage.chief.disable(bindingA)).status).toBe(200);
    expect((await dataOf(projectId)).authority.serverId).toBe(bound.serverB);
    expect((await stage.chief.enable(bindingA)).status).toBe(200);
    expect((await stage.chief.remove(bindingA)).status).toBe(200);
    const left = await dataOf(projectId);
    expect(left.locations.map((location) => location.bindingId)).toEqual([bindingB]);
    expect(left.locations[0]?.isAuthority).toBe(true);
    expect(left.authority).toEqual({
      state: "single",
      serverId: bound.serverB,
      serverName: bound.nameB,
    });
    expect(await dataMapEventCount(db())).toBe(0);
  }, 120_000);

  it("只有一条发成过的绑定时回退成功：权威库不变，声明换成回退那一版", async () => {
    const projectId = await stage.alice.newProject(fresh("dm22-one-proj"));
    const v1 = await stage.pushFiles(projectId, {
      "nexus.deploy.json": declaration(),
      "nexus.data.json": TWO_PATHS,
      "README.md": "# v1\n",
    });
    const serverId = await stage.chief.server(fresh("dm22-one-srv"), {
      connection: ownHost("dm22-one"),
    });
    const bindingId = bindingIdOf(await stage.chief.bind(projectId, serverId));
    await releaseLater(bindingId);
    const v2 = await stage.pushFiles(projectId, {
      "nexus.data.json": dataDeclaration([
        ["data/app.db", "file"],
        ["files/pdfs", "dir"],
        ["extra.json", "file"],
      ]),
    });
    await releaseLater(bindingId);
    expect(locationOf(await dataOf(projectId), bindingId).declaration.commit).toBe(v2);

    releaseOk(await stage.alice.rollback(bindingId));
    await stage.settled();
    const rolled = await dataOf(projectId);
    expect(rolled.authority).toMatchObject({ state: "single", serverId });
    expect(rolled.locations.map((location) => location.isAuthority)).toEqual([true]);
    const location = locationOf(rolled, bindingId);
    expect(location.declaration).toMatchObject({ source: "deployed", commit: v1 });
    expect(location.paths.map((path) => path.path)).toEqual(["data/app.db", "files/pdfs"]);
  }, 120_000);

  it("两条发成过、对不是权威库的那条回退成功：回退也是一次发成——权威库换成回退的那条，声明是回退那一版", async () => {
    const bound = await projectWithTwoServers("dm22-rb");
    const { projectId } = bound;
    const bindingA = bindingIdOf(await stage.chief.bind(projectId, bound.serverA));
    const bindingB = bindingIdOf(await stage.chief.bind(projectId, bound.serverB));
    await releaseLater(bindingA);
    const a2 = await stage.pushFiles(projectId, {
      "nexus.data.json": dataDeclaration([
        ["data/app.db", "file"],
        ["files/pdfs", "dir"],
        ["extra.json", "file"],
      ]),
    });
    await releaseLater(bindingA);
    await releaseLater(bindingB);
    expect((await dataOf(projectId)).authority.serverId).toBe(bound.serverB);
    expect(locationOf(await dataOf(projectId), bindingA).declaration.commit).toBe(a2);

    // 回退发生在 B 发成之后（拨一格分开时刻；同一毫秒的话按规格取绑定编号小的）。
    stage.clock.tick(1000);
    releaseOk(await stage.alice.rollback(bindingA));
    await stage.settled();
    const after = await dataOf(projectId);
    expect(after.authority).toEqual({
      state: "single",
      serverId: bound.serverA,
      serverName: bound.nameA,
    });
    expect(after.locations.map((location) => location.isAuthority)).toEqual([true, false]);
    expect(locationOf(after, bindingA).declaration.commit).not.toBe(a2);
    expect(locationOf(after, bindingA).paths.map((path) => path.path)).toEqual([
      "data/app.db",
      "files/pdfs",
    ]);
    expect(locationOf(after, bindingB).declaration.commit).not.toBe("");
    expect(await dataMapEventCount(db())).toBe(0);
  }, 120_000);
});

function releaseOk(reply: Reply): void {
  if (reply.status !== 202) {
    throw new Error(
      `发起没有回 202：${String(reply.status)} ${JSON.stringify(reply.body)}\n${dumpWarnings(stage.app)}`,
    );
  }
}
