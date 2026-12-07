import { randomUUID } from "node:crypto";
import {
  BACKUP_RUN_FAILED,
  BACKUP_RUN_PARTIAL,
  BACKUP_RUN_SUCCEEDED,
  type BackupEventType,
} from "./events.ts";
import {
  pruneRegistryFiles,
  REGISTRY_DECLARED_PATH,
  RegistryBackupError,
  runRegistryBackup,
} from "./registry-backup.ts";
import { selectArtifactsToPrune } from "./remote.ts";
import type { BackupRunRow } from "./repo.ts";
import { recordSimpleItem, runProjectsPart, type RunCounters } from "./runner-remote.ts";
import type { BackupScope, BackupTrigger } from "./schemas.ts";
import {
  classifyRunStatus,
  formatRunSummary,
  reasonForRegistryError,
  sentences,
  type BackupContext,
} from "./shared.ts";

/**
 * 备份后台单飞执行器（规格 BK-05..BK-09、BK-11、BK-12、BK-16）。
 * 工程侧远端步骤在 runner-remote.ts；本文件负责本机注册表快照、终态落库发事件与优雅关停中止。
 */

export interface LaunchOptions {
  projectId?: string | undefined;
  bindingId?: string | undefined;
  traceId?: string | undefined;
}

export interface BackupRunner {
  launch(run: BackupRunRow, options?: LaunchOptions): Promise<void>;
  whenIdle(): Promise<void>;
  shutdown(): Promise<void>;
  isStopping(): boolean;
}

async function runRegistryPart(
  ctx: BackupContext,
  runId: string,
  scope: BackupScope,
  counters: RunCounters,
  signal: AbortSignal,
  isStopping: () => boolean,
): Promise<void> {
  if (signal.aborted) return;
  if (!ctx.deps.tuning.registryEnabled) {
    if (scope === "registry") {
      await recordSimpleItem(ctx, runId, {
        bindingId: null,
        projectId: null,
        serverId: null,
        targetKind: "registry",
        declaredPath: REGISTRY_DECLARED_PATH,
        status: "skipped",
        reason: sentences.registryDisabled,
      });
      counters.skippedCount += 1;
    }
    return;
  }

  const artifactId = randomUUID();
  try {
    const outcome = await runRegistryBackup({
      backupRoot: ctx.deps.backupRoot,
      at: ctx.now(),
      uniqueId: artifactId,
      writer: ctx.deps.registryWriter,
      signal,
      timeoutMs: ctx.deps.tuning.registryTimeoutMs,
    });

    const finishedAt = ctx.now();
    await ctx.deps.db.transaction(async (tx) => {
      await ctx.deps.repo.insertArtifact(tx, {
        id: artifactId,
        runId,
        bindingId: null,
        projectId: null,
        serverId: null,
        targetKind: "registry",
        declaredPath: REGISTRY_DECLARED_PATH,
        fileName: outcome.fileName,
        sizeBytes: outcome.sizeBytes,
        sha256: outcome.sha256,
        status: "retained",
        createdAt: finishedAt,
        prunedAt: null,
      });
      await ctx.deps.repo.insertItem(tx, {
        id: randomUUID(),
        runId,
        bindingId: null,
        projectId: null,
        serverId: null,
        targetKind: "registry",
        declaredPath: REGISTRY_DECLARED_PATH,
        status: "succeeded",
        sizeBytes: outcome.sizeBytes,
        artifactId,
        reason: "",
        finishedAt,
      });
    });

    counters.succeededCount += 1;
    counters.totalBytes += outcome.sizeBytes;

    // 规格 BK-09：新快照落库后再修剪旧代。
    const retained = await ctx.deps.repo.listRetainedForTarget(ctx.deps.db, { registry: true });
    const ordered = [
      ...retained.filter((row) => row.id === artifactId),
      ...retained.filter((row) => row.id !== artifactId),
    ];
    const excess = selectArtifactsToPrune(ordered, ctx.deps.tuning.registryKeepCount);
    if (excess.length > 0) {
      await pruneRegistryFiles(
        ctx.deps.backupRoot,
        excess.map((row) => row.fileName),
      );
      const prunedAt = ctx.now();
      await ctx.deps.db.transaction(async (tx) => {
        await ctx.deps.repo.markArtifactsPruned(
          tx,
          excess.map((row) => row.id),
          prunedAt,
        );
      });
    }
  } catch (err) {
    if (isStopping() && signal.aborted) return;
    ctx.deps.log.warn(
      {
        runId,
        code: err instanceof RegistryBackupError ? err.code : "unknown",
        stderr: err instanceof RegistryBackupError ? err.stderr : undefined,
        err,
      },
      "平台本机快照备份失败",
    );
    await recordSimpleItem(ctx, runId, {
      bindingId: null,
      projectId: null,
      serverId: null,
      targetKind: "registry",
      declaredPath: REGISTRY_DECLARED_PATH,
      status: "failed",
      reason: reasonForRegistryError(err),
    });
    counters.failedCount += 1;
  }
}

async function settleWithEvent(
  ctx: BackupContext,
  run: BackupRunRow,
  counters: RunCounters,
  summary: string,
  traceId: string | undefined,
): Promise<void> {
  const status = classifyRunStatus(counters.succeededCount, counters.failedCount);
  const finishedAt = ctx.now();
  const trigger = run.trigger as BackupTrigger;
  const scope = run.scope as BackupScope;
  const eventType: BackupEventType =
    status === "succeeded"
      ? BACKUP_RUN_SUCCEEDED
      : status === "partial"
        ? BACKUP_RUN_PARTIAL
        : BACKUP_RUN_FAILED;

  const payload =
    status === "succeeded"
      ? {
          runId: run.id,
          trigger,
          scope,
          succeededCount: counters.succeededCount,
          skippedCount: counters.skippedCount,
          totalBytes: counters.totalBytes,
        }
      : status === "partial"
        ? {
            runId: run.id,
            trigger,
            scope,
            succeededCount: counters.succeededCount,
            failedCount: counters.failedCount,
            skippedCount: counters.skippedCount,
            totalBytes: counters.totalBytes,
          }
        : {
            runId: run.id,
            trigger,
            scope,
            failedCount: counters.failedCount,
            skippedCount: counters.skippedCount,
          };

  await ctx.deps.db.transaction(async (tx) => {
    const updated = await ctx.deps.repo.settleRun(tx, run.id, {
      status,
      finishedAt,
      succeededCount: counters.succeededCount,
      failedCount: counters.failedCount,
      skippedCount: counters.skippedCount,
      totalBytes: counters.totalBytes,
      summary,
    });
    if (updated === undefined) return;
    await ctx.emit(
      tx,
      eventType,
      run.id,
      payload,
      finishedAt,
      trigger === "manual" ? traceId : undefined,
    );
  });
}

export function createBackupRunner(ctx: BackupContext): BackupRunner {
  let stopping = false;
  let activeController: AbortController | undefined;
  let activePromise: Promise<void> | undefined;

  async function execute(run: BackupRunRow, options: LaunchOptions): Promise<void> {
    const controller = new AbortController();
    activeController = controller;
    const counters: RunCounters = {
      succeededCount: 0,
      failedCount: 0,
      skippedCount: 0,
      totalBytes: 0,
    };
    const scope = run.scope as BackupScope;

    try {
      if (scope === "all" || scope === "projects") {
        await runProjectsPart(ctx, run.id, options, counters, controller.signal, () => stopping);
      }
      if (scope === "all" || scope === "registry") {
        await runRegistryPart(ctx, run.id, scope, counters, controller.signal, () => stopping);
      }
      if (stopping && controller.signal.aborted) return;
      const summary = formatRunSummary(
        counters.succeededCount,
        counters.failedCount,
        counters.skippedCount,
      );
      await settleWithEvent(ctx, run, counters, summary, options.traceId);
    } catch (err) {
      if (stopping && controller.signal.aborted) return;
      ctx.deps.log.error({ runId: run.id, err }, "备份运行未预期中断");
      counters.failedCount = Math.max(1, counters.failedCount);
      await settleWithEvent(ctx, run, counters, sentences.runCrashed, options.traceId).catch(
        (settleErr: unknown) => {
          ctx.deps.log.error({ runId: run.id, err: settleErr }, "备份运行收场落库失败");
        },
      );
    } finally {
      if (activeController === controller) activeController = undefined;
    }
  }

  return {
    launch(run, options = {}) {
      const promise = execute(run, options).finally(() => {
        if (activePromise === promise) activePromise = undefined;
      });
      activePromise = promise;
      return promise;
    },
    async whenIdle() {
      if (activePromise !== undefined) await activePromise;
    },
    async shutdown() {
      stopping = true;
      activeController?.abort();
      const pending = activePromise;
      if (pending === undefined) return;
      let handle: ReturnType<typeof ctx.deps.timers.set> | undefined;
      try {
        await Promise.race([
          pending,
          new Promise<void>((resolve) => {
            handle = ctx.deps.timers.set(resolve, ctx.deps.tuning.shutdownWaitMs);
          }),
        ]);
      } finally {
        if (handle !== undefined) ctx.deps.timers.clear(handle);
      }
    },
    isStopping: () => stopping,
  };
}
