# 设计：AI 网关（生产面第 5 片 P5，模块 `ai-gateway`）

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-06 |
| 状态 | 提案定稿候选，待审查（随生产面 P5 规格 `docs/spec/ai-gateway.md` 同步产出，供 Wave 2 并行实现） |
| 对应的规格 | [规格：AI 网关](../../spec/ai-gateway.md)，编号前缀 `GW`（`GW-01`–`GW-56`），覆盖旧路由 `R145–R151` 与 `R153–R159`（14 条 `kernel`）、确认退役 `R152`（`retire`）、解决待办 `B-010` 与 `B-012`、落地任务书 G5/P10 |
| 读者 | Wave 2 后端实现代理、Wave 2 前端实现代理、独立审查代理、编排者 |
| 跟着 | [`docs/charter.md`](../../charter.md)、[ADR 0002](../../adr/0002-模块解剖与契约管线.md)、[ADR 0004](../../adr/0004-视觉语言.md)、[ADR 0006](../../adr/0006-模块之间的三种关系.md)、[ADR 0007](../../adr/0007-新建工程的耗时与预算例外.md)、[设计 12（安检）](../2026-11-26-dev-face/design-12-inspection.md)、[设计 04b（助手）](../2026-11-26-dev-face/design-04b-assistants.md) |

行为要求以 [`docs/spec/ai-gateway.md`](../../spec/ai-gateway.md) 为准。本文定义它在代码里的精确落点：模块边界、文件划分、OpenAPI 契约与 Zod 形状、Drizzle 表与迁移方案、EventLog 事件、直连出站与 SSE 令牌捕获机制、后台巡检与关停顺序、ADR 0004 管理页面设计、以及 Wave 2 并行任务拆分与验收矩阵。

## 目标与非目标

**目标**：交付独立领域模块 `modules/ai-gateway`（5 张 Postgres 表、1 条迁移、25 条声明式 OpenAPI 路由、12 类 `EventLog` 事件、直连绕代理出站客户端、流式 SSE 增量用量解析器、有界并发闸、`@nexus/timers` 后台健康巡检与留存清扫器、仓内假上游服务）与独立管理员控制台页面 `/ai-gateway`（含侧栏健康徽章与三页签管理面），使托管应用通过单一能力名与 Bearer 应用令牌访问任意 OpenAI 兼容上游，彻底清零旧版路径外露（`B-010`）、同步串行阻塞巡检与流式零 token 账本（`B-012`）、明文密钥落盘与流式并发闸提早释放问题。

**非目标**：不保留 `/api/ai-gateway/*` 旧路径与已退役的 `R152`；不开放通配子路径 `{path:path}` 透传；不将上游 API 密钥存入数据库或经 HTTP 传参；不保存提示词与回复正文；不做单价折算/财务计费；不修改 `modules/sessions`、`modules/inspection`、`modules/projects` 或 `modules/identity` 的任何表与代码。

## 模块边界与整体形态

### 架构图

```
管理员浏览器 ──Cookie──▶ originGuard ──▶ accessGuard(admin) ──▶ jsonBodyGuard ──▶ ai-gateway 管理路由 (19 条)
                                                                                           │
托管应用/内部服务 ─Bearer─▶ originGuard ──▶ accessGuard(public) ──▶ aiGatewayRelayGuard    │
                           (无 Origin 放行)  (未知路径已 404)       (先验令牌401+限体413)  │
                                                                          │                │
                                                                          ▼                ▼
                                                                   jsonBodyGuard ──▶ modules/ai-gateway
                                                                                           │
      ┌────────────────────────────────┬──────────────────────────┬────────────────────────┼──────────────────────┐
      ▼                                ▼                          ▼                        ▼                      ▼
Postgres (5 张表)                EventLog (12 类事件)       @nexus/timers            semaphore.ts          outbound.ts
- ai_gateway_config              同事务写账本+管理审计     - Prober (60s 巡检)      有界并发(默认4)       node:http(s)+自建Agent
- ai_gateway_providers           - relay.completed         - Sweeper (24h 清扫)     队列上限32            绝不读系统代理环境变量
- ai_gateway_routes              - config/provider/route/  - 请求超时与关停等       流式全程持槽          JSON + SSE 零缓冲透传
- ai_gateway_apps                  app/health 变更                                  断开即出队            sse-usage.ts 实时提用量
- ai_gateway_usage_records                                                                                ──▶ <上游地址>/v1/*
```

### 依赖方向（`AGENTS.md` 铁律 3/7 与 ADR 0006）

| 层 | 允许依赖 | 明确不依赖 |
|---|---|---|
| `modules/ai-gateway` | `modules/event-log`（仅出口）、`@nexus/db`、`@nexus/http-kit`、`@nexus/contracts`、`@nexus/timers`、`zod`、Node 内置模块 | `modules/projects`、`modules/identity`、`modules/sessions`、`modules/inspection`、`modules/queue`、`modules/deploy` |
| `apps/api` | `@nexus/ai-gateway`（仅 `index.ts` 出口） | 不伸入模块内部文件 |
| `apps/web` | `@nexus/api-client`、`@nexus/contracts`、`@nexus/ui-kit` | 绝不 import 任何 `modules/*` |

- **为什么不依赖 `modules/projects`**：应用令牌的 `appSlug` 既可以是托管工程短名，也可以是尚未注册的外部工具或跨机服务名（沿用 `prod.html:1738` 的事实）；管理页面「签发应用令牌」弹窗的候选下拉直接由前端组合调用现有 `GET /api/v1/projects`（遵循 ADR 0006 决定 6「页面要两家的数据，由页面组合」）。
- **为什么不修改 `packages/http-kit` 的 `AppEnv`**：`aiGatewayRelayGuard` 将认证通过的 `AuthenticatedGatewayApp` 写入模块私有 `WeakMap<object, AuthenticatedGatewayApp>`（以 Hono 单请求 `Context` 实例 `c` 为键，请求结束自动回收；不以 `c.req.raw` 为键，因为下方 `hono/body-limit` 在分块传输时会重建 `c.req.raw`），`packages/http-kit` 保持零业务耦合。

### 文件拆分（单文件均 ≤ 400 行，`service.ts` ≤ 300 行）

全部位于 `modules/ai-gateway/`（通过 `pnpm new:module ai-gateway --title "集中式 OpenAI 兼容模型中继、能力路由与用量账本"` 起步）：

| 文件 | 职责 | 预计行数 |
|---|---|---:|
| `index.ts` | 唯一出口：`createAiGatewayModule`、路由绑定与错误码映射、导出契约/事件/类型/假上游/出站客户端（供代理绕过子进程集成测试） | ~240 |
| `routes.ts` | 19 条 `admin` 管理路由纯数据声明（只依赖 `@nexus/http-kit`、`zod`、`schemas.ts`，铁律 5） | ~310 |
| `routes-relay.ts` | 6 条 `public` 应用侧路由纯数据声明（`capabilities` 与 5 条 `/relay/*`） | ~140 |
| `schemas.ts` | 管理面严格 Zod 形状（`z.strictObject`、NUL/控制字符守卫、查询参数、响应体） | ~260 |
| `schemas-relay.ts` | 应用侧 Zod 形状（`capabilities` 响应、`z.looseObject` OpenAI 透传请求体） | ~110 |
| `codes.ts` | 14 个模块专属错误码常量 | ~45 |
| `events.ts` | 12 个事件名常量 + 严格 payload Zod schema + `parseEventPayload` | ~190 |
| `shared.ts` | `AiGatewayDeps`、`AiGatewayContext`、`Tuning` 缺省值、`EnvLookup`（凭据环境变量只读访问器）、日志接口 | ~150 |
| `rules.ts` | 纯函数：URL 校验与规范化、`slug`/`capability`/`apiKeyEnvVar`（`^AI_GATEWAY_KEY_`）校验、三形态上游模型清单解析、请求体能力改写与 `stream_options` 注入、`changesOf`、健康度汇总 | ~290 |
| `sse-usage.ts` | 纯函数/状态机：增量 UTF-8 SSE 行解析器，处理跨 chunk 拆分、Chat/Completions `usage`、Responses `response.completed.response.usage`、超长行上限保护 | ~160 |
| `tokens.ts` | `nx_gw_` 256 位随机令牌生成、前 12 位前缀、SHA-256 散列、ASCII/长度预检 + `crypto.timingSafeEqual` 恒时比对 | ~80 |
| `semaphore.ts` | 有界并发信号量 + 有界等待队列 + `AbortSignal` 排队取消出队 + 租约幂等释放 | ~130 |
| `outbound.ts` | 直连出站客户端（每请求自建 `http.Agent`/`https.Agent`，绕过所有代理环境变量）：`requestJson`（探活/拉清单/1-token 探针）与 `requestStream`（中继非流式与 SSE 透传） | ~290 |
| `service.ts` | 薄门面，仅做依赖装配与方法分派（严格 ≤ 200 行） | ~170 |
| `config.ts` | 单行总配置加载、启动补齐、内存快照维护、`FOR UPDATE` 原子局部更新 | ~160 |
| `providers.ts` | 供应商 CRUD、目录冲突检测、外键限制翻译、`discoverModels` | ~260 |
| `routing.ts` | 能力路由 CRUD（空表首条写入自动在同事务内锁 `ai_gateway_config FOR UPDATE` 对准 `defaultCapability` 并发配置更新事件）、删除缺省能力保护、`probeRoute`（1-token 表单现值探针） | ~240 |
| `apps.ts` | 应用登记、令牌签发/轮换/吊销、配额更新、Bearer 鉴权、`lastUsedAt` 60 秒节流刷新 | ~240 |
| `relay.ts` | 中继编排：停用/配额/路由改写/并发租约/出站流与非流式透传/客户端断开中止/单事务落账本+发事件 | ~290 |
| `usage.ts` | 按应用×日聚合查询、明细游标分页查询、24 小时留存清扫定时器 | ~180 |
| `prober.ts` | `@nexus/timers` 后台健康巡检器：60 秒节拍、≤4 并发、去重目标、跃迁发事件、非阻塞唤醒、关停清零 | ~240 |
| `schema.ts` | 5 张 Drizzle 表定义，零内部 import（架构闸表定义规则） | ~170 |
| `repo.ts` | 配置/供应商/路由/应用的全部 SQL（唯一 SQL 入口之一） | ~280 |
| `repo-usage.ts` | 用量账本插入、当日令牌汇总、多日聚合、游标分页、分批过期删除 SQL | ~170 |
| `testing/fake-upstream.ts` | 进程内与独立子进程共用的假 OpenAI/Ollama 上游（支持非流式、SSE 带/不带 usage、401/403/404/500、挂起、断流、请求记录） | ~240 |
| `*.test.ts` | 纯单元测试（`rules`、`sse-usage`、`tokens`、`semaphore`、`events`、`schemas`、`fake-upstream`） | 按文件 ≤ 300 |
| `module.md` | 模块卡（职责、公开出口、表、事件、配置项、实测数字） | ~120 |

### 组合根与运行配置（`apps/api`）

1. **接线文件 `apps/api/src/ai-gateway-module.ts`**（照 `inspection-module.ts`）：导出 `AiGatewayOptions`（测试缝：`repo?`、`usageRepo?`、`timers?`、`env?`、`tuning?`、`limits?`）与 `wireAiGateway`。
2. **环境变量 `apps/api/src/config.ts` 与 `apps/api/src/main.ts`**（仅运行参数，绝不列具体供应商密钥名）：
   - `AI_GATEWAY_CONCURRENCY`: 整数 `1..128`，缺省 `4`（全局同时在途上游中继上限）。
   - `AI_GATEWAY_RELAY_TIMEOUT_SECONDS`: 整数 `10..3600`，缺省 `600`（单次中继总超时，秒）。
   - `AI_GATEWAY_MAX_BODY_MIB`: 整数 `1..128`，缺省 `20`（单次 POST 中继请求体上限，MiB；对齐边缘 nginx `/api/` 的 `24m`）。
   - `AI_GATEWAY_USAGE_RETENTION_DAYS`: 整数 `7..3650`，缺省 `90`（用量明细保留天数）。
   - **`main.ts` 显式透传**：`apps/api/src/main.ts` 在调用 `composeApp({ ... })` 时把上述 4 项换算成 `aiGatewayLimits`（同 `gitLimitsOf(config)` 的先例）显式传入，避免生产进程漏接配置；测试入口 `apps/api/src/testing/{boot-options,kit}.ts` 同步增加可选 `aiGateway` 与 `aiGatewayLimits` 字段。
   - **上游密钥读取**：组合根传入只读查询器 `env: (name) => process.env[name]`（经白名单规则校验仅访问 `^AI_GATEWAY_KEY_[A-Z0-9_]{1,64}$`，测试可通过 `AiGatewayOptions.env` 注入隔离字典，无需污染全局 `process.env`）。
3. **请求中间件挂载顺序 `apps/api/src/app.ts`**（须拆开现有 71–75 行的单循环）：
   - 现有 `apps/api/src/app.ts` 把 `origin`、`access`、`jsonGuard` 放在同一个 `for` 循环中依次挂载；接入本模块时拆成两段，使 `aiGatewayRelayGuard` 严格夹在 `accessGuard` 之后、`jsonBodyGuard` **之前**：
     - 第一段：对 `[`${API_PREFIX}/*`, "/api/datajobs", "/api/datajobs/*"]` 挂载 `origin` 与 `access`；
     - 插入段：若 `deps.aiGatewayRelayGuard !== undefined`，对 `["/api/v1/ai-gateway/capabilities", "/api/v1/ai-gateway/relay/*"]` 挂载 `deps.aiGatewayRelayGuard`；
     - 第二段：对 `[`${API_PREFIX}/*`, "/api/datajobs", "/api/datajobs/*"]` 挂载 `jsonGuard`。
   - `aiGatewayRelayGuard` 内部严格按以下三步执行（保证非破坏性读体，不触发 `Body has already been read`）：
     1. 仅承接已被 `accessGuard` 放行的已声明路由（未知子路径已在 `accessGuard` 回 404）。先校验 `Authorization: Bearer <token>`，失败立回 401 `ai_gateway_token_invalid`，**零正文读取**（守住 `I-35` 与 `GW-29`）。
     2. 仅对 `POST` 中继请求调用 Hono 内置 `bodyLimit({ maxSize: maxBodyBytes, onError: (c) => fail(c, 413, aiGatewayErrorCodes.payloadTooLarge, ...) })`（来自 `hono/body-limit`，已在 `hono ^4.13.22` 内置）：带 `Content-Length` 且无 `Transfer-Encoding` 时零读取直接快拒 413；分块传输（无 `Content-Length`）时有界读取，超限即回 413，未超限时由 `bodyLimit` 执行 `c.req.raw = new Request(c.req.raw, { body })` 无损回放请求体，确保后续 `jsonBodyGuard`（`await c.req.json()`）与 `@hono/zod-openapi` 校验器正常读取而不报 `Body has already been read`。
     3. 存入模块私有 `WeakMap<object, AuthenticatedGatewayApp>`（键为 Hono `Context` 实例 `c`，不受 `bodyLimit` 替换 `c.req.raw` 影响），放行进入 `jsonBodyGuard` 与路由处理函数。
4. **契约来源 `apps/api/src/contract-sources.ts`**：加入 `aiGatewayContract`（标签 `ai-gateway`，19 条 `admin`）与 `aiGatewayRelayContract`（标签 `ai-gateway-relay`，6 条 `public`）。
5. **启动与关停顺序**：
   - `compose.ts`：建好 `eventLog` 后装配 `aiGateway`，在听端口前执行 `await aiGateway.service.start()`（幂等补齐 `ai_gateway_config` 单行、装载内存快照、非阻塞唤醒首轮巡检、预约每日留存清扫定时，启动不被上游耗时阻塞）。
   - `shutdown.ts`：紧接 `composed.inspection.service.shutdown()` 之后加入 `await composed.aiGateway.service.shutdown()`（它的在途工作同样是出站 HTTP 与定时任务，在 `sessions` 与 `database.close()` 之前收完，至多等 2 秒）。
6. **边缘反向代理 `infra/nginx/edge.conf.example`**：既有 `location /api/` 已配置 `proxy_http_version 1.1`、`proxy_buffering off`、`proxy_cache off`、`proxy_read_timeout 3600s`、`client_max_body_size 24m` 且默认透传 `Authorization` 头，`/api/v1/ai-gateway/relay/*` 的 SSE 流式透传与 20 MiB 请求体开箱即用；Wave 2 只需在模板注释中增补一行显式说明即可，无需新增 `location` 块。

## OpenAPI 契约与 Zod 形状

### 路由清单（25 条）

#### 管理面（19 条，全部 `route("admin", ...)`，标签 `ai-gateway`）

| 方法与路径 | `operationId` | 请求参数 / 请求体 | 成功 | 失败状态码 |
|---|---|---|---|---|
| `GET /api/v1/ai-gateway/config` | `getAiGatewayConfig` | 无 | 200 `{ config }` | 401, 403, 500 |
| `PATCH /api/v1/ai-gateway/config` | `updateAiGatewayConfig` | `updateConfigRequest`（至少 1 键） | 200 `{ config }` | 400, 401, 403, 500 |
| `GET /api/v1/ai-gateway/providers` | `listAiGatewayProviders` | 无 | 200 `{ providers }` | 401, 403, 500 |
| `POST /api/v1/ai-gateway/providers` | `createAiGatewayProvider` | `createProviderRequest` | 201 `{ provider }` | 400, 401, 403, 409, 500 |
| `PATCH /api/v1/ai-gateway/providers/{providerId}` | `updateAiGatewayProvider` | `providerIdParam` + `updateProviderRequest` | 200 `{ provider }` | 400, 401, 403, 404, 409, 500 |
| `DELETE /api/v1/ai-gateway/providers/{providerId}` | `deleteAiGatewayProvider` | `providerIdParam` | 200 `{ ok: true }` | 400, 401, 403, 404, 409, 500 |
| `POST /api/v1/ai-gateway/providers/discover-models` | `discoverAiGatewayProviderModels` | `discoverModelsRequest` | 200 `discoverModelsResponse` | 400, 401, 403, 404, 500 |
| `GET /api/v1/ai-gateway/routes` | `listAiGatewayRoutes` | 无 | 200 `{ routes, defaultCapability, strictModels }` | 401, 403, 500 |
| `PUT /api/v1/ai-gateway/routes/{capability}` | `upsertAiGatewayRoute` | `capabilityParam` + `upsertRouteRequest` | 200 `{ route }` | 400, 401, 403, 500 |
| `DELETE /api/v1/ai-gateway/routes/{capability}` | `deleteAiGatewayRoute` | `capabilityParam` | 200 `{ ok: true }` | 400, 401, 403, 404, 409, 500 |
| `POST /api/v1/ai-gateway/routes/probe` | `probeAiGatewayRoute` | `probeRouteRequest` | 200 `probeRouteResponse` | 400, 401, 403, 404, 500 |
| `GET /api/v1/ai-gateway/apps` | `listAiGatewayApps` | 无 | 200 `{ apps }` | 401, 403, 500 |
| `POST /api/v1/ai-gateway/apps` | `createAiGatewayApp` | `createAppRequest` | 201 `{ app, token }` | 400, 401, 403, 409, 500 |
| `PATCH /api/v1/ai-gateway/apps/{appId}` | `updateAiGatewayApp` | `appIdParam` + `updateAppRequest` | 200 `{ app }` | 400, 401, 403, 404, 500 |
| `POST /api/v1/ai-gateway/apps/{appId}/rotate` | `rotateAiGatewayAppToken` | `appIdParam` | 200 `{ app, token }` | 400, 401, 403, 404, 500 |
| `DELETE /api/v1/ai-gateway/apps/{appId}` | `revokeAiGatewayApp` | `appIdParam` | 200 `{ ok: true }` | 400, 401, 403, 404, 500 |
| `GET /api/v1/ai-gateway/usage` | `getAiGatewayUsage` | `usageQuery` | 200 `usageSummarySchema` | 400, 401, 403, 500 |
| `GET /api/v1/ai-gateway/usage/records` | `listAiGatewayUsageRecords` | `usageRecordsQuery` | 200 `usageRecordsPageSchema` | 400, 401, 403, 500 |
| `GET /api/v1/ai-gateway/health` | `getAiGatewayHealth` | 无 | 200 `{ health }` | 401, 403, 500 |

#### 应用侧数据面（6 条，全部 `route("public", ...)`，由 `aiGatewayRelayGuard` 强制校验 Bearer 应用令牌，标签 `ai-gateway-relay`）

| 方法与路径 | `operationId` | 请求体 | 成功 | 失败状态码 |
|---|---|---|---|---|
| `GET /api/v1/ai-gateway/capabilities` | `getAiGatewayCapabilities` | 无 | 200 `capabilitiesSchema` | 401, 500 |
| `GET /api/v1/ai-gateway/relay/models` | `relayAiGatewayModels` | 无 | 200 `relayModelsSchema` | 401, 502, 503, 504, 500 |
| `POST /api/v1/ai-gateway/relay/chat/completions` | `relayAiGatewayChatCompletions` | `relayBodySchema`（JSON） | 200 JSON 或 `text/event-stream` | 400, 401, 403, 413, 429, 502, 503, 504, 500 |
| `POST /api/v1/ai-gateway/relay/embeddings` | `relayAiGatewayEmbeddings` | `relayBodySchema`（JSON） | 200 JSON | 400, 401, 403, 413, 429, 502, 503, 504, 500 |
| `POST /api/v1/ai-gateway/relay/completions` | `relayAiGatewayCompletions` | `relayBodySchema`（JSON） | 200 JSON 或 `text/event-stream` | 400, 401, 403, 413, 429, 502, 503, 504, 500 |
| `POST /api/v1/ai-gateway/relay/responses` | `relayAiGatewayResponses` | `relayBodySchema`（JSON） | 200 JSON 或 `text/event-stream` | 400, 401, 403, 413, 429, 502, 503, 504, 500 |

*(注：4 条 POST 中继位于 `/api/v1/*` 下的 `originGuard` 之后，跨源浏览器若带异源 `Origin` 会被回 `403 csrf_origin_mismatch`（无 `Origin` 的服务端/SDK 调用直接放行），故声明纳入 `403`。`packages/http-kit/src/responses.ts` 的 `REASONS` 另补三行中文描述：`413: "请求体超过上限"`、`502: "上游服务不可达"`、`504: "等待上游服务超时"`，使生成的 OpenAPI 文档清晰可读。)*

### 核心 Zod 形状（`schemas.ts` 与 `schemas-relay.ts`）

```ts
// 所有管理面字符串均经过无控制字符（含 \u0000）校验；所有管理面对象均为 z.strictObject。
export const slugSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/);
export const appSlugSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
export const capabilitySchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/);
export const apiKeyEnvVarSchema = z
  .string()
  .refine(
    (v) => v === "" || /^AI_GATEWAY_KEY_[A-Z0-9_]{1,64}$/.test(v),
    "凭据环境变量名须为空（无密钥直连）或以 AI_GATEWAY_KEY_ 开头的大写标识符",
  );
export const modelNameSchema = z
  .string()
  .min(1)
  .max(160)
  .refine((v) => !/[\s\u0000-\u001f\u007f]/.test(v), "模型名不能含空白或控制字符");

export const routeParamsSchema = z.strictObject({
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  max_tokens: z.number().int().min(1).max(1_000_000).optional(),
});

export const aiGatewayConfigSchema = z.strictObject({
  enabled: z.boolean(),
  defaultProviderId: z.uuid().nullable(),
  defaultCapability: capabilitySchema,
  strictModels: z.boolean(),
  updatedAt: z.iso.datetime(),
});

export const updateConfigRequest = z
  .strictObject({
    enabled: z.boolean().optional(),
    defaultProviderId: z.uuid().nullable().optional(),
    defaultCapability: capabilitySchema.optional(),
    strictModels: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, "至少提供一个要修改的配置项");

export const aiGatewayProviderSchema = z.strictObject({
  id: z.uuid(),
  slug: slugSchema,
  name: z.string(),
  baseUrl: z.string(),
  apiKeyEnvVar: apiKeyEnvVarSchema,
  credentialSet: z.boolean(),
  supportsStreamUsage: z.boolean(),
  models: z.array(modelNameSchema),
  isDefault: z.boolean(),
  referencedCapabilities: z.array(capabilitySchema),
  referencedByCount: z.number().int().min(0),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

export const createProviderRequest = z.strictObject({
  slug: slugSchema,
  name: z.string().min(1).max(64),
  baseUrl: z.string().min(1).max(2048),
  apiKeyEnvVar: apiKeyEnvVarSchema.optional(),
  supportsStreamUsage: z.boolean().optional(),
  models: z.array(modelNameSchema).max(500).optional(),
});

export const updateProviderRequest = z
  .strictObject({
    name: z.string().min(1).max(64).optional(),
    baseUrl: z.string().min(1).max(2048).optional(),
    apiKeyEnvVar: apiKeyEnvVarSchema.optional(),
    supportsStreamUsage: z.boolean().optional(),
    models: z.array(modelNameSchema).max(500).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, "至少提供一个要修改的字段");

export const discoverModelsRequest = z.strictObject({
  providerId: z.uuid().optional(),
  baseUrl: z.string().min(1).max(2048).optional(),
  apiKeyEnvVar: apiKeyEnvVarSchema.optional(),
});

export const discoverModelsResponse = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    latencyMs: z.number().int().min(0),
    models: z.array(z.string()),
    count: z.number().int().min(0),
  }),
  z.strictObject({
    ok: z.literal(false),
    latencyMs: z.number().int().min(0),
    kind: z.enum([
      "missing_credential",
      "auth_error",
      "not_found",
      "http_error",
      "timeout",
      "unreachable",
      "invalid_response",
    ]),
    status: z.number().int().min(100).max(599).optional(),
    reason: z.string(),
  }),
]);

export const upsertRouteRequest = z.strictObject({
  model: modelNameSchema,
  providerId: z.uuid().nullable().optional(),
  params: routeParamsSchema.optional(),
  note: z.string().max(120).optional(),
});

export const probeRouteRequest = z.strictObject({
  capability: capabilitySchema.optional(),
  model: modelNameSchema.optional(),
  providerId: z.uuid().nullable().optional(),
  params: routeParamsSchema.optional(),
});

export const probeRouteResponse = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    latencyMs: z.number().int().min(0),
    model: z.string(),
    responseId: z.string(),
  }),
  z.strictObject({
    ok: z.literal(false),
    latencyMs: z.number().int().min(0),
    kind: z.enum([
      "missing_credential",
      "provider_unconfigured",
      "http_error",
      "timeout",
      "unreachable",
      "invalid_response",
    ]),
    status: z.number().int().min(100).max(599).optional(),
    reason: z.string(),
  }),
]);

export const createAppRequest = z.strictObject({
  appSlug: appSlugSchema,
  displayName: z.string().min(1).max(64).optional(),
  quotaDaily: z.number().int().min(1).max(1_000_000_000).nullable().optional(),
});

export const updateAppRequest = z
  .strictObject({
    displayName: z.string().min(1).max(64).optional(),
    quotaDaily: z.number().int().min(1).max(1_000_000_000).nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, "至少提供一个要修改的字段");

export const aiGatewayRouteSchema = z.strictObject({
  capability: capabilitySchema,
  model: modelNameSchema,
  providerId: z.uuid().nullable(),
  params: routeParamsSchema,
  note: z.string(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

export const aiGatewayAppSchema = z.strictObject({
  id: z.uuid(),
  appSlug: appSlugSchema,
  displayName: z.string(),
  tokenPrefix: z.string(),
  quotaDaily: z.number().int().min(1).nullable(),
  tokensUsedToday: z.number().int().min(0),
  callsToday: z.number().int().min(0),
  lastUsedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

export const providerProbeSchema = z.strictObject({
  providerId: z.uuid(),
  slug: slugSchema,
  name: z.string(),
  baseUrl: z.string(),
  status: z.enum(["up", "down", "unconfigured", "unknown"]),
  httpStatus: z.number().int().min(100).max(599).nullable(),
  latencyMs: z.number().int().min(0).nullable(),
  checkedAt: z.string(), // ISO 8601，尚未探测时为空串
  reason: z.string(),
});

export const aiGatewayHealthSchema = z.strictObject({
  enabled: z.boolean(),
  overall: z.enum(["disabled", "unconfigured", "unknown", "healthy", "degraded", "down"]),
  totalProviders: z.number().int().min(0),
  okProviders: z.number().int().min(0),
  checkedAt: z.string(), // ISO 8601，尚未探测时为空串
  probes: z.array(providerProbeSchema),
});

const utcDaySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const usageQuery = z
  .strictObject({
    days: z.coerce.number().int().min(1).max(90).optional(),
    from: utcDaySchema.optional(),
    to: utcDaySchema.optional(),
    appSlug: appSlugSchema.optional(),
    capability: capabilitySchema.optional(),
  })
  .refine((v) => !(v.days !== undefined && (v.from !== undefined || v.to !== undefined)), "days 与 from/to 不可混传")
  .refine((v) => (v.from === undefined) === (v.to === undefined), "from 与 to 须成对提供");

export const usageSummarySchema = z.strictObject({
  since: utcDaySchema,
  until: utcDaySchema,
  days: z.number().int().min(1).max(90),
  summary: z.strictObject({
    totalCalls: z.number().int().min(0),
    errorCalls: z.number().int().min(0),
    promptTokens: z.number().int().min(0),
    completionTokens: z.number().int().min(0),
    totalTokens: z.number().int().min(0),
    uncountedStreamCalls: z.number().int().min(0),
  }),
  byAppDay: z.array(
    z.strictObject({
      appSlug: z.string(),
      day: utcDaySchema,
      calls: z.number().int().min(0),
      errorCalls: z.number().int().min(0),
      promptTokens: z.number().int().min(0),
      completionTokens: z.number().int().min(0),
      totalTokens: z.number().int().min(0),
    }),
  ),
});

export const usageRecordsQuery = z.strictObject({
  beforeId: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  appSlug: appSlugSchema.optional(),
  capability: capabilitySchema.optional(),
  outcome: z.enum(["ok", "error"]).optional(),
});

export const usageRecordSchema = z.strictObject({
  id: z.number().int().min(1),
  occurredAt: z.iso.datetime(),
  usageDay: utcDaySchema,
  appSlug: z.string(),
  path: z.string(),
  capability: z.string(),
  model: z.string(),
  providerSlug: z.string(),
  stream: z.boolean(),
  status: z.number().int().min(100).max(599),
  latencyMs: z.number().int().min(0),
  promptTokens: z.number().int().min(0),
  completionTokens: z.number().int().min(0),
  totalTokens: z.number().int().min(0),
  usageSource: z.enum(["upstream_body", "upstream_stream", "unavailable"]),
  note: z.string(),
  requestId: z.string(),
});

export const usageRecordsPageSchema = z.strictObject({
  records: z.array(usageRecordSchema),
  nextBeforeId: z.number().int().min(1).nullable(),
  hasMore: z.boolean(),
});

export const capabilitiesSchema = z.strictObject({
  app: z.string(),
  enabled: z.boolean(),
  capabilities: z.array(capabilitySchema),
  models: z.record(z.string(), z.string()),
  defaultCapability: capabilitySchema,
  strictModels: z.boolean(),
});

export const relayModelsSchema = z.strictObject({
  object: z.literal("list"),
  data: z.array(
    z.looseObject({
      id: z.string(),
      object: z.string(),
      owned_by: z.string().optional(),
    }),
  ),
});

// 中继请求体使用 z.looseObject：保留全部 OpenAI 及厂商扩展字段，同时校验顶层是对象且 model（若给出）为字符串。
export const relayBodySchema = z.looseObject({
  model: z.string().optional(),
  stream: z.boolean().optional(),
});
```

### 错误码表（`modules/ai-gateway/codes.ts`）

全部 14 个错误码均以 `ai_gateway_` 前缀命名，复用 `@nexus/http-kit` 的 `fail(c, status, code, message, details?)`，同步在 `apps/web/src/lib/failure.ts` 增加中文文案翻译：

- `ai_gateway_disabled` (503)
- `ai_gateway_provider_unconfigured` (503)
- `ai_gateway_provider_slug_taken` (409)
- `ai_gateway_provider_in_use` (409)
- `ai_gateway_provider_models_conflict` (409)
- `ai_gateway_default_capability_in_use` (409)
- `ai_gateway_app_exists` (409)
- `ai_gateway_token_invalid` (401)
- `ai_gateway_unknown_capability` (400)
- `ai_gateway_quota_exceeded` (429)
- `ai_gateway_overloaded` (503)
- `ai_gateway_payload_too_large` (413)
- `ai_gateway_upstream_unreachable` (502)
- `ai_gateway_upstream_timeout` (504)

## 数据库表与迁移方案

### 迁移计划

- 新增一条线性向前 SQL 迁移：`apps/api/drizzle/00XX_ai_gateway.sql`（当前主干最新为 `0022_data_map.sql`；Wave 2 并行开发 P1–P3 与 P5，具体序号在合并队列中由 `drizzle-kit generate` 按当时最大序号顺延生成，确保空库可重放、重放幂等，`pnpm gate:l2` 的 `migrate:check` 全绿）。
- 表定义全部住在 `modules/ai-gateway/schema.ts`，并在 `apps/api/drizzle.config.ts` / 数据库 schema 汇总中登记。

### 五张表结构

#### 1. `ai_gateway_providers`（上游供应商）

| 列 | 类型 | 可空 | 约束 / 索引 | 说明 |
|---|---|---|---|---|
| `id` | `uuid` | 否 | `PRIMARY KEY` | 内部稳定标识，路由与总配置外键引用它 |
| `slug` | `text` | 否 | `UNIQUE INDEX ai_gateway_providers_slug_lower_idx ON (lower(slug))` | 短名（如 `provider-a`），创建后不可变 |
| `name` | `text` | 否 | — | 显示名（1–64 码点） |
| `base_url` | `text` | 否 | — | 规范化 OpenAI 兼容根地址（无尾斜杠） |
| `api_key_env_var` | `text` | 否 | — | 凭据环境变量名（`""` 或 `AI_GATEWAY_KEY_*`） |
| `supports_stream_usage` | `boolean` | 否 | — | 是否自动注入 `stream_options.include_usage` |
| `models` | `jsonb` | 否 | `string[]` | 排序去重的模型清单目录；空数组表示自由手填 |
| `created_at` | `timestamptz` | 否 | — | 创建时间 |
| `updated_at` | `timestamptz` | 否 | — | 真变更时更新 |

#### 2. `ai_gateway_config`（网关总配置，全平台恰一行）

| 列 | 类型 | 可空 | 约束 | 说明 |
|---|---|---|---|---|
| `id` | `smallint` | 否 | `PRIMARY KEY`, `CHECK (id = 1)` | 单行保证（同 `inspection_config`） |
| `enabled` | `boolean` | 否 | — | 代码缺省 `false` |
| `default_provider_id` | `uuid` | 是 | `REFERENCES ai_gateway_providers(id) ON DELETE RESTRICT` | 缺省兜底供应商 |
| `default_capability` | `text` | 否 | — | 代码缺省 `"text"` |
| `strict_models` | `boolean` | 否 | — | 代码缺省 `false` |
| `updated_at` | `timestamptz` | 否 | — | 真变更时更新 |

#### 3. `ai_gateway_routes`（能力路由表）

| 列 | 类型 | 可空 | 约束 / 索引 | 说明 |
|---|---|---|---|---|
| `capability` | `text` | 否 | `PRIMARY KEY` | 小写归一化能力名（如 `text`/`vision`/`ocr`/`embedding`） |
| `provider_id` | `uuid` | 是 | `REFERENCES ai_gateway_providers(id) ON DELETE RESTRICT`, `INDEX ai_gateway_routes_provider_id_idx` | `NULL` 表示使用总配置 `default_provider_id` |
| `model` | `text` | 否 | — | 真实上游模型名 |
| `params` | `jsonb` | 否 | `{ temperature?, top_p?, max_tokens? }` | 缺省推理参数（补缺不覆盖） |
| `note` | `text` | 否 | — | 备注（≤ 120 码点，缺省空串） |
| `created_at` | `timestamptz` | 否 | — | 创建时间 |
| `updated_at` | `timestamptz` | 否 | — | 真变更时更新 |

#### 4. `ai_gateway_apps`（应用客户端、令牌散列与日配额）

| 列 | 类型 | 可空 | 约束 / 索引 | 说明 |
|---|---|---|---|---|
| `id` | `uuid` | 否 | `PRIMARY KEY` | 应用记录编号 |
| `app_slug` | `text` | 否 | `UNIQUE INDEX ai_gateway_apps_slug_lower_idx ON (lower(app_slug))` | 应用短名 |
| `display_name` | `text` | 否 | — | 展示名（缺省同 `app_slug`） |
| `token_hash` | `text` | 否 | `UNIQUE` | 令牌原文 SHA-256（64 位小写十六进制） |
| `token_prefix` | `text` | 否 | — | 令牌前 12 位（如 `nx_gw_a1b2c3`）用于掩码回显 |
| `quota_daily` | `bigint` | 是 | `CHECK (quota_daily IS NULL OR quota_daily > 0)` | UTC 每日总令牌上限，`NULL` 为不限 |
| `last_used_at` | `timestamptz` | 是 | — | 60 秒节流刷新 |
| `created_at` | `timestamptz` | 否 | — | 创建时间 |
| `updated_at` | `timestamptz` | 否 | — | 变更/轮换时间 |

#### 5. `ai_gateway_usage_records`（可靠用量账本）

| 列 | 类型 | 可空 | 约束 / 索引 | 说明 |
|---|---|---|---|---|
| `id` | `bigint`（Drizzle `mode: "number"`） | 否 | `GENERATED ALWAYS AS IDENTITY PRIMARY KEY` | 游标分页键与事件 `recordId`（安全整数，与 `event_log` 同口径） |
| `occurred_at` | `timestamptz` | 否 | `INDEX ai_gateway_usage_occurred_at_idx (occurred_at)` | 留存清扫索引 |
| `usage_day` | `text` | 否 | 联合索引见下 | UTC 自然日 `YYYY-MM-DD`，跨 PGlite/Postgres 零时区歧义 |
| `app_slug` | `text` | 否 | `INDEX ai_gateway_usage_app_day_idx (app_slug, usage_day)` | 当日配额查询覆盖索引；应用吊销后快照仍在 |
| `path` | `text` | 否 | — | 相对端点路径（如 `/chat/completions`） |
| `capability` | `text` | 否 | — | 命中的能力名（透传态为空串） |
| `model` | `text` | 否 | — | 实际发往上游的模型名（或上游回显模型名） |
| `provider_slug` | `text` | 否 | — | 实际命中供应商短名（快照） |
| `stream` | `boolean` | 否 | — | 是否流式 SSE 调用 |
| `status` | `integer` | 否 | — | 最终 HTTP 状态码（含上游 4xx/5xx、502/504、客户端先断 499） |
| `latency_ms` | `integer` | 否 | `CHECK (latency_ms >= 0)` | 端到端耗时毫秒 |
| `prompt_tokens` | `integer` | 否 | `CHECK (prompt_tokens >= 0)` | 输入令牌数 |
| `completion_tokens` | `integer` | 否 | `CHECK (completion_tokens >= 0)` | 输出令牌数 |
| `total_tokens` | `integer` | 否 | `CHECK (total_tokens >= 0)` | `prompt_tokens + completion_tokens` |
| `usage_source` | `text` | 否 | `CHECK (usage_source IN ('upstream_body','upstream_stream','unavailable'))` | 区分真实计数与上游未回报 |
| `note` | `text` | 否 | — | 备注（如 `coerced:foo->text`、`client_aborted`，≤ 120 码点） |
| `request_id` | `text` | 否 | — | 对账请求号 `x-request-id` |

另建联合索引 `ai_gateway_usage_day_app_idx (usage_day, app_slug)` 服务 `GET /usage` 范围聚合。

**数据库约束错误捕获**：删除供应商撞上外键约束、建供应商/建应用撞上唯一索引时，沿 `DrizzleQueryError` 的 `cause` 链识别 SQLSTATE `23505`（唯一冲突）与 `23001`/`23503`（外键 `RESTRICT` 拒绝，见 `AGENTS.md` 踩坑记录），分别翻译为 `409 ai_gateway_provider_slug_taken` / `ai_gateway_app_exists` / `ai_gateway_provider_in_use`，绝不漏成 500。

## EventLog 事件

全部 12 类事件定义在 `modules/ai-gateway/events.ts`，`source = "ai-gateway"`，全部通过 `EventLog.emit(tx, ...)` 与对应数据库写入在同一事务内落库（巡检跃迁事件单独 `emit`）：

1. `ai-gateway.config.updated`（无 `subject`）：`{ actorId, changes }`
2. `ai-gateway.provider.created`（`subject: providerId`）：`{ actorId, slug, name, baseUrl, apiKeyEnvVar, supportsStreamUsage, modelCount }`
3. `ai-gateway.provider.updated`（`subject: providerId`）：`{ actorId, slug, changes }`
4. `ai-gateway.provider.deleted`（`subject: providerId`）：`{ actorId, slug }`
5. `ai-gateway.route.upserted`（`subject: capability`）：`{ actorId, created, model, providerId, params }`
6. `ai-gateway.route.deleted`（`subject: capability`）：`{ actorId, capability }`
7. `ai-gateway.app.created`（`subject: appId`）：`{ actorId, appSlug, tokenPrefix, quotaDaily }`
8. `ai-gateway.app.updated`（`subject: appId`）：`{ actorId, appSlug, changes }`
9. `ai-gateway.app.token.rotated`（`subject: appId`）：`{ actorId, appSlug, tokenPrefix }`
10. `ai-gateway.app.revoked`（`subject: appId`）：`{ actorId, appSlug }`
11. `ai-gateway.relay.completed`（`subject: appSlug`）：`{ recordId, path, capability, model, providerSlug, stream, status, latencyMs, promptTokens, completionTokens, totalTokens, usageSource, note }`
12. `ai-gateway.health.changed`（无 `subject`）：`{ from, to, okProviders, totalProviders }`

每次 `emit` 前经过对应 `z.strictObject` 校验，任何多余键（如误塞 `apiKey`、`token`、`messages`）在发出前即被拦截；人触发事件信封携带 `traceId = c.get("requestId")`，中继事件信封携带中继请求的 `requestId`。

## 核心行为机制

### 1. 直连出站客户端（`outbound.ts`）

- 沿用 `modules/inspection/outbound.ts` 已实证的防代理劫持方案（`IN-27`、`B-049`）：统一用 `node:http` 与 `node:https` 的 `request`，每次请求构造独立 `new transport.Agent({ keepAlive: false })` 并在收场时 `agent.destroy()`，**绝不使用**全局 Agent 或内置 `fetch`，确保即便进程启用了 `NODE_USE_ENV_PROXY=1` / `--use-env-proxy` / `HTTP_PROXY` / `HTTPS_PROXY`，本机与内网上游仍 100% 直连。
- **`requestJson`**：用于后台巡检（5s / 64 KiB）、上游拉清单（10s / 1 MiB）、单令牌探针（30s / 64 KiB）。超时定时器经注入 `timers` 管理，失败抛出带 `kind`（`timeout | refused | aborted | too_large`）的 `OutboundError`。
- **`requestStream`**：用于 5 条中继端点。连接与总超时经 `timers` 管理，响应头到达后立即把 `IncomingMessage` 交付上层：
  - 若 `content-type` 含 `text/event-stream`：包成 Web `ReadableStream<Uint8Array>`，监听 `res.on("data")` 边收边 `controller.enqueue(chunk)` 同时喂给 `SseUsageParser`，尊重 `ReadableStream` 背压（`res.pause()`/`res.resume()`）与 `cancel()`（下游断开时立刻 `upstreamReq.destroy()` + `res.destroy()`）。
  - 否则（JSON 响应）：有界收集至 `maxResponseBytes`（32 MiB），解析 `usage` 字段，返回完整正文与原始状态码。
- **中止联动**：将 `c.req.raw.signal` 与模块 `shutdownController.signal` 通过 `AbortSignal.any(...)` 合成单一中止信号，任一端触发立即销毁上游请求、清理定时器、销毁 Agent、释放并发租约。

### 2. 流式 SSE 增量令牌捕获（`sse-usage.ts`）

解决 `B-012` 流式恒记零缺陷的精确流程：

1. **请求改写**：对 `/chat/completions` 与 `/completions`，若 `obj.stream === true` 且目标供应商 `supportsStreamUsage === true`：
   - 若 `obj.stream_options` 不存在，设为 `{ include_usage: true }`；
   - 若 `obj.stream_options` 是普通对象，合并为 `{ ...obj.stream_options, include_usage: true }`。
   - `/responses` 原生在 `response.completed` 携带 `response.usage`，无需注入 `stream_options`。
2. **零缓冲边推边解析（`createSseUsageParser()`）**：
   - 使用 `new TextDecoder("utf-8")`（`{ stream: true }`）按行切分 `\r\n` / `\n`，维护单行缓冲上限 256 KiB（超长数据行如内嵌大段 base64 直接丢弃该行解析、不影响下游字节透传）。
   - 仅处理以 `data:` 开头的行，忽略 `data: [DONE]` 与空行，安全 `JSON.parse`：
     - 若存在合法对象 `parsed.usage`：提取 `promptTokens = nonNegInt(usage.prompt_tokens ?? usage.input_tokens)`、`completionTokens = nonNegInt(usage.completion_tokens ?? usage.output_tokens)`，记 `hasUsage = true`（保留流中**最后一次**非空 `usage`，兼容累积上报的厂商）。
     - 若 `parsed.type === "response.completed"` 且 `parsed.response?.usage` 存在：同上提取 `input_tokens` / `output_tokens`，记 `hasUsage = true`。
     - 若 `typeof parsed.model === "string"` 且非空，记录上游回显 `model`。
   - 流正常结束或中途结束后调 `parser.finish()`（刷出 `TextDecoder` 尾字节与最后一行）：
     - `hasUsage === true` → `usageSource = "upstream_stream"`，写入精确 `promptTokens`、`completionTokens`、`totalTokens`；
     - `hasUsage === false` → `usageSource = "unavailable"`，令牌数记 0，并在 `GET /usage` 的 `uncountedStreamCalls` 中显式计入。

### 3. 有界并发闸与流式全生命周期占槽（`semaphore.ts` + `relay.ts`）

- 每次中继在进入上游前调用 `lease = await semaphore.acquire(combinedSignal)`：
  - 当前 `inFlight < maxConcurrency`：立得租约；
  - 否则若 `waitQueue.length < maxQueued`（缺省 32）：入队等待；若等待期间 `combinedSignal` 触发中止，立即从队列移除并抛 `aborted`；
  - 否则队列满：立即回 503 `ai_gateway_overloaded`，不进入上游、不占资源。
- **关键不变式（修复旧版 `ai_gateway.py` 漏洞）**：租约 `lease.release()` 是幂等函数，**仅**在非流式响应体收完、流式 `ReadableStream` 正常 `end`/错误 `error`/下游 `cancel()`、或上游建连失败时在 `finally` 中释放——流式连接持续期间始终占槽，彻底防止慢流撑爆内存。
- **记账收口**：无论非流式结束、流式结束、下游提前断开（`note: "client_aborted"`）或上游 4xx/5xx/502/504，收尾回调只执行一次（`recorded` 幂等标志），在单事务内插入 `ai_gateway_usage_records` 并发 `ai-gateway.relay.completed`；若落库异常捕获并记结构化错误日志（带统计数字，不含正文与密钥），绝不抛出未捕获拒绝，且保证并发槽必释放。

### 4. 后台巡检与留存清扫（`prober.ts` + `usage.ts`）

- **`Prober`**：照 `modules/inspection/prober.ts` 结构实现，维护内存 `HealthSnapshot`：
  - 目标解析：读内存配置快照 + 供应商与路由快照；若 `!config.enabled` → 停定时器、重置快照为 `overall: "disabled"`；否则收集全部路由解析出的去重供应商（路由表空且 `defaultProviderId !== null` 时取缺省供应商），目标数为 0 → 停定时器、快照置 `overall: "unconfigured"`。
  - 每轮探测：对目标集合按至多 4 路并发执行 `GET <baseUrl>/models`（5s 超时，64 KiB 上限；`apiKeyEnvVar` 非空但环境缺失者直接标 `unconfigured` 不发请求）。本轮全部结束后再经 `timers.set(..., 60_000)` 约下一轮（不叠拍）。
  - 跃迁事件：维护 `lastOverall`，首轮结束只建基线，此后每次 `nextOverall !== lastOverall` 时发一条 `ai-gateway.health.changed`。
  - 唤醒触发：`start()`、以及 `config`/`providers`/`routes` 真变更提交事务后调 `prober.wake()`（在跑则置 `again=true` 轮末补跑）。
- **留存清扫器**：`start()` 预约每日一轮（24h 节拍）经 `timers.set`，分批（每批 5000 行）删除 `occurred_at < now - retentionDays` 的旧 `ai_gateway_usage_records`，不删 `event_log`；关停时清定时器。

### 5. 平台关停（`shutdown()`）

次序与 `inspection.service.shutdown()` 一致：
1. 置 `stopping = true`（新中继立回 503 `ai_gateway_disabled`）；
2. 清 `prober` 与 `sweeper` 定时器；
3. `shutdownController.abort()` 中止所有在途巡检与中继上游连接；
4. 经注入 `timers` 登记等待定时器，至多等 `shutdownWaitMs`（2000 ms）待在途任务收场后清掉等待定时器；
5. 返回时 `timers.pendingCount() === 0`。

## 管理界面设计（ADR 0004）

### 路由与侧栏入口

- **路由路径**：`/ai-gateway`（`apps/web/src/routes/ai-gateway.tsx`），管理员专用页面。非管理员访问渲染 `<AdminRequired title="AI 网关" />`，**不挂载**取数子组件，零管理请求发出。
- **侧栏导航**：在 `apps/web/src/components/app-sidebar.tsx` 的「平台」组（紧接「设置」下方）加一项 `{ to: "/ai-gateway", label: "AI 网关", icon: Network, exact: false, adminOnly: true, badge: AiGatewayNavBadge }`。
- **侧栏状态徽章 `AiGatewayNavBadge`**：仅管理员挂载；进站取一次 `GET /api/v1/ai-gateway/health`，此后每 60 秒静默刷新，渲染 `StatusBadge` 圆点或紧凑计数（`healthy` 绿、`degraded` 琥珀、`down` 红、`disabled`/`unconfigured`/`unknown` 中性；拉取失败保持中性不报错条，悬停 `title` 写明「已联通 N/M 家上游」或对应状态）。

### 页面结构与视觉规范

遵循 [ADR 0004](../../adr/0004-视觉语言.md)：仅用 `@nexus/ui-kit` 既有组件（`PageHeader`、`PageBody wide`、`Panel`、`Button`、`ConfirmButton`、`CopyButton`、`Switch`、`TextInput`、`SelectInput`、`Dialog`、`Notice`、`StatusBadge`、`ItemList`、`InlineCode`），**零**硬编码色值/`px`/`dark:`/`style=`，**零**浏览器原生弹窗，时间一律走 `formatLocalTime`。

- **页头 `PageHeader`**：标题「AI 网关」，描述「应用持令牌、平台管钥匙与能力路由」，右侧动作区放总开关控制（启用时为红色轮廓 `ConfirmButton`「停用网关」，二击确认提示「停用后所有应用调用将立即返回 503」；停用时为主按钮「启用网关」）。
- **顶部概览条（`Panel`）**：
  - 总体健康徽章 + 各被探测上游的状态胶囊（显示供应商名、状态、延迟 `ms` 与失败原因、上次巡检时刻 `formatLocalTime`）。
  - 可折叠 `<details>`「应用接入指引」：展示只读 `InlineCode` + `CopyButton`：
    - 中继根地址：`<当前域名>/api/v1/ai-gateway/relay`
    - 能力探查地址：`<当前域名>/api/v1/ai-gateway/capabilities`
    - 说明应用 `model` 字段填写能力名（如 `text`），`Authorization: Bearer <应用令牌>`；**不出现**任何服务器路径或 `.jsonl`。
- **三页签切换栏**（水平标签按钮组，受控状态支持 URL search 参数 `?tab=providers|routes|apps`，窄屏可横向换行）：
  1. **供应商（`providers`）**：
     - 顶栏「+ 新增供应商」按钮打开 `Dialog`；统一卡片列表展示每家供应商：`name` + `slug`、`默认` 徽章、`引用中（N）` 徽章、`baseUrl`、`apiKeyEnvVar` 与 `已配`/`未配`/`无密钥` 徽章、流式用量 `Switch`、模型清单标签与编辑框。
     - 行内引导句：「上游密钥须放在运行平台进程的环境变量里，变量名以 `AI_GATEWAY_KEY_` 开头，这里只填变量名（本机无鉴权服务可留空）」。
     - 每卡操作：「检测并拉取模型」（调用 `discover-models` 传当前表单值，成功自动回填模型清单并常显 `✓ 联通 · <ms>ms · 拉取 N 个模型`，失败常显中文指引）、「设为默认」、「保存」、「删除」（被引用或为默认时禁点并常显原因；未引用时走两步 `ConfirmButton`）。
  2. **模型路由（`routes`）**：
     - 策略条：`defaultCapability` 下拉 + `strictModels` `Switch`（说明「开启后未登记的能力名直接回 400，不自动回落默认能力」）。
     - 能力路由列表：默认展示 4 个建议槽位（`text`、`vision`、`ocr`、`embedding`）加已有自定义能力 + 「+ 新增能力」按钮。
     - 每行控件：能力名、供应商下拉（「默认（<缺省供应商名>）」或具体供应商）、模型控件（所选供应商模型清单非空时渲染 `SelectInput`，为空时渲染 `TextInput`，切换供应商自动联动刷新）、结构化数字输入（`temperature` / `top_p` / `max_tokens`）、用途备注、「测试 (1 token)」按钮（传表单现值调 `routes/probe`，常显 `✓ <ms>ms · <model>` 或 `✗ <reason>`）、「保存」、两步「删除」。
  3. **应用与用量（`apps`）**：
     - **应用令牌与日配额卡**：「+ 签发应用令牌」弹窗（`appSlug` 附 `GET /api/v1/projects` 工程短名候选下拉 + 允许手填、`displayName`、可选 `quotaDaily`）；签发或轮换成功后顶部常显一次性 `Notice` + `CopyButton` 展示明文令牌（标明「仅显示一次，离开或刷新后不可再查看」）；列表展示应用名与 `appSlug`、掩码前缀 `nx_gw_…`、今日已用（`callsToday 次 · tokensUsedToday tok`）、日配额数字框（空=不限）与「保存配额」、两步 `ConfirmButton`「轮换」与「吊销」。
     - **用量汇总与明细卡**：时间范围按钮（近 7 天 / 14 天 / 30 天）+ 按应用/能力筛选；汇总指标条（总调用、失败数、输入/输出/总令牌，若 `uncountedStreamCalls > 0` 常显提示条说明其中流式上游未回报条数）；`应用 × 日期` 矩阵表（外层 `overflow-x-auto` 保 430px 窄屏不破版）；下方 `ItemList` 展示近期调用明细与「加载更多」游标翻页（每行显时刻、应用、能力 → 模型、流式徽章、状态码徽章、耗时、令牌数或「上游未回报」、请求号）。

### 前端文件拆分（均 ≤ 400 行）

| 文件 | 职责 |
|---|---|
| `apps/web/src/routes/ai-gateway.tsx` | 路由壳、管理员闸、页头与三页签装配 |
| `apps/web/src/lib/ai-gateway.ts` | 纯函数：健康态文案/色调映射、表单差异计算、400 字段路径翻译、用量矩阵构造、URL 预设 |
| `apps/web/src/lib/ai-gateway.test.ts` | 上述纯函数全表驱动单测 |
| `apps/web/src/lib/use-ai-gateway.ts` | TanStack Query / 状态管理与失败保底（刷新 500 保留已有视图并常显 `Notice`） |
| `apps/web/src/components/ai-gateway/nav-badge.tsx` | 侧栏 60 秒轮询健康指示灯 |
| `apps/web/src/components/ai-gateway/overview-bar.tsx` | 总体健康摘要条与可折叠接入指引 |
| `apps/web/src/components/ai-gateway/providers-tab.tsx` | 供应商卡片列表、新增弹窗、表单现值模型拉取 |
| `apps/web/src/components/ai-gateway/routes-tab.tsx` | 策略条、能力路由列表、联动模型选择与 1-token 探针 |
| `apps/web/src/components/ai-gateway/apps-tab.tsx` | 应用令牌签发弹窗、一次性令牌揭示条、配额与轮换/吊销 |
| `apps/web/src/components/ai-gateway/usage-section.tsx` | 汇总指标、应用×日矩阵与近期调用游标列表 |
| `apps/web/e2e/ai-gateway.spec.ts` | 真实入口端到端走查（`GW-56`） |

## 性能预算与例外

遵循 [`docs/charter.md`](../../charter.md) §10.3 与 [ADR 0007](../../adr/0007-新建工程的耗时与预算例外.md)：

| 类别 | 路由 | 预算 | 说明 |
|---|---|---|---|
| 管理读接口 | `GET /config`、`/providers`、`/routes`、`/apps`、`/health`、`/usage`、`/usage/records`、`/capabilities` | p95 ≤ 100 ms | 全部纯库查询或内存快照读取，**零上游网络调用** |
| 管理写接口 | `PATCH /config`、`POST/PATCH/DELETE /providers`、`PUT/DELETE /routes`、`POST/PATCH/DELETE /apps`、`/rotate` | p95 ≤ 200 ms | 单事务写库 + 发事件 |
| 低频探测例外（ADR 0007） | `POST /providers/discover-models` | 单次硬上界 10.5 s（10s 超时 + 收尾） | 管理员按需点「检测并拉取模型」，同步语义直观 |
| 低频探测例外（ADR 0007） | `POST /routes/probe` | 单次硬上界 30.5 s（30s 超时 + 收尾） | 管理员按需点「测试 (1 token)」，与 `assistants/{id}/probe` 同口径 |
| 中继转发路径 | `POST /relay/*`、`GET /relay/models` | 网关自身附加开销（鉴权+配额+改写）p95 ≤ 50 ms；端到端由上游决定（上限 600 s） | 零同步阻塞、流式零缓冲 |

## Wave 2 并行任务拆分与验收矩阵

### 任务拆分（非重叠 `scope`，契约先行解耦前后端）

| 任务 | 所有者方向 | 依赖 | 严格 `scope` | 产出与完成标准 |
|---|---|---|---|---|
| **W2-P5-BE** | 后端模块、迁移、契约与集成测试 | 本设计定稿 | `modules/ai-gateway/**`、`apps/api/package.json`、`pnpm-lock.yaml`、`apps/api/drizzle/00XX_ai_gateway.sql`、`apps/api/drizzle/meta/**`、`apps/api/src/{ai-gateway-module,app,compose,compose-types,config,contract-sources,main,shutdown}.ts`、`apps/api/src/ai-gateway-contract.test.ts`、`apps/api/src/ai-gateway-*.integration.test.ts`、`apps/api/src/ai-gateway-perf.perf.test.ts`、`apps/api/src/testing/{ai-gateway-stage,ai-gateway-proxy-child,boot-options,kit}.ts`、`packages/http-kit/src/responses.ts`、`packages/api-client/**`、`infra/nginx/edge.conf.example` | `pnpm contracts` 一致、`pnpm verify` 全绿、50+ 集成与单测覆盖 `GW-01`–`GW-50`、独立审查通过 |
| **W2-P5-FE** | 管理页面 `/ai-gateway`、侧栏徽章与 E2E | `W2-P5-BE` 的契约产物（`@nexus/api-client`）落定后即并行开工 | `apps/web/src/routes/ai-gateway.tsx`、`apps/web/src/routeTree.gen.ts`、`apps/web/src/components/app-sidebar.tsx`、`apps/web/src/components/ai-gateway/**`、`apps/web/src/lib/{ai-gateway,ai-gateway.test,use-ai-gateway,failure}.ts`、`apps/web/e2e/ai-gateway.spec.ts`、`apps/web/playwright.config.ts`、`apps/web/e2e/run.ts` | `pnpm gate:l0` + `@nexus/web` `typecheck`/`test`/`build` + `ai-gateway.spec.ts` 全绿、ADR 0004 静态扫 0 违规 |

*(Playwright 编排提示：`ai-gateway.spec.ts` 同样改动全平台配置，照 `inspection.spec.ts` 纳入 `chromium-platform` 串行项目并在 `webServer` 中拉起 `node modules/ai-gateway/testing/fake-upstream.ts` 独立进程，给 API 进程注入 `AI_GATEWAY_KEY_E2E` 测试变量，互不干扰并发主套件。)*

### 验收矩阵（逐条对应 `GW-01`–`GW-56`）

| 规格条目 | 验收层级 | 对应测试文件 |
|---|---|---|
| `GW-01`、`GW-02`（形状/无明文键） | 契约 + 集成 | `apps/api/src/ai-gateway-contract.test.ts`、`ai-gateway-guards.integration.test.ts` |
| `GW-03`、`GW-04`、`GW-05`、`GW-06` | 集成 + 架构闸 | `ai-gateway-guards.integration.test.ts`、`pnpm run arch` |
| `GW-07`、`GW-08`、`GW-09`、`GW-10`、`GW-11`、`GW-12`、`GW-13`、`GW-14` | 单元 + 集成 | `modules/ai-gateway/rules.test.ts`、`ai-gateway-config.integration.test.ts`、`ai-gateway-providers.integration.test.ts` |
| `GW-15`、`GW-16`、`GW-17` | 单元 + 集成 | `modules/ai-gateway/rules.test.ts`、`ai-gateway-discover.integration.test.ts`、`ai-gateway-secrets.integration.test.ts` |
| `GW-18`、`GW-19`、`GW-20`、`GW-21`、`GW-22`、`GW-23`、`GW-24` | 单元 + 集成 | `modules/ai-gateway/rules.test.ts`、`ai-gateway-routes.integration.test.ts`、`ai-gateway-probe.integration.test.ts` |
| `GW-25`、`GW-26`、`GW-27`、`GW-28`、`GW-29`、`GW-30`、`GW-31` | 单元 + 集成 | `modules/ai-gateway/tokens.test.ts`、`ai-gateway-apps.integration.test.ts`、`ai-gateway-quota.integration.test.ts` |
| `GW-32`、`GW-33`、`GW-34`、`GW-35`、`GW-36`、`GW-37`、`GW-38`、`GW-39`、`GW-40` | 单元 + 集成（含代理绕过子进程） | `modules/ai-gateway/{sse-usage,semaphore}.test.ts`、`ai-gateway-relay.integration.test.ts`、`ai-gateway-stream.integration.test.ts`、`ai-gateway-proxy.integration.test.ts` |
| `GW-41`、`GW-42`、`GW-43`、`GW-44`、`GW-45` | 单元 + 集成（假定时器） | `modules/ai-gateway/rules.test.ts`、`ai-gateway-health.integration.test.ts`、`ai-gateway-lifecycle.integration.test.ts` |
| `GW-46`、`GW-47`、`GW-48`、`GW-49`、`GW-50` | 单元 + 集成 | `modules/ai-gateway/events.test.ts`、`ai-gateway-usage.integration.test.ts`、`ai-gateway-events.integration.test.ts` |
| `GW-51`、`GW-52`、`GW-53`、`GW-54`、`GW-55`、`GW-56` | 单元 + 端到端 + 量测 | `apps/web/src/lib/ai-gateway.test.ts`、`apps/web/e2e/ai-gateway.spec.ts`、`apps/api/src/ai-gateway-perf.perf.test.ts` |

## 遗留与后续演进（不阻塞 P5）

- **多实例配置广播**：与 `inspection` 模块同理，当前单进程内存快照在提交事务后立刻更新；未来多实例部署时可增加 PostgreSQL `LISTEN/NOTIFY` 或短周期快照刷新。
- **按应用精细路由/模型白名单**：当前全平台共用一份能力路由表（忠实于 `C003`/`C004`）；如后续需要按应用灰度不同模型，可在不破坏既有接口的前提下增加可选的 `app_slug` 覆盖路由表。
- **G5 评测集与自动晋级**：本片交付「换模型只改配置」的路由底座与用量可观测性；任务书 G5 中的评测集跑分与自动晋级将在控制芯核之后的独立切片接入 `PUT /api/v1/ai-gateway/routes/{capability}`。
