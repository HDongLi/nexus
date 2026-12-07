import { DR_RUN_FAILED, DR_RUN_PARTIAL, DR_RUN_SUCCEEDED, type DrEventType } from "./events.ts";
import type { ObjectStoreAdapter } from "./object-store.ts";
import type { DrRunRow } from "./repo.ts";
import {
  processDrArtifact,
  writeSanitizedPointers,
  type DrCounters,
  type DrManifestItem,
} from "./runner-item.ts";
import {
  classifyDrRunStatus,
  drSentences,
  formatDrRunSummary,
  type DrExtensionContext,
  type EligibleDrArtifact,
} from "./shared.ts";
import { createRunStagingDir, removeDirQuietly } from "./staging.ts";

/**
 * 异地容灾后台单飞执行器（规格 DR-04、DR-05、DR-11..DR-14、DR-18；设计 P6 §2.5）。
 * 逐项拉取/上传/修剪细节在 runner-item.ts；本文件负责单飞生命周期、进度节流、终态事件与优雅关停中止。
 */

export interface DrLaunchInput {
  run: DrRunRow;
  artifacts: readonly EligibleDrArtifact[];
  traceId?: string | undefined;
}

export interface DrRunner {
  launch(input: DrLaunchInput): Promise<void>;
  whenIdle(): Promise<void>;
  shutdown(): Promise<void>;
}

async function settleWithEvent(
  ctx: DrExtensionContext,
  run: DrRunRow,
  counters: DrCounters,
  summary: string,
  traceId: string | undefined,
): Promise<void> {
  const status = classifyDrRunStatus(
    counters.succeededCount,
    counters.failedCount,
    counters.skippedCount,
  );
  const finishedAt = ctx.now();
  const eventType: DrEventType =
    status === "succeeded"
      ? DR_RUN_SUCCEEDED
      : status === "partial"
        ? DR_RUN_PARTIAL
        : DR_RUN_FAILED;

  const payload =
    status === "succeeded"
      ? {
          runId: run.id,
          trigger: "manual" as const,
          provider: run.provider,
          succeededCount: counters.succeededCount,
          skippedCount: counters.skippedCount,
          totalBytes: Number(run.totalBytes),
          uploadedBytes: counters.uploadedBytes,
        }
      : status === "partial"
        ? {
            runId: run.id,
            trigger: "manual" as const,
            provider: run.provider,
            succeededCount: counters.succeededCount,
            failedCount: counters.failedCount,
            skippedCount: counters.skippedCount,
            totalBytes: Number(run.totalBytes),
            uploadedBytes: counters.uploadedBytes,
          }
        : {
            runId: run.id,
            trigger: "manual" as const,
            provider: run.provider,
            failedCount: counters.failedCount,
            skippedCount: counters.skippedCount,
          };

  await ctx.deps.db.transaction(async (tx) => {
    const updated = await ctx.deps.repo.settleRun(tx, run.id, {
      status,
      finishedAt,
      completedItems: counters.completedItems,
      succeededCount: counters.succeededCount,
      failedCount: counters.failedCount,
      skippedCount: counters.skippedCount,
      uploadedBytes: counters.uploadedBytes,
      summary,
    });
    if (updated === undefined) return;
    await ctx.emit(tx, eventType, run.id, payload, finishedAt, traceId);
  });
}

export function createDrRunner(
  ctx: DrExtensionContext,
  adapter: ObjectStoreAdapter,
  stagingRoot: string,
): DrRunner {
  let stopping = false;
  let activeController: AbortController | undefined;
  let activePromise: Promise<void> | undefined;

  async function execute(input: DrLaunchInput): Promise<void> {
    const { run, artifacts, traceId } = input;
    const controller = new AbortController();
    activeController = controller;
    const { signal } = controller;

    const counters: DrCounters = {
      completedItems: 0,
      succeededCount: 0,
      failedCount: 0,
      skippedCount: 0,
      uploadedBytes: 0,
      completedUploadedBytes: 0,
    };
    const manifestItems: DrManifestItem[] = [];
    let runStagingDir: string | undefined;
    let progressChain: Promise<void> = Promise.resolve();
    let lastProgressWriteMs = 0;

    const flushProgress = (): Promise<void> => progressChain;

    const writeProgressNow = async (currentLabel: string): Promise<void> => {
      await progressChain;
      lastProgressWriteMs = ctx.now().getTime();
      await ctx.deps.repo.updateProgress(ctx.deps.db, run.id, {
        completedItems: counters.completedItems,
        succeededCount: counters.succeededCount,
        failedCount: counters.failedCount,
        skippedCount: counters.skippedCount,
        uploadedBytes: counters.uploadedBytes,
        currentLabel,
      });
    };

    const enqueueThrottledProgress = (currentLabel: string, itemUploadedBytes: number): void => {
      const nowMs = ctx.now().getTime();
      counters.uploadedBytes = counters.completedUploadedBytes + itemUploadedBytes;
      if (nowMs - lastProgressWriteMs < ctx.deps.tuning.progressThrottleMs) return;
      lastProgressWriteMs = nowMs;
      const snapshot = {
        completedItems: counters.completedItems,
        succeededCount: counters.succeededCount,
        failedCount: counters.failedCount,
        skippedCount: counters.skippedCount,
        uploadedBytes: counters.uploadedBytes,
        currentLabel,
      };
      progressChain = progressChain.then(() =>
        ctx.deps.repo.updateProgress(ctx.deps.db, run.id, snapshot).catch(() => undefined),
      );
    };

    try {
      runStagingDir = await createRunStagingDir(stagingRoot, run.id);

      for (const artifact of artifacts) {
        if (stopping && signal.aborted) return;
        const keepGoing = await processDrArtifact({
          ctx,
          adapter,
          run,
          artifact,
          runStagingDir,
          counters,
          manifestItems,
          traceId,
          signal,
          isStopping: () => stopping,
          writeProgressNow,
          enqueueThrottledProgress,
          flushProgress,
        });
        if (!keepGoing) return;
      }

      if (stopping && signal.aborted) return;
      await progressChain;
      await writeSanitizedPointers({
        ctx,
        adapter,
        run,
        counters,
        manifestItems,
        signal,
        isStopping: () => stopping,
      });
      if (stopping && signal.aborted) return;
      const summary = formatDrRunSummary(
        counters.succeededCount,
        counters.failedCount,
        counters.skippedCount,
      );
      await settleWithEvent(ctx, run, counters, summary, traceId);
    } catch (err) {
      if (stopping && signal.aborted) return;
      ctx.deps.log.error(
        { runId: run.id, errorKind: err instanceof Error ? err.name : "unknown" },
        "异地容灾运行未预期中断",
      );
      await progressChain;
      counters.failedCount = Math.max(1, counters.failedCount);
      await settleWithEvent(ctx, run, counters, drSentences.runCrashed, traceId).catch(
        (settleErr: unknown) => {
          ctx.deps.log.error(
            { runId: run.id, errorKind: settleErr instanceof Error ? settleErr.name : "unknown" },
            "异地容灾运行收场落库失败",
          );
        },
      );
    } finally {
      if (runStagingDir !== undefined) await removeDirQuietly(runStagingDir);
      if (activeController === controller) activeController = undefined;
    }
  }

  return {
    launch(input) {
      const promise = execute(input).finally(() => {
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
  };
}
