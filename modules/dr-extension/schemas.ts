import { z } from "zod";

/**
 * 异地容灾与外部存活监控定制扩展契约形状（规格 DR-01..DR-16；设计 P6 §2.1）。
 * 路由声明、契约测试与用例共用同一套严格 Zod v4 对象，键不多不少。
 */

const uuid = z.uuid();
const datetime = z.iso.datetime();
const datetimeOrEmpty = z.union([datetime, z.literal("")]);
const nonNegativeInt = z.number().int().min(0);
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

export const DR_LIMITS = {
  defaultRunsLimit: 20,
  maxRunsLimit: 100,
} as const;

export const drRunStatusSchema = z.enum([
  "running",
  "succeeded",
  "partial",
  "failed",
  "interrupted",
]);
export type DrRunStatus = z.output<typeof drRunStatusSchema>;

export const drItemTargetKindSchema = z.enum(["db", "file", "dir"]);
export type DrItemTargetKind = z.output<typeof drItemTargetKindSchema>;

export const drItemStatusSchema = z.enum(["succeeded", "failed", "skipped"]);
export type DrItemStatus = z.output<typeof drItemStatusSchema>;

export const capabilityEntrySchema = z.strictObject({
  enabled: z.boolean(),
  provider: z.string().min(1).nullable(),
});
export type CapabilityEntryShape = z.output<typeof capabilityEntrySchema>;

/** ExtensionCapabilities 恰好两个键（规格「形状定义」）。 */
export const extensionCapabilitiesSchema = z.strictObject({
  dr: capabilityEntrySchema,
  uptime: capabilityEntrySchema,
});
export type ExtensionCapabilitiesShape = z.output<typeof extensionCapabilitiesSchema>;

/** DrTargetSummary 恰好四个键（绝不含凭据、端点 URL 或内网地址）。 */
export const drTargetSummarySchema = z.strictObject({
  provider: z.string().min(1),
  bucket: z.string().min(1),
  region: z.string().min(1),
  prefix: z.string().min(1),
});
export type DrTargetSummaryShape = z.output<typeof drTargetSummarySchema>;

/** DrRun 恰好十八个键（规格「形状定义」）。 */
export const drRunSchema = z.strictObject({
  id: uuid,
  trigger: z.literal("manual"),
  provider: z.string().min(1),
  status: drRunStatusSchema,
  force: z.boolean(),
  projectId: uuid.nullable(),
  createdById: uuid.nullable(),
  startedAt: datetime,
  finishedAt: datetimeOrEmpty,
  totalItems: nonNegativeInt,
  completedItems: nonNegativeInt,
  succeededCount: nonNegativeInt,
  failedCount: nonNegativeInt,
  skippedCount: nonNegativeInt,
  totalBytes: nonNegativeInt,
  uploadedBytes: nonNegativeInt,
  currentLabel: z.string(),
  summary: z.string(),
});
export type DrRunShape = z.output<typeof drRunSchema>;

/** DrItem 恰好十三个键（规格「形状定义」）。 */
export const drItemSchema = z.strictObject({
  id: uuid,
  artifactId: uuid,
  bindingId: uuid,
  projectId: uuid,
  serverId: uuid,
  targetKind: drItemTargetKindSchema,
  declaredPath: z.string().min(1),
  fileName: z.string().min(1),
  sizeBytes: nonNegativeInt,
  sha256: sha256Hex,
  status: drItemStatusSchema,
  reason: z.string(),
  finishedAt: datetime,
});
export type DrItemShape = z.output<typeof drItemSchema>;

/** DrStatus 恰好十二个键（规格「形状定义」）。 */
export const drStatusSchema = z.strictObject({
  target: drTargetSummarySchema,
  runningRunId: uuid.nullable(),
  lastSucceededAt: datetimeOrEmpty,
  lastFailedAt: datetimeOrEmpty,
  lastRun: drRunSchema.nullable(),
  stale: z.boolean(),
  staleThresholdHours: z.number().int().min(1),
  keepCopies: z.number().int().min(1),
  latestBackupAt: datetimeOrEmpty,
  eligibleArtifactCount: nonNegativeInt,
  pendingArtifactCount: nonNegativeInt,
  hasNewerBackup: z.boolean(),
});
export type DrStatusShape = z.output<typeof drStatusSchema>;

export const startDrRunRequestSchema = z.strictObject({
  force: z.boolean().optional(),
  projectId: uuid.optional(),
});
export type StartDrRunRequest = z.output<typeof startDrRunRequestSchema>;

export const startDrRunResponseSchema = z.strictObject({
  run: drRunSchema,
});
export type StartDrRunResponseShape = z.output<typeof startDrRunResponseSchema>;

export const listDrRunsQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(DR_LIMITS.maxRunsLimit).optional(),
});
export type ListDrRunsQuery = z.output<typeof listDrRunsQuerySchema>;

export const drRunListSchema = z.strictObject({
  runs: z.array(drRunSchema),
});
export type DrRunListShape = z.output<typeof drRunListSchema>;

export const drRunParamsSchema = z.strictObject({
  runId: uuid,
});
export type DrRunParams = z.output<typeof drRunParamsSchema>;

export const drRunDetailSchema = z.strictObject({
  run: drRunSchema,
  items: z.array(drItemSchema),
});
export type DrRunDetailShape = z.output<typeof drRunDetailSchema>;

export const drAlreadyRunningBodySchema = z.strictObject({
  error: z.strictObject({
    code: z.literal("dr_already_running"),
    message: z.string(),
    requestId: z.string(),
    details: z.strictObject({ runningRunId: uuid }),
  }),
});

export const drNoArtifactsBodySchema = z.strictObject({
  error: z.strictObject({
    code: z.literal("dr_no_artifacts"),
    message: z.string(),
    requestId: z.string(),
  }),
});

export const drConflictBodySchema = z.union([drAlreadyRunningBodySchema, drNoArtifactsBodySchema]);

export const uptimeStatusQuerySchema = z.strictObject({
  refresh: z.enum(["true", "false"]).optional(),
});
export type UptimeStatusQuery = z.output<typeof uptimeStatusQuerySchema>;

export const uptimeMonitorStateSchema = z.enum(["up", "down", "pending", "maintenance", "unknown"]);
export type UptimeMonitorState = z.output<typeof uptimeMonitorStateSchema>;

/** UptimeMonitorItem 恰好七个键（规格「形状定义」）。 */
export const uptimeMonitorItemSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  group: z.string(),
  status: uptimeMonitorStateSchema,
  uptime24h: z.number().min(0).max(100).nullable(),
  pingMs: nonNegativeInt.nullable(),
  checkedAt: datetimeOrEmpty,
});
export type UptimeMonitorItemShape = z.output<typeof uptimeMonitorItemSchema>;

/** UptimeSummary 恰好四个键（规格「形状定义」）。 */
export const uptimeSummarySchema = z.strictObject({
  total: nonNegativeInt,
  up: nonNegativeInt,
  down: nonNegativeInt,
  degraded: nonNegativeInt,
});
export type UptimeSummaryShape = z.output<typeof uptimeSummarySchema>;

/** UptimeStatus 恰好七个键（规格「形状定义」）。 */
export const uptimeStatusSchema = z.strictObject({
  provider: z.string().min(1),
  state: z.enum(["ok", "degraded", "unavailable"]),
  cached: z.boolean(),
  fetchedAt: datetimeOrEmpty,
  summary: uptimeSummarySchema,
  monitors: z.array(uptimeMonitorItemSchema),
  reason: z.string(),
});
export type UptimeStatusShape = z.output<typeof uptimeStatusSchema>;
