import type { FakeHost, FakeScriptEntry } from "@nexus/deploy";
import type { DatabaseHandle, Db } from "@nexus/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DeployStage } from "./testing/deploy-stage.ts";
import { APP_ROOT, SERVERS, stageDeploy } from "./testing/deploy-stage.ts";
import { bindingRow, releaseIdOf, type BindingRow } from "./testing/deploy-tables.ts";
import { ready } from "./testing/deploy-flow.ts";
import { createTestDatabase } from "./testing/kit.ts";
import { serverRow } from "./testing/servers-stage.ts";

/**
 * 健康的七种取值和运行的版本（规格 RL-29、RL-31）：七种各造一个；探测顺带验活（规格 RL-28）。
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
});
