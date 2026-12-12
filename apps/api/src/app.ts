import { API_PREFIX, bind, type AnyRouteBinding, type AppEnv } from "@nexus/http-kit";
import { OpenAPIHono, type RouteConfig, type RouteHandler } from "@hono/zod-openapi";
import type { Context, MiddlewareHandler } from "hono";
import type { Logger } from "pino";
import { API_INFO, contractSources } from "./contract-sources.ts";
import { buildOpenApiDocument } from "./contract.ts";
import { accessGuard, type AccessVerifier } from "./http/access-guard.ts";
import { compatDrainOnReject, projectDocsChunkDrainOnReject } from "./http/compat-drain.ts";
import { docRoute } from "./http/doc-route.ts";
import { errorHandler, notFound, validationHook } from "./http/errors.ts";
import { jsonBodyGuard } from "./http/json-body.ts";
import { requestId, requestLogger } from "./http/observability.ts";
import { originGuard } from "./http/origin-guard.ts";

/** 一个模块交给应用挂载的东西。 */
export interface AppModule {
  name: string;
  bindings: readonly AnyRouteBinding[];
}

/**
 * Git 端点这一段（`/git` 和 `/git/*`，设计 07「访问闸怎么改」，2026-12-02）：不走 route()、不进接口文档。
 * `verify` 是 Git 闸（只认 `Authorization` 里的访问令牌）；`handle` 是工程模块的 Git 端点，形状不对由它回 404。
 */
export interface GitMount {
  verify: MiddlewareHandler<AppEnv>;
  handle: (c: Context<AppEnv>) => Promise<Response>;
}

/**
 * 服务端开发预览反代挂载点（`/preview` 和 `/preview/*`，设计 D2，2026-12-07）：
 * 不进 OpenAPI、不过 jsonBodyGuard（支持 HTML/SSE/二进制）；内部自持 CSRF、Cookie 鉴权与可见性核验。
 */
export interface PreviewMount {
  handle: (c: Context<AppEnv>) => Promise<Response>;
}

export interface AppDeps {
  log: Logger;
  modules: readonly AppModule[];
  verify: AccessVerifier;
  /** 对外地址（配置项 PUBLIC_ORIGIN，启动时已校验）。没配就按请求自己的地址比对来源。 */
  publicOrigin?: string | undefined;
  /** Git 端点这一段。不给就什么都不挂：只装配不挂 Git 的用法（app.test.ts）不受影响。 */
  git?: GitMount | undefined;
  /** 服务端开发预览反代挂载点。prod 模式下不传，所有 /preview/* 自然落入 404（PR-18）。 */
  preview?: PreviewMount | undefined;
  /** AI 网关应用侧守卫（先验 Bearer 令牌 401 再无损限体 413，夹在 accessGuard 与 jsonBodyGuard 之间，2026-12-06）。 */
  aiGatewayRelayGuard?: MiddlewareHandler<AppEnv> | undefined;
  /** 托管应用任务投递守卫（先验 Bearer 令牌 401 零读体，再无损限体 413，夹在 accessGuard 与 jsonBodyGuard 之间，2026-12-07）。 */
  appTasksSubmitGuard?: MiddlewareHandler<AppEnv> | undefined;
  /** 跨面协同桥机间 HMAC-SHA256 + 300s 窗口 + Nonce 防重放守卫（严格夹在 accessGuard 与 jsonBodyGuard 之间，2026-12-10 T-0117）。 */
  faceBridgeM2mGuard?: MiddlewareHandler<AppEnv> | undefined;
  /** R223 外部机器事件入库 nx_lit_ Bearer 令牌与 256KiB 限体守卫（严格夹在 accessGuard 与 jsonBodyGuard 之间，2026-12-10 T-0120）。 */
  literatureIngestGuard?: MiddlewareHandler<AppEnv> | undefined;
  /** 统一 MCP JSON-RPC 2.0 反向代理 nxgw_ Bearer 令牌、跨工程头与 256KiB 限体守卫（严格夹在 accessGuard 与 jsonBodyGuard 之间，2026-12-11 T-0127）。 */
  mcpGatewayRpcGuard?: MiddlewareHandler<AppEnv> | undefined;
}

/** 探活这类高频请求的日志降到 debug。 */
const QUIET_PATHS = [`${API_PREFIX}/system/health`];

/**
 * 组合根：把各模块的路由挂到唯一的 Hono 应用上。这里只有装配，没有业务（主张 P4）。
 * 返回的 app 不监听端口，所以测试可以直接用 app.request() 打它。
 */
export function createApp(deps: AppDeps) {
  const bindings: readonly AnyRouteBinding[] = [
    ...deps.modules.flatMap((module) => [...module.bindings]),
    // 契约文档自己也是一条路由，和别的路由走同一套声明与访问闸。
    bind(docRoute, async (c) =>
      c.json(
        buildOpenApiDocument(contractSources(), API_INFO) as unknown as Record<string, unknown>,
        200,
      ),
    ),
  ];

  const api = new OpenAPIHono<AppEnv>({ defaultHook: validationHook });
  // 中间件必须先于路由注册，否则轮不到它们。
  api.use(requestId);
  api.use(requestLogger(deps.log, QUIET_PATHS));
  // 生产面 auth_request 与 OIDC 跳转/回调必须在 accessGuard 之前挂 noStore（PA-05、PA-12、PA-15，2026-12-06）：
  // accessGuard 拦截未登录直接回 401 时不设 Cache-Control，挂在这里确保 401/403/302/200 全部带 no-store。
  const noStore: MiddlewareHandler<AppEnv> = async (c, next) => {
    await next();
    c.res.headers.set("Cache-Control", "no-store");
  };
  for (const path of [
    "/api/auth/check",
    `${API_PREFIX}/auth/oidc/signin`,
    `${API_PREFIX}/auth/oidc/callback`,
    "/signin-oidc",
    `${API_PREFIX}/bridge/sso-tickets`,
    `${API_PREFIX}/bridge/sso-exchange`,
    `${API_PREFIX}/literature/ingest`,
    `${API_PREFIX}/mcp-gateway/rpc`,
    "/api/event",
  ]) {
    api.use(path, noStore);
  }
  // 顺序有讲究：先查来源（只管写请求，在访问闸之前，不分访问级别），
  // 再过访问闸（没登录的不读正文），最后才看请求体是不是合法的 JSON（规格 I-35）。
  // 这三道挂在 /api/v1/* 上；数据工单的兼容面（/api/datajobs*）与生产面认证兼容入口（/api/auth/check、/signin-oidc）也各挂一遍：
  // 它们的访问级别照 route(...) 声明，未声明路由一律 404，写方法全过来源校验。
  // /git/* 没有访问级别可查、正文是 Git 的打包数据不是 JSON，不过来源校验（规格 GA-09）。
  const origin = originGuard({ publicOrigin: deps.publicOrigin, log: deps.log });
  const access = accessGuard(bindings, deps.verify);
  const jsonGuard = jsonBodyGuard(bindings);
  // 拆成两段循环（设计 P5「请求中间件挂载顺序」，2026-12-06）：让 aiGatewayRelayGuard 严格夹在
  // accessGuard（未知子路径已 404）与 jsonBodyGuard 之间，确保无有效应用令牌时零正文读取先回 401，
  // 且 POST 中继经 hono/body-limit 无损限体（超限回 413）后再交给 jsonBodyGuard 与 zod 校验。
  const guardedPaths = [
    `${API_PREFIX}/*`,
    "/api/datajobs",
    "/api/datajobs/*",
    "/api/auth/check",
    "/signin-oidc",
    "/api/event",
  ];
  for (const path of guardedPaths) {
    api.use(path, origin);
    api.use(path, access);
  }
  if (deps.aiGatewayRelayGuard !== undefined) {
    for (const path of [
      `${API_PREFIX}/ai-gateway/capabilities`,
      `${API_PREFIX}/ai-gateway/relay/*`,
    ]) {
      api.use(path, deps.aiGatewayRelayGuard);
    }
  }
  if (deps.appTasksSubmitGuard !== undefined) {
    api.use(`${API_PREFIX}/app-tasks`, deps.appTasksSubmitGuard);
  }
  if (deps.faceBridgeM2mGuard !== undefined) {
    api.use(`${API_PREFIX}/bridge/m2m/*`, deps.faceBridgeM2mGuard);
  }
  if (deps.literatureIngestGuard !== undefined) {
    for (const path of [`${API_PREFIX}/literature/ingest`, "/api/event"]) {
      api.use(path, deps.literatureIngestGuard);
    }
  }
  if (deps.mcpGatewayRpcGuard !== undefined) {
    api.use(`${API_PREFIX}/mcp-gateway/rpc`, deps.mcpGatewayRpcGuard);
  }
  for (const path of guardedPaths) {
    api.use(path, jsonGuard);
  }
  // 兼容面与工程文档分片写路由早拒排空（2026-12-06 T-0112，review-09b 观察 (一)/(二)；design-10 遗留 a）：
  // 挂在 origin 与 access 之后（未登录 401、跨来源 403 绝不读正文，守住 I-35），
  // 对已登录的大请求体分片路由在 4xx 早拒时有界排空未读正文，免得底层 500ms 断连。
  const compatDrain = compatDrainOnReject();
  for (const path of ["/api/datajobs", "/api/datajobs/chunk"]) {
    api.use(path, compatDrain);
  }
  api.use(
    `${API_PREFIX}/projects/:projectId/docs/uploads/:uploadId/chunks`,
    projectDocsChunkDrainOnReject(),
  );
  if (deps.git !== undefined) {
    // 先查凭据再查形状和可见性（规格 GA-13）：闸挂在整段前缀上，/git 本身也要过它，所以两条路径各挂一次。
    const git = deps.git;
    for (const path of ["/git", "/git/*"]) {
      api.use(path, git.verify);
      api.all(path, (c) => git.handle(c));
    }
  }
  if (deps.preview !== undefined) {
    const preview = deps.preview;
    for (const path of ["/preview", "/preview/*"]) {
      api.all(path, (c) => preview.handle(c));
    }
  }
  for (const binding of bindings) {
    api.openapi(binding.route, binding.handler as RouteHandler<RouteConfig, AppEnv>);
  }
  api.onError(errorHandler(deps.log));
  api.notFound(notFound);

  return { app: api, bindings };
}
