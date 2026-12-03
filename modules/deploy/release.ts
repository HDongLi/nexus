import { isUniqueViolation } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { deployErrorCodes } from "./codes.ts";
import { RELEASE_STARTED } from "./events.ts";
import { evaluate, type PreflightMode } from "./preflight.ts";
import { pendingSteps } from "./shared.ts";
import type { BindingRow, ReleaseRow } from "./repo.ts";
import type { DeployContext } from "./shared.ts";
import type { PreflightReason, Trigger } from "./schemas.ts";

/**
 * 三条路共用的发起（规格 RL-36；设计 06b「发起与七步」的第 1 到 4 步，2026-11-30）：人是路由来的（带发起人和请求号），
 * 回退是 mode 是 rollback，自动是探测或合入的回调来的（发起人空、不带请求号）。
 *
 * 先过一遍预检——有原因回对应的码，什么都不落。再一个事务：锁住绑定行（FOR SHARE）、
 * INSERT … SELECT … WHERE EXISTS（绑定还在且启用）核对现状再写，撞两条部分唯一索引回 deploy_release_in_flight，
 * 发 deploy.release.started。事务提交之后才起状态机：先落库再动手（A-28），这中间平台死了，启动对账接手。
 */

export interface StartInput {
  binding: BindingRow;
  mode: PreflightMode;
  trigger: Trigger;
  /** 人和回退发起时的账号编号；自动发布不给。 */
  actorId?: string | undefined;
  traceId?: string | undefined;
}

export type StartResult =
  | { kind: "ok"; release: ReleaseRow }
  /**
   * 预检没过（含预检和落库之间绑定被停用或移除）：reason 是 reasons 的第一个，message 是回给人的一句；
   * commit 是预检实际读到的要发的提交，读不出是空串（审查 D-06，2026-12-01：自动发布被拦的事件要说的就是它，
   * 不是调用方那一轮早先读到的头——两个提交不同时，同一个提交会被拦两次、发两条事件、头一条还点错了提交）。
   */
  | { kind: "rejected"; reason: PreflightReason; message: string; commit: string };

export interface ReleaseHooks {
  /** 事务提交之后起这条发布的状态机（runner.start）。 */
  start(release: ReleaseRow): void;
}

/** 预检的原因码到接口的失败码（设计 06b「发起怎么用它的结果」）。 */
export const codeOfReason: Record<PreflightReason, string> = {
  binding_disabled: deployErrorCodes.bindingDisabled,
  release_in_flight: deployErrorCodes.releaseInFlight,
  server_unreachable: deployErrorCodes.serverUnreachable,
  unconfigured: deployErrorCodes.serverUnreachable,
  declaration_missing: deployErrorCodes.declarationInvalid,
  declaration_invalid: deployErrorCodes.declarationInvalid,
  nothing_to_rollback: deployErrorCodes.nothingToRollback,
  data_job_in_flight: deployErrorCodes.dataJobInFlight,
};

/** 回给人的那一句：平台写的人话，不带原始报错、不带路径（规格 RL-06）。 */
export const messageOfReason: Record<PreflightReason, string> = {
  binding_disabled: "这条绑定已停用，恢复后才能发布",
  release_in_flight: "这个工程或这台服务器上还有一次发布在跑，等它收场再发",
  server_unreachable: "连不上这台服务器：10 秒内没有回应，或者认不过钥匙、解析不出主机",
  unconfigured: "平台没有配部署钥匙，或者这台服务器没有配连接档案、应用根目录",
  declaration_missing: "要发的提交里没有部署声明（仓库根目录的 nexus.deploy.json）",
  declaration_invalid:
    "要发的提交里的部署声明不合形：启动命令、端口、健康路径、迁移三样都要按规则写",
  nothing_to_rollback: "这台服务器上没有上一次发成的提交可以退回",
  data_job_in_flight: "这个工程有在跑的数据工单，等它收场再发布；状态在工程的数据页",
};

export async function startRelease(
  ctx: DeployContext,
  input: StartInput,
  hooks: ReleaseHooks,
): Promise<StartResult> {
  const { binding, mode, trigger } = input;
  const check = await evaluate(ctx, binding, mode, input.traceId);
  // 没过：reasons 的第一个就是要回的码（几个同时在时按预检的次序回第一个）。
  if (!check.deployable) {
    const reason = check.reasons[0] ?? "unconfigured";
    return { kind: "rejected", reason, message: messageOfReason[reason], commit: check.commit };
  }
  const facts = await ctx.deps.servers.factsOf(binding.serverId);
  if (facts === undefined) {
    return {
      kind: "rejected",
      reason: "unconfigured",
      message: messageOfReason.unconfigured,
      commit: check.commit,
    };
  }
  const { db, repo } = ctx.deps;
  const id = randomUUID();
  const startedAt = ctx.now();
  let release: ReleaseRow | undefined;
  try {
    release = await db.transaction(async (tx) => {
      // 锁住绑定行到事务结束：停用是行级更新，排在发起之后就得等发起的事务结束（规格 RL-24、RL-57）。
      const current = await repo.lockBindingById(tx, binding.id);
      if (current === undefined || !current.enabled) return undefined;
      const inserted = await repo.insertRunning(tx, {
        id,
        projectId: binding.projectId,
        serverId: binding.serverId,
        serverName: facts.name,
        bindingId: binding.id,
        commit: check.commit,
        trigger,
        createdById: input.actorId ?? null,
        startedAt,
        steps: pendingSteps(),
        pendingMigrations: check.pendingMigrations,
      });
      // 0 行：这几毫秒里绑定被停用或移除了。
      if (inserted === undefined) return undefined;
      // 自动发布在同一个事务里记下「这个提交自动发过了」：成败都不再自动发第二次（规格 RL-53）。
      if (trigger === "auto") await repo.markAutoStarted(tx, binding.id, check.commit);
      await ctx.emit(
        tx,
        RELEASE_STARTED,
        id,
        {
          releaseId: id,
          projectId: binding.projectId,
          serverId: binding.serverId,
          commit: check.commit,
          trigger,
          bindingId: binding.id,
          ...(input.actorId === undefined ? {} : { actorId: input.actorId }),
        },
        input.traceId,
      );
      return inserted;
    });
  } catch (err) {
    // 撞两条部分唯一索引的任何一条：这个工程或这台服务器上已经有在途的发布（规格 RL-37）。
    if (isUniqueViolation(err)) {
      return {
        kind: "rejected",
        reason: "release_in_flight",
        message: messageOfReason.release_in_flight,
        commit: check.commit,
      };
    }
    throw err;
  }
  if (release === undefined) {
    return {
      kind: "rejected",
      reason: "binding_disabled",
      message: messageOfReason.binding_disabled,
      commit: check.commit,
    };
  }
  hooks.start(release);
  return { kind: "ok", release };
}
