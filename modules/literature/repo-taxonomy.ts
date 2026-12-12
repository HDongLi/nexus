import type { Executor, Tx } from "@nexus/db";
import { and, asc, eq, gte, inArray, isNull, lt, lte, or, sql, type SQL } from "drizzle-orm";
import {
  literatureCaseObjects,
  literatureCases,
  literatureEntries,
  type LiteratureCaseRow,
} from "./schema.ts";
import {
  toLiteratureCaseObjectView,
  type BusinessDomainFacetItem,
  type CaseObjectType,
  type IntentGenre,
  type IntentGenreFacets,
  type LiteratureCaseObjectView,
  type LiteratureFacetsView,
  type ObjectTypeFacets,
  type VerdictFacets,
} from "./schemas-taxonomy.ts";
import type { FeedbackVerdictFilter, LiteratureSeverity } from "./schemas.ts";
import {
  LITERATURE_BUSINESS_DOMAIN_PRESETS,
  UNCLASSIFIED_BUSINESS_DOMAIN_FILTER,
  dedupeCaseObjects,
  isCaseObjectType,
  isIntentGenre,
  type ExtractedCaseObject,
} from "./taxonomy.ts";

/**
 * 文献馆三层分类、OCEL 2.0 多锚点对象与实时分面计数 SQL 仓储
 * （2026-12-11 T-0125，铁律 4、设计 §3.2 & §4.3）。
 */

export type LiteratureProjectScope =
  | { kind: "all" }
  | { kind: "projects"; projectIds: readonly string[] };

export interface SearchLiteratureCasesFilter {
  scope: LiteratureProjectScope;
  q?: string | undefined;
  projectId?: string | undefined;
  source?: string | undefined;
  severity?: LiteratureSeverity | undefined;
  feedbackVerdict?: FeedbackVerdictFilter | undefined;
  businessDomain?: string | undefined;
  intentGenre?: IntentGenre | undefined;
  objectType?: CaseObjectType | undefined;
  objectId?: string | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
  before?: Date | undefined;
  limit: number;
}

const PRESET_DOMAIN_SET: ReadonlySet<string> = new Set(LITERATURE_BUSINESS_DOMAIN_PRESETS);

export function escapeLike(raw: string): string {
  return raw.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

export function severityRankExpr(col: SQL | typeof literatureCases.severity) {
  return sql`case ${col} when 'critical' then 2 when 'warn' then 1 else 0 end`;
}

export function intentGenreRankExpr(col: SQL | typeof literatureCases.intentGenre) {
  return sql`case ${col} when 'incident' then 5 when 'governance' then 4 when 'remediation' then 3 when 'evolution' then 2 when 'creation' then 1 else 0 end`;
}

export function buildCaseScopeConditions(scope: LiteratureProjectScope, projectId?: string): SQL[] {
  const conds: SQL[] = [];
  if (scope.kind === "projects") {
    conds.push(inArray(literatureCases.projectId, [...scope.projectIds]));
  }
  if (projectId !== undefined) {
    conds.push(eq(literatureCases.projectId, projectId));
  }
  return conds;
}

export function buildSearchCasesConditions(filter: SearchLiteratureCasesFilter): SQL[] {
  const conds = buildCaseScopeConditions(filter.scope, filter.projectId);
  if (filter.severity !== undefined) {
    conds.push(eq(literatureCases.severity, filter.severity));
  }
  if (filter.feedbackVerdict !== undefined) {
    conds.push(
      filter.feedbackVerdict === "untagged"
        ? isNull(literatureCases.feedbackVerdict)
        : eq(literatureCases.feedbackVerdict, filter.feedbackVerdict),
    );
  }
  const domainFilter = filter.businessDomain?.trim();
  if (domainFilter !== undefined && domainFilter !== "") {
    conds.push(
      domainFilter === UNCLASSIFIED_BUSINESS_DOMAIN_FILTER
        ? eq(literatureCases.businessDomain, "")
        : eq(literatureCases.businessDomain, domainFilter),
    );
  }
  if (filter.intentGenre !== undefined) {
    conds.push(eq(literatureCases.intentGenre, filter.intentGenre));
  }

  const trimmedObjectId = filter.objectId?.trim();
  const hasObjectId = trimmedObjectId !== undefined && trimmedObjectId !== "";
  if (filter.objectType !== undefined && hasObjectId) {
    conds.push(
      sql`exists (select 1 from ${literatureCaseObjects} o where o.case_id = ${literatureCases.id} and o.object_type = ${filter.objectType} and o.object_id = ${trimmedObjectId})`,
    );
  } else if (filter.objectType !== undefined) {
    conds.push(
      sql`exists (select 1 from ${literatureCaseObjects} o where o.case_id = ${literatureCases.id} and o.object_type = ${filter.objectType})`,
    );
  } else if (hasObjectId) {
    conds.push(
      sql`exists (select 1 from ${literatureCaseObjects} o where o.case_id = ${literatureCases.id} and o.object_id = ${trimmedObjectId})`,
    );
  }

  if (filter.source !== undefined) {
    conds.push(
      or(
        eq(literatureCases.primarySource, filter.source),
        sql`exists (select 1 from ${literatureEntries} e where e.case_id = ${literatureCases.id} and e.source = ${filter.source})`,
      )!,
    );
  }
  if (filter.from !== undefined) conds.push(gte(literatureCases.lastActivityAt, filter.from));
  if (filter.to !== undefined) conds.push(lte(literatureCases.lastActivityAt, filter.to));
  if (filter.before !== undefined) conds.push(lt(literatureCases.lastActivityAt, filter.before));

  const trimmedQ = filter.q?.trim();
  if (trimmedQ && trimmedQ.length > 0) {
    const pat = `%${escapeLike(trimmedQ)}%`;
    conds.push(
      or(
        sql`${literatureCases.title} ilike ${pat} escape '\\'`,
        sql`${literatureCases.caseKey} ilike ${pat} escape '\\'`,
        sql`coalesce(${literatureCases.hostNode}, '') ilike ${pat} escape '\\'`,
        sql`${literatureCases.businessDomain} ilike ${pat} escape '\\'`,
        sql`exists (select 1 from ${literatureEntries} e where e.case_id = ${literatureCases.id} and (e.title ilike ${pat} escape '\\' or e.summary ilike ${pat} escape '\\' or e.event_type ilike ${pat} escape '\\'))`,
        sql`exists (select 1 from ${literatureCaseObjects} o where o.case_id = ${literatureCases.id} and (o.object_id ilike ${pat} escape '\\' or o.label ilike ${pat} escape '\\'))`,
      )!,
    );
  }
  return conds;
}

function emptyFacets(): LiteratureFacetsView {
  return {
    totalCases: 0,
    byBusinessDomain: [
      ...LITERATURE_BUSINESS_DOMAIN_PRESETS.map((businessDomain) => ({
        businessDomain,
        count: 0,
      })),
      { businessDomain: "", count: 0 },
    ],
    byIntentGenre: { creation: 0, evolution: 0, remediation: 0, incident: 0, governance: 0 },
    byVerdict: { untagged: 0, valid: 0, false_positive: 0 },
    byObjectType: {
      project: 0,
      host: 0,
      release: 0,
      feedback: 0,
      sandbox: 0,
      ai_route: 0,
      external: 0,
    },
  };
}

export interface LiteratureTaxonomyRepo {
  upsertCaseObjects(
    tx: Tx,
    caseId: string,
    objects: readonly ExtractedCaseObject[],
    createdAt: Date,
  ): Promise<void>;
  listObjectsForCases(
    ex: Executor,
    caseIds: readonly string[],
  ): Promise<Map<string, LiteratureCaseObjectView[]>>;
  updateCaseTaxonomy(
    tx: Tx,
    caseId: string,
    input: { businessDomain: string; intentGenre: IntentGenre; at: Date },
  ): Promise<LiteratureCaseRow | undefined>;
  countFacets(
    ex: Executor,
    filter: { scope: LiteratureProjectScope; projectId?: string | undefined },
  ): Promise<LiteratureFacetsView>;
}

export function createLiteratureTaxonomyRepo(): LiteratureTaxonomyRepo {
  return {
    async upsertCaseObjects(tx, caseId, objects, createdAt) {
      const deduped = dedupeCaseObjects(objects);
      if (deduped.length === 0) return;
      await tx
        .insert(literatureCaseObjects)
        .values(
          deduped.map((item) => ({
            caseId,
            objectType: item.objectType,
            objectId: item.objectId,
            label: item.label,
            createdAt,
          })),
        )
        .onConflictDoUpdate({
          target: [
            literatureCaseObjects.caseId,
            literatureCaseObjects.objectType,
            literatureCaseObjects.objectId,
          ],
          set: {
            label: sql`case when ${literatureCaseObjects.label} = '' and excluded.label <> '' then excluded.label else ${literatureCaseObjects.label} end`,
          },
        });
    },

    async listObjectsForCases(ex, caseIds) {
      const out = new Map<string, LiteratureCaseObjectView[]>();
      if (caseIds.length === 0) return out;
      const rows = await ex
        .select()
        .from(literatureCaseObjects)
        .where(inArray(literatureCaseObjects.caseId, [...caseIds]))
        .orderBy(
          asc(literatureCaseObjects.createdAt),
          asc(literatureCaseObjects.objectType),
          asc(literatureCaseObjects.objectId),
        );
      for (const row of rows) {
        const list = out.get(row.caseId);
        const view = toLiteratureCaseObjectView(row);
        if (list === undefined) out.set(row.caseId, [view]);
        else list.push(view);
      }
      return out;
    },

    async updateCaseTaxonomy(tx, caseId, input) {
      const rows = await tx
        .update(literatureCases)
        .set({
          businessDomain: input.businessDomain,
          intentGenre: input.intentGenre,
          taxonomyOverridden: true,
          lastActivityAt: sql`greatest(${literatureCases.lastActivityAt}, ${input.at})`,
        })
        .where(eq(literatureCases.id, caseId))
        .returning();
      return rows[0];
    },

    async countFacets(ex, filter) {
      if (filter.scope.kind === "projects" && filter.scope.projectIds.length === 0) {
        return emptyFacets();
      }
      const scopeConds = buildCaseScopeConditions(filter.scope, filter.projectId);
      const whereClause = scopeConds.length > 0 ? and(...scopeConds) : undefined;

      const [domainRows, genreRows, verdictRows, objectRows] = await Promise.all([
        ex
          .select({
            businessDomain: literatureCases.businessDomain,
            count: sql<number>`count(*)::int`,
          })
          .from(literatureCases)
          .where(whereClause)
          .groupBy(literatureCases.businessDomain),
        ex
          .select({
            intentGenre: literatureCases.intentGenre,
            count: sql<number>`count(*)::int`,
          })
          .from(literatureCases)
          .where(whereClause)
          .groupBy(literatureCases.intentGenre),
        ex
          .select({
            verdict: sql<string>`coalesce(${literatureCases.feedbackVerdict}, 'untagged')`,
            count: sql<number>`count(*)::int`,
          })
          .from(literatureCases)
          .where(whereClause)
          .groupBy(literatureCases.feedbackVerdict),
        ex
          .select({
            objectType: literatureCaseObjects.objectType,
            count: sql<number>`count(distinct ${literatureCaseObjects.caseId})::int`,
          })
          .from(literatureCaseObjects)
          .innerJoin(literatureCases, eq(literatureCaseObjects.caseId, literatureCases.id))
          .where(whereClause)
          .groupBy(literatureCaseObjects.objectType),
      ]);

      const domainCounts = new Map<string, number>();
      let totalCases = 0;
      for (const r of domainRows) {
        const c = Number(r.count);
        domainCounts.set(r.businessDomain, c);
        totalCases += c;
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
        { businessDomain: "", count: domainCounts.get("") ?? 0 },
      ];

      const byIntentGenre: IntentGenreFacets = {
        creation: 0,
        evolution: 0,
        remediation: 0,
        incident: 0,
        governance: 0,
      };
      for (const r of genreRows) {
        if (isIntentGenre(r.intentGenre)) {
          byIntentGenre[r.intentGenre] = Number(r.count);
        }
      }

      const byVerdict: VerdictFacets = { untagged: 0, valid: 0, false_positive: 0 };
      for (const r of verdictRows) {
        if (r.verdict === "untagged" || r.verdict === "valid" || r.verdict === "false_positive") {
          byVerdict[r.verdict] = Number(r.count);
        }
      }

      const byObjectType: ObjectTypeFacets = {
        project: 0,
        host: 0,
        release: 0,
        feedback: 0,
        sandbox: 0,
        ai_route: 0,
        external: 0,
      };
      for (const r of objectRows) {
        if (isCaseObjectType(r.objectType)) {
          byObjectType[r.objectType] = Number(r.count);
        }
      }

      return {
        totalCases,
        byBusinessDomain,
        byIntentGenre,
        byVerdict,
        byObjectType,
      };
    },
  };
}
