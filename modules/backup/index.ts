import { bind, fail, requireUser, type AnyRouteBinding, type AppEnv } from "@nexus/http-kit";
import type { Context } from "hono";
import { backupErrorCodes } from "./codes.ts";
import {
  getBackupRunRoute,
  getBackupStatusRoute,
  listBackupArtifactsRoute,
  listBackupRunsRoute,
  startBackupRunRoute,
} from "./routes.ts";
import { createBackupRunner, type BackupRunner } from "./runner.ts";
import { createBackupScheduler, type BackupScheduler } from "./scheduler.ts";
import { createBackupService, type BackupService } from "./service.ts";
import { createBackupContext, resolveBackupDeps, sentences, type BackupDeps } from "./shared.ts";

/**
 * 备份模块唯一出口（铁律 3；设计 P3「模块边界」）。
 * 别的模块和应用只准 import 本文件；路由处理函数只做入参提取、用例分派与状态码映射。
 */

export interface BackupModule {
  bindings: readonly AnyRouteBinding[];
  service: BackupService;
  runner: BackupRunner;
  scheduler: BackupScheduler;
}

const actorIdOf = (c: Context<AppEnv>): string => requireUser(c).id;
const traceIdOf = (c: Context<AppEnv>): string => c.get("requestId");

export function createBackupModule(deps: BackupDeps): BackupModule {
  const resolved = resolveBackupDeps(deps);
  const ctx = createBackupContext(resolved);
  const runner = createBackupRunner(ctx);
  let scheduler!: BackupScheduler;
  const service = createBackupService(ctx, { runner, scheduler: () => scheduler });
  scheduler = createBackupScheduler({
    timers: resolved.timers,
    now: resolved.now,
    enabled: resolved.tuning.autoEnabled,
    hour: resolved.tuning.scheduleHour,
    minute: resolved.tuning.scheduleMinute,
    trigger: () => service.runScheduledOnce(),
    log: resolved.log,
  });

  return {
    service,
    runner,
    scheduler,
    bindings: [
      bind(getBackupStatusRoute, async (c) => c.json(await service.status(), 200)),
      bind(listBackupArtifactsRoute, async (c) =>
        c.json(await service.listArtifacts(c.req.valid("query")), 200),
      ),
      bind(listBackupRunsRoute, async (c) =>
        c.json(await service.listRuns(c.req.valid("query")), 200),
      ),
      bind(getBackupRunRoute, async (c) => {
        const detail = await service.getRun(c.req.valid("param").runId);
        return detail === undefined
          ? fail(c, 404, "not_found", sentences.runNotFound)
          : c.json(detail, 200);
      }),
      bind(startBackupRunRoute, async (c) => {
        const body = c.req.valid("json") ?? {};
        const result = await service.startRun(actorIdOf(c), body, traceIdOf(c));
        if (result.kind === "not_found") {
          return fail(c, 404, "not_found", result.message);
        }
        if (result.kind === "already_running") {
          return fail(c, 409, backupErrorCodes.alreadyRunning, sentences.alreadyRunning, {
            runningRunId: result.runningRunId,
          });
        }
        return c.json({ run: result.run }, 202);
      }),
    ],
  };
}

// ---- 出口：组合根、契约管线、测试与定制扩展用 ----

export { backupContract } from "./routes.ts";
export { backupErrorCodes, type BackupErrorCode } from "./codes.ts";
export { backupArtifacts, backupItems, backupRuns } from "./schema.ts";
export { createBackupRepo } from "./repo.ts";
export type {
  ArtifactListFilter,
  BackupArtifactRow,
  BackupItemRow,
  BackupRepo,
  BackupRunRow,
  NewBackupArtifact,
  NewBackupItem,
  NewBackupRun,
  RegistryLogicalSnapshot,
  RetainedTarget,
  SettleRunPatch,
} from "./repo.ts";
export type { BackupService, StartRunResult } from "./service.ts";
export type { BackupRunner, LaunchOptions } from "./runner.ts";
export { nextScheduledRunAt, type BackupScheduler } from "./scheduler.ts";
export {
  classifyRunStatus,
  DEFAULT_TUNING,
  isBackupStale,
  isBindingFailed,
  sentences,
} from "./shared.ts";
export type { BackupDeps, BackupLog, BackupTuning } from "./shared.ts";
export {
  BACKUP_DIR_NAME,
  BACKUP_PATH_SCRIPT,
  PRUNE_FILES_SCRIPT,
  SCRIPT_ARG0,
  backupDirOf,
  dataRootOf,
  formatBackupFileName,
  isSafeFileName,
  parseBackupOutput,
  projectDirOf,
  remoteCommand,
  scriptOf,
  selectArtifactsToPrune,
} from "./remote.ts";
export type { ParsedBackupOutput } from "./remote.ts";
export {
  REGISTRY_DECLARED_PATH,
  REGISTRY_DIR_NAME,
  RegistryBackupError,
  createLogicalSnapshotWriter,
  createPgDumpWriter,
  ensureRegistryBackupDir,
  formatRegistryFileName,
  pgEnvFromUrl,
  pruneRegistryFiles,
  registryBackupDirOf,
  runRegistryBackup,
} from "./registry-backup.ts";
export type {
  RegistryBackupOutcome,
  RegistrySnapshotRequest,
  RegistrySnapshotWriter,
  RegistrySnapshotWriterResult,
} from "./registry-backup.ts";
export {
  BACKUP_EVENT_TYPES,
  BACKUP_RUN_FAILED,
  BACKUP_RUN_INTERRUPTED,
  BACKUP_RUN_PARTIAL,
  BACKUP_RUN_STARTED,
  BACKUP_RUN_SUCCEEDED,
  backupRunFailedPayload,
  backupRunInterruptedPayload,
  backupRunPartialPayload,
  backupRunStartedPayload,
  backupRunSucceededPayload,
  payloadSchemas,
} from "./events.ts";
export type { BackupEventType } from "./events.ts";
export {
  BACKUP_LIMITS,
  backupAlreadyRunningBodySchema,
  backupArtifactListSchema,
  backupArtifactSchema,
  backupArtifactStatusSchema,
  backupBindingStatusSchema,
  backupItemSchema,
  backupItemStatusSchema,
  backupRunDetailSchema,
  backupRunListSchema,
  backupRunParams,
  backupRunSchema,
  backupRunStatusSchema,
  backupScheduleInfoSchema,
  backupScopeSchema,
  backupStatusSchema,
  backupTargetKindSchema,
  backupTriggerSchema,
  listBackupArtifactsQuery,
  listBackupRunsQuery,
  registryBackupStatusSchema,
  startBackupRequestSchema,
  startBackupResponseSchema,
} from "./schemas.ts";
export type {
  BackupArtifactListShape,
  BackupArtifactShape,
  BackupArtifactStatus,
  BackupBindingStatusShape,
  BackupItemShape,
  BackupItemStatus,
  BackupRunDetailShape,
  BackupRunListShape,
  BackupRunShape,
  BackupRunStatus,
  BackupScheduleInfoShape,
  BackupScope,
  BackupStatusShape,
  BackupTargetKind,
  BackupTrigger,
  ListBackupArtifactsQuery,
  ListBackupRunsQuery,
  RegistryBackupStatusShape,
  StartBackupRequest,
  StartBackupResponseShape,
} from "./schemas.ts";
export { createFakeBackupServer } from "./testing/fake-backup-server.ts";
export type {
  FakeBackupCall,
  FakeBackupEntry,
  FakeBackupOptions,
  FakeBackupOutcomeKind,
  FakeBackupServer,
  FakeBackupWorldFile,
} from "./testing/fake-backup-server.ts";
