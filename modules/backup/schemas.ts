import { z } from "zod";

/**
 * 备份编排模块的契约形状（规格 docs/spec/backup.md「形状定义」与 BK-01..BK-04；设计 P3「契约」）。
 * 路由声明、契约测试、用例共用同一套严格对象，键不多不少。
 */

const uuid = z.string().uuid();
const datetime = z.iso.datetime();
const datetimeOrEmpty = z.union([datetime, z.literal("")]);
const nonNegativeInt = z.number().int().min(0);
const positiveInt = z.number().int().min(1);
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

export const backupTriggerSchema = z.enum(["manual", "scheduled"]);
export type BackupTrigger = z.output<typeof backupTriggerSchema>;

export const backupScopeSchema = z.enum(["all", "projects", "registry"]);
export type BackupScope = z.output<typeof backupScopeSchema>;

export const backupRunStatusSchema = z.enum([
  "running",
  "succeeded",
  "partial",
  "failed",
  "interrupted",
]);
export type BackupRunStatus = z.output<typeof backupRunStatusSchema>;

export const backupTargetKindSchema = z.enum(["db", "file", "dir", "registry"]);
export type BackupTargetKind = z.output<typeof backupTargetKindSchema>;

export const backupItemStatusSchema = z.enum(["succeeded", "failed", "skipped"]);
export type BackupItemStatus = z.output<typeof backupItemStatusSchema>;

export const backupArtifactStatusSchema = z.enum(["retained", "pruned"]);
export type BackupArtifactStatus = z.output<typeof backupArtifactStatusSchema>;

/** BackupRun 恰好十二个键（规格「形状定义」）。 */
export const backupRunSchema = z.strictObject({
  id: uuid,
  trigger: backupTriggerSchema,
  scope: backupScopeSchema,
  status: backupRunStatusSchema,
  createdById: uuid.nullable(),
  startedAt: datetime,
  finishedAt: datetimeOrEmpty,
  succeededCount: nonNegativeInt,
  failedCount: nonNegativeInt,
  skippedCount: nonNegativeInt,
  totalBytes: nonNegativeInt,
  summary: z.string(),
});
export type BackupRunShape = z.output<typeof backupRunSchema>;

/** BackupItem 恰好十一个键（规格「形状定义」）。 */
export const backupItemSchema = z.strictObject({
  id: uuid,
  bindingId: uuid.nullable(),
  projectId: uuid.nullable(),
  serverId: uuid.nullable(),
  targetKind: backupTargetKindSchema,
  declaredPath: z.string(),
  status: backupItemStatusSchema,
  sizeBytes: nonNegativeInt,
  artifactId: uuid.nullable(),
  reason: z.string(),
  finishedAt: datetime,
});
export type BackupItemShape = z.output<typeof backupItemSchema>;

/** BackupArtifact 恰好十三个键（规格「形状定义」）。 */
export const backupArtifactSchema = z.strictObject({
  id: uuid,
  runId: uuid,
  bindingId: uuid.nullable(),
  projectId: uuid.nullable(),
  serverId: uuid.nullable(),
  targetKind: backupTargetKindSchema,
  declaredPath: z.string(),
  fileName: z.string(),
  sizeBytes: nonNegativeInt,
  sha256: sha256Hex,
  status: backupArtifactStatusSchema,
  createdAt: datetime,
  prunedAt: datetimeOrEmpty,
});
export type BackupArtifactShape = z.output<typeof backupArtifactSchema>;

/** BackupBindingStatus 恰好九个键（规格「形状定义」）。 */
export const backupBindingStatusSchema = z.strictObject({
  bindingId: uuid,
  projectId: uuid,
  serverId: uuid,
  enabled: z.boolean(),
  count: nonNegativeInt,
  latestAt: datetimeOrEmpty,
  latestSize: nonNegativeInt,
  lastFailedAt: datetimeOrEmpty,
  stale: z.boolean(),
});
export type BackupBindingStatusShape = z.output<typeof backupBindingStatusSchema>;

/** RegistryBackupStatus 恰好七个键（规格「形状定义」）。 */
export const registryBackupStatusSchema = z.strictObject({
  enabled: z.boolean(),
  count: nonNegativeInt,
  latestAt: datetimeOrEmpty,
  latestSize: nonNegativeInt,
  lastFailedAt: datetimeOrEmpty,
  stale: z.boolean(),
  keepCount: positiveInt,
});
export type RegistryBackupStatusShape = z.output<typeof registryBackupStatusSchema>;

/** BackupScheduleInfo 恰好四个键（规格「形状定义」）。 */
export const backupScheduleInfoSchema = z.strictObject({
  enabled: z.boolean(),
  hour: z.number().int().min(0).max(23),
  minute: z.number().int().min(0).max(59),
  nextRunAt: datetimeOrEmpty,
});
export type BackupScheduleInfoShape = z.output<typeof backupScheduleInfoSchema>;

// ---- 请求入参（规格 BK-02） ----

export const listBackupArtifactsQuery = z.strictObject({
  projectId: uuid.optional(),
  serverId: uuid.optional(),
  bindingId: uuid.optional(),
  includePruned: z.enum(["true", "false"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
export type ListBackupArtifactsQuery = z.output<typeof listBackupArtifactsQuery>;

export const listBackupRunsQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
export type ListBackupRunsQuery = z.output<typeof listBackupRunsQuery>;

export const backupRunParams = z.strictObject({
  runId: uuid,
});

export const startBackupRequestSchema = z
  .strictObject({
    scope: backupScopeSchema.optional(),
    projectId: uuid.optional(),
    bindingId: uuid.optional(),
  })
  .superRefine((data, ctx) => {
    if (data.projectId !== undefined && data.bindingId !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["bindingId"],
        message: "不能同时指定 projectId 与 bindingId",
      });
    }
    if (
      data.scope === "registry" &&
      (data.projectId !== undefined || data.bindingId !== undefined)
    ) {
      ctx.addIssue({
        code: "custom",
        path: [data.projectId !== undefined ? "projectId" : "bindingId"],
        message: "scope 为 registry 时不能指定 projectId 或 bindingId",
      });
    }
  });
export type StartBackupRequest = z.output<typeof startBackupRequestSchema>;

// ---- 响应形状 ----

export const backupStatusSchema = z.strictObject({
  schedule: backupScheduleInfoSchema,
  runningRunId: uuid.nullable(),
  bindings: z.array(backupBindingStatusSchema),
  registry: registryBackupStatusSchema,
  staleCount: nonNegativeInt,
  failedBindingCount: nonNegativeInt,
  keepCount: positiveInt,
  staleThresholdHours: positiveInt,
});
export type BackupStatusShape = z.output<typeof backupStatusSchema>;

export const backupArtifactListSchema = z.strictObject({
  artifacts: z.array(backupArtifactSchema),
  keepCount: positiveInt,
});
export type BackupArtifactListShape = z.output<typeof backupArtifactListSchema>;

export const backupRunListSchema = z.strictObject({
  runs: z.array(backupRunSchema),
});
export type BackupRunListShape = z.output<typeof backupRunListSchema>;

export const backupRunDetailSchema = z.strictObject({
  run: backupRunSchema,
  items: z.array(backupItemSchema),
});
export type BackupRunDetailShape = z.output<typeof backupRunDetailSchema>;

export const startBackupResponseSchema = z.strictObject({
  run: backupRunSchema,
});
export type StartBackupResponseShape = z.output<typeof startBackupResponseSchema>;

/** 409 backup_already_running 冲突形状（设计 P3「契约」）：带当前在跑编号。 */
export const backupAlreadyRunningBodySchema = z.object({
  error: z.object({
    code: z.string().min(1),
    message: z.string().min(1),
    requestId: z.string().min(1),
    details: z.strictObject({ runningRunId: uuid }),
  }),
});

export const BACKUP_LIMITS = {
  defaultArtifactsLimit: 100,
  maxArtifactsLimit: 200,
  defaultRunsLimit: 20,
  maxRunsLimit: 100,
} as const;
