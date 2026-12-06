import type { DatabaseHandle, Db } from "@nexus/db";
import type { Executor } from "@nexus/servers";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bindingIdOf } from "./testing/deploy-tables.ts";
import {
  declaration,
  type DeployStage,
  type DeployStageOptions,
  stageDeploy,
} from "./testing/deploy-stage.ts";
import { fresh, ownHost } from "./testing/deploy-flow.ts";
import {
  TWO_PATHS,
  dataDeclaration,
  dataMapEventCount,
  deployed,
  locationCount,
  locationOf,
  locationRows,
  projectOf,
  readMap,
  roundStartedAt,
} from "./testing/data-map-stage.ts";
import { createTestDatabase } from "./testing/kit.ts";
import { waitFor } from "./testing/servers-stage.ts";

/**
 * 两个定时轮、点「重新量」、结果跟着绑定留（规格 DM-31、DM-36、DM-37；设计 13「两个定时轮」）。
 * 发成那一刻的回调、量到一半关停在 data-map-callback 里（单文件不超 400 行拆开的）。
 * 定时器是接在应用的时钟上的假队列：拨表、放掉到点的，不睡固定时长。
 * 「队列里有什么」要数得清，所以每个用例一个自己的库，别人的绑定不混进来。
 */

interface Own {
  db: Db;
  stage: DeployStage;
  /** 收掉应用、删临时目录、关库。 */
  close(): Promise<void>;
  /** 只关库（用例自己收应用、自己删目录的时候用）。 */
  closeDatabase(): Promise<void>;
}

async function ownStage(options: DeployStageOptions = {}): Promise<Own> {
  const database: DatabaseHandle = await createTestDatabase();
  const stage = await stageDeploy(database.db, options);
  return {
    db: database.db,
    stage,
    async close() {
      await stage.close();
      await database.close();
    },
    closeDatabase: () => database.close(),
  };
}

const callsOn = (stage: DeployStage, script: "measure" | "audit", host: string): number =>
  stage.dataFake.calls.filter((call) => call.script === script && call.host === host).length;

/** 拨表、把到点的定时器放掉，等各模块的在途都收场。 */
async function fire(stage: DeployStage, ms: number): Promise<void> {
  stage.clock.tick(ms);
  stage.timers.fire();
  await stage.app.servers.keepalive.whenIdle();
  await stage.app.deploy.prober.whenIdle();
  await stage.app.deploy.runner.whenIdle();
  await stage.app.dataMap.service.whenIdle();
}

describe("两个定时轮（规格 DM-31）", () => {
  it("没有可量的绑定：两个轮都不约、队列是空的；第一条发成：各约一只；关停之后队列里没有它们的", async () => {
    const own = await ownStage();
    try {
      const { stage } = own;
      expect(stage.app.dataMap.measure.state()).toEqual({ scheduled: false, running: false });
      expect(stage.app.dataMap.audit.state()).toEqual({ scheduled: false, running: false });
      // 没登记服务器、没有启用的绑定：别的模块也不约。
      expect(stage.timers.pendingCount()).toBe(0);

      // 只绑定、不发：还是不可量。
      const idle = await stage.alice.newProject(fresh("idle-proj"));
      await stage.pushFiles(idle, {
        "nexus.deploy.json": declaration(),
        "nexus.data.json": TWO_PATHS,
      });
      const serverId = await stage.chief.server(fresh("idle-srv"), { connection: ownHost("idle") });
      bindingIdOf(await stage.chief.bind(idle, serverId));
      expect(stage.app.dataMap.measure.state()).toEqual({ scheduled: false, running: false });
      expect(stage.app.dataMap.audit.state()).toEqual({ scheduled: false, running: false });

      const before = stage.timers.pendingCount();
      await deployed(stage, "sched", TWO_PATHS, ownHost("sched"));
      expect(stage.app.dataMap.measure.state()).toEqual({ scheduled: true, running: false });
      expect(stage.app.dataMap.audit.state()).toEqual({ scheduled: true, running: false });
      expect(stage.timers.pendingCount(), "测量、审计各多一只").toBe(before + 2);
      await stage.app.dataMap.service.shutdown();
      expect(stage.timers.pendingCount(), "关停之后数据地图的两只都不在").toBe(before);
      expect(stage.app.dataMap.measure.state()).toEqual({ scheduled: false, running: false });
      expect(stage.app.dataMap.audit.state()).toEqual({ scheduled: false, running: false });
    } finally {
      await own.close();
    }
  }, 90_000);

  it("节拍：发成那一刻量一次、查一次；之后测量每轮结束后 60 秒一次；审计另成一轮（这里调成 90 秒）、不写轮次的开始时刻、不动 measured_at", async () => {
    const own = await ownStage({ dataMap: { tuning: { auditRoundMs: 90_000 } } });
    try {
      const { stage, db } = own;
      const spot = await deployed(stage, "beat", TWO_PATHS, ownHost("beat"));
      const { host } = spot;
      const counts = (): [number, number] => [
        callsOn(stage, "measure", host.host),
        callsOn(stage, "audit", host.host),
      ];
      expect(counts(), "发成那一刻").toEqual([1, 1]);

      // 发成之后 60 秒：测量轮自己跑了一回；审计那一只还没到点。
      await fire(stage, 60_000);
      expect(counts()).toEqual([2, 1]);
      const afterMeasure = (await locationRows(db, [spot.bindingId]))[0]?.measured_at;
      expect(afterMeasure).not.toBeNull();
      // 再 30 秒（共 90 秒）：只有审计那一轮——测量的调用数不变、measured_at 不变、轮次的开始时刻还是测量那一轮的。
      const startedAt = await roundStartedAt(db);
      await fire(stage, 30_000);
      expect(counts()).toEqual([2, 2]);
      expect((await locationRows(db, [spot.bindingId]))[0]?.measured_at).toBe(afterMeasure);
      expect(await roundStartedAt(db)).toBe(startedAt);
      const audit = locationOf(
        projectOf(await readMap(stage, stage.alice, spot.projectId), spot.projectId),
        spot.bindingId,
      ).audit;
      expect(audit).toEqual({
        checkedAt: stage.clock.now().toISOString(),
        findings: [],
        reason: "",
      });
    } finally {
      await own.close();
    }
  }, 90_000);

  it("两台里一台抛了执行器报错之外的错：另一台照常更新；这一台这一轮什么都不写；日志里有这一轮的编号，响应里没有原文", async () => {
    let delegate: Executor | undefined;
    const broken: Executor = {
      get configured() {
        return true;
      },
      run: (target, command, options) =>
        target.host.endsWith("-broken.example")
          ? Promise.reject(new Error("dz-internal: not an executor error"))
          : (delegate as Executor).run(target, command, options),
      upload: () => Promise.reject(new Error("数据地图不传文件")),
      download: () => Promise.reject(new Error("数据地图不取文件")),
    };
    const own = await ownStage({ dataMap: { executor: broken } });
    try {
      const { stage, db } = own;
      delegate = stage.dataFake.executor;
      const bad = await deployed(stage, "err", TWO_PATHS, {
        user: "deploy",
        host: "err-broken.example",
        port: 22,
      });
      const good = await deployed(stage, "err-good", TWO_PATHS, ownHost("err-good"));
      stage.clock.tick(60_000);
      await stage.app.dataMap.measure.runRound();
      await stage.app.dataMap.service.whenIdle();
      const goodRow = locationOf(
        projectOf(await readMap(stage, stage.alice, good.projectId), good.projectId),
        good.bindingId,
      );
      expect(goodRow).toMatchObject({ problem: "", measuredAt: stage.clock.now().toISOString() });
      // 抛错的那一台：这一轮什么都没写——没有行，读出来是「还没有量到这一处」。
      expect(await locationRows(db, [bad.bindingId])).toEqual([]);
      const badRow = locationOf(
        projectOf(await readMap(stage, stage.alice, bad.projectId), bad.projectId),
        bad.bindingId,
      );
      expect(badRow).toMatchObject({
        measuredAt: "",
        problem: "",
        declaration: { source: "unreadable" },
      });
      const errors = stage.app.log
        .entries()
        .filter((entry) => entry.level === 50)
        .map((entry) => JSON.stringify(entry));
      expect(
        errors.some(
          (line) => line.includes("这一轮测量里这台服务器没有跑完") && line.includes("roundId"),
        ),
      ).toBe(true);
      expect(JSON.stringify(await readMap(stage, stage.alice))).not.toContain("dz-internal");
    } finally {
      await own.close();
    }
  }, 90_000);
});

describe("让下一轮立刻开始（规格 DM-36）", () => {
  it("点一次：202、测量轮立刻多跑一回（每台服务器恰多一条命令）；一轮在跑时连点两次：仍只多一回，都是 202；非管理员也 202；发成即量和刷新都不发事件", async () => {
    const own = await ownStage();
    try {
      const { stage, db } = own;
      const spot = await deployed(stage, "refresh", TWO_PATHS, ownHost("refresh"));
      const other = await deployed(stage, "refresh-2", TWO_PATHS, ownHost("refresh-2"));
      const before = stage.dataFake.calls.length;
      const eventsBefore = await dataMapEventCount(db);
      expect(
        (await stage.alice.request("/api/v1/data-map/refresh", { method: "POST" })).status,
      ).toBe(202);
      await stage.app.dataMap.service.whenIdle();
      const oneRound = stage.dataFake.calls.slice(before);
      expect(
        oneRound
          .filter((call) => call.script === "measure")
          .map((call) => call.host)
          .sort(),
      ).toEqual([spot.host.host, other.host.host].sort());
      expect(oneRound.filter((call) => call.script === "audit")).toEqual([]);

      // 让这一台的测量挂着：一轮在跑时再点三次（其中一次是非管理员）。
      stage.dataFake.script.push({ host: spot.host.host, script: "measure", outcome: "hang" });
      const at = stage.dataFake.calls.length;
      expect((await stage.bob.request("/api/v1/data-map/refresh", { method: "POST" })).status).toBe(
        202,
      );
      await waitFor(
        "挂着的那一条量文件的命令",
        () => callsOn(stage, "measure", spot.host.host) === 3,
      );
      for (let click = 0; click < 2; click += 1) {
        expect(
          (await stage.alice.request("/api/v1/data-map/refresh", { method: "POST" })).status,
        ).toBe(202);
      }
      expect(stage.app.dataMap.measure.state().running).toBe(true);
      stage.dataFake.script.pop();
      stage.dataFake.releaseHanging();
      await stage.app.dataMap.service.whenIdle();
      // 三次点击只多一回：两台服务器各恰多一条。
      expect(
        stage.dataFake.calls
          .slice(at)
          .map((call) => call.host)
          .sort(),
      ).toEqual([spot.host.host, other.host.host].sort());
      expect(await dataMapEventCount(db)).toBe(eventsBefore);
    } finally {
      await own.close();
    }
  }, 90_000);
});

describe("结果跟着绑定留（规格 DM-37）", () => {
  it("量成一轮，重建模块和应用：paths、measuredAt 与重启前相同；启动后的第一轮重量一遍；移除绑定后那一处不在、行也没了；没有可量的绑定了，两个轮都不再约", async () => {
    const own = await ownStage();
    const first = own.stage;
    let second: DeployStage | undefined;
    let firstStopped = false;
    try {
      const spot = await deployed(
        first,
        "reboot",
        dataDeclaration([["data/app.db", "file", "主库"]]),
      );
      const before = locationOf(
        projectOf(await readMap(first, first.alice, spot.projectId), spot.projectId),
        spot.bindingId,
      );
      expect(before.measuredAt).not.toBe("");
      await first.stop();
      firstStopped = true;

      // 重启：线上状态还在同一个假服务器里；应用是新的。
      second = await stageDeploy(own.db, {
        fake: first.fake,
        projectsRoot: first.projectsRoot,
        dataDir: join(first.dataDir, "reboot-2"),
      });
      const after = locationOf(
        projectOf(await readMap(second, second.alice, spot.projectId), spot.projectId),
        spot.bindingId,
      );
      expect(after.paths).toEqual(before.paths);
      expect(after.measuredAt).toBe(before.measuredAt);
      expect(after.audit).toEqual(before.audit);
      expect(await locationCount(own.db)).toBe(1);
      // 启动后 60 秒第一轮：重量一遍，measuredAt 换成新的。
      await fire(second, 60_000);
      const reweighed = locationOf(
        projectOf(await readMap(second, second.alice, spot.projectId), spot.projectId),
        spot.bindingId,
      );
      expect(reweighed.measuredAt).toBe(second.clock.now().toISOString());
      expect(reweighed.measuredAt).not.toBe(before.measuredAt);

      expect((await second.chief.remove(spot.bindingId)).status).toBe(200);
      const map = await readMap(second, second.alice, spot.projectId);
      expect(projectOf(map, spot.projectId).locations).toEqual([]);
      expect(await locationRows(own.db)).toEqual([]);
      // 最后一处发成过的绑定没了：两个轮各空转一回之后不再约（审计那一只约在 5 分钟上）。
      await fire(second, 60_000);
      expect(second.app.dataMap.measure.state()).toEqual({ scheduled: false, running: false });
      await fire(second, 180_000);
      expect(second.app.dataMap.audit.state()).toEqual({ scheduled: false, running: false });
    } finally {
      if (second !== undefined) await second.stop();
      if (!firstStopped) await first.stop().catch(() => undefined);
      await rm(first.dataDir, { recursive: true, force: true }).catch(() => undefined);
      await rm(first.projectsRoot, { recursive: true, force: true }).catch(() => undefined);
      await own.closeDatabase();
    }
  }, 120_000);
});
