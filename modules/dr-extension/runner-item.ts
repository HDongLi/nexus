import { backupDirOf } from "@nexus/backup";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  artifactObjectKey,
  latestPointerObjectKey,
  runManifestObjectKey,
  type ObjectStoreAdapter,
} from "./object-store.ts";
import type { DrRunRow } from "./repo.ts";
import {
  classifyDrRunStatus,
  drSentences,
  reasonForDownloadError,
  reasonForObjectStoreError,
  type DrExtensionContext,
  type EligibleDrArtifact,
} from "./shared.ts";
import { hashFile, removeFileQuietly, secureStagingFile } from "./staging.ts";

/**
 * 异地容灾单项执行、远端修剪与脱敏清单写入辅助（2026-12-07 从 runner.ts 拆出以守 ≤ 400 行）。
 */

export interface DrCounters {
  completedItems: number;
  succeededCount: number;
  failedCount: number;
  skippedCount: number;
  uploadedBytes: number;
  completedUploadedBytes: number;
}

export interface DrManifestItem {
  artifactId: string;
  bindingId: string;
  projectId: string;
  targetKind: string;
  declaredPath: string;
  fileName: string;
  objectKey: string;
  sizeBytes: number;
  sha256: string;
  status: "succeeded" | "skipped" | "failed";
}

export interface ProcessItemParams {
  ctx: DrExtensionContext;
  adapter: ObjectStoreAdapter;
  run: DrRunRow;
  artifact: EligibleDrArtifact;
  runStagingDir: string;
  counters: DrCounters;
  manifestItems: DrManifestItem[];
  traceId: string | undefined;
  signal: AbortSignal;
  isStopping: () => boolean;
  writeProgressNow: (label: string) => Promise<void>;
  enqueueThrottledProgress: (label: string, itemUploadedBytes: number) => void;
  flushProgress: () => Promise<void>;
}

async function recordItem(
  ctx: DrExtensionContext,
  run: DrRunRow,
  artifact: EligibleDrArtifact,
  objectKey: string,
  status: "succeeded" | "failed" | "skipped",
  reason: string,
): Promise<void> {
  const finishedAt = ctx.now();
  await ctx.deps.db.transaction(async (tx) => {
    await ctx.deps.repo.insertItem(tx, {
      id: randomUUID(),
      runId: run.id,
      targetFingerprint: run.targetFingerprint,
      artifactId: artifact.id,
      bindingId: artifact.bindingId,
      projectId: artifact.projectId,
      serverId: artifact.serverId,
      targetKind: artifact.targetKind,
      declaredPath: artifact.declaredPath,
      fileName: artifact.fileName,
      objectKey,
      sizeBytes: artifact.sizeBytes,
      sha256: artifact.sha256,
      status,
      reason,
      finishedAt,
    });
  });
}

async function pruneRemoteExcess(
  ctx: DrExtensionContext,
  adapter: ObjectStoreAdapter,
  run: DrRunRow,
  artifact: EligibleDrArtifact,
  currentObjectKey: string,
  signal: AbortSignal,
  isStopping: () => boolean,
): Promise<void> {
  const retainedKeys = await ctx.deps.repo.listRetainedObjectKeysForTarget(
    ctx.deps.db,
    run.targetFingerprint,
    artifact.bindingId,
    artifact.declaredPath,
  );
  const excess = retainedKeys
    .slice(ctx.deps.tuning.keepCopies)
    .filter((key) => key !== currentObjectKey);
  for (const oldKey of excess) {
    if (isStopping() && signal.aborted) break;
    try {
      await adapter.deleteObject(oldKey, signal);
    } catch (err) {
      if (isStopping() && signal.aborted) break;
      ctx.deps.log.warn(
        {
          runId: run.id,
          artifactId: artifact.id,
          errorKind: err instanceof Error ? err.name : "unknown",
        },
        "修剪远端旧容灾副本失败，保留既有记录",
      );
    }
  }
}

export async function processDrArtifact(params: ProcessItemParams): Promise<boolean> {
  const {
    ctx,
    adapter,
    run,
    artifact,
    runStagingDir,
    counters,
    manifestItems,
    traceId,
    signal,
    isStopping,
    writeProgressNow,
    enqueueThrottledProgress,
    flushProgress,
  } = params;

  const label = `${artifact.targetKind} · ${artifact.declaredPath}`;
  await writeProgressNow(label);

  const objectKey = artifactObjectKey(
    adapter.target.prefix,
    artifact.projectId,
    artifact.bindingId,
    artifact.fileName,
  );

  const pushManifest = (status: "succeeded" | "skipped" | "failed", sizeBytes: number): void => {
    manifestItems.push({
      artifactId: artifact.id,
      bindingId: artifact.bindingId,
      projectId: artifact.projectId,
      targetKind: artifact.targetKind,
      declaredPath: artifact.declaredPath,
      fileName: artifact.fileName,
      objectKey,
      sizeBytes,
      sha256: artifact.sha256,
      status,
    });
  };

  const failItem = async (reason: string): Promise<void> => {
    await flushProgress();
    counters.completedItems += 1;
    counters.failedCount += 1;
    counters.uploadedBytes = counters.completedUploadedBytes;
    await recordItem(ctx, run, artifact, objectKey, "failed", reason);
    pushManifest("failed", artifact.sizeBytes);
    await writeProgressNow(label);
  };

  // Step 1：非强制重传时先发远端 HEAD 幂等判重（规格 DR-12）。
  if (!run.force) {
    try {
      const head = await adapter.headObject(objectKey, signal);
      if (head.exists && head.sizeBytes === artifact.sizeBytes && head.sha256 === artifact.sha256) {
        counters.completedItems += 1;
        counters.skippedCount += 1;
        await recordItem(
          ctx,
          run,
          artifact,
          objectKey,
          "skipped",
          drSentences.remoteAlreadyUpToDate,
        );
        pushManifest("skipped", artifact.sizeBytes);
        await writeProgressNow(label);
        return true;
      }
    } catch (err) {
      if (isStopping() && signal.aborted) return false;
      await failItem(reasonForObjectStoreError(err));
      return true;
    }
  }

  // Step 2：校验连接档案、流式拉取至 0600 暂存文件并强核 SHA-256。
  if (!ctx.deps.executor.configured) {
    await failItem(drSentences.deployKeyMissing);
    return true;
  }
  const [conn, facts] = await Promise.all([
    ctx.deps.servers.connectionOf(artifact.serverId),
    ctx.deps.servers.factsOf(artifact.serverId),
  ]);
  if (conn === undefined || facts === undefined || facts.appRoot === "") {
    await failItem(drSentences.serverUnconfigured);
    return true;
  }

  const remotePath = `${backupDirOf(facts.appRoot, artifact.projectId)}/${artifact.fileName}`;
  const tmpPath = join(runStagingDir, `${randomUUID()}.tmp`);

  try {
    try {
      await ctx.deps.executor.download(conn, remotePath, tmpPath, {
        timeoutMs: ctx.deps.tuning.downloadTimeoutMs,
        signal,
        ...(traceId === undefined ? {} : { traceId }),
      });
    } catch (err) {
      if (isStopping() && signal.aborted) return false;
      await failItem(reasonForDownloadError(err));
      return true;
    }

    await secureStagingFile(tmpPath);
    const actual = await hashFile(tmpPath, signal);
    if (actual.sizeBytes !== artifact.sizeBytes || actual.sha256 !== artifact.sha256) {
      ctx.deps.log.warn(
        {
          runId: run.id,
          artifactId: artifact.id,
          expectedSize: artifact.sizeBytes,
          actualSize: actual.sizeBytes,
        },
        "拉取备份产物校验和不符，中止上传",
      );
      await failItem(drSentences.checksumMismatch);
      return true;
    }

    // Step 3：流式单 PUT 或分片上传至对象存储。
    try {
      await adapter.uploadFile({
        objectKey,
        localPath: tmpPath,
        sizeBytes: actual.sizeBytes,
        sha256: actual.sha256,
        md5Base64: actual.md5Base64,
        contentType: "application/octet-stream",
        signal,
        onProgress: (bytes) => enqueueThrottledProgress(label, Math.min(bytes, actual.sizeBytes)),
      });
    } catch (err) {
      if (isStopping() && signal.aborted) return false;
      await failItem(reasonForObjectStoreError(err));
      return true;
    }

    await flushProgress();
    counters.completedUploadedBytes += actual.sizeBytes;
    counters.uploadedBytes = counters.completedUploadedBytes;
    counters.completedItems += 1;
    counters.succeededCount += 1;
    await recordItem(ctx, run, artifact, objectKey, "succeeded", "");
    pushManifest("succeeded", actual.sizeBytes);
    await writeProgressNow(label);

    // Step 4：仅在本项成功落库后才修剪该目标超出保留份数的旧远端副本（规格 DR-12）。
    await pruneRemoteExcess(ctx, adapter, run, artifact, objectKey, signal, isStopping);
    return true;
  } finally {
    await removeFileQuietly(tmpPath);
  }
}

export async function writeSanitizedPointers(params: {
  ctx: DrExtensionContext;
  adapter: ObjectStoreAdapter;
  run: DrRunRow;
  counters: DrCounters;
  manifestItems: readonly DrManifestItem[];
  signal: AbortSignal;
  isStopping: () => boolean;
}): Promise<void> {
  const { ctx, adapter, run, counters, manifestItems, signal, isStopping } = params;
  const status = classifyDrRunStatus(
    counters.succeededCount,
    counters.failedCount,
    counters.skippedCount,
  );
  if (status === "failed" || counters.succeededCount + counters.skippedCount === 0) return;
  const finishedAt = ctx.now().toISOString();
  const manifestKey = runManifestObjectKey(adapter.target.prefix, run.startedAt, run.id);
  const manifestBody = JSON.stringify({
    schemaVersion: 1,
    runId: run.id,
    provider: adapter.target.provider,
    status,
    startedAt: run.startedAt.toISOString(),
    finishedAt,
    totalItems: run.totalItems,
    succeededCount: counters.succeededCount,
    failedCount: counters.failedCount,
    skippedCount: counters.skippedCount,
    totalBytes: Number(run.totalBytes),
    uploadedBytes: counters.uploadedBytes,
    items: manifestItems,
  });
  try {
    await adapter.putJson(manifestKey, manifestBody, signal);
    const latestBody = JSON.stringify({
      schemaVersion: 1,
      runId: run.id,
      provider: adapter.target.provider,
      status,
      finishedAt,
      manifestKey,
      succeededCount: counters.succeededCount,
      failedCount: counters.failedCount,
      skippedCount: counters.skippedCount,
      uploadedBytes: counters.uploadedBytes,
    });
    await adapter.putJson(latestPointerObjectKey(adapter.target.prefix), latestBody, signal);
  } catch (err) {
    if (isStopping() && signal.aborted) return;
    ctx.deps.log.warn(
      { runId: run.id, errorKind: err instanceof Error ? err.name : "unknown" },
      "写入脱敏容灾清单或 latest.json 指针失败",
    );
  }
}
