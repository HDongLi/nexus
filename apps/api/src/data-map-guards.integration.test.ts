import type { DatabaseHandle, Db } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bindingIdOf } from "./testing/deploy-tables.ts";
import {
  DATA_MAP,
  TWO_PATHS,
  dataMapEventCount,
  deployed,
  projectOf,
  readMap,
} from "./testing/data-map-stage.ts";
import { declaration, type DeployStage, stageDeploy } from "./testing/deploy-stage.ts";
import { fresh, ownHost } from "./testing/deploy-flow.ts";
import { call, createTestDatabase, dumpWarnings, type Reply } from "./testing/kit.ts";
import { seedGroup } from "./testing/people.ts";

/**
 * 数据地图的守门（规格 DM-01 到 DM-06）：两条路由、形状不合、旧路径、没有免鉴权的入口、看不看得见只问别的模块的公开判定、
 * 不发事件、响应里不出服务器上的路径和连接档案。
 */

function releaseOk(reply: Reply): void {
  if (reply.status !== 202) {
    throw new Error(
      `发起没有回 202：${String(reply.status)} ${JSON.stringify(reply.body)}\n${dumpWarnings(stage.app)}`,
    );
  }
}

let database: DatabaseHandle;
let stage: DeployStage;
const db = (): Db => database.db;

/** 一条回应的正文去掉请求号（看不见和不存在的要逐字比，规格 DM-05）。 */
const stripped = (reply: Reply): string =>
  JSON.stringify(reply.body).replace(/"requestId":"[^"]*"/, '""');

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageDeploy(database.db);
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

describe("两条路由（规格 DM-01）", () => {
  it("不带账号会话打两条路由一律 401 auth_required；带回环地址、旧的时间戳和签名、旧的钩子令牌也一样；数据服务器没被叫到", async () => {
    const spot = await deployed(stage, "anon");
    const routes: Array<[string, string]> = [
      ["GET", DATA_MAP.root],
      ["GET", `${DATA_MAP.root}?projectId=${spot.projectId}`],
      ["POST", DATA_MAP.refresh],
    ];
    const headers = {
      "x-forwarded-for": "127.0.0.1",
      "x-nexus-token": "legacy-hook-token",
      "x-nexus-timestamp": "1761500000",
      "x-nexus-signature": "deadbeef",
    };
    const callsBefore = stage.dataFake.calls.length;
    for (const [method, path] of routes) {
      const reply = await call(stage.app.app, path, { method, headers });
      expect(reply.status, `${method} ${path}`).toBe(401);
      expect(reply.error?.code, `${method} ${path}`).toBe("auth_required");
    }
    expect(stage.dataFake.calls.length).toBe(callsBefore);
  }, 60_000);

  it("没有第三条操作：按编号单独取、写声明、量某一条、别的动词都不在；/api/v1/data-map 下只有那两条", async () => {
    const { alice } = stage;
    const spot = await deployed(stage, "no-third");
    const cases: Array<[string, string]> = [
      ["GET", `${DATA_MAP.root}/${spot.projectId}`],
      ["POST", `${DATA_MAP.root}/${spot.projectId}/declaration`],
      ["POST", `${DATA_MAP.root}/${spot.projectId}/measure`],
      ["GET", DATA_MAP.refresh],
      ["POST", DATA_MAP.root],
      ["PUT", DATA_MAP.root],
      ["PATCH", DATA_MAP.root],
      ["DELETE", DATA_MAP.root],
    ];
    const callsBefore = stage.dataFake.calls.length;
    for (const [method, path] of cases) {
      const reply = await alice.request(path, { method });
      expect([404, 405], `${method} ${path}`).toContain(reply.status);
      expect(reply.status, `${method} ${path}`).not.toBe(200);
    }
    expect(stage.dataFake.calls.length, "哪条都没碰到数据服务器").toBe(callsBefore);
  }, 60_000);
});

describe("形状不合（规格 DM-02）", () => {
  it("查询串与表不符：projectId 不是 UUID、空串、表里没有的键，各回 400 invalid_request；库和数据服务器都没动", async () => {
    const { alice, chief } = stage;
    const cases = [
      "?projectId=abc",
      "?projectId=",
      "?foo=1",
      "?projectId=00000000-0000-4000-8000-0000000000000",
      "?projectId=abc&foo=1",
    ];
    const rowsBefore = await stage.chief.listBindings();
    const callsBefore = stage.dataFake.calls.length;
    for (const query of cases) {
      for (const person of [alice, chief]) {
        const reply = await person.request(`${DATA_MAP.root}${query}`);
        expect(reply.status, `GET ${DATA_MAP.root}${query}`).toBe(400);
        expect(reply.error?.code, `GET ${DATA_MAP.root}${query}`).toBe("invalid_request");
      }
    }
    expect((await stage.chief.listBindings()).body).toEqual(rowsBefore.body);
    expect(stage.dataFake.calls.length).toBe(callsBefore);
    // 合式的 UUID 查询串是另一回事：不存在是 404，不是 400。
    expect((await alice.request(`${DATA_MAP.root}?projectId=${randomUUID()}`)).status).toBe(404);
  }, 60_000);
});

describe("旧路径不保留（规格 DM-03）", () => {
  it("五个旧路径，读和写各回 404 not_found；数据服务器没被叫到", async () => {
    const { chief } = stage;
    const paths = [
      "/api/platform/data-map",
      "/api/platform/ext-audit",
      "/api/platform/app-home",
      "/api/data/manifest",
      "/api/projects/demo/data/manifest",
    ];
    const callsBefore = stage.dataFake.calls.length;
    for (const path of paths) {
      for (const method of ["GET", "POST"]) {
        const reply = await chief.request(path, {
          method,
          ...(method === "POST" ? { body: { project: "demo" } } : {}),
        });
        expect(reply.status, `${method} ${path}`).toBe(404);
        expect(reply.error?.code, `${method} ${path}`).toBe("not_found");
      }
    }
    expect(stage.dataFake.calls.length).toBe(callsBefore);
  }, 60_000);
});

describe("看得见的才给（规格 DM-05）", () => {
  it("甲看得见工程 P 和服务器 A、看不见 B：P 在 A、B 上各发成过；最近一次发成的是 B 上那条时甲只看到 A 那一处、authority 是 single 而两个键空；最近一次是 A 时 authority 是 A；乙看不见 P：清单里没有、按编号 404 且与不存在的编号逐字相等；管理员两处都看得到", async () => {
    const { alice, carol, chief } = stage;
    // 乙（bob）的组认领服务器 B：甲（alice）和丙都不在那个组里，看不见 B。
    const group = await seedGroup(db(), { name: fresh("team-b"), memberIds: [stage.bob.id] });
    const nameA = fresh("dm05-a-srv");
    const nameB = fresh("dm05-b-srv");
    const projectId = await stage.alice.newProject(fresh("dm05-proj"));
    await stage.pushFiles(projectId, {
      "nexus.deploy.json": declaration(),
      "nexus.data.json": TWO_PATHS,
      "README.md": "# hello\n",
    });
    const hostA = ownHost("dm05-a");
    const hostB = ownHost("dm05-b");
    const serverA = await stage.chief.server(nameA, { connection: hostA });
    const serverB = await stage.chief.server(nameB, { connection: hostB });
    const bindingA = bindingIdOf(await stage.chief.bind(projectId, serverA));
    const bindingB = bindingIdOf(await stage.chief.bind(projectId, serverB));
    releaseOk(await stage.alice.release(bindingA));
    await stage.settled();
    stage.clock.tick(1000);
    releaseOk(await stage.alice.release(bindingB));
    await stage.settled();
    const claim = await chief.request(`/api/v1/groups/${group.id}/servers`, {
      method: "PUT",
      body: { serverIds: [serverB] },
    });
    expect(claim.status).toBe(200);

    // 甲：只有 A 那一处；权威库推出来是 B 上那条（后发成），他看不见那台——state 仍是 single，两个键是空串。
    const mine = projectOf(await readMap(stage, alice, projectId), projectId);
    expect(mine.locations.map((location) => location.bindingId)).toEqual([bindingA]);
    expect(mine.locations[0]).toMatchObject({
      serverId: serverA,
      serverName: nameA,
      isAuthority: false,
    });
    expect(mine.authority).toEqual({ state: "single", serverId: "", serverName: "" });
    // 整份清单里也只有看得见的工程：短名、显示名照工程模块的清单。
    const all = await readMap(stage, alice);
    expect(all.projects.some((project) => project.projectId === projectId)).toBe(true);
    expect(mine).toMatchObject({ slug: expect.any(String), displayName: expect.any(String) });

    // 往 A 上再发成一个新提交：最近一次发成的换成 A——甲看得见它，authority 就是 A。
    stage.clock.tick(1000);
    await stage.pushFiles(projectId, { "README.md": "# again\n" });
    releaseOk(await stage.alice.release(bindingA));
    await stage.settled();
    const mineLater = projectOf(await readMap(stage, alice, projectId), projectId);
    expect(mineLater.authority).toEqual({ state: "single", serverId: serverA, serverName: nameA });
    expect(mineLater.locations.map((location) => location.isAuthority)).toEqual([true]);

    // 丙看不见 P：清单里没有；按编号取 404，回应去掉请求号后与取不存在的编号逐字相等。
    const theirs = await readMap(stage, carol);
    expect(theirs.projects.some((project) => project.projectId === projectId)).toBe(false);
    const hidden = await carol.request(`${DATA_MAP.root}?projectId=${projectId}`);
    const missing = await carol.request(`${DATA_MAP.root}?projectId=${randomUUID()}`);
    expect(hidden.status).toBe(404);
    expect(hidden.error?.code).toBe("not_found");
    expect(stripped(hidden)).toBe(stripped(missing));

    // 管理员两处都看得到，权威库是 A。
    const admins = projectOf(await readMap(stage, chief, projectId), projectId);
    expect(admins.locations.map((location) => location.bindingId).sort()).toEqual(
      [bindingA, bindingB].sort(),
    );
    expect(admins.locations.map((location) => location.isAuthority).sort()).toEqual([false, true]);
    expect(admins.authority).toEqual({ state: "single", serverId: serverA, serverName: nameA });

    // 乙看得见 B 这台服务器、看不见工程 P：清单里没有 P（两样都看得见才有那一处）。
    const bobs = await readMap(stage, stage.bob);
    expect(bobs.projects.some((project) => project.projectId === projectId)).toBe(false);

    // 响应里没有服务器上的路径、连接档案里的主机名（规格 DM-06 的集成那一半在 data-map-events；这里顺带钉一眼）。
    const text = JSON.stringify(admins);
    for (const secret of ["/srv/", ".example", "deploy@"]) expect(text).not.toContain(secret);
  }, 120_000);

  it("看不见服务器的那个人：他的清单里那一处的任何数都不计——把 A 也认领给乙的组，甲的清单里 P 一处都不剩、authority 的两个键是空串", async () => {
    const { alice } = stage;
    const group = await seedGroup(db(), { name: fresh("team-all"), memberIds: [stage.bob.id] });
    const name = fresh("dm05-both-srv");
    const projectId = await stage.alice.newProject(fresh("dm05-both-proj"));
    await stage.pushFiles(projectId, {
      "nexus.deploy.json": declaration(),
      "nexus.data.json": TWO_PATHS,
    });
    const serverId = await stage.chief.server(name, { connection: ownHost("dm05-both") });
    const bindingId = bindingIdOf(await stage.chief.bind(projectId, serverId));
    releaseOk(await stage.alice.release(bindingId));
    await stage.settled();
    expect(projectOf(await readMap(stage, alice, projectId), projectId).locations).toHaveLength(1);
    expect(
      (
        await stage.chief.request(`/api/v1/groups/${group.id}/servers`, {
          method: "PUT",
          body: { serverIds: [serverId] },
        })
      ).status,
    ).toBe(200);
    const mine = projectOf(await readMap(stage, alice, projectId), projectId);
    expect(mine.locations).toEqual([]);
    expect(mine.authority).toEqual({ state: "single", serverId: "", serverName: "" });
  }, 60_000);
});

describe("不发事件（规格 DM-04）", () => {
  it("量一轮、点一次「让下一轮立刻开始」、绑定的增、停用、恢复、移除各做一遍：事件表里没有一行 source 是数据地图的", async () => {
    const spot = await deployed(stage, "dm04");
    const before = await dataMapEventCount(db());
    stage.clock.tick(60_000);
    await stage.app.dataMap.measure.runRound();
    await stage.app.dataMap.audit.runRound();
    await stage.app.dataMap.service.whenIdle();
    expect((await stage.alice.request(DATA_MAP.refresh, { method: "POST" })).status).toBe(202);
    await stage.app.dataMap.service.whenIdle();
    expect((await stage.chief.disable(spot.bindingId)).status).toBe(200);
    expect((await stage.chief.enable(spot.bindingId)).status).toBe(200);
    const extra = await deployed(stage, "dm04-extra");
    expect((await stage.chief.remove(extra.bindingId)).status).toBe(200);
    expect(await dataMapEventCount(db())).toBe(before);
    expect(await dataMapEventCount(db())).toBe(0);
  }, 60_000);
});
