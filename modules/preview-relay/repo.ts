import type { Executor } from "@nexus/db";
import { eq, inArray, isNotNull, sql } from "drizzle-orm";
import { previewInstances } from "./schema.ts";
import type {
  PreviewPhase,
  PreviewStatus,
  PreviewStopReason,
  PreviewTargetKind,
} from "./schemas.ts";

/**
 * 服务端预览实例表仓储（设计 D2，2026-12-07）。
 * 铁律 4：本模块只有本文件与 schema.ts 可以碰 drizzle-orm。
 */

export type PreviewInstanceRecord = typeof previewInstances.$inferSelect;
export type NewPreviewInstance = typeof previewInstances.$inferInsert;

export interface UpsertStartingInput {
  projectId: string;
  targetKind: PreviewTargetKind;
  sandboxId: string | null;
  targetRef: string;
  commit: string;
  port: number;
  startedById: string;
  now: Date;
}

export interface PreviewRelayRepo {
  findByProjectId(
    executor: Executor,
    projectId: string,
  ): Promise<PreviewInstanceRecord | undefined>;
  listByProjectIds(
    executor: Executor,
    projectIds: readonly string[],
  ): Promise<PreviewInstanceRecord[]>;
  listInStatuses(
    executor: Executor,
    statuses: readonly PreviewStatus[],
  ): Promise<PreviewInstanceRecord[]>;
  countActive(executor: Executor): Promise<number>;
  listAllocatedPorts(executor: Executor): Promise<number[]>;
  upsertStarting(executor: Executor, input: UpsertStartingInput): Promise<PreviewInstanceRecord>;
  updatePhase(executor: Executor, projectId: string, phase: PreviewPhase, now: Date): Promise<void>;
  markRunning(
    executor: Executor,
    projectId: string,
    input: { commit: string; startedAt: Date; lastActiveAt: Date; updatedAt: Date },
  ): Promise<PreviewInstanceRecord | undefined>;
  markStopping(executor: Executor, projectId: string, now: Date): Promise<void>;
  markStopped(
    executor: Executor,
    projectId: string,
    input: { stopReason: PreviewStopReason; stoppedAt: Date; updatedAt: Date },
  ): Promise<PreviewInstanceRecord | undefined>;
  markFailed(
    executor: Executor,
    projectId: string,
    input: { phase: PreviewPhase; failureReason: string; stoppedAt: Date; updatedAt: Date },
  ): Promise<PreviewInstanceRecord | undefined>;
  updateLatestCommit(
    executor: Executor,
    projectId: string,
    latestCommit: string,
    now: Date,
  ): Promise<PreviewInstanceRecord | undefined>;
  touchLastActive(executor: Executor, projectId: string, now: Date): Promise<void>;
}

export function createPreviewRelayRepo(): PreviewRelayRepo {
  return {
    async findByProjectId(executor, projectId) {
      const rows = await executor
        .select()
        .from(previewInstances)
        .where(eq(previewInstances.projectId, projectId))
        .limit(1);
      return rows[0];
    },

    async listByProjectIds(executor, projectIds) {
      if (projectIds.length === 0) return [];
      return executor
        .select()
        .from(previewInstances)
        .where(inArray(previewInstances.projectId, [...projectIds]));
    },

    async listInStatuses(executor, statuses) {
      if (statuses.length === 0) return [];
      return executor
        .select()
        .from(previewInstances)
        .where(inArray(previewInstances.status, [...statuses]));
    },

    async countActive(executor) {
      const rows = await executor
        .select({ count: sql<number>`count(*)::int` })
        .from(previewInstances)
        .where(inArray(previewInstances.status, ["starting", "running"]));
      return rows[0]?.count ?? 0;
    },

    async listAllocatedPorts(executor) {
      const rows = await executor
        .select({ port: previewInstances.port })
        .from(previewInstances)
        .where(isNotNull(previewInstances.port));
      return rows.flatMap((row) => (row.port === null ? [] : [row.port]));
    },

    async upsertStarting(executor, input) {
      const values: NewPreviewInstance = {
        projectId: input.projectId,
        status: "starting",
        phase: "extracting",
        targetKind: input.targetKind,
        sandboxId: input.sandboxId,
        targetRef: input.targetRef,
        runningCommit: "",
        latestCommit: input.commit,
        port: input.port,
        startedById: input.startedById,
        startedAt: null,
        stoppedAt: null,
        lastActiveAt: null,
        failureReason: "",
        stopReason: "",
        updatedAt: input.now,
      };
      const rows = await executor
        .insert(previewInstances)
        .values(values)
        .onConflictDoUpdate({
          target: previewInstances.projectId,
          set: {
            status: values.status,
            phase: values.phase,
            targetKind: values.targetKind,
            sandboxId: values.sandboxId,
            targetRef: values.targetRef,
            runningCommit: "",
            latestCommit: input.commit,
            port: input.port,
            startedById: input.startedById,
            startedAt: null,
            stoppedAt: null,
            lastActiveAt: null,
            failureReason: "",
            stopReason: "",
            updatedAt: input.now,
          },
        })
        .returning();
      return rows[0]!;
    },

    async updatePhase(executor, projectId, phase, now) {
      await executor
        .update(previewInstances)
        .set({ phase, updatedAt: now })
        .where(eq(previewInstances.projectId, projectId));
    },

    async markRunning(executor, projectId, input) {
      const rows = await executor
        .update(previewInstances)
        .set({
          status: "running",
          phase: "healthy",
          runningCommit: input.commit,
          startedAt: input.startedAt,
          stoppedAt: null,
          lastActiveAt: input.lastActiveAt,
          failureReason: "",
          stopReason: "",
          updatedAt: input.updatedAt,
        })
        .where(eq(previewInstances.projectId, projectId))
        .returning();
      return rows[0];
    },

    async markStopping(executor, projectId, now) {
      await executor
        .update(previewInstances)
        .set({ status: "stopping", phase: "stopping", updatedAt: now })
        .where(eq(previewInstances.projectId, projectId));
    },

    async markStopped(executor, projectId, input) {
      const rows = await executor
        .update(previewInstances)
        .set({
          status: "stopped",
          phase: "idle",
          port: null,
          stoppedAt: input.stoppedAt,
          stopReason: input.stopReason,
          updatedAt: input.updatedAt,
        })
        .where(eq(previewInstances.projectId, projectId))
        .returning();
      return rows[0];
    },

    async markFailed(executor, projectId, input) {
      const rows = await executor
        .update(previewInstances)
        .set({
          status: "failed",
          phase: input.phase,
          port: null,
          stoppedAt: input.stoppedAt,
          failureReason: input.failureReason,
          updatedAt: input.updatedAt,
        })
        .where(eq(previewInstances.projectId, projectId))
        .returning();
      return rows[0];
    },

    async updateLatestCommit(executor, projectId, latestCommit, now) {
      const rows = await executor
        .update(previewInstances)
        .set({ latestCommit, updatedAt: now })
        .where(eq(previewInstances.projectId, projectId))
        .returning();
      return rows[0];
    },

    async touchLastActive(executor, projectId, now) {
      await executor
        .update(previewInstances)
        .set({ lastActiveAt: now, updatedAt: now })
        .where(eq(previewInstances.projectId, projectId));
    },
  };
}
