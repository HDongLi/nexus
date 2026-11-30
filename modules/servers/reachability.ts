import { SERVER_REACHABLE, SERVER_UNREACHABLE } from "./events.ts";
import {
  ExecutorError,
  reasonFor,
  type CommandResult,
  type Connection,
  type Executor,
} from "./executor.ts";
import type { KeepaliveRound } from "./keepalive.ts";
import type { Reachability } from "./repo.ts";
import { connectionOfRow, sameConnection } from "./settings.ts";
import type { ServersContext, VerifyResult } from "./shared.ts";

/**
 * 验证连接、探一台、记一次结果、验活一轮的骨架（规格 RL-20、RL-21、RL-60；设计 06a「验活」「用例」）。
 * 一轮分两层——「探」（起执行器、跑命令、分类）和「记」（recordReachability）：验活的「探」只跑一条 true；
 * 第二波的健康探测对同一台跑更长的命令，成了就是通的，直接拿同一个结果调 recordReachability。两层现在就分开。
 * 「记」认的是探的那一份档案：探和记之间隔着至多 10 秒，档案可能已经换了（2026-11-30 审查 D-01）。
 */

/**
 * 记一次结果的结局。flipped：状态翻了、发了事件；unchanged：状态没变，只挪了「最近一次验活的时刻」。
 * 其余三种是没记：gone 这台已经不在；profile_changed 探完之后档案换了（含清掉），这一次的结果不是这台现在的；
 * contended 两回都被人抢在前面改了状态。
 */
export type RecordOutcome = "flipped" | "unchanged" | "gone" | "profile_changed" | "contended";

/** 验活和验证连接跑的那一条：什么都不改（规格 RL-20、RL-21）。 */
const PROBE_COMMAND: readonly string[] = ["true"];

/** 探一台的结局：通（带着用了多少毫秒），或不通（带着执行器的错）。 */
export type Probe = { ok: true; latencyMs: number } | { ok: false; error: ExecutorError };

interface ProbeTrace {
  requestId?: string | undefined;
  roundId?: string | undefined;
}

/**
 * 探一台：用注入的单调时钟量用时。命令没跑成不出这个函数的错，回 ok 假带着 ExecutorError；
 * 执行器抛了别的错（接线错了）才往上抛。原始输出连同请求号或这一轮的编号写日志，不回接口（规格 RL-06）。
 * 被中止的那一次不记日志：那是关停，不是这台服务器的事。
 */
async function probe(
  ctx: ServersContext,
  executor: Executor,
  serverId: string,
  target: Connection,
  trace: ProbeTrace,
  signal: AbortSignal | undefined,
): Promise<Probe> {
  const started = ctx.deps.mono();
  try {
    const result: CommandResult = await executor.run(target, PROBE_COMMAND, {
      timeoutMs: ctx.deps.tuning.commandTimeoutMs,
      signal,
      traceId: trace.requestId,
    });
    ctx.record(serverId, trace, result, false);
    return { ok: true, latencyMs: Math.max(0, Math.round(ctx.deps.mono() - started)) };
  } catch (err) {
    if (!(err instanceof ExecutorError)) throw err;
    if (err.kind !== "aborted") {
      ctx.record(serverId, trace, { stdout: "", stderr: err.stderr, exitCode: err.exitCode }, true);
    }
    return { ok: false, error: err };
  }
}

/**
 * 验证连接（规格 RL-20）：不在回 not_found；没配档案或平台没配钥匙回 unconfigured；
 * 通了记 ok 回 latencyMs，不通记 unreachable 回一句人话。命令失败不出这个用例：结果就是「不通」。
 * 唯一的例外是平台自己用不了连服务器的工具（unavailable）：往上抛，路由回 500，日志点名。
 * 记的时候带上探的那一份档案：探在途时档案换了，这一次的结果不落库，只回给点的人——他点的是旧档案那一台
 * （2026-11-30 审查 D-01）。
 */
export async function verify(
  ctx: ServersContext,
  id: string,
  traceId: string | undefined,
): Promise<VerifyResult> {
  const { db, repo, executor } = ctx.deps;
  if ((await repo.findById(db, id)) === undefined) return { kind: "not_found" };
  const target = connectionOfRow(await repo.settingsOf(db, id));
  if (target === null || !executor.configured) return { kind: "unconfigured" };
  const result = await probe(ctx, executor, id, target, { requestId: traceId }, undefined);
  if (result.ok) {
    await recordReachability(ctx, id, target, "ok", traceId);
    return { kind: "ok", latencyMs: result.latencyMs };
  }
  if (result.error.kind === "unavailable") throw result.error;
  await recordReachability(ctx, id, target, "unreachable", traceId);
  return { kind: "failed", reason: reasonFor(result.error.kind, ctx.deps.tuning.commandTimeoutMs) };
}

/**
 * 记一次探测结果（规格 RL-21、RL-60）：一个事务里写 reachability、reachability_checked_at（通时另写
 * last_reachable_at）。从 ok 变成别的发 unreachable，从 unreachable 变成 ok 发 reachable；unknown 变成有值不发。
 * 写入的条件里带两句：「现在是原来那个状态」，和「这台现在的档案还是探的那一份 probed」。
 * 探在途的至多 10 秒里档案可能被清掉、也可能被整体换成另一台（2026-11-30 审查 D-01）：换了档案，这一次的结果
 * 就不是这台现在的，不记，回 profile_changed。探之前连得上、探完才换的那一台也一样——换了档案先复位成 unknown，
 * 旧结果不许再记回去。原先只看「这台现在有档案」，换成另一台时它照样成立，旧主机的通断就记到了新档案上。
 * 没翻转只把「最近一次验活的时刻」挪到现在（规格的 Server：reachabilityCheckedAt 是最近一次验活的时刻）。
 */
export async function recordReachability(
  ctx: ServersContext,
  id: string,
  probed: Connection,
  to: Exclude<Reachability, "unknown">,
  traceId: string | undefined = undefined,
): Promise<RecordOutcome> {
  const { db, repo } = ctx.deps;
  const attempt = (): Promise<RecordOutcome> =>
    db.transaction(async (tx) => {
      const row = await repo.findById(tx, id);
      if (row === undefined) return "gone" as const;
      const at = ctx.now();
      const from = row.reachability as Reachability;
      // 两条带条件的更新都只在「档案还是探的那一份」时才写。
      const wrote =
        from === to
          ? await repo.touchReachability(tx, id, probed, to, at)
          : await repo.flipReachability(tx, id, probed, from, to, at);
      if (!wrote) {
        // 档案已经不是探的那一份（清掉了、或换成了另一台）：这一次的结果不是这台现在的，不记。
        // 档案没变：是被人在这几毫秒里先改了状态。
        const current = connectionOfRow(await repo.settingsOf(tx, id));
        return sameConnection(current, probed)
          ? ("contended" as const)
          : ("profile_changed" as const);
      }
      if (from === to) return "unchanged" as const;
      // 「翻转」说的是通和连不上之间（规格 RL-60）：unknown 变成有值不发。
      if (from === "ok") {
        await ctx.emit(tx, SERVER_UNREACHABLE, id, { serverId: id }, traceId);
      } else if (from === "unreachable" && to === "ok") {
        await ctx.emit(tx, SERVER_REACHABLE, id, { serverId: id }, traceId);
      }
      return "flipped" as const;
    });
  // 至多两回：第一回被人抢在前面改了状态，重读一次再定；第二回还是，这一次就不记了。
  const first = await attempt();
  return first === "contended" ? attempt() : first;
}

/**
 * 验活一轮（规格 RL-21；设计 06a「验活」）：读出配了档案的服务器（按编号排，次序稳定）→ 逐台串行探 → 记。
 * 每台包一层 try/catch：抛错只记日志（带 serverId 和这一轮的随机编号 roundId），下一台照常。
 * 关停中止了这一轮：剩下的不再探，也不记任何一台——关停不改任何服务器的状态。
 */
export async function runRound(ctx: ServersContext, round: KeepaliveRound): Promise<void> {
  const { db, repo, executor } = ctx.deps;
  const targets = await repo.listWithProfile(db);
  for (const target of targets) {
    if (round.signal.aborted) return;
    const connection: Connection = {
      user: target.connUser,
      host: target.connHost,
      port: target.connPort,
    };
    try {
      const result = await probe(
        ctx,
        executor,
        target.id,
        connection,
        { roundId: round.roundId },
        round.signal,
      );
      // 记的时候带上这一轮读到的档案：探在途时档案换了，这一台这一次就不记（审查 D-01）。
      if (result.ok) {
        await recordReachability(ctx, target.id, connection, "ok");
      } else if (result.error.kind === "aborted") {
        return;
      } else if (result.error.kind === "unavailable") {
        // 平台自己的问题，不是这台服务器的状态：只记日志，不改这台的状态（设计 06a「执行器的接缝」）。
        ctx.deps.log.warn(
          { serverId: target.id, roundId: round.roundId },
          "平台现在用不了连服务器的工具，这一台没有探",
        );
      } else {
        await recordReachability(ctx, target.id, connection, "unreachable");
      }
    } catch (err) {
      ctx.deps.log.error({ err, serverId: target.id, roundId: round.roundId }, "这一台没有探完");
    }
  }
}
