# 规格：AI 网关

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-06 |
| 状态 | 提案定稿候选，待审查（随生产面第 5 片 P5 立项） |
| 对应 | 变更 [`docs/changes/2026-12-06-prod-face/design-p5-ai-gateway.md`](../changes/2026-12-06-prod-face/design-p5-ai-gateway.md)；旧路由 `R145–R151`、`R153–R159`（共 14 条 `kernel`）与已退役路由 `R152`（`retire`）；待办 `B-010`、`B-012`；任务书目标 G5、主张 P10、实弹条款 1/2/6/7/9/15 |
| 读者 | 实现代理照它做，审查代理照它验，对账代理照它比 |

## 它管什么

管平台面向托管应用与内部服务的集中式 **AI 网关**（模型中继、能力路由、供应商管理、应用令牌与配额、后台健康巡检、可靠事件与用量账本、管理员控制台）：

- **上游供应商管理**：统一单表维护所有 OpenAI 兼容上游供应商（含缺省兜底供应商）；凭据采用**环境变量名引用**（`AI_GATEWAY_KEY_*`），不存明文密钥、不进接口响应与事件日志；支持按表单现值拉取上游模型清单。
- **能力路由表与探针**：应用请求时 `model` 字段填写**能力名**（如 `text`、`vision`、`ocr`、`embedding`），网关按路由表改写为真实上游模型并补齐缺省推理参数；换模型只需改平台路由配置，无需改应用代码（任务书 G5、P10）；支持按表单现值发 1-token 连通探针先测再存。
- **应用令牌与日配额**：平台为每个应用签发独立 Bearer 令牌（库内只存 SHA-256 散列与展示前缀，明文仅签发/轮换时返回一次）；支持按应用设置 UTC 日令牌配额，轮换与吊销即时生效。
- **OpenAI 兼容中继与流式透传**：对托管应用提供 OpenAI 兼容代理端点（`/chat/completions`、`/embeddings`、`/completions`、`/responses`、`/models`）及只读能力探查端点（`/capabilities`）；支持非流式与 SSE 流式零缓冲透传、自动请求并解析流式尾块 token 用量（解决 `B-012` 流式恒记零缺陷）、有界并发闸与排队保护、全链路绕过系统代理直连上游。
- **后台异步健康巡检**：通过 `@nexus/timers` 定时异步探测路由所涉上游供应商，健康读接口只读缓存，绝不在请求路径阻塞（解决 `B-012` 同步串行探测缺陷）。
- **可靠事件与用量账本**：每次中继完成/失败/中止均在单事务内写 Postgres 用量账本表并发 `EventLog` 事件，彻底替代旧版易丢的 `.jsonl` 文本流水与路径外露（解决 `B-010`、`B-012`）；支持按应用×日期聚合查询与分页明细查询。
- **管理界面**：独立的管理员页面 `/ai-gateway` 与侧栏健康指示灯徽章，遵循 [ADR 0004](../adr/0004-视觉语言.md)。

**明确不管**：

- 开发者 AI 会话、沙盒与助手进程管理（归 [`docs/spec/ai-sessions.md`](ai-sessions.md) 与 `modules/sessions`）。
- 消息凭据安检规则层与模型层（归 [`docs/spec/inspection.md`](inspection.md) 与 `modules/inspection`）。
- 模型评测集与自动晋级流水线（任务书 G5 的评测后半留作独立切片，本片交付模型无关的路由表与无感切换基础设施）。
- 按币种折算单价、财务账单导出、多租户计费结算。
- 提示词/回复正文落库或语义缓存（网关严禁记录请求与响应正文）。
- 兼容旧系统的 `/api/ai-gateway/*` 非版本化路径（托管应用切换时仅改一处 `base_url` 配置指向 `/api/v1/ai-gateway/relay`）。

## 术语

| 词 | 意思 |
|---|---|
| 供应商（Provider） | 一个提供 OpenAI 兼容 HTTP 接口的上游服务（云端模型服务或内网本地推理服务），包含唯一短名、接口根地址、凭据环境变量名、模型清单目录与流式用量选项 |
| 缺省供应商 | 总配置中 `defaultProviderId` 指向的那一家供应商：路由条目未显式指名供应商时，或路由表为空进入透传态时，流量兜底发往它 |
| 凭据环境变量名 | 指向运行平台进程环境变量的标识，允许空串（无密钥直连本地引擎）或以 `AI_GATEWAY_KEY_` 开头的合法大写标识符；密钥正文只存于服务器进程环境，绝不入库 |
| 能力名（Capability） | 平台与应用之间约定的抽象能力标识（如 `text`、`vision`、`ocr`、`embedding`），遵循小写字母/数字/短横线/下划线规范；应用只声明能力名，不绑定具体模型 |
| 能力路由（Route） | 一条「能力名 → 具体模型 + 目标供应商（或缺省） + 缺省参数（`temperature`/`top_p`/`max_tokens`） + 备注」的映射 |
| 严格模式（`strictModels`） | 开启后，当路由表非空且调用方传入的 `model` 不是已登记能力名时直接回 400 拒绝；关闭时宽限改写为 `defaultCapability` 并在账本备注 `coerced:<原值>-><缺省能力>` |
| 目录权威 | 当目标供应商（含缺省供应商）维护了非空模型清单时，指向该供应商的路由所选 `model` 必须属于该清单，防止手填拼写错误 |
| 应用令牌（App Token） | 平台为单个应用签发的 Bearer 凭据，格式 `nx_gw_<43位base64url>`（256 位随机熵）；数据库仅存 SHA-256 散列与前 12 位前缀用于掩码展示 |
| 日配额（`quotaDaily`） | 单个应用在单个 UTC 自然日（`YYYY-MM-DD`）允许消耗的总令牌数上限（`promptTokens + completionTokens`）；`null` 表示不限 |
| 探针（1-token Probe） | 管理员在路由界面点「测试」时，按**表单现值**向上游 `/chat/completions` 发送 `max_tokens: 1` 的最小对话请求，验证模型名、凭据与参数是否真实可用 |
| 巡检（Health Prober） | 后台定时器每 60 秒对活跃路由涉及的去重上游供应商执行 `GET <baseUrl>/models` 连通探测，刷新进程内健康快照供界面与侧栏指示灯读取 |
| 用量来源（`usageSource`） | 标识一条用量记录的令牌数来源：`upstream_body`（非流式响应体）、`upstream_stream`（流式 SSE 尾块或 `response.completed` 事件）、`unavailable`（上游未返回用量或响应前失败/中止） |
| 管理员 | 身份模块中 `isAdmin` 为真的账号（身份规格 I-27）；本片全部管理路由仅限管理员 |

下文的「任务书」指 [`docs/charter.md`](../charter.md)；`R` 编号来自 [`docs/parity/routes.csv`](../parity/routes.csv)；`B` 编号来自 [`docs/parity/backlog.md`](../parity/backlog.md)；`I`、`IN` 编号分别来自身份与安检规格；`C003`/`C004` 为旧仓平台契约登记表中的能力路由与模型名纪律。旧仓参照文件为 `server/nexus_server/prod/ai_gateway.py`、`server/tests/test_ai_gateway.py`、`server/web/prod.html` 与 `docs/BUGS.md`（仅用于提炼行为，实现代理不读旧仓）。

## 通用约定与形状

验收沿用四类测试：**单元测试**（纯函数与校验规则，不碰数据库）、**集成测试**（进程内数据库 PGlite 打真路由与真本地假上游）、**契约测试**（核对生成的 OpenAPI 3.1 文档）、**端到端测试**（Playwright 真浏览器 + 真 Cookie + 独立进程假上游）。

通用测试约定：

- 所有涉及上游 HTTP 通信的测试均使用仓内自带的**假上游服务**（`modules/ai-gateway/testing/fake-upstream.ts`），支持编排非流式 JSON、带/不带 `usage` 尾块的 SSE 流、Ollama/OpenAI/裸数组模型清单、401/403/404/500、人为挂起与中途断流，并记录收到的请求头与请求体供断言。
- 所有涉及定时巡检、超时、留存清扫的测试均使用注入的时钟 `now` 与 `@nexus/timers` 假定时器拨表，不睡固定时长。
- 编号均为 UUID（除自然主键 `capability` 与递增整数流水编号 `usageRecord.id` 外）；时间均为带时区的 ISO 8601（UTC）；UTC 日期为 `YYYY-MM-DD`；字符串长度按 Unicode 码点计数。

核心响应形状摘要（完整 Zod 定义见设计文档）：

- **`AiGatewayConfig`**：`{ enabled, defaultProviderId, defaultCapability, strictModels, updatedAt }`。
- **`AiGatewayProvider`**：`{ id, slug, name, baseUrl, apiKeyEnvVar, credentialSet, supportsStreamUsage, models, isDefault, referencedCapabilities, referencedByCount, createdAt, updatedAt }`。
- **`AiGatewayRoute`**：`{ capability, model, providerId, params, note, createdAt, updatedAt }`；`params` 为 `{ temperature?, top_p?, max_tokens? }`。
- **`AiGatewayApp`**：`{ id, appSlug, displayName, tokenPrefix, quotaDaily, tokensUsedToday, callsToday, lastUsedAt, createdAt, updatedAt }`。
- **`AiGatewayHealth`**：`{ enabled, overall, totalProviders, okProviders, checkedAt, probes }`；`overall` 取 `disabled | unconfigured | unknown | healthy | degraded | down`；每条探针为 `{ providerId, slug, name, baseUrl, status, httpStatus, latencyMs, checkedAt, reason }`，`status` 取 `up | down | unconfigured | unknown`。
- **`AiGatewayUsageSummary`**：`{ since, until, days, summary: { totalCalls, errorCalls, promptTokens, completionTokens, totalTokens, uncountedStreamCalls }, byAppDay: [{ appSlug, day, calls, errorCalls, promptTokens, completionTokens, totalTokens }] }`。
- **`AiGatewayUsageRecord`**：`{ id, occurredAt, usageDay, appSlug, path, capability, model, providerSlug, stream, status, latencyMs, promptTokens, completionTokens, totalTokens, usageSource, note, requestId }`。

## 要求

### 路由总表与总则

| 路由 | 访问级别 | 鉴权方式 | 对应旧路由 | 成功回应 |
|---|---|---|---|---|
| `GET /api/v1/ai-gateway/config` | `admin` | 会话 Cookie + 管理员 | `R154` | 200 `{ config }` |
| `PATCH /api/v1/ai-gateway/config` | `admin` | 会话 Cookie + 管理员 | `R155` | 200 `{ config }` |
| `GET /api/v1/ai-gateway/providers` | `admin` | 会话 Cookie + 管理员 | `R150` | 200 `{ providers }` |
| `POST /api/v1/ai-gateway/providers` | `admin` | 会话 Cookie + 管理员 | `R151` | 201 `{ provider }` |
| `PATCH /api/v1/ai-gateway/providers/{providerId}` | `admin` | 会话 Cookie + 管理员 | `R151` | 200 `{ provider }` |
| `DELETE /api/v1/ai-gateway/providers/{providerId}` | `admin` | 会话 Cookie + 管理员 | `R151` | 200 `{ ok: true }` |
| `POST /api/v1/ai-gateway/providers/discover-models` | `admin` | 会话 Cookie + 管理员 | `R153` | 200 `DiscoverModelsResult` |
| `GET /api/v1/ai-gateway/routes` | `admin` | 会话 Cookie + 管理员 | `R147` | 200 `{ routes, defaultCapability, strictModels }` |
| `PUT /api/v1/ai-gateway/routes/{capability}` | `admin` | 会话 Cookie + 管理员 | `R148` | 200 `{ route }` |
| `DELETE /api/v1/ai-gateway/routes/{capability}` | `admin` | 会话 Cookie + 管理员 | `R148` | 200 `{ ok: true }` |
| `POST /api/v1/ai-gateway/routes/probe` | `admin` | 会话 Cookie + 管理员 | `R149` | 200 `RouteProbeResult` |
| `GET /api/v1/ai-gateway/apps` | `admin` | 会话 Cookie + 管理员 | `R154` | 200 `{ apps }` |
| `POST /api/v1/ai-gateway/apps` | `admin` | 会话 Cookie + 管理员 | `R156` | 201 `{ app, token }` |
| `PATCH /api/v1/ai-gateway/apps/{appId}` | `admin` | 会话 Cookie + 管理员 | `R155` | 200 `{ app }` |
| `POST /api/v1/ai-gateway/apps/{appId}/rotate` | `admin` | 会话 Cookie + 管理员 | `R156` | 200 `{ app, token }` |
| `DELETE /api/v1/ai-gateway/apps/{appId}` | `admin` | 会话 Cookie + 管理员 | `R157` | 200 `{ ok: true }` |
| `GET /api/v1/ai-gateway/usage` | `admin` | 会话 Cookie + 管理员 | `R158` | 200 `AiGatewayUsageSummary` |
| `GET /api/v1/ai-gateway/usage/records` | `admin` | 会话 Cookie + 管理员 | `R158` | 200 `{ records, nextBeforeId, hasMore }` |
| `GET /api/v1/ai-gateway/health` | `admin` | 会话 Cookie + 管理员 | `R159` | 200 `{ health }` |
| `GET /api/v1/ai-gateway/capabilities` | `public` | Bearer 应用令牌 | `R146` | 200 `{ app, enabled, capabilities, models, defaultCapability, strictModels }` |
| `GET /api/v1/ai-gateway/relay/models` | `public` | Bearer 应用令牌 | `R145` | 200 OpenAI `{ object: "list", data }` |
| `POST /api/v1/ai-gateway/relay/chat/completions` | `public` | Bearer 应用令牌 | `R145` | 200 JSON 或 SSE `text/event-stream` |
| `POST /api/v1/ai-gateway/relay/embeddings` | `public` | Bearer 应用令牌 | `R145` | 200 JSON |
| `POST /api/v1/ai-gateway/relay/completions` | `public` | Bearer 应用令牌 | `R145` | 200 JSON 或 SSE `text/event-stream` |
| `POST /api/v1/ai-gateway/relay/responses` | `public` | Bearer 应用令牌 | `R145` | 200 JSON 或 SSE `text/event-stream` |

错误码清单（统一形状 `{ error: { code, message, requestId, details? } }`，与全仓 `invalid_request` / `not_found` / `auth_required` / `auth_forbidden` / `internal_error` 共用）：

| 错误码 | 状态码 | 含义 |
|---|---|---|
| `ai_gateway_disabled` | 503 | 网关总开关未启用，拒绝中继 |
| `ai_gateway_provider_unconfigured` | 503 | 路由未解析出有效供应商，或目标供应商的凭据环境变量未设置 |
| `ai_gateway_provider_slug_taken` | 409 | 供应商短名已存在（不区分大小写） |
| `ai_gateway_provider_in_use` | 409 | 供应商正被能力路由引用或设为缺省供应商，不可删除 |
| `ai_gateway_provider_models_conflict` | 409 | 新模型清单未覆盖现有路由正在使用的模型 |
| `ai_gateway_default_capability_in_use` | 409 | 路由表仍有其它能力时不可直接删除当前缺省能力 |
| `ai_gateway_app_exists` | 409 | 该应用短名已有有效令牌（换令牌应走轮换接口） |
| `ai_gateway_token_invalid` | 401 | 应用 Bearer 令牌缺失、畸形、已轮换或已吊销 |
| `ai_gateway_unknown_capability` | 400 | 严格模式下请求了未登记的能力名（`details.allowed` 附允许清单） |
| `ai_gateway_quota_exceeded` | 429 | 该应用当日（UTC）令牌配额已用尽 |
| `ai_gateway_overloaded` | 503 | 中继并发槽与等待队列已满，快速拒绝 |
| `ai_gateway_payload_too_large` | 413 | 中继请求体超过配置上限 |
| `ai_gateway_upstream_unreachable` | 502 | 无法连接上游供应商（DNS、拒连、断连） |
| `ai_gateway_upstream_timeout` | 504 | 上游响应超时 |

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| GW-01 路由与访问级别 | 系统应完整声明上表 25 条路由（19 条 `admin` 管理路由与 6 条 `public` 应用侧 Bearer 令牌路由），每条显式标注访问级别 `x-auth`；管理路由进入生成的 OpenAPI 3.1 契约并要求 `cookieSession`，应用侧路由标注 `public` 且由应用令牌中间件独立验票。 | [ADR 0002](../adr/0002-模块解剖与契约管线.md) 决定 2/3；`R145–R151`、`R153–R159` | 契约测试——核对 19 条管理操作 `x-auth=admin`、6 条应用侧操作 `x-auth=public`，无漏标访问级别的路由 |
| GW-02 严格入参与禁收明文密钥 | 当管理面写请求的请求体不符合声明形状、含控制字符或 NUL 字节（`\u0000`）、或出现表外未知键（尤其是 `apiKey`、`api_key`、`key`、`secret`、`token`、`password`）时，系统应回 400 `invalid_request` 并附 `details.issues`，不写库、不发事件。 | [ADR 0002](../adr/0002-模块解剖与契约管线.md) 决定 5；`IN-02` 同款；`R148`、`R151`、`R155` | 集成测试——对配置/供应商/路由/应用写口注入 `apiKey`、`secret`、`\u0000` 与越界值，全部回 400 且库和事件无变化；契约测试——供应商与配置接口的请求与响应不含 `apiKey`/`api_key`/`secret`/`password` 键 |
| GW-03 旧路径与退役路由 404 | 当请求打到旧版 `/api/ai-gateway/*`（含已退役的 `POST /api/ai-gateway/providers/test`，`R152`）或未声明的 `/api/v1/ai-gateway/relay/*` 子路径时，系统应一律回 404 `not_found`。 | `R152`（`retire`）；`B-005`/`B-006`；任务书 §8.2；`IN-03` | 集成测试——依次请求旧路径（`/api/ai-gateway/config`、`/providers/test`、`/relay/chat/completions` 等）及未知子路径 `/api/v1/ai-gateway/relay/admin`，均回 404 `not_found` |
| GW-04 管理面严格限管理员 | 全部 19 条管理路由在未登录时应回 401 `auth_required`，已登录但 `isAdmin=false`（含属于任意普通用户组的成员）时应回 403 `auth_forbidden`，且不触发任何上游网络请求或状态修改。 | `R147–R151`、`R153–R159`；`I-27`、`I-44`；旧台账 `BUG-2026-11-09-138`（普通组成员打穿管理闸） | 集成测试——19 条管理路由分别以未登录、普通用户、普通用户组成员身份调用，全数 401/403 且假上游调用数为 0 |
| GW-05 零服务器路径外露 | 任何接口响应、错误信息、事件载荷与健康状态中均**不应**出现服务器文件系统绝对路径（如数据目录、日志目录、旧版 `usage_file` 路径）。 | `B-010`；`R154`；任务书 §11 条款 6 | 契约测试——`GET /config` 响应无 `usage_file`/`usageFile` 键；集成测试——序列化所有 25 条路由的正常与错误响应、所有事件载荷，均不含 `DATA_DIR` 或文件系统路径片段 |
| GW-06 模块自治与单向依赖 | AI 网关应实现为独立模块 `modules/ai-gateway`，唯一出口为 `index.ts`；只依赖 `modules/event-log` 与 `@nexus/{db,http-kit,contracts,timers}`，不 import `projects`、`identity`、`sessions`、`inspection` 等业务模块，不读写他模块的表。 | `AGENTS.md` 铁律 3/7；[ADR 0006](../adr/0006-模块之间的三种关系.md) | 架构闸——`pnpm run arch` 通过；依赖图核对无反向与跨模块内部引用 |

### 总配置与上游供应商

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| GW-07 总配置落库与缺省值 | 网关总配置应保存在数据库单行表 `ai_gateway_config`（`id = 1`），无文件配置竞争；代码内唯一缺省值为 `{ enabled: false, defaultProviderId: null, defaultCapability: "text", strictModels: false }`；启动时幂等补齐缺省行，改配置后下一个中继请求立即生效，无需重启。 | `R154`、`R155`；任务书 P6；`IN-09` 同款 | 单元测试——缺省值表；集成测试——首次启动读配置得缺省值；启用后重建应用配置仍在；停用后下一次中继立即 503 |
| GW-08 总配置原子局部更新 | 当管理员调用 `PATCH /api/v1/ai-gateway/config` 时，系统应在单个事务内用 `SELECT ... FOR UPDATE` 锁定配置行并仅合并请求中携带的字段；若 `defaultProviderId` 非空但指向不存在的供应商，回 400 `invalid_request`；若路由表非空且 `defaultCapability` 不在路由表内，回 400 `invalid_request`；值真变了才写库、更新内存快照并发 `ai-gateway.config.updated`；值未变回 200 且不写库、不发事件；读配置抛错时拒绝写入回 500。 | `R155`、`R148`；`B-041` 同族教训；`IN-11`、`IN-12` | 集成测试——单改 `enabled` 不动其余字段；原值重发回 200 且事件数不变；指不存在供应商或不在路由表的 `defaultCapability` 回 400；仓储读抛错回 500 且配置不变；真 Postgres 下两并发请求各改一键均生效 |
| GW-09 上游供应商统一单表 | 所有上游供应商（含缺省兜底供应商）应统一登记在 `ai_gateway_providers` 表中，由总配置 `defaultProviderId` 指定哪一家作为缺省兜底，不再将「缺省供应商」与「预设供应商」拆成两套异构字段。 | `R150`、`R151`、`R154`、`R155`；旧版 `prod.html` `0.54.14`/`0.54.16`/`0.54.17` 连续三起用户实弹割裂问题 | 契约测试——供应商只有一种 `AiGatewayProvider` 形状，总配置不含 `baseUrl`/`baseName`/`baseModels` 重复字段；集成测试——把某供应商设为 `defaultProviderId` 后未指名供应商的路由流量正确落到它 |
| GW-10 供应商字段规范与校验 | 供应商字段应满足：① `slug` 匹配 `^[a-z0-9][a-z0-9_-]{0,39}$`，全表不区分大小写唯一，冲突回 409 `ai_gateway_provider_slug_taken`；② `name` 去首尾空白后 1–64 码点且无控制字符；③ `baseUrl` 为 `http` 或 `https` 绝对地址，≤ 2048 码点，不带账号口令、查询串与片段，规范化为主机小写、去默认端口、去末尾斜杠；④ `supportsStreamUsage` 布尔，缺省真；⑤ `models` 为字符串数组（去首尾空白、去重、字典序排序，至多 500 项，每项 1–160 字符且不含空白与控制字符）。 | `R151`；`IN-02` 地址口径；`RL-12` | 单元测试——表驱动覆盖 `slug`/`baseUrl`/`models` 合法与非法样本；集成测试——大小写仅差异的 `slug` 并发建回 409；`ftp://`、带 `?k=v`、带 `user:pass@` 的 `baseUrl` 回 400 |
| GW-11 上游凭据环境变量引用 | 上游供应商的访问密钥**不应**存入数据库或出现在任何 HTTP 请求体/响应中；供应商记录仅保存 `apiKeyEnvVar` 字段：空串 `""` 表示无密钥直连（适用于本机无鉴权推理引擎），非空时**必须**匹配 `^AI_GATEWAY_KEY_[A-Z0-9_]{1,64}$`（防止借探针读取 `DATABASE_URL` 等平台敏感环境变量）。运行时从注入的环境读取对应值，仅保留在内存中；读面返回 `apiKeyEnvVar` 与 `credentialSet`（`apiKeyEnvVar` 非空且进程环境中存在非空白值时为真）。 | `R147`、`R150`、`R154`；任务书 §11 条款 7；`design-04b` 待裁点 1、`IN-10` | 单元测试——`AI_GATEWAY_KEY_MAIN` 与 `""` 通过，`DATABASE_URL`、`OPENAI_API_KEY`、`NEXUS_SECRET`、`sk-xxx` 均被拒 400；集成测试——配好环境变量 `credentialSet=true`，未配为 `false`，响应中无密钥值 |
| GW-12 供应商清单与引用状态 | 当管理员调用 `GET /api/v1/ai-gateway/providers` 时，系统应按创建时间升序返回全部供应商，每项附带 `isDefault`、`referencedCapabilities`（升序）与 `referencedByCount` 及实时计算的 `credentialSet`。 | `R150`（`providers` + `referenced`） | 集成测试——建两家供应商、一条路由指名甲、总配置设乙为缺省：清单中甲 `referencedByCount=1` 且带该能力名，乙 `isDefault=true` |
| GW-13 供应商更新与目录一致性 | 管理员调用 `PATCH /api/v1/ai-gateway/providers/{providerId}` 可局部更新 `name`、`baseUrl`、`apiKeyEnvVar`、`supportsStreamUsage`、`models`（`slug` 创建后不可变，路由以 UUID 外键关联彻底杜绝改名断链）。当更新后的 `models` 为非空数组时，系统应检查所有解析到该供应商的路由（含指名它、以及若其为缺省供应商时未指名供应商的路由），若存在路由的 `model` 不在新清单内，回 409 `ai_gateway_provider_models_conflict` 并在 `details.capabilities` 列出冲突能力名，不写入。 | `R151`、`R148`（目录权威双向守恒） | 集成测试——路由 `text` 用 `model-a` 指向供应商甲，把甲的 `models` 改成 `["model-b"]` 回 409 并点名 `text`；把甲的 `models` 清空 `[]` 允许（退回自由手填）；原值重发 200 不发事件 |
| GW-14 被引用供应商禁止删除 | 当管理员调用 `DELETE /api/v1/ai-gateway/providers/{providerId}` 时，若该供应商仍被任一能力路由引用或仍为总配置的 `defaultProviderId`，系统应拒绝删除并回 409 `ai_gateway_provider_in_use`（`details` 含 `isDefault` 与 `capabilities`）；同时数据库层对两处引用均设外键 `ON DELETE RESTRICT` 作为硬兜底。 | `R151`（防流量悄悄改道）；[ADR 0006](../adr/0006-模块之间的三种关系.md) 决定 4 | 集成测试——被路由引用时删回 409；设为缺省时删回 409；解除引用后再删回 200；绕过服务直删表行被库外键拒绝（SQLSTATE 23001/23503） |
| GW-15 上游模型清单拉取 | 当管理员调用 `POST /api/v1/ai-gateway/providers/discover-models` 时，系统应按**表单现值优先**解析目标：`baseUrl` 取请求体 `baseUrl` 否则回落 `providerId` 对应已存供应商；`apiKeyEnvVar` 同理（传空串即显式无密钥）。通过直连出站客户端发 `GET <baseUrl>/models`（非空且有值时带 `Authorization: Bearer <密钥>`），超时 10 秒，响应体上限 1 MiB。若表单与已存供应商均无 `baseUrl` 回 400 `invalid_request`。 | `R153`（先测再存与表单现值覆盖） | 集成测试（假上游）——表单填新 `baseUrl` 覆盖已存值成功拉到新上游；省略 `baseUrl` 但给 `providerId` 回落已存配置；假上游挂起 10 秒到点（假定时器拨表）落定 `timeout` |
| GW-16 多形态清单解析与分级提示 | `discover-models` 应兼容三种上游返回格式：① OpenAI 标准 `{ data: [{ id }] }`；② Ollama 原生 `{ models: [{ name \| model }] }`；③ 裸数组 `[{ id }]`；去重并字典序排序，成功回 200 `{ ok: true, latencyMs, models, count }`。当凭据环境变量未设置、上游回 401/403/404/其它非 2xx、超时、网络不可达、响应体超 1 MiB 或非合法 JSON 时，应回 200 `{ ok: false, latencyMs, kind, status?, reason }` 并给出对应中文指引（如 404 说明「上游未提供 /models 端点，连接正常，请在清单中手动填写模型名」），不当成 500。 | `R153`（`ai_gateway.py:523-543`、`test_ai_gateway.py:279-324`） | 单元测试——三种 JSON 形态及去重排序表驱动；集成测试（假上游）——分别演 401、403、404、500、拒连、超时、环境变量缺失、非 JSON，全部回 200 且 `ok=false`、`kind` 与中文提示准确 |
| GW-17 凭据零外泄不变式 | 为进程环境设置含已知唯一哨兵串的 `AI_GATEWAY_KEY_SENTINEL` 变量并走完供应商增改、模型拉取、单令牌探针、中继（成功/4xx/5xx/超时）、后台巡检全流程后，所有接口响应、数据库表行、事件载荷与结构化日志序列化结果均**不应**包含该哨兵串。 | `IN-10`、`IN-29`；任务书 §11 条款 7 | 集成测试——构造含哨兵串的环境变量跑通全链路与错误分支，扫描全部捕获响应、表内容、事件与日志缓冲，断言哨兵串出现次数为 0 |

### 能力路由表与单令牌探针

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| GW-18 能力名唯一接缝 | 能力名 `capability` 应匹配 `^[a-z0-9][a-z0-9_-]{0,39}$`（小写归一化后校验），推荐内置展示位为 `text`、`vision`、`ocr`、`embedding` 并支持新增任意合规能力名（如 `audio`、`rerank`）。应用只传能力名，平台路由表集中决定真实模型与上游供应商，换模型零应用改动。 | `R145`、`R146`、`R148`；任务书 G5、P10；`C003`/`C004` | 单元测试——能力名合法/非法表驱动；集成测试——将 `text` 路由从 `model-a` 切换至 `model-b` 后，应用原样发 `model: "text"` 即命中 `model-b` |
| GW-19 路由表读取与单条保存 | `GET /api/v1/ai-gateway/routes` 返回所有已配能力路由（按能力名升序）及 `defaultCapability`、`strictModels`。`PUT /api/v1/ai-gateway/routes/{capability}` 幂等创建或更新单条路由，保存闸须全部通过：① `model` 去首尾空白后 1–160 字符，无空白与控制字符；② `providerId` 若非空则对应供应商必存在（否则回 400 `invalid_request`）；③ 解析生效供应商（`providerId ?? config.defaultProviderId`），若其 `models` 清单非空则 `model` 必须在清单内（目录权威，否则回 400 `invalid_request`）；④ `params` 仅允许 `temperature`（0–2）、`top_p`（0–1）、`max_tokens`（1–1,000,000 整数）；⑤ `note` ≤ 120 码点无控制字符。 | `R147`、`R148`（含 `0.54.17` 实弹修复：存路由独立于供应商提交，并按已存供应商目录与缺省供应商目录校验） | 单元测试——参数区间与校验表驱动；集成测试——指名不存在供应商回 400；不在供应商清单回 400；不在缺省供应商清单回 400；清单为空时自由手填回 200；重复以同值 PUT 回 200 不多发事件 |
| GW-20 缺省能力完整性与删除保护 | 当路由表原本为空、管理员首次写入一条路由且总配置的 `defaultCapability` 不等于该能力名时，系统应在同一事务内自动将 `defaultCapability` 对准该能力名并发 `ai-gateway.config.updated`，保证路由表非空时 `defaultCapability` 始终指向已存在路由。当管理员调用 `DELETE /api/v1/ai-gateway/routes/{capability}` 删除当前 `defaultCapability` 且表内仍有其它路由时，回 409 `ai_gateway_default_capability_in_use`；若是最后一条路由则允许删除（路由表变空）。 | `R148`（`default_capability` 必须在非空路由表内） | 集成测试——空路由表首次写入 `vision` 后 `defaultCapability` 自动变为 `vision` 且收到配置更新事件；再加 `text` 后删 `vision` 回 409；先 PATCH `defaultCapability="text"` 再删 `vision` 回 200；最后删 `text` 回 200 |
| GW-21 单令牌路由探针（表单现值） | 当管理员调用 `POST /api/v1/ai-gateway/routes/probe` 时，系统应按**表单现值优先**解析参数：`model`、`providerId`、`params` 优先取请求体（`providerId` 显式传 `null` 表示用缺省供应商；未传键则回落 `capability` 对应的已存路由）。通过直连出站客户端向解析出的供应商发送 `POST <baseUrl>/chat/completions`，正文固定 `{ model, max_tokens: 1, stream: false, messages: [{ role: "user", content: "ping" }] }` 并附带表单 `temperature`/`top_p`（`max_tokens` 恒为 1），硬超时 30 秒，回应体上限 64 KiB。既无表单 `model` 也无已存路由回 400 `invalid_request`。 | `R149`（`0.51.60` 实弹：测试钮测眼前表单现值，而非已存旧配置） | 集成测试（假上游）——不保存直接传新 `model`/`temperature` 发起探针，断言假上游收到的正是新值且 `max_tokens=1, stream=false`；省略 `model` 时回落已存路由；30 秒超时落定 `timeout` |
| GW-22 路由探针结果与错误脱敏 | 探针收到上游 2xx JSON 回应时，回 200 `{ ok: true, latencyMs, model: <上游回显 model 或请求 model>, responseId: <截断至 40 码点> }`；当未解析出供应商、环境变量未设、上游回非 2xx、超时、网络不可达或回应超限/非 JSON 时，回 200 `{ ok: false, latencyMs, kind, status?, reason }`；`reason` 为平台生成的中文人话（不含上游原始堆栈、凭据或路径），原始上游摘要带 `requestId` 记入服务端日志。探针**不写入**应用用量账本。 | `R149`；`B-010`；任务书 §11 条款 2/3 | 集成测试（假上游）——2xx 正常回 `ok=true` 与 `responseId`；401/429/500/超时/拒连回 200 `ok=false` 与对应 `kind`；断言 `ai_gateway_usage_records` 行数为 0 |
| GW-23 中继参数补缺不覆盖 | 中继改写 JSON 请求体时，对路由条目配置的默认 `params`（`temperature`、`top_p`、`max_tokens`），仅当调用方请求体中**不存在该键**（或值为 `undefined`）时补入；调用方已显式传入的字段必须原样保留。 | `R145`（`ai_gateway.py:141-144`） | 单元测试——调用方未带 `temperature` 时补路由默认值 0.7；调用方显式传 `temperature: 0.2`（含 `0`）时保持 `0.2` / `0` 不覆盖 |
| GW-24 严格模式与宽限改写 | 当路由表非空且调用方 POST 中继请求中的 `model` 未在路由表登记时：① 若 `strictModels=true`，立即回 400 `ai_gateway_unknown_capability`，`details.allowed` 为已登记能力升序数组，不发上游请求、不计入用量；② 若 `strictModels=false`，改写为 `defaultCapability` 对应真实模型与供应商，并在用量记录与事件 `note` 记 `coerced:<原model>-><defaultCapability>`（截断至 120 码点）。当路由表为空且总配置已设 `defaultProviderId` 时，按原 `model` 原样透传至缺省供应商。 | `R145`、`R148`（`ai_gateway.py:127-140`） | 单元测试 + 集成测试——严格模式未登记能力回 400 附 `allowed`；宽限模式回落 `defaultCapability` 并记 `coerced:...`；空路由表透传原 `model` 至缺省供应商 |

### 应用令牌生命周期与日配额

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| GW-25 应用登记与令牌签发 | 当管理员调用 `POST /api/v1/ai-gateway/apps`（`{ appSlug, displayName?, quotaDaily? }`）时，系统应校验 `appSlug` 匹配 `^[a-z0-9][a-z0-9_-]{0,63}$`（全表不区分大小写唯一，冲突回 409 `ai_gateway_app_exists`），生成格式 `nx_gw_<43位base64url>`（32 字节密码学随机熵）的令牌，在单事务内仅存其 64 位小写十六进制 SHA-256 散列与前 12 位 `tokenPrefix` 并发 `ai-gateway.app.created`；完整明文令牌**仅在本次 201 响应中返回一次**，之后任何读接口只返回 `tokenPrefix`。 | `R156`；`GA-28`/`GA-29` 同款；任务书 §11 条款 7 | 单元测试——令牌前缀、长度、熵格式断言；集成测试——建应用拿回明文，查 `GET /apps` 与数据库表均不含明文、只有 `tokenPrefix` 与 `tokenHash`；重名建回 409 |
| GW-26 应用令牌轮换 | 当管理员调用 `POST /api/v1/ai-gateway/apps/{appId}/rotate` 时，系统应在单事务内以新生成令牌替换 `tokenHash` 与 `tokenPrefix` 并发 `ai-gateway.app.token.rotated`；仅本次 200 响应回新明文；旧令牌立即失效（下一次中继或查能力立回 401），`quotaDaily` 与历史用量均不受影响。不存在的 `appId` 回 404 `not_found`。 | `R156` | 集成测试——轮换后旧令牌打 `/capabilities` 与 `/relay/chat/completions` 均回 401，新令牌 200，当日配额与已用量保持不变 |
| GW-27 应用令牌吊销 | 当管理员调用 `DELETE /api/v1/ai-gateway/apps/{appId}` 时，系统应在单事务内删除 `ai_gateway_apps` 对应行（连同其日配额一并摘除）并发 `ai-gateway.app.revoked`；该令牌随后的调用立即回 401；历史用量记录保留在 `ai_gateway_usage_records` 中可继续按 `appSlug` 查账；之后可用相同 `appSlug` 重新签发。不存在的 `appId` 回 404 `not_found`。 | `R157`；任务书 §11 条款 9；`GA-31` 同款 | 集成测试——吊销后旧令牌立回 401；`GET /usage` 仍查得到吊销前的用量；以同 `appSlug` 再次 `POST /apps` 回 201 签新令牌 |
| GW-28 应用元数据与日配额更新 | 当管理员调用 `PATCH /api/v1/ai-gateway/apps/{appId}` 时，可局部修改 `displayName`（1–64 码点）或 `quotaDaily`（`null` 表示不限，或 `1..1_000_000_000` 整数），值真变了才写库并发 `ai-gateway.app.updated`；修改应用甲配额绝不影响应用乙配额。 | `R155`（将旧版整表覆盖改为按应用行级原子写，防并发互踩） | 集成测试——改配额为 50000 后生效；改 `null` 解除限额；传 `0` 或负数回 400；并发改两应用配额均保留 |
| GW-29 应用令牌恒时鉴权与畸形防崩 | 全部 6 条应用侧路由仅接受 `Authorization: Bearer <token>`，**绝不**读会话 Cookie，**绝不**对回环地址或私网来源免鉴权。认证逻辑先检查令牌非空、纯可见 ASCII 且长度 ≤ 128，再计算 SHA-256 按索引查表并用 `crypto.timingSafeEqual` 对 32 字节摘要做恒时比对；缺失、非 Bearer、含非 ASCII/Unicode 字符、过长、不存在或已失效的令牌一律回 401 `ai_gateway_token_invalid`，且在解析请求体**之前**即拦截（未认证请求零正文读取），绝不抛出 500。 | `R145`、`R146`；`B-013`；旧台账 `BUG-2026-11-01-22`（Unicode 令牌致 500）；`I-35` | 单元测试——含非 ASCII（如 `²`、中文）、空串、Basic 头、超长串均返回未通过而不抛错；集成测试——带管理员 Cookie 但无 Bearer 头打中继回 401；发畸形非 JSON 体且无有效令牌直接回 401（而非 400） |
| GW-30 日配额实时执行与跨日重置 | 当应用设置了非空 `quotaDaily` 时，中继在向上游发起请求前查询该应用当前 UTC 日（`usage_day = now().toISOString().slice(0,10)`）累计 `total_tokens`；若 `used >= quotaDaily`，立即回 429 `ai_gateway_quota_exceeded`（含 `details: { quotaDaily, usedToday }`），不发上游请求、不记用量流水。当 UTC 日期翻过零点后自动按新一天从 0 计起。 | `R145`、`R155`（取代旧版只读流水尾 2 万行的近似估算） | 集成测试（注入时钟）——设配额 100，跑一次消耗 100 token 的流式调用后再发一次立回 429 且假上游未收到第二次请求；把时钟拨到次日 UTC 00:00:01 后再次调用回 200 |
| GW-31 最近使用时间节流刷新 | 应用令牌在应用侧路由验票通过后，若距上次记录的 `lastUsedAt` 超过 60 秒（或为空），系统应异步更新 `ai_gateway_apps.last_used_at`（失败仅记日志不阻断请求），避免每次请求都额外写一次应用行。 | `R156`；`I-22`、`GA-32` 节流口径 | 集成测试（注入时钟）——首次调用后 `lastUsedAt` 落库；10 秒后第二次调用不改 `lastUsedAt`；拨表 61 秒后再调更新为新时刻 |

### OpenAI 兼容中继、SSE 流式透传与并发保护

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| GW-32 应用侧只读能力清单 | 当应用持有效 Bearer 令牌调用 `GET /api/v1/ai-gateway/capabilities` 时，系统应回 200 `{ app: appSlug, enabled, capabilities: [...升序], models: { [cap]: modelName }, defaultCapability, strictModels }`，只读展示平台配置，绝不返回供应商地址、环境变量名或密钥。 | `R146`；`C003` | 集成测试——有效令牌拿到完整能力映射与自身 `appSlug`；无效令牌 401；响应不含 `baseUrl`/`apiKeyEnvVar`/任何密钥串 |
| GW-33 显式 OpenAI 端点与防路径穿越 | 中继应显式提供 5 条 OpenAI 兼容端点：`GET /relay/models`、`POST /relay/chat/completions`、`POST /relay/embeddings`、`POST /relay/completions`、`POST /relay/responses`。当路由表非空时，`GET /relay/models` 应直接返回平台合成的 OpenAI 列表 `{ object: "list", data: [{ id: <capability>, object: "model", owned_by: "nexus" }] }`（不暴露上游模型目录，守住 `C003`/`C004`）；当路由表为空且已配缺省供应商时透传 `GET <baseUrl>/models`。任何未声明子路径与含 `..` 路径均由访问闸直接回 404。 | `R145`；任务书 G5/P10；`C003`/`C004` | 集成测试——5 条路径全通；路由表非空时 `GET /relay/models` 只列能力名且不调假上游；路径穿越尝试回 404 |
| GW-34 停用与未配供应商快拒 | 当 `config.enabled=false` 时，所有 POST 中继与 `GET /relay/models`（除 `GET /capabilities` 照实回报 `enabled: false`）应立即回 503 `ai_gateway_disabled`；当解析出的目标供应商不存在或所需 `apiKeyEnvVar` 在进程环境中未设置时，回 503 `ai_gateway_provider_unconfigured`，不发上游请求。 | `R145`（`ai_gateway.py:174-175, 186-188`） | 集成测试——停用态打 5 条中继均回 503 `ai_gateway_disabled`；缺省与路由均无供应商、或环境变量缺失回 503 `ai_gateway_provider_unconfigured` |
| GW-35 请求体上限与透传字段保真 | POST 中继端点在应用令牌认证通过后、解析 JSON 前应检查请求体上限（缺省 20 MiB，环境变量 `AI_GATEWAY_MAX_BODY_MIB` 可配），超限回 413 `ai_gateway_payload_too_large`；合法 JSON 对象内除路由改写的 `model`、补缺的默认参数及按需注入的 `stream_options` 外，其余 OpenAI/厂商扩展字段（`messages`、`tools`、`response_format`、`input` 等）应原样透传给上游。 | `R145`；`infra/nginx/edge.conf.example` 24m 线对齐 | 集成测试——超限体回 413 不发上游；含 `tools`/`response_format`/多模态 `messages` 的请求原样到达假上游 |
| GW-36 非流式与 SSE 流式零缓冲透传 | 当上游返回 `Content-Type` 含 `text/event-stream` 时，网关应以流式逐块透传给调用方（不等待整段流结束才发送首块），响应头附加 `Cache-Control: no-cache` 与 `X-Accel-Buffering: no`，并保留平台 `x-request-id`；非流式响应透传上游状态码、`Content-Type` 与完整正文（上限 32 MiB，超限回 502）。 | `R145`；`B-012`；任务书 §11 条款 1 | 集成测试（假上游慢流分两块间隔发送）——调用方在第二块发出前已收到第一块字节，验证真正零缓冲透传；非流式 200 完整透传 |
| GW-37 流式令牌计数自动注入与实时捕获 | 对 `POST /relay/chat/completions` 与 `POST /relay/completions`，当请求体 `stream === true` 且目标供应商 `supportsStreamUsage === true` 时，网关向上游转发前应自动确保 `stream_options.include_usage = true`（不覆盖 `stream_options` 内其它键）。流式透传期间，网关应以增量 UTF-8 行解析器实时提取：① Chat/Completions SSE 帧中的 `usage.prompt_tokens`/`completion_tokens`（或 `input_tokens`/`output_tokens`）；② Responses API 的 `response.completed` 事件中的 `response.usage`。捕获成功则记录真实令牌数并标 `usageSource="upstream_stream"`；非流式从响应体提取并标 `usageSource="upstream_body"`；若上游确未回报任何 usage（含 `supportsStreamUsage=false` 或非标准引擎），记 `promptTokens=0, completionTokens=0, totalTokens=0` 并如实标 `usageSource="unavailable"`。 | `B-012`（彻底修复流式恒记 0 缺陷）；`R145`、`R158` | 单元测试——`sse-usage.ts` 表驱动覆盖跨 chunk 拆分的中文/JSON、多帧累计 usage、Responses `response.completed`、`data: [DONE]`、畸形行跳过、超长行截断；集成测试（假上游）——流式调用后账本 `promptTokens`/`completionTokens` 等于假上游回报的精确值且 `usageSource="upstream_stream"`；无 usage 流标 `unavailable` |
| GW-38 有界并发闸与流式全程占槽 | 网关应维护有界并发信号量：同时在途上游调用上限取 `AI_GATEWAY_CONCURRENCY`（缺省 4，范围 1–128），等待队列上限缺省 32（可经构造参数 `tuning` 调整）；队满时新请求立即回 503 `ai_gateway_overloaded`。**并发槽必须在整条响应（包括 SSE 流式全部字节读完或中止）彻底结束后才释放**，杜绝旧版「拿到响应头就释槽导致流式无限并发」的漏洞；排队中的请求若调用方提前断开，应立即出队、不占槽。 | `R145`（`0.51.53` 实弹并发闸 + 修复 `ai_gateway.py:211-233` 流式提早释槽缺陷） | 单元测试——`semaphore.ts` 验证上限、队列满拒、排队中止出队；集成测试（`concurrency=1, maxQueued=1` + 假上游可控 SSE 流）——第 1 路流保持打开时第 2 路排队、第 3 路立回 503；第 1 路流结束或客户端断开后第 2 路才进入假上游 |
| GW-39 出站直连绕过代理与断开联动 | 模块全部出站请求（中继、拉清单、单令牌探针、后台巡检）必须经由独立出站客户端发起，使用模块自建 `http.Agent`/`https.Agent`，**绝不读取** `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY` 或受 `NODE_USE_ENV_PROXY=1` 影响。中继单次总超时缺省 600 秒（`AI_GATEWAY_RELAY_TIMEOUT_SECONDS` 10–3600 可配）；下游客户端在中途断开时，网关应立即中止上游请求、销毁连接、释放并发槽并落账（`note` 标 `client_aborted`）。 | `B-049`；`IN-27` 同款；任务书 §11 条款 1/15 | 集成测试——子进程设 `NODE_USE_ENV_PROXY=1` 与失效 `HTTP_PROXY`/`HTTPS_PROXY`，http 与 https 均照常直连假上游；下游中途中止 SSE 请求后假上游收到断连且并发槽立即归还 |
| GW-40 上游故障映射与全量记账 | 当上游返回 4xx/5xx HTTP 响应时，网关应原样透传其状态码与 JSON 错误体（非 JSON 则包成统一错误形状）并按该状态码写用量账本；当上游连接被拒/DNS 失败回 502 `ai_gateway_upstream_unreachable`；当上游超时回 504 `ai_gateway_upstream_timeout`；所有失败分支均写入用量账本（`status` 为 502/504/上游状态码，`usageSource="unavailable"`），不泄露上游密钥或路径。 | `R145`；任务书 §11 条款 2/3 | 集成测试（假上游）——分别演 400、429、500、拒连、超时，断言返回状态码、无密钥外泄且每次都在账本留下一行记录 |

### 后台异步健康巡检

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| GW-41 健康读接口零网络阻塞 | 当管理员调用 `GET /api/v1/ai-gateway/health` 时，系统应只读取进程内巡检快照与配置快照，绝不在请求处理中发起任何上游网络探测，响应时延满足读接口预算（p95 ≤ 100 ms）。 | `R159`；`B-012`；任务书 §10.3、§11 条款 1；`IN-16` | 集成测试（假上游 + 假定时器）——连续调用 `GET /health` 多次，假上游探活请求计数增量为 0 |
| GW-42 后台定时巡检与非阻塞唤醒 | 后台巡检器应经 `@nexus/timers` 运行：当网关启用且存在需探测的目标供应商（路由所涉去重供应商；路由表为空但配了 `defaultProviderId` 时探测缺省供应商）时，每轮结束后 60 秒调度下一轮（绝不叠拍）；每轮以有界并发（≤ 4）向各目标发直连 `GET <baseUrl>/models`（5 秒超时、64 KiB 上限）。服务启动时非阻塞唤醒首轮（不拖慢端口监听）；管理员修改 `enabled`、`defaultProviderId`、供应商 `baseUrl`/`apiKeyEnvVar` 或增改删路由后，事务提交后立即非阻塞唤醒一轮；不该探（网关停用或无目标）时清定时器并清空旧探针快照。 | `R159`；`B-012`；`IN-16` 与审查 `D-02` 同款教训 | 集成测试（假定时器 + 假上游）——启用配两路由同指一供应商：去重只发 1 探；拨表 60 秒再探 1 次；改供应商地址立刻唤醒一轮；停用网关后定时器清空、旧 `up` 状态复位为 `disabled` |
| GW-43 探活判定与红黄绿语义 | 单供应商探活规则：① 需 `apiKeyEnvVar` 但环境变量未设 → 不发请求，记 `status="unconfigured"`；② 收到 2xx → `status="up"`；③ 收到 404（上游无 `/models` 但网络可达）→ `status="up"` 并注「上游无 /models 端点，网络可达」；④ 收到 401/403 → `status="down"` 并注「上游拒绝凭据」；⑤ 收到 5xx、超时、连不上、响应超限 → `status="down"` 并附中文人话原因。总体 `overall` 判定：网关停用 → `disabled`；目标数为 0 → `unconfigured`；尚未完成首轮 → `unknown`；全部 `up` → `healthy`；部分 `up` → `degraded`；无一 `up` → `down`。 | `R159`（保留绿/黄/红/灰语义，并将旧版 401 误报绿灯升级为明确的凭据拒绝 `down`） | 单元测试——`overall` 与单探针状态转换表驱动；集成测试（假上游）——分别演全 200（`healthy`）、一 200 一 404（`healthy`）、一 200 一拒连（`degraded`）、一 401（`down` 且含 `httpStatus=401`）、环境变量缺失（`unconfigured`） |
| GW-44 巡检健康度跃迁事件 | 首轮探活建立基线后，仅当总体 `overall` 发生实际变化（如 `healthy` → `degraded`/`down`，或恢复为 `healthy`）时，系统应发一条 `ai-gateway.health.changed` 事件（含 `from`、`to`、`okProviders`、`totalProviders`）；连续多轮结果相同时不重复发事件。 | `R159`；任务书 P7；`workers.md` 探针翻态不刷屏惯例 | 集成测试（假定时器 + 假上游）——首轮 `healthy` 不发跃迁事件（或仅建基线），假上游切故障后下一轮发 1 条 `healthy -> down`，连续故障 3 轮仍只有 1 条，恢复后发 1 条 `down -> healthy` |
| GW-45 关停干净收场 | 平台关停调用 `aiGateway.service.shutdown()` 时，系统应拒绝新中继、清空巡检与留存清扫定时器、中止所有在途探活与中继上游连接，至多等待 2 秒完成收尾；关停后 `timers.pendingCount() === 0`，不留僵尸连接或未清句柄。 | 任务书 §11 条款 15；`IN-35` | 集成测试（假定时器 + 挂起假上游）——在途探活与在途 SSE 中继期间调用 `shutdown()`，2 秒内落定且假定时器队列为空 |

### 可靠事件与用量账本

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| GW-46 中继记账与事件同事务 | 每次进入上游调度（或上游返回/中止/失败）的中继请求结束时，系统应在**同一个数据库事务**内：① 插入一行 `ai_gateway_usage_records`；② 调用 `EventLog.emit(tx, "ai-gateway.relay.completed", ...)`。两者同生共死，彻底淘汰旧版追加写 `.jsonl` 文件且流式丢 token 的做法。 | `R158`；`B-012`；任务书 P6/P7；[ADR 0002](../adr/0002-模块解剖与契约管线.md) 决定 6 | 集成测试——非流式与 SSE 流式各跑一次：账本表与事件表各增 2 行且令牌数、状态码、耗时、`traceId` 逐字段一致；注入事务后半段抛错则账本行与事件均回滚 |
| GW-47 管理动作全量同事务审计 | 配置更新、供应商增/改/删、路由保存/删、应用创建/更新/轮换/吊销，所有真正改变状态的写操作均须与数据库写入在**同一个事务**内发出对应 `EventLog` 事件，载荷带 `actorId`、信封带请求号 `traceId`；无实质变更（如原值重发）不发事件。 | `B-011`；[ADR 0002](../adr/0002-模块解剖与契约管线.md) 决定 6；`IN-13` | 集成测试——逐动作验证事件类型、`source="ai-gateway"`、`subject`、载荷键集合、`traceId === x-request-id`；写入后抛错回滚则业务行与事件均无 |
| GW-48 事件与账本零敏感内容 | 全部 12 类事件载荷与 `ai_gateway_usage_records` 表严禁出现任何提示词正文、回复正文、上游密钥值、应用令牌明文或服务器路径。 | `B-010`；`IN-29`；`A-68` | 单元测试——12 个事件名过 `eventName` 且载荷 schema 均为 `z.strictObject`；集成测试——发带特有哨兵对话内容、哨兵上游密钥与哨兵应用令牌的请求，检查事件表与账本表全量序列化均不含任何哨兵串 |
| GW-49 用量按应用×日期聚合查询 | 当管理员调用 `GET /api/v1/ai-gateway/usage` 时，支持 `days`（1–90 整数，缺省 7）或 `from`/`to`（UTC `YYYY-MM-DD`，跨度 ≤ 90 天，两者不可混传）及可选过滤 `appSlug`、`capability`。返回 `since`、`until`、`days`、总汇总 `summary`（含 `totalCalls`、`errorCalls`、`promptTokens`、`completionTokens`、`totalTokens`、`uncountedStreamCalls`）与 `byAppDay` 聚合列表（按 `appSlug` 升序、`day` 升序）。无记录时返回 200 空列表与全 0 汇总（绝不报错）。 | `R158`；`B-012`；旧台账 `BUG-2026-10-28-24`（空用量页加载失败） | 集成测试（注入时钟）——空库调 `GET /usage?days=7` 回 200 空数组；跨多日多应用写入非流式、流式有值与流式 `unavailable` 记录后，逐日逐应用核对聚合值及 `uncountedStreamCalls` 计数；传 `days=91` 或 `from > to` 回 400 |
| GW-50 用量明细分页与定时留存清扫 | `GET /api/v1/ai-gateway/usage/records` 按 `id` 降序（新的在前）支持 `beforeId` 游标、`limit`（1–200 缺省 50）及 `appSlug`/`capability`/`outcome`（`ok`/`error`）过滤，回 `{ records, nextBeforeId, hasMore }`。过期明细（超过 `AI_GATEWAY_USAGE_RETENTION_DAYS`，缺省 90 天，范围 7–3650）由后台 `@nexus/timers` 每日一轮定时清理（每次分批删除避免长锁），不在请求写路径顺带截断。 | `R158`；`B-031` 同款定时清扫纪律 | 集成测试——插 60 条记录分页取两页无漏无重；拨表超 90 天后清扫定时器删掉过期行、保留新行，事件日志不受影响 |

### 管理界面与端到端

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| GW-51 界面只经生成客户端通信 | 前端页面与组件应只经 `@nexus/api-client`、`@nexus/contracts`、`@nexus/ui-kit` 实现，不手写接口路径或响应类型，不 import 服务端代码。 | `AGENTS.md` 铁律 2；[ADR 0002](../adr/0002-模块解剖与契约管线.md) 决定 4 | `pnpm run arch` 与 `pnpm --filter @nexus/web typecheck` 通过 |
| GW-52 独立管理页与侧栏健康徽章 | 侧栏「平台」分组新增「AI 网关」入口（`/ai-gateway`，`adminOnly: true`），右侧附 60 秒轮询 `GET /api/v1/ai-gateway/health` 的状态指示徽章（绿/黄/红/灰对应 `healthy`/`degraded`/`down`/其余，拉取失败保持中性不臆断）。非管理员不显示入口，直接访问 `/ai-gateway` 渲染 `<AdminRequired title="AI 网关" />` 且不发任何管理请求。 | `R159`；`prod.html:1461-1486`；[ADR 0004](../adr/0004-视觉语言.md) | 端到端——非管理员登录后侧栏无入口，直访 `/ai-gateway` 见挡板卡且网络监听 0 次 `/api/v1/ai-gateway/*` 请求；管理员见入口与正确状态徽章 |
| GW-53 三页签结构化管理面与两步确认 | `/ai-gateway` 使用 `PageHeader` + `PageBody wide`（1120px）：顶部展示总启停开关（停用走 8 秒两步 `ConfirmButton` 并说明后果「停用后所有应用调用 AI 网关将立即返回 503」，启用单点）、总体健康摘要与可折叠接入指引；主体分三页签：① **供应商**（统一卡片列表，标明「默认」与「引用中」，支持新增、编辑、设默认、一键「检测并拉取模型」自动回填模型清单、未引用两步删除）；② **模型路由**（`defaultCapability` 选择器、`strictModels` 开关、标准建议能力与自定义能力列表、按所选供应商清单切换下拉/手填、结构化数字参数输入、单行「测试 (1 token)」测表单现值、保存与两步删除）；③ **应用与用量**（签发应用令牌弹窗含工程清单候选、每应用今日已用/配额编辑/两步轮换/两步吊销、近 7/14/30 天应用×日期矩阵与近期调用明细表）。全程严禁浏览器原生 `alert`/`confirm`/`prompt`。 | `R147–R159`；[ADR 0004](../adr/0004-视觉语言.md)；任务书 §11 条款 2 | 单元 `lib/ai-gateway*.test.ts` + 端到端 `ai-gateway.spec.ts` |
| GW-54 凭据引导、单次显示与零路径文案 | 供应商表单只填 `apiKeyEnvVar`（并常显「密钥须设置在运行平台的环境变量中，名称以 `AI_GATEWAY_KEY_` 开头」与 `已配`/`未配`/`无密钥` 徽章），无密钥明文输入框；应用令牌签发或轮换后通过卡内常显 `Notice` + `CopyButton` 仅展示一次完整明文；接入指引仅展示当前来源下的 `/api/v1/ai-gateway/relay` 与 `/api/v1/ai-gateway/capabilities`，绝不出现服务器绝对路径或 `.jsonl` 文案。 | `B-010`；`R154`、`R156`；`IN-32` 同款 | 端到端——签发后可见一次性明文与复制钮，刷新页面后只剩前缀掩码；接入指引文本不含绝对路径或 `.jsonl` |
| GW-55 失败常显、窄屏可用与性能预算 | 任何请求失败均在对应面板常显 `Notice`（带 `requestId` 与字段级人话），拉取失败不把面板留在「加载中…」；所有时间经 `apps/web/src/lib/time.ts` 的 `formatLocalTime` 渲染；768px 以下宽度（含 430px 手机宽）表格横滚、控件折行无整页水平溢出。性能预算：读接口（配置/供应商/路由/应用/健康/用量）p95 ≤ 100 ms，配置写接口 p95 ≤ 200 ms；模型拉取（≤ 10.5 s）与单令牌探针（≤ 30.5 s）记为 [ADR 0007](../adr/0007-新建工程的耗时与预算例外.md) 类低频同步例外；中继时延由上游决定不入 200 ms 线。 | 任务书 §10.3、§11 条款 2；[ADR 0004](../adr/0004-视觉语言.md) 决定 6；[ADR 0007](../adr/0007-新建工程的耗时与预算例外.md) | 端到端——430px 窄屏无横向溢出，500 模拟返回常显错误条；量测 `ai-gateway-perf.perf.test.ts` 记录 p95 进模块卡 |
| GW-56 真实入口端到端闭环 | 管理员在真浏览器中配好假上游环境变量后走通完整闭环：打开 `/ai-gateway` 建供应商 → 点「检测并拉取模型」自动回填清单并设默认 → 切「模型路由」给 `text` 选模型点「测试 (1 token)」见绿色耗时 → 保存路由并启用网关，侧栏与页头健康灯变绿 → 切「应用与用量」签发 `demo-app` 令牌见一次性明文 → 用该令牌发起非流式与 SSE 流式 `/chat/completions` 调用 → 在用量矩阵与近期明细中看到流式调用的真实非零 token 数 → 设小额日配额验证再次调用 429 → 两步轮换与吊销令牌验证旧令牌 401 → 换非管理员账号验证无入口且直访见挡板卡，全程 0 原生弹窗。 | 任务书 §11 条款 2/4；`B-010`、`B-012` | 端到端 `apps/web/e2e/ai-gateway.spec.ts` |

### 事件总表

全部 12 个事件的 `source` 均为 `ai-gateway`，命名均满足 `@nexus/contracts` 的 `eventName` 规则；载荷均为严格对象（`z.strictObject`），严禁含密钥、令牌原文、对话正文或服务器路径。

| 事件类型 | 触发时机 | `subject` | `payload` 键 |
|---|---|---|---|
| `ai-gateway.config.updated` | 总配置真变更（同事务） | 无 | `actorId`、`changes`（仅真变了的键，各带 `{ from, to }`） |
| `ai-gateway.provider.created` | 新建供应商（同事务） | `providerId` | `actorId`、`slug`、`name`、`baseUrl`、`apiKeyEnvVar`、`supportsStreamUsage`、`modelCount` |
| `ai-gateway.provider.updated` | 供应商真变更（同事务） | `providerId` | `actorId`、`slug`、`changes` |
| `ai-gateway.provider.deleted` | 删除供应商（同事务） | `providerId` | `actorId`、`slug` |
| `ai-gateway.route.upserted` | 新建或真变更能力路由（同事务） | `capability` | `actorId`、`created`（布尔）、`model`、`providerId`、`params` |
| `ai-gateway.route.deleted` | 删除能力路由（同事务） | `capability` | `actorId`、`capability` |
| `ai-gateway.app.created` | 签发新应用令牌（同事务） | `appId` | `actorId`、`appSlug`、`tokenPrefix`、`quotaDaily` |
| `ai-gateway.app.updated` | 应用显示名或日配额真变更（同事务） | `appId` | `actorId`、`appSlug`、`changes` |
| `ai-gateway.app.token.rotated` | 轮换应用令牌（同事务） | `appId` | `actorId`、`appSlug`、`tokenPrefix` |
| `ai-gateway.app.revoked` | 吊销应用令牌（同事务） | `appId` | `actorId`、`appSlug` |
| `ai-gateway.relay.completed` | 每次中继完成/失败/中止（与账本行同事务） | `appSlug` | `recordId`、`path`、`capability`、`model`、`providerSlug`、`stream`、`status`、`latencyMs`、`promptTokens`、`completionTokens`、`totalTokens`、`usageSource`、`note` |
| `ai-gateway.health.changed` | 后台巡检总体健康度跃迁（基线之后） | 无 | `from`、`to`、`okProviders`、`totalProviders` |

## 旧系统的做法与教训

以下事实直接提炼自旧仓 `server/nexus_server/prod/ai_gateway.py`（680 行）、`server/tests/test_ai_gateway.py`（403 行）、`server/web/prod.html`（482–565、1421–1784 行）、`docs/平台契约登记表.json`（C003/C004）与 `docs/BUGS.md`：

1. **配置与密钥混在单文件 JSON 中且缺省/预设割裂**：旧版把顶层 `base_url`/`api_key`/`base_name`/`base_models` 与 `providers[]` 拆成两套保存入口（`R155` 与 `R151`），导致 `prod.html` 连续迭代三次才拼合（`0.54.14`、`0.54.16`、`0.54.17`），且所有供应商明文 `api_key` 与应用明文 `app_tokens` 直接躺在配置文件里。新版统一单表 `ai_gateway_providers` + 总配置 `defaultProviderId` 外键，上游密钥只存 `AI_GATEWAY_KEY_*` 环境变量名，应用令牌只存 SHA-256 散列。
2. **服务器路径外露（`B-010`）**：`R154` `GET /api/ai-gateway/config` 直接返回 `"usage_file": str(_usage_file())` 服务器绝对路径，`prod.html:563` 也把本地路径写进文案。新版彻底消除文本流水文件与路径外露（`GW-05`、`GW-54`）。
3. **同步阻塞健康巡检（`B-012` 前半）**：`R159` `GET /api/ai-gateway/health` 在同步端点内串行对每家上游执行 5 秒 `urlopen`，前端侧栏每 60 秒轮询一次，上游故障时每次请求占满线程池数十秒；且把 401 密钥错误当绿灯 `ok=True`。新版走 `@nexus/timers` 后台有界并发巡检，读接口只读缓存，401/403 明确报 `down` 凭据拒绝（`GW-41`–`GW-43`）。
4. **流式调用恒记 0 token 且并发闸提前释放（`B-012` 后半 + 新读码发现）**：`ai_gateway.py:220-233` 对 `text/event-stream` 硬编码 `_record(..., 0, 0, ...)`，既未注入 `stream_options.include_usage` 也未解析 SSE 尾块；更隐蔽的是 `async with _RELAY_SEM:` 仅包裹建立连接的 `urlopen()`，拿到响应头返回 `StreamingResponse` 时即释放并发槽，流式长调用不受并发闸约束。新版自动注入 `stream_options.include_usage`、流式增量解析 usage、并以流结束/中止作为释放并发槽的唯一时机（`GW-37`、`GW-38`）。
5. **`.jsonl` 尾窗口近似算日配额与全量扫文件聚合**：旧版 `_tokens_today` 只读流水尾 2 万行估算，流量大时日配额失准；`gw_usage` 每次全量读取整个文本文件。新版用 Postgres 索引表 `ai_gateway_usage_records` + 同事务 `EventLog`，配额与聚合均走索引查询（`GW-30`、`GW-46`、`GW-49`）。
6. **旧实弹安全教训**：`BUG-2026-11-01-22`（非 ASCII 令牌进入 `hmac.compare_digest` 抛匿名 500）、`BUG-2026-11-09-138`（普通组成员误过管理闸）、`BUG-2026-11-04-99`（裸请求被系统代理劫持本地回环）、`R145` 通配路径 `{path:path}` 存在上游路径拼接风险。新版分别由 `GW-29`、`GW-04`、`GW-39`、`GW-33` 彻底封堵。
7. **值得完整保留的旧版实弹设计**：能力路由解耦应用与模型（`C003`/`C004`）、目录权威防手填野模型（`0.51.61`）、探针测表单现值而非已存配置（`0.51.60`）、多形态上游模型拉取与 404 人话提示（`0.54.6`）、被引用供应商禁删防流量悄悄改道（`0.54.0`）、应用令牌明文仅回一次且轮换/吊销立死（`R156`/`R157`）。

旧接口字段去向对照：

| 旧路由/字段 | 旧实现 | 新版归宿 |
|---|---|---|
| `GET/POST /api/ai-gateway/config` 的 `base_url`/`api_key`/`base_name`/`base_models` | 顶层缺省供应商散落字段 | 统一入 `ai_gateway_providers`，总配置仅留 `defaultProviderId`（`GW-09`） |
| `GET /api/ai-gateway/config` 的 `usage_file` | 返回服务器绝对路径（`B-010`） | 废除（`GW-05`） |
| `providers[].api_key`（前 6 位掩码回传） | 明文存配置、空串沿用旧值 | 改为 `apiKeyEnvVar`（`AI_GATEWAY_KEY_*`）+ `credentialSet` 布尔（`GW-11`） |
| `POST /api/ai-gateway/providers/test`（`R152`） | 独立连通探测 | 已退役，回 404（由 `R153` 与 `R159` 覆盖，`GW-03`） |
| `app_tokens` + `quota_daily` 整表替换 | 配置文件字典 | 独立 `ai_gateway_apps` 表按应用 CRUD + 轮换/吊销（`GW-25`–`GW-28`） |
| `data/ai_usage.jsonl` | 文本追加、流式记 0（`B-012`） | `ai_gateway_usage_records` 表 + `ai-gateway.relay.completed` 事件 + 流式解析（`GW-37`、`GW-46`） |
| `GET /api/ai-gateway/health` 同步串行探测 | 请求路径阻塞（`B-012`） | `@nexus/timers` 后台探测 + 内存快照只读返回（`GW-41`–`GW-43`） |
| `GET,POST /api/ai-gateway/relay/{path:path}` | 任意子路径拼接透传 | 5 条显式 OpenAI 兼容端点 `/api/v1/ai-gateway/relay/*`（`GW-33`） |

## 明确不做的

- 供应商密钥经 HTTP 接口提交、加密存库或出现在任何响应/事件/日志中（`GW-02`、`GW-11`）。
- 保留 `/api/ai-gateway/*` 旧路径或已退役的 `R152`（`GW-03`）。
- 任意通配路径透传 `{path:path}`（防 SSRF 路径穿越，`GW-33`）。
- 在中继或账本中保存提示词/回复正文（`GW-48`）。
- 在请求路径同步探测上游健康状态（`GW-41`）。
- 按来源 IP（含回环地址）放行任何中继或管理请求（`GW-04`、`GW-29`）。
- 费用单价换算、按用户/按项目多级账单分摊、流式响应内容审查或重写。
