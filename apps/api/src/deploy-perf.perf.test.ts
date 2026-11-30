import { createFakeFiles } from "@nexus/deploy";
import type { DatabaseHandle } from "@nexus/db";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  bindNew,
  instrumentedFake,
  outcomeOf,
  seedProject,
  type TrueMark,
} from "./testing/deploy-perf-kit.ts";
import { declaration, stageDeploy, type DeployStage } from "./testing/deploy-stage.ts";
import { bindingIdOf, bindingRow, deployEvents, releaseIdOf } from "./testing/deploy-tables.ts";
import { countingGit, fresh, ownHost, realDirs } from "./testing/deploy-flow.ts";
import { createTestDatabase } from "./testing/kit.ts";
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

/**
 * 实测（设计 06b「预算」；任务书 §10.3：读接口 p95 ≤ 100 毫秒、写接口 ≤ 200 毫秒；预检、发起是例外：整条请求
 * p95 ≤ 3 秒、单次上界 10.5 秒，发起里落库那一段仍 ≤ 200 毫秒）。数字抄进模块卡的「实测」，断言只设「不离谱」的宽线。
 * 每条路由 20 个样本（发起 10 个），计时用 performance.now()，从发请求到读完回应；每条先暖机 3 次、不计。
 * 现场是假执行器套假服务器：远端那一条 true 立刻落定，所以预检、发起量到的是本地那一段（几回只读的真 git、
 * 读写库、发事件）加路由自己的开销，不含一回 ssh 的握手——真机上那一段待真机量。这台机器做得到就落真目录
 * （真 tar 解包、真符号链接）。git 是真的，每条预检起几回 git 一并记下。
 * 每条发布用自己的工程和主机：假服务器的真目录按工程分、不按主机分（<根>/srv/apps/<工程编号>/current），同一个工程
 * 发到第二台主机时 current 已经在，Windows 上改名盖不住已有的链接（EPERM，2026-12-01 调试实弹）——每条都是第一次切换。
 * 回退模式的预检和一键回退在 deploy-perf-rollback.perf.test.ts（那里用内存态的假服务器）。
 * 住在量测套件，由 pnpm gate:perf 单独跑，不进合并闸（2026-12-01 T-0059）。
 */

const SAMPLES = 20;
const WARMUP = 3;
/** 发起的样本数：每一样本是一条真的发布，压着数。 */
const LAUNCHES = 10;
/** 宽线：满载的机器上也要过。实测值远低于它，见模块卡。 */
const WIDE_MS = 2_000;
/** 预检、发起的单次上界（10 秒超时加收进程的余量）。 */
const REQUEST_CEILING_MS = 10_500;

/**
 * 带迁移的声明。deploy-flow 的 MIGRATING 写的是 `node dist/migrate.js`：落真目录时列出、执行两条命令是真的在发布目录里
 * 跑的（sh -c），那个文件不存在，迁移那一步会败在「列不出来」（2026-12-01 调试实弹）——这里用系统里都有的 ls 和 true。
 */
const MIGRATING = declaration({
  migrations: { dir: "migrations", list: "ls migrations", apply: "true" },
});

/** 一条发过的绑定：自己的工程、自己的服务器。 */
interface Launched {
  projectId: string;
  serverId: string;
  bindingId: string;
}

let database: DatabaseHandle;
let stage: DeployStage;
let mark: TrueMark;
let git: ReturnType<typeof countingGit>;
let header = "";
const db = () => database.db;
/** 落真目录，还是这台机器缺 tar、sh 或建不了符号链接、只能在内存里演（能力探针在 deploy-flow.ts）。 */
const mode = realDirs
  ? "真目录：真 tar 解包、真符号链接"
  : "内存态：这台机器缺 tar、sh 或建不了符号链接";

/** 发过的绑定（第 0 条是冷的那一条）和发成过的发布编号。 */
let launched: Launched[] = [];
let succeeded: string[] = [];

beforeAll(async () => {
  header = await conditions();
  database = await createTestDatabase();
  const dataDir = await mkdtemp(join(tmpdir(), "nexus-deploy-perf-"));
  const files = realDirs ? createFakeFiles(join(dataDir, "server")) : undefined;
  const wired = instrumentedFake(files);
  mark = wired.mark;
  git = countingGit();
  stage = await stageDeploy(database.db, {
    dataDir,
    ...(files === undefined ? {} : { files }),
    fake: wired.fake,
    executor: wired.executor,
    git: git.runner,
  });
}, 60_000);

afterAll(async () => {
  await stage.close();
  await database.close();
});

/** 发起一条、等它收场，三个用时：整条请求、远端那一条 true 回来到收到 202（落库那一段的上界）、从发起到收场。 */
async function launchOnce(
  bindingId: string,
  serial: number,
): Promise<{
  whole: number;
  afterTrue: number;
  total: number;
}> {
  // 每次发起前拨一秒：应用的时钟是冻结的，不拨的话每条发布记录的发起时刻都相同，清单「新的在前」和
  // 「上一次发成的」查找都退化成按编号比大小（持续集成 #60 实弹，deploy-steps 的收尾用例同款处理）。
  stage.clock.tick(1_000);
  const startedAt = performance.now();
  const reply = await stage.alice.release(bindingId, `perf-release-${String(serial)}`);
  const answered = performance.now();
  expect(reply.status, JSON.stringify(reply.body)).toBe(202);
  const id = releaseIdOf(reply);
  await stage.settled();
  const finished = performance.now();
  const outcome = await outcomeOf(stage, id);
  expect(outcome.startsWith("succeeded"), `这条发布要发成了，后面的数才算数：${outcome}`).toBe(
    true,
  );
  succeeded.push(id);
  return {
    whole: answered - startedAt,
    afterTrue: answered - mark.at,
    total: finished - startedAt,
  };
}

/** 备一个带声明的工程、登记一台、绑上：每条发布一份。 */
async function launchable(prefix: string): Promise<Launched> {
  const project = await seedProject(stage, prefix, declaration());
  const { serverId, bindingId } = await bindNew(stage, project.projectId, prefix);
  return { projectId: project.projectId, serverId, bindingId };
}

describe("发起（整条请求同预检的例外；落库那一段 ≤ 200 毫秒）", () => {
  it(`十一条绑定各在自己的工程和服务器上：第 0 条是冷的（单列），后 ${String(LAUNCHES)} 条每条等上一条收场`, async () => {
    console.log(`PERF 条件 ${header}；假服务器${mode}`);
    for (let i = 0; i <= LAUNCHES; i += 1) {
      launched.push(await launchable(`perf-launch-${String(i)}`));
    }
    const cold = await launchOnce(launched[0]?.bindingId ?? "", 0);
    const whole: number[] = [];
    const afterTrue: number[] = [];
    const total: number[] = [];
    for (let i = 1; i <= LAUNCHES; i += 1) {
      const one = await launchOnce(launched[i]?.bindingId ?? "", i);
      whole.push(one.whole);
      afterTrue.push(one.afterTrue);
      total.push(one.total);
    }
    const requestStats = stats(whole);
    const writeStats = stats(afterTrue);
    console.log(
      block("发起 整条请求（毫秒；预算 p95 ≤ 3000、单次上界 10500）", [
        ["发起", requestStats],
        ["冷的第一条", stats([cold.whole])],
      ]),
    );
    console.log(
      block("发起 远端那一条 true 回来到收到 202（毫秒；落库那一段在里头；预算 ≤ 200）", [
        ["发起", writeStats],
        ["冷的第一条", stats([cold.afterTrue])],
      ]),
    );
    console.log(
      block(`后台 一条发布从发起到收场（毫秒；只记不拦；${mode}）`, [
        ["一条发布", stats(total)],
        ["冷的第一条", stats([cold.total])],
      ]),
    );
    expect(requestStats.p95).toBeLessThan(REQUEST_CEILING_MS);
    expect(writeStats.p95).toBeLessThan(WIDE_MS);
  }, 180_000);
});

describe("读接口与写接口的 p95", () => {
  it("建绑定 20 次（每次一台新服务器）；清单里三十多条绑定、十几条发布记录时读四条；再量改开关、停用、恢复、移除", async () => {
    const { alice, chief } = stage;
    const projectId = launched[1]?.projectId ?? "";
    const serverIds: string[] = [];
    for (let i = 0; i < SAMPLES + WARMUP; i += 1) {
      serverIds.push(
        await chief.server(fresh("perf-write-srv"), { connection: ownHost("perf-write") }),
      );
    }
    const bound = await fireTimes(SAMPLES + WARMUP, (i) =>
      chief.bind(projectId, serverIds[i] ?? ""),
    );
    allStatus(bound, 201);
    const writable = bound.map((sample) => bindingIdOf(sample.reply));

    const reads: Named[] = [];
    const bindingRuns = await fireTimes(SAMPLES + WARMUP, () => alice.listBindings());
    allStatus(bindingRuns, 200);
    reads.push(["绑定清单", stats(steady(bindingRuns, WARMUP))]);
    const releaseRuns = await fireTimes(SAMPLES + WARMUP, () => alice.releases());
    allStatus(releaseRuns, 200);
    reads.push(["发布记录清单", stats(steady(releaseRuns, WARMUP))]);
    const sample = succeeded[0] ?? "";
    const detailRuns = await fireTimes(SAMPLES + WARMUP, () => alice.detail(sample));
    allStatus(detailRuns, 200);
    reads.push(["读一条发布", stats(steady(detailRuns, WARMUP))]);
    const logRuns = await fireTimes(SAMPLES + WARMUP, () => alice.log(sample));
    allStatus(logRuns, 200);
    reads.push(["读日志", stats(steady(logRuns, WARMUP))]);
    const bindingList = bindingRuns.at(-1)?.reply.body as { bindings: unknown[] };
    const releaseList = releaseRuns.at(-1)?.reply.body as { releases: unknown[] };
    console.log(
      block(
        `发布模块 读接口（毫秒；清单里 ${String(bindingList.bindings.length)} 条绑定、${String(releaseList.releases.length)} 条发布记录；预算 p95 ≤ 100）`,
        reads,
      ),
    );

    const writes: Named[] = [];
    writes.push(["建绑定", stats(steady(bound, WARMUP))]);
    const flag = writable[0] ?? "";
    const autoRuns = await fireTimes(SAMPLES + WARMUP, (i) => chief.autoRelease(flag, i % 2 === 0));
    allStatus(autoRuns, 200);
    // 收在关：开着自动发布、又待发布的绑定，后面每一轮探测都会自己发起发布。
    expect((await chief.autoRelease(flag, false)).status).toBe(200);
    expect(await deployEvents(db(), "deploy.binding.updated", flag)).toHaveLength(
      SAMPLES + WARMUP + 1,
    );
    writes.push(["改自动发布开关", stats(steady(autoRuns, WARMUP))]);

    // 停用、恢复得交替：值没变的那一次不写、不发，连着两次停重量到的是空转。
    const toggled = writable[1] ?? "";
    const off: Sample[] = [];
    const on: Sample[] = [];
    for (let i = 0; i < SAMPLES + WARMUP; i += 1) {
      off.push(await oneSample(() => chief.disable(toggled)));
      on.push(await oneSample(() => chief.enable(toggled)));
    }
    allStatus(off, 200);
    allStatus(on, 200);
    expect(await deployEvents(db(), "deploy.binding.updated", toggled)).toHaveLength(
      (SAMPLES + WARMUP) * 2,
    );
    writes.push(["停用", stats(steady(off, WARMUP))]);
    writes.push(["恢复", stats(steady(on, WARMUP))]);

    const removed = await fireTimes(SAMPLES + WARMUP, (i) => chief.remove(writable[i] ?? ""));
    allStatus(removed, 200);
    writes.push(["移除绑定", stats(steady(removed, WARMUP))]);
    console.log(block("发布模块 写接口（毫秒；预算 p95 ≤ 200）", writes));

    for (const [name, measured] of [...reads, ...writes]) {
      expect(measured.p95, name).toBeLessThan(WIDE_MS);
    }
  }, 120_000);
});

describe("后台：一轮探测（不在请求路径上，量了只记）", () => {
  async function rounds(count: number): Promise<{ times: number[]; gitPerRound: number }> {
    const before = git.count();
    const times: number[] = [];
    for (let i = 0; i < count; i += 1) times.push(await timed(() => stage.runRound()));
    return { times, gitPerRound: (git.count() - before) / count };
  }

  // 排在预检那一组之前：那时库里只有十一条发成过的绑定，停用几条就是几台，台数说得清。
  it("有可探绑定的服务器 5 台、10 台，各连量 5 轮", async () => {
    // 可探的是「启用、发成过、声明在手」。十一条里：冷的那一条先停用，再停后五条就是 5 台，恢复后是 10 台。
    // 每条绑定自己的工程：停用的工程不再读最新提交，所以一轮里 git 的回数跟着台数走。
    const cold = launched[0];
    const rest = launched.slice(6);
    const disable = async (id: string): Promise<void> => {
      expect((await stage.chief.disable(id)).status).toBe(200);
    };
    const enable = async (id: string): Promise<void> => {
      expect((await stage.chief.enable(id)).status).toBe(200);
    };
    if (cold !== undefined) await disable(cold.bindingId);
    for (const one of rest) await disable(one.bindingId);
    const five = await rounds(5);
    for (const one of rest) await enable(one.bindingId);
    const ten = await rounds(5);
    // 十轮下来十台都探成了健康。
    for (const one of launched.slice(1)) {
      expect((await bindingRow(db(), one.bindingId))?.health).toBe("healthy");
    }
    console.log(
      block(
        `后台 一轮探测（毫秒；5 台那几轮每轮 ${String(five.gitPerRound)} 回 git，10 台那几轮每轮 ${String(ten.gitPerRound)} 回——有启用绑定的工程各一回；状态命令假服务器立刻落定；只记不拦）`,
        [
          ["5 台", stats(five.times)],
          ["10 台", stats(ten.times)],
        ],
      ),
    );
  }, 60_000);
});

describe("预检（预算的例外：p95 ≤ 3 秒，单次上界 10.5 秒）", () => {
  it("release 模式：带声明的工程（发成过之后）、带迁移预告的工程（第一次发布列目录、发成过后比两个提交），每条 20 次", async () => {
    const { alice } = stage;
    /** 这一组里每条请求平均起几回 git。 */
    const perRequest = (before: number, requests: number): number =>
      (git.count() - before) / requests;
    const preflightOf = (reply: Sample["reply"]): Record<string, unknown> =>
      (reply.body as { preflight: Record<string, unknown> }).preflight;

    const gitPlain = git.count();
    const plainRuns = await fireTimes(SAMPLES + WARMUP, (i) =>
      alice.preflight(launched[(i % LAUNCHES) + 1]?.bindingId ?? ""),
    );
    allStatus(plainRuns, 200);
    for (const { reply } of plainRuns) expect(preflightOf(reply).deployable).toBe(true);
    const plainGit = perRequest(gitPlain, plainRuns.length);

    const migrating = await seedProject(stage, "perf-migrating", MIGRATING, {
      "migrations/001_a.sql": "-- a\n",
    });
    const migratingBinding = await bindNew(stage, migrating.projectId, "perf-migrating");
    const gitFirst = git.count();
    const firstRuns = await fireTimes(SAMPLES + WARMUP, () =>
      alice.preflight(migratingBinding.bindingId),
    );
    allStatus(firstRuns, 200);
    for (const { reply } of firstRuns) {
      expect(preflightOf(reply)).toMatchObject({
        deployable: true,
        pendingMigrations: ["migrations/001_a.sql"],
      });
    }
    const firstGit = perRequest(gitFirst, firstRuns.length);

    // 发成一次、默认分支再加一个迁移：预告从「列目录」变成「比两个提交」。
    stage.clock.tick(1_000);
    const id = releaseIdOf(await alice.release(migratingBinding.bindingId));
    await stage.settled();
    const outcome = await outcomeOf(stage, id);
    expect(outcome.startsWith("succeeded"), `带迁移预告的那条发布没有发成：${outcome}`).toBe(true);
    await stage.pushFiles(migrating.projectId, { "migrations/002_b.sql": "-- b\n" });
    const gitLater = git.count();
    const laterRuns = await fireTimes(SAMPLES + WARMUP, () =>
      alice.preflight(migratingBinding.bindingId),
    );
    allStatus(laterRuns, 200);
    for (const { reply } of laterRuns) {
      expect(preflightOf(reply)).toMatchObject({
        deployable: true,
        pendingMigrations: ["migrations/002_b.sql"],
      });
    }
    const laterGit = perRequest(gitLater, laterRuns.length);

    const summary: Named[] = [
      ["带声明的工程", stats(steady(plainRuns, WARMUP))],
      ["带迁移预告，第一次发布", stats(steady(firstRuns, WARMUP))],
      ["带迁移预告，发成过后", stats(steady(laterRuns, WARMUP))],
    ];
    console.log(
      block(
        `预检 release 模式（毫秒；每条起 git ${String(plainGit)} / ${String(firstGit)} / ${String(laterGit)} 回；远端一条 true 假执行器立刻落定；预算 p95 ≤ 3000、单次上界 10500）`,
        summary,
      ),
    );
    for (const [name, measured] of summary) {
      expect(measured.p95, name).toBeLessThan(REQUEST_CEILING_MS);
    }
  }, 120_000);
});
