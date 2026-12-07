import type { Executor, Tx } from "@nexus/db";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { drItems, drRuns } from "./schema.ts";

/**
 * 异地容灾模块唯一写 SQL 的地方（铁律 4；规格 DR-10..DR-14）。
 */

export type DrRunRow = typeof drRuns.$inferSelect;
export type NewDrRun = typeof drRuns.$inferInsert;
export type DrItemRow = typeof drItems.$inferSelect;
export type NewDrItem = typeof drItems.$inferInsert;

export interface DrProgressPatch {
  completedItems: number;
  succeededCount: number;
  failedCount: number;
  skippedCount: number;
  uploadedBytes: number;
  currentLabel: string;
}

export interface SettleDrRunPatch {
  status: "succeeded" | "partial" | "failed";
  finishedAt: Date;
  completedItems: number;
  succeededCount: number;
  failedCount: number;
  skippedCount: number;
  uploadedBytes: number;
  summary: string;
}

export interface TargetStatusTimes {
  lastSucceededAt: Date | null;
  lastFailedAt: Date | null;
  lastRun: DrRunRow | undefined;
}

export interface UploadedArtifactPair {
  artifactId: string;
  sha256: string;
}

export interface DrExtensionRepo {
  insertRun(tx: Tx, row: NewDrRun): Promise<DrRunRow>;
  findRunningRunId(ex: Executor): Promise<string | undefined>;
  findRunById(ex: Executor, runId: string): Promise<DrRunRow | undefined>;
  listRuns(ex: Executor, limit: number): Promise<DrRunRow[]>;
  listRunningRuns(ex: Executor): Promise<DrRunRow[]>;
  updateProgress(ex: Executor, runId: string, patch: DrProgressPatch): Promise<void>;
  settleRun(tx: Tx, runId: string, patch: SettleDrRunPatch): Promise<DrRunRow | undefined>;
  interruptRun(
    tx: Tx,
    runId: string,
    finishedAt: Date,
    summary: string,
  ): Promise<DrRunRow | undefined>;
  insertItem(tx: Tx, row: NewDrItem): Promise<DrItemRow>;
  listItemsByRun(ex: Executor, runId: string): Promise<DrItemRow[]>;
  findTargetStatusTimes(ex: Executor, targetFingerprint: string): Promise<TargetStatusTimes>;
  listUploadedArtifactPairs(
    ex: Executor,
    targetFingerprint: string,
    artifactIds: readonly string[],
  ): Promise<UploadedArtifactPair[]>;
  listRetainedObjectKeysForTarget(
    ex: Executor,
    targetFingerprint: string,
    bindingId: string,
    declaredPath: string,
  ): Promise<string[]>;
}

export function createDrExtensionRepo(): DrExtensionRepo {
  return {
    async insertRun(tx, row) {
      const [inserted] = await tx.insert(drRuns).values(row).returning();
      if (inserted === undefined) throw new Error("dr_runs 插入未返回记录");
      return inserted;
    },

    async findRunningRunId(ex) {
      const [row] = await ex
        .select({ id: drRuns.id })
        .from(drRuns)
        .where(eq(drRuns.status, "running"))
        .limit(1);
      return row?.id;
    },

    async findRunById(ex, runId) {
      const [row] = await ex.select().from(drRuns).where(eq(drRuns.id, runId)).limit(1);
      return row;
    },

    async listRuns(ex, limit) {
      return ex.select().from(drRuns).orderBy(desc(drRuns.startedAt), desc(drRuns.id)).limit(limit);
    },

    async listRunningRuns(ex) {
      return ex
        .select()
        .from(drRuns)
        .where(eq(drRuns.status, "running"))
        .orderBy(asc(drRuns.startedAt), asc(drRuns.id));
    },

    async updateProgress(ex, runId, patch) {
      await ex
        .update(drRuns)
        .set({
          completedItems: patch.completedItems,
          succeededCount: patch.succeededCount,
          failedCount: patch.failedCount,
          skippedCount: patch.skippedCount,
          uploadedBytes: patch.uploadedBytes,
          currentLabel: patch.currentLabel,
        })
        .where(and(eq(drRuns.id, runId), eq(drRuns.status, "running")));
    },

    async settleRun(tx, runId, patch) {
      const [updated] = await tx
        .update(drRuns)
        .set({
          status: patch.status,
          finishedAt: patch.finishedAt,
          completedItems: patch.completedItems,
          succeededCount: patch.succeededCount,
          failedCount: patch.failedCount,
          skippedCount: patch.skippedCount,
          uploadedBytes: patch.uploadedBytes,
          currentLabel: "",
          summary: patch.summary,
        })
        .where(and(eq(drRuns.id, runId), eq(drRuns.status, "running")))
        .returning();
      return updated;
    },

    async interruptRun(tx, runId, finishedAt, summary) {
      const [updated] = await tx
        .update(drRuns)
        .set({
          status: "interrupted",
          finishedAt,
          currentLabel: "",
          summary,
        })
        .where(and(eq(drRuns.id, runId), eq(drRuns.status, "running")))
        .returning();
      return updated;
    },

    async insertItem(tx, row) {
      const [inserted] = await tx.insert(drItems).values(row).returning();
      if (inserted === undefined) throw new Error("dr_items 插入未返回记录");
      return inserted;
    },

    async listItemsByRun(ex, runId) {
      return ex
        .select()
        .from(drItems)
        .where(eq(drItems.runId, runId))
        .orderBy(asc(drItems.finishedAt), asc(drItems.id));
    },

    async findTargetStatusTimes(ex, targetFingerprint) {
      const [[succeeded], [failed], [lastRun]] = await Promise.all([
        ex
          .select({ finishedAt: drRuns.finishedAt })
          .from(drRuns)
          .where(
            and(eq(drRuns.targetFingerprint, targetFingerprint), eq(drRuns.status, "succeeded")),
          )
          .orderBy(desc(drRuns.finishedAt), desc(drRuns.id))
          .limit(1),
        ex
          .select({ finishedAt: drRuns.finishedAt })
          .from(drRuns)
          .where(
            and(
              eq(drRuns.targetFingerprint, targetFingerprint),
              inArray(drRuns.status, ["failed", "partial"]),
            ),
          )
          .orderBy(desc(drRuns.finishedAt), desc(drRuns.id))
          .limit(1),
        ex
          .select()
          .from(drRuns)
          .where(eq(drRuns.targetFingerprint, targetFingerprint))
          .orderBy(desc(drRuns.startedAt), desc(drRuns.id))
          .limit(1),
      ]);
      return {
        lastSucceededAt: succeeded?.finishedAt ?? null,
        lastFailedAt: failed?.finishedAt ?? null,
        lastRun,
      };
    },

    async listUploadedArtifactPairs(ex, targetFingerprint, artifactIds) {
      if (artifactIds.length === 0) return [];
      const rows = await ex
        .select({ artifactId: drItems.artifactId, sha256: drItems.sha256 })
        .from(drItems)
        .where(
          and(
            eq(drItems.targetFingerprint, targetFingerprint),
            inArray(drItems.status, ["succeeded", "skipped"]),
            inArray(drItems.artifactId, [...artifactIds]),
          ),
        );
      return rows;
    },

    async listRetainedObjectKeysForTarget(ex, targetFingerprint, bindingId, declaredPath) {
      const rows = await ex
        .select({ objectKey: drItems.objectKey })
        .from(drItems)
        .where(
          and(
            eq(drItems.targetFingerprint, targetFingerprint),
            eq(drItems.bindingId, bindingId),
            eq(drItems.declaredPath, declaredPath),
            eq(drItems.status, "succeeded"),
          ),
        )
        .orderBy(desc(drItems.finishedAt), desc(drItems.id));
      const seen = new Set<string>();
      const unique: string[] = [];
      for (const row of rows) {
        if (seen.has(row.objectKey)) continue;
        seen.add(row.objectKey);
        unique.push(row.objectKey);
      }
      return unique;
    },
  };
}
