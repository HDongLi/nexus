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
import { AppTasksError, appTasksErrorCodes } from "./codes.ts";
import { appTasksSubmitContract, submitAppTaskRoute } from "./routes-submit.ts";
import {
  appTasksContract,
  createAppTaskTokenRoute,
  listAppTaskTokensRoute,
  revokeAppTaskTokenRoute,
  rotateAppTaskTokenRoute,
  updateAppTaskTokenRoute,
} from "./routes.ts";
import {
  createAppTasksService,
  type AppTasksService,
  type AuthenticatedAppTaskToken,
} from "./service.ts";
import { createAppTasksContext, resolveAppTasksDeps, type AppTasksDeps } from "./shared.ts";

/**
 * 托管应用任务投递模块唯一出口（铁律 3；设计 P4，2026-12-07）。
 *
 * - submitGuard 挂在 accessGuard 与 jsonBodyGuard 之间：先验 Bearer 令牌（失败回 401、零正文读取），
 *   再经 hono/body-limit 无损限体（超限回 413、不破坏后续 c.req.json()），
 *   并将认证结果写入以单请求 Context 实例 c 为键的私有 WeakMap。
 */

export interface AppTasksModule {
  bindings: readonly AnyRouteBinding[];
  submitGuard: MiddlewareHandler<AppEnv>;
  service: AppTasksService;
}

const SUBMIT_PATH = `${API_PREFIX}/app-tasks`;

export function createAppTasksModule(input: AppTasksDeps): AppTasksModule {
  const resolved = resolveAppTasksDeps(input);
  const ctx = createAppTasksContext(resolved);
  const service = createAppTasksService(ctx);
  // 以 Hono 单请求 Context 实例为键，避免分块传输经 bodyLimit 重建 c.req.raw 时丢失认证上下文。
  const submitAuth = new WeakMap<object, AuthenticatedAppTaskToken>();

  const actorId = (c: Context<AppEnv>): string => requireUser(c).id;
  const traceId = (c: Context<AppEnv>): string => c.get("requestId");

  const guardError = async <T>(
    c: Context<AppEnv>,
    run: () => Promise<T>,
  ): Promise<T | Response> => {
    try {
      return await run();
    } catch (err: unknown) {
      if (err instanceof AppTasksError) {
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
        appTasksErrorCodes.payloadTooLarge,
        `投递请求体超过上限（最大 ${String(maxBodyBytes)} 字节）`,
        { maxBytes: maxBodyBytes },
      ),
  });

  const submitGuard: MiddlewareHandler<AppEnv> = async (c, next) => {
    if (c.req.method.toUpperCase() !== "POST" || c.req.path !== SUBMIT_PATH) {
      return next();
    }
    const auth = await service.authenticateToken(c.req.header("authorization"));
    if (auth === undefined) {
      return fail(c, 401, appTasksErrorCodes.tokenInvalid, "应用投递令牌缺失或无效");
    }
    submitAuth.set(c, auth);
    return limitMiddleware(c, next);
  };

  const requireSubmitAuth = (c: Context<AppEnv>): AuthenticatedAppTaskToken => {
    const auth = submitAuth.get(c);
    if (auth === undefined) {
      throw new Error("投递路由缺少 appTasksSubmitGuard 认证上下文");
    }
    return auth;
  };

  const bindings: readonly AnyRouteBinding[] = [
    bind(listAppTaskTokensRoute, async (c) =>
      guardError(c, async () =>
        c.json({ tokens: await service.listTokens(c.req.valid("query").projectId) }, 200),
      ),
    ),
    bind(createAppTaskTokenRoute, async (c) =>
      guardError(c, async () =>
        c.json(await service.createToken(actorId(c), c.req.valid("json"), traceId(c)), 201),
      ),
    ),
    bind(updateAppTaskTokenRoute, async (c) =>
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
    bind(rotateAppTaskTokenRoute, async (c) =>
      guardError(c, async () =>
        c.json(
          await service.rotateToken(actorId(c), c.req.valid("param").tokenId, traceId(c)),
          200,
        ),
      ),
    ),
    bind(revokeAppTaskTokenRoute, async (c) =>
      guardError(c, async () =>
        c.json(
          await service.revokeToken(actorId(c), c.req.valid("param").tokenId, traceId(c)),
          200,
        ),
      ),
    ),
    bind(submitAppTaskRoute, async (c) =>
      guardError(c, async () => {
        const auth = requireSubmitAuth(c);
        const result = await service.submitTask(auth, c.req.valid("json"), traceId(c));
        return c.json(result.body, result.status);
      }),
    ),
  ];

  return { bindings, submitGuard, service };
}

export { appTasksContract, appTasksSubmitContract };
export { AppTasksError, appTasksErrorCodes } from "./codes.ts";
export type { AppTasksErrorCode, AppTasksErrorStatus } from "./codes.ts";
export {
  APP_TASKS_EVENT_NAMES,
  TASK_SUBMITTED,
  TOKEN_CREATED,
  TOKEN_REVOKED,
  TOKEN_ROTATED,
  TOKEN_UPDATED,
  parseEventPayload,
  payloadSchemas,
  tokenChangesSchema,
} from "./events.ts";
export type { AppTasksEventName, TokenChanges } from "./events.ts";
export {
  secondsUntilNextUtcDay,
  secondsUntilNextUtcMinute,
  tokenChangesOf,
  usedTodayOf,
  utcDayOf,
  utcMinuteOf,
} from "./limits.ts";
export { createAppTasksRepo } from "./repo.ts";
export type { AppTaskTokenPatch, AppTasksRepo, TokenUsageUpdate } from "./repo.ts";
export { appTaskTokens } from "./schema.ts";
export type { AppTaskTokenRow, NewAppTaskTokenRow } from "./schema.ts";
export {
  DAILY_LIMIT_MAX,
  DAILY_LIMIT_MIN,
  DEFAULT_DAILY_LIMIT,
  DEFAULT_RATE_LIMIT_PER_MINUTE,
  RATE_LIMIT_PER_MINUTE_MAX,
  RATE_LIMIT_PER_MINUTE_MIN,
  TOKEN_NAME_MAX_CODEPOINTS,
  appTaskReceiptSchema,
  appTaskTokenSchema,
  codepointLength,
  createAppTaskTokenRequest,
  hasControlChar,
  issuedAppTaskTokenResponse,
  listAppTaskTokensQuery,
  listAppTaskTokensResponse,
  singleAppTaskTokenResponse,
  submitAppTaskRequest,
  submitAppTaskResponse,
  tokenNameSchema,
  updateAppTaskTokenRequest,
} from "./schemas.ts";
export type {
  AppTaskReceiptShape,
  AppTaskTokenShape,
  CreateAppTaskTokenInput,
  SubmitAppTaskInput,
  SubmitAppTaskResponseShape,
  UpdateAppTaskTokenPatch,
} from "./schemas.ts";
export { toAppTaskToken, toReceipt } from "./service.ts";
export type { AppTasksService, AuthenticatedAppTaskToken, SubmitAppTaskResult } from "./service.ts";
export { DEFAULT_MAX_BODY_BYTES, DEFAULT_TUNING } from "./shared.ts";
export type {
  AppTasksDeps,
  AppTasksLog,
  AppTasksQueuePort,
  AppTasksTuning,
  ProjectExists,
} from "./shared.ts";
export {
  APP_TASK_TOKEN_DISPLAY_PREFIX_LENGTH,
  APP_TASK_TOKEN_MAX_LENGTH,
  APP_TASK_TOKEN_PREFIX,
  APP_TASK_TOKEN_RANDOM_BYTES,
  appTaskSource,
  constantTimeHashEquals,
  extractBearerToken,
  hashAppTaskToken,
  isTokenSyntaxValid,
  issueAppTaskToken,
} from "./tokens.ts";
export type { IssuedAppTaskToken } from "./tokens.ts";
