import { checkHealth, ensureUnit, restartService } from "./after-switch.ts";
import { runRemote, unitScopeOf, type ReleaseJob } from "./commands.ts";
import { RELEASE_INTERRUPTED, type InterruptOutcome } from "./events.ts";
import { rollBack } from "./failure.ts";
import { prepare } from "./prepare.ts";
import { SCRIPTS } from "./remote.ts";
import type { ReleaseRow } from "./repo.ts";
import type { FlightControl } from "./runner.ts";
import {
  INTERRUPT_NOT_SWITCHED,
  INTERRUPT_ROLLED_BACK,
  INTERRUPT_ROLLBACK_FAILED,
  INTERRUPT_UNREACHABLE,
} from "./sentences.ts";
import { LIMITS, pruneReleaseLogs, type DeployContext } from "./shared.ts";
import { succeedRelease } from "./succeed.ts";

/**
 * 启动对账（规格 RL-52；设计 06b「启动对账」，2026-11-30）。组合根在服务器模块启动之后、听端口之前调它：
 * 对每条 status = running 的发布记录（按发起先后）问一次服务器「当前」指向哪，一条只读命令，10 秒超时。
 *
 * | 「当前」指向 | 处置 | 状态、outcome |
 * |---|---|---|
 * | 不是这次的目录 | 什么都不动：线上还是上一版，请重新发起 | interrupted、not_switched |
 * | 这次的目录 | 重做单元那一段 → 重启 → 健康检查；健康记成功，不健康按失败两种自动回退 | succeeded、recovered；failed、rolled_back 或 rollback_failed |
 * | 连不上 | 什么都不动：连不上，线上是哪一版没有确认 | interrupted、unreachable |
 *
 * 三种都是各自的一个事务，都发 deploy.release.interrupted，都放开占着的绑定。不自动重发。
 */

/** 对账期间平台可能又开始关停：每一步之前看一眼。 */
export interface ReconcileControl {
  isStopping(): boolean;
}

export async function reconcileAtBoot(
  ctx: DeployContext,
  control: ReconcileControl,
): Promise<{ handled: number }> {
  const running = await ctx.deps.repo.listRunning(ctx.deps.db);
  let handled = 0;
  for (const release of running) {
    if (control.isStopping()) break;
    try {
      await reconcileOne(ctx, release, control);
      handled += 1;
    } catch (err) {
      // 一条处置不了只影响这一条：它停在 running，下次启动再对（规格 RL-52「不自动重发」）。
      ctx.deps.log.error({ err, releaseId: release.id }, "启动对账没有处置完这条在途的发布");
    }
  }
  return { handled };
}

async function reconcileOne(
  ctx: DeployContext,
  release: ReleaseRow,
  control: ReconcileControl,
): Promise<void> {
  const controller = new AbortController();
  const flight: FlightControl = {
    signal: controller.signal,
    recoverySignal: controller.signal,
    stopping: control.isStopping,
  };
  let job: ReleaseJob | undefined;
  try {
    job = await prepare(ctx, release);
  } catch (err) {
    ctx.report("reconcile", { releaseId: release.id }, err);
  }
  if (job === undefined) {
    await settleInterrupted(ctx, release, "unreachable", INTERRUPT_UNREACHABLE);
    return;
  }
  let current: string | undefined;
  try {
    const result = await runRemote(
      ctx,
      job,
      SCRIPTS.readlink,
      [job.paths.projectDir],
      ctx.deps.tuning.connectTimeoutMs,
      flight.signal,
    );
    // 回非零是 readlink 读不到链接（第一次发布没切换过、服务器上还没有 current）：线上不是这一版，按「不是这次的目录」处置。
    // 只有命令没跑成（连不上）才算 unreachable（2026-11-30 集成测试实弹：原先把回非零记成了连不上）。
    current = result.exitCode === 0 ? result.stdout.trim() : "";
  } catch (err) {
    ctx.report("reconcile", { releaseId: release.id }, err);
  }
  if (flight.stopping()) return;
  if (current === undefined) {
    await settleInterrupted(ctx, release, "unreachable", INTERRUPT_UNREACHABLE);
    return;
  }
  if (current !== job.paths.currentTarget) {
    await settleInterrupted(ctx, release, "not_switched", INTERRUPT_NOT_SWITCHED);
    return;
  }
  job.switched = true;
  try {
    await ensureUnit(
      ctx,
      unitScopeOf(job),
      job.binding.unitDigest,
      job.declaration,
      ctx.deps.tuning.stepTimeoutMs.restart,
      flight.signal,
    );
    await restartService(ctx, job, ctx.deps.tuning.stepTimeoutMs.restart, flight.signal);
    // 读到的自报版本记在这条发布上：发成的事务拿它当基准 deployedVersion（2026-11-30 真机实弹后改——原先丢掉了这个结果，
    // 对账记成成功的那条绑定基准是空串，之后探测到别的版本也说不出「不一致」）。
    job.version = (
      await checkHealth(
        ctx,
        job,
        job.declaration,
        ctx.deps.tuning.stepTimeoutMs.health,
        flight.signal,
      )
    ).version;
  } catch (err) {
    if (flight.stopping()) return;
    ctx.report("reconcile", { releaseId: release.id }, err);
    // 线上已是这一版却不健康：和切换之后失败同一种处置，自动回退。
    const back = await rollBack(ctx, job, flight);
    if (flight.stopping()) return;
    if (back.ok) {
      await settleInterrupted(
        ctx,
        release,
        "rolled_back",
        `${INTERRUPT_ROLLED_BACK}（${back.commit.slice(0, 7)}）`,
        {
          status: "failed",
          switchedBack: true,
        },
      );
    } else {
      await settleInterrupted(ctx, release, "rollback_failed", INTERRUPT_ROLLBACK_FAILED, {
        status: "failed",
        switchedBack: false,
      });
    }
    return;
  }
  if (flight.stopping()) return;
  await succeedRelease(ctx, job, "recovered");
}

/** 对账的收场：状态、原因、放开占着的绑定、deploy.release.interrupted、一行日志，一个事务。只对还在跑的发布有效。 */
async function settleInterrupted(
  ctx: DeployContext,
  release: ReleaseRow,
  outcome: InterruptOutcome,
  reason: string,
  extra: { status?: "failed"; switchedBack?: boolean } = {},
): Promise<void> {
  const at = ctx.now();
  await ctx.deps.db.transaction(async (tx) => {
    const settled = await ctx.deps.repo.settle(
      tx,
      release.id,
      {
        status: extra.status ?? "interrupted",
        reason,
        switchedBack: extra.switchedBack ?? false,
      },
      at,
    );
    if (settled === undefined) return;
    if (extra.status === "failed" && release.bindingId !== null) {
      await ctx.deps.repo.markLastRelease(tx, release.bindingId, release.id, at);
    }
    await ctx.emit(
      tx,
      RELEASE_INTERRUPTED,
      release.id,
      {
        releaseId: release.id,
        projectId: release.projectId,
        serverId: release.serverId,
        commit: release.commit,
        outcome,
      },
      undefined,
    );
    await ctx.deps.repo.appendLog(tx, release.id, `发布没有跑完：${reason}`, at, LIMITS.logKeep);
  });
  await pruneReleaseLogs(ctx, release.projectId);
}
