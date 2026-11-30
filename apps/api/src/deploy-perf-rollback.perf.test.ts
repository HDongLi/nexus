import type { DatabaseHandle } from "@nexus/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  instrumentedFake,
  outcomeOf,
  twoVersions,
  type TrueMark,
  type TwoVersions,
} from "./testing/deploy-perf-kit.ts";
import { stageDeploy, type DeployStage } from "./testing/deploy-stage.ts";
import { releaseIdOf, releaseRow } from "./testing/deploy-tables.ts";
import { countingGit } from "./testing/deploy-flow.ts";
import { createTestDatabase } from "./testing/kit.ts";
import { allStatus, block, conditions, fireTimes, stats, steady } from "./testing/perf-kit.ts";

/**
 * 实测：回退模式的预检、一键回退的整条请求（设计 06b「预算」；2026-12-01 T-0059）。
 * 回退要先发成过两次才有目标。落真目录的现场在这台 Windows 开发机上第二次切换要改名盖住已有的符号链接，
 * 做不到（EPERM，见 deploy-real-dirs），所以那一份量测（deploy-perf.perf.test.ts）里量不了回退。这里用只在内存里演的
 * 假服务器（不落真目录）：预检和回退的请求路径不碰服务器上的目录——远端只有一条 true，落库是一句 INSERT 加一条事件，
 * 取码那一步仍是真 git 导出、解包只是内存里记一笔——两个现场对这几条路由等价。
 * 第二次切换起的真目录路径（切换的改名、收尾删目录）和它底下的七步用时，本机量不了，待 Linux。
 * 预算同发起：整条请求 p95 ≤ 3 秒、单次上界 10.5 秒，落库那一段 ≤ 200 毫秒。断言只设「不离谱」的宽线。
 * 住在量测套件，由 pnpm gate:perf 单独跑，不进合并闸。
 */

const SAMPLES = 20;
const WARMUP = 3;
/** 回退的样本数：每一样本是一条真的发布，压着数。 */
const ROLLBACKS = 10;
/** 宽线：满载的机器上也要过。实测值远低于它，见模块卡。 */
const WIDE_MS = 2_000;
const REQUEST_CEILING_MS = 10_500;

let database: DatabaseHandle;
let stage: DeployStage;
let mark: TrueMark;
let git: ReturnType<typeof countingGit>;
let header = "";
let two: TwoVersions;

beforeAll(async () => {
  header = await conditions();
  database = await createTestDatabase();
  const wired = instrumentedFake(undefined);
  mark = wired.mark;
  git = countingGit();
  stage = await stageDeploy(database.db, {
    fake: wired.fake,
    executor: wired.executor,
    git: git.runner,
  });
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

describe("预检的 rollback 模式（预算的例外：p95 ≤ 3 秒，单次上界 10.5 秒）", () => {
  it(`发过两版之后 ${String(SAMPLES)} 次：要发的提交是上一次发成的那个`, async () => {
    console.log(`PERF 条件 ${header}；假服务器内存态（不落真目录）`);
    two = await twoVersions(stage, "perf-rollback");
    const before = git.count();
    const runs = await fireTimes(SAMPLES + WARMUP, () =>
      stage.alice.preflight(two.bindingId, "rollback"),
    );
    allStatus(runs, 200);
    for (const { reply } of runs) {
      const preflight = (reply.body as { preflight: Record<string, unknown> }).preflight;
      expect(preflight).toMatchObject({
        deployable: true,
        commit: two.first,
        fromCommit: two.second,
      });
    }
    const measured = stats(steady(runs, WARMUP));
    console.log(
      block(
        `预检 rollback 模式（毫秒；内存态；每条起 git ${String((git.count() - before) / runs.length)} 回；远端一条 true 假执行器立刻落定；预算 p95 ≤ 3000、单次上界 10500）`,
        [["回退的预检", measured]],
      ),
    );
    expect(measured.p95).toBeLessThan(REQUEST_CEILING_MS);
  }, 60_000);
});

describe("一键回退（整条请求同预检的例外；落库那一段 ≤ 200 毫秒）", () => {
  it(`甲乙乒乓 ${String(ROLLBACKS)} 次，每次等上一条收场`, async () => {
    const whole: number[] = [];
    const afterTrue: number[] = [];
    const total: number[] = [];
    for (let i = 0; i < ROLLBACKS; i += 1) {
      // 每次发起前拨一秒，理由同 deploy-perf.perf.test.ts（冻结的时钟下发起时刻全相同）。
      stage.clock.tick(1_000);
      const startedAt = performance.now();
      const reply = await stage.alice.rollback(two.bindingId);
      const answered = performance.now();
      expect(reply.status, JSON.stringify(reply.body)).toBe(202);
      const id = releaseIdOf(reply);
      await stage.settled();
      const finished = performance.now();
      const row = await releaseRow(stage.db, id);
      if (row?.status !== "succeeded") {
        throw new Error(`这条回退没有发成：${await outcomeOf(stage, id)}`);
      }
      // 乒乓：上一次发成的、不是当前这个——偶数次回甲，奇数次回乙。
      expect(row?.commit).toBe(i % 2 === 0 ? two.first : two.second);
      whole.push(answered - startedAt);
      afterTrue.push(answered - mark.at);
      total.push(finished - startedAt);
    }
    const requestStats = stats(whole);
    const writeStats = stats(afterTrue);
    console.log(
      block("一键回退 整条请求（毫秒；内存态；预算 p95 ≤ 3000、单次上界 10500）", [
        ["一键回退", requestStats],
      ]),
    );
    console.log(
      block("一键回退 远端那一条 true 回来到收到 202（毫秒；落库那一段在里头；预算 ≤ 200）", [
        ["一键回退", writeStats],
      ]),
    );
    console.log(
      block("后台 一条回退从发起到收场（毫秒；内存态；只记不拦；待 Linux 上落真目录重量）", [
        ["一条回退", stats(total)],
      ]),
    );
    expect(requestStats.p95).toBeLessThan(REQUEST_CEILING_MS);
    expect(writeStats.p95).toBeLessThan(WIDE_MS);
  }, 60_000);
});
