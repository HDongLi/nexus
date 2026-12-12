import {
  API_PREFIX,
  bind,
  fail,
  requireUser,
  type AnyRouteBinding,
  type AppEnv,
} from "@nexus/http-kit";
import type { Context, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { LiteratureError, isUniqueViolation, literatureErrorCodes } from "./codes.ts";
import type { AuthenticatedLiteratureToken } from "./ingest.ts";
import {
  ingestExternalEventCompatRoute,
  ingestLiteratureEventRoute,
  literatureIngestContract,
} from "./routes-ingest.ts";
import {
  createLiteratureTokenRoute,
  getLiteratureCaseRoute,
  getLiteratureCaseWhyRoute,
  getLiteratureFacetsRoute,
  listLiteratureCasesRoute,
  listLiteratureTokensRoute,
  literatureContract,
  revokeLiteratureTokenRoute,
  rotateLiteratureTokenRoute,
  tagLiteratureCaseFeedbackRoute,
  updateLiteratureCaseTaxonomyRoute,
  updateLiteratureTokenRoute,
} from "./routes.ts";
import { createLiteratureService, type LiteratureService } from "./service.ts";
import type { LiteratureCaller, LiteratureDeps } from "./shared.ts";

/**
 * 纯粹文献馆模块唯一出口（2026-12-10 T-0120，2026-12-11 T-0125 扩展三层分类与分面检索，铁律 3）。
 *
 * - ingestGuard 严格夹在 accessGuard 与 jsonBodyGuard 之间：
 *   覆盖 POST /api/v1/literature/ingest 与兼容路径 POST /api/event；
 *   先做 nx_lit_ Bearer 令牌恒时验签（失败回 401 literature_token_invalid，零读体），
 *   再经 hono/body-limit 无损限体（缺省 256 KiB，超限回 413 literature_payload_too_large）。
 */

export interface LiteratureModule {
  bindings: readonly AnyRouteBinding[];
  ingestGuard: MiddlewareHandler<AppEnv>;
  service: LiteratureService;
}

const INGEST_PATHS = new Set([`${API_PREFIX}/literature/ingest`, "/api/event"]);
const CASE_NOT_FOUND_MESSAGE = "没有这宗文献案卷";

export function createLiteratureModule(input: LiteratureDeps): LiteratureModule {
  const service = createLiteratureService(input);
  const ingestAuth = new WeakMap<object, AuthenticatedLiteratureToken>();

  const callerOf = (c: Context<AppEnv>): LiteratureCaller => ({
    ...requireUser(c),
    groupIds: c.get("groupIds") ?? [],
  });
  const actorId = (c: Context<AppEnv>): string => requireUser(c).id;
  const traceId = (c: Context<AppEnv>): string => c.get("requestId");

  const guardError = async <T>(
    c: Context<AppEnv>,
    run: () => Promise<T>,
  ): Promise<T | Response> => {
    try {
      return await run();
    } catch (err: unknown) {
      if (err instanceof LiteratureError) {
        if (err.retryAfterSeconds !== undefined) {
          c.header("Retry-After", String(err.retryAfterSeconds));
        }
        return fail(c, err.status, err.code, err.message, err.details);
      }
      throw err;
    }
  };

  const maxBodyBytes = service.tuning.maxBodyBytes;
  const limitMiddleware = bodyLimit({
    maxSize: maxBodyBytes,
    onError: (c) =>
      fail(
        c,
        413,
        literatureErrorCodes.payloadTooLarge,
        `外部入库事件请求体超过上限（最大 ${String(maxBodyBytes)} 字节）`,
        { maxBytes: maxBodyBytes },
      ),
  });

  const ingestGuard: MiddlewareHandler<AppEnv> = async (c, next) => {
    if (c.req.method.toUpperCase() !== "POST" || !INGEST_PATHS.has(c.req.path)) {
      return next();
    }
    const auth = await service.authenticateToken(c.req.header("authorization"));
    if (auth === undefined) {
      return fail(
        c,
        401,
        literatureErrorCodes.tokenInvalid,
        "外部事件入库令牌缺失、格式非法或已失效",
      );
    }
    ingestAuth.set(c, auth);
    return limitMiddleware(c, next);
  };

  const requireIngestAuth = (c: Context<AppEnv>): AuthenticatedLiteratureToken => {
    const auth = ingestAuth.get(c);
    if (auth === undefined) {
      throw new Error("外部事件入库路由缺少 literatureIngestGuard 认证上下文");
    }
    return auth;
  };

  const handleIngest = (c: Context<AppEnv> & { req: { valid(target: "json"): never } }) =>
    guardError(c, async () => {
      const auth = requireIngestAuth(c);
      const result = await service.ingest(auth, c.req.valid("json"), traceId(c));
      return c.json(result.body, result.status);
    });

  const bindings: readonly AnyRouteBinding[] = [
    bind(ingestLiteratureEventRoute, (c) => handleIngest(c as never)),
    bind(ingestExternalEventCompatRoute, (c) => handleIngest(c as never)),
    bind(getLiteratureFacetsRoute, async (c) =>
      guardError(c, async () =>
        c.json(await service.getFacets(callerOf(c), c.req.valid("query")), 200),
      ),
    ),
    bind(listLiteratureCasesRoute, async (c) =>
      guardError(c, async () =>
        c.json(await service.listCases(callerOf(c), c.req.valid("query")), 200),
      ),
    ),
    bind(getLiteratureCaseRoute, async (c) =>
      guardError(c, async () => {
        const found = await service.getCase(callerOf(c), c.req.valid("param").caseId);
        if (found === undefined) return fail(c, 404, "not_found", CASE_NOT_FOUND_MESSAGE);
        return c.json(found, 200);
      }),
    ),
    bind(getLiteratureCaseWhyRoute, async (c) =>
      guardError(c, async () => {
        const found = await service.getCaseWhy(callerOf(c), c.req.valid("param").caseId);
        if (found === undefined) return fail(c, 404, "not_found", CASE_NOT_FOUND_MESSAGE);
        return c.json(found, 200);
      }),
    ),
    bind(tagLiteratureCaseFeedbackRoute, async (c) =>
      guardError(c, async () => {
        const found = await service.tagFeedback(
          callerOf(c),
          c.req.valid("param").caseId,
          c.req.valid("json"),
          traceId(c),
        );
        if (found === undefined) return fail(c, 404, "not_found", CASE_NOT_FOUND_MESSAGE);
        return c.json(found, 200);
      }),
    ),
    bind(updateLiteratureCaseTaxonomyRoute, async (c) =>
      guardError(c, async () =>
        c.json(
          await service.updateTaxonomy(
            callerOf(c),
            c.req.valid("param").caseId,
            c.req.valid("json"),
            traceId(c),
          ),
          200,
        ),
      ),
    ),
    bind(listLiteratureTokensRoute, async (c) =>
      guardError(c, async () =>
        c.json({ tokens: await service.listTokens(c.req.valid("query").source) }, 200),
      ),
    ),
    bind(createLiteratureTokenRoute, async (c) =>
      guardError(c, async () =>
        c.json(await service.createToken(actorId(c), c.req.valid("json"), traceId(c)), 201),
      ),
    ),
    bind(updateLiteratureTokenRoute, async (c) =>
      guardError(c, async () =>
        c.json(
          {
            token: await service.updateToken(
              actorId(c),
              c.req.valid("param").tokenId,
              c.req.valid("json"),
              traceId(c),
            ),
          },
          200,
        ),
      ),
    ),
    bind(rotateLiteratureTokenRoute, async (c) =>
      guardError(c, async () =>
        c.json(
          await service.rotateToken(actorId(c), c.req.valid("param").tokenId, traceId(c)),
          200,
        ),
      ),
    ),
    bind(revokeLiteratureTokenRoute, async (c) =>
      guardError(c, async () =>
        c.json(
          await service.revokeToken(actorId(c), c.req.valid("param").tokenId, traceId(c)),
          200,
        ),
      ),
    ),
  ];

  return { bindings, ingestGuard, service };
}

export {
  LiteratureError,
  getLiteratureFacetsRoute,
  ingestExternalEventCompatRoute,
  ingestLiteratureEventRoute,
  isUniqueViolation,
  literatureContract,
  literatureErrorCodes,
  literatureIngestContract,
  updateLiteratureCaseTaxonomyRoute,
};
export { classifyCausalLayer, inferEventSeverity } from "./correlator.ts";
export {
  CASE_TAGGED,
  CASE_TAXONOMY_UPDATED,
  TELEMETRY_INGESTED,
  TOKEN_CREATED,
  TOKEN_REVOKED,
  TOKEN_ROTATED,
  TOKEN_UPDATED,
  caseTaxonomyUpdatedPayload,
  literatureEventNames,
  payloadSchemas,
} from "./events.ts";
export type {
  CaseTaggedPayload,
  CaseTaxonomyUpdatedPayload,
  LiteratureTokenChanges,
  TelemetryIngestedPayload,
} from "./events.ts";
export type { AuthenticatedLiteratureToken, IngestOutcome } from "./ingest.ts";
export { createLiteratureTaxonomyRepo, type LiteratureTaxonomyRepo } from "./repo-taxonomy.ts";
export { createLiteratureTokensRepo } from "./repo-tokens.ts";
export type {
  LiteratureTokenPatch,
  LiteratureTokenUsageUpdate,
  LiteratureTokensRepo,
} from "./repo-tokens.ts";
export { createLiteratureRepo } from "./repo.ts";
export type {
  LiteratureProjectScope,
  LiteratureRepo,
  SearchLiteratureCasesFilter,
  UpsertCaseForEntryInput,
} from "./repo.ts";
export {
  literatureCaseFeedbacks,
  literatureCaseObjects,
  literatureCases,
  literatureCursors,
  literatureEntries,
  literatureSourceTokens,
} from "./schema.ts";
export type {
  LiteratureCaseFeedbackRow,
  LiteratureCaseObjectRow,
  LiteratureCaseRow,
  LiteratureCursorRow,
  LiteratureEntryRow,
  LiteratureSourceTokenRow,
  NewLiteratureCaseFeedbackRow,
  NewLiteratureCaseObjectRow,
  NewLiteratureCaseRow,
  NewLiteratureCursorRow,
  NewLiteratureEntryRow,
  NewLiteratureSourceTokenRow,
} from "./schema.ts";
export {
  businessDomainFacetItemSchema,
  caseObjectTypeSchema,
  getLiteratureFacetsQuery,
  getLiteratureFacetsResponse,
  ingestCaseObjectSchema,
  intentGenreFacetsSchema,
  intentGenreSchema,
  literatureCaseObjectViewSchema,
  objectTypeFacetsSchema,
  toLiteratureCaseObjectView,
  updateLiteratureCaseTaxonomyRequest,
  verdictFacetsSchema,
  type BusinessDomainFacetItem,
  type GetLiteratureFacetsQuery,
  type IngestCaseObjectInput,
  type IntentGenreFacets,
  type LiteratureCaseObjectView,
  type LiteratureFacetsView,
  type ObjectTypeFacets,
  type UpdateLiteratureCaseTaxonomyInput,
  type VerdictFacets,
} from "./schemas-taxonomy.ts";
export {
  DAILY_LIMIT_MAX,
  DAILY_LIMIT_MIN,
  LITERATURE_SOURCE_PATTERN,
  RATE_LIMIT_PER_MINUTE_MAX,
  RATE_LIMIT_PER_MINUTE_MIN,
  causalLayerSchema,
  feedbackVerdictSchema,
  ingestLiteratureEventRequest,
  ingestLiteratureEventResponse,
  literatureCaseSummarySchema,
  literatureEntryViewSchema,
  literatureSeveritySchema,
  literatureTokenSchema,
  toLiteratureCaseFeedbackView,
  toLiteratureCaseSummary,
  toLiteratureEntryView,
  toLiteratureTokenView,
  updateLiteratureCaseTaxonomyResponse,
} from "./schemas.ts";
export type {
  CausalLayer,
  CreateLiteratureTokenInput,
  FeedbackVerdict,
  FeedbackVerdictFilter,
  IngestLiteratureEventInput,
  IngestLiteratureEventResponse,
  ListLiteratureCasesQuery,
  LiteratureCaseFeedbackView,
  LiteratureCaseSummary,
  LiteratureCaseWhyView,
  LiteratureEntryView,
  LiteratureSeverity,
  LiteratureTokenView,
  TagLiteratureCaseFeedbackInput,
  UpdateLiteratureCaseTaxonomyResponse,
  UpdateLiteratureTokenPatch,
} from "./schemas.ts";
export { createLiteratureService } from "./service.ts";
export type { LiteratureService } from "./service.ts";
export {
  DEFAULT_LITERATURE_TUNING,
  DEFAULT_MAX_BODY_BYTES,
  LITERATURE_CONSUMER_NAME,
} from "./shared.ts";
export type {
  LiteratureCaller,
  LiteratureDeps,
  LiteratureInspection,
  LiteratureInspectionHit,
  LiteratureInspectionResult,
  LiteratureLog,
  LiteratureTuning,
} from "./shared.ts";
export * from "./taxonomy.ts";
export {
  LITERATURE_TOKEN_DISPLAY_PREFIX_LENGTH,
  LITERATURE_TOKEN_MAX_LENGTH,
  LITERATURE_TOKEN_PREFIX,
  LITERATURE_TOKEN_RANDOM_BYTES,
  constantTimeHashEquals,
  extractLiteratureBearerToken,
  hashLiteratureToken,
  isLiteratureTokenSyntaxValid,
  issueLiteratureToken,
} from "./tokens.ts";
export type { IssuedLiteratureToken } from "./tokens.ts";
