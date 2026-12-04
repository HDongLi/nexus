import type { ReleaseJob } from "./commands.ts";
import { DEFAULT_BRANCH, readCommit } from "./declaration.ts";
import {
  actorFields,
  BINDING_UPDATED,
  BINDING_UP,
  RELEASE_INTERRUPTED,
  RELEASE_SUCCEEDED,
} from "./events.ts";
import { INTERRUPT_RECOVERED } from "./sentences.ts";
import { LIMITS, pruneReleaseLogs, type DeployContext } from "./shared.ts";

/**
 * 发成的事务（设计 06b「发成是一个事务」；规格 RL-46、RL-52、RL-56）。从 steps.ts 拆出来只为每个文件不超 400 行。
 * 正常流程（七步走完）、启动对账（那一条在途的发布其实已经发成了）都从这里落账。
 */

export const secondsBetween = (from: Date, to: Date): number =>
  Math.max(0, Math.round((to.getTime() - from.getTime()) / 1_000));

/**
 * 发成是一个事务（规格 RL-46）：发布记录置 succeeded、记 finishedAt；绑定上写发成的提交、时间、健康、自报的版本、
 * 那一版的声明、最近一条发布，连续不健康的轮数清零；这条绑定发过 down 的再发一条 up。
 * 自报的版本是发成那一刻健康检查读到的那个：runningVersion 和基准 deployedVersion 写同一个值。回退成功也走这里，
 * 基准跟着换成回退那一版的（2026-11-30 真机实弹后改：页面的基准原先是发成的提交号，自报版本号的工程永远「不一致」）。
 * 正常流程发 deploy.release.succeeded。启动对账走这里时发的是 deploy.release.interrupted（outcome 是 recovered，
 * 规格 RL-52：它只发 interrupted）。回退的那次发布成功时顺手关掉这条绑定的自动发布（规格 RL-56）。之后才走收尾。
 */
export async function succeedRelease(
  ctx: DeployContext,
  job: ReleaseJob,
  outcome: "recovered" | undefined,
): Promise<void> {
  const { release, binding } = job;
  // 事务之外先读（别拿着行锁跑 git）：回退成功后线上是旧提交，待发布按默认分支此刻的最新提交算（规格 RL-32）。
  const ahead = release.trigger === "rollback" ? await behindHead(ctx, job) : false;
  const at = ctx.now();
  await ctx.deps.db.transaction(async (tx) => {
    // 锁住绑定行再读：探测那一轮若正拿着旧结论等着写，要么排在前面（这里读到它的计数）、要么排在后面（它重读后发现发成了新的一版）。
    const current = await ctx.deps.repo.lockBindingForCompare(tx, binding.id);
    if (current === undefined) throw new Error("发布发成了，绑定却不在了");
    const settled = await ctx.deps.repo.settle(
      tx,
      release.id,
      // 成功的没有「相对线上是怎么收场的」：failureKind 是空串。
      { status: "succeeded", reason: "", switchedBack: false, failureKind: "" },
      at,
    );
    if (settled === undefined) return;
    await ctx.deps.repo.markDeployed(
      tx,
      binding.id,
      {
        releaseId: release.id,
        commit: release.commit,
        runningVersion: job.version,
        // 基准也是这一刻读到的：之后探测到的自报版本（runningVersion）和它不等才说「不一致」（规格 RL-31 勘误）。
        deployedVersion: job.version,
        declaration: job.declaration,
        // 在途被停用的绑定照常记账，但健康停在 disabled（规格 RL-24）。
        health: current.enabled ? "healthy" : "disabled",
        ahead,
      },
      at,
    );
    const ids = {
      releaseId: release.id,
      projectId: release.projectId,
      serverId: release.serverId,
      commit: release.commit,
      trigger: release.trigger,
    };
    if (outcome === undefined) {
      await ctx.emit(
        tx,
        RELEASE_SUCCEEDED,
        release.id,
        {
          ...ids,
          durationMs: Math.max(0, at.getTime() - release.startedAt.getTime()),
          // 人点的、回退的带发起人；自动发布不带（规格的事件表）。
          ...actorFields(release.trigger, release.createdById),
        },
        undefined,
      );
    } else {
      // 对账那一条发的是 interrupted：规格的事件表里它只有这五格，没有 trigger
      // （2026-11-30 集成测试实弹：多带一格被严格校验挡回，事务回滚，那条发布一直停在 running）。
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
    }
    if (release.trigger === "rollback" && current.autoRelease && release.createdById !== null) {
      // 回退成功了：不关掉自动发布的话，默认分支上更新的那个提交等着被自动发回去，回退白做（规格 RL-56）。
      if (await ctx.deps.repo.setAutoRelease(tx, binding.id, false, at)) {
        await ctx.emit(
          tx,
          BINDING_UPDATED,
          binding.id,
          {
            bindingId: binding.id,
            projectId: release.projectId,
            serverId: release.serverId,
            actorId: release.createdById,
            changes: { autoRelease: { from: true, to: false } },
            cause: "rollback",
          },
          undefined,
        );
      }
    }
    if (current.enabled && current.unhealthyRounds >= 2) {
      await ctx.emit(
        tx,
        BINDING_UP,
        binding.id,
        { bindingId: binding.id, projectId: release.projectId, serverId: release.serverId },
        undefined,
      );
    }
    await ctx.deps.repo.appendLog(
      tx,
      release.id,
      outcome === undefined
        ? `发布成功，用了 ${secondsBetween(release.startedAt, at)} 秒`
        : INTERRUPT_RECOVERED,
      at,
      LIMITS.logKeep,
    );
  });
  notifyReleaseSucceeded(ctx, release, binding.id);
  await pruneReleaseLogs(ctx, release.projectId);
}

/**
 * 发成那一刻叫一声（2026-12-04 T-0097，设计 13 裁决 3）：事务已提交，不等待；回调抛错只记日志，
 * 发布照样是成功的（规格 DM-31「量不成不影响发布结果」）。接的是组合根：数据地图模块在发布模块之后才建（同 onMerged 的接法）。
 * 回调按形状回 void；实现要是回了一个会拒绝的 Promise，也在这里接住——发布的事务之外不许留没人接的拒绝。
 */
function notifyReleaseSucceeded(
  ctx: DeployContext,
  release: ReleaseJob["release"],
  bindingId: string,
): void {
  const callback = ctx.deps.onReleaseSucceeded;
  if (callback === undefined) return;
  const input = {
    releaseId: release.id,
    bindingId,
    projectId: release.projectId,
    serverId: release.serverId,
    commit: release.commit,
  };
  try {
    const returned = callback(input) as unknown;
    if (returned instanceof Promise) {
      void returned.catch((err: unknown) => {
        ctx.deps.log.error({ err, releaseId: release.id }, "发成那一刻的回调没有跑完");
      });
    }
  } catch (err) {
    ctx.deps.log.error({ err, releaseId: release.id }, "发成那一刻的回调没有跑完");
  }
}

/**
 * 回退成功之后线上是旧提交：待发布要按默认分支此刻的最新提交重算（规格 RL-32）。人发的、自动的那次发的就是最新提交，
 * 发成即不待发布。读不出按「待发布」记（宁可多亮一下，下一轮探测会纠正），只记日志。
 */
async function behindHead(ctx: DeployContext, job: ReleaseJob): Promise<boolean> {
  try {
    const head = await readCommit(ctx.deps.git, ctx.deps.repoPathOf(job.projectId), DEFAULT_BRANCH);
    return head.commit !== job.release.commit;
  } catch (err) {
    ctx.deps.log.warn({ err, releaseId: job.releaseId }, "读默认分支的最新提交没有成");
    return true;
  }
}
