import { LiteratureError } from "./codes.ts";
import { createLiteratureConsumer } from "./consumer.ts";
import {
  ingestExternalEvent,
  type AuthenticatedLiteratureToken,
  type IngestOutcome,
} from "./ingest.ts";
import type { LiteratureProjectScope } from "./repo.ts";
import type {
  GetLiteratureFacetsQuery,
  LiteratureFacetsView,
  UpdateLiteratureCaseTaxonomyInput,
} from "./schemas-taxonomy.ts";
import {
  toLiteratureCaseFeedbackView,
  toLiteratureCaseSummary,
  toLiteratureEntryView,
  type CreateLiteratureTokenInput,
  type IngestLiteratureEventInput,
  type ListLiteratureCasesQuery,
  type LiteratureCaseFeedbackView,
  type LiteratureCaseSummary,
  type LiteratureCaseWhyView,
  type LiteratureEntryView,
  type LiteratureTokenView,
  type TagLiteratureCaseFeedbackInput,
  type UpdateLiteratureTokenPatch,
} from "./schemas.ts";
import {
  createLiteratureContext,
  resolveLiteratureDeps,
  type LiteratureCaller,
  type LiteratureDeps,
  type LiteratureTuning,
} from "./shared.ts";
import { calibrateCaseTaxonomy, getCaseFacets } from "./taxonomy-admin.ts";
import {
  authenticateLiteratureBearerToken,
  createLiteratureToken,
  listLiteratureTokens,
  revokeLiteratureToken,
  rotateLiteratureToken,
  updateLiteratureToken,
} from "./token-admin.ts";
import { buildCaseWhyView, isCaseVisibleToCaller, tagCaseFeedback } from "./why.ts";

/**
 * 纯粹文献馆服务门面（2026-12-10 T-0120，2026-12-11 T-0125 扩展分面与分类校准，铁律 8：service.ts <= 300 行）。
 * 严守纯粹历史档案馆与因果检索库定位：零规则引擎、零 AI 调用、零向外部派单副作用。
 */

export interface LiteratureService {
  readonly tuning: LiteratureTuning;
  authenticateToken(
    authorization: string | undefined,
  ): Promise<AuthenticatedLiteratureToken | undefined>;
  ingest(
    auth: AuthenticatedLiteratureToken,
    input: IngestLiteratureEventInput,
    traceId: string | undefined,
  ): Promise<IngestOutcome>;
  getFacets(
    caller: LiteratureCaller,
    query: GetLiteratureFacetsQuery,
  ): Promise<LiteratureFacetsView>;
  listCases(
    caller: LiteratureCaller,
    query: ListLiteratureCasesQuery,
  ): Promise<{ cases: LiteratureCaseSummary[]; hasMore: boolean }>;
  getCase(
    caller: LiteratureCaller,
    caseId: string,
  ): Promise<
    | {
        case: LiteratureCaseSummary;
        entries: LiteratureEntryView[];
        feedbacks: LiteratureCaseFeedbackView[];
      }
    | undefined
  >;
  getCaseWhy(caller: LiteratureCaller, caseId: string): Promise<LiteratureCaseWhyView | undefined>;
  tagFeedback(
    caller: LiteratureCaller,
    caseId: string,
    input: TagLiteratureCaseFeedbackInput,
    traceId: string | undefined,
  ): Promise<{ case: LiteratureCaseSummary; feedback: LiteratureCaseFeedbackView } | undefined>;
  updateTaxonomy(
    caller: LiteratureCaller,
    caseId: string,
    input: UpdateLiteratureCaseTaxonomyInput,
    traceId: string | undefined,
  ): Promise<{ case: LiteratureCaseSummary }>;
  listTokens(source?: string): Promise<LiteratureTokenView[]>;
  createToken(
    actorId: string,
    input: CreateLiteratureTokenInput,
    traceId: string | undefined,
  ): Promise<{ token: LiteratureTokenView; secret: string }>;
  updateToken(
    actorId: string,
    tokenId: string,
    patch: UpdateLiteratureTokenPatch,
    traceId: string | undefined,
  ): Promise<LiteratureTokenView>;
  rotateToken(
    actorId: string,
    tokenId: string,
    traceId: string | undefined,
  ): Promise<{ token: LiteratureTokenView; secret: string }>;
  revokeToken(actorId: string, tokenId: string, traceId: string | undefined): Promise<{ ok: true }>;
  syncNow(): Promise<void>;
  start(): Promise<void>;
  whenIdle(): Promise<void>;
  shutdown(): Promise<void>;
}

export function createLiteratureService(input: LiteratureDeps): LiteratureService {
  const deps = resolveLiteratureDeps(input);
  const ctx = createLiteratureContext(deps);
  const consumer = createLiteratureConsumer(ctx);
  let started = false;
  let stopping = false;

  async function resolveScope(
    caller: LiteratureCaller,
    projectId: string | undefined,
  ): Promise<LiteratureProjectScope> {
    if (caller.isAdmin) return { kind: "all" };
    if (projectId !== undefined && !(await deps.canEditProject(caller, projectId))) {
      throw new LiteratureError(404, "not_found", "没有这个工程");
    }
    const projectIds = await deps.listEditableProjectIds(caller);
    return { kind: "projects", projectIds };
  }

  return {
    tuning: deps.tuning,

    authenticateToken: (authorization) => authenticateLiteratureBearerToken(ctx, authorization),

    ingest: (auth, body, traceId) => ingestExternalEvent(ctx, auth, body, traceId),

    async getFacets(caller, query) {
      await consumer.catchUp();
      const scope = await resolveScope(caller, query.projectId);
      return getCaseFacets(ctx, scope, query.projectId);
    },

    async listCases(caller, query) {
      await consumer.catchUp();
      const scope = await resolveScope(caller, query.projectId);
      const result = await deps.repo.searchCases(deps.db, {
        scope,
        q: query.q,
        projectId: query.projectId,
        source: query.source,
        severity: query.severity,
        feedbackVerdict: query.feedbackVerdict,
        businessDomain: query.businessDomain,
        intentGenre: query.intentGenre,
        objectType: query.objectType,
        objectId: query.objectId,
        objectUri: query.objectUri,
        ...(query.from === undefined ? {} : { from: new Date(query.from) }),
        ...(query.to === undefined ? {} : { to: new Date(query.to) }),
        ...(query.before === undefined ? {} : { before: new Date(query.before) }),
        limit: query.limit ?? 50,
      });
      const objectsByCase = await deps.taxonomyRepo.listObjectsForCases(
        deps.db,
        result.cases.map((c) => c.id),
      );
      return {
        cases: result.cases.map((row) =>
          toLiteratureCaseSummary(row, objectsByCase.get(row.id) ?? []),
        ),
        hasMore: result.hasMore,
      };
    },

    async getCase(caller, caseId) {
      await consumer.catchUp();
      const caseRow = await deps.repo.findCaseById(deps.db, caseId);
      if (caseRow === undefined) return undefined;
      if (!(await isCaseVisibleToCaller(ctx, caller, caseRow))) return undefined;
      const [entries, feedbacks, objectsByCase] = await Promise.all([
        deps.repo.listEntriesForCase(deps.db, caseRow.id),
        deps.repo.listFeedbacksForCase(deps.db, caseRow.id),
        deps.taxonomyRepo.listObjectsForCases(deps.db, [caseRow.id]),
      ]);
      return {
        case: toLiteratureCaseSummary(caseRow, objectsByCase.get(caseRow.id) ?? []),
        entries: entries.map(toLiteratureEntryView),
        feedbacks: feedbacks.map(toLiteratureCaseFeedbackView),
      };
    },

    async getCaseWhy(caller, caseId) {
      await consumer.catchUp();
      const caseRow = await deps.repo.findCaseById(deps.db, caseId);
      if (caseRow === undefined) return undefined;
      if (!(await isCaseVisibleToCaller(ctx, caller, caseRow))) return undefined;
      const [entries, objectsByCase] = await Promise.all([
        deps.repo.listEntriesForCase(deps.db, caseRow.id),
        deps.taxonomyRepo.listObjectsForCases(deps.db, [caseRow.id]),
      ]);
      return buildCaseWhyView(caseRow, entries, objectsByCase.get(caseRow.id) ?? []);
    },

    async tagFeedback(caller, caseId, body, traceId) {
      await consumer.catchUp();
      return tagCaseFeedback(ctx, caller, caseId, body, traceId);
    },

    async updateTaxonomy(caller, caseId, body, traceId) {
      await consumer.catchUp();
      return calibrateCaseTaxonomy(ctx, caller, caseId, body, traceId);
    },

    listTokens: (source) => listLiteratureTokens(ctx, source),

    createToken: (actorId, body, traceId) => createLiteratureToken(ctx, actorId, body, traceId),

    updateToken: (actorId, tokenId, patch, traceId) =>
      updateLiteratureToken(ctx, actorId, tokenId, patch, traceId),

    rotateToken: (actorId, tokenId, traceId) =>
      rotateLiteratureToken(ctx, actorId, tokenId, traceId),

    revokeToken: (actorId, tokenId, traceId) =>
      revokeLiteratureToken(ctx, actorId, tokenId, traceId),

    async syncNow() {
      await consumer.catchUp();
    },

    async start() {
      if (started || stopping) return;
      started = true;
      await consumer.catchUp();
      consumer.start();
    },

    async whenIdle() {
      await consumer.whenIdle();
    },

    async shutdown() {
      if (stopping) return;
      stopping = true;
      await consumer.shutdown();
    },
  };
}
