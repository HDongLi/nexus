# 规格：托管应用任务投递入口

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-07 |
| 状态 | 定稿候选，待审查（随生产面第 4 片 P4 立项，供 Wave 3 后端与前端实现及独立审查依据） |
| 对应 | 变更 [`docs/changes/2026-12-06-prod-face/design-p4-app-tasks.md`](../changes/2026-12-06-prod-face/design-p4-app-tasks.md)；旧路由 `R211`（`docs/parity/answers.json` 已裁决进内核）；待办 `B-013`；对接[任务队列规格](queue.md)（`Q-08`、`Q-09`、`Q-10`、`Q-11`、`Q-12`）与[生产认证规格](prod-auth.md)（`PA-24`） |
| 读者 | 实现代理照它做，审查代理照它验 |

## 它管什么

管「已部署的托管应用或受控自动化服务，以独立应用凭证向所属工程的任务队列安全投递任务」这一薄切片，形成独立轻量模块 `modules/app-tasks`，彻底退役旧版生产机 `.jsonl` 信箱文件、懒生成 `.token` 文件与每 5 分钟 SSH 拉取转单循环（`R211`）：

1. **按工程签发的应用投递凭证（管理面 5 条 `admin` 路由）**：管理员可为指定工程签发、查看、修改限频、轮换与吊销应用投递令牌；每枚令牌强绑定单一 `projectId`、采用 `nx_task_` 前缀的 256 位随机熵，库内仅存 SHA-256 散列与展示前缀，明文 `secret` 仅在签发与轮换时返回一次；支持按令牌配置每分钟与每日（UTC）限频。
2. **托管应用任务投递入口（数据面 1 条 `POST /api/v1/app-tasks` 路由）**：托管应用持 `Authorization: Bearer <secret>` 直接投递任务；由独立守卫先验令牌回 401（零正文读取、恒时比对、畸形防崩），再经 `hono/body-limit` 无损限体回 413；入参严格复用 `modules/queue` 的正文与判重键校验（含 `\u0000` 空字符拦 400），直调 `queue.service.enqueueInternal`，自动经由安检闸（`Q-09`）、按 `dedupeKey` 幂等返回（`Q-12`）并立即唤醒派发器。
3. **部署面权限隔离（`NEXUS_FACE_MODE`）**：在包含开发面任务队列的 `all` 与 `dev` 模式下挂载并直通本地队列；在无开发面队列的纯生产隔离模式 `prod`（`PA-24`）下完全不挂载，所有请求回 404，避免向停用队列静默落单。
4. **管理界面入口**：在工程详情页（`/projects/$projectId`）为管理员提供遵循 [ADR 0004](../adr/0004-视觉语言.md) 的「应用任务投递令牌」管理卡片（一次性明文展示与一键复制、接入示例、两步确认轮换/吊销、零原生弹窗）。

**明确不管**：

- 任务队列自身的派发、沙盒创建、回执收尾、人工取消/置顶/继续/重试与队列页（归[任务队列规格](queue.md)与 `modules/queue`）。
- 面向托管应用开放读队列、查任务轨迹/正文、取消/重试任务的机器接口（本片只开放「投递入队」单向写入口，遵循最小权限原则）。
- 跨工程批量派单（`R003`）与事件规则自动派单（控制芯核），均排在生产面之后独立推进。
- 面向用户的个人 Git 访问令牌（归[Git 访问规格](git-access.md)）与 AI 网关模型中继令牌（归[AI 网关规格](ai-gateway.md)）；三类令牌独立签发、各自前缀互不通用。
- 兼容旧系统的 `POST /api/ai/{name}/message` 信箱路径、`data/app-messages/*.jsonl` 文件暂存协议与 5 分钟 SSH 拉取器。

## 术语

| 词 | 意思 |
|---|---|
| 应用投递令牌（App Task Token） | 管理员为单个工程签发的 Bearer 凭据，格式 `nx_task_<43位base64url>`（32 字节密码学随机熵，共 51 字符）；数据库仅存 64 位小写十六进制 SHA-256 散列与前 14 位展示前缀 `tokenPrefix` |
| 绑定工程（Bound Project） | 令牌记录上不可变的 `projectId`；应用投递的目标工程唯一由所验令牌决定，请求体不得指定或覆盖工程 |
| 投递回执（AppTaskReceipt） | 投递成功后返回给托管应用的最小 6 键结果（任务编号、工程编号、状态、优先级、判重键、创建时间），不含任务正文、创建人、原因或沙盒编号 |
| 分钟限频（`rateLimitPerMinute`） | 单枚令牌在单个 UTC 分钟窗口（`YYYY-MM-DDTHH:MM`）内允许发起的已认证投递次数上限（缺省 `10`，范围 `1..1000`，`null` 表示不限） |
| 每日限额（`dailyLimit`） | 单枚令牌在单个 UTC 自然日（`YYYY-MM-DD`）内允许**新建入队**的任务条数上限（缺省 `100`，范围 `1..10000`，`null` 表示不限）；判重命中与安检拦截不消耗当日额度 |
| 来源标识（`source`） | 写入 `queue_tasks.source` 的平台内部来源串，格式固定为 `app-tasks-<tokenId>`（符合队列 `SOURCE_PATTERN`），明确标示托管应用来源与令牌 UUID，绝不含任何密钥片段 |
| 管理员 | 身份模块中 `isAdmin` 为真的账号（身份规格 `I-27`）；本片全部 5 条令牌管理路由仅限管理员 |

下文的「任务书」指 [`docs/charter.md`](../charter.md)；`R`、`B` 编号分别见 [`docs/parity/routes.csv`](../parity/routes.csv)、[`docs/parity/backlog.md`](../parity/backlog.md)；`Q`、`I`、`PA`、`GW`、`AP` 编号分别对应[任务队列](queue.md)、[身份](identity.md)、[生产认证](prod-auth.md)、[AI 网关](ai-gateway.md)、[应用大厅](apps-portal.md)规格。

## 要求

每条三样：EARS 要求句、来源、验收方式。验收沿用四类测试：**单元测试**（纯函数、令牌格式/恒时比对、窗口算时与事件校验，不碰数据库）、**集成测试**（进程内数据库 PGlite 打真路由、注入时钟与检查件桩）、**契约测试**（读生成的 OpenAPI 3.1 文档）、**端到端测试**（Playwright 真浏览器 + 真 Cookie）。

### 形状定义

- `AppTaskToken` 恰好十一个键（严格对象）：`{ "id": UUID, "projectId": UUID, "name": 字符串, "tokenPrefix": 字符串, "rateLimitPerMinute": 整数 | null, "dailyLimit": 整数 | null, "usedToday": 整数, "lastUsedAt": ISO时间 | null, "createdById": UUID | null, "createdAt": ISO时间, "updatedAt": ISO时间 }`。
- `IssuedAppTaskToken` 恰好两个键（严格对象，仅签发 201 与轮换 200 返回）：`{ "token": AppTaskToken, "secret": 字符串 }`。
- `AppTaskReceipt` 恰好六个键（严格对象）：`{ "id": UUID, "projectId": UUID, "status": TaskStatus, "priority": Priority, "dedupeKey": 字符串, "createdAt": ISO时间 }`。
- `SubmitAppTaskResponse` 恰好三个键（严格对象，其中 `inspection` 仅在 201 新建且触发安检脱敏时出现）：`{ "task": AppTaskReceipt, "deduplicated": 布尔, "inspection"?: { "hits": [{ "type": 字符串, "count": 整数 }] } }`。

### 路由与总则

| 路由 | 访问级别 | 鉴权方式 | 请求入参 | 成功回应 |
|---|---|---|---|---|
| `GET /api/v1/app-tasks/tokens` | `admin` | 会话 Cookie + 管理员 | 查询串 `projectId`?（UUID） | 200 `{ "tokens": AppTaskToken[] }`，按 `createdAt` 降序、`id` 升序 |
| `POST /api/v1/app-tasks/tokens` | `admin` | 会话 Cookie + 管理员 | 严格对象 `{ "projectId", "name", "rateLimitPerMinute"?, "dailyLimit"? }` | 201 `{ "token": AppTaskToken, "secret": 字符串 }` |
| `PATCH /api/v1/app-tasks/tokens/{tokenId}` | `admin` | 会话 Cookie + 管理员 | 路径 `tokenId` + 严格对象 `{ "name"?, "rateLimitPerMinute"?, "dailyLimit"? }`（至少 1 键） | 200 `{ "token": AppTaskToken }` |
| `POST /api/v1/app-tasks/tokens/{tokenId}/rotate` | `admin` | 会话 Cookie + 管理员 | 路径 `tokenId`，无请求体 | 200 `{ "token": AppTaskToken, "secret": 字符串 }` |
| `DELETE /api/v1/app-tasks/tokens/{tokenId}` | `admin` | 会话 Cookie + 管理员 | 路径 `tokenId` | 200 `{ "ok": true }` |
| `POST /api/v1/app-tasks` | `public` | Bearer 应用投递令牌（`appTasksSubmitGuard`） | 严格对象 `{ "text", "priority"?, "dedupeKey"? }`（复用队列 `enqueueTaskRequest`） | 201 `SubmitAppTaskResponse`（`deduplicated: false`）；判重命中 200（`deduplicated: true`） |

模块专属错误码（统一形状 `{ error: { code, message, requestId, details? } }`，其余复用平台已有 `invalid_request`、`auth_required`、`auth_forbidden`、`csrf_origin_mismatch`、`not_found`、`internal_error`）：

| 错误码 | 状态码 | 什么时候 |
|---|---|---|
| `app_tasks_token_invalid` | 401 | 投递请求的 Bearer 令牌缺失、畸形、不存在、已轮换或已吊销 |
| `app_tasks_token_name_taken` | 409 | 同一工程下已存在同名令牌（不区分大小写） |
| `app_tasks_payload_too_large` | 413 | 投递请求体超过上限（缺省 256 KiB） |
| `app_tasks_text_blocked` | 422 | 投递的任务说明被安检检查件判为拦截（`details.hits` 同 `Q-09`） |
| `app_tasks_rate_limited` | 429 | 触发单枚令牌每分钟限频或当日限额（带 `Retry-After` 响应头与 `details: { window, limit, used, retryAfterSeconds }`） |

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| AT-01 六条路由与访问级别 | 系统应声明上表 6 条路由（5 条 `admin` 管理路由与 1 条 `public` 应用投递路由），每条显式标注 `x-auth`；5 条管理路由挂 `cookieSession`，投递路由 `x-auth` 为 `public` 且不新增第二种 OpenAPI 安全方案（全文档唯一安全方案仍为 `cookieSession`）；不得改动 `modules/queue` 既有 7 条路由的声明与响应形状。 | [ADR 0002](../adr/0002-模块解剖与契约管线.md) 决定 2、3；`R211`；`Q-01`、`PA-01`、`GW-01` | 契约测试——断言 5 条管理路由 `x-auth=admin` 且带 `cookieSession`、投递路由 `x-auth=public` 且无 `security`、全文档 `securitySchemes` 仅含 `cookieSession`；既有 `queue-contract.test.ts`、`identity-contract.test.ts`、`prod-auth-contract.test.ts` 一字不改全绿 |
| AT-02 严格入参校验与空字符拦截 | 当任意管理路由或投递路由的请求体、路径参数或查询参数不合声明形状、出现表外未知键（含管理面注入 `secret`/`tokenHash`/`apiKey`/`password` 或 `PATCH` 携带 `projectId`，以及投递面携带 `projectId`/`source`/`createdById`/`status`/`tokenId`）、或任意字符串含 `\u0000` 空字符（管理面 `name` 亦禁所有控制字符 `\u0000-\u001f\u007f`）时，系统应一律回 400 `invalid_request`，不写库、不入队、不发事件。 | [ADR 0002](../adr/0002-模块解剖与契约管线.md) 决定 5；`Q-02`、`GW-02` | 集成测试——表驱动非法入参（未知键、`\u0000`、控制字符、越界限频、非 UUID）逐条回 400，数据库表与事件表行数不变 |
| AT-03 旧路径不保留与旧信箱机制退役 | 当请求打到旧生产面信箱路径 `POST /api/ai/{name}/message`（`R211`）或未声明的 `/api/v1/app-tasks/*` 子路径及错误方法（如 `GET /api/v1/app-tasks`）时，系统应一律回 404 `not_found`。新版彻底退役 `.jsonl` 信箱文件、懒生成 `.token` 文件与 5 分钟 SSH 拉取循环。 | `R211`（`docs/parity/routes.csv`、`docs/parity/answers.json`）；`Q-03` | 集成测试——对旧路径与未知子路径/方法各发请求均回 404 `not_found`；运行投递全流程后 `DATA_DIR` 下不产生任何 `app-messages` 目录或 `.jsonl`/`.token` 文件 |
| AT-04 零凭据与零服务器路径外泄 | 除签发（201）与轮换（200）响应中一次性 `secret` 字段外，任何接口响应（含读清单、更新、投递回执与全部错误体）、数据库表行、`queue_tasks.source`、`EventLog` 载荷与服务端结构化日志中均不得出现令牌明文、`tokenHash` 或服务器文件系统绝对路径（如 `DATA_DIR`、`PROJECTS_ROOT`）。 | `B-010`、`Q-06`、`GW-05`、`GW-17`；任务书 §11 条款 6、7 | 契约测试——扫描 `GET /tokens`、`PATCH` 与 `POST /api/v1/app-tasks` 响应 Schema 不含 `secret`/`tokenHash`/`password`/`path`/`root` 键；集成测试——用哨兵 `DATA_DIR`/`PROJECTS_ROOT` 与真实签发 `secret` 跑通全流程与错误分支，扫描所有读响应、事件表、队列行与日志缓冲断言出现次数为 0 |

### 应用投递令牌生命周期（管理面）

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| AT-05 按工程签发令牌与一次性明文 | 当管理员调 `POST /api/v1/app-tasks/tokens` 提交 `{ projectId, name, rateLimitPerMinute?, dailyLimit? }` 时，系统应校验 `projectId` 对应工程存在（不存在回 404 `not_found`）、`name` 去首尾空白后 1–64 码点且无控制字符、`rateLimitPerMinute` 默认 `10`（允许 `1..1000` 或 `null`）、`dailyLimit` 默认 `100`（允许 `1..10000` 或 `null`）；生成格式 `nx_task_<43位base64url>`（32 字节密码学随机熵，共 51 字符）的凭据，在单事务内仅落库 64 位小写十六进制 SHA-256 `tokenHash` 与前 14 位 `tokenPrefix` 并发 `app-tasks.token.created`；若同工程下已存在不区分大小写的同名令牌回 409 `app_tasks_token_name_taken`。完整明文 `secret` 仅本次 201 返回一次。 | `R211`；`GW-25`、`GA-28`、`GA-29`；任务书 §11 条款 7 | 单元测试——验证令牌前缀 `nx_task_`、总长 51、base64url 字符集与 14 位展示前缀；集成测试——签发后查 `GET /tokens` 与数据库表均不含明文 `secret`；不存在的 `projectId` 回 404；同工程大小写仅差异重名建回 409；不同工程允许同名 |
| AT-06 令牌清单与局部更新 | 当管理员调 `GET /api/v1/app-tasks/tokens`（可选 `?projectId=<uuid>`）时，系统应按创建时间降序返回匹配令牌的 `AppTaskToken` 元数据，其中 `usedToday` 按当前 UTC 日实时折算（跨日未写入亦反映为 `0`）。当调 `PATCH /api/v1/app-tasks/tokens/{tokenId}` 时，系统应在单事务 `SELECT ... FOR UPDATE` 内仅合并提供的 `name`、`rateLimitPerMinute`、`dailyLimit`（`projectId` 不可变）；同工程撞名回 409 `app_tasks_token_name_taken`；不存在回 404 `not_found`；值真变了才写库并发 `app-tasks.token.updated`，原值重发回 200 且不写库、不发事件。 | `GW-28`、`GW-08`、`AP-10` | 集成测试——按 `projectId` 过滤准确；修改限频立即生效；跨 UTC 日后 `usedToday` 归 0；原值重发事件数不变；改名撞同工程他牌回 409；传 `projectId` 回 400 |
| AT-07 令牌轮换即时失效旧密文 | 当管理员调 `POST /api/v1/app-tasks/tokens/{tokenId}/rotate` 时，系统应在单事务内以新生成令牌替换 `tokenHash` 与 `tokenPrefix`、更新 `updatedAt` 并发 `app-tasks.token.rotated`，仅本次 200 响应返回新 `secret`；旧明文立时失效（下一次投递回 401 `app_tasks_token_invalid`）；`id`、`projectId`、`name`、限频配置以及当前窗口的已用计数保持不变（防借轮换重置限频）。不存在的 `tokenId` 回 404 `not_found`。 | `GW-26`；任务书 §11 条款 9 | 集成测试——轮换后旧 `secret` 投递回 401、新 `secret` 回 201，入队记录 `source` 中的 `<tokenId>` 不变，当日已用计数与限频保持连续；不存在的 `tokenId` 回 404 |
| AT-08 令牌吊销与工程删除级联清理 | 当管理员调 `DELETE /api/v1/app-tasks/tokens/{tokenId}` 时，系统应在单事务内删除该行并发 `app-tasks.token.revoked`；该令牌随后的投递立回 401，此前已入队的历史任务保留在 `queue_tasks` 不受影响，同工程之后可复用该 `name`。数据库层应对 `app_task_tokens.project_id` 建指向 `projects.id` 的 `ON DELETE CASCADE` 外键：删除工程时该工程下全部应用投递令牌自动级联清理、绝不阻塞工程删除，已删工程的旧令牌随后投递立回 401。 | [ADR 0006](../adr/0006-模块之间的三种关系.md) 决定 1、4；`GW-27`、`AP-10` | 集成测试——吊销后投递回 401、已入队任务犹在、同名可再建；签发令牌后删除工程不被阻塞且令牌表行同步消失，再持旧令牌投递回 401 |
| AT-09 管理面严格限管理员与零回环例外 | 全部 5 条管理路由在未登录时应回 401 `auth_required`，已登录但 `isAdmin=false`（含属于该工程授权用户组的普通成员与工程创建者）时应回 403 `auth_forbidden`；任何回环来源或伪造 `X-Forwarded-For`、`X-Real-IP`、`X-Nexus-User`、`X-Nexus-Role` 均不得免鉴权或升权。 | `B-013`、`I-27`、`PA-04`、`GW-04`、`BK-01` | 集成测试——未登录、普通用户、同工程组成员、伪造回环与身份头分别打 5 条管理路由均回 401/403，库与事件无变化 |

### 托管应用投递入口与安全护栏

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| AT-10 先验 Bearer 令牌（零正文读取与恒时比对） | `POST /api/v1/app-tasks` 仅接受 `Authorization: Bearer <secret>`，绝不读取会话 Cookie，绝不对回环地址或私网来源免鉴权（`B-013`）。`appTasksSubmitGuard` 夹在 `accessGuard` 与 `jsonBodyGuard` 之间：先预检令牌非空、纯可见 ASCII（`0x21..0x7e`）且长度 ≤ 128，再计算 SHA-256 查表并以 `crypto.timingSafeEqual` 对 32 字节摘要恒时比对；缺失、非 Bearer、含非 ASCII/Unicode 字符、过长、不存在或已轮换/吊销的令牌必须在读取或解析请求体**之前**即回 401 `app_tasks_token_invalid`，绝不抛出 500。 | `B-013`、`I-35`、`GW-29`（含非 ASCII 令牌防 500 教训） | 单元测试——空串、Basic 头、含中文/控制字符/超 128 字符令牌均返回未通过不抛错；集成测试——带有效管理员 Cookie 但无 Bearer 头回 401；带伪造回环头回 401；无有效令牌且发送非法非 JSON 正文直接回 401（而非 400） |
| AT-11 无损请求体上限与来源保护 | `appTasksSubmitGuard` 在 Bearer 令牌验票通过后、`jsonBodyGuard` 执行前，经 `hono/body-limit` 强制校验请求体上限（缺省 `256 KiB`，构造调参 `tuning.maxBodyBytes` 可替换）：带 `Content-Length` 与分块流式超限均回 413 `app_tasks_payload_too_large` 且不调用队列；未超限时无损透传给 `jsonBodyGuard` 与 Zod 校验，不触发请求体二次读取错误。无 `Origin` 头的服务端/SDK 请求正常放行；浏览器异源 `Origin` 由前置 `originGuard` 回 403 `csrf_origin_mismatch`。 | `GW-35`、`I-36`、`I-37` | 集成测试——`Content-Length` 超限与分块流超限均回 413 且任务数不变；合法大正文（接近 20,000 码点）正常 201；带异源 `Origin` 回 403 |
| AT-12 复用队列校验、安检与直调 `enqueueInternal` | 投递请求体严格复用 `@nexus/queue` 的 `enqueueTaskRequest`（`text` 去首尾空白后 1..20,000 码点且无 `\u0000`；`dedupeKey` 可选 1..128 码点且无 `\u0000`；`priority` 可选 `low \| normal \| high`，省略时默认 `low`，避免自动化流量默认抢占人工任务）。目标工程唯一取自所验令牌的 `projectId`；系统直调 `queue.service.enqueueInternal({ projectId, text, priority, source: "app-tasks-<tokenId>", dedupeKey, traceId })`，`createdById` 留空：安检拦截回 422 `app_tasks_text_blocked`（带 `details.hits`）且不落库不发事件；安检脱敏则脱敏文本落库并在 201 响应中附 `inspection: { hits }`；成功新建回 201 `{ task: AppTaskReceipt, deduplicated: false, inspection? }` 并唤醒派发器。 | `R211`、`Q-08`、`Q-09`、`Q-10`、`Q-11`（队列规格裁决 6） | 集成测试——默认优先级落库为 `low`、显式 `normal`/`high` 如实生效；`queue_tasks.source` 严格为 `app-tasks-<tokenId>` 且 `createdById` 为 `null`；恒拦检查件桩回 422 且任务数不变；脱敏检查件桩落库脱敏版且 201 带 `inspection.hits`；`text`/`dedupeKey` 含 `\u0000` 或超长回 400 |
| AT-13 按 `dedupeKey` 幂等返回与最小回执 | 当投递携带 `dedupeKey` 且该工程已存在相同键的在途任务（`queued`/`running`/`waiting`）时，沿用 `queue` 数据库部分唯一索引事务判重（`Q-12`）：不新建任务、不发新事件，回 200 `{ task: AppTaskReceipt, deduplicated: true }`；原任务收场（`done`/`failed`/`canceled`）后再用同键投递则新建回 201。响应的 `AppTaskReceipt` 仅含 6 键（`id`、`projectId`、`status`、`priority`、`dedupeKey`、`createdAt`），不暴露任务正文、`createdById`、`reason`、`sandboxId` 或 `waitingReceiptSeq`，防止借 `dedupeKey` 碰撞读取他人任务内容。 | `R211`（解决旧信箱中断重放致重复任务）、`Q-12` | 集成测试——同键连续投递两次：首次 201（`deduplicated: false`）、二次 200（`deduplicated: true`）且 `task.id` 相同、任务数与事件数均仅多一；取消首条后再投回 201 新编号；与人工任务撞同 `dedupeKey` 时回 200 且响应不含人工任务 `text` 与 `createdById`；不带 `dedupeKey` 同正文两次落两条 |
| AT-14 每分钟与每日限频及跨窗重置 | 每次通过认证与形状校验的投递在调 `queue.enqueueInternal` 前，应在 `app_task_tokens` 单行 `SELECT ... FOR UPDATE` 事务内原子核验并预占计数：若 `rateLimitPerMinute !== null` 且当前 UTC 分钟内计数已满，或 `dailyLimit !== null` 且当前 UTC 日内计数已满，立即回 429 `app_tasks_rate_limited`（响应头带 `Retry-After`，`details` 含 `window: "minute" \| "day"`、`limit`、`used`、`retryAfterSeconds`），不调用 `enqueueInternal`；通过时同步刷新 `lastUsedAt`。若随后 `enqueueInternal` 返回 `existing`（判重命中）或 `blocked`（安检拦截），系统应退还本次预占的当日计数（保留分钟计数防重试风暴）。限频计数持久化于数据库，跨分钟或跨 UTC 零点自动归零，进程重启不丢失。 | `FB-09`、`GW-30`、`R211`（替代旧信箱 500 行文件硬封顶） | 单元测试（窗口切分与 `Retry-After` 计算纯函数）+ 集成测试（注入时钟）——分钟限 2：第 3 次立回 429 且带 `Retry-After`、队列未收第 3 单，拨表过 60 秒后回 201；日限 2：判重命中与安检拦截后仍可再入 2 条新单，第 3 条新单回 429，拨表过 UTC 00:00:01 后回 201；重建应用后当日计数仍在 |

### 部署面隔离、模块边界与审计事件

所有事件经 `EventLog.emit` 发出，`source` 固定为 `"app-tasks"`，事件名全部符合 `packages/contracts/src/events.ts` 的 `eventName` 规则，payload 均为严格 `z.strictObject`，请求内触发均携带 `traceId`（等于 `x-request-id`）：

| 事件名 | 触发时机 | `subject` | `payload` 严格键集 |
|---|---|---|---|
| `app-tasks.token.created` | 管理员签发令牌成功（同事务） | `tokenId` | `tokenId`、`projectId`、`name`、`tokenPrefix`、`rateLimitPerMinute`、`dailyLimit`、`actorId` |
| `app-tasks.token.updated` | 管理员修改名称或限频且值有变化（同事务） | `tokenId` | `tokenId`、`projectId`、`actorId`、`changes`（`{ name?, rateLimitPerMinute?, dailyLimit? }`，每项 `{ from, to }`） |
| `app-tasks.token.rotated` | 管理员轮换令牌成功（同事务） | `tokenId` | `tokenId`、`projectId`、`tokenPrefix`、`actorId` |
| `app-tasks.token.revoked` | 管理员吊销令牌成功（同事务） | `tokenId` | `tokenId`、`projectId`、`name`、`tokenPrefix`、`actorId` |
| `app-tasks.task.submitted` | 托管应用投递新入队成功（仅 201 `created`；判重 200 与拦截 422 不发） | `taskId` | `taskId`、`projectId`、`tokenId`、`priority`、`dedupeKey`、`inspectionRedacted` |

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| AT-15 `NEXUS_FACE_MODE` 部署面边界 | 在 `NEXUS_FACE_MODE=all`（缺省）与 `dev` 模式下，组合根应完整挂载 `app-tasks` 全部 6 条路由与 `appTasksSubmitGuard` 并直连本地 `queue.service.enqueueInternal`；在 `NEXUS_FACE_MODE=prod`（纯生产面隔离部署，无开发面队列与派发器，`PA-24`）下，组合根**不得挂载** `app-tasks` 的任何路由与 `appTasksSubmitGuard`，对 `/api/v1/app-tasks` 与 `/api/v1/app-tasks/tokens` 的一切请求均由访问闸回 404 `not_found`。 | `PA-24`；任务书 §11 条款 8 | 集成测试——`faceMode: "all"` 与 `"dev"` 下签发并投递全通；`faceMode: "prod"` 下持管理员 Cookie 打 `/api/v1/app-tasks/tokens` 与持有效/无效 Bearer 打 `POST /api/v1/app-tasks` 均回 404 `not_found` |
| AT-16 模块自治与单向依赖边界 | 本片应落地为独立轻量模块 `modules/app-tasks`，唯一出口为 `index.ts`；只单向依赖 `@nexus/projects`（公开导出的 `projects` 表定义建外键）、`@nexus/queue`（公开导出的校验形状、类型与出口用例）、`@nexus/event-log` 与 `@nexus/{db,http-kit,contracts}`；绝不反向依赖、绝不 import `modules/ai-gateway`、绝不伸入任何他模块内部文件、绝不跨模块共享数据库事务。单文件 ≤ 400 行、`service.ts` ≤ 300 行。 | `AGENTS.md` 铁律 3、7、8；[ADR 0006](../adr/0006-模块之间的三种关系.md) | 架构闸——`pnpm run arch` 通过（零循环、零越界）；静态核对全部文件行数达标 |
| AT-17 五类审计事件与同事务纪律 | 系统应在上表时机发出五类事件：4 类令牌生命周期事件与表写入处于同一数据库事务（写库抛错回滚则事件不多）；`app-tasks.task.submitted` 在 201 新建后发出且与队列发出的 `queue.task.enqueued` 携带相同 `traceId`。所有事件 payload 严格校验键集、绝不含 `secret`、`tokenHash`、任务 `text` 正文或服务器路径。 | [ADR 0002](../adr/0002-模块解剖与契约管线.md) 决定 6；`Q-53`、`Q-54`、`GW-47` | 单元测试——5 个事件名全部通过 `eventName` 正则，多键 payload 被严格 Schema 拒绝；集成测试——逐场景断言事件类型、`source`、`subject`、`traceId`；仓储桩抛错回滚验证零孤儿事件 |

### 页面与端到端

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| AT-18 工程详情页管理面板（ADR 0004） | 在工程详情页（`/projects/$projectId`）的「克隆地址」与「危险动作」之间，当且仅当当前用户为管理员（`isAdmin === true`）且部署面包含开发队列（`faceMode !== "prod"`）时渲染「应用任务投递令牌」`Panel`（非管理员不渲染且**零请求**发往 `/api/v1/app-tasks/tokens`）。面板全部控件取自 `@nexus/ui-kit`、零硬编码色值/像素、零浏览器原生弹窗、768px 以下自适应折行、时间走 `formatLocalTime`：<br>1. 展示本工程令牌清单（名称、`tokenPrefix`、分钟/日限频、`usedToday`、最近使用时间）及可复制的投递接入示例（`POST <当前源>/api/v1/app-tasks` + `<你的令牌>` 占位）；<br>2. 支持签发新令牌与编辑名称/限频；<br>3. 签发或轮换成功后在一次性 `Notice` 卡中展示明文 `secret` 与 `CopyButton`（明文仅存组件本地状态，绝不进查询缓存或浏览器本地存储，关闭或刷新后不可再见）；<br>4. 轮换与吊销均走 `ConfirmButton` 两步确认（8 秒自动复原）；任何失败在卡片/表单内以 `Notice` 常显原因与 `requestId`。 | [ADR 0004](../adr/0004-视觉语言.md)；`GA-29`、`GA-33`、`Q-58`；任务书 §11 条款 2 | 端到端（Playwright）——管理员打开工程详情签发令牌、复制一次性明文、真请求打 `POST /api/v1/app-tasks` 后跳转工程队列页看见新任务（来源含 `app-tasks-<tokenId>`）；执行两步确认轮换与吊销并验证提示与列表刷新；普通用户打开同一工程详情不可见该面板且网络请求数为 0；430px 窄屏无横向溢出，全程零原生弹窗 |

## 旧系统的做法与教训

提炼自 [`docs/parity/routes.csv`](../parity/routes.csv) `R211`、[`docs/parity/backlog.md`](../parity/backlog.md) `B-013` 与 [`docs/spec/queue.md`](queue.md)（仅作行为溯源，实现代理不读旧仓）：

- **双机信箱与 5 分钟轮询延迟**：旧 `R211` 为绕开旧拓扑中生产机到开发机网络不通，在生产机用 `POST /api/ai/{name}/message` 将消息写入 `data/app-messages/<工程>.jsonl`（硬封顶 500 行），再由开发机每 300 秒经 SSH 拉取截断并转发至入队路由。任何中间故障即造成最长 5 分钟延迟或重启重复转单（旧代码注释明言「中途崩就重复转，队列多一条可取消的重复任务」）。新版由应用持令牌直调 `POST /api/v1/app-tasks` 经 `queue.enqueueInternal` 实时落库并唤醒派发器，辅以数据库唯一索引判重键彻底消除重复单。（→ AT-03、AT-12、AT-13）
- **懒生成明文文件令牌与回环免鉴权**：旧信箱依赖磁盘明文 `.token` 文件，开发机入队口则依赖「回环来源即全权管理员」（`B-013`）。新版改由管理员按工程签发高熵 Bearer 令牌、仅存 SHA-256 散列、恒时比对、单工程绑定与两级限频，全线取消回环免鉴权。（→ AT-05、AT-09、AT-10、AT-14）
- **同名路径语义碰撞**：旧系统在开发面（`R013`）与生产面（`R211`）共用 `POST /api/ai/{name}/message` 路径但语义完全不同。新版使用独立版本化路径 `POST /api/v1/app-tasks`，边界一眼分清。（→ AT-01、AT-03）

## 明确不做的

- 不保留 `POST /api/ai/{name}/message` 兼容路径、`data/app-messages/*.jsonl` 文件暂存或 SSH 轮询拉取任务。
- 不向托管应用令牌开放查询任务正文、取消/置顶/重试任务、或访问会话/沙盒/Git/AI 网关的权限（严格单向投递、单工程隔离）。
- 不允许在纯生产隔离模式（`NEXUS_FACE_MODE=prod`）下建立跨机中转信箱或静默缓存未派发任务；分离部署时托管应用直连开发面实例的 `/api/v1/app-tasks`。
- 不在 `modules/app-tasks` 中复写任务入队 SQL、安检规则或派发逻辑，全部经 `modules/queue` 出口复接。
