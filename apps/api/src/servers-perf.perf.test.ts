import type { DatabaseHandle } from "@nexus/db";
import { createFakeExecutor, DEFAULT_TUNING } from "@nexus/servers";
import { createRealTimers } from "@nexus/timers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { boot, call, createTestDatabase, type TestApp } from "./testing/kit.ts";
import {
  allStatus,
  block,
  conditions,
  fireTimes,
  type Named,
  oneSample,
  stats,
  steady,
  timed,
} from "./testing/perf-kit.ts";
import { seedGroup } from "./testing/people.ts";
import { signIn } from "./testing/projects.ts";
import { DOWN, HANG, OK, SECOND } from "./testing/servers-reachability-kit.ts";
import {
  SERVERS,
  profiled,
  registeredId,
  serverCount,
  serversEvents,
  settingsCount,
  stageServers,
  type ServersStage,
} from "./testing/servers-stage.ts";

/**
 * 实测（设计 06a「预算」；任务书 §10.3：读接口 p95 ≤ 100 毫秒、写接口 ≤ 200 毫秒；验证连接是例外：p95 ≤ 3 秒、
 * 单次上界 10.5 秒）。数字抄进模块卡的「实测」，断言只设「不离谱」的宽线。
 * 每条路由 20 个样本，计时用 performance.now()，从发请求到读完回应（同队列的量测）；每条先暖机 3 次、不计。
 * 执行器是仓里的假执行器：连得上、连不上（unreachable）它都立刻落定，所以这两条量到的是路由自己的开销
 * （认证、读写库、发事件），不含一回 ssh 的握手——真机上那一段待真机量。挂起到超时那一条另用真定时器量一次：
 * 请求要等满 10 秒的超时才落定，看它落不落在 10.5 秒的上界里。
 * 住在量测套件，由 pnpm gate:perf 单独跑，不进合并闸（2026-12-01 T-0059）。
 */

const SAMPLES = 20;
const WARMUP = 3;
/** 垫底的服务器台数：清单和读单条才有分量。 */
const FILLER = 40;
/** 宽线：满载的机器上也要过。实测值远低于它，见模块卡。 */
const ROUTE_BUDGET_MS = 2_000;
/** 验证连接的单次上界（设计 06a「预算」：10 秒超时加收进程的余量）。 */
const VERIFY_CEILING_MS = 10_500;

let database: DatabaseHandle;
let stage: ServersStage;
let header = "";
const db = () => database.db;

beforeAll(async () => {
  header = await conditions();
  database = await createTestDatabase();
  stage = await stageServers(database.db);
}, 60_000);

afterAll(async () => {
  await stage.stop();
  await database.close();
});

describe("服务器模块：读接口与写接口的 p95", () => {
  it(`垫底 ${String(FILLER)} 台：读四条（清单分管理员和普通账号）、写五条，每条 ${String(SAMPLES)} 次`, async () => {
    console.log(`PERF 条件 ${header}`);
    const { alice, chief } = stage;
    const filler: string[] = [];
    for (let i = 0; i < FILLER; i += 1) {
      filler.push(
        registeredId(
          await chief.register({
            name: `垫底 ${String(i)}`,
            baseUrl: "https://example.com",
            avatar: "P",
            note: "量测垫底",
          }),
        ),
      );
    }
    const group = await seedGroup(db(), { name: "perf-team" });
    // 先替这个组认领两台：普通账号的清单走「没被认领的，或者我所在的组认领的」，关系表里要有行才量得到那个子查询。
    const claimA = filler[3] ?? "";
    const claimB = filler[4] ?? "";
    expect((await chief.claim(group.id, [claimA, claimB])).status).toBe(200);

    const reads: Named[] = [];
    const byAdmin = await fireTimes(SAMPLES + WARMUP, () => chief.list());
    allStatus(byAdmin, 200);
    reads.push(["清单（管理员）", stats(steady(byAdmin, WARMUP))]);
    const byUser = await fireTimes(SAMPLES + WARMUP, () => alice.list());
    allStatus(byUser, 200);
    reads.push(["清单（普通账号）", stats(steady(byUser, WARMUP))]);
    const one = await fireTimes(SAMPLES + WARMUP, () => alice.member(filler[0] ?? ""));
    allStatus(one, 200);
    reads.push(["按编号读", stats(steady(one, WARMUP))]);
    const settings = await fireTimes(SAMPLES + WARMUP, () => chief.settings(filler[1] ?? ""));
    allStatus(settings, 200);
    reads.push(["设置的读", stats(steady(settings, WARMUP))]);
    const claimed = await fireTimes(SAMPLES + WARMUP, () => chief.groupServers(group.id));
    allStatus(claimed, 200);
    reads.push(["认领的读", stats(steady(claimed, WARMUP))]);
    console.log(block("服务器模块 读接口（毫秒；预算 p95 ≤ 100）", reads));
    for (const [name, measured] of reads) expect(measured.p95, name).toBeLessThan(ROUTE_BUDGET_MS);

    const writes: Named[] = [];
    const registered = await fireTimes(SAMPLES + WARMUP, (i) =>
      chief.register({ name: `量测登记 ${String(i)}`, note: "量测" }),
    );
    allStatus(registered, 201);
    const created = registered.map((sample) => registeredId(sample.reply));
    writes.push(["登记", stats(steady(registered, WARMUP))]);

    const edited = filler[2] ?? "";
    const patched = await fireTimes(SAMPLES + WARMUP, (i) =>
      chief.patch(edited, { note: `第 ${String(i)} 版` }),
    );
    allStatus(patched, 200);
    // 每一样本都得是一次真写：改了就发一条 updated（没变不发）。
    expect(await serversEvents(db(), "servers.server.updated", edited)).toHaveLength(
      SAMPLES + WARMUP,
    );
    writes.push(["改", stats(steady(patched, WARMUP))]);

    // 改设置：两份档案来回换，头一下换成另一份。原样重放不写、不发，值一样时量到的是空转。
    const toggled = await profiled(stage, OK, "perf-settings");
    const updatedBefore = (await serversEvents(db(), "servers.server.updated", toggled)).length;
    const set = await fireTimes(SAMPLES + WARMUP, (i) =>
      chief.setSettings(toggled, { connection: i % 2 === 0 ? SECOND : OK, appRoot: "" }),
    );
    allStatus(set, 200);
    expect(await serversEvents(db(), "servers.server.updated", toggled)).toHaveLength(
      updatedBefore + SAMPLES + WARMUP,
    );
    writes.push(["改设置", stats(steady(set, WARMUP))]);

    // 认领的写：一台、两台来回换（只换次序不算变）。
    const claimsBefore = (await serversEvents(db(), "servers.visibility.changed", group.id)).length;
    const claims = await fireTimes(SAMPLES + WARMUP, (i) =>
      chief.claim(group.id, i % 2 === 0 ? [claimA] : [claimA, claimB]),
    );
    allStatus(claims, 200);
    expect(await serversEvents(db(), "servers.visibility.changed", group.id)).toHaveLength(
      claimsBefore + SAMPLES + WARMUP,
    );
    writes.push(["认领的写", stats(steady(claims, WARMUP))]);

    const removed = await fireTimes(SAMPLES + WARMUP, (i) => chief.remove(created[i] ?? ""));
    allStatus(removed, 200);
    writes.push(["移除", stats(steady(removed, WARMUP))]);
    expect(await serverCount(db())).toBe(FILLER + 1);

    console.log(block("服务器模块 写接口（毫秒；预算 p95 ≤ 200）", writes));
    for (const [name, measured] of writes) expect(measured.p95, name).toBeLessThan(ROUTE_BUDGET_MS);
  }, 120_000);
});

describe("验证连接（预算的例外：p95 ≤ 3 秒，单次上界 10.5 秒）", () => {
  it("连得上 20 次、连不上（unreachable）20 次：假执行器对两种结局都是立刻落定", async () => {
    const ok = await profiled(stage, OK, "perf-verify-ok");
    const down = await profiled(stage, DOWN, "perf-verify-down");
    const callsBefore = stage.fake.calls.length;
    const fine = await fireTimes(SAMPLES + WARMUP, () => stage.chief.verify(ok));
    allStatus(fine, 200);
    for (const { reply } of fine) expect(reply.body).toMatchObject({ ok: true });
    const refused = await fireTimes(SAMPLES + WARMUP, () => stage.chief.verify(down));
    allStatus(refused, 200);
    for (const { reply } of refused) expect(reply.body).toMatchObject({ ok: false });
    // 每一次都真发了一条 true。
    expect(stage.fake.calls.length - callsBefore).toBe((SAMPLES + WARMUP) * 2);
    const summary: Named[] = [
      ["连得上", stats(steady(fine, WARMUP))],
      ["连不上（unreachable）", stats(steady(refused, WARMUP))],
    ];
    console.log(
      block(
        "验证连接（毫秒；假执行器，不含 ssh 的握手；预算 p95 ≤ 3000、单次上界 10500）",
        summary,
      ),
    );
    for (const [name, measured] of summary) {
      expect(measured.p95, name).toBeLessThan(VERIFY_CEILING_MS);
    }
  }, 60_000);

  it("挂起到超时：另起一个用真定时器的应用量一次——请求要等满 10 秒的超时才落定", async () => {
    // 现场用的是由应用的时钟驱动的假定时器：挂起在假时钟里，墙钟上量不出「等了多久」。这一条要真等。
    const fake = createFakeExecutor();
    const app: TestApp = await boot({
      db: db(),
      servers: { executor: fake.executor, timers: createRealTimers() },
    });
    let cookie = "";
    let hanging = "";
    try {
      cookie = (await signIn(db(), app.app, "chief", true)).cookie;
      hanging = registeredId(
        await call(app.app, SERVERS.list, {
          method: "POST",
          cookie,
          body: { name: "perf-verify-hang" },
        }),
      );
      const saved = await call(app.app, SERVERS.settings(hanging), {
        method: "PUT",
        cookie,
        body: { connection: HANG, appRoot: "" },
      });
      expect(saved.status).toBe(200);
      const sample = await oneSample(() =>
        call(app.app, SERVERS.verify(hanging), { method: "POST", cookie }),
      );
      expect(sample.reply.status).toBe(200);
      expect(sample.reply.body).toEqual({ ok: false, reason: "10 秒内没有回应" });
      console.log(
        block(
          `挂起到超时（毫秒；真定时器，超时 ${String(DEFAULT_TUNING.commandTimeoutMs)}；单次上界 10500）`,
          [["验证连接", stats([sample.ms])]],
        ),
      );
      expect(sample.ms, "单次上界 10.5 秒").toBeLessThan(VERIFY_CEILING_MS);
    } finally {
      // 这一台留在库里的话，现场的验活一轮探到它就挂在现场的假定时器上，永远收不了场（2026-12-01 调试实弹）：量完就移除。
      if (hanging !== "") {
        await call(app.app, SERVERS.member(hanging), { method: "DELETE", cookie }).catch(
          () => undefined,
        );
      }
      await app.servers.service.shutdown();
      await app.queue.service.shutdown();
      await app.sessions.service.shutdown();
    }
  }, 30_000);
});

describe("后台：一轮验活（不在请求路径上，量了只记）", () => {
  it("配了档案的服务器再添 5 台，一轮的时长连量 5 轮", async () => {
    for (let i = 0; i < 5; i += 1) {
      await profiled(
        stage,
        { user: "deploy", host: `perf-ka-${String(i)}.example`, port: 22 },
        `perf-keepalive-${String(i)}`,
      );
    }
    const count = await settingsCount(db());
    const callsBefore = stage.fake.calls.length;
    const times: number[] = [];
    for (let i = 0; i < 5; i += 1) times.push(await timed(() => stage.runRound()));
    // 一轮一台一条 true：五轮里假执行器收到的条数对得上。
    expect(stage.fake.calls.length - callsBefore).toBe(count * 5);
    console.log(
      block(
        `后台 验活一轮（毫秒；${String(count)} 台配了档案；假执行器立刻落定；预算是台数 × 至多 10 秒）`,
        [
          ["一轮", stats(times)],
          ["每台", stats(times.map((ms) => ms / count))],
        ],
      ),
    );
  }, 60_000);
});
