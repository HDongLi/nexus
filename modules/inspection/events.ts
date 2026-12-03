import { z } from "zod";

/**
 * 安检模块发出的四个事件（规格的事件表，IN-28；设计 12「事件」，2026-12-03 T-0095）。名字全是三段，现有 eventName 放行；
 * source 都是 inspection，**都没有 subject**（信封的 subject 本来就可省：配置和自检是全平台的事，模型层的两条在载荷里
 * 带了会话和工程）。payload 全是 strictObject：发出去之前先过形状（shared.ts 的上下文），多一个键当场抛——
 * IN-29（不带正文、样例、凭据、路径）靠这道闸保住。
 *
 * 由人触发的两条（配置、自检）带 actorId（admin 路由上来的，必有）和那条请求的 traceId；模型层的两条是平台事后做的，
 * 没有 actorId 这个键，信封上带**那条消息的**请求号（为了对账）；`flagged` 的 payload 另按规格事件表带一份（`unanswered` 只在信封上带）。
 */

/** 配置真变了（含闸和模型层开关）。 */
export const CONFIG_UPDATED = "inspection.config.updated" as const;
/** 每次自检。 */
export const SELFTEST_RUN = "inspection.selftest.run" as const;
/** 模型层判了疑似。 */
export const MODEL_FLAGGED = "inspection.model.flagged" as const;
/** 模型层没答上（同一原因 60 秒内至多一条）。 */
export const MODEL_UNANSWERED = "inspection.model.unanswered" as const;

/** 四个事件名，固定次序。 */
export const INSPECTION_EVENT_NAMES = [
  CONFIG_UPDATED,
  SELFTEST_RUN,
  MODEL_FLAGGED,
  MODEL_UNANSWERED,
] as const;

const id = z.string().uuid();
/** 请求号：调用方带来的至多 128 个字符，平台铸的是 UUID（应用的 requestId 中间件）。 */
const traceId = z.string().min(1).max(128);

/** 一处命中：类型和次数。只有元数据，没有原值（规格 A-68 的同一条纪律）。 */
export const inspectionHits = z
  .array(z.strictObject({ type: z.string().min(1), count: z.number().int().min(1) }))
  .max(32);

/** 没答上的三种原因（规格 IN-26）。 */
export const unansweredReasons = ["unreachable", "timeout", "bad-answer"] as const;
export type UnansweredReason = (typeof unansweredReasons)[number];

/** 一处改动的前后两个值。五个叶子都记前后值：地址里不会有凭据、查询串（校验挡着），照入口地址的先例。 */
const boolChange = z.strictObject({ from: z.boolean(), to: z.boolean() });
const numberChange = z.strictObject({ from: z.number(), to: z.number() });
const textChange = z.strictObject({ from: z.string(), to: z.string() });

/** changes 的五个键；只列真变了的，至少一个。 */
export const configChanges = z
  .strictObject({
    enabled: boolChange.optional(),
    modelEnabled: boolChange.optional(),
    url: textChange.optional(),
    timeoutMs: numberChange.optional(),
    threshold: numberChange.optional(),
  })
  .refine(
    (changes) =>
      changes.enabled !== undefined ||
      changes.modelEnabled !== undefined ||
      changes.url !== undefined ||
      changes.timeoutMs !== undefined ||
      changes.threshold !== undefined,
    { message: "changes 里至少要有一处改动" },
  );

export const configUpdatedPayload = z.strictObject({ actorId: id, changes: configChanges });
export const selftestRunPayload = z.strictObject({
  passed: z.boolean(),
  /** 第一条样例（带编造凭据的那条）的命中。 */
  hits: inspectionHits,
  actorId: id,
});
export const modelFlaggedPayload = z.strictObject({
  sessionId: id,
  projectId: id,
  /** 0 到 1 的数（含两端）。 */
  confidence: z.number().min(0).max(1),
  /** 那条消息的请求号；没有请求号的（平台发的）安检自己铸一个。 */
  traceId,
});
export const modelUnansweredPayload = z.strictObject({
  reason: z.enum(unansweredReasons),
  projectId: id,
});

/** 事件类型到 payload 形状的登记。shared.ts 的 emit 按它查，多一个键当场抛。 */
export const payloadSchemas: Record<string, z.ZodType> = {
  [CONFIG_UPDATED]: configUpdatedPayload,
  [SELFTEST_RUN]: selftestRunPayload,
  [MODEL_FLAGGED]: modelFlaggedPayload,
  [MODEL_UNANSWERED]: modelUnansweredPayload,
};

export type ConfigChanges = z.output<typeof configChanges>;
export type ConfigUpdatedPayload = z.output<typeof configUpdatedPayload>;
export type SelftestRunPayload = z.output<typeof selftestRunPayload>;
export type ModelFlaggedPayload = z.output<typeof modelFlaggedPayload>;
export type ModelUnansweredPayload = z.output<typeof modelUnansweredPayload>;
