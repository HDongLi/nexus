# 模块卡：AI 网关（`modules/ai-gateway`）

| 项 | 内容 |
|---|---|
| 规格 | [`docs/spec/ai-gateway.md`](../../docs/spec/ai-gateway.md)（`GW-01`–`GW-50`） |
| 设计 | [`docs/changes/2026-12-06-prod-face/design-p5-ai-gateway.md`](../../docs/changes/2026-12-06-prod-face/design-p5-ai-gateway.md) |
| 唯一出口 | `modules/ai-gateway/index.ts`（`@nexus/ai-gateway`） |
| 依赖边界 | 仅依赖 `@nexus/event-log`、`@nexus/db`、`@nexus/http-kit`、`@nexus/contracts`、`@nexus/timers`、`drizzle-orm`、`hono`、`@hono/zod-openapi`、`zod` 与 Node 内建模块；零依赖其他业务模块 |

## 职责

- **上游供应商与总配置**：统一单表维护所有 OpenAI 兼容上游供应商与平台单行总配置；上游凭据仅引用环境变量名（`AI_GATEWAY_KEY_*` 或空串无密钥直连），绝不存库、不回响应、不进事件与日志；支持按表单现值拉取多形态上游模型清单（OpenAI/Ollama/裸数组）。
- **能力路由与单令牌探针**：应用只传抽象能力名（如 `text`、`vision`、`ocr`、`embedding`），网关按路由表改写真实上游模型并补缺默认参数（不覆盖显式传参）；支持目录权威双向校验与 1-token 表单现值探针。
- **应用令牌与日配额**：签发 `nx_gw_` 前缀 256 位随机熵 Bearer 令牌（仅签发/轮换返回一次明文，库内只存 SHA-256 散列与前 12 位前缀），恒时鉴权并拒收非 ASCII/畸形令牌，按 UTC 自然日实时执行日配额，60 秒节流刷新 `lastUsedAt`。
- **OpenAI 兼容中继与零缓冲流式透传**：显式提供 5 条 `/api/v1/ai-gateway/relay/*` 与 `/capabilities`，直连出站绕过系统代理与 `NODE_USE_ENV_PROXY=1`，自动注入 `stream_options.include_usage` 并增量解析 SSE/Responses 用量，有界并发信号量在流式全生命周期内持槽，下游断开立即中止上游并释槽。
- **后台异步巡检与可靠账本**：经 `@nexus/timers` 定时有界并发探测去重上游供应商，健康读接口纯读内存快照零网络阻塞；每次中继在单事务内同时写 Postgres 用量账本并发 `EventLog` 事件；每日定时器分批清理过期明细。

## 数据表（5 张）

- `ai_gateway_providers`：上游供应商单表（`lower(slug)` 唯一索引）
- `ai_gateway_config`：单行总配置（`id = 1` 约束，`default_provider_id` `ON DELETE RESTRICT`）
- `ai_gateway_routes`：能力路由表（主键 `capability`，`provider_id` `ON DELETE RESTRICT`）
- `ai_gateway_apps`：应用令牌散列与日配额（`lower(app_slug)` 唯一、`token_hash` 唯一）
- `ai_gateway_usage_records`：可靠用量账本（`GENERATED ALWAYS AS IDENTITY` 主键，覆盖 `(app_slug, usage_day)`、`(usage_day, app_slug)` 与 `(occurred_at)` 索引）

## 路由（25 条）与中继守卫

- 管理面（`aiGatewayContract`，19 条 `admin`）：`/config`、`/providers`（含 `/{providerId}`、`/discover-models`）、`/routes`（含 `/{capability}`、`/probe`）、`/apps`（含 `/{appId}`、`/{appId}/rotate`）、`/usage`、`/usage/records`、`/health`。
- 应用侧（`aiGatewayRelayContract`，6 条 `public`）：`/capabilities`、`/relay/models`、`/relay/chat/completions`、`/relay/embeddings`、`/relay/completions`、`/relay/responses`。
- `relayGuard` 挂在 `accessGuard` 与 `jsonBodyGuard` 之间：先验 Bearer 应用令牌回 401（零正文读取），再经 `hono/body-limit` 无损限体（超限回 413），认证上下文写入以单请求 Hono `Context` 实例为键的模块私有 `WeakMap`。

## EventLog 事件（12 类，`source = "ai-gateway"`）

`ai-gateway.config.updated`、`ai-gateway.provider.created`、`ai-gateway.provider.updated`、`ai-gateway.provider.deleted`、`ai-gateway.route.upserted`、`ai-gateway.route.deleted`、`ai-gateway.app.created`、`ai-gateway.app.updated`、`ai-gateway.app.token.rotated`、`ai-gateway.app.revoked`、`ai-gateway.relay.completed`、`ai-gateway.health.changed`。

## 环境变量（`apps/api/src/config.ts`）

- `AI_GATEWAY_CONCURRENCY`（1–128，缺省 `4`）
- `AI_GATEWAY_RELAY_TIMEOUT_SECONDS`（10–3600，缺省 `600`）
- `AI_GATEWAY_MAX_BODY_MIB`（1–128，缺省 `20`）
- `AI_GATEWAY_USAGE_RETENTION_DAYS`（7–3650，缺省 `90`）
- 上游密钥按供应商 `apiKeyEnvVar`（`^AI_GATEWAY_KEY_[A-Z0-9_]{1,64}$`）实时从进程环境只读查询。
