import type { Tx } from "@nexus/db";
import { checkHealth, ensureUnit, restartService } from "./after-switch.ts";
import { readCurrentTarget, unitScopeOf, type ReleaseJob } from "./commands.ts";
import { RELEASE_INTERRUPTED, type InterruptOutcome, type StepName } from "./events.ts";
import { rollBack } from "./failure.ts";
import { prepare } from "./prepare.ts";
import type { ReleaseRow } from "./repo.ts";
import type { FlightControl } from "./runner.ts";
import type { FailureKind } from "./schemas.ts";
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
 * | 「当前」指向 | 处置 | 状态、outcome | failureKind |
 * |---|---|---|---|
 * | 不是这次的目录 | 什么都不动：线上还是上一版，请重新发起 | interrupted、not_switched | untouched |
 * | 这次的目录 | 重做单元那一段 → 重启 → 健康检查；健康记成功，不健康按失败两种自动回退 | succeeded、recovered；failed、rolled_back 或 rollback_failed | 成功是空串；rolled_back 是 switched_back；rollback_failed 是 not_switched_back |
 * | 连不上 | 什么都不动：连不上，线上是哪一版没有确认 | interrupted、unreachable | unconfirmed |
 *
 * 三种都是各自的一个事务，都发 deploy.release.interrupted，都放开占着的绑定。不自动重发。
 * 落到记录上的每种处置都把死那一刻在走的那一步记成没跑完、都给绑定写最近一条发布（审查 D-04，2026-12-01）；
 * failureKind 是编排者同日的补充裁定：平台恰好死在切换那一步时 step 停在 switch、之后不改，光看 step 和
 * switchedBack 分不出「没切过」和「切了又回退没成」。
 */

/** 对账期间平台可能又开始关停：每一步之前看一眼。 */
export interface ReconcileControl {
  isStopping(): boolean;
}

/** 被打断的那一步的原因：平台重启时它没有跑完（不写 systemctl 的原话，不写路径）。 */
const INTERRUPT_STEP = "平台重启时这一步没有跑完";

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
    await settleInterrupted(ctx, release, "unreachable", INTERRUPT_UNREACHABLE, "unconfirmed");
    return;
  }
  const read = await readCurrentTarget(ctx, job, job.paths.projectDir, flight.signal, "reconcile");
  if (flight.stopping()) return;
  if (!read.ok) {
    await settleInterrupted(ctx, release, "unreachable", INTERRUPT_UNREACHABLE, "unconfirmed");
    return;
  }
  if (read.target !== job.paths.currentTarget) {
    await settleInterrupted(ctx, release, "not_switched", INTERRUPT_NOT_SWITCHED, "untouched");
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
        "switched_back",
        { status: "failed", switchedBack: true },
      );
    } else {
      await settleInterrupted(
        ctx,
        release,
        "rollback_failed",
        INTERRUPT_ROLLBACK_FAILED,
        "not_switched_back",
        {
          status: "failed",
          switchedBack: false,
        },
      );
    }
    return;
  }
  if (flight.stopping()) return;
  // 记成成功的那条也把死那一刻在走的那一步收掉（审查 D-04）：不然一条已成功的记录里它一直画着「在走」。
  // 发成的事务自己不动 steps，所以单开一个事务先写；写完平台就关停的话这条还停在 running，下次启动再对一遍就是。
  const at = ctx.now();
  await ctx.deps.db.transaction((tx) => failRunningStep(ctx, tx, release, at));
  if (flight.stopping()) return;
  await succeedRelease(ctx, job, "recovered");
}

/**
 * 平台死的那一刻在走的那一步（审查 D-04，2026-12-01）：记成失败、原因写明没跑完、带上结束时刻——不然详情里它
 * 一直画着「在走」，看的人以为那一步还在跑。只在发布还在跑时写；没有在走的那一步就什么都不动。
 */
async function failRunningStep(
  ctx: DeployContext,
  tx: Tx,
  release: ReleaseRow,
  at: Date,
): Promise<void> {
  const running = release.steps.find((step) => step.status === "running");
  if (running === undefined) return;
  await ctx.deps.repo.finishStep(
    tx,
    release.id,
    running.name as StepName,
    "failed",
    INTERRUPT_STEP,
    at,
  );
}

/**
 * 对账的收场：死那一刻在走的那一步记成没跑完；状态、原因、相对线上是怎么收场的（failureKind）、放开占着的绑定、
 * 绑定的最近一条发布、deploy.release.interrupted、一行日志，一个事务。只对还在跑的发布有效。
 */
async function settleInterrupted(
  ctx: DeployContext,
  release: ReleaseRow,
  outcome: InterruptOutcome,
  reason: string,
  failureKind: FailureKind,
  extra: { status?: "failed"; switchedBack?: boolean } = {},
): Promise<void> {
  const at = ctx.now();
  await ctx.deps.db.transaction(async (tx) => {
    // 先记那一步（它要求发布还在跑），再收场。
    await failRunningStep(ctx, tx, release, at);
    const settled = await ctx.deps.repo.settle(
      tx,
      release.id,
      {
        status: extra.status ?? "interrupted",
        reason,
        switchedBack: extra.switchedBack ?? false,
        failureKind,
      },
      at,
    );
    if (settled === undefined) return;
    // 四种落到记录上的处置都写最近一条发布（审查 D-04）：行里那句「上一次发布的结果」要说得出「被打断」，
    // 不能停在上一次成功上。记成成功的那条由发成的事务写。
    if (release.bindingId !== null) {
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
