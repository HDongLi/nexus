import {
  createKeepalive,
  ExecutorError,
  type Keepalive,
  type KeepaliveRound,
} from "@nexus/servers";
import { autoCheck } from "./auto.ts";
import { DEFAULT_BRANCH, readCommit } from "./declaration.ts";
import { BINDING_DOWN, BINDING_UP } from "./events.ts";
import { flipOf, healthOf, nextRounds, parseStatusLines, type StatusLine } from "./health.ts";
import type { ReleaseHooks } from "./release.ts";
import { remoteCommand, SCRIPTS, unitNameOf } from "./remote.ts";
import type { BindingRow } from "./repo.ts";
import { isUnreachableFamily } from "./sentences.ts";
import type { DeployContext } from "./shared.ts";

/**
 * 探测与待发布（规格 RL-28 到 RL-33；设计 06b「探测与待发布」，2026-11-30）。定时器、互斥、重估、关停借服务器模块
 * 出口上的 createKeepalive（接口同 06a 的验活）；这里只是一轮的三段，顺序固定：
 *   1. 待发布：有启用绑定的工程各读一次默认分支的最新提交（每工程至多一次 git），一个工程一个事务写 ahead；
 *   2. 自动发布兜底：开了开关、待发布的启用绑定逐条 autoCheck；
 *   3. 健康：每台有可探的绑定（启用、发成过）的服务器至多开一次执行器，一条状态命令问完，一台服务器一个事务落库。
 * 没配部署钥匙时照样约（待发布是本地的 git），只是第 3 段不跑。读路由不探：清单上的数都是库里的。
 */

export type Prober = Keepalive;

export function createProber(ctx: DeployContext, hooks: ReleaseHooks): Prober {
  return createKeepalive({
    runRound: (round) => runProbeRound(ctx, round, hooks),
    // 约不约只看「有没有启用的绑定」：待发布是本地的 git，不该因为没配部署钥匙停在旧值。
    shouldRun: () => ctx.deps.repo.hasEnabledBindings(ctx.deps.db),
    timers: ctx.deps.timers,
    keepaliveMs: ctx.deps.tuning.probeMs,
    shutdownWaitMs: ctx.deps.tuning.shutdownWaitMs,
    log: ctx.deps.log,
  });
}

/** 一条绑定此刻可探：启用、发成过、声明在手（端口和健康路径从它来）。 */
export const probeable = (binding: BindingRow): boolean =>
  binding.enabled && binding.deployedCommit !== "" && binding.deployedDeclaration !== null;

export async function runProbeRound(
  ctx: DeployContext,
  round: KeepaliveRound,
  hooks: ReleaseHooks,
): Promise<void> {
  const { db, repo } = ctx.deps;
  const bindings = await repo.listBindings(db, {});

  // ---- 1. 待发布 ----
  const heads = new Map<string, string>();
  const projects = new Set(bindings.filter((binding) => binding.enabled).map((b) => b.projectId));
  for (const projectId of projects) {
    try {
      const head = await readCommit(ctx.deps.git, ctx.deps.repoPathOf(projectId), DEFAULT_BRANCH);
      heads.set(projectId, head.commit);
      await db.transaction((tx) => repo.setAhead(tx, projectId, head.commit));
    } catch (err) {
      // 读不出只影响这个工程：它的绑定停在上一轮的 ahead（规格 RL-32）。
      ctx.deps.log.warn({ err, projectId, roundId: round.roundId }, "读默认分支的最新提交没有成");
    }
  }
  if (round.signal.aborted) return;

  // ---- 2. 自动发布兜底 ----
  for (const binding of bindings) {
    const head = heads.get(binding.projectId);
    if (head === undefined || !binding.autoRelease || !binding.enabled) continue;
    if (head !== binding.deployedCommit) await autoCheck(ctx, binding, head, hooks);
    if (round.signal.aborted) return;
  }

  // ---- 3. 健康 ----
  if (!ctx.deps.executor.configured) return;
  const byServer = new Map<string, BindingRow[]>();
  for (const binding of bindings) {
    if (!probeable(binding)) continue;
    byServer.set(binding.serverId, [...(byServer.get(binding.serverId) ?? []), binding]);
  }
  for (const [serverId, list] of byServer) {
    if (round.signal.aborted) return;
    try {
      await probeServer(ctx, round, serverId, list);
    } catch (err) {
      // 一台出错只影响这一台（规格 RL-28）。
      ctx.deps.log.error(
        { err, serverId, roundId: round.roundId },
        "这一轮探测里这台服务器没有跑完",
      );
    }
  }
}

/** 一台服务器：一条状态命令问完它上面所有可探的绑定，顺带验活，一个事务落库并发翻转的事件。 */
async function probeServer(
  ctx: DeployContext,
  round: KeepaliveRound,
  serverId: string,
  list: BindingRow[],
): Promise<void> {
  const { db, repo, servers, executor } = ctx.deps;
  const connection = await servers.connectionOf(serverId);
  let error: ExecutorError | undefined;
  let lines: Array<StatusLine | undefined> = [];
  if (connection === undefined) {
    // 没配连接档案就探不了：和连不上是同一个意思（规格 RL-29 的 unreachable）。
    error = new ExecutorError({ kind: "unreachable", exitCode: null, stderr: "", command: [] });
  } else {
    const args = list.flatMap((binding) => {
      const declaration = binding.deployedDeclaration;
      return declaration === null
        ? []
        : [unitNameOf(binding.projectId), String(declaration.port), declaration.healthPath];
    });
    try {
      const result = await executor.run(
        connection,
        remoteCommand(SCRIPTS.status, ...args),
        // 给的余量按绑定数算：每条至多 statusTimeoutMs。
        {
          timeoutMs: ctx.deps.tuning.statusTimeoutMs * list.length,
          signal: round.signal,
          traceId: round.roundId,
        },
      );
      ctx.deps.log.debug?.({ serverId, roundId: round.roundId, ...result }, "探测的状态命令回来了");
      lines = parseStatusLines(result.stdout);
    } catch (err) {
      if (!(err instanceof ExecutorError)) throw err;
      error = err;
      if (err.kind !== "aborted") {
        ctx.deps.log.warn({ err, serverId, roundId: round.roundId }, "探测的状态命令没有跑成");
      }
    }
  }
  // 关停中途（被中止）：不再记任何一条，状态停在上一轮。
  if (round.signal.aborted) return;

  // 顺带验活：只接「记」，不改 06a 的验活定时器。
  // 记的时候带上探的这一份档案（2026-11-30 T-0055，审查 D-01 之后 recordReachability 多了这个参数）：
  // 探在途时档案换了，服务器模块这一次就不记（同验活、验证连接）。没配档案的那台不调——它探不了不是连不上，
  // 上面的 unreachable 只是给绑定的健康用的；原先靠服务器模块里「这台有档案」的条件不写，现在等价。
  if (connection !== undefined) {
    if (error === undefined) {
      await servers.recordReachability(serverId, connection, "ok", round.roundId);
    } else if (isUnreachableFamily(error.kind)) {
      await servers.recordReachability(serverId, connection, "unreachable", round.roundId);
    }
  }

  const at = ctx.now();
  await db.transaction(async (tx) => {
    for (const [index, probed] of list.entries()) {
      // 锁住重读：这一轮里它被停用、或发成了新的一版，手里的结论就不再是它的，跳过。
      const current = await repo.lockBindingForCompare(tx, probed.id);
      if (
        current === undefined ||
        !current.enabled ||
        current.deployedCommit !== probed.deployedCommit ||
        current.deployedAt?.getTime() !== probed.deployedAt?.getTime()
      ) {
        continue;
      }
      const line = error === undefined ? lines[index] : undefined;
      const health = healthOf({ enabled: true, deployed: true, error, line });
      await repo.recordHealth(
        tx,
        current.id,
        {
          health,
          // 有这一行就记它自报的版本（没有自报是空串）；整条命令没成、这一行读不出，留着上一轮的。
          runningVersion: line === undefined ? current.runningVersion : line.version,
          unhealthyRounds: nextRounds(current.unhealthyRounds, health),
          lastHealthyAt: health === "healthy" ? at : current.lastHealthyAt,
        },
        at,
      );
      const flip = flipOf(current.unhealthyRounds, health);
      if (flip !== undefined) {
        await ctx.emit(
          tx,
          flip === "down" ? BINDING_DOWN : BINDING_UP,
          current.id,
          { bindingId: current.id, projectId: current.projectId, serverId },
          undefined,
        );
      }
    }
  });
}
