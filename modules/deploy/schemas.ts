import { z } from "zod";
import { COMMIT_PATTERN } from "./declaration.ts";
import { STEP_STATUSES, STEPS } from "./events.ts";

/**
 * 发布模块的契约形状（设计 06b「契约」，规格 RL-01、RL-02 和「几样形状」，2026-11-30）。
 * 路由声明、契约测试、用例三方共用同一套式子，不抄第二遍。请求体、查询串、回应全是严格对象：多一个键 400。
 *
 * 时间的记法照规格：没有的值一律是空串，时间也是；createdById 没有是 null。
 * 枚举只有这一处定义（契约的式子），用例文件从这里转出口拿类型（同服务器模块的 Reachability）。
 */

const uuid = z.string().uuid();
const datetime = z.iso.datetime();
/** 没有是空串的时间（规格「路由与总则」的记法）。 */
const datetimeOrEmpty = z.union([datetime, z.literal("")]);
const uuidOrEmpty = z.union([uuid, z.literal("")]);
/** 提交号：git 的四十位十六进制；没有发成过是空串。 */
const commitOrEmpty = z.union([z.literal(""), z.string().regex(COMMIT_PATTERN)]);
const commit = z.string().regex(COMMIT_PATTERN);

/**
 * 失败收场的话四种（编排者 2026-12-01 补充裁定，审查 D-02 之后；规格 RL-45 勘误）：这次发布相对线上是怎么收场的。
 * untouched 线上没动；switched_back 切回了上一版；not_switched_back 切了、没能切回；unconfirmed 切换命令没有带回结果、
 * 也问不出来。失败的和被打断的记录才有值；成功的、在跑的和这一列之前的老记录是空串——页面按它说那一句，不再从
 * step 和 switchedBack 推（「问不出来」那一种 step 停在 switch、switchedBack 假，推出来会是「线上没动」，正好相反）。
 */
export const failureKindSchema = z.enum([
  "",
  "untouched",
  "switched_back",
  "not_switched_back",
  "unconfirmed",
]);
export type FailureKind = z.output<typeof failureKindSchema>;

/** 健康七值（规格 RL-29）。 */
export const healthSchema = z.enum([
  "not_deployed",
  "disabled",
  "unreachable",
  "stopped",
  "unhealthy",
  "healthy",
  "unknown",
]);
export type Health = z.output<typeof healthSchema>;

/** 在跑、成功、失败、被打断。 */
export const releaseStatusSchema = z.enum(["running", "succeeded", "failed", "interrupted"]);
export type ReleaseStatus = z.output<typeof releaseStatusSchema>;

/** 人、自动、回退。 */
export const triggerSchema = z.enum(["person", "auto", "rollback"]);
export type Trigger = z.output<typeof triggerSchema>;

export const stepNameSchema = z.enum(STEPS);
export const stepStatusSchema = z.enum(STEP_STATUSES);

/**
 * 预检的八种原因码（规格 RL-35；2026-12-03 随 RL-38 加 data_job_in_flight，七种成八种），次序就是规格表的次序：
 * 几个同时在时回判的次序里第一个（evaluate 里的次序）。
 */
export const preflightReasons = z.enum([
  "binding_disabled",
  "release_in_flight",
  "unconfigured",
  "declaration_missing",
  "declaration_invalid",
  "nothing_to_rollback",
  "server_unreachable",
  "data_job_in_flight",
]);
export type PreflightReason = z.output<typeof preflightReasons>;

/**
 * Binding 恰好十六个键：2026-11-30 勘误后多了 lastHealthyAt；同日真机实弹后又加 deployedVersion
 * （发成那一刻健康检查读到的自报版本，「运行的版本和发出去的不一致」拿它做基准，空串是那一刻没自报）。
 */
export const bindingSchema = z.strictObject({
  id: uuid,
  projectId: uuid,
  serverId: uuid,
  enabled: z.boolean(),
  autoRelease: z.boolean(),
  deployedCommit: commitOrEmpty,
  deployedAt: datetimeOrEmpty,
  ahead: z.boolean(),
  health: healthSchema,
  healthCheckedAt: datetimeOrEmpty,
  lastHealthyAt: datetimeOrEmpty,
  runningVersion: z.string(),
  deployedVersion: z.string(),
  lastReleaseId: uuidOrEmpty,
  createdAt: datetime,
  updatedAt: datetime,
});

/**
 * Release 恰好十五个键；bindingId 在绑定被移除之后是空串。failureKind 是 2026-12-01 加的第十五个（规格 RL-45 勘误）：
 * 失败收场是哪一种，不是失败的记录和老记录是空串。
 */
export const releaseSchema = z.strictObject({
  id: uuid,
  projectId: uuid,
  serverId: uuid,
  serverName: z.string(),
  bindingId: uuidOrEmpty,
  commit,
  trigger: triggerSchema,
  status: releaseStatusSchema,
  step: stepNameSchema,
  reason: z.string(),
  switchedBack: z.boolean(),
  failureKind: failureKindSchema,
  createdById: uuid.nullable(),
  startedAt: datetime,
  finishedAt: datetimeOrEmpty,
});

export const stepSchema = z.strictObject({
  name: stepNameSchema,
  status: stepStatusSchema,
  startedAt: datetimeOrEmpty,
  finishedAt: datetimeOrEmpty,
  reason: z.string(),
});

/** ReleaseDetail 是 Release 加七项 steps。 */
export const releaseDetailSchema = releaseSchema.extend({ steps: z.array(stepSchema).length(7) });

/** Preflight 恰好七个键；pendingMigrations 读不到是 null。 */
export const preflightSchema = z.strictObject({
  deployable: z.boolean(),
  reasons: z.array(preflightReasons),
  commit: commitOrEmpty,
  subject: z.string(),
  committedAt: datetimeOrEmpty,
  fromCommit: commitOrEmpty,
  pendingMigrations: z.array(z.string()).nullable(),
});

// ---- 请求体、查询串、路径参数：都是严格对象，路径参数都是编号（规格「路由与总则」） ----

export const createBindingRequest = z.strictObject({ projectId: uuid, serverId: uuid });
/** autoRelease 必须是布尔。 */
export const updateBindingRequest = z.strictObject({ autoRelease: z.boolean() });
export const listBindingsQuery = z.strictObject({
  serverId: uuid.optional(),
  projectId: uuid.optional(),
});
/** 预检的 mode 是规格路由表之外多出的一个查询参数（设计 06b「契约」；编排者同日采纳）：缺省 release。 */
export const preflightQuery = z.strictObject({ mode: z.enum(["release", "rollback"]).optional() });
export const listReleasesQuery = z.strictObject({
  projectId: uuid.optional(),
  serverId: uuid.optional(),
  status: releaseStatusSchema.optional(),
  cursor: uuid.optional(),
});
/** 日志的游标：整数，缺省 0。查询串里来的是文字，先转成数。 */
export const releaseLogQuery = z.strictObject({ after: z.coerce.number().int().min(0).optional() });
export const bindingParams = z.strictObject({ bindingId: uuid });
export const releaseParams = z.strictObject({ releaseId: uuid });

// ---- 回应 ----

export const bindingListSchema = z.strictObject({ bindings: z.array(bindingSchema) });
export const singleBindingSchema = z.strictObject({ binding: bindingSchema });
export const singlePreflightSchema = z.strictObject({ preflight: preflightSchema });
export const singleReleaseSchema = z.strictObject({ release: releaseSchema });
export const singleReleaseDetailSchema = z.strictObject({ release: releaseDetailSchema });
/** nextCursor 没有更多是空串。 */
export const releaseListSchema = z.strictObject({
  releases: z.array(releaseSchema),
  nextCursor: uuidOrEmpty,
  hasMore: z.boolean(),
});
export const releaseLogPageSchema = z.strictObject({
  lines: z.array(z.strictObject({ seq: z.number().int().min(1), at: datetime, text: z.string() })),
  nextAfter: z.number().int().min(0),
  hasMore: z.boolean(),
});
export const okSchema = z.strictObject({ ok: z.literal(true) });

/**
 * 上限的缺省值（规格「未确定」的几个初值，2026-11-30；单元测试钉住）：都是初值，没有实测依据。
 * 日志一页 200 行、一条发布至多 500 行；记录清单一页 50 条；原始输出每条绑定至多留最近 10 次发布；
 * 迁移预告至多 500 个名字；迁移那一步 list 的输出至多 500 行、每行 1 到 200 个字符。
 */
export const LIMITS = {
  logPage: 200,
  logKeep: 500,
  listPage: 50,
  rawKeep: 10,
  migrationPreviewMax: 500,
  migrationListMax: 500,
  migrationNameMax: 200,
} as const;
