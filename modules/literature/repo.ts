import type { Executor, Tx } from "@nexus/db";
import { and, asc, desc, eq, gte, inArray, isNull, lt, lte, or, sql, type SQL } from "drizzle-orm";
import {
  literatureCaseFeedbacks,
  literatureCases,
  literatureCursors,
  literatureEntries,
  type LiteratureCaseFeedbackRow,
  type LiteratureCaseRow,
  type LiteratureEntryRow,
  type NewLiteratureCaseFeedbackRow,
  type NewLiteratureEntryRow,
} from "./schema.ts";
import type { FeedbackVerdict, FeedbackVerdictFilter, LiteratureSeverity } from "./schemas.ts";

/**
 * 纯粹文献馆案卷、不可篡改条目与人工现实反馈打标 SQL 仓储（2026-12-10 T-0120，铁律 4、设计 3A §4.2）。
 * literature_entries 仅提供只追加 insertEntry 与只读查询，永不提供更新或删除接口。
 */

export type LiteratureProjectScope =
  | { kind: "all" }
  | { kind: "projects"; projectIds: readonly string[] };

export interface UpsertCaseForEntryInput {
  id: string;
  caseKey: string;
  title: string;
  projectId: string | null;
  hostNode: string | null;
  primarySource: string;
  latestKind: string;
  severity: LiteratureSeverity;
  feedbackItemId?: string | null;
  taskId?: string | null;
  sandboxId?: string | null;
  sessionId?: string | null;
  approvalId?: string | null;
  traceId?: string | null;
  occurredAt: Date;
}

export interface SearchLiteratureCasesFilter {
  scope: LiteratureProjectScope;
  q?: string | undefined;
  projectId?: string | undefined;
  source?: string | undefined;
  severity?: LiteratureSeverity | undefined;
  feedbackVerdict?: FeedbackVerdictFilter | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
  before?: Date | undefined;
  limit: number;
}

function escapeLike(raw: string): string {
  return raw.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function severityRankExpr(col: SQL | typeof literatureCases.severity) {
  return sql`case ${col} when 'critical' then 2 when 'warn' then 1 else 0 end`;
}

export interface LiteratureRepo {
  getCursor(ex: Executor, consumer: string): Promise<number>;
  upsertCursor(tx: Tx, consumer: string, lastEventId: number, updatedAt: Date): Promise<void>;
  findCaseById(ex: Executor, id: string): Promise<LiteratureCaseRow | undefined>;
  findCaseByKey(ex: Executor, caseKey: string): Promise<LiteratureCaseRow | undefined>;
  findCaseByEntityChain(
    ex: Executor,
    refs: {
      approvalId?: string | undefined;
      sandboxId?: string | undefined;
      taskId?: string | undefined;
      sessionId?: string | undefined;
      feedbackItemId?: string | undefined;
    },
  ): Promise<LiteratureCaseRow | undefined>;
  findCaseByTaskPrefix(
    ex: Executor,
    projectId: string,
    taskPrefix12: string,
  ): Promise<LiteratureCaseRow | undefined>;
  findCaseByTraceId(ex: Executor, traceId: string): Promise<LiteratureCaseRow | undefined>;
  upsertCaseOnEntry(tx: Tx, input: UpsertCaseForEntryInput): Promise<LiteratureCaseRow>;
  updateCaseFeedback(
    tx: Tx,
    caseId: string,
    input: {
      verdict: FeedbackVerdict;
      note: string;
      actorId: string;
      at: Date;
    },
  ): Promise<LiteratureCaseRow | undefined>;
  findEntryByEventId(ex: Executor, eventId: number): Promise<LiteratureEntryRow | undefined>;
  findEntryBySourceAndExternalId(
    ex: Executor,
    source: string,
    externalId: string,
  ): Promise<LiteratureEntryRow | undefined>;
  insertEntry(tx: Tx, row: NewLiteratureEntryRow): Promise<LiteratureEntryRow>;
  listEntriesForCase(ex: Executor, caseId: string): Promise<LiteratureEntryRow[]>;
  insertCaseFeedback(tx: Tx, row: NewLiteratureCaseFeedbackRow): Promise<LiteratureCaseFeedbackRow>;
  listFeedbacksForCase(ex: Executor, caseId: string): Promise<LiteratureCaseFeedbackRow[]>;
  searchCases(
    ex: Executor,
    filter: SearchLiteratureCasesFilter,
  ): Promise<{ cases: LiteratureCaseRow[]; hasMore: boolean }>;
}

export function createLiteratureRepo(): LiteratureRepo {
  return {
    async getCursor(ex, consumer) {
      const rows = await ex
        .select()
        .from(literatureCursors)
        .where(eq(literatureCursors.consumer, consumer));
      return rows[0]?.lastEventId ?? 0;
    },

    async upsertCursor(tx, consumer, lastEventId, updatedAt) {
      await tx
        .insert(literatureCursors)
        .values({ consumer, lastEventId, updatedAt })
        .onConflictDoUpdate({
          target: literatureCursors.consumer,
          set: {
            lastEventId: sql`greatest(${literatureCursors.lastEventId}, ${lastEventId})`,
            updatedAt,
          },
        });
    },

    async findCaseById(ex, id) {
      const rows = await ex.select().from(literatureCases).where(eq(literatureCases.id, id));
      return rows[0];
    },

    async findCaseByKey(ex, caseKey) {
      const rows = await ex
        .select()
        .from(literatureCases)
        .where(eq(literatureCases.caseKey, caseKey));
      return rows[0];
    },

    async findCaseByEntityChain(ex, refs) {
      const orderedLookups: Array<SQL | undefined> = [
        refs.approvalId ? eq(literatureCases.approvalId, refs.approvalId) : undefined,
        refs.sandboxId ? eq(literatureCases.sandboxId, refs.sandboxId) : undefined,
        refs.taskId ? eq(literatureCases.taskId, refs.taskId) : undefined,
        refs.sessionId ? eq(literatureCases.sessionId, refs.sessionId) : undefined,
        refs.feedbackItemId ? eq(literatureCases.feedbackItemId, refs.feedbackItemId) : undefined,
      ];
      for (const cond of orderedLookups) {
        if (cond === undefined) continue;
        const rows = await ex
          .select()
          .from(literatureCases)
          .where(cond)
          .orderBy(desc(literatureCases.lastActivityAt))
          .limit(1);
        if (rows[0] !== undefined) return rows[0];
      }
      return undefined;
    },

    async findCaseByTaskPrefix(ex, projectId, taskPrefix12) {
      const rows = await ex
        .select()
        .from(literatureCases)
        .where(
          and(
            eq(literatureCases.projectId, projectId),
            sql`replace(${literatureCases.taskId}::text, '-', '') like ${`${escapeLike(taskPrefix12)}%`} escape '\\'`,
          ),
        )
        .orderBy(desc(literatureCases.lastActivityAt))
        .limit(1);
      return rows[0];
    },

    async findCaseByTraceId(ex, traceId) {
      const rows = await ex
        .select()
        .from(literatureCases)
        .where(eq(literatureCases.traceId, traceId))
        .orderBy(desc(literatureCases.lastActivityAt))
        .limit(1);
      return rows[0];
    },

    async upsertCaseOnEntry(tx, input) {
      const incomingRank = input.severity === "critical" ? 2 : input.severity === "warn" ? 1 : 0;
      const rows = await tx
        .insert(literatureCases)
        .values({
          id: input.id,
          caseKey: input.caseKey,
          title: input.title,
          projectId: input.projectId,
          hostNode: input.hostNode,
          primarySource: input.primarySource,
          latestKind: input.latestKind,
          severity: input.severity,
          entryCount: 1,
          feedbackItemId: input.feedbackItemId ?? null,
          taskId: input.taskId ?? null,
          sandboxId: input.sandboxId ?? null,
          sessionId: input.sessionId ?? null,
          approvalId: input.approvalId ?? null,
          traceId: input.traceId ?? null,
          openedAt: input.occurredAt,
          lastActivityAt: input.occurredAt,
        })
        .onConflictDoUpdate({
          target: literatureCases.caseKey,
          set: {
            projectId: sql`coalesce(${literatureCases.projectId}, ${input.projectId})`,
            hostNode: sql`coalesce(${literatureCases.hostNode}, ${input.hostNode})`,
            latestKind: input.latestKind,
            severity: sql`case when ${severityRankExpr(literatureCases.severity)} >= ${incomingRank} then ${literatureCases.severity} else ${input.severity} end`,
            entryCount: sql`${literatureCases.entryCount} + 1`,
            feedbackItemId: sql`coalesce(${literatureCases.feedbackItemId}, ${input.feedbackItemId ?? null})`,
            taskId: sql`coalesce(${literatureCases.taskId}, ${input.taskId ?? null})`,
            sandboxId: sql`coalesce(${literatureCases.sandboxId}, ${input.sandboxId ?? null})`,
            sessionId: sql`coalesce(${literatureCases.sessionId}, ${input.sessionId ?? null})`,
            approvalId: sql`coalesce(${literatureCases.approvalId}, ${input.approvalId ?? null})`,
            traceId: sql`coalesce(${literatureCases.traceId}, ${input.traceId ?? null})`,
            lastActivityAt: sql`greatest(${literatureCases.lastActivityAt}, ${input.occurredAt})`,
          },
        })
        .returning();
      const row = rows[0];
      if (!row) throw new Error("literature_cases 写入后未读回记录");
      return row;
    },

    async updateCaseFeedback(tx, caseId, input) {
      const rows = await tx
        .update(literatureCases)
        .set({
          feedbackVerdict: input.verdict,
          feedbackNote: input.note,
          feedbackById: input.actorId,
          feedbackAt: input.at,
          lastActivityAt: sql`greatest(${literatureCases.lastActivityAt}, ${input.at})`,
        })
        .where(eq(literatureCases.id, caseId))
        .returning();
      return rows[0];
    },

    async findEntryByEventId(ex, eventId) {
      const rows = await ex
        .select()
        .from(literatureEntries)
        .where(eq(literatureEntries.eventId, eventId));
      return rows[0];
    },

    async findEntryBySourceAndExternalId(ex, source, externalId) {
      const rows = await ex
        .select()
        .from(literatureEntries)
        .where(
          and(eq(literatureEntries.source, source), eq(literatureEntries.externalId, externalId)),
        );
      return rows[0];
    },

    async insertEntry(tx, row) {
      const rows = await tx.insert(literatureEntries).values(row).returning();
      const created = rows[0];
      if (!created) throw new Error("literature_entries 插入后未读回记录");
      return created;
    },

    listEntriesForCase(ex, caseId) {
      return ex
        .select()
        .from(literatureEntries)
        .where(eq(literatureEntries.caseId, caseId))
        .orderBy(asc(literatureEntries.id));
    },

    async insertCaseFeedback(tx, row) {
      const rows = await tx.insert(literatureCaseFeedbacks).values(row).returning();
      const created = rows[0];
      if (!created) throw new Error("literature_case_feedbacks 插入后未读回记录");
      return created;
    },

    listFeedbacksForCase(ex, caseId) {
      return ex
        .select()
        .from(literatureCaseFeedbacks)
        .where(eq(literatureCaseFeedbacks.caseId, caseId))
        .orderBy(desc(literatureCaseFeedbacks.id));
    },

    async searchCases(ex, filter) {
      if (filter.scope.kind === "projects" && filter.scope.projectIds.length === 0) {
        return { cases: [], hasMore: false };
      }
      const conds: SQL[] = [];
      if (filter.scope.kind === "projects") {
        conds.push(inArray(literatureCases.projectId, [...filter.scope.projectIds]));
      }
      if (filter.projectId !== undefined) {
        conds.push(eq(literatureCases.projectId, filter.projectId));
      }
      if (filter.severity !== undefined) {
        conds.push(eq(literatureCases.severity, filter.severity));
      }
      if (filter.feedbackVerdict !== undefined) {
        if (filter.feedbackVerdict === "untagged") {
          conds.push(isNull(literatureCases.feedbackVerdict));
        } else {
          conds.push(eq(literatureCases.feedbackVerdict, filter.feedbackVerdict));
        }
      }
      if (filter.source !== undefined) {
        conds.push(
          or(
            eq(literatureCases.primarySource, filter.source),
            sql`exists (select 1 from ${literatureEntries} e where e.case_id = ${literatureCases.id} and e.source = ${filter.source})`,
          )!,
        );
      }
      if (filter.from !== undefined) {
        conds.push(gte(literatureCases.lastActivityAt, filter.from));
      }
      if (filter.to !== undefined) {
        conds.push(lte(literatureCases.lastActivityAt, filter.to));
      }
      if (filter.before !== undefined) {
        conds.push(lt(literatureCases.lastActivityAt, filter.before));
      }
      const trimmedQ = filter.q?.trim();
      if (trimmedQ && trimmedQ.length > 0) {
        const pat = `%${escapeLike(trimmedQ)}%`;
        conds.push(
          or(
            sql`${literatureCases.title} ilike ${pat} escape '\\'`,
            sql`${literatureCases.caseKey} ilike ${pat} escape '\\'`,
            sql`coalesce(${literatureCases.hostNode}, '') ilike ${pat} escape '\\'`,
            sql`exists (
              select 1 from ${literatureEntries} e
              where e.case_id = ${literatureCases.id}
                and (
                  e.title ilike ${pat} escape '\\'
                  or e.summary ilike ${pat} escape '\\'
                  or e.event_type ilike ${pat} escape '\\'
                )
            )`,
          )!,
        );
      }

      const rows = await ex
        .select()
        .from(literatureCases)
        .where(conds.length > 0 ? and(...conds) : undefined)
        .orderBy(desc(literatureCases.lastActivityAt), asc(literatureCases.id))
        .limit(filter.limit + 1);

      const hasMore = rows.length > filter.limit;
      return {
        cases: hasMore ? rows.slice(0, filter.limit) : rows,
        hasMore,
      };
    },
  };
}
