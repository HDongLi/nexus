import { bind, fail, requireUser, type AnyRouteBinding, type AppEnv } from "@nexus/http-kit";
import type { Context, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AuthenticatedGatewayApp } from "./apps.ts";
import { AiGatewayError, aiGatewayErrorCodes } from "./codes.ts";
import {
  aiGatewayRelayContract,
  getAiGatewayCapabilitiesRoute,
  relayAiGatewayChatCompletionsRoute,
  relayAiGatewayCompletionsRoute,
  relayAiGatewayEmbeddingsRoute,
  relayAiGatewayModelsRoute,
  relayAiGatewayResponsesRoute,
} from "./routes-relay.ts";
import {
  aiGatewayContract,
  createAiGatewayAppRoute,
  createAiGatewayProviderRoute,
  deleteAiGatewayProviderRoute,
  deleteAiGatewayRouteRoute,
  discoverAiGatewayProviderModelsRoute,
  getAiGatewayConfigRoute,
  getAiGatewayHealthRoute,
  getAiGatewayUsageRoute,
  listAiGatewayAppsRoute,
  listAiGatewayProvidersRoute,
  listAiGatewayRoutesRoute,
  listAiGatewayUsageRecordsRoute,
  probeAiGatewayRouteRoute,
  revokeAiGatewayAppRoute,
  rotateAiGatewayAppTokenRoute,
  updateAiGatewayAppRoute,
  updateAiGatewayConfigRoute,
  updateAiGatewayProviderRoute,
  upsertAiGatewayRouteRoute,
} from "./routes.ts";
import { createAiGatewayService, type AiGatewayService } from "./service.ts";
import type { AiGatewayDeps } from "./shared.ts";

/**
 * AI 网关模块唯一出口（铁律 3；设计 P5「文件拆分」「请求中间件挂载顺序」，2026-12-06）。
 *
 * - relayGuard 挂在 accessGuard 与 jsonBodyGuard 之间：先验 Bearer 应用令牌（失败回 401、零正文读取），
 *   再对 POST 中继经 hono/body-limit 做无损请求体上限保护（超限回 413、不破坏后续 c.req.json()），
 *   并将认证结果与原始 AbortSignal 写入以单请求 Context 实例 `c` 为键的私有 WeakMap（不受 bodyLimit 重建
 *   c.req.raw 影响，同时不向 @nexus/http-kit 耦合任何业务字段）。
 */

export interface AiGatewayModule {
  bindings: readonly AnyRouteBinding[];
  relayGuard: MiddlewareHandler<AppEnv>;
  service: AiGatewayService;
}

interface RelayRequestAuth {
  app: AuthenticatedGatewayApp;
  signal: AbortSignal;
}

export function createAiGatewayModule(input: AiGatewayDeps): AiGatewayModule {
  const service = createAiGatewayService(input);
  // 以 Hono 单请求 Context 实例为键，避免分块传输经过 bodyLimit 重建 c.req.raw 时丢失上下文。
  const relayAuth = new WeakMap<object, RelayRequestAuth>();

  const actorId = (c: Context<AppEnv>): string => requireUser(c).id;
  const traceId = (c: Context<AppEnv>): string => c.get("requestId");

  const guardError = async <T>(
    c: Context<AppEnv>,
    run: () => Promise<T>,
  ): Promise<T | Response> => {
    try {
      return await run();
    } catch (err: unknown) {
      if (err instanceof AiGatewayError) {
        return fail(c, err.status, err.code, err.message, err.details);
      }
      throw err;
    }
  };

  const maxBodyBytes = service.limits.maxBodyBytes;
  const limitMiddleware = bodyLimit({
    maxSize: maxBodyBytes,
    onError: (c) =>
      fail(
        c,
        413,
        aiGatewayErrorCodes.payloadTooLarge,
        `中继请求体超过上限（最大 ${String(Math.max(1, Math.round(maxBodyBytes / (1024 * 1024))))} MiB）`,
      ),
  });

  const relayGuard: MiddlewareHandler<AppEnv> = async (c, next) => {
    const app = await service.authenticateApp(c.req.header("authorization"));
    if (app === undefined) {
      return fail(c, 401, aiGatewayErrorCodes.tokenInvalid, "应用令牌缺失或无效");
    }
    relayAuth.set(c, { app, signal: c.req.raw.signal });
    if (c.req.method.toUpperCase() === "POST") {
      return limitMiddleware(c, next);
    }
    return next();
  };

  const requireRelayAuth = (c: Context<AppEnv>): RelayRequestAuth => {
    const auth = relayAuth.get(c);
    if (auth === undefined) {
      throw new Error("中继路由缺少 aiGatewayRelayGuard 认证上下文");
    }
    return auth;
  };

  const bindings: readonly AnyRouteBinding[] = [
    bind(getAiGatewayConfigRoute, async (c) =>
      guardError(c, async () => c.json({ config: await service.getConfig() }, 200)),
    ),
    bind(updateAiGatewayConfigRoute, async (c) =>
      guardError(c, async () =>
        c.json(
          { config: await service.updateConfig(actorId(c), c.req.valid("json"), traceId(c)) },
          200,
        ),
      ),
    ),
    bind(listAiGatewayProvidersRoute, async (c) =>
      guardError(c, async () => c.json({ providers: await service.listProviders() }, 200)),
    ),
    bind(createAiGatewayProviderRoute, async (c) =>
      guardError(c, async () =>
        c.json(
          { provider: await service.createProvider(actorId(c), c.req.valid("json"), traceId(c)) },
          201,
        ),
      ),
    ),
    bind(discoverAiGatewayProviderModelsRoute, async (c) =>
      guardError(c, async () =>
        c.json(await service.discoverModels(c.req.valid("json"), c.req.raw.signal), 200),
      ),
    ),
    bind(updateAiGatewayProviderRoute, async (c) =>
      guardError(c, async () =>
        c.json(
          {
            provider: await service.updateProvider(
              actorId(c),
              c.req.valid("param").providerId,
              c.req.valid("json"),
              traceId(c),
            ),
          },
          200,
        ),
      ),
    ),
    bind(deleteAiGatewayProviderRoute, async (c) =>
      guardError(c, async () =>
        c.json(
          await service.deleteProvider(actorId(c), c.req.valid("param").providerId, traceId(c)),
          200,
        ),
      ),
    ),
    bind(listAiGatewayRoutesRoute, async (c) =>
      guardError(c, async () => c.json(await service.listRoutes(), 200)),
    ),
    bind(probeAiGatewayRouteRoute, async (c) =>
      guardError(c, async () =>
        c.json(await service.probeRoute(c.req.valid("json"), traceId(c), c.req.raw.signal), 200),
      ),
    ),
    bind(upsertAiGatewayRouteRoute, async (c) =>
      guardError(c, async () =>
        c.json(
          {
            route: await service.upsertRoute(
              actorId(c),
              c.req.valid("param").capability,
              c.req.valid("json"),
              traceId(c),
            ),
          },
          200,
        ),
      ),
    ),
    bind(deleteAiGatewayRouteRoute, async (c) =>
      guardError(c, async () =>
        c.json(
          await service.deleteRoute(actorId(c), c.req.valid("param").capability, traceId(c)),
          200,
        ),
      ),
    ),
    bind(listAiGatewayAppsRoute, async (c) =>
      guardError(c, async () => c.json({ apps: await service.listApps() }, 200)),
    ),
    bind(createAiGatewayAppRoute, async (c) =>
      guardError(c, async () =>
        c.json(await service.createApp(actorId(c), c.req.valid("json"), traceId(c)), 201),
      ),
    ),
    bind(updateAiGatewayAppRoute, async (c) =>
      guardError(c, async () =>
        c.json(
          {
            app: await service.updateApp(
              actorId(c),
              c.req.valid("param").appId,
              c.req.valid("json"),
              traceId(c),
            ),
          },
          200,
        ),
      ),
    ),
    bind(rotateAiGatewayAppTokenRoute, async (c) =>
      guardError(c, async () =>
        c.json(
          await service.rotateAppToken(actorId(c), c.req.valid("param").appId, traceId(c)),
          200,
        ),
      ),
    ),
    bind(revokeAiGatewayAppRoute, async (c) =>
      guardError(c, async () =>
        c.json(await service.revokeApp(actorId(c), c.req.valid("param").appId, traceId(c)), 200),
      ),
    ),
    bind(getAiGatewayUsageRoute, async (c) =>
      guardError(c, async () => c.json(await service.getUsage(c.req.valid("query")), 200)),
    ),
    bind(listAiGatewayUsageRecordsRoute, async (c) =>
      guardError(c, async () => c.json(await service.listUsageRecords(c.req.valid("query")), 200)),
    ),
    bind(getAiGatewayHealthRoute, async (c) => c.json({ health: service.health() }, 200)),

    // 应用侧 6 条路由
    bind(getAiGatewayCapabilitiesRoute, async (c) => {
      const { app } = requireRelayAuth(c);
      return c.json(service.getCapabilities(app), 200);
    }),
    bind(relayAiGatewayModelsRoute, async (c) =>
      guardError(c, async () => {
        const { app, signal } = requireRelayAuth(c);
        return service.relayModels(app, traceId(c), signal);
      }),
    ),
    bind(relayAiGatewayChatCompletionsRoute, async (c) =>
      guardError(c, async () => {
        const { app, signal } = requireRelayAuth(c);
        return service.relayPost(app, "/chat/completions", c.req.valid("json"), traceId(c), signal);
      }),
    ),
    bind(relayAiGatewayEmbeddingsRoute, async (c) =>
      guardError(c, async () => {
        const { app, signal } = requireRelayAuth(c);
        return service.relayPost(app, "/embeddings", c.req.valid("json"), traceId(c), signal);
      }),
    ),
    bind(relayAiGatewayCompletionsRoute, async (c) =>
      guardError(c, async () => {
        const { app, signal } = requireRelayAuth(c);
        return service.relayPost(app, "/completions", c.req.valid("json"), traceId(c), signal);
      }),
    ),
    bind(relayAiGatewayResponsesRoute, async (c) =>
      guardError(c, async () => {
        const { app, signal } = requireRelayAuth(c);
        return service.relayPost(app, "/responses", c.req.valid("json"), traceId(c), signal);
      }),
    ),
  ];

  return { bindings, relayGuard, service };
}

export { aiGatewayContract, aiGatewayRelayContract };
export { AiGatewayError, aiGatewayErrorCodes } from "./codes.ts";
export type { AiGatewayErrorCode } from "./codes.ts";
export {
  AI_GATEWAY_EVENT_NAMES,
  APP_CREATED,
  APP_REVOKED,
  APP_TOKEN_ROTATED,
  APP_UPDATED,
  CONFIG_UPDATED,
  HEALTH_CHANGED,
  PROVIDER_CREATED,
  PROVIDER_DELETED,
  PROVIDER_UPDATED,
  RELAY_COMPLETED,
  ROUTE_DELETED,
  ROUTE_UPSERTED,
  parseEventPayload,
  payloadSchemas,
} from "./events.ts";
export type { AiGatewayEventName, OverallHealthStatus, UsageSource } from "./events.ts";
export { OutboundError, openUpstream, requestJson } from "./outbound.ts";
export type { JsonReply, JsonRequest, OutboundErrorKind } from "./outbound.ts";
export { createAiGatewayRepo } from "./repo.ts";
export type { AiGatewayRepo } from "./repo.ts";
export { createAiGatewayUsageRepo } from "./repo-usage.ts";
export type { AiGatewayUsageRepo } from "./repo-usage.ts";
export {
  aiGatewayApps,
  aiGatewayConfig,
  aiGatewayProviders,
  aiGatewayRoutes,
  aiGatewayUsageRecords,
} from "./schema.ts";
export { DEFAULT_CONFIG } from "./rules.ts";
export type { EnvLookup } from "./rules.ts";
export { DEFAULT_LIMITS, DEFAULT_TUNING } from "./shared.ts";
export type { AiGatewayDeps, AiGatewayLimits, AiGatewayLog, AiGatewayTuning } from "./shared.ts";
export type { AiGatewayService } from "./service.ts";
export { startFakeUpstream } from "./testing/fake-upstream.ts";
export type {
  FakeStreamHandle,
  FakeUpstream,
  FakeUpstreamMode,
  FakeUpstreamOptions,
  FakeUpstreamRequest,
} from "./testing/fake-upstream.ts";
