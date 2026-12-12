import type { Executor, Tx } from "@nexus/db";
import { formatOntologyUri } from "@nexus/ontology";
import { and, asc, eq, gte, inArray, isNull, lt, lte, or, sql, type SQL } from "drizzle-orm";
import { emptyLiteraturePhaseMatrix } from "./phase-matrix.ts";
import { countPhaseAndDomainFacets } from "./repo-phase.ts";
import {
  literatureCaseObjects,
  literatureCases,
  literatureEntries,
  type LiteratureCaseRow,
} from "./schema.ts";
import {
  toLiteratureCaseObjectView,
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
 * 文献馆三层分类、OCEL × 企业本体十类锚点对象与实时分面计数 SQL 仓储
 * （2026-12-11 T-0125，2026-12-12 T-0136 扩展多业务域数组、nx:// 对象穿透与 5×5 相变矩阵，铁律 4）。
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
  objectUri?: string | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
  before?: Date | undefined;
  limit: number;
}

export function escapeLike(raw: string): string {
  return raw.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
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
        ? and(
            eq(literatureCases.businessDomain, ""),
            sql`jsonb_array_length(${literatureCases.businessDomains}) = 0`,
          )!
        : or(
            eq(literatureCases.businessDomain, domainFilter),
            sql`${literatureCases.businessDomains} @> jsonb_build_array(${domainFilter}::text)`,
          )!,
    );
  }
  if (filter.intentGenre !== undefined) {
    conds.push(eq(literatureCases.intentGenre, filter.intentGenre));
  }

  const trimmedObjectUri = filter.objectUri?.trim();
  if (trimmedObjectUri !== undefined && trimmedObjectUri !== "") {
    conds.push(
      sql`exists (select 1 from ${literatureCaseObjects} o where o.case_id = ${literatureCases.id} and o.object_uri = ${trimmedObjectUri})`,
    );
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
        sql`${literatureCases.businessDomains}::text ilike ${pat} escape '\\'`,
        sql`exists (select 1 from ${literatureEntries} e where e.case_id = ${literatureCases.id} and (e.title ilike ${pat} escape '\\' or e.summary ilike ${pat} escape '\\' or e.event_type ilike ${pat} escape '\\'))`,
        sql`exists (select 1 from ${literatureCaseObjects} o where o.case_id = ${literatureCases.id} and (o.object_id ilike ${pat} escape '\\' or o.object_uri ilike ${pat} escape '\\' or o.label ilike ${pat} escape '\\'))`,
      )!,
    );
  }
  return conds;
}

function emptyObjectTypeFacets(): ObjectTypeFacets {
  return {
    project: 0,
    host: 0,
    release: 0,
    feedback: 0,
    sandbox: 0,
    ai_route: 0,
    mcp_server: 0,
    skill: 0,
    agent_role: 0,
    external: 0,
  };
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
    byObjectType: emptyObjectTypeFacets(),
    phaseMatrix: emptyLiteraturePhaseMatrix(),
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
    input: {
      businessDomain: string;
      businessDomains: readonly string[];
      intentGenre: IntentGenre;
      at: Date;
    },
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
            objectUri: formatOntologyUri(item.objectType, item.objectId),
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
            objectUri: sql`excluded.object_uri`,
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
      // 2026-12-12 T-0136：人工校准仅更新主/多业务域与当前 intentGenre 并置校准锁，永远不覆写 originIntent
      const rows = await tx
        .update(literatureCases)
        .set({
          businessDomain: input.businessDomain,
          businessDomains: [...input.businessDomains],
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

      const [phaseAndDomain, genreRows, verdictRows, objectRows] = await Promise.all([
        countPhaseAndDomainFacets(ex, whereClause),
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

      const byObjectType = emptyObjectTypeFacets();
      for (const r of objectRows) {
        if (isCaseObjectType(r.objectType)) {
          byObjectType[r.objectType] = Number(r.count);
        }
      }

      return {
        totalCases: phaseAndDomain.totalCases,
        byBusinessDomain: phaseAndDomain.byBusinessDomain,
        byIntentGenre,
        byVerdict,
        byObjectType,
        phaseMatrix: phaseAndDomain.phaseMatrix,
      };
    },
  };
}
