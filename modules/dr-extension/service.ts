import { BACKUP_RUN_PARTIAL, BACKUP_RUN_SUCCEEDED } from "@nexus/backup";
import { isUniqueViolation } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { DR_RUN_INTERRUPTED, DR_RUN_STARTED } from "./events.ts";
import type { ObjectStoreAdapter } from "./object-store.ts";
import type { DrRunner } from "./runner.ts";
import {
  DR_LIMITS,
  type DrRunDetailShape,
  type DrRunShape,
  type DrStatusShape,
  type ExtensionCapabilitiesShape,
  type ListDrRunsQuery,
  type StartDrRunRequest,
  type UptimeStatusShape,
} from "./schemas.ts";
import {
  drSentences,
  filterEligibleArtifacts,
  isDrStale,
  toDrItem,
  toDrRun,
  type DrExtensionContext,
} from "./shared.ts";
import { cleanStagingRoot } from "./staging.ts";
import type { UptimeCache } from "./uptime-cache.ts";

/**
 * 异地容灾与外部存活监控定制扩展用例门面（严格 ≤ 300 行；设计 P6 §1.4）。
 * 只认识云厂商无关的 ObjectStoreAdapter 与监控无关的 UptimeCache，严守手动触发纪律与零自动链。
 */

export type StartDrRunResult =
  | { kind: "started"; run: DrRunShape }
  | { kind: "already_running"; runningRunId: string }
  | { kind: "no_artifacts" }
  | { kind: "not_found"; message: string };

export interface DrExtensionService {
  capabilities(): ExtensionCapabilitiesShape;
  status(): Promise<DrStatusShape>;
  listRuns(query: ListDrRunsQuery): Promise<{ runs: DrRunShape[] }>;
  getRun(runId: string): Promise<DrRunDetailShape | undefined>;
  startRun(
    actorId: string,
    input: StartDrRunRequest,
    traceId?: string | undefined,
  ): Promise<StartDrRunResult>;
  uptimeStatus(refresh?: boolean): Promise<UptimeStatusShape>;
  reconcileAtBoot(): Promise<number>;
  shutdown(): Promise<void>;
  whenIdle(): Promise<void>;
}

function maxIsoTimestamp(candidates: readonly (string | undefined)[]): string {
  let bestMs = Number.NEGATIVE_INFINITY;
  let bestIso = "";
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === "") continue;
    const ms = Date.parse(candidate);
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms;
      bestIso = new Date(ms).toISOString();
    }
  }
  return bestIso;
}

export function createDrExtensionService(
  ctx: DrExtensionContext,
  parts: {
    capabilities: ExtensionCapabilitiesShape;
    objectStore: ObjectStoreAdapter | undefined;
    runner: DrRunner | undefined;
    stagingRoot: string | undefined;
    uptimeCache: UptimeCache | undefined;
  },
): DrExtensionService {
  function requireDr(): { adapter: ObjectStoreAdapter; runner: DrRunner } {
    if (parts.objectStore === undefined || parts.runner === undefined) {
      throw new Error("异地容灾扩展未启用");
    }
    return { adapter: parts.objectStore, runner: parts.runner };
  }

  return {
    capabilities: () => parts.capabilities,

    async status(): Promise<DrStatusShape> {
      const { adapter } = requireDr();
      const now = ctx.now();
      const { target } = adapter;
      const [runningRunId, times, rawArtifacts, succeededEvents, partialEvents] = await Promise.all(
        [
          ctx.deps.repo.findRunningRunId(ctx.deps.db),
          ctx.deps.repo.findTargetStatusTimes(ctx.deps.db, target.fingerprint),
          ctx.deps.listLatestRetainedArtifacts(),
          ctx.deps.eventLog.list({ type: BACKUP_RUN_SUCCEEDED, limit: 1 }),
          ctx.deps.eventLog.list({ type: BACKUP_RUN_PARTIAL, limit: 1 }),
        ],
      );

      const eligible = filterEligibleArtifacts(rawArtifacts, { log: ctx.deps.log });
      const uploadedPairs = await ctx.deps.repo.listUploadedArtifactPairs(
        ctx.deps.db,
        target.fingerprint,
        eligible.map((item) => item.id),
      );
      const uploadedKeys = new Set(uploadedPairs.map((p) => `${p.artifactId}\0${p.sha256}`));
      const pendingArtifactCount = eligible.filter(
        (item) => !uploadedKeys.has(`${item.id}\0${item.sha256}`),
      ).length;

      const latestBackupAt = maxIsoTimestamp([
        succeededEvents[0]?.occurredAt,
        partialEvents[0]?.occurredAt,
        ...eligible.map((item) => item.createdAt),
      ]);
      const lastSucceededAt =
        times.lastSucceededAt === null ? "" : times.lastSucceededAt.toISOString();
      const lastFailedAt = times.lastFailedAt === null ? "" : times.lastFailedAt.toISOString();

      return {
        target: {
          provider: target.provider,
          bucket: target.bucket,
          region: target.region,
          prefix: target.prefix,
        },
        runningRunId: runningRunId ?? null,
        lastSucceededAt,
        lastFailedAt,
        lastRun: times.lastRun === undefined ? null : toDrRun(times.lastRun),
        stale: isDrStale(lastSucceededAt, now, ctx.deps.tuning.staleThresholdHours),
        staleThresholdHours: ctx.deps.tuning.staleThresholdHours,
        keepCopies: ctx.deps.tuning.keepCopies,
        latestBackupAt,
        eligibleArtifactCount: eligible.length,
        pendingArtifactCount,
        hasNewerBackup: pendingArtifactCount > 0,
      };
    },

    async listRuns(query) {
      requireDr();
      const rows = await ctx.deps.repo.listRuns(
        ctx.deps.db,
        query.limit ?? DR_LIMITS.defaultRunsLimit,
      );
      return { runs: rows.map(toDrRun) };
    },

    async getRun(runId) {
      requireDr();
      const run = await ctx.deps.repo.findRunById(ctx.deps.db, runId);
      if (run === undefined) return undefined;
      const items = await ctx.deps.repo.listItemsByRun(ctx.deps.db, runId);
      return { run: toDrRun(run), items: items.map(toDrItem) };
    },

    async startRun(actorId, input, traceId): Promise<StartDrRunResult> {
      const { adapter, runner } = requireDr();
      if (input.projectId !== undefined && ctx.deps.projectExists !== undefined) {
        const exists = await ctx.deps.projectExists(input.projectId);
        if (!exists) return { kind: "not_found", message: drSentences.projectNotFound };
      }

      const activeRunId = await ctx.deps.repo.findRunningRunId(ctx.deps.db);
      if (activeRunId !== undefined) {
        return { kind: "already_running", runningRunId: activeRunId };
      }

      const rawArtifacts = await ctx.deps.listLatestRetainedArtifacts();
      const eligible = filterEligibleArtifacts(rawArtifacts, {
        projectId: input.projectId,
        log: ctx.deps.log,
      });
      if (eligible.length === 0) return { kind: "no_artifacts" };

      const force = input.force === true;
      const projectId = input.projectId ?? null;
      const startedAt = ctx.now();
      const runId = randomUUID();
      const totalBytes = eligible.reduce((sum, item) => sum + item.sizeBytes, 0);

      let inserted;
      try {
        inserted = await ctx.deps.db.transaction(async (tx) => {
          const row = await ctx.deps.repo.insertRun(tx, {
            id: runId,
            trigger: "manual",
            provider: adapter.target.provider,
            targetFingerprint: adapter.target.fingerprint,
            status: "running",
            force,
            projectId,
            createdById: actorId,
            startedAt,
            finishedAt: null,
            totalItems: eligible.length,
            completedItems: 0,
            succeededCount: 0,
            failedCount: 0,
            skippedCount: 0,
            totalBytes,
            uploadedBytes: 0,
            currentLabel: "",
            summary: "",
          });
          await ctx.emit(
            tx,
            DR_RUN_STARTED,
            row.id,
            {
              runId: row.id,
              trigger: "manual",
              provider: adapter.target.provider,
              force,
              projectId,
              actorId,
            },
            startedAt,
            traceId,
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

      void runner.launch({ run: inserted, artifacts: eligible, traceId });
      return { kind: "started", run: toDrRun(inserted) };
    },

    async uptimeStatus(refresh = false): Promise<UptimeStatusShape> {
      if (parts.uptimeCache === undefined) throw new Error("外部存活监控扩展未启用");
      return parts.uptimeCache.getStatus(refresh);
    },

    async reconcileAtBoot(): Promise<number> {
      const residual = await ctx.deps.repo.listRunningRuns(ctx.deps.db);
      let count = 0;
      for (const row of residual) {
        const at = ctx.now();
        await ctx.deps.db.transaction(async (tx) => {
          const updated = await ctx.deps.repo.interruptRun(
            tx,
            row.id,
            at,
            drSentences.interruptedAtBoot,
          );
          if (updated === undefined) return;
          await ctx.emit(
            tx,
            DR_RUN_INTERRUPTED,
            row.id,
            { runId: row.id, trigger: "manual", provider: row.provider },
            at,
          );
          count += 1;
        });
      }
      if (parts.capabilities.dr.enabled && parts.stagingRoot !== undefined) {
        await cleanStagingRoot(parts.stagingRoot);
      }
      return count;
    },

    async shutdown(): Promise<void> {
      await Promise.all([parts.runner?.shutdown(), parts.uptimeCache?.shutdown()]);
    },

    async whenIdle(): Promise<void> {
      await parts.runner?.whenIdle();
    },
  };
}
