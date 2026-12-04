import type { DatabaseHandle } from "@nexus/db";
import { createTestDatabase } from "./testing/kit.ts";
import {
  DATA_MAP,
  readMap,
  TWO_PATHS,
  auditRound,
  measureRound,
} from "./testing/data-map-stage.ts";
import { declaration, stageDeploy, type DeployStage } from "./testing/deploy-stage.ts";
import { bindingIdOf, releaseIdOf } from "./testing/deploy-tables.ts";
import { fresh, ownHost } from "./testing/deploy-flow.ts";
import {
  allStatus,
  block,
  conditions,
  fireTimes,
  type Named,
  oneSample,
  type Sample,
  stats,
  steady,
  timed,
} from "./testing/perf-kit.ts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * 实测（设计 13「预算」；任务书 §10.3：读接口 p95 ≤ 100 毫秒、刷新 ≤ 200 毫秒；审查 D-05 后补，2026-12-04 T-0097）。
 * 数字抄进模块卡的「实测」，断言只设「不离谱」的宽线，不当验收。
 * 读接口每条 20 个样本，计时用 performance.now()，从发请求到读完回应；每条先暖机 3 次、不计。
 * 刷新量两个数：请求自己的用时（202，只踢一轮、不等结果——设计预算说的是这一个）和从发请求到那一轮落地（whenIdle）的墙钟。
 * 一轮的用时是直接调 runRound 加 whenIdle 的墙钟，各量 10 次。执行器是仓里的数据服务器套假执行器：一条命令立刻落定，
 * 所以一轮量到的是平台自己那一段（读声明和顶层名字的真 git、读写库、有界池），不含一回 ssh——真机上那一段待真机量。
 * 住在量测套件，由 pnpm gate:perf 单独跑，不进合并闸（AGENTS.md「量测」）。
 */

const SAMPLES = 20;
const WARMUP = 3;
const ROUNDS = 10;
/** 垫底：12 个工程发到 6 台服务器上（每台两个落点——一条命令里的两组），读接口的聚合和一轮的分组才有分量。 */
const FILLER_PROJECTS = 12;
const FILLER_SERVERS = 6;
/** 宽线：满载的机器上也要过。实测值远低于它，见模块卡。 */
const WIDE_MS = 2_000;

let database: DatabaseHandle;
let stage: DeployStage;
let header = "";

/** 一个带两份声明的工程发到一台已有的服务器上，等发成即量落地。 */
async function deployOn(prefix: string, serverId: string): Promise<string> {
  const projectId = await stage.alice.newProject(fresh(`${prefix}-proj`));
  await stage.pushFiles(projectId, {
    "nexus.deploy.json": declaration(),
    "nexus.data.json": TWO_PATHS,
    "README.md": "# hello\n",
  });
  const bindingId = bindingIdOf(await stage.chief.bind(projectId, serverId));
  releaseIdOf(await stage.alice.release(bindingId));
  await stage.settled();
  return projectId;
}

const callsOn = (script: "measure" | "audit"): number =>
  stage.dataFake.calls.filter((call) => call.script === script).length;

beforeAll(async () => {
  header = await conditions();
  database = await createTestDatabase();
  stage = await stageDeploy(database.db);
  const servers: string[] = [];
  for (let index = 0; index < FILLER_SERVERS; index += 1) {
    servers.push(
      await stage.chief.server(fresh(`perf-srv-${String(index)}`), {
        connection: ownHost(`perf-${String(index)}`),
      }),
    );
  }
  for (let index = 0; index < FILLER_PROJECTS; index += 1) {
    await deployOn(`perf-${String(index)}`, servers[index % FILLER_SERVERS] as string);
  }
}, 180_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

describe("数据地图：读接口、刷新、一轮的用时", () => {
  it(`垫底 ${String(FILLER_PROJECTS)} 个工程、${String(FILLER_SERVERS)} 台服务器：每处都量过、审计过`, async () => {
    console.log(`PERF 条件 ${header}`);
    const map = await readMap(stage, stage.alice);
    expect(map.projects).toHaveLength(FILLER_PROJECTS);
    const locations = map.projects.flatMap((project) => project.locations);
    expect(locations).toHaveLength(FILLER_PROJECTS);
    expect(locations.every((location) => location.measuredAt !== "")).toBe(true);
    expect(locations.every((location) => location.audit.checkedAt !== "")).toBe(true);
    // 发成即量是一条绑定量一次：12 次发成，12 条量文件的命令、12 条审计的命令。
    expect(callsOn("measure")).toBe(FILLER_PROJECTS);
    expect(callsOn("audit")).toBe(FILLER_PROJECTS);
  }, 60_000);

  it(`读接口（预算 p95 ≤ 100 毫秒）：整份地图、按编号取一个工程，各 ${String(SAMPLES)} 个样本`, async () => {
    const whole = await fireTimes(SAMPLES + WARMUP, () => stage.alice.request(DATA_MAP.root));
    allStatus(whole, 200);
    const projectId = (await readMap(stage, stage.alice)).projects[0]?.projectId ?? "";
    const one = await fireTimes(SAMPLES + WARMUP, () =>
      stage.alice.request(`${DATA_MAP.root}?projectId=${projectId}`),
    );
    allStatus(one, 200);
    const measured: Named[] = [
      ["整份地图", stats(steady(whole, WARMUP))],
      ["按编号取一个工程", stats(steady(one, WARMUP))],
    ];
    console.log(block("数据地图 读接口（毫秒；预算 p95 ≤ 100）", measured));
    for (const [, numbers] of measured) expect(numbers.p95, "宽线").toBeLessThan(WIDE_MS);
  }, 60_000);

  it(`刷新（预算 ≤ 200 毫秒）：请求自己的用时、从请求到那一轮落地，各 ${String(SAMPLES)} 个样本`, async () => {
    const requests: Sample[] = [];
    const settled: number[] = [];
    const before = callsOn("measure");
    for (let index = 0; index < SAMPLES + WARMUP; index += 1) {
      const startedAt = performance.now();
      const request = await oneSample(() =>
        stage.alice.request(DATA_MAP.refresh, { method: "POST" }),
      );
      requests.push(request);
      await stage.app.dataMap.service.whenIdle();
      settled.push(performance.now() - startedAt);
    }
    allStatus(requests, 202);
    // 每一样本都是真的一轮：6 台服务器各多一条量文件的命令；审计照旧按自己的节拍，刷新不踢它。
    expect(callsOn("measure") - before).toBe((SAMPLES + WARMUP) * FILLER_SERVERS);
    const measured: Named[] = [
      ["刷新的请求（202）", stats(steady(requests, WARMUP))],
      ["刷新到这一轮落地", stats(settled.slice(WARMUP))],
    ];
    console.log(block("数据地图 刷新（毫秒；预算 ≤ 200 指请求自己那一个）", measured));
    for (const [, numbers] of measured) expect(numbers.p95, "宽线").toBeLessThan(WIDE_MS);
  }, 120_000);

  it(`一轮的用时：测量轮、审计轮各 ${String(ROUNDS)} 次`, async () => {
    const measure: number[] = [];
    const audit: number[] = [];
    const measureBefore = callsOn("measure");
    const auditBefore = callsOn("audit");
    for (let index = 0; index < ROUNDS; index += 1) {
      measure.push(await timed(() => measureRound(stage)));
      audit.push(await timed(() => auditRound(stage)));
    }
    expect(callsOn("measure") - measureBefore).toBe(ROUNDS * FILLER_SERVERS);
    expect(callsOn("audit") - auditBefore).toBe(ROUNDS * FILLER_SERVERS);
    const measured: Named[] = [
      ["测量一轮", stats(measure)],
      ["审计一轮", stats(audit)],
    ];
    console.log(
      block(
        `数据地图 一轮（毫秒；${String(FILLER_PROJECTS)} 处落点、${String(FILLER_SERVERS)} 台服务器、并发 4）`,
        measured,
      ),
    );
    for (const [, numbers] of measured) expect(numbers.p95, "宽线").toBeLessThan(WIDE_MS);
  }, 120_000);
});
