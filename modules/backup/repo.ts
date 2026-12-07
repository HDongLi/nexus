import type { BackupSummary } from "@nexus/data-map";
import type { Executor, Tx } from "@nexus/db";
import { and, asc, desc, eq, inArray, isNull, ne, sql, type SQL } from "drizzle-orm";
import { backupArtifacts, backupItems, backupRuns } from "./schema.ts";

/**
 * 备份模块唯一写 SQL 的地方（铁律 4；规格 BK-05、BK-08、BK-12、BK-14、BK-17）。
 * 除本模块三张表外，仅 exportRegistrySnapshot 以只读方式导出本机 PGlite 公开表快照（规格 BK-09）。
 */

export type BackupRunRow = typeof backupRuns.$inferSelect;
export type NewBackupRun = typeof backupRuns.$inferInsert;
export type BackupItemRow = typeof backupItems.$inferSelect;
export type NewBackupItem = typeof backupItems.$inferInsert;
export type BackupArtifactRow = typeof backupArtifacts.$inferSelect;
export type NewBackupArtifact = typeof backupArtifacts.$inferInsert;

export interface ArtifactListFilter {
  projectId?: string | undefined;
  serverId?: string | undefined;
  bindingId?: string | undefined;
  includePruned: boolean;
  limit: number;
}

export interface SettleRunPatch {
  status: "succeeded" | "partial" | "failed";
  finishedAt: Date;
  succeededCount: number;
  failedCount: number;
  skippedCount: number;
  totalBytes: number;
  summary: string;
}

export type RetainedTarget = { bindingId: string; declaredPath: string } | { registry: true };

export interface RegistryLogicalSnapshot {
  format: "nexus-registry-snapshot-v1";
  exportedAt: string;
  tables: Record<string, Record<string, unknown>[]>;
}

export interface BackupRepo {
  insertRun(tx: Tx, row: NewBackupRun): Promise<BackupRunRow>;
  findRunningRunId(ex: Executor): Promise<string | undefined>;
  findRunById(ex: Executor, runId: string): Promise<BackupRunRow | undefined>;
  listRuns(ex: Executor, limit: number): Promise<BackupRunRow[]>;
  listRunningRuns(ex: Executor): Promise<BackupRunRow[]>;
  settleRun(tx: Tx, runId: string, patch: SettleRunPatch): Promise<BackupRunRow | undefined>;
  interruptRun(
    tx: Tx,
    runId: string,
    finishedAt: Date,
    summary: string,
  ): Promise<BackupRunRow | undefined>;
  insertItem(tx: Tx, row: NewBackupItem): Promise<BackupItemRow>;
  listItemsByRun(ex: Executor, runId: string): Promise<BackupItemRow[]>;
  insertArtifact(tx: Tx, row: NewBackupArtifact): Promise<BackupArtifactRow>;
  listArtifacts(ex: Executor, filter: ArtifactListFilter): Promise<BackupArtifactRow[]>;
  listRetainedForTarget(ex: Executor, target: RetainedTarget): Promise<BackupArtifactRow[]>;
  markArtifactsPruned(tx: Tx, ids: readonly string[], prunedAt: Date): Promise<void>;
  backupSummaryOf(ex: Executor, bindingId: string): Promise<BackupSummary>;
  registrySummary(ex: Executor): Promise<BackupSummary>;
  listLatestRetainedArtifacts(ex: Executor): Promise<BackupArtifactRow[]>;
  exportRegistrySnapshot(ex: Executor, at: Date): Promise<RegistryLogicalSnapshot>;
}

interface SummaryAggregateRow {
  count: number | string;
  latest_at: string | Date | null;
  latest_size: number | string | null;
}

const toIso = (value: string | Date | null | undefined): string => {
  if (value === null || value === undefined) return "";
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
};

const toNumber = (value: number | string | null | undefined): number => {
  if (value === null || value === undefined) return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
};

const SAFE_PG_TABLE = /^[a-z_][a-z0-9_]*$/;

async function summarizeArtifactsAndFailure(
  ex: Executor,
  bindingId: string | null,
): Promise<BackupSummary> {
  const aggResult =
    bindingId === null
      ? await ex.execute(sql`
          with retained as (
            select run_id, size_bytes, created_at, id
            from backup_artifacts
            where binding_id is null and target_kind = 'registry' and status = 'retained'
          ),
          latest as (
            select run_id, created_at
            from retained
            order by created_at desc, id desc
            limit 1
          )
          select
            (select count(*)::int from retained) as count,
            (select created_at from latest) as latest_at,
            coalesce(
              (select sum(r.size_bytes)::bigint from retained r where r.run_id = (select run_id from latest)),
              0
            ) as latest_size
        `)
      : await ex.execute(sql`
          with retained as (
            select run_id, size_bytes, created_at, id
            from backup_artifacts
            where binding_id = ${bindingId} and status = 'retained'
          ),
          latest as (
            select run_id, created_at
            from retained
            order by created_at desc, id desc
            limit 1
          )
          select
            (select count(*)::int from retained) as count,
            (select created_at from latest) as latest_at,
            coalesce(
              (select sum(r.size_bytes)::bigint from retained r where r.run_id = (select run_id from latest)),
              0
            ) as latest_size
        `);

  const agg = (aggResult.rows as unknown as SummaryAggregateRow[])[0];
  const failedWhere =
    bindingId === null
      ? and(
          isNull(backupItems.bindingId),
          eq(backupItems.targetKind, "registry"),
          eq(backupItems.status, "failed"),
        )
      : and(eq(backupItems.bindingId, bindingId), eq(backupItems.status, "failed"));

  const [lastFailed] = await ex
    .select({ finishedAt: backupItems.finishedAt })
    .from(backupItems)
    .where(failedWhere)
    .orderBy(desc(backupItems.finishedAt), desc(backupItems.id))
    .limit(1);

  return {
    count: toNumber(agg?.count),
    latestAt: toIso(agg?.latest_at),
    latestSize: toNumber(agg?.latest_size),
    lastFailedAt: lastFailed === undefined ? "" : lastFailed.finishedAt.toISOString(),
  };
}

export function createBackupRepo(): BackupRepo {
  return {
    async insertRun(tx, row) {
      const [inserted] = await tx.insert(backupRuns).values(row).returning();
      if (inserted === undefined) throw new Error("backup_runs 插入未返回记录");
      return inserted;
    },

    async findRunningRunId(ex) {
      const [row] = await ex
        .select({ id: backupRuns.id })
        .from(backupRuns)
        .where(eq(backupRuns.status, "running"))
        .limit(1);
      return row?.id;
    },

    async findRunById(ex, runId) {
      const [row] = await ex.select().from(backupRuns).where(eq(backupRuns.id, runId)).limit(1);
      return row;
    },

    async listRuns(ex, limit) {
      return ex
        .select()
        .from(backupRuns)
        .orderBy(desc(backupRuns.startedAt), desc(backupRuns.id))
        .limit(limit);
    },

    async listRunningRuns(ex) {
      return ex
        .select()
        .from(backupRuns)
        .where(eq(backupRuns.status, "running"))
        .orderBy(asc(backupRuns.startedAt), asc(backupRuns.id));
    },

    async settleRun(tx, runId, patch) {
      const [updated] = await tx
        .update(backupRuns)
        .set({
          status: patch.status,
          finishedAt: patch.finishedAt,
          succeededCount: patch.succeededCount,
          failedCount: patch.failedCount,
          skippedCount: patch.skippedCount,
          totalBytes: patch.totalBytes,
          summary: patch.summary,
        })
        .where(and(eq(backupRuns.id, runId), eq(backupRuns.status, "running")))
        .returning();
      return updated;
    },

    async interruptRun(tx, runId, finishedAt, summary) {
      const [updated] = await tx
        .update(backupRuns)
        .set({ status: "interrupted", finishedAt, summary })
        .where(and(eq(backupRuns.id, runId), eq(backupRuns.status, "running")))
        .returning();
      return updated;
    },

    async insertItem(tx, row) {
      const [inserted] = await tx.insert(backupItems).values(row).returning();
      if (inserted === undefined) throw new Error("backup_items 插入未返回记录");
      return inserted;
    },

    async listItemsByRun(ex, runId) {
      return ex
        .select()
        .from(backupItems)
        .where(eq(backupItems.runId, runId))
        .orderBy(asc(backupItems.finishedAt), asc(backupItems.id));
    },

    async insertArtifact(tx, row) {
      const [inserted] = await tx.insert(backupArtifacts).values(row).returning();
      if (inserted === undefined) throw new Error("backup_artifacts 插入未返回记录");
      return inserted;
    },

    async listArtifacts(ex, filter) {
      const conditions: SQL[] = [];
      if (filter.projectId !== undefined)
        conditions.push(eq(backupArtifacts.projectId, filter.projectId));
      if (filter.serverId !== undefined)
        conditions.push(eq(backupArtifacts.serverId, filter.serverId));
      if (filter.bindingId !== undefined)
        conditions.push(eq(backupArtifacts.bindingId, filter.bindingId));
      if (!filter.includePruned) conditions.push(eq(backupArtifacts.status, "retained"));
      const base = ex.select().from(backupArtifacts);
      const query = conditions.length > 0 ? base.where(and(...conditions)) : base;
      return query
        .orderBy(desc(backupArtifacts.createdAt), desc(backupArtifacts.id))
        .limit(filter.limit);
    },

    async listRetainedForTarget(ex, target) {
      const condition =
        "registry" in target
          ? and(
              isNull(backupArtifacts.bindingId),
              eq(backupArtifacts.targetKind, "registry"),
              eq(backupArtifacts.status, "retained"),
            )
          : and(
              eq(backupArtifacts.bindingId, target.bindingId),
              eq(backupArtifacts.declaredPath, target.declaredPath),
              eq(backupArtifacts.status, "retained"),
            );
      return ex
        .select()
        .from(backupArtifacts)
        .where(condition)
        .orderBy(desc(backupArtifacts.createdAt), desc(backupArtifacts.id));
    },

    async markArtifactsPruned(tx, ids, prunedAt) {
      if (ids.length === 0) return;
      await tx
        .update(backupArtifacts)
        .set({ status: "pruned", prunedAt })
        .where(and(inArray(backupArtifacts.id, [...ids]), eq(backupArtifacts.status, "retained")));
    },

    backupSummaryOf: (ex, bindingId) => summarizeArtifactsAndFailure(ex, bindingId),
    registrySummary: (ex) => summarizeArtifactsAndFailure(ex, null),

    async listLatestRetainedArtifacts(ex) {
      // 规格 BK-17：仅返回每个 (bindingId, declaredPath) 最新一份 retained 工程产物，严禁含 registry。
      const rows = await ex
        .select()
        .from(backupArtifacts)
        .where(
          and(
            eq(backupArtifacts.status, "retained"),
            ne(backupArtifacts.targetKind, "registry"),
            sql`${backupArtifacts.bindingId} is not null`,
          ),
        )
        .orderBy(desc(backupArtifacts.createdAt), desc(backupArtifacts.id));

      const seen = new Set<string>();
      const latest: BackupArtifactRow[] = [];
      for (const row of rows) {
        if (row.bindingId === null || row.targetKind === "registry") continue;
        const key = `${row.bindingId}\0${row.declaredPath}`;
        if (seen.has(key)) continue;
        seen.add(key);
        latest.push(row);
      }
      return latest;
    },

    async exportRegistrySnapshot(ex, at) {
      const tablesResult = await ex.execute(sql`
        select tablename
        from pg_catalog.pg_tables
        where schemaname = 'public'
        order by tablename asc
      `);
      const names = (tablesResult.rows as unknown as Array<{ tablename?: unknown }>)
        .map((row) => (typeof row.tablename === "string" ? row.tablename : ""))
        .filter((name) => SAFE_PG_TABLE.test(name));
      const tables: Record<string, Record<string, unknown>[]> = {};
      for (const name of names) {
        const result = await ex.execute(sql.raw(`select * from "${name}"`));
        tables[name] = result.rows as Record<string, unknown>[];
      }
      return {
        format: "nexus-registry-snapshot-v1",
        exportedAt: at.toISOString(),
        tables,
      };
    },
  };
}
