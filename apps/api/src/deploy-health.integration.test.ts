import type { FakeHost, FakeScriptEntry } from "@nexus/deploy";
import type { DatabaseHandle, Db } from "@nexus/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DeployStage } from "./testing/deploy-stage.ts";
import { APP_ROOT, SERVERS, stageDeploy } from "./testing/deploy-stage.ts";
import {
  bindingRow,
  callsOf,
  releaseIdOf,
  releaseRow,
  type BindingRow,
} from "./testing/deploy-tables.ts";
import { ready } from "./testing/deploy-flow.ts";
import { createTestDatabase } from "./testing/kit.ts";
import { serverRow, waitFor } from "./testing/servers-stage.ts";

/**
 * 健康的七种取值和运行的版本（规格 RL-29、RL-31）：七种各造一个；探测顺带验活（规格 RL-28）。
 * 运行的版本那几条：探测记下自报的版本（running_version）；发成那一刻读到的另记成基准（deployed_version，
 * 2026-11-30 真机实弹后加——「运行的版本和发出去的不一致」拿它比，不拿发成的提交号比）。
 * 一轮探测的其余性质、待发布、翻转才发事件在 deploy-probe。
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

/** 发成过一版的绑定，拨一轮探测，回这一轮之后的那一行。编排（改线上状态、推几条结局）在拨表之前做。 */
async function probeOnce(
  prefix: string,
  arrange?: (host: FakeHost) => void,
  script: FakeScriptEntry[] = [],
): Promise<{ bindingId: string; serverId: string; head: string; row: BindingRow | undefined }> {
  const current = await ready(stage, prefix);
  releaseIdOf(await stage.alice.release(current.bindingId));
  await stage.settled();
  if (arrange !== undefined) arrange(stage.fake.host(current.host));
  for (const entry of script) stage.fake.script.push(entry);
  try {
    await stage.advance(60_000);
  } finally {
    for (const _entry of script) stage.fake.script.pop();
  }
  return { ...current, row: await bindingRow(db(), current.bindingId) };
}

/** 这台服务器此刻的验活（服务器模块的读路由）。 */
async function reachabilityOf(serverId: string): Promise<unknown> {
  const reply = await stage.chief.request(`/api/v1/servers/${serverId}`);
  return (reply.body as { server?: { reachability?: unknown } }).server?.reachability;
}

describe("健康的七种取值，按规格的次序判（规格 RL-29）", () => {
  it("停用的绑定是 disabled：探都不探，healthCheckedAt 不动", async () => {
    const { bindingId } = await probeOnce("health-once");
    expect((await bindingRow(db(), bindingId))?.health).toBe("healthy");
    expect((await stage.chief.disable(bindingId)).status).toBe(200);
    const checkedAt = (await bindingRow(db(), bindingId))?.health_checked_at;
    await stage.advance(60_000);
    expect(await bindingRow(db(), bindingId)).toMatchObject({ health: "disabled" });
    expect((await bindingRow(db(), bindingId))?.health_checked_at).toBe(checkedAt);
  }, 30_000);

  it("没发成过的绑定是 not_deployed：healthCheckedAt 是空", async () => {
    const { bindingId } = await ready(stage, "health-never");
    await stage.advance(60_000);
    expect(await bindingRow(db(), bindingId)).toMatchObject({
      health: "not_deployed",
      health_checked_at: null,
      last_healthy_at: null,
      running_version: "",
    });
  }, 30_000);

  it("执行器连不上这台服务器是 unreachable；顺带把验活记成连不上，下一轮通了又是 ok", async () => {
    const { bindingId, serverId, row } = await probeOnce("health-down", undefined, [
      { step: "status", outcome: "unreachable" },
    ]);
    expect(row?.health).toBe("unreachable");
    expect(await reachabilityOf(serverId)).toBe("unreachable");
    // 编排已经撤了：下一轮通。
    await stage.advance(60_000);
    expect((await bindingRow(db(), bindingId))?.health).toBe("healthy");
    expect(await reachabilityOf(serverId)).toBe("ok");
  }, 30_000);

  it("没配档案的那台：绑定记成 unreachable，验活不记——清档案时复位的未知和两个空时刻原样留着", async () => {
    // 2026-11-30 T-0055：recordReachability 带上了「探的那一份档案」，没档案的那台没有可带的，探测不调它。
    const { bindingId, serverId } = await probeOnce("health-bare");
    expect(await reachabilityOf(serverId)).toBe("ok");
    // 发成之后把档案清掉：验活复位成未知；绑定还在、发成过，下一轮照样探这台。
    const cleared = await stage.chief.request(SERVERS.settings(serverId), {
      method: "PUT",
      body: { connection: null, appRoot: APP_ROOT },
    });
    expect(cleared.status).toBe(200);
    await stage.advance(60_000);
    expect((await bindingRow(db(), bindingId))?.health).toBe("unreachable");
    expect(await serverRow(db(), serverId)).toMatchObject({
      reachability: "unknown",
      reachability_checked_at: null,
      last_reachable_at: null,
    });
  }, 30_000);

  it("服务被停掉、没设开机自启是 stopped", async () => {
    const { row } = await probeOnce("health-stopped", (host) => {
      host.running = false;
      host.enabledAtBoot = false;
    });
    expect(row?.health).toBe("stopped");
  }, 30_000);

  it("健康路径不回 200 是 unhealthy", async () => {
    const { row } = await probeOnce("health-sick", (host) => {
      host.healthStatus = 503;
    });
    expect(row?.health).toBe("unhealthy");
  }, 30_000);

  it("服务在跑、健康路径回 200 是 healthy；上次健康的时刻是这一轮", async () => {
    const { row } = await probeOnce("health-fine");
    expect(row).toMatchObject({ health: "healthy", unhealthy_rounds: 0 });
    expect(Date.parse(row?.last_healthy_at ?? "")).toBe(stage.clock.now().getTime());
    expect(Date.parse(row?.health_checked_at ?? "")).toBe(stage.clock.now().getTime());
  }, 30_000);

  it("执行器出了别的错是 unknown；查活性出错但健康路径回 200 也是 unknown，不是 healthy", async () => {
    const failed = await probeOnce("health-error", undefined, [
      { step: "status", outcome: "fail" },
    ]);
    expect(failed.row?.health).toBe("unknown");

    // 活性、自启两格问不出来（空的），健康路径回了 200：不知道就是不知道。
    const blank = await probeOnce("health-blank", undefined, [
      { step: "status", outcome: "ok", stdout: "0\t\t\t200\t1.0\n" },
    ]);
    expect(blank.row?.health).toBe("unknown");
  }, 30_000);

  it("一轮里被停用的绑定不记健康（审查 D-10 的 B09）：状态命令挂着的那一阵停用它，放行之后健康停在 disabled、探测时刻不动", async () => {
    const { chief } = stage;
    const { bindingId } = await probeOnce("health-disarmed");
    expect((await bindingRow(db(), bindingId))?.health).toBe("healthy");
    const checkedAt = (await bindingRow(db(), bindingId))?.health_checked_at;
    const entry = { step: "status" as const, outcome: "hang" as const };
    stage.fake.script.push(entry);
    let round: Promise<void> | undefined;
    try {
      const seen = callsOf(stage.fake, "status").length;
      round = stage.app.deploy.prober.runRound();
      await waitFor("状态命令", () => callsOf(stage.fake, "status").length > seen);
      // 停进闸里是在记下这条命令之后的几个微任务：让出一点真时间再动。
      await new Promise((resolve) => setTimeout(resolve, 100));
      // 命令已经发出、结论还没落库：这一阵里它被停用，手里的结论就不再是它的。
      expect((await chief.disable(bindingId)).status).toBe(200);
    } finally {
      // 先撤编排再放行：一轮里服务器是逐台问的，不然后面几台的状态命令又挂住、这一轮收不了场。
      const index = stage.fake.script.indexOf(entry);
      if (index >= 0) stage.fake.script.splice(index, 1);
      stage.fake.releaseHanging();
      await round;
    }
    expect(await bindingRow(db(), bindingId)).toMatchObject({
      enabled: false,
      health: "disabled",
      health_checked_at: checkedAt,
    });
  }, 30_000);

  it("恢复之后健康回待探测（审查 D-05）：unknown、上次探测的时刻清掉，回应里也是；下一轮探测才有值", async () => {
    const { chief } = stage;
    // 发一次：发成之后拨一轮，健康是 healthy、有探测时刻。
    const { bindingId } = await probeOnce("health-reprobe");
    expect((await bindingRow(db(), bindingId))?.health).toBe("healthy");
    expect((await chief.disable(bindingId)).status).toBe(200);
    const enabled = await chief.enable(bindingId);
    expect(enabled.status).toBe(200);
    expect((enabled.body as { binding: Record<string, unknown> }).binding).toMatchObject({
      id: bindingId,
      enabled: true,
      health: "unknown",
      healthCheckedAt: "",
    });
    expect(await bindingRow(db(), bindingId)).toMatchObject({
      enabled: true,
      health: "unknown",
      health_checked_at: null,
    });
    // 下一轮探测给值。
    await stage.advance(60_000);
    expect(await bindingRow(db(), bindingId)).toMatchObject({
      health: "healthy",
      health_checked_at: expect.any(String),
    });
  }, 60_000);
});

describe("运行的版本（规格 RL-31）", () => {
  it("健康响应自报了版本就记下（和发成的提交不同也照记）；自报的是提交号就是它；不带就是空串", async () => {
    const own = await probeOnce("version-own", (host) => {
      host.version = "1.2.3";
    });
    expect(own.row).toMatchObject({ health: "healthy", running_version: "1.2.3" });

    const current = await ready(stage, "version-commit");
    releaseIdOf(await stage.alice.release(current.bindingId));
    await stage.settled();
    stage.fake.host(current.host).version = current.head;
    await stage.advance(60_000);
    expect((await bindingRow(db(), current.bindingId))?.running_version).toBe(current.head);

    const none = await probeOnce("version-none", (host) => {
      host.version = "";
    });
    expect(none.row?.running_version).toBe("");
  }, 60_000);

  it("发成那一刻记下基准：deployed_version 是健康检查读到的自报版本，running_version 同值——自报版本号的、自报提交号的都一样；那一刻没自报是空串", async () => {
    // 自报版本号的工程（试用自带的演示工程就是）：原先拿 1.0.0 对发成的提交号，永远「不一致」。
    const own = await ready(stage, "base-own");
    stage.fake.host(own.host).version = "1.0.0";
    releaseIdOf(await stage.alice.release(own.bindingId));
    await stage.settled();
    expect(await bindingRow(db(), own.bindingId)).toMatchObject({
      deployed_commit: own.head,
      deployed_version: "1.0.0",
      running_version: "1.0.0",
    });
    // 接口上是第十六个键，和现在自报的一起给。
    const listed = await stage.alice.listBindings(`?serverId=${own.serverId}`);
    expect(listed.status).toBe(200);
    const shown = (listed.body as { bindings: Array<Record<string, unknown>> }).bindings[0];
    expect(shown).toMatchObject({
      deployedCommit: own.head,
      runningVersion: "1.0.0",
      deployedVersion: "1.0.0",
    });

    // 自报提交号的工程：基准就是那个提交号。
    const byCommit = await ready(stage, "base-commit");
    stage.fake.host(byCommit.host).version = byCommit.head;
    releaseIdOf(await stage.alice.release(byCommit.bindingId));
    await stage.settled();
    expect(await bindingRow(db(), byCommit.bindingId)).toMatchObject({
      deployed_version: byCommit.head,
      running_version: byCommit.head,
    });

    // 发成那一刻没自报：基准是空串，之后永远不比。
    const none = await ready(stage, "base-none");
    releaseIdOf(await stage.alice.release(none.bindingId));
    await stage.settled();
    expect(await bindingRow(db(), none.bindingId)).toMatchObject({
      deployed_version: "",
      running_version: "",
    });
  }, 60_000);

  it("之后探测到的自报版本换了：running_version 跟着换、基准不动（两个都有又不等，行里亮那一句）；换回一样的、或者之后不再自报，不亮", async () => {
    const current = await ready(stage, "base-drift");
    const host = stage.fake.host(current.host);
    host.version = "1.0.0";
    releaseIdOf(await stage.alice.release(current.bindingId));
    await stage.settled();

    // 线上换了别的版本（比如有人上了机手动换过）：探测到 1.1.0，基准还是发成那一刻的 1.0.0。
    host.version = "1.1.0";
    await stage.advance(60_000);
    expect(await bindingRow(db(), current.bindingId)).toMatchObject({
      health: "healthy",
      running_version: "1.1.0",
      deployed_version: "1.0.0",
    });

    // 换回一样的：不亮。
    host.version = "1.0.0";
    await stage.advance(60_000);
    expect(await bindingRow(db(), current.bindingId)).toMatchObject({
      running_version: "1.0.0",
      deployed_version: "1.0.0",
    });

    // 现在没自报（空串）：不比，基准照旧留着。
    host.version = "";
    await stage.advance(60_000);
    expect(await bindingRow(db(), current.bindingId)).toMatchObject({
      running_version: "",
      deployed_version: "1.0.0",
    });
  }, 60_000);

  it("回退成功后基准是回退那一版的：甲自报 1.0、乙自报 2.0，线上换回甲时读到 1.0——deployed_version 是 1.0，不是乙的 2.0", async () => {
    const first = await ready(stage, "base-rollback");
    const host = stage.fake.host(first.host);
    host.version = "1.0.0";
    releaseIdOf(await stage.alice.release(first.bindingId));
    await stage.settled();
    const second = await stage.pushFiles(first.projectId, { "README.md": "# 第二版\n" });
    host.version = "2.0.0";
    releaseIdOf(await stage.alice.release(first.bindingId));
    await stage.settled();
    expect(await bindingRow(db(), first.bindingId)).toMatchObject({
      deployed_commit: second,
      deployed_version: "2.0.0",
      running_version: "2.0.0",
    });

    // 一键回退发的是甲：旧的那一版自报的是它自己的版本号。
    host.version = "1.0.0";
    const reply = await stage.alice.rollback(first.bindingId);
    expect(reply.status).toBe(202);
    const rollbackId = releaseIdOf(reply);
    await stage.settled();
    expect(await releaseRow(db(), rollbackId)).toMatchObject({
      status: "succeeded",
      commit: first.head,
      trigger: "rollback",
    });
    expect(await bindingRow(db(), first.bindingId)).toMatchObject({
      deployed_commit: first.head,
      deployed_version: "1.0.0",
      running_version: "1.0.0",
    });
  }, 60_000);
});
