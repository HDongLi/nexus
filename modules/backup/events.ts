import { z } from "zod";
import { backupScopeSchema, backupTriggerSchema } from "./schemas.ts";

/**
 * 备份模块五类事件与严格 payload 校验器（规格 BK-16、BK-04）。
 * 发出前经 payloadSchemas 严检，多一个键当场抛，防止路径/凭据/stderr 外泄。
 */

export const BACKUP_RUN_STARTED = "backup.run.started" as const;
export const BACKUP_RUN_SUCCEEDED = "backup.run.succeeded" as const;
export const BACKUP_RUN_PARTIAL = "backup.run.partial" as const;
export const BACKUP_RUN_FAILED = "backup.run.failed" as const;
export const BACKUP_RUN_INTERRUPTED = "backup.run.interrupted" as const;

export const BACKUP_EVENT_TYPES = [
  BACKUP_RUN_STARTED,
  BACKUP_RUN_SUCCEEDED,
  BACKUP_RUN_PARTIAL,
  BACKUP_RUN_FAILED,
  BACKUP_RUN_INTERRUPTED,
] as const;

export type BackupEventType = (typeof BACKUP_EVENT_TYPES)[number];

const uuid = z.string().uuid();
const nonNegativeInt = z.number().int().min(0);

const runBase = {
  runId: uuid,
  trigger: backupTriggerSchema,
  scope: backupScopeSchema,
};

export const backupRunStartedPayload = z.strictObject({
  ...runBase,
  actorId: uuid.nullable(),
});

export const backupRunSucceededPayload = z.strictObject({
  ...runBase,
  succeededCount: nonNegativeInt,
  skippedCount: nonNegativeInt,
  totalBytes: nonNegativeInt,
});

export const backupRunPartialPayload = z.strictObject({
  ...runBase,
  succeededCount: nonNegativeInt,
  failedCount: nonNegativeInt,
  skippedCount: nonNegativeInt,
  totalBytes: nonNegativeInt,
});

export const backupRunFailedPayload = z.strictObject({
  ...runBase,
  failedCount: nonNegativeInt,
  skippedCount: nonNegativeInt,
});

export const backupRunInterruptedPayload = z.strictObject(runBase);

export const payloadSchemas: Record<BackupEventType, z.ZodType> = {
  [BACKUP_RUN_STARTED]: backupRunStartedPayload,
  [BACKUP_RUN_SUCCEEDED]: backupRunSucceededPayload,
  [BACKUP_RUN_PARTIAL]: backupRunPartialPayload,
  [BACKUP_RUN_FAILED]: backupRunFailedPayload,
  [BACKUP_RUN_INTERRUPTED]: backupRunInterruptedPayload,
};

export type BackupRunStartedPayload = z.output<typeof backupRunStartedPayload>;
export type BackupRunSucceededPayload = z.output<typeof backupRunSucceededPayload>;
export type BackupRunPartialPayload = z.output<typeof backupRunPartialPayload>;
export type BackupRunFailedPayload = z.output<typeof backupRunFailedPayload>;
export type BackupRunInterruptedPayload = z.output<typeof backupRunInterruptedPayload>;
