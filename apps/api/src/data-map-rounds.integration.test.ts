import { MEASURE_SCRIPT } from "@nexus/data-map";
import type { DatabaseHandle, Db } from "@nexus/db";
import { createGitRunner, type GitRunner } from "@nexus/projects";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bindingIdOf } from "./testing/deploy-tables.ts";
import { APP_ROOT, declaration, type DeployStage, stageDeploy } from "./testing/deploy-stage.ts";
import { fresh } from "./testing/deploy-flow.ts";
import {
  TWO_PATHS,
  deployed,
  foreignCounts,
  locationOf,
  measureRound,
  projectOf,
  readMap,
} from "./testing/data-map-stage.ts";
import { createTestDatabase, dumpWarnings, type Reply } from "./testing/kit.ts";

/**
 * 测量一轮怎么跑、只读别人、读接口只读库（规格 DM-31、DM-07、DM-30、DM-43；设计 13「两个定时轮」「一台服务器的步骤」）。
 * 每条路径长什么样、连不上怎么说在 data-map-measure 里（单文件不超 400 行拆开的）。
 * 执行器是数据服务器套假执行器，时钟和定时器是假的；等条件用 whenIdle 加拨表，不睡固定时长。
 */

let database: DatabaseHandle;
let stage: DeployStage;
const db = (): Db => database.db;
const measureCalls = (host: string): number =>
  stage.dataFake.calls.filter((call) => call.script === "measure" && call.host === host).length;

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageDeploy(database.db);
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

describe("测量一轮（规格 DM-31、DM-07、DM-30）", () => {
  it("一台服务器上三条绑定（停用、没发过、在役）：一轮里数据服务器的调用数加一；停用的照量、没发过的不量、在役的 measuredAt 更新", async () => {
    const live = await deployed(stage, "dm31");
    const offProject = await stage.alice.newProject(fresh("dm31-off-proj"));
    await stage.pushFiles(offProject, {
      "nexus.deploy.json": declaration(),
      "nexus.data.json": TWO_PATHS,
    });
    const offId = bindingIdOf(await stage.chief.bind(offProject, live.serverId));
    const neverProject = await stage.alice.newProject(fresh("dm31-never-proj"));
    const neverId = bindingIdOf(await stage.chief.bind(neverProject, live.serverId));
    releaseOk(await stage.alice.release(offId));
    await stage.chief.disable(offId);
    await stage.settled();

    const before = measureCalls(live.host.host);
    stage.clock.tick(60_000);
    await measureRound(stage);
    expect(measureCalls(live.host.host), "一台服务器至多开一次执行器").toBe(before + 1);
    const at = stage.clock.now().toISOString();
    const active = locationOf(
      projectOf(await readMap(stage, stage.alice, live.projectId), live.projectId),
      live.bindingId,
    );
    expect(active).toMatchObject({ measuredAt: at, problem: "" });
    const off = locationOf(
      projectOf(await readMap(stage, stage.alice, offProject), offProject),
      offId,
    );
    expect(off, "停用的照量").toMatchObject({ enabled: false, problem: "", measuredAt: at });
    const never = locationOf(
      projectOf(await readMap(stage, stage.alice, neverProject), neverProject),
      neverId,
    );
    expect(never, "没发过的不量").toMatchObject({
      measuredAt: "",
      problem: "",
      declaration: { source: "not_deployed", commit: "", paths: [] },
    });
  }, 60_000);

  it("量一轮、审计一轮、读清单、点刷新之后：绑定表、服务器表、事件表的行数不变；数据地图只发自己的两支脚本、不传文件", async () => {
    await deployed(stage, "dm07");
    const counts = await foreignCounts(db());
    const baseBefore = stage.base.calls.length;
    const uploadsBefore = stage.base.uploads.length;
    const callsBefore = stage.dataFake.calls.length;
    await measureRound(stage);
    await stage.app.dataMap.audit.runRound();
    await stage.app.dataMap.service.whenIdle();
    await readMap(stage, stage.alice);
    expect((await stage.alice.request("/api/v1/data-map/refresh", { method: "POST" })).status).toBe(
      202,
    );
    await stage.app.dataMap.service.whenIdle();
    expect(await foreignCounts(db())).toEqual(counts);
    // 一轮按服务器分组，之前几条用例留下的服务器也要问一遍：只数种类，不数条数（测量、审计、再测量一轮）。
    const kinds = new Set(stage.dataFake.calls.slice(callsBefore).map((call) => call.script));
    expect([...kinds].sort()).toEqual(["audit", "measure"]);
    expect(stage.dataFake.calls.slice(callsBefore).length).toBeGreaterThan(0);
    // 两支脚本认出来就归数据服务器演，不往下传：底下的假执行器一条没多收、一个文件没多传。
    expect(stage.base.calls.length).toBe(baseBefore);
    expect(stage.base.uploads.length).toBe(uploadsBefore);
  }, 60_000);

  it("量文件的命令：参数是数据根目录、条数、每条两个（类别、相对路径）；脚本原文里不拼这些值，服务器上的路径只出现在参数里", async () => {
    const spot = await deployed(stage, "dm30-args");
    const call = [...stage.dataFake.calls]
      .reverse()
      .find((entry) => entry.script === "measure" && entry.host === spot.host.host);
    if (call === undefined) throw new Error("数据服务器没有收到量文件的命令");
    expect(call.args).toEqual([
      `${APP_ROOT}/${spot.projectId}/data`,
      "2",
      "file",
      "data/app.db",
      "dir",
      "files/pdfs",
    ]);
    for (const value of ["app.db", "pdfs", spot.projectId, APP_ROOT])
      expect(MEASURE_SCRIPT).not.toContain(value);
  }, 60_000);

  it("读地图不跑 git、不碰执行器（规格 DM-30）", async () => {
    // 现场装应用时给一支会数的 git（工程模块、发布模块、数据地图共用它）：发成之后数一次，再读三次地图。
    const counter = countingGit();
    const local = await stageDeploy(db(), {
      dataDir: join(stage.dataDir, "dm30-read"),
      projectsRoot: stage.projectsRoot,
      git: counter.runner,
    });
    try {
      const placed = await deployed(local, "dm30-place");
      const runsBefore = counter.count();
      const callsBefore = local.dataFake.calls.length;
      const baseBefore = local.base.calls.length;
      await readMap(local, local.alice);
      await readMap(local, local.alice, placed.projectId);
      // 一个工程也看不见的账号：没给 projectId 是 200 加空的 projects（不是「没有这个工程」）；给了就是 404。
      const stranger = await readMap(local, local.bob);
      expect(stranger.projects).toEqual([]);
      expect(Object.keys(stranger).sort()).toEqual(["generatedAt", "projects"]);
      expect(
        (await local.bob.request(`/api/v1/data-map?projectId=${placed.projectId}`)).status,
      ).toBe(404);
      expect(counter.count(), "读接口不跑 git").toBe(runsBefore);
      expect(local.dataFake.calls.length, "读接口不碰数据服务器").toBe(callsBefore);
      // 底下的执行器一条也没多收：读路径不往任何服务器发命令（规格 DM-30、DM-43）。
      expect(local.base.calls.length, "读接口不碰执行器").toBe(baseBefore);
    } finally {
      await local.stop();
    }
  }, 60_000);
});

function releaseOk(reply: Reply): void {
  if (reply.status !== 202) {
    throw new Error(
      `发起没有回 202：${String(reply.status)} ${JSON.stringify(reply.body)}\n${dumpWarnings(stage.app)}`,
    );
  }
}

function countingGit(): { runner: GitRunner; count(): number } {
  const real = createGitRunner();
  let runs = 0;
  return {
    runner: {
      async run(args, cwd) {
        runs += 1;
        return real.run(args, cwd);
      },
    },
    count: () => runs,
  };
}
