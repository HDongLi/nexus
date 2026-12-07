import type { BackupSummary } from "@nexus/data-map";
import { isUniqueViolation } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { BACKUP_RUN_INTERRUPTED, BACKUP_RUN_STARTED } from "./events.ts";
import type { BackupRunner } from "./runner.ts";
import type { BackupScheduler } from "./scheduler.ts";
import {
  BACKUP_LIMITS,
  type BackupArtifactListShape,
  type BackupArtifactShape,
  type BackupBindingStatusShape,
  type BackupRunDetailShape,
  type BackupRunShape,
  type BackupScope,
  type BackupStatusShape,
  type BackupTrigger,
  type ListBackupArtifactsQuery,
  type ListBackupRunsQuery,
  type StartBackupRequest,
} from "./schemas.ts";
import {
  isBackupStale,
  isBindingFailed,
  sentences,
  toArtifact,
  toItem,
  toRun,
  type BackupContext,
} from "./shared.ts";

/**
 * 备份模块用例门面（设计 P3「service.ts」，单文件 ≤ 300 行）。
 * 状态查询、历史/产物清单、单飞触发、重启对账、优雅关停，以及 data-map / Track P6 只读出口。
 */

export type StartRunResult =
  | { kind: "started"; run: BackupRunShape }
  | { kind: "already_running"; runningRunId: string }
  | { kind: "not_found"; message: string };

export interface BackupService {
  status(): Promise<BackupStatusShape>;
  listArtifacts(query: ListBackupArtifactsQuery): Promise<BackupArtifactListShape>;
  listRuns(query: ListBackupRunsQuery): Promise<{ runs: BackupRunShape[] }>;
  getRun(runId: string): Promise<BackupRunDetailShape | undefined>;
  startRun(
    actorId: string,
    input: StartBackupRequest,
    traceId?: string | undefined,
  ): Promise<StartRunResult>;
  backupSummaryOf(input: {
    projectId: string;
    serverId: string;
    bindingId: string;
  }): Promise<BackupSummary>;
  listLatestRetainedArtifacts(): Promise<BackupArtifactShape[]>;
  reconcileAtBoot(): Promise<number>;
  start(): void;
  shutdown(): Promise<void>;
  whenIdle(): Promise<void>;
  runScheduledOnce(): Promise<void>;
}

export function createBackupService(
  ctx: BackupContext,
  parts: { runner: BackupRunner; scheduler: () => BackupScheduler },
): BackupService {
  async function insertAndLaunch(input: {
    trigger: BackupTrigger;
    scope: BackupScope;
    actorId: string | null;
    projectId?: string | undefined;
    bindingId?: string | undefined;
    traceId?: string | undefined;
  }): Promise<
    | { kind: "started"; run: BackupRunShape; done: Promise<void> }
    | { kind: "already_running"; runningRunId: string }
  > {
    const startedAt = ctx.now();
    const runId = randomUUID();
    let inserted;
    try {
      inserted = await ctx.deps.db.transaction(async (tx) => {
        const row = await ctx.deps.repo.insertRun(tx, {
          id: runId,
          trigger: input.trigger,
          scope: input.scope,
          status: "running",
          createdById: input.actorId,
          startedAt,
          finishedAt: null,
          succeededCount: 0,
          failedCount: 0,
          skippedCount: 0,
          totalBytes: 0,
          summary: "",
        });
        await ctx.emit(
          tx,
          BACKUP_RUN_STARTED,
          row.id,
          { runId: row.id, trigger: input.trigger, scope: input.scope, actorId: input.actorId },
          startedAt,
          input.trigger === "manual" ? input.traceId : undefined,
        );
        return row;
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        const runningRunId = (await ctx.deps.repo.findRunningRunId(ctx.deps.db)) ?? runId;
        return { kind: "already_running", runningRunId };
      }
      throw err;
    }

    const done = parts.runner.launch(inserted, {
      projectId: input.projectId,
      bindingId: input.bindingId,
      traceId: input.traceId,
    });
    return { kind: "started", run: toRun(inserted), done };
  }

  return {
    async status() {
      const now = ctx.now();
      const { keepCount, registryKeepCount, staleThresholdHours, registryEnabled } =
        ctx.deps.tuning;
      const [runningRunId, allBindings, registrySum] = await Promise.all([
        ctx.deps.repo.findRunningRunId(ctx.deps.db),
        ctx.deps.allBindings(),
        ctx.deps.repo.registrySummary(ctx.deps.db),
      ]);
      const activeBindings = allBindings
        .filter((b) => b.enabled && b.deployedCommit !== "")
        .sort((a, b) => a.projectId.localeCompare(b.projectId) || a.id.localeCompare(b.id));
      const bindings: BackupBindingStatusShape[] = await Promise.all(
        activeBindings.map(async (b) => {
          const sum = await ctx.deps.repo.backupSummaryOf(ctx.deps.db, b.id);
          return {
            bindingId: b.id,
            projectId: b.projectId,
            serverId: b.serverId,
            enabled: b.enabled,
            ...sum,
            stale: isBackupStale(sum.count, sum.latestAt, now, staleThresholdHours),
          };
        }),
      );
      return {
        schedule: parts.scheduler().info(),
        runningRunId: runningRunId ?? null,
        bindings,
        registry: {
          enabled: registryEnabled,
          ...registrySum,
          stale: registryEnabled
            ? isBackupStale(registrySum.count, registrySum.latestAt, now, staleThresholdHours)
            : false,
          keepCount: registryKeepCount,
        },
        staleCount: bindings.filter((b) => b.stale).length,
        failedBindingCount: bindings.filter((b) => isBindingFailed(b.latestAt, b.lastFailedAt))
          .length,
        keepCount,
        staleThresholdHours,
      };
    },

    async listArtifacts(query) {
      const rows = await ctx.deps.repo.listArtifacts(ctx.deps.db, {
        projectId: query.projectId,
        serverId: query.serverId,
        bindingId: query.bindingId,
        includePruned: query.includePruned === "true",
        limit: query.limit ?? BACKUP_LIMITS.defaultArtifactsLimit,
      });
      return { artifacts: rows.map(toArtifact), keepCount: ctx.deps.tuning.keepCount };
    },

    async listRuns(query) {
      const rows = await ctx.deps.repo.listRuns(
        ctx.deps.db,
        query.limit ?? BACKUP_LIMITS.defaultRunsLimit,
      );
      return { runs: rows.map(toRun) };
    },

    async getRun(runId) {
      const run = await ctx.deps.repo.findRunById(ctx.deps.db, runId);
      if (run === undefined) return undefined;
      const items = await ctx.deps.repo.listItemsByRun(ctx.deps.db, runId);
      return { run: toRun(run), items: items.map(toItem) };
    },

    async startRun(actorId, input, traceId) {
      const scope: BackupScope =
        input.scope ??
        (input.projectId !== undefined || input.bindingId !== undefined ? "projects" : "all");
      if (input.projectId !== undefined) {
        const exists =
          ctx.deps.projectExists !== undefined
            ? await ctx.deps.projectExists(input.projectId)
            : (await ctx.deps.allBindings()).some((b) => b.projectId === input.projectId);
        if (!exists) return { kind: "not_found", message: sentences.projectNotFound };
      }
      if (input.bindingId !== undefined) {
        const bindings = await ctx.deps.allBindings();
        if (!bindings.some((b) => b.id === input.bindingId)) {
          return { kind: "not_found", message: sentences.bindingNotFound };
        }
      }
      const launched = await insertAndLaunch({
        trigger: "manual",
        scope,
        actorId,
        projectId: input.projectId,
        bindingId: input.bindingId,
        traceId,
      });
      return launched.kind === "already_running"
        ? launched
        : { kind: "started", run: launched.run };
    },

    backupSummaryOf: (input) => ctx.deps.repo.backupSummaryOf(ctx.deps.db, input.bindingId),

    async listLatestRetainedArtifacts() {
      const rows = await ctx.deps.repo.listLatestRetainedArtifacts(ctx.deps.db);
      return rows.filter((row) => row.targetKind !== "registry").map(toArtifact);
    },

    async reconcileAtBoot() {
      const residual = await ctx.deps.repo.listRunningRuns(ctx.deps.db);
      let count = 0;
      for (const row of residual) {
        const at = ctx.now();
        await ctx.deps.db.transaction(async (tx) => {
          const updated = await ctx.deps.repo.interruptRun(
            tx,
            row.id,
            at,
            sentences.interruptedAtBoot,
          );
          if (updated === undefined) return;
          await ctx.emit(
            tx,
            BACKUP_RUN_INTERRUPTED,
            row.id,
            { runId: row.id, trigger: row.trigger, scope: row.scope },
            at,
          );
          count += 1;
        });
      }
      return count;
    },

    start() {
      parts.scheduler().start();
    },

    async shutdown() {
      parts.scheduler().stop();
      await parts.runner.shutdown();
    },

    whenIdle: () => parts.runner.whenIdle(),

    async runScheduledOnce() {
      if (parts.runner.isStopping()) return;
      const launched = await insertAndLaunch({ trigger: "scheduled", scope: "all", actorId: null });
      if (launched.kind === "already_running") {
        ctx.deps.log.warn(
          { runningRunId: launched.runningRunId },
          "定时备份触发时已有运行在途，本次跳过并顺延至下一日",
        );
        return;
      }
      await launched.done;
    },
  };
}
