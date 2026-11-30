import { ExecutorError, type CommandResult, type Connection } from "@nexus/servers";
import type { Declaration } from "./declaration.ts";
import type { StepName } from "./events.ts";
import { remoteCommand, SCRIPTS, type RemotePaths } from "./remote.ts";
import type { BindingRow, ReleaseRow } from "./repo.ts";
import type { FlightControl } from "./runner.ts";
import type { DeployContext } from "./shared.ts";

/**
 * 七步共用的几样（设计 06b「发起与七步」，2026-11-30）：一条发布的上下文、跑一条远端命令、一步的结局和时间预算。
 * 这里不碰数据库；steps.ts、fetch.ts、migrate.ts、after-switch.ts、failure.ts、reconcile.ts 都从它拿，
 * 它不回头引用它们（不成环）。
 */

/** 跑一条远端命令要的最小上下文：哪条发布（原始输出的日志按它归档）、哪个工程、连哪台。 */
export interface RemoteScope {
  releaseId: string;
  projectId: string;
  connection: Connection;
}

/** 一条发布跑起来要的东西：发起时读好的、七步里陆续填的。 */
export interface ReleaseJob extends RemoteScope {
  release: ReleaseRow;
  binding: BindingRow;
  /** 要发的那个提交的声明（回退时是目标提交的）。 */
  declaration: Declaration;
  /** 这台服务器的应用根目录。 */
  appRoot: string;
  paths: RemotePaths;
  /** 切换这一步走完了：之后的失败要回退（规格 RL-45）。 */
  switched: boolean;
  /** 健康检查读到的、工程自报的版本。 */
  version: string;
}

/** 写服务单元要的三样之外加两样：应用根目录、哪条绑定（新散列记到它上面）。定义在这里，after-switch.ts 只回头拿类型。 */
export interface UnitScope extends RemoteScope {
  appRoot: string;
  bindingId: string;
}

export function unitScopeOf(job: ReleaseJob): UnitScope {
  return {
    releaseId: job.releaseId,
    projectId: job.projectId,
    connection: job.connection,
    appRoot: job.appRoot,
    bindingId: job.binding.id,
  };
}

/**
 * 跑一条本模块的脚本。命令没跑成（执行器拒绝）时，原始报错连同发布编号进日志再往上抛，由这一步翻成人话。
 * 超时归执行器：timeoutMs 内必定落定，挂住的进程它自己收。
 *
 * 例外一样：远端跑了、非零退出（执行器的 remote_failed）是这条命令的结局，不是连接的故障——交回调用方，
 * 带着退出码和原始报错，由它按这一步的意思说话（「传过去的包不完整」「60 秒内没有回 200」「没有 linger」……）。
 * 2026-11-30 真机实弹：真实执行器对非零退出一律拒绝，调用方那些「看退出码」的分支在真机上一步都没走到过，
 * 原因全是兜底的「没有跑成」；假服务器是带着退出码返回的，测试里看不出来。假执行器那一种拒绝从此在这里归一。
 */
export async function runRemote(
  ctx: DeployContext,
  scope: RemoteScope,
  script: string,
  args: readonly string[],
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<CommandResult> {
  const ids = { releaseId: scope.releaseId, projectId: scope.projectId };
  try {
    const result = await ctx.deps.executor.run(scope.connection, remoteCommand(script, ...args), {
      timeoutMs,
      ...(signal === undefined ? {} : { signal }),
      traceId: scope.releaseId,
    });
    await ctx.record(ids, result, false);
    return result;
  } catch (err) {
    if (err instanceof ExecutorError && err.kind === "remote_failed") {
      // 没有数字退出码的（输出超限、被平台收掉的）按 1 记：调用方只问「是不是 0」。
      const failed = { stdout: "", stderr: err.stderr, exitCode: err.exitCode ?? 1 };
      await ctx.record(ids, failed, true);
      return failed;
    }
    // 被中止的那一次不记：那是关停或总时限，原始输出是空的，不是这台服务器的事。
    if (err instanceof ExecutorError && err.kind !== "aborted") {
      await ctx.record(ids, { stdout: "", stderr: err.stderr, exitCode: err.exitCode }, true);
    }
    throw err;
  }
}

/** 还剩多少时间可用（至多 1 毫秒：给 0 等于不限时）。 */
export function remainingMs(deadline: Date, now: Date): number {
  return Math.max(deadline.getTime() - now.getTime(), 1);
}

/** readCurrentTarget 的结果：读到了（target 是相对目标，链接不在是空串），或者问不出来（带着执行器的错）。 */
export type CurrentTarget =
  | { readonly ok: true; readonly target: string }
  | { readonly ok: false; readonly err: unknown };

/**
 * 问一次「当前」指向哪：只读的 READLINK_SCRIPT，连接超时那一档（规格 RL-52 的启动对账；审查 D-02 之后，2026-12-01，
 * 切换那一步的失败处置也先问它）。链接不在（第一次发布没切换过）是空串——readlink 回非零不是连不上
 * （2026-11-30 集成测试实弹：原先把它记成了 unreachable）；问不出来（连不上、超时、被中止）带着原始报错回来，
 * 报错连同发布编号记进平台日志（reportAs 是日志里那一步的名字）。调用方先看是不是在关停，再决定怎么处置。
 */
export async function readCurrentTarget(
  ctx: DeployContext,
  scope: RemoteScope,
  projectDir: string,
  signal: AbortSignal | undefined,
  reportAs: string,
): Promise<CurrentTarget> {
  try {
    const result = await runRemote(
      ctx,
      scope,
      SCRIPTS.readlink,
      [projectDir],
      ctx.deps.tuning.connectTimeoutMs,
      signal,
    );
    return { ok: true, target: result.exitCode === 0 ? result.stdout.trim() : "" };
  } catch (err) {
    ctx.report(reportAs, { releaseId: scope.releaseId }, err);
    return { ok: false, err };
  }
}

/** 一步的时间预算：这一步自己的时限，减去已经用掉的（取码那一步里导出、传、解开各拿剩余的时间）。 */
export interface StepBudget {
  timeoutMs: number;
  remaining(): number;
}

export function stepBudget(ctx: DeployContext, step: StepName, startedAt: Date): StepBudget {
  const timeoutMs = ctx.deps.tuning.stepTimeoutMs[step];
  const deadline = new Date(startedAt.getTime() + timeoutMs);
  return { timeoutMs, remaining: () => remainingMs(deadline, ctx.now()) };
}

/** 一步的结局：通过或跳过（跳过的带一句原因，比如「没有待执行的迁移」）；notes 是这一步多出来的日志行。 */
export interface StepOutcome {
  status: "passed" | "skipped";
  reason?: string;
  notes?: string[];
}

/** 七步里每一步的函数。 */
export type StepFn = (
  ctx: DeployContext,
  job: ReleaseJob,
  control: FlightControl,
  budget: StepBudget,
) => Promise<StepOutcome>;
