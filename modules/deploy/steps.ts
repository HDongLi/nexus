import { checkHealth, ensureUnit, restartService } from "./after-switch.ts";
import {
  runRemote,
  stepBudget,
  unitScopeOf,
  type ReleaseJob,
  type StepBudget,
  type StepFn,
  type StepOutcome,
} from "./commands.ts";
import { STEPS, type StepName } from "./events.ts";
import { handleFailure, settleFailure } from "./failure.ts";
import { fetchStep } from "./fetch.ts";
import { buildStep, migrateStep } from "./migrate.ts";
import { prepare } from "./prepare.ts";
import { SCRIPTS } from "./remote.ts";
import type { ReleaseRow } from "./repo.ts";
import type { FlightControl } from "./runner.ts";
import {
  STEP_LABEL,
  StepFailure,
  beforeSwitchReason,
  failureSentence,
  isStepOrder,
} from "./sentences.ts";
import { LIMITS, type DeployContext } from "./shared.ts";
import { secondsBetween, succeedRelease } from "./succeed.ts";

/**
 * 七步的骨架（设计 06b「发布在平台进程里怎么跑」，2026-11-30；规格 RL-39、RL-47、RL-49、RL-50、RL-51）。
 * 一条发布是一个异步的状态机：逐步走常量 STEPS，每一步记开始、跑这一步的函数、记结束；失败交给 failure.ts。
 * 表驱动：STEP_FUNCTIONS 的键就是步骤表里在循环里跑的六步，次序不对模块一加载就抛（单元测试也钉这一条）。
 * 收尾不在循环里：它排在发成的事务之后（规格 RL-46「之后才走收尾」），那时发布记录已经不是在跑。
 * 发起时读东西的 prepare 在 prepare.ts，发成的事务在 succeed.ts（拆开只为每个文件不超 400 行）。
 *
 * 步骤日志只有平台写的句子：哪一步开始、哪一步结束、用了多久、迁移执行了哪几个、健康检查第几秒通过。
 * 命令的原始输出一个字不进（它由 commands.ts 的 runRemote 写进平台的日志文件）。
 */

/** 在循环里跑的六步各自的函数；收尾见 runCleanup。 */
const STEP_FUNCTIONS: Record<Exclude<StepName, "cleanup">, StepFn> = {
  fetch: fetchStep,
  build: buildStep,
  migrate: migrateStep,
  switch: switchStep,
  restart: restartStep,
  health: healthStep,
};

if (!isStepOrder([...Object.keys(STEP_FUNCTIONS), "cleanup"])) {
  throw new Error("步骤表的次序不对：六步的函数表加上收尾必须恰好是 STEPS 那个次序");
}

/**
 * 一条发布的一生。runner.ts 在发起的事务提交之后调它。平台在关停（control.stopping()）时直接返回、不写任何状态
 * （规格 RL-51）；其余的失败都走 failure.ts 落失败的事务，所以从这里正常返回时发布记录一定已经收场。
 */
export async function runRelease(
  ctx: DeployContext,
  release: ReleaseRow,
  control: FlightControl,
): Promise<void> {
  let job: ReleaseJob;
  try {
    job = await prepare(ctx, release);
  } catch (err) {
    if (control.stopping()) return;
    await failUnprepared(ctx, release, err);
    return;
  }
  /** 收尾要点名留下的「上一版」：这条绑定最近一条发成的发布（审查 D-03）。发成那一步里填，收尾用。 */
  let previousReleaseId = "";
  for (const step of STEPS) {
    if (control.stopping()) return;
    if (step === "cleanup") {
      await runCleanup(ctx, job, control, previousReleaseId);
      return;
    }
    const startedAt = ctx.now();
    if (!(await beginStep(ctx, release.id, step, startedAt))) return;
    let outcome: StepOutcome;
    try {
      outcome = await STEP_FUNCTIONS[step](ctx, job, control, stepBudget(ctx, step, startedAt));
    } catch (err) {
      if (control.stopping()) return;
      const sentence = failureSentence(step, err, ctx.deps.tuning);
      ctx.report(step, { releaseId: release.id }, err);
      await endStep(ctx, release.id, step, "failed", sentence, [], startedAt, ctx.now());
      await handleFailure(ctx, job, step, sentence, control);
      return;
    }
    if (control.stopping()) return;
    await endStep(
      ctx,
      release.id,
      step,
      outcome.status,
      outcome.reason ?? "",
      outcome.notes ?? [],
      startedAt,
      ctx.now(),
    );
    if (step === "health") {
      // 赶在这次记成发成之前查，不然「最近一条发成的」查到的是这次自己。键和自动回退找上一版用的是同一对（工程、服务器）。
      previousReleaseId =
        (
          await ctx.deps.repo.latestSucceeded(ctx.deps.db, {
            projectId: job.projectId,
            serverId: job.release.serverId,
          })
        )?.id ?? "";
      await succeedRelease(ctx, job, undefined);
    }
  }
}

/** 准备阶段就失败了：记成取码这一步失败（开始和结束是同一刻），落失败的事务。服务器上没有东西可删。 */
async function failUnprepared(
  ctx: DeployContext,
  release: ReleaseRow,
  err: unknown,
): Promise<void> {
  const sentence = failureSentence("fetch", err, ctx.deps.tuning);
  ctx.report("fetch", { releaseId: release.id }, err);
  const at = ctx.now();
  await ctx.deps.db.transaction(async (tx) => {
    const started = await ctx.deps.repo.startStep(tx, release.id, "fetch", at);
    if (started === undefined) return;
    await ctx.deps.repo.appendLog(tx, release.id, `${STEP_LABEL.fetch}开始`, at, LIMITS.logKeep);
    await ctx.deps.repo.finishStep(tx, release.id, "fetch", "failed", sentence, at);
    await ctx.deps.repo.appendLog(
      tx,
      release.id,
      `${STEP_LABEL.fetch}结束：失败，用了 0 秒`,
      at,
      LIMITS.logKeep,
    );
  });
  await settleFailure(ctx, release, {
    step: "fetch",
    reason: beforeSwitchReason("fetch", sentence),
    switchedBack: false,
    failureKind: "untouched",
  });
}

/** 一步开始：steps[i] 置 running、step 指到它，同一个事务里写一行「<步名>开始」。回 false 是这条发布已经不在跑了。 */
async function beginStep(
  ctx: DeployContext,
  releaseId: string,
  step: StepName,
  at: Date,
): Promise<boolean> {
  return ctx.deps.db.transaction(async (tx) => {
    const updated = await ctx.deps.repo.startStep(tx, releaseId, step, at);
    if (updated === undefined) return false;
    await ctx.deps.repo.appendLog(tx, releaseId, `${STEP_LABEL[step]}开始`, at, LIMITS.logKeep);
    return true;
  });
}

const OUTCOME_LABEL = { passed: "通过", skipped: "跳过", failed: "失败" } as const;

/** 一步结束：同一条更新改 steps[i] 的结局、结束时刻、原因，同一个事务里写「<步名>结束：<结局>，用了 N 秒」和这一步多出来的行。 */
async function endStep(
  ctx: DeployContext,
  releaseId: string,
  step: StepName,
  status: "passed" | "skipped" | "failed",
  reason: string,
  notes: readonly string[],
  startedAt: Date,
  at: Date,
): Promise<void> {
  await ctx.deps.db.transaction(async (tx) => {
    const updated = await ctx.deps.repo.finishStep(tx, releaseId, step, status, reason, at);
    if (updated === undefined) return;
    const seconds = Math.max(0, Math.round((at.getTime() - startedAt.getTime()) / 1_000));
    await ctx.deps.repo.appendLog(
      tx,
      releaseId,
      `${STEP_LABEL[step]}结束：${OUTCOME_LABEL[status]}，用了 ${seconds} 秒`,
      at,
      LIMITS.logKeep,
    );
    for (const note of notes) {
      await ctx.deps.repo.appendLog(tx, releaseId, note, at, LIMITS.logKeep);
    }
  });
}

// ---- 七步里住在这一文件的四步（取码在 fetch.ts，构建和迁移在 migrate.ts） ----

/**
 * 切换：新建临时链接再一次改名。带回退出码 0 才算切了（之后的失败要回退）；没带回的就是这一步失败，线上到底是哪一版
 * 由 failure.ts 先问一次「当前」再定（审查 D-02）——服务器做完改名之后连接才断的那一种，原先被当成没切。
 */
async function switchStep(
  ctx: DeployContext,
  job: ReleaseJob,
  control: FlightControl,
  budget: StepBudget,
): Promise<StepOutcome> {
  const result = await runRemote(
    ctx,
    job,
    SCRIPTS.switch,
    [job.paths.projectDir, job.paths.currentTarget],
    budget.remaining(),
    control.signal,
  );
  if (result.exitCode !== 0) throw new StepFailure("");
  job.switched = true;
  return { status: "passed" };
}

/** 重启：按这个提交的声明写服务单元（散列不同才写），再重启。 */
async function restartStep(
  ctx: DeployContext,
  job: ReleaseJob,
  control: FlightControl,
  budget: StepBudget,
): Promise<StepOutcome> {
  await ensureUnit(
    ctx,
    unitScopeOf(job),
    job.binding.unitDigest,
    job.declaration,
    budget.remaining(),
    control.signal,
  );
  await restartService(ctx, job, budget.remaining(), control.signal);
  return { status: "passed" };
}

/** 健康检查：通过时把自报的版本记在这条发布上（发成的事务里写到绑定上），日志多一行「第几秒通过」。 */
async function healthStep(
  ctx: DeployContext,
  job: ReleaseJob,
  control: FlightControl,
  budget: StepBudget,
): Promise<StepOutcome> {
  const health = await checkHealth(ctx, job, job.declaration, budget.remaining(), control.signal);
  job.version = health.version;
  return { status: "passed", notes: [`健康检查第 ${health.seconds} 秒通过`] };
}

/**
 * 收尾（规格 RL-46）：留「当前」和平台点名的上一版（这条绑定最近一条发成的发布目录；没有就只留「当前」），
 * 其余的发布目录连同半成品、剩下的中转包都清（审查 D-03，2026-12-01）。发成之后才走，发布记录已经不是在跑，
 * 所以不走 beginStep/endStep；删不掉不算发布失败——这一步记失败和原因，状态仍是成功。
 */
async function runCleanup(
  ctx: DeployContext,
  job: ReleaseJob,
  control: FlightControl,
  previousReleaseId: string,
): Promise<void> {
  const startedAt = ctx.now();
  await ctx.deps.db.transaction((tx) =>
    ctx.deps.repo.appendLog(
      tx,
      job.releaseId,
      `${STEP_LABEL.cleanup}开始`,
      startedAt,
      LIMITS.logKeep,
    ),
  );
  let status: "passed" | "failed" = "passed";
  let reason = "";
  try {
    const result = await runRemote(
      ctx,
      job,
      SCRIPTS.prune,
      [
        job.paths.projectDir,
        // 点名的给相对目标，和「当前」读到的是同一种写法；没有上一版是空串。
        previousReleaseId === "" ? "" : `releases/${previousReleaseId}`,
      ],
      ctx.deps.tuning.stepTimeoutMs.cleanup,
      control.signal,
    );
    if (result.exitCode !== 0) {
      status = "failed";
      reason = "旧版本的目录没有清掉，下次发布再清";
    }
  } catch (err) {
    if (control.stopping()) return;
    ctx.report("cleanup", { releaseId: job.releaseId }, err);
    status = "failed";
    reason = failureSentence("cleanup", err, ctx.deps.tuning);
  }
  const at = ctx.now();
  await ctx.deps.db.transaction(async (tx) => {
    await ctx.deps.repo.recordCleanup(tx, job.releaseId, status, reason, at);
    await ctx.deps.repo.appendLog(
      tx,
      job.releaseId,
      `${STEP_LABEL.cleanup}结束：${OUTCOME_LABEL[status]}，用了 ${secondsBetween(startedAt, at)} 秒`,
      at,
      LIMITS.logKeep,
    );
  });
}
