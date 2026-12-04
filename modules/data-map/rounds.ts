import { createKeepalive, type Keepalive, type KeepaliveRound } from "@nexus/servers";
import { randomUUID } from "node:crypto";
import type { BindingShape } from "@nexus/deploy";
import { auditServer, type NamesCache } from "./audit.ts";
import { measureServer, type DeclarationCache } from "./measure.ts";
import type { DataMapContext, Round } from "./shared.ts";

/**
 * 两个定时轮、有界的并发、发成即量、关停（规格 DM-31、DM-36、DM-37、DM-43；设计 13「两个定时轮」，2026-12-04 T-0097）。
 * 定时器、互斥、重估、关停借服务器模块出口上的 createKeepalive（接口同发布模块的探测）：这里只管一轮做什么。
 *
 *   测量轮：每轮结束后约 60 秒下一轮；每轮开始先写 data_map_rounds.started_at（generatedAt 的出处）。
 *   审计轮：每轮结束后约 5 分钟；不写 started_at。
 * 约不约只看「有没有发成过的绑定」（停用的也算）：问发布模块出口上的全量绑定清单 allBindings，不读别家的表
 * （2026-12-04 审查 D-04，ADR 0006 决定 1：模块之间只认调出口、订事件、引用约束三种关系；原先仓储里有一条对发布模块
 * 绑定表的 EXISTS）——和验活「没钥匙不约」相反：这里要把「没配钥匙」如实写到每一处的 problem 上，没钥匙时一轮立刻结束，
 * 代价可以不计（编排者裁决）。调用点：启动后、发成即量之后、每一轮结束后（createKeepalive 自己重估）。
 * 一轮里只量发成过的绑定，按服务器归组，每台服务器至多开一次执行器；服务器走有界池（裁决 4，缺省 4）。
 */

/** 发成过的绑定才量、才审计：没发成过的上面还没有这个工程的数据（规格 DM-31）。 */
export const deployedOnly = (bindings: readonly BindingShape[]): BindingShape[] =>
  bindings.filter((binding) => binding.deployedCommit !== "");

/** 有发成过的绑定吗（停用的也算）：两个定时轮约不约看它，和一轮量谁是同一把尺子。 */
export const anyDeployed = (bindings: readonly BindingShape[]): boolean =>
  deployedOnly(bindings).length > 0;

export function groupByServer(bindings: readonly BindingShape[]): Map<string, BindingShape[]> {
  const byServer = new Map<string, BindingShape[]>();
  for (const binding of bindings)
    byServer.set(binding.serverId, [...(byServer.get(binding.serverId) ?? []), binding]);
  return byServer;
}

/** 有界池：几台同时跑、至多 limit 台；一台出错只影响这一台（记日志，别的照常——规格 DM-31）。 */
export async function pooled(
  servers: readonly string[],
  limit: number,
  one: (serverId: string) => Promise<void>,
  onError: (serverId: string, err: unknown) => void,
): Promise<void> {
  const queue = [...servers];
  const workers = Array.from({ length: Math.max(1, Math.min(limit, queue.length)) }, async () => {
    for (let serverId = queue.shift(); serverId !== undefined; serverId = queue.shift()) {
      try {
        await one(serverId);
      } catch (err) {
        onError(serverId, err);
      }
    }
  });
  await Promise.all(workers);
}

export interface Rounds {
  measure: Keepalive;
  audit: Keepalive;
  /** 发成即量：对这一条绑定所在的那台服务器只带它一条，量一次、审计一次，再叫两个定时器重估。抛错只记日志、不往外抛。 */
  onReleaseSucceeded(input: { bindingId: string }): Promise<void>;
  /** 发成即量此刻有没有在跑的（关停要等它、测试要等它）。 */
  whenSettled(): Promise<void>;
  shutdown(): Promise<void>;
}

/**
 * 借来的 createKeepalive 自己会记两句话（整轮抛了、读不出该不该约），原话说的是「验活」——那是服务器模块的轮。
 * 数据地图的两个轮经这一层记，前面带上是哪个轮，日志里认得出是谁（2026-12-04 T-0097）。
 */
const roundLog = (
  log: DataMapContext["deps"]["log"],
  name: string,
): DataMapContext["deps"]["log"] => ({
  warn: (info, message) => log.warn(info, `${name}：${message}`),
  error: (info, message) => log.error(info, `${name}：${message}`),
  ...(log.debug === undefined
    ? {}
    : { debug: (info, message) => log.debug?.(info, `${name}：${message}`) }),
});

export function createRounds(ctx: DataMapContext): Rounds {
  const { db, repo, timers, tuning, log } = ctx.deps;
  // 约不约只问发布模块的清单，不问仓储（2026-12-04 审查 D-04）：读的是一张小表，不值得为它再开一条查别家表的路。
  const shouldRun = async (): Promise<boolean> => anyDeployed(await ctx.deps.allBindings());

  async function runMeasure(round: Round, only: readonly BindingShape[]): Promise<void> {
    const cache: DeclarationCache = new Map();
    const byServer = groupByServer(only);
    await pooled(
      [...byServer.keys()],
      tuning.concurrency,
      (serverId) => measureServer(ctx, round, serverId, byServer.get(serverId) ?? [], cache),
      (serverId, err) =>
        log.error({ err, serverId, roundId: round.roundId }, "这一轮测量里这台服务器没有跑完"),
    );
  }

  async function runAudit(round: Round, only: readonly BindingShape[]): Promise<void> {
    const cache: NamesCache = new Map();
    const byServer = groupByServer(only);
    await pooled(
      [...byServer.keys()],
      tuning.concurrency,
      (serverId) => auditServer(ctx, round, serverId, byServer.get(serverId) ?? [], cache),
      (serverId, err) =>
        log.error({ err, serverId, roundId: round.roundId }, "这一轮审计里这台服务器没有跑完"),
    );
  }

  const measure: Keepalive = createKeepalive({
    runRound: async (round: KeepaliveRound) => {
      // 每轮开始先记一笔：一轮里一台服务器都没连上也算一轮（generatedAt 从各落点的 measured_at 推不出来）。
      await repo.markRoundStarted(db, ctx.now());
      if (round.signal.aborted) return;
      await runMeasure(round, deployedOnly(await ctx.deps.allBindings()));
    },
    shouldRun,
    timers,
    keepaliveMs: tuning.measureRoundMs,
    shutdownWaitMs: tuning.shutdownWaitMs,
    log: roundLog(log, "测量轮"),
  });
  const audit: Keepalive = createKeepalive({
    runRound: async (round: KeepaliveRound) =>
      runAudit(round, deployedOnly(await ctx.deps.allBindings())),
    shouldRun,
    timers,
    keepaliveMs: tuning.auditRoundMs,
    shutdownWaitMs: tuning.shutdownWaitMs,
    log: roundLog(log, "审计轮"),
  });

  /** 发成即量在跑的那几次：关停要中止它们、等它们；测试用 whenSettled 等结果落地。 */
  const settling = new Set<Promise<void>>();
  const controllers = new Set<AbortController>();
  let stopping = false;
  const whenSettled = async (): Promise<void> => {
    for (const flight of settling) await flight;
  };

  return {
    measure,
    audit,
    onReleaseSucceeded(input) {
      const flight = (async () => {
        const controller = new AbortController();
        controllers.add(controller);
        try {
          if (stopping || controller.signal.aborted) return;
          // 从全部绑定里取此刻的这一条：发成的事务已提交，绑定上已是新的提交（设计 13「发成即量」）。
          const binding = (await ctx.deps.allBindings()).find(
            (candidate) => candidate.id === input.bindingId,
          );
          if (binding === undefined || binding.deployedCommit === "") return;
          const round: Round = { signal: controller.signal, roundId: randomUUID() };
          const only = [binding];
          await runMeasure(round, only);
          await runAudit(round, only);
          // 多了一条发成过的绑定：该约而没约的定时器约上（启动时一条发成过的绑定都没有的场合）。
          await measure.sync();
          await audit.sync();
        } catch (err) {
          // 回调不等待、抛错只记日志：发布的成败不看它（规格 DM-31「量不成不影响发布结果」）。
          log.error({ err, bindingId: input.bindingId }, "发成即量没有跑完");
        } finally {
          controllers.delete(controller);
        }
      })();
      settling.add(flight);
      void flight.finally(() => settling.delete(flight));
      return flight;
    },
    whenSettled,
    async shutdown() {
      stopping = true;
      await measure.shutdown();
      await audit.shutdown();
      for (const controller of controllers) controller.abort();
      await whenSettled();
    },
  };
}
