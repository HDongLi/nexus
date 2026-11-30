import type { DatabaseHandle, Db } from "@nexus/db";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { declaration, type DeployStage, stageDeploy } from "./testing/deploy-stage.ts";
import {
  bindingRow,
  deployEvents,
  logRows,
  releaseIdOf,
  releaseRow,
  releaseRowsOf,
} from "./testing/deploy-tables.ts";
import { BUILD, mark, type Ready, ready, sawCommand } from "./testing/deploy-flow.ts";
import { createTestDatabase } from "./testing/kit.ts";
import { waitFor } from "./testing/servers-stage.ts";

/**
 * 平台关停与启动对账（规格 RL-51、RL-52）：关停不改在途那条的状态、清掉自己的定时器；启动时对每条在途的问一次
 * 「当前」指向哪，按结果分几种处置。「重启」= 收掉应用、沿用同一个假服务器（线上状态还在）再装一个。
 * 对账落到记录上的每种处置都把死那一刻在走的那一步记成没跑完、都写最近一条发布、都记 failureKind（审查 D-04，2026-12-01）。
 */

let database: DatabaseHandle;
let stage: DeployStage;
const db = (): Db => database.db;
/** 对账用的目录都在主现场的目录下，主现场收掉时一并删。 */
const dataDirOf = (name: string): string => join(stage.dataDir, name);

beforeAll(async () => {
  database = await createTestDatabase();
  stage = await stageDeploy(database.db);
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

/** 在一个要关停的应用里让一条发布停在健康检查那一步（已经切换过去了），回那条发布。 */
async function hungAtHealth(app: DeployStage, prefix: string): Promise<Ready & { id: string }> {
  const current = await ready(app, prefix);
  app.fake.script.push({ host: current.host.host, step: "health", outcome: "hang" });
  const at = mark(app);
  const id = releaseIdOf(await app.alice.release(current.bindingId));
  await waitFor("健康检查那一条命令", () => sawCommand(app, "/api/health", at));
  return { ...current, id };
}

describe("平台关停（规格 RL-51）", () => {
  it("一条发布卡在构建的桩上时关停：探测和在途的发布都收手、定时器队列是空的；关停后在途那条的状态还是 running、停在那一步、仍占着绑定", async () => {
    const first = await stageDeploy(db(), {
      dataDir: dataDirOf("shutdown"),
      projectsRoot: stage.projectsRoot,
    });
    try {
      const { bindingId, host } = await ready(first, "shutdown", declaration({ build: BUILD }));
      const probing = first.timers.pendingCount();
      first.fake.script.push({
        host: host.host,
        step: "step",
        commandIncludes: BUILD,
        outcome: "hang",
      });
      const at = mark(first);
      const id = releaseIdOf(await first.alice.release(bindingId));
      await waitFor("构建那一条命令", () => sawCommand(first, BUILD, at));
      expect(first.timers.pendingCount(), "多了这一条发布的总时限").toBe(probing + 1);

      await first.app.deploy.service.shutdown();
      expect(first.app.deploy.service.state()).toEqual({
        inFlight: 0,
        stopping: true,
        probing: false,
        scheduled: false,
      });
      expect(first.timers.pendingCount()).toBe(0);
      const row = await releaseRow(db(), id);
      expect(row).toMatchObject({
        status: "running",
        step: "build",
        occupied_binding_id: bindingId,
      });
      expect(row?.steps.map((step) => step.status)).toEqual([
        "passed",
        "running",
        "pending",
        "pending",
        "pending",
        "pending",
        "pending",
      ]);
      expect((await bindingRow(db(), bindingId))?.deployed_commit).toBe("");
    } finally {
      await first.stop();
    }
  }, 60_000);
});

describe("平台启动时对账（规格 RL-52）", () => {
  it("五条在途：没切换的→interrupted（上一版）；已切换且健康→succeeded；已切换不健康、有上一版→failed 且切回；已切换不健康、第一次发布→failed 没切回；连不上→interrupted；事件都是 interrupted，不自动重发", async () => {
    const first = await stageDeploy(db(), {
      dataDir: dataDirOf("reboot-1"),
      projectsRoot: stage.projectsRoot,
    });
    const untouched = await ready(first, "rb-build", declaration({ build: BUILD }));
    const recovered = await ready(first, "rb-ok");
    const rolled = await ready(first, "rb-rolled");
    const noPrevious = await ready(first, "rb-failed");
    const gone = await ready(first, "rb-gone");
    const firstRelease = releaseIdOf(await first.alice.release(rolled.bindingId));
    await first.settled();
    await first.pushFiles(rolled.projectId, { "README.md": "# 第二版\n" });
    first.fake.script.push({
      host: untouched.host.host,
      step: "step",
      commandIncludes: BUILD,
      outcome: "hang",
    });
    for (const current of [recovered, rolled, noPrevious, gone]) {
      first.fake.script.push({ host: current.host.host, step: "health", outcome: "hang" });
    }
    const at = mark(first);
    const ids: Record<string, string> = {};
    for (const [key, current] of Object.entries({
      untouched,
      recovered,
      rolled,
      noPrevious,
      gone,
    })) {
      ids[key] = releaseIdOf(await first.alice.release(current.bindingId));
    }
    await waitFor("五条都停住了", () => {
      const calls = first.fake.state.calls.slice(at);
      return (
        calls.some((call) => call.script === "step") &&
        calls.filter((call) => call.script === "health").length >= 4
      );
    });
    await first.stop();

    // 重启：线上状态还在同一个假服务器里；编排换成对账时要的样子。
    first.fake.script.splice(0);
    // 记成成功的那条：对账时健康检查读到的自报版本也要记成基准（2026-11-30 真机实弹后改：原先这个结果被丢掉，基准是空串）。
    first.fake.host(recovered.host).version = "3.0.0";
    first.fake.script.push(
      { host: rolled.host.host, step: "health", outcome: "fail", times: 1 },
      { host: noPrevious.host.host, step: "health", outcome: "fail" },
      { host: gone.host.host, step: "readlink", outcome: "unreachable" },
    );
    const second = await stageDeploy(db(), {
      fake: first.fake,
      projectsRoot: stage.projectsRoot,
      dataDir: dataDirOf("reboot-2"),
    });
    try {
      const rowOf = async (key: string) => releaseRow(db(), ids[key] ?? "");
      /** 对账出了错只在平台日志里：断言失败时把它们摊开（规格 RL-06：原文不回接口）。 */
      const evidence = async (): Promise<string> =>
        [
          JSON.stringify(
            Object.fromEntries(
              await Promise.all(
                Object.entries(ids).map(
                  async ([key, id]) => [key, (await releaseRow(db(), id ?? ""))?.status] as const,
                ),
              ),
            ),
          ),
          ...second.app.log
            .entries()
            .filter((entry) => Number(entry.level) >= 40)
            .map((entry) => JSON.stringify(entry)),
        ].join("\n");
      expect(await rowOf("untouched"), await evidence()).toMatchObject({
        status: "interrupted",
        switched_back: false,
        reason: "平台重启时这次发布被打断了：线上还是上一版，请重新发起",
      });
      expect(await rowOf("recovered"), await evidence()).toMatchObject({
        status: "succeeded",
        switched_back: false,
      });
      // 规格 RL-52 只对另外两种处置要求「原因写明」；发成的这条和平时发成的一样不带原因，「记为成功」写在它的日志里。
      expect((await rowOf("recovered"))?.reason).toBe("");
      expect(
        (await logRows(db(), ids["recovered"] ?? "")).map((line) => line.text).join(" | "),
      ).toContain("记为成功");
      expect((await rowOf("rolled"))?.reason, await evidence()).toBe(
        `平台重启时这次发布被打断了；这一版不健康，已切回上一版（${rolled.head.slice(0, 7)}）`,
      );
      expect(await rowOf("rolled")).toMatchObject({ status: "failed", switched_back: true });
      expect(await rowOf("noPrevious"), await evidence()).toMatchObject({
        status: "failed",
        switched_back: false,
      });
      expect((await rowOf("noPrevious"))?.reason).toContain("需要人上机");
      expect(await rowOf("gone"), await evidence()).toMatchObject({
        status: "interrupted",
        switched_back: false,
      });
      expect((await rowOf("gone"))?.reason).toContain("连不上");

      // 记账：健康的这条发成了，绑定上是这次的提交，基准是对账时健康检查读到的自报版本；切回的那条线上是上一版。
      expect(await bindingRow(db(), recovered.bindingId)).toMatchObject({
        deployed_commit: recovered.head,
        deployed_version: "3.0.0",
        running_version: "3.0.0",
      });
      expect((await bindingRow(db(), rolled.bindingId))?.deployed_commit).toBe(rolled.head);
      expect(first.fake.host(rolled.host).current).toBe(`releases/${firstRelease}`);
      expect((await bindingRow(db(), untouched.bindingId))?.deployed_commit).toBe("");

      // 死那一刻在走的那一步记成没跑完（审查 D-04，2026-12-01）：挂在构建的那条，构建是失败、原因对、带结束时刻；
      // 对账记成成功的那条也一样（它死在健康检查上）——不然一条已收场的记录里那一步一直画着「在走」。
      expect((await rowOf("untouched"))?.steps[1]).toMatchObject({
        name: "build",
        status: "failed",
        reason: "平台重启时这一步没有跑完",
      });
      expect((await rowOf("untouched"))?.steps[1]?.finishedAt).not.toBeNull();
      expect((await rowOf("recovered"))?.steps[5]).toMatchObject({
        name: "health",
        status: "failed",
        reason: "平台重启时这一步没有跑完",
      });

      // 相对线上是怎么收场的（failureKind，编排者 2026-12-01 补充裁定）：平台恰好死在切换那一步时 step 停在 switch、
      // 之后不改，光看 step 和 switchedBack 分不出「没切过」和「切了又回退没成」；记成成功的是空串。
      // 五种处置都给绑定写了最近一条发布（审查 D-04）：行里那句「上一次发布的结果」说得出「被打断」。
      const readyOf = { untouched, recovered, rolled, noPrevious, gone };
      const kinds: Record<string, string> = {
        untouched: "untouched",
        recovered: "",
        rolled: "switched_back",
        noPrevious: "not_switched_back",
        gone: "unconfirmed",
      };
      for (const [key, current] of Object.entries(readyOf)) {
        const row = await rowOf(key);
        expect(row?.failure_kind, key).toBe(kinds[key]);
        expect(
          row?.steps.some((step) => step.status === "running"),
          `${key} 没有一步还在走`,
        ).toBe(false);
        expect((await bindingRow(db(), current.bindingId))?.last_release_id, key).toBe(ids[key]);
      }

      const outcomes: Record<string, string> = {
        untouched: "not_switched",
        recovered: "recovered",
        rolled: "rolled_back",
        noPrevious: "rollback_failed",
        gone: "unreachable",
      };
      for (const [key, id] of Object.entries(ids)) {
        const events = await deployEvents(db(), "deploy.release.interrupted", id);
        expect(events, key).toHaveLength(1);
        expect(events[0]?.payload, key).toMatchObject({ releaseId: id, outcome: outcomes[key] });
        expect(events[0]?.trace_id, key).toBeNull();
      }
      // 对账走成功的那条只发 interrupted，不发 succeeded。
      expect(await deployEvents(db(), "deploy.release.succeeded", ids.recovered)).toHaveLength(0);

      // 不自动重发：拨几轮，五个工程的记录数都不变。
      const before = await Promise.all(
        [untouched, recovered, rolled, noPrevious, gone].map((current) =>
          releaseRowsOf(db(), current.projectId),
        ),
      );
      for (let round = 0; round < 3; round += 1) await second.advance(60_000);
      const after = await Promise.all(
        [untouched, recovered, rolled, noPrevious, gone].map((current) =>
          releaseRowsOf(db(), current.projectId),
        ),
      );
      expect(after.map((rows) => rows.length)).toEqual(before.map((rows) => rows.length));
    } finally {
      await second.stop();
    }
  }, 120_000);

  it("对账做完之前装配不返回（听端口排在装配之后，也就是排在它之后）：对账那一条命令挂着时不返回，放了才返回", async () => {
    const first = await stageDeploy(db(), {
      dataDir: dataDirOf("listen-1"),
      projectsRoot: stage.projectsRoot,
    });
    const hung = await hungAtHealth(first, "rb-listen");
    await first.stop();
    first.fake.script.splice(0);
    first.fake.script.push({ host: hung.host.host, step: "readlink", outcome: "hang" });
    let up = false;
    const booting = stageDeploy(db(), {
      fake: first.fake,
      projectsRoot: stage.projectsRoot,
      dataDir: dataDirOf("listen-2"),
    }).then((app) => {
      up = true;
      return app;
    });
    // 等的是挂在这一台上的那一条 readlink：库 里别的用例留下的在途发布在对账时也会各问一次 readlink（立刻回）。
    await waitFor("对账那一条命令", () =>
      first.fake.state.calls.some(
        (call) => call.script === "readlink" && call.host === hung.host.host,
      ),
    );
    // 停进闸里是在记下这条命令之后的几个微任务：让出一点真时间再放。
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(up).toBe(false);
    expect((await releaseRow(db(), hung.id))?.status).toBe("running");

    first.fake.releaseHanging();
    const second = await booting;
    try {
      expect(up).toBe(true);
      expect((await releaseRow(db(), hung.id))?.status).toBe("succeeded");
    } finally {
      await second.stop();
    }
  }, 60_000);
});
