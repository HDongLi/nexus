import type { DatabaseHandle, Db } from "@nexus/db";
import { describe, expect, it } from "vitest";
import { releaseRow } from "./testing/deploy-tables.ts";
import { type DeployStage, type DeployStageOptions, stageDeploy } from "./testing/deploy-stage.ts";
import { ownHost } from "./testing/deploy-flow.ts";
import {
  TWO_PATHS,
  deployed,
  locationCount,
  locationOf,
  projectOf,
  readMap,
} from "./testing/data-map-stage.ts";
import { createTestDatabase } from "./testing/kit.ts";
import { waitFor } from "./testing/servers-stage.ts";

/**
 * 发成那一刻的回调、量到一半关停（规格 DM-31、DM-35；设计 13「发成即量」「关停」）。
 * 两个定时轮、点「重新量」、结果跟着绑定留在 data-map-lifecycle 里（单文件不超 400 行拆开的）。
 * 这几条要数清「队列里有没有它的定时器」，所以每个用例一个自己的库，别人的绑定不混进来。
 */

async function ownStage(options: DeployStageOptions = {}): Promise<{
  db: Db;
  stage: DeployStage;
  close(): Promise<void>;
}> {
  const database: DatabaseHandle = await createTestDatabase();
  const stage = await stageDeploy(database.db, options);
  return {
    db: database.db,
    stage,
    async close() {
      await stage.close();
      await database.close();
    },
  };
}

const callsOn = (stage: DeployStage, script: "measure" | "audit", host: string): number =>
  stage.dataFake.calls.filter((call) => call.script === script && call.host === host).length;

describe("发成那一刻的回调（规格 DM-31：接发布模块的可选回调）", () => {
  it("回调当场抛错、回调回的承诺拒绝：发布都照常成功，各记一行日志、带发布编号", async () => {
    let mode: "throw" | "reject" = "throw";
    const own = await ownStage({
      onReleaseSucceeded: () => {
        if (mode === "throw") throw new Error("dz-callback-sync");
        return Promise.reject(new Error("dz-callback-async"));
      },
    });
    try {
      const { stage, db } = own;
      const first = await deployed(stage, "cb-throw");
      expect((await releaseRow(db, first.releaseId))?.status).toBe("succeeded");
      mode = "reject";
      const second = await deployed(stage, "cb-reject");
      expect((await releaseRow(db, second.releaseId))?.status).toBe("succeeded");
      const errors = stage.app.log
        .entries()
        .filter((entry) => entry.level === 50)
        .map((entry) => entry as { msg?: string; releaseId?: string });
      expect(errors.map((entry) => entry.msg)).toEqual([
        "发成那一刻的回调没有跑完",
        "发成那一刻的回调没有跑完",
      ]);
      expect(errors.map((entry) => entry.releaseId)).toEqual([first.releaseId, second.releaseId]);
      // 这里回调是桩，数据地图没被叫到：一行都没写。
      expect(await locationCount(db)).toBe(0);
    } finally {
      await own.close();
    }
  }, 90_000);

  it("不接回调（null）：发成了数据地图也不知道——没有行、读出来是「还没有量到这一处」、两个轮都不约、执行器一次没调", async () => {
    const own = await ownStage({ onReleaseSucceeded: null });
    try {
      const { stage, db } = own;
      const spot = await deployed(stage, "cb-null");
      expect((await releaseRow(db, spot.releaseId))?.status).toBe("succeeded");
      expect(await locationCount(db)).toBe(0);
      const location = locationOf(
        projectOf(await readMap(stage, stage.alice, spot.projectId), spot.projectId),
        spot.bindingId,
      );
      expect(location).toMatchObject({
        measuredAt: "",
        paths: [],
        declaration: {
          source: "unreadable",
          commit: spot.head,
          reason: "还没有量到这一处，下一轮再试",
        },
      });
      expect(stage.app.dataMap.measure.state()).toEqual({ scheduled: false, running: false });
      expect(stage.app.dataMap.audit.state()).toEqual({ scheduled: false, running: false });
      expect(stage.dataFake.calls).toEqual([]);
    } finally {
      await own.close();
    }
  }, 90_000);
});

describe("量到一半关停（规格 DM-31、DM-35）", () => {
  it("一轮挂在一条命令上时关停：那一轮中止、这一处什么都不写（measuredAt 还是上一轮的）、队列里没有它的定时器", async () => {
    const own = await ownStage();
    try {
      const { stage } = own;
      const spot = await deployed(stage, "abort", TWO_PATHS, ownHost("abort"));
      const first = locationOf(
        projectOf(await readMap(stage, stage.alice, spot.projectId), spot.projectId),
        spot.bindingId,
      );
      stage.dataFake.script.push({ host: spot.host.host, script: "measure", outcome: "hang" });
      const pending = stage.timers.pendingCount();
      const round = stage.app.dataMap.measure.runRound();
      await waitFor("挂着的那一条", () => callsOn(stage, "measure", spot.host.host) === 2);
      await stage.app.dataMap.service.shutdown();
      await round;
      expect(stage.app.dataMap.measure.state()).toEqual({ scheduled: false, running: false });
      expect(stage.app.dataMap.audit.state()).toEqual({ scheduled: false, running: false });
      expect(stage.timers.pendingCount(), "测量、审计的两只收走了，等收场的那只也清了").toBe(
        pending - 2,
      );
      stage.dataFake.script.pop();
      const after = locationOf(
        projectOf(await readMap(stage, stage.alice, spot.projectId), spot.projectId),
        spot.bindingId,
      );
      expect(after.measuredAt).toBe(first.measuredAt);
      expect(after.problem).toBe("");
    } finally {
      await own.close();
    }
  }, 90_000);
});
