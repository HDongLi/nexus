import { checkHealth, ensureUnit, restartService } from "./after-switch.ts";
import { readCurrentTarget, runRemote, unitScopeOf, type ReleaseJob } from "./commands.ts";
import { readDeclaration, type Declaration } from "./declaration.ts";
import { actorFields, RELEASE_FAILED, type StepName } from "./events.ts";
import { SCRIPTS } from "./remote.ts";
import type { ReleaseRow } from "./repo.ts";
import type { FlightControl } from "./runner.ts";
import type { FailureKind } from "./schemas.ts";
import {
  beforeSwitchReason,
  notSwitchedBackReason,
  switchedBackReason,
  switchUnconfirmedReason,
  unreadableCurrentSentence,
} from "./sentences.ts";
import { LIMITS, pruneReleaseLogs, type DeployContext } from "./shared.ts";

/**
 * 失败两种（规格 RL-45；设计 06b「失败两种」，2026-11-30）。sentence 是这一步翻好的人话，reason 是整条发布的。
 *
 * | 失败在哪 | 处置 | switchedBack | failureKind |
 * |---|---|---|---|
 * | 切换之前（取码、构建、迁移） | 线上没动。先尽力删掉这次的发布目录，再落失败的事务 | 假 | untouched |
 * | 切换这一步本身，命令没有带回退出码 0 | 先问一次「当前」指向哪（审查 D-02）：指着别的或还没有链接同上一行；指着这次的目录当成已切换、走下一行 | 假 | untouched |
 * | 切换之后（重启、健康检查），这台之前发成过 | 自动回退：指回上一次的目录、重做单元那一段、重启、健康检查 | 回退后健康是真 | switched_back 或 not_switched_back |
 * | 切换之后，第一次发布 | 没有上一版可切，不回退 | 假：最重的话 | not_switched_back |
 * | 切换这一步失败、而且问不出「当前」 | 不删这次的目录，最重的话 | 假 | unconfirmed |
 *
 * failureKind 是平台记下的「这次发布相对线上是怎么收场的」（编排者 2026-12-01 补充裁定）：页面按它说那一句，
 * 不再从 step 和 switchedBack 推。回退用的命令走 recoverySignal：只在平台关停时才中止——总时限到了也得把线上切回去。
 * 关停中途就直接返回、不写状态，线上是哪一版留给启动对账（规格 RL-51）。
 */

/**
 * 落失败的事务：发布记录 failed、finishedAt、switched_back、failure_kind；绑定只记最近一条发布，deployed_commit 不动
 * （规格 RL-45）；发 deploy.release.failed；日志写一行结果。只对这段发布还在跑时有效（启动对账抢先处置过的话这里是 0 行、什么都不发）。
 */
export async function settleFailure(
  ctx: DeployContext,
  release: ReleaseRow,
  input: {
    step: StepName;
    reason: string;
    switchedBack: boolean;
    failureKind: FailureKind;
  },
): Promise<void> {
  const at = ctx.now();
  await ctx.deps.db.transaction(async (tx) => {
    const settled = await ctx.deps.repo.settle(
      tx,
      release.id,
      {
        status: "failed",
        reason: input.reason,
        switchedBack: input.switchedBack,
        failureKind: input.failureKind,
      },
      at,
    );
    if (settled === undefined) return;
    if (release.bindingId !== null) {
      await ctx.deps.repo.markLastRelease(tx, release.bindingId, release.id, at);
    }
    await ctx.emit(
      tx,
      RELEASE_FAILED,
      release.id,
      {
        releaseId: release.id,
        projectId: release.projectId,
        serverId: release.serverId,
        commit: release.commit,
        trigger: release.trigger,
        step: input.step,
        switchedBack: input.switchedBack,
        ...actorFields(release.trigger, release.createdById),
      },
      undefined,
    );
    await ctx.deps.repo.appendLog(
      tx,
      release.id,
      `发布没有成：${input.reason}`,
      at,
      LIMITS.logKeep,
    );
  });
  await pruneReleaseLogs(ctx, release.projectId);
}

/** 一步失败了，按失败在哪一步处置，再落失败的事务。 */
export async function handleFailure(
  ctx: DeployContext,
  job: ReleaseJob,
  step: StepName,
  sentence: string,
  control: FlightControl,
): Promise<void> {
  const { release } = job;
  if (!job.switched) {
    // 切换这一步自己失败：命令没有带回退出码 0，线上到底是哪一版还不知道，先问一次再处置。
    if (step === "switch") {
      await handleUnconfirmedSwitch(ctx, job, sentence, control);
      return;
    }
    const reason = beforeSwitchReason(step, sentence);
    await discardReleaseDir(ctx, job, control);
    if (control.stopping()) return;
    await settleFailure(ctx, release, {
      step,
      reason,
      switchedBack: false,
      failureKind: "untouched",
    });
    return;
  }
  const back = await rollBack(ctx, job, control);
  if (control.stopping()) return;
  await settleFailure(ctx, release, {
    step,
    reason: back.ok ? switchedBackReason(step, back.commit) : notSwitchedBackReason(step),
    switchedBack: back.ok,
    failureKind: back.ok ? "switched_back" : "not_switched_back",
  });
}

/**
 * 切换命令没有带回退出码 0（审查 D-02，2026-12-01）：超时、被拒、回非零都算。服务器做完改名之后连接才断的那一种，
 * 原先一律当「没切」——删掉这次的发布目录，可「当前」正指着它，下一次重启服务就起不来。所以先用只读的 readlink 问一次：
 *   指着这次的目录 → 当成已切换，走切换之后那一路（自动回退、切回去之后核对健康），记录说已切回；
 *   指着别的、或者还没有链接 → 没切：删这次的目录，记「切换没有成，线上没动」；
 *   问不出来（连不上、超时）→ 不删这次的目录，原因照实说「切换的结果没有确认」，按「没能切回」那一种记。
 * 问的那条命令走 recoverySignal、用连接超时那一档：只在关停时才中止——总时限到了也得先知道线上是哪一版。
 */
async function handleUnconfirmedSwitch(
  ctx: DeployContext,
  job: ReleaseJob,
  sentence: string,
  control: FlightControl,
): Promise<void> {
  const { release } = job;
  const read = await readCurrentTarget(
    ctx,
    job,
    job.paths.projectDir,
    control.recoverySignal,
    "switch",
  );
  if (control.stopping()) return;
  if (!read.ok) {
    await settleFailure(ctx, release, {
      step: "switch",
      // 原因里说的是为什么没确认；切换那一步自己为什么失败（sentence）记在那一步的留痕上。
      reason: switchUnconfirmedReason(unreadableCurrentSentence(read.err)),
      switchedBack: false,
      failureKind: "unconfirmed",
    });
    return;
  }
  if (read.target !== job.paths.currentTarget) {
    await discardReleaseDir(ctx, job, control);
    if (control.stopping()) return;
    await settleFailure(ctx, release, {
      step: "switch",
      reason: beforeSwitchReason("switch", sentence),
      switchedBack: false,
      failureKind: "untouched",
    });
    return;
  }
  // 服务器上已经切过去了：和「切换之后失败」同一种处置。
  job.switched = true;
  const back = await rollBack(ctx, job, control);
  if (control.stopping()) return;
  await settleFailure(ctx, release, {
    step: "switch",
    reason: back.ok ? switchedBackReason("switch", back.commit) : notSwitchedBackReason("switch"),
    switchedBack: back.ok,
    failureKind: back.ok ? "switched_back" : "not_switched_back",
  });
}

/** 切换之前失败：尽力删掉这次的发布目录（连同可能剩下的中转包）。删不掉只记日志，收尾会再清。 */
async function discardReleaseDir(
  ctx: DeployContext,
  job: ReleaseJob,
  control: FlightControl,
): Promise<void> {
  try {
    const result = await runRemote(
      ctx,
      job,
      SCRIPTS.discard,
      [job.paths.releaseDir],
      ctx.deps.tuning.stepTimeoutMs.cleanup,
      control.recoverySignal,
    );
    if (result.exitCode !== 0) throw new Error(`丢弃没有成，退出码 ${String(result.exitCode)}`);
  } catch (err) {
    ctx.report("discard", { releaseId: job.releaseId }, err);
  }
}

/** 自动回退的结果：ok 是切回了、而且回退后健康是真的；commit 是切回去的那一版（原因里带它的前七位）。 */
export interface RollbackResult {
  ok: boolean;
  commit: string;
}

/**
 * 上一版的声明：绑定上记着发成那一版的声明（发成的事务里写的），提交对得上就是它；对不上（绑定移除又重建过）
 * 才回裸仓读上一次那个提交的。两处都没有就回 undefined：没有它不知道上一版监听哪个端口，回退之后核对不了健康。
 */
async function previousDeclaration(
  ctx: DeployContext,
  job: ReleaseJob,
  previousCommit: string,
): Promise<Declaration | undefined> {
  const { binding } = job;
  if (binding.deployedCommit === previousCommit && binding.deployedDeclaration !== null) {
    return binding.deployedDeclaration;
  }
  const read = await readDeclaration(
    ctx.deps.git,
    ctx.deps.repoPathOf(job.projectId),
    previousCommit,
    (err) => ctx.deps.log.warn({ err, releaseId: job.releaseId }, "读上一版的部署声明没有成"),
  );
  return read.ok ? read.value : undefined;
}

/**
 * 自动回退（启动对账的「已切换、不健康」也走它）：上一次的发布目录是这条绑定最近一条 succeeded 的发布记录的编号
 * （绑定被移除又重建过的，历史行还留着工程和服务器，一样找得到）。回退之前先确认那个目录还在——不在就不切
 * （切过去等于把线上指到一个空目录），按「没能切回」记。四样的时限同各自的步。
 */
export async function rollBack(
  ctx: DeployContext,
  job: ReleaseJob,
  control: FlightControl,
): Promise<RollbackResult> {
  const { db, repo, tuning } = ctx.deps;
  const previous = await repo.latestSucceeded(db, {
    projectId: job.projectId,
    serverId: job.release.serverId,
  });
  if (previous === undefined) return { ok: false, commit: "" };
  const signal = control.recoverySignal;
  try {
    const previousDir = `${job.paths.projectDir}/releases/${previous.id}`;
    const exists = await runRemote(
      ctx,
      job,
      SCRIPTS.step,
      [previousDir, "true"],
      tuning.connectTimeoutMs,
      signal,
    );
    if (exists.exitCode !== 0) throw new Error("上一次的发布目录不在了，不切回");
    const declaration = await previousDeclaration(ctx, job, previous.commit);
    if (declaration === undefined)
      throw new Error("上一版的部署声明读不出来，回退之后核对不了健康");
    const switched = await runRemote(
      ctx,
      job,
      SCRIPTS.switch,
      [job.paths.projectDir, `releases/${previous.id}`],
      tuning.stepTimeoutMs.switch,
      signal,
    );
    if (switched.exitCode !== 0) throw new Error(`切回没有成，退出码 ${String(switched.exitCode)}`);
    // 重读绑定：重启那一步里刚写上服务器的散列只记在库里。
    const binding = await repo.bindingById(db, job.binding.id);
    await ensureUnit(
      ctx,
      unitScopeOf(job),
      binding?.unitDigest ?? job.binding.unitDigest,
      declaration,
      tuning.stepTimeoutMs.restart,
      signal,
    );
    await restartService(ctx, job, tuning.stepTimeoutMs.restart, signal);
    await checkHealth(ctx, job, declaration, tuning.stepTimeoutMs.health, signal);
    return { ok: true, commit: previous.commit };
  } catch (err) {
    ctx.report("rollback", { releaseId: job.releaseId }, err);
    return { ok: false, commit: previous.commit };
  }
}
