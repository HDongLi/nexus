import { COMMIT_PATTERN } from "./declaration.ts";
import { z } from "zod";

/**
 * 发布模块发出的十个事件（规格的事件表，2026-11-30 第 6 片第二波）。名字全是三段，现有 eventName 放行；
 * source 都是 deploy。subject：六个 deploy.binding.* 是绑定编号，四个 deploy.release.* 是发布编号。
 * payload 全是 strictObject：发出去之前先过形状（shared.ts 的上下文），多一个键当场抛——
 * RL-61（不带连接档案的值、应用根目录、钥匙、命令的原始输出、服务器上的路径）靠这道闸保住。
 *
 * 由人触发的带 actorId 和该请求的 traceId；探测、自动发布、启动对账发的两样都不带——不是「带空串」，是缺这个键
 * （同会话模块第 5 片加盖之后的做法）。deploy.release.started 由人发起时带 actorId，自动发布发时缺这个键，所以它可省。
 */

/**
 * 七步的次序是常量（规格 RL-39、RL-47）：状态机照它走，发布记录的 steps 那一列按它排，表外的次序单元测试拒绝。
 * 住在 events.ts 是因为失败的事件要带 step：这里是模块的叶子文件，谁都可以来拿，不成环。
 */
export const STEPS = [
  "fetch",
  "build",
  "migrate",
  "switch",
  "restart",
  "health",
  "cleanup",
] as const;
export type StepName = (typeof STEPS)[number];
/** 一步的五种结局（规格 RL-39）。 */
export const STEP_STATUSES = ["pending", "running", "passed", "failed", "skipped"] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];

/** 绑定建成。 */
export const BINDING_CREATED = "deploy.binding.created" as const;
/** 改开关、停用、恢复（管理员）；回退成功关掉自动发布（规格 RL-25、RL-56）。 */
export const BINDING_UPDATED = "deploy.binding.updated" as const;
/** 移除绑定。 */
export const BINDING_DELETED = "deploy.binding.deleted" as const;
/** 健康从 healthy 翻下去，连续两轮都不是 healthy 之后（规格 RL-33）。 */
export const BINDING_DOWN = "deploy.binding.down" as const;
/** 这次故障发过 down 之后回到 healthy：探测到的，或一次发布成功把它变回 healthy（规格勘误）。 */
export const BINDING_UP = "deploy.binding.up" as const;
/** 发起（人、自动、回退）。 */
export const RELEASE_STARTED = "deploy.release.started" as const;
/** 成功（规格 RL-46）。 */
export const RELEASE_SUCCEEDED = "deploy.release.succeeded" as const;
/** 失败，含没能切回（规格 RL-45）。 */
export const RELEASE_FAILED = "deploy.release.failed" as const;
/** 启动对账处置了一条在途的（规格 RL-52）。 */
export const RELEASE_INTERRUPTED = "deploy.release.interrupted" as const;
/** 自动发布想发、预检因部署声明没过而没发起（规格 RL-53）。 */
export const AUTO_BLOCKED = "deploy.auto.blocked" as const;

const id = z.string().uuid();
/** 提交号：git 的四十位十六进制（式子和声明文件共用一处）。 */
const commit = z.string().regex(COMMIT_PATTERN);
const trigger = z.enum(["person", "auto", "rollback"]);

const bindingIds = { bindingId: id, projectId: id, serverId: id };
const releaseIds = { releaseId: id, projectId: id, serverId: id, commit, trigger };

/** 一处布尔改动的前后两个值：只列真变了的键。 */
const boolChange = z.strictObject({ from: z.boolean(), to: z.boolean() });

export const bindingCreatedPayload = z.strictObject({ ...bindingIds, actorId: id });
export const bindingDeletedPayload = z.strictObject({ ...bindingIds, actorId: id });
/** 翻转的两件只带三个编号。 */
export const bindingHealthPayload = z.strictObject(bindingIds);

export const bindingUpdatedPayload = z.strictObject({
  ...bindingIds,
  /** 回退关开关时是点回退的人（发布记录的 created_by_id）。 */
  actorId: id,
  changes: z
    .strictObject({
      autoRelease: boolChange.optional(),
      enabled: boolChange.optional(),
    })
    .refine(
      (changes) => changes.autoRelease !== undefined || changes.enabled !== undefined,
      "changes 里至少要有一处改动",
    ),
  cause: z.enum(["admin", "rollback"]),
});

export const releaseStartedPayload = z.strictObject({
  ...releaseIds,
  bindingId: id,
  actorId: id.optional(),
});
export const releaseSucceededPayload = z.strictObject({
  ...releaseIds,
  durationMs: z.number().int().min(0),
  actorId: id.optional(),
});
export const releaseFailedPayload = z.strictObject({
  ...releaseIds,
  step: z.enum(STEPS),
  switchedBack: z.boolean(),
  actorId: id.optional(),
});
/** outcome 的第五个值 rollback_failed 是编排者同日加的（已切换、不健康、回退也没成）。 */
export const INTERRUPT_OUTCOMES = [
  "not_switched",
  "recovered",
  "rolled_back",
  "rollback_failed",
  "unreachable",
] as const;
export type InterruptOutcome = (typeof INTERRUPT_OUTCOMES)[number];
// 规格的事件表：被打断的只带五个键，不带 trigger、不带 actorId（2026-11-30 集成测试实弹：式子里多要了一个 trigger，
// 对账的事务因此整段回滚，在途的那条永远停在 running）。
export const releaseInterruptedPayload = z.strictObject({
  releaseId: id,
  projectId: id,
  serverId: id,
  commit,
  outcome: z.enum(INTERRUPT_OUTCOMES),
});
/** reasons 只含两个声明方面的码。 */
export const declarationReasons = z.enum(["declaration_missing", "declaration_invalid"]);
export const autoBlockedPayload = z.strictObject({
  ...bindingIds,
  commit,
  reasons: z.array(declarationReasons).min(1),
});

/** 事件类型到 payload 形状的登记。shared.ts 的 emit 按它查，多一个键当场抛。 */
export const payloadSchemas: Record<string, z.ZodType> = {
  [BINDING_CREATED]: bindingCreatedPayload,
  [BINDING_UPDATED]: bindingUpdatedPayload,
  [BINDING_DELETED]: bindingDeletedPayload,
  [BINDING_DOWN]: bindingHealthPayload,
  [BINDING_UP]: bindingHealthPayload,
  [RELEASE_STARTED]: releaseStartedPayload,
  [RELEASE_SUCCEEDED]: releaseSucceededPayload,
  [RELEASE_FAILED]: releaseFailedPayload,
  [RELEASE_INTERRUPTED]: releaseInterruptedPayload,
  [AUTO_BLOCKED]: autoBlockedPayload,
};

export type BindingUpdatedChanges = {
  autoRelease?: { from: boolean; to: boolean };
  enabled?: { from: boolean; to: boolean };
};
/**
 * 发布的四个事件里发起人那一个键怎么给：人和回退发起的带 actorId；自动发起的不带这个键——
 * 不是「带空串」，是缺这个键（设计 06b「事件」）。发布记录的 created_by_id 为空（老数据）也不带。
 */
export function actorFields(
  trigger: string,
  createdById: string | null,
): Partial<{ actorId: string }> {
  return trigger !== "auto" && createdById !== null ? { actorId: createdById } : {};
}
export type BindingCreatedPayload = z.output<typeof bindingCreatedPayload>;
export type BindingUpdatedPayload = z.output<typeof bindingUpdatedPayload>;
export type BindingDeletedPayload = z.output<typeof bindingDeletedPayload>;
export type BindingHealthPayload = z.output<typeof bindingHealthPayload>;
export type ReleaseStartedPayload = z.output<typeof releaseStartedPayload>;
export type ReleaseSucceededPayload = z.output<typeof releaseSucceededPayload>;
export type ReleaseFailedPayload = z.output<typeof releaseFailedPayload>;
export type ReleaseInterruptedPayload = z.output<typeof releaseInterruptedPayload>;
export type AutoBlockedPayload = z.output<typeof autoBlockedPayload>;
