import { z } from "zod";
import { inspectionHits, unansweredReasons } from "./events.ts";
import { URL_RULE, modelUrlProblem } from "./url.ts";

/**
 * 接口上的形状（设计 12「形状」「校验规则」，规格 IN-02、IN-10、IN-15、IN-17、IN-18）。
 * 都是严格对象，生成的契约包是唯一出处。时间为带时区的 ISO 8601；编号是 UUID；「没有的值一律是空串」
 * 同发布模块的记法。只有形状，不起数据库；routes.ts 只依赖本文件。
 *
 * 配置恰好五个叶子，没有第六个：没有「只记」（IN-07），没有凭据（IN-10），没有模型名。
 * 地址的规则本身在 url.ts（纯函数），这里只接一句：形状不合的 400 由路由的校验钩子统一回，
 * `details.issues` 里带字段路径和那一句人话，页面据路径把它挨到字段旁。
 */

/** 几个上限（规格给的初值和旧值）。 */
export const LIMITS = {
  timeoutMinMs: 100,
  timeoutMaxMs: 30_000,
  urlMaxCodepoints: 2048,
  /** 自检样例处理后的文本至多这么多码点（规格 IN-18）。 */
  selftestTextMaxCodepoints: 120,
  /** 最近的记录至多回这么多条（规格 IN-17 的旧值）。 */
  recentMax: 30,
} as const;

const uuid = z.string().uuid();
const datetime = z.iso.datetime();
const datetimeOrEmpty = z.union([datetime, z.literal("")]);

const TIMEOUT_RULE = `超时要在 ${String(LIMITS.timeoutMinMs)} 到 ${String(LIMITS.timeoutMaxMs)} 毫秒之间`;
const THRESHOLD_RULE = "阈值要大于 0、小于 1";

/** 一次问一次的上界（规格 IN-02：100 到 30000 的整数）。 */
export const timeoutMsSchema = z
  .number()
  .int(TIMEOUT_RULE)
  .min(LIMITS.timeoutMinMs, TIMEOUT_RULE)
  .max(LIMITS.timeoutMaxMs, TIMEOUT_RULE);
/** 疑似线：大于 0、小于 1（开区间）。 */
export const thresholdSchema = z.number().refine((value) => value > 0 && value < 1, THRESHOLD_RULE);

/** 模型层的地址：空串是「没配」，收下；否则是 http 或 https 的绝对地址，至多 2048 个码点。 */
export const modelUrlSchema = z
  .string()
  .refine(
    (value) => value === "" || modelUrlProblem(value, LIMITS.urlMaxCodepoints) === undefined,
    `${URL_RULE}，至多 ${String(LIMITS.urlMaxCodepoints)} 个字符`,
  );

/** 模型层的四项（规格「几样形状」）。 */
export const inspectionModelConfigSchema = z.strictObject({
  enabled: z.boolean(),
  url: z.string(),
  timeoutMs: timeoutMsSchema,
  threshold: thresholdSchema,
});

/** InspectionConfig 两个键、五个叶子。 */
export const inspectionConfigSchema = z.strictObject({
  enabled: z.boolean(),
  model: inspectionModelConfigSchema,
});

/** 状态里的模型层一块：五个键（规格「几样形状」）。 */
export const inspectionModelStatusSchema = z.strictObject({
  /** 启动时凭据非空就是真。 */
  credentialSet: z.boolean(),
  alive: z.enum(["unknown", "up", "down"]),
  /** 上一次探活的时刻；没有就是空串。 */
  aliveCheckedAt: datetimeOrEmpty,
  /** 探活回应里自报的引擎名；没有就是空串。 */
  backend: z.string(),
  lastUnanswered: z.strictObject({ at: datetime, reason: z.enum(unansweredReasons) }).nullable(),
});

const redactionRecord = z.strictObject({
  at: datetime,
  kind: z.literal("redaction"),
  detail: z.strictObject({
    sessionId: uuid,
    projectId: uuid,
    direction: z.enum(["in", "out"]),
    hits: inspectionHits,
  }),
});
const flaggedRecord = z.strictObject({
  at: datetime,
  kind: z.literal("flagged"),
  detail: z.strictObject({
    sessionId: uuid,
    projectId: uuid,
    confidence: z.number().min(0).max(1),
  }),
});
const unansweredRecord = z.strictObject({
  at: datetime,
  kind: z.literal("unanswered"),
  detail: z.strictObject({ reason: z.enum(unansweredReasons) }),
});
const selftestRecord = z.strictObject({
  at: datetime,
  kind: z.literal("selftest"),
  detail: z.strictObject({ passed: z.boolean() }),
});

/** 最近的一条记录：detail 的键随 kind 定（规格 IN-17）。契约里是按 kind 分支的联合。 */
export const inspectionRecordSchema = z.union([
  redactionRecord,
  flaggedRecord,
  unansweredRecord,
  selftestRecord,
]);

/** InspectionStatus 三个键。 */
export const inspectionStatusSchema = z.strictObject({
  config: inspectionConfigSchema,
  model: inspectionModelStatusSchema,
  recent: z.array(inspectionRecordSchema),
});

/** 自检结果（规格 IN-18、IN-19）：samples 恰好两项。 */
export const selftestSampleSchema = z.strictObject({
  tag: z.enum(["credential", "discussion"]),
  /** 结论是脱敏。 */
  changed: z.boolean(),
  hits: inspectionHits,
  /** 处理后的文本，至多 LIMITS.selftestTextMaxCodepoints 个码点。 */
  text: z.string(),
});
export const selftestSchema = z.strictObject({
  passed: z.boolean(),
  gateEnabled: z.boolean(),
  samples: z.tuple([selftestSampleSchema, selftestSampleSchema]),
});

const modelPatch = z
  .strictObject({
    enabled: z.boolean().optional(),
    url: modelUrlSchema.optional(),
    timeoutMs: timeoutMsSchema.optional(),
    threshold: thresholdSchema.optional(),
  })
  .refine(
    (patch) =>
      patch.enabled !== undefined ||
      patch.url !== undefined ||
      patch.timeoutMs !== undefined ||
      patch.threshold !== undefined,
    // 路径留空：这条挂在 model 下面，外层拼出来就是 model（页面按路径的第一段找字段）。
    { message: "model 里至少带一个键", path: [] },
  );

/** 改配置的请求体：严格对象，多一个键 400；顶层 enabled、model 至少一样；带了 model，里面至少一个键。 */
export const updateInspectionConfigRequest = z
  .strictObject({ enabled: z.boolean().optional(), model: modelPatch.optional() })
  .refine((body) => body.enabled !== undefined || body.model !== undefined, {
    message: "至少带一个要改的键",
    path: [],
  });

export type InspectionConfigShape = z.output<typeof inspectionConfigSchema>;
export type InspectionStatusShape = z.output<typeof inspectionStatusSchema>;
export type InspectionRecordShape = z.output<typeof inspectionRecordSchema>;
export type SelftestShape = z.output<typeof selftestSchema>;
export type SelftestSampleShape = z.output<typeof selftestSampleSchema>;
export type ConfigPatch = z.output<typeof updateInspectionConfigRequest>;
