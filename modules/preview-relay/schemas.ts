import { z } from "zod";

/**
 * 服务端预览中继模块的契约形状与严格入参校验（PR-01..PR-04，设计 D2，2026-12-07）。
 * 仅依赖 zod；所有请求与响应均为 strictObject，响应绝不含 port、pid、path、root、command、env 键。
 */

export const PREVIEW_LOG_DEFAULT_BYTES = 8_192;
export const PREVIEW_LOG_MAX_BYTES = 65_536;

const uuid = z.uuid();
const datetime = z.iso.datetime();

export const previewStatusSchema = z.enum(["stopped", "starting", "running", "stopping", "failed"]);
export const previewPhaseSchema = z.enum([
  "idle",
  "extracting",
  "building",
  "booting",
  "healthy",
  "stopping",
]);
export const previewTargetKindSchema = z.enum(["branch", "sandbox"]);
export const previewStopReasonSchema = z.enum([
  "",
  "manual",
  "idle_timeout",
  "restart",
  "platform_restart",
  "process_exit",
  "project_deleted",
]);

export type PreviewStatus = z.output<typeof previewStatusSchema>;
export type PreviewPhase = z.output<typeof previewPhaseSchema>;
export type PreviewTargetKind = z.output<typeof previewTargetKindSchema>;
export type PreviewStopReason = z.output<typeof previewStopReasonSchema>;

export const projectIdParam = z.strictObject({ projectId: uuid });

export const previewStartRequest = z.strictObject({
  /** 可选：指向该工程一个活跃沙盒的编号；省略时预览默认分支 main 最新提交。 */
  sandboxId: uuid.optional(),
});

export const previewLogQuery = z.strictObject({
  tailBytes: z.coerce.number().int().min(1).max(PREVIEW_LOG_MAX_BYTES).optional(),
});

/** PreviewInstance 恰好 19 键，绝不含 port、pid 或服务器绝对路径（PR-04）。 */
export const previewInstanceSchema = z.strictObject({
  projectId: uuid,
  slug: z.string(),
  status: previewStatusSchema,
  phase: previewPhaseSchema,
  targetKind: previewTargetKindSchema,
  sandboxId: uuid.nullable(),
  targetRef: z.string(),
  runningCommit: z.string(),
  latestCommit: z.string(),
  stale: z.boolean(),
  entryPath: z.string(),
  startedById: uuid.nullable(),
  startedAt: datetime.nullable(),
  stoppedAt: datetime.nullable(),
  lastActiveAt: datetime.nullable(),
  idleExpiresAt: datetime.nullable(),
  failureReason: z.string(),
  stopReason: previewStopReasonSchema,
  updatedAt: datetime.nullable(),
});

export const previewVersionCheckSchema = z.strictObject({
  targetRef: z.string(),
  runningCommit: z.string(),
  latestCommit: z.string(),
  stale: z.boolean(),
  checkedAt: datetime,
});

export const previewLogTailSchema = z.strictObject({
  text: z.string(),
  totalBytes: z.number().int().min(0),
  truncated: z.boolean(),
  updatedAt: datetime.nullable(),
});

export const previewListResponse = z.strictObject({ previews: z.array(previewInstanceSchema) });
export const singlePreviewResponse = z.strictObject({ preview: previewInstanceSchema });
export const versionCheckResponse = z.strictObject({
  preview: previewInstanceSchema,
  version: previewVersionCheckSchema,
});
export const previewLogResponse = z.strictObject({ log: previewLogTailSchema });

export type PreviewInstanceView = z.output<typeof previewInstanceSchema>;
export type PreviewVersionCheckView = z.output<typeof previewVersionCheckSchema>;
export type PreviewLogTailView = z.output<typeof previewLogTailSchema>;
