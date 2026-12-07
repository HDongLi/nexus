import {
  DATA_DECLARATION_FILE,
  looksLikeDatabase,
  validateDataDeclaration,
  type DataPath,
} from "@nexus/data-map";
import type { BindingShape } from "@nexus/deploy";
import { GitError } from "@nexus/projects";
import { ExecutorError, type Connection } from "@nexus/servers";
import { randomUUID } from "node:crypto";
import {
  BACKUP_PATH_SCRIPT,
  backupDirOf,
  dataRootOf,
  formatBackupFileName,
  isSafeFileName,
  parseBackupOutput,
  PRUNE_FILES_SCRIPT,
  remoteCommand,
  selectArtifactsToPrune,
} from "./remote.ts";
import type { BackupTargetKind } from "./schemas.ts";
import {
  reasonForBackupCode,
  reasonForExecutorError,
  sentences,
  type BackupContext,
} from "./shared.ts";

/**
 * 工程侧远端备份步骤（从 runner.ts 拆出，守住单文件 ≤ 400 行）：
 * 读取部署提交上的 nexus.data.json、按路径调用零提权热备脚本、并在新 retained 产物落库后修剪旧份。
 */

export interface RunCounters {
  succeededCount: number;
  failedCount: number;
  skippedCount: number;
  totalBytes: number;
}

export interface RemoteTargetFilter {
  projectId?: string | undefined;
  bindingId?: string | undefined;
}

type ReadDeclResult =
  | { kind: "deployed"; paths: DataPath[] }
  | { kind: "missing" | "invalid" | "unreadable" };

export async function recordSimpleItem(
  ctx: BackupContext,
  runId: string,
  input: {
    bindingId: string | null;
    projectId: string | null;
    serverId: string | null;
    targetKind: BackupTargetKind;
    declaredPath: string;
    status: "failed" | "skipped";
    reason: string;
  },
): Promise<void> {
  await ctx.deps.db.transaction(async (tx) => {
    await ctx.deps.repo.insertItem(tx, {
      id: randomUUID(),
      runId,
      bindingId: input.bindingId,
      projectId: input.projectId,
      serverId: input.serverId,
      targetKind: input.targetKind,
      declaredPath: input.declaredPath,
      status: input.status,
      sizeBytes: 0,
      artifactId: null,
      reason: input.reason,
      finishedAt: ctx.now(),
    });
  });
}

const bindingIds = (b: BindingShape) => ({
  bindingId: b.id,
  projectId: b.projectId,
  serverId: b.serverId,
});

const targetKindOf = (entry: DataPath): "db" | "file" | "dir" =>
  entry.kind === "dir" ? "dir" : looksLikeDatabase(entry.path) ? "db" : "file";

async function readBindingDeclaration(
  ctx: BackupContext,
  runId: string,
  binding: BindingShape,
): Promise<ReadDeclResult> {
  let text: string;
  try {
    const out = await ctx.deps.git.run([
      "--git-dir",
      ctx.deps.repoPathOf(binding.projectId),
      "show",
      `${binding.deployedCommit}:${DATA_DECLARATION_FILE}`,
    ]);
    text = out.stdout;
  } catch (err) {
    if (err instanceof GitError && /does not exist/i.test(err.stderr)) {
      return { kind: "missing" };
    }
    ctx.deps.log.warn({ runId, ...bindingIds(binding), err }, "读取数据声明失败");
    return { kind: "unreadable" };
  }
  const checked = validateDataDeclaration(text, { pathsMax: ctx.deps.tuning.pathsMax });
  return checked.ok ? { kind: "deployed", paths: checked.value } : { kind: "invalid" };
}

async function pruneRemoteTarget(
  ctx: BackupContext,
  runId: string,
  connection: Connection,
  backupDir: string,
  bindingId: string,
  declaredPath: string,
  justCreatedId: string,
  signal: AbortSignal,
): Promise<void> {
  const retained = await ctx.deps.repo.listRetainedForTarget(ctx.deps.db, {
    bindingId,
    declaredPath,
  });
  const ordered = [
    ...retained.filter((row) => row.id === justCreatedId),
    ...retained.filter((row) => row.id !== justCreatedId),
  ];
  const excess = selectArtifactsToPrune(ordered, ctx.deps.tuning.keepCount);
  if (excess.length === 0) return;

  const fileNames = excess.map((row) => row.fileName).filter(isSafeFileName);
  if (fileNames.length === 0) return;

  try {
    await ctx.deps.executor.run(
      connection,
      remoteCommand(PRUNE_FILES_SCRIPT, backupDir, ...fileNames),
      { timeoutMs: ctx.deps.tuning.pruneTimeoutMs, signal },
    );
  } catch (err) {
    ctx.deps.log.warn(
      {
        runId,
        bindingId,
        declaredPath,
        count: fileNames.length,
        stderr: err instanceof ExecutorError ? err.stderr : undefined,
        err,
      },
      "远端旧备份修剪失败，保留库中状态等待下次重试",
    );
    return;
  }

  const prunedAt = ctx.now();
  await ctx.deps.db.transaction(async (tx) => {
    await ctx.deps.repo.markArtifactsPruned(
      tx,
      excess.map((row) => row.id),
      prunedAt,
    );
  });
}

async function backupSinglePath(
  ctx: BackupContext,
  runId: string,
  binding: BindingShape,
  connection: Connection,
  dataRoot: string,
  backupDir: string,
  entry: DataPath,
  counters: RunCounters,
  signal: AbortSignal,
  isStopping: () => boolean,
): Promise<void> {
  const targetKind = targetKindOf(entry);
  const artifactId = randomUUID();
  const outFileName = formatBackupFileName(ctx.now(), entry.path, targetKind, artifactId);
  const ids = bindingIds(binding);

  let stdout = "";
  let stderr = "";
  try {
    const res = await ctx.deps.executor.run(
      connection,
      remoteCommand(BACKUP_PATH_SCRIPT, dataRoot, backupDir, targetKind, entry.path, outFileName),
      { timeoutMs: ctx.deps.tuning.commandTimeoutMs, signal },
    );
    stdout = res.stdout;
    stderr = res.stderr;
  } catch (err) {
    if (isStopping() && signal.aborted) return;
    ctx.deps.log.warn(
      {
        runId,
        ...ids,
        targetKind,
        declaredPath: entry.path,
        kind: err instanceof ExecutorError ? err.kind : "unknown",
        exitCode: err instanceof ExecutorError ? err.exitCode : null,
        stderr: err instanceof ExecutorError ? err.stderr : String(err),
      },
      "远端路径备份命令失败",
    );
    await recordSimpleItem(ctx, runId, {
      ...ids,
      targetKind,
      declaredPath: entry.path,
      status: "failed",
      reason: reasonForExecutorError(err),
    });
    counters.failedCount += 1;
    return;
  }

  const parsed = parseBackupOutput(stdout);
  if (parsed.kind === "skipped") {
    await recordSimpleItem(ctx, runId, {
      ...ids,
      targetKind,
      declaredPath: entry.path,
      status: "skipped",
      reason: sentences.pathMissing,
    });
    counters.skippedCount += 1;
    return;
  }
  if (parsed.kind === "failed") {
    ctx.deps.log.warn(
      { runId, ...ids, targetKind, declaredPath: entry.path, code: parsed.code, stdout, stderr },
      "远端路径备份返回失败状态",
    );
    await recordSimpleItem(ctx, runId, {
      ...ids,
      targetKind,
      declaredPath: entry.path,
      status: "failed",
      reason: reasonForBackupCode(parsed.code),
    });
    counters.failedCount += 1;
    return;
  }

  const finishedAt = ctx.now();
  await ctx.deps.db.transaction(async (tx) => {
    await ctx.deps.repo.insertArtifact(tx, {
      id: artifactId,
      runId,
      ...ids,
      targetKind,
      declaredPath: entry.path,
      fileName: outFileName,
      sizeBytes: parsed.sizeBytes,
      sha256: parsed.sha256,
      status: "retained",
      createdAt: finishedAt,
      prunedAt: null,
    });
    await ctx.deps.repo.insertItem(tx, {
      id: randomUUID(),
      runId,
      ...ids,
      targetKind,
      declaredPath: entry.path,
      status: "succeeded",
      sizeBytes: parsed.sizeBytes,
      artifactId,
      reason: "",
      finishedAt,
    });
  });

  counters.succeededCount += 1;
  counters.totalBytes += parsed.sizeBytes;

  // 规格 BK-08：仅在数据库已成功落 retained 记录之后修剪旧份。
  if (!(isStopping() && signal.aborted)) {
    await pruneRemoteTarget(
      ctx,
      runId,
      connection,
      backupDir,
      binding.id,
      entry.path,
      artifactId,
      signal,
    );
  }
}

export async function runProjectsPart(
  ctx: BackupContext,
  runId: string,
  filter: RemoteTargetFilter,
  counters: RunCounters,
  signal: AbortSignal,
  isStopping: () => boolean,
): Promise<void> {
  const bindings = (await ctx.deps.allBindings())
    .filter((b) => b.enabled && b.deployedCommit !== "")
    .filter((b) => filter.projectId === undefined || b.projectId === filter.projectId)
    .filter((b) => filter.bindingId === undefined || b.id === filter.bindingId)
    .sort((a, b) => a.projectId.localeCompare(b.projectId) || a.id.localeCompare(b.id));

  for (const binding of bindings) {
    if (signal.aborted) return;
    const ids = bindingIds(binding);
    const decl = await readBindingDeclaration(ctx, runId, binding);
    if (decl.kind !== "deployed") {
      const isMissing = decl.kind === "missing";
      await recordSimpleItem(ctx, runId, {
        ...ids,
        targetKind: "file",
        declaredPath: DATA_DECLARATION_FILE,
        status: isMissing ? "skipped" : "failed",
        reason: isMissing
          ? sentences.declarationMissing
          : decl.kind === "invalid"
            ? sentences.declarationInvalid
            : sentences.declarationUnreadable,
      });
      if (isMissing) counters.skippedCount += 1;
      else counters.failedCount += 1;
      continue;
    }
    if (decl.paths.length === 0) {
      await recordSimpleItem(ctx, runId, {
        ...ids,
        targetKind: "file",
        declaredPath: DATA_DECLARATION_FILE,
        status: "skipped",
        reason: sentences.declarationEmpty,
      });
      counters.skippedCount += 1;
      continue;
    }

    const [facts, connection] = await Promise.all([
      ctx.deps.servers.factsOf(binding.serverId),
      ctx.deps.servers.connectionOf(binding.serverId),
    ]);
    const unconfiguredReason = !ctx.deps.executor.configured
      ? sentences.deployKeyMissing
      : facts === undefined || facts.appRoot === "" || connection === undefined
        ? sentences.serverUnconfigured
        : undefined;

    if (unconfiguredReason !== undefined || facts === undefined || connection === undefined) {
      for (const entry of decl.paths) {
        if (signal.aborted) return;
        await recordSimpleItem(ctx, runId, {
          ...ids,
          targetKind: targetKindOf(entry),
          declaredPath: entry.path,
          status: "failed",
          reason: unconfiguredReason ?? sentences.serverUnconfigured,
        });
        counters.failedCount += 1;
      }
      continue;
    }

    const dataRoot = dataRootOf(facts.appRoot, binding.projectId);
    const backupDir = backupDirOf(facts.appRoot, binding.projectId);
    for (const entry of decl.paths) {
      if (signal.aborted) return;
      await backupSinglePath(
        ctx,
        runId,
        binding,
        connection,
        dataRoot,
        backupDir,
        entry,
        counters,
        signal,
        isStopping,
      );
    }
  }
}
