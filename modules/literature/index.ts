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
import { LiteratureError, literatureErrorCodes } from "./codes.ts";
import type { AuthenticatedLiteratureToken } from "./ingest.ts";
import { ingestExternalEventCompatRoute, ingestLiteratureEventRoute } from "./routes-ingest.ts";
import {
  createLiteratureTokenRoute,
  getLiteratureCaseRoute,
  getLiteratureCaseWhyRoute,
  getLiteratureFacetsRoute,
  listLiteratureCasesRoute,
  listLiteratureTokensRoute,
  revokeLiteratureTokenRoute,
  rotateLiteratureTokenRoute,
  tagLiteratureCaseFeedbackRoute,
  updateLiteratureCaseTaxonomyRoute,
  updateLiteratureTokenRoute,
} from "./routes.ts";
import { createLiteratureService, type LiteratureService } from "./service.ts";
import type { LiteratureCaller, LiteratureDeps } from "./shared.ts";

/**
 * 纯粹文献馆模块唯一出口（2026-12-10 T-0120，2026-12-11 T-0125，2026-12-12 T-0136 拆出 exports.ts，铁律 3 & 8）。
 * ingestGuard 严格夹在 accessGuard 与 jsonBodyGuard 之间：先恒时验签 nx_lit_ Bearer（失败 401 零读体），再做 256 KiB 限体。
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
        if (err.retryAfterSeconds !== undefined)
          c.header("Retry-After", String(err.retryAfterSeconds));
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
    if (c.req.method.toUpperCase() !== "POST" || !INGEST_PATHS.has(c.req.path)) return next();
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

  const handleIngest = (c: Context<AppEnv> & { req: { valid(target: "json"): never } }) =>
    guardError(c, async () => {
      const auth = ingestAuth.get(c);
      if (auth === undefined)
        throw new Error("外部事件入库路由缺少 literatureIngestGuard 认证上下文");
      const result = await service.ingest(auth, c.req.valid("json"), traceId(c));
      return c.json(result.body, result.status);
    });

  const bindings: readonly AnyRouteBinding[] = [
    bind(ingestLiteratureEventRoute, (c) => handleIngest(c as never)),
    bind(ingestExternalEventCompatRoute, (c) => handleIngest(c as never)),
    bind(getLiteratureFacetsRoute, (c) =>
      guardError(c, async () =>
        c.json(await service.getFacets(callerOf(c), c.req.valid("query")), 200),
      ),
    ),
    bind(listLiteratureCasesRoute, (c) =>
      guardError(c, async () =>
        c.json(await service.listCases(callerOf(c), c.req.valid("query")), 200),
      ),
    ),
    bind(getLiteratureCaseRoute, (c) =>
      guardError(c, async () => {
        const found = await service.getCase(callerOf(c), c.req.valid("param").caseId);
        return found === undefined
          ? fail(c, 404, "not_found", CASE_NOT_FOUND_MESSAGE)
          : c.json(found, 200);
      }),
    ),
    bind(getLiteratureCaseWhyRoute, (c) =>
      guardError(c, async () => {
        const found = await service.getCaseWhy(callerOf(c), c.req.valid("param").caseId);
        return found === undefined
          ? fail(c, 404, "not_found", CASE_NOT_FOUND_MESSAGE)
          : c.json(found, 200);
      }),
    ),
    bind(tagLiteratureCaseFeedbackRoute, (c) =>
      guardError(c, async () => {
        const found = await service.tagFeedback(
          callerOf(c),
          c.req.valid("param").caseId,
          c.req.valid("json"),
          traceId(c),
        );
        return found === undefined
          ? fail(c, 404, "not_found", CASE_NOT_FOUND_MESSAGE)
          : c.json(found, 200);
      }),
    ),
    bind(updateLiteratureCaseTaxonomyRoute, (c) =>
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
    bind(listLiteratureTokensRoute, (c) =>
      guardError(c, async () =>
        c.json({ tokens: await service.listTokens(c.req.valid("query").source) }, 200),
      ),
    ),
    bind(createLiteratureTokenRoute, (c) =>
      guardError(c, async () =>
        c.json(await service.createToken(actorId(c), c.req.valid("json"), traceId(c)), 201),
      ),
    ),
    bind(updateLiteratureTokenRoute, (c) =>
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
    bind(rotateLiteratureTokenRoute, (c) =>
      guardError(c, async () =>
        c.json(
          await service.rotateToken(actorId(c), c.req.valid("param").tokenId, traceId(c)),
          200,
        ),
      ),
    ),
    bind(revokeLiteratureTokenRoute, (c) =>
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

export * from "./exports.ts";
