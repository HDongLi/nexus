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
import { buildProjectMcpBindings } from "./bind-projects.ts";
import { McpGatewayError, mcpGatewayErrorCodes } from "./codes.ts";
import { callMcpGatewayRpcRoute } from "./routes-rpc.ts";
import {
  createGlobalMcpServerRoute,
  createGlobalSkillRoute,
  deleteGlobalMcpServerRoute,
  deleteGlobalSkillRoute,
  getMcpGatewayCatalogRoute,
  updateGlobalMcpServerRoute,
  updateGlobalSkillRoute,
} from "./routes.ts";
import {
  createMcpGatewayService,
  type AuthenticatedGatewayToken,
  type McpGatewayService,
} from "./service.ts";
import {
  createMcpGatewayContext,
  resolveMcpGatewayDeps,
  type Caller,
  type McpGatewayDeps,
} from "./shared.ts";

/**
 * 统一 Skill & MCP 反向代理安全网关模块唯一出口（2026-12-11 T-0127，设计 §1.3 & §6.1；铁律 3）。
 *
 * - rpcGuard 严格夹在 accessGuard 与 jsonBodyGuard 之间：
 *   1. 零读体恒时核验 Authorization: Bearer nxgw_...（无效/吊销/过期回 401）；
 *   2. 零读体核验可选 X-Nexus-Project-Id 请求头（跨工程不匹配回 403）；
 *   3. 经 hono/body-limit 无损限体 256 KiB（超限回 413），并将认证上下文存入以 Hono Context 为键的 WeakMap。
 */

export interface McpGatewayModule {
  readonly bindings: readonly AnyRouteBinding[];
  readonly rpcGuard: MiddlewareHandler<AppEnv>;
  readonly service: McpGatewayService;
}

const RPC_PATH = `${API_PREFIX}/mcp-gateway/rpc`;

export function createMcpGatewayModule(input: McpGatewayDeps): McpGatewayModule {
  const resolved = resolveMcpGatewayDeps(input);
  const ctx = createMcpGatewayContext(resolved);
  const service = createMcpGatewayService(ctx);
  const rpcAuthMap = new WeakMap<object, AuthenticatedGatewayToken>();

  const callerOf = (c: Context<AppEnv>): Caller => ({
    ...requireUser(c),
    groupIds: c.get("groupIds") ?? [],
  });
  const actorIdOf = (c: Context<AppEnv>): string => requireUser(c).id;
  const traceIdOf = (c: Context<AppEnv>): string => c.get("requestId");

  const guardError = async <T>(
    c: Context<AppEnv>,
    run: () => Promise<T>,
  ): Promise<T | Response> => {
    try {
      return await run();
    } catch (err: unknown) {
      if (err instanceof McpGatewayError) {
        if (err.retryAfterSeconds !== undefined) {
          c.header("Retry-After", String(err.retryAfterSeconds));
        }
        return fail(c, err.status, err.code, err.message, err.details);
      }
      throw err;
    }
  };

  const maxRpcBodyBytes = service.tuning.maxRpcBodyBytes;
  const limitMiddleware = bodyLimit({
    maxSize: maxRpcBodyBytes,
    onError: (c) =>
      fail(
        c,
        413,
        mcpGatewayErrorCodes.payloadTooLarge,
        `MCP JSON-RPC 请求体超过上限（最大 ${String(maxRpcBodyBytes)} 字节）`,
        { maxBytes: maxRpcBodyBytes },
      ),
  });

  const rpcGuard: MiddlewareHandler<AppEnv> = async (c, next) => {
    if (c.req.method.toUpperCase() !== "POST" || c.req.path !== RPC_PATH) {
      return next();
    }
    const authOutcome = await service.authenticateRpcToken(c.req.header("authorization"));
    if (authOutcome.kind === "invalid") {
      return fail(c, 401, mcpGatewayErrorCodes.tokenInvalid, "工程网关令牌缺失、格式无效或已吊销");
    }
    if (authOutcome.kind === "expired") {
      return fail(c, 401, mcpGatewayErrorCodes.tokenExpired, "工程网关令牌已过期");
    }
    const explicitProject = c.req.header("x-nexus-project-id");
    if (explicitProject !== undefined && explicitProject !== authOutcome.token.projectId) {
      return fail(
        c,
        403,
        mcpGatewayErrorCodes.projectMismatch,
        "请求头 X-Nexus-Project-Id 与令牌绑定工程不一致，拒绝跨工程访问",
      );
    }
    rpcAuthMap.set(c, authOutcome.token);
    return limitMiddleware(c, next);
  };

  const requireRpcAuth = (c: Context<AppEnv>): AuthenticatedGatewayToken => {
    const auth = rpcAuthMap.get(c);
    if (auth === undefined) {
      throw new Error("MCP RPC 路由缺少 mcpGatewayRpcGuard 认证上下文");
    }
    return auth;
  };

  const bindings: readonly AnyRouteBinding[] = [
    bind(getMcpGatewayCatalogRoute, async (c) =>
      guardError(c, async () => c.json(await service.getCatalog(callerOf(c)), 200)),
    ),
    bind(createGlobalSkillRoute, async (c) =>
      guardError(c, async () =>
        c.json(
          {
            skill: await service.createGlobalSkill(actorIdOf(c), c.req.valid("json"), traceIdOf(c)),
          },
          201,
        ),
      ),
    ),
    bind(updateGlobalSkillRoute, async (c) =>
      guardError(c, async () =>
        c.json(
          {
            skill: await service.updateGlobalSkill(
              actorIdOf(c),
              c.req.valid("param").skillId,
              c.req.valid("json"),
              traceIdOf(c),
            ),
          },
          200,
        ),
      ),
    ),
    bind(deleteGlobalSkillRoute, async (c) =>
      guardError(c, async () =>
        c.json(
          await service.deleteGlobalSkill(actorIdOf(c), c.req.valid("param").skillId, traceIdOf(c)),
          200,
        ),
      ),
    ),
    bind(createGlobalMcpServerRoute, async (c) =>
      guardError(c, async () =>
        c.json(
          {
            server: await service.createGlobalMcpServer(
              actorIdOf(c),
              c.req.valid("json"),
              traceIdOf(c),
            ),
          },
          201,
        ),
      ),
    ),
    bind(updateGlobalMcpServerRoute, async (c) =>
      guardError(c, async () =>
        c.json(
          {
            server: await service.updateGlobalMcpServer(
              actorIdOf(c),
              c.req.valid("param").serverId,
              c.req.valid("json"),
              traceIdOf(c),
            ),
          },
          200,
        ),
      ),
    ),
    bind(deleteGlobalMcpServerRoute, async (c) =>
      guardError(c, async () =>
        c.json(
          await service.deleteGlobalMcpServer(
            actorIdOf(c),
            c.req.valid("param").serverId,
            traceIdOf(c),
          ),
          200,
        ),
      ),
    ),
    ...buildProjectMcpBindings({ service, callerOf, traceIdOf, guardError }),
    bind(callMcpGatewayRpcRoute, async (c) =>
      guardError(c, async () => {
        const auth = requireRpcAuth(c);
        const outcome = await service.dispatchRpc(auth, c.req.valid("json"), traceIdOf(c));
        if (outcome.kind === "accepted") {
          return c.body(null, 202);
        }
        return c.json(outcome.body, 200);
      }),
    ),
  ];

  return { bindings, rpcGuard, service };
}

export * from "./exports.ts";
