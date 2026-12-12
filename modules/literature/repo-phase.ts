import type { Executor, Tx } from "@nexus/db";
import { eq, sql, type SQL } from "drizzle-orm";
import { CASE_PHASE_TRANSITIONED } from "./events.ts";
import {
  computeLiteraturePhaseMatrix,
  mergeCaseDomainsOnEntry,
  normalizeBusinessDomains,
  type LiteraturePhaseMatrix,
} from "./phase-matrix.ts";
import {
  literatureCases,
  literatureEntries,
  type LiteratureCaseRow,
  type LiteratureEntryRow,
} from "./schema.ts";
import type { BusinessDomainFacetItem } from "./schemas-taxonomy.ts";
import type { LiteratureSeverity } from "./schemas.ts";
import {
  INTENT_GENRE_LABELS,
  INTENT_GENRE_PRIORITY_RANK,
  LITERATURE_BUSINESS_DOMAIN_PRESETS,
  type IntentGenre,
} from "./taxonomy.ts";

/**
 * 文献馆 5×5 实证意图相变矩阵聚合、多业务域数组分面聚合与相变审计条目落库 SQL 仓储
 * （2026-12-12 T-0136，铁律 4 & 8，严格匹配 repo|repo-[a-z0-9]+ 架构闸正则，设计 §4.2–§4.3）。
 */

const PRESET_DOMAIN_SET: ReadonlySet<string> = new Set(LITERATURE_BUSINESS_DOMAIN_PRESETS);

export interface PhaseAndDomainFacetsResult {
  totalCases: number;
  byBusinessDomain: BusinessDomainFacetItem[];
  phaseMatrix: LiteraturePhaseMatrix;
}

export async function countPhaseAndDomainFacets(
  ex: Executor,
  whereClause: SQL | undefined,
): Promise<PhaseAndDomainFacetsResult> {
  const [totalsRows, domainRes, phaseRows] = await Promise.all([
    ex
      .select({
        totalCases: sql<number>`count(*)::int`,
        unclassifiedCases: sql<number>`count(*) filter (where ${literatureCases.businessDomain} = '' and jsonb_array_length(${literatureCases.businessDomains}) = 0)::int`,
      })
      .from(literatureCases)
      .where(whereClause),
    ex.execute<{ business_domain: string; count: number }>(sql`
      select d.domain as business_domain, count(distinct ${literatureCases.id})::int as count
      from ${literatureCases}
      cross join lateral (
        select ${literatureCases.businessDomain} as domain
        where ${literatureCases.businessDomain} <> ''
        union
        select elem as domain
        from jsonb_array_elements_text(${literatureCases.businessDomains}) as elem
        where elem <> ''
      ) d
      ${whereClause ? sql`where ${whereClause}` : sql``}
      group by d.domain
    `),
    ex
      .select({
        originIntent: literatureCases.originIntent,
        intentGenre: literatureCases.intentGenre,
        count: sql<number>`count(*)::int`,
      })
      .from(literatureCases)
      .where(whereClause)
      .groupBy(literatureCases.originIntent, literatureCases.intentGenre),
  ]);

  const totalCases = Number(totalsRows[0]?.totalCases ?? 0);
  const unclassifiedCases = Number(totalsRows[0]?.unclassifiedCases ?? 0);

  const domainCounts = new Map<string, number>();
  for (const row of domainRes.rows) {
    domainCounts.set(row.business_domain, Number(row.count));
  }

  const customDomains: BusinessDomainFacetItem[] = [];
  for (const [domain, count] of domainCounts.entries()) {
    if (domain !== "" && !PRESET_DOMAIN_SET.has(domain) && count > 0) {
      customDomains.push({ businessDomain: domain, count });
    }
  }
  customDomains.sort(
    (a, b) => b.count - a.count || a.businessDomain.localeCompare(b.businessDomain, "zh-CN"),
  );

  const byBusinessDomain: BusinessDomainFacetItem[] = [
    ...LITERATURE_BUSINESS_DOMAIN_PRESETS.map((businessDomain) => ({
      businessDomain,
      count: domainCounts.get(businessDomain) ?? 0,
    })),
    ...customDomains,
    { businessDomain: "", count: unclassifiedCases },
  ];

  const phaseMatrix = computeLiteraturePhaseMatrix(
    phaseRows.map((r) => ({
      originIntent: r.originIntent,
      intentGenre: r.intentGenre,
      count: Number(r.count),
    })),
  );

  return {
    totalCases,
    byBusinessDomain,
    phaseMatrix,
  };
}

export interface RecordPhaseTransitionEntryInput {
  readonly caseId: string;
  readonly projectId: string | null;
  readonly hostNode: string | null;
  readonly originIntent: IntentGenre;
  readonly fromGenre: IntentGenre;
  readonly toGenre: IntentGenre;
  readonly triggerEventType: string;
  readonly traceId: string | null;
  readonly occurredAt: Date;
}

/**
 * 案卷发生单调升格（`fromGenre !== toGenre`）时，在同一事务内递增案卷条目计数并写入不可篡改 `L2_judgment` 相变审计条目。
 */
export async function recordPhaseTransitionEntry(
  tx: Tx,
  input: RecordPhaseTransitionEntryInput,
): Promise<LiteratureEntryRow> {
  await tx
    .update(literatureCases)
    .set({
      entryCount: sql`${literatureCases.entryCount} + 1`,
      lastActivityAt: sql`greatest(${literatureCases.lastActivityAt}, ${input.occurredAt})`,
    })
    .where(eq(literatureCases.id, input.caseId));

  const severity = input.toGenre === "incident" ? "warn" : "info";
  const fromLabel = INTENT_GENRE_LABELS[input.fromGenre];
  const toLabel = INTENT_GENRE_LABELS[input.toGenre];
  const originLabel = INTENT_GENRE_LABELS[input.originIntent];

  const rows = await tx
    .insert(literatureEntries)
    .values({
      caseId: input.caseId,
      eventId: null,
      source: "literature",
      externalId: null,
      eventType: CASE_PHASE_TRANSITIONED,
      causalLayer: "L2_judgment",
      severity,
      projectId: input.projectId,
      hostNode: input.hostNode,
      actorId: null,
      traceId: input.traceId,
      title: `意图相变升格：${fromLabel} → ${toLabel}`,
      summary: `初始意图「${originLabel}」，由事件 ${input.triggerEventType} 触发单调升格`,
      attributes: {
        originIntent: input.originIntent,
        fromGenre: input.fromGenre,
        toGenre: input.toGenre,
        triggerEventType: input.triggerEventType,
      },
      redacted: false,
      occurredAt: input.occurredAt,
    })
    .returning();

  const created = rows[0];
  if (!created) throw new Error("相变审计条目写入后未读回记录");
  return created;
}

export interface UpsertCaseForEntryInput {
  id: string;
  caseKey: string;
  title: string;
  projectId: string | null;
  hostNode: string | null;
  primarySource: string;
  latestKind: string;
  severity: LiteratureSeverity;
  highConfidenceDomain?: string | undefined;
  fallbackDomain?: string | undefined;
  intentGenreCandidate?: IntentGenre | null | undefined;
  feedbackItemId?: string | null;
  taskId?: string | null;
  sandboxId?: string | null;
  sessionId?: string | null;
  approvalId?: string | null;
  traceId?: string | null;
  occurredAt: Date;
}

export interface UpsertCaseOnEntryOutcome {
  caseRow: LiteratureCaseRow;
  previousIntentGenre: IntentGenre | null;
}

function severityRankOf(severity: string): number {
  return severity === "critical" ? 2 : severity === "warn" ? 1 : 0;
}

export async function upsertCaseRowOnEntry(
  tx: Tx,
  input: UpsertCaseForEntryInput,
): Promise<UpsertCaseOnEntryOutcome> {
  const highDomain = input.highConfidenceDomain ?? "";
  const fallbackDomain = input.fallbackDomain ?? "";
  const initialDomain = highDomain !== "" ? highDomain : fallbackDomain;
  const initialDomains = normalizeBusinessDomains([], initialDomain);
  const genreCandidate = input.intentGenreCandidate ?? null;
  const initialGenre: IntentGenre = genreCandidate ?? "evolution";

  let existing = (
    await tx
      .select()
      .from(literatureCases)
      .where(eq(literatureCases.caseKey, input.caseKey))
      .for("update")
  )[0];

  if (existing === undefined) {
    const inserted = await tx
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
        businessDomain: initialDomain,
        businessDomains: initialDomains,
        originIntent: initialGenre,
        intentGenre: initialGenre,
        taxonomyOverridden: false,
        openedAt: input.occurredAt,
        lastActivityAt: input.occurredAt,
      })
      .onConflictDoNothing({ target: literatureCases.caseKey })
      .returning();

    if (inserted[0] !== undefined) {
      return { caseRow: inserted[0], previousIntentGenre: null };
    }

    existing = (
      await tx
        .select()
        .from(literatureCases)
        .where(eq(literatureCases.caseKey, input.caseKey))
        .for("update")
    )[0];
  }

  if (existing === undefined) {
    throw new Error("literature_cases 并发写入后未读回记录");
  }

  const previousIntentGenre = existing.intentGenre as IntentGenre;
  const nextSeverity =
    severityRankOf(existing.severity) >= severityRankOf(input.severity)
      ? existing.severity
      : input.severity;
  const nextIntentGenre: IntentGenre =
    !existing.taxonomyOverridden &&
    genreCandidate !== null &&
    INTENT_GENRE_PRIORITY_RANK[genreCandidate] > INTENT_GENRE_PRIORITY_RANK[previousIntentGenre]
      ? genreCandidate
      : previousIntentGenre;

  const mergedDomains = mergeCaseDomainsOnEntry({
    existingPrimary: existing.businessDomain,
    existingDomains: existing.businessDomains,
    existingProjectId: existing.projectId,
    taxonomyOverridden: existing.taxonomyOverridden,
    incomingProjectId: input.projectId,
    highConfidenceDomain: highDomain,
    fallbackDomain,
  });

  // 2026-12-12 T-0136：UPDATE 分支绝不修改 originIntent，永久保留建卷首帧初始意图
  const updatedRows = await tx
    .update(literatureCases)
    .set({
      projectId: existing.projectId ?? input.projectId,
      hostNode: existing.hostNode ?? input.hostNode,
      latestKind: input.latestKind,
      severity: nextSeverity,
      entryCount: existing.entryCount + 1,
      feedbackItemId: existing.feedbackItemId ?? input.feedbackItemId ?? null,
      taskId: existing.taskId ?? input.taskId ?? null,
      sandboxId: existing.sandboxId ?? input.sandboxId ?? null,
      sessionId: existing.sessionId ?? input.sessionId ?? null,
      approvalId: existing.approvalId ?? input.approvalId ?? null,
      traceId: existing.traceId ?? input.traceId ?? null,
      businessDomain: mergedDomains.businessDomain,
      businessDomains: mergedDomains.businessDomains,
      intentGenre: nextIntentGenre,
      lastActivityAt:
        existing.lastActivityAt.getTime() >= input.occurredAt.getTime()
          ? existing.lastActivityAt
          : input.occurredAt,
    })
    .where(eq(literatureCases.id, existing.id))
    .returning();

  const updated = updatedRows[0];
  if (!updated) throw new Error("literature_cases 更新后未读回记录");
  return { caseRow: updated, previousIntentGenre };
}
