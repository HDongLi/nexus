# 规格：异地容灾与外部存活状态定制扩展（Track P6）

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-07 |
| 状态 | 定稿候选，待审查（Track P6 定制扩展规格，供 Wave 5 后端与前端实现及独立审查依据） |
| 对应 | 变更 [`docs/changes/2026-12-06-prod-face/design-p6-custom-extensions.md`](../changes/2026-12-06-prod-face/design-p6-custom-extensions.md)、[`proposal.md`](../changes/2026-12-06-prod-face/proposal.md)（决策 2.a）；旧路由 `R196`（容灾新鲜度）、`R197`（手动推云）、`R198`（推云进度）、`R193`（Uptime-Kuma 状态卡）；待办 `B-013`、`B-050`；对接[备份规格](backup.md)（`BK-03`、`BK-09`、`BK-16`、`BK-17`）、[生产认证规格](prod-auth.md)（`PA-24`）与[应用大厅规格](apps-portal.md)（`AP-14`） |
| 读者 | 实现代理照它做，审查代理照它验 |

## 它管什么

管第一条客户线定制扩展包（Track P6，`m`）的两项可选运维能力，形成可插拔独立模块 `modules/dr-extension`，使通用内核与特定云厂商、特定监控工具彻底解耦：

1. **云厂商无关的异地容灾编排与腾讯云 COS 适配（`R196–R198`）**：
   - 通用内核（`modules/backup` 及全部内核模块）不引入任何云厂商 SDK 或外部监控依赖；
   - 扩展模块通过云厂商无关的 `ObjectStoreAdapter` 抽象接口编排异地容灾，默认内置零第三方 SDK 的腾讯云 COS XML Auth v5 轻量流式/分片适配；
   - 严格坚持**手动触发纪律**（不挂自动定时器、不自动响应 `backup.run.*` 推送），由数据库表 `dr_runs` / `dr_items` 持久化单飞锁、实时进度与历史审计，彻底取代旧版进程内存 `_dr_job`；
   - 通过 `modules/backup` 只读出口 `listLatestRetainedArtifacts()` 读取最新保留工程备份产物，通过只读 `EventLog` 查询 `backup.run.{succeeded,partial}` 向管理员提示是否有新备份待推送；**严禁**将平台本机快照（`targetKind === "registry"`）推送至云端对象存储。
2. **可选的外部存活状态卡与 Uptime-Kuma 适配（`R193`）**：
   - 通过监控工具无关的 `UptimeMonitorAdapter` 接口与 Uptime-Kuma 只读状态页客户端，由服务端异步拉取监控项状态、24 小时可用率与延迟；
   - 支持独立超时、默认绕过系统代理选项、单飞合并与短期内存缓存，上游异常或超时时优雅降级为缓存/不可用提示，**绝不阻塞或拖慢 `/prod` 页面加载**。
3. **环境变量隔离与按需可控显隐**：
   - 所有云端密钥与外部地址一律仅经服务端环境变量注入内存，不入库、不入日志、不入事件、不入接口响应；
   - 未配置对应环境变量（或显式关闭总开关）时零加载外部适配器、零启动报错、零建暂存目录、对应运维路由完全不挂载（回 404），`/prod` 管理台通过轻量能力发现接口优雅隐藏未启用的卡片且不发出多余 404 请求。
4. **管理界面入口（[ADR 0004](../adr/0004-视觉语言.md)）**：
   - 在 `/prod` 生产管理台按需嵌入「异地容灾」与「存活监控」两张管理员专属 `Panel`（两步确认手动推云、3 秒轮询实时进度、新鲜度与历史明细、降级状态常显、零浏览器原生弹窗）。

**明确不管**：

- 生产数据本地热备、每日 `04:33` 定时备份、保留轮换与平台本机 `0600` 注册表快照（归[备份规格](backup.md)与 `modules/backup`）。
- 平台本机注册表快照（`registry`）的加密外传或在线云端一键恢复覆盖生产库（前者需另立离线主密钥客户端加密 ADR，后者属高危恢复提案）。
- 将生产备份与异地推云串成自动流水线（遵守「自动推云可能把坏数据覆写远端好副本」的实弹纪律）。
- Uptime-Kuma 自身的部署、监控项增删改查或管理后台反向代理（本扩展仅只读消费其公开状态页 API）。
- 兼容旧版 `/api/backup/dr-status`、`/api/backup/dr-run`、`/api/backup/dr-job`、`/api/platform/kuma` 路径，以及旧版脱敏打包 `nexus-server.json` / `.jsonl` 日志的做法。

## 术语

| 词 | 意思 |
|---|---|
| 定制扩展包（Track P6，`m`） | 按[任务书](../charter.md) §7.2、§8.3 划归第一条客户线的可选能力模块 `modules/dr-extension`：通用内核对它零依赖，未配置时零加载、零报错 |
| 对象存储适配器（`ObjectStoreAdapter`） | 扩展模块内部隔离云厂商差异的只读/上传/修剪接口；默认提供腾讯云 COS V5 零 SDK 轻量实现，换云厂商只需替换适配层 |
| 外部存活适配器（`UptimeMonitorAdapter`） | 扩展模块内部隔离外部监控工具差异的只读接口；默认提供 Uptime-Kuma 状态页实现 |
| 容灾运行（`DrRun`） | 一次管理员手动触发的异地容灾推送顶层记录，持久化于 `dr_runs`，含进度与终态（`running` \| `succeeded` \| `partial` \| `failed` \| `interrupted`），取代进程内存 `_dr_job` |
| 容灾明细项（`DrItem`） | 一次容灾运行中针对单份最新保留工程备份产物的执行记录，持久化于 `dr_items`（`succeeded` \| `failed` \| `skipped`） |
| 目标指纹（`targetFingerprint`） | 由 `<provider>:<bucket>:<region>:<prefix>` 组成的非密钥目标标识，用于隔离不同桶或前缀的去重与保留轮换记录，绝不含凭据或内网地址 |
| 平台本机快照排除铁律 | 任何 `targetKind === "registry"` 或缺 `bindingId`/`projectId`/`serverId` 的本机快照绝不进入异地容灾清单、数据库表或云端对象存储（与 `BK-09`、`BK-17` 双保险对齐） |
| 新鲜度警线（`staleThresholdHours`） | 异地容灾久未成功推送的告警阈值（配置项 `DR_COS_STALE_HOURS`，缺省 `168` 小时即 7 天，范围 `1..2160`） |
| 缓存降级态（`degraded`） | 外部存活监控上游临时超时或失败、但存在未过 `UPTIME_KUMA_STALE_TTL_SECONDS` 的历史好结果时，返回该缓存结果并附脱敏告警提示 |

下文的「任务书」指 [`docs/charter.md`](../charter.md)；`R`、`B` 编号分别见 [`docs/parity/routes.csv`](../parity/routes.csv)、[`docs/parity/backlog.md`](../parity/backlog.md)；`BK`、`PA`、`AP`、`RL`、`IN` 编号分别对应[备份](backup.md)、[生产认证](prod-auth.md)、[应用大厅](apps-portal.md)、[发布](release.md)、[安检](inspection.md)规格。

## 要求

每条三样：EARS 要求句、来源、验收方式。验收沿用四类测试：**单元测试**（COS Auth v5 签名向量、XML 解析、新鲜度与进度纯函数、Uptime 规范化与脱敏、事件校验，不碰数据库）、**集成测试**（进程内数据库 PGlite 打真路由、本地 `node:http` 假 COS / 假 Uptime-Kuma 真实 HTTP 协议联调、注入时钟与执行器桩）、**契约测试**（读生成的 OpenAPI 3.1 文档）、**端到端测试**（Playwright 真浏览器 + 真 Cookie）。

### 形状定义

- `ExtensionCapabilities` 恰好两个键（严格对象）：`{ "dr": { "enabled": 布尔, "provider": 字符串 | null }, "uptime": { "enabled": 布尔, "provider": 字符串 | null } }`。
- `DrTargetSummary` 恰好四个键（严格对象，绝不含凭据、端点 URL 或内网地址）：`{ "provider": 字符串, "bucket": 字符串, "region": 字符串, "prefix": 字符串 }`。
- `DrRun` 恰好十八个键（严格对象）：`{ "id": UUID, "trigger": "manual", "provider": 字符串, "status": "running" | "succeeded" | "partial" | "failed" | "interrupted", "force": 布尔, "projectId": UUID | null, "createdById": UUID | null, "startedAt": ISO时间, "finishedAt": ISO时间或空串, "totalItems": 整数, "completedItems": 整数, "succeededCount": 整数, "failedCount": 整数, "skippedCount": 整数, "totalBytes": 整数, "uploadedBytes": 整数, "currentLabel": 字符串, "summary": 字符串 }`。
- `DrItem` 恰好十三个键（严格对象）：`{ "id": UUID, "artifactId": UUID, "bindingId": UUID, "projectId": UUID, "serverId": UUID, "targetKind": "db" | "file" | "dir", "declaredPath": 字符串, "fileName": 字符串, "sizeBytes": 整数, "sha256": 六十四位小写十六进制, "status": "succeeded" | "failed" | "skipped", "reason": 字符串, "finishedAt": ISO时间 }`。
- `DrStatus` 恰好十二个键（严格对象）：`{ "target": DrTargetSummary, "runningRunId": UUID | null, "lastSucceededAt": ISO时间或空串, "lastFailedAt": ISO时间或空串, "lastRun": DrRun | null, "stale": 布尔, "staleThresholdHours": 整数, "keepCopies": 整数, "latestBackupAt": ISO时间或空串, "eligibleArtifactCount": 整数, "pendingArtifactCount": 整数, "hasNewerBackup": 布尔 }`。
- `UptimeMonitorItem` 恰好七个键（严格对象）：`{ "id": 字符串, "name": 字符串, "group": 字符串, "status": "up" | "down" | "pending" | "maintenance" | "unknown", "uptime24h": 数值(0..100) | null, "pingMs": 整数(>=0) | null, "checkedAt": ISO时间或空串 }`。
- `UptimeSummary` 恰好四个键（严格对象）：`{ "total": 整数, "up": 整数, "down": 整数, "degraded": 整数 }`。
- `UptimeStatus` 恰好七个键（严格对象）：`{ "provider": 字符串, "state": "ok" | "degraded" | "unavailable", "cached": 布尔, "fetchedAt": ISO时间或空串, "summary": UptimeSummary, "monitors": UptimeMonitorItem[], "reason": 字符串 }`。

### 路由与总则

| 路由 | 访问级别 | 挂载条件 | 请求入参（严格 Zod） | 成功回应 |
|---|---|---|---|---|
| `GET /api/v1/extensions/capabilities` | `admin` | 始终挂载（零库查、零外网） | 无 | 200 `ExtensionCapabilities` |
| `GET /api/v1/dr/status` | `admin` | 仅当 DR 已启用（否则未挂载回 404） | 无 | 200 `DrStatus` |
| `POST /api/v1/dr/runs` | `admin` | 仅当 DR 已启用（否则未挂载回 404） | 可选严格对象 `{ "force"?: 布尔, "projectId"?: UUID }` | 202 `{ "run": DrRun }`（异步执行，不阻塞请求） |
| `GET /api/v1/dr/runs` | `admin` | 仅当 DR 已启用（否则未挂载回 404） | 查询串 `limit`?（1..100，默认 20） | 200 `{ "runs": DrRun[] }`，新的在前 |
| `GET /api/v1/dr/runs/{runId}` | `admin` | 仅当 DR 已启用（否则未挂载回 404） | 路径参数 `runId`（UUID） | 200 `{ "run": DrRun, "items": DrItem[] }` |
| `GET /api/v1/extensions/uptime/status` | `admin` | 仅当外部存活监控已启用（否则未挂载回 404） | 查询串 `refresh`?（`"true" \| "false"`，默认 `"false"`） | 200 `UptimeStatus` |

模块专属错误码（统一形状 `{ error: { code, message, requestId, details? } }`，其余复用 `invalid_request`、`auth_required`、`auth_forbidden`、`csrf_origin_mismatch`、`not_found`、`internal_error`）：

| 错误码 | 状态码 | 什么时候 |
|---|---|---|
| `dr_already_running` | 409 | 已有容灾运行处于 `running` 态时再次触发；`details.runningRunId` 给出当前在跑编号 |
| `dr_no_artifacts` | 409 | 当前不存在可供推送的工程保留备份产物（或指定 `projectId` 尚无保留产物） |

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| DR-01 六条管理级路由与唯一安全方案 | 系统应声明上表 6 条路由，访问级别均为 `admin`（`x-auth: "admin"`，全部挂 `cookieSession`），不新增第二种 OpenAPI 安全方案；未登录回 401 `auth_required`，非管理员回 403 `auth_forbidden`，**严禁任何按回环地址或转发头免鉴权的例外**。 | [ADR 0002](../adr/0002-模块解剖与契约管线.md) 决定 2、3；`B-013`；`BK-01` | 契约测试——6 条路由 `x-auth` 全为 `admin` 且带 `cookieSession`，全文档唯一 `securityScheme` 仍为 `cookieSession`；集成测试——未登录、普通用户、伪造回环与身份头打 6 条路由分别回 401/403 |
| DR-02 严格入参校验与空字符拦截 | 当任意路由的请求体、路径参数或查询串不合声明形状、出现表外未知键（如携带 `secretKey`、`bucket`、`trigger`、`endpoint`）、`limit` 越界、或非合法 UUID 时，系统应一律回 400 `invalid_request`，不写库、不启任务、不发外网请求、不发事件。 | [ADR 0002](../adr/0002-模块解剖与契约管线.md) 决定 5；`BK-02` | 契约测试——所有请求体 `additionalProperties: false`；集成测试——表驱动非法入参逐条回 400 且 `dr_runs`/事件表无增量 |
| DR-03 旧路径不保留与零内核云耦合 | 当请求打到旧路径 `/api/backup/dr-status`、`/api/backup/dr-run`、`/api/backup/dr-job` 或 `/api/platform/kuma` 时，无论扩展是否启用，系统均应回 404 `not_found`。`modules/backup` 及其他全部通用内核模块不得 import `@nexus/dr-extension`，全仓不得引入腾讯云 COS 或 Uptime-Kuma 的重型第三方 SDK 依赖。 | `BK-03`；决策 2.a；任务书 §2.2、§7.2 | 集成测试——4 条旧路径在启用与未启用扩展两种配置下均回 404；架构闸与静态检查——`pnpm run arch` 0 违规，`package.json` 零 `cos-nodejs-sdk-v5` 类依赖 |
| DR-04 零凭据、零内网路径与零原文外泄 | 全部 6 条路由响应（含错误体）、数据库表 `dr_runs`/`dr_items`、`EventLog` 载荷以及结构化日志中均不得出现 `DR_COS_SECRET_ID`、`DR_COS_SECRET_KEY`、`DR_COS_SECURITY_TOKEN`、签名串 `q-signature`；全部 HTTP 响应与 `EventLog` 载荷还不得出现 `DR_COS_ENDPOINT`、`UPTIME_KUMA_BASE_URL`、服务器主机/IP/账号、文件系统绝对路径（`DATA_DIR`、`BACKUP_ROOT`、`DR_STAGING_ROOT`、远端 `appRoot`）或远端/上游原始 stderr 与响应正文。 | `B-010`、`BK-04`；任务书 §11 条款 6、7 | 契约测试——扫描全部响应 Schema 不含 `secret`/`key`/`token`/`password`/`endpoint`/`url`/`path`/`root`/`dir`/`stderr`/`stdout` 违规键（仅允许 `declaredPath`）；集成测试——以哨兵密钥、哨兵 `DATA_DIR`/`DR_STAGING_ROOT` 与含内网地址的上游报错跑通全流程，断言所有 HTTP 响应、库表、事件表零命中，日志零密钥命中 |
| DR-05 平台本机快照绝对排除铁律 | 异地容灾在任何情形下均**不得读取、打包或上传**平台本机快照（`targetKind === "registry"`、`<BACKUP_ROOT>/registry/*`）以及平台凭据配置；扩展模块除消费 `backup.service.listLatestRetainedArtifacts()`（`BK-17`）外，必须在自身执行器与 `dr_items` 数据库 `CHECK` 约束双层强制拒绝 `targetKind === "registry"` 或缺 `bindingId`/`projectId`/`serverId` 的记录（命中时跳过并记安全告警日志）。未来若需平台控面异地备份，须另立客户端加密 ADR。 | `BK-09`、`BK-17`；决策 2.a；`B-004` | 单元测试——向执行器注入混有 `registry` 项的假产物清单，断言被完全过滤且 `ObjectStoreAdapter` 零收到该项；集成测试——数据库层直插 `target_kind = 'registry'` 被 CHECK 约束拒绝 |

### 扩展装配、凭据隔离与路由可控显隐

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| DR-06 环境变量白名单与全有全无校验 | 扩展配置仅从进程环境变量白名单（`DR_EXTENSION_ENABLED`、`DR_COS_*`、`DR_STAGING_ROOT`、`UPTIME_KUMA_*`）读取，绝不入仓或入数据库。`DR_COS_SECRET_ID`、`DR_COS_SECRET_KEY`、`DR_COS_BUCKET`、`DR_COS_REGION` 四项必须**同存同缺**，`UPTIME_KUMA_BASE_URL` 与 `UPTIME_KUMA_SLUG` 两项必须**同存同缺**：缺项、格式非法或生产模式配置非 HTTPS 自定义 COS 端点时，应在启动阶段 `loadConfig` 立即报错退出，错误信息只点名环境变量名、**严禁回显任何密钥值**；全部未配时启动零报错、零实例化外部适配器、零创建 `DR_STAGING_ROOT` 目录。 | 任务书 §11 条款 7；`PA-10`、`PA-11` 同款启动失败快检 | 单元测试（`dr-extension-config.test.ts`）——空环境通过且双项为 `undefined`；逐一缺 1 项均抛错且报错文本不含传入的哨兵密钥值；非法桶名/前缀/超时/生产 `http://` 端点均抛错 |
| DR-07 路由可控显隐与总开关 | 当 `DR_EXTENSION_ENABLED=false` 时，即使宿主环境中存在 `DR_COS_*` 或 `UPTIME_KUMA_*`，系统仍应将其视为禁用，不实例化任何适配器。`GET /api/v1/extensions/capabilities` 始终挂载并如实报告 `{ dr: { enabled, provider }, uptime: { enabled, provider } }`；当 `dr.enabled === false` 时，组合根不得挂载 4 条 `/api/v1/dr/*` 路由（访问一律由 `accessGuard` 回 404）；当 `uptime.enabled === false` 时，组合根不得挂载 `/api/v1/extensions/uptime/status`（访问回 404）。两项能力可完全独立启停，互不影响。 | 决策 2.a；`PA-24`、`AT-15` 条件挂载先例 | 集成测试——4 种组合（全关、仅 DR、仅 Uptime、全开）+ `DR_EXTENSION_ENABLED=false` 总开关逐一断言 `capabilities` 返回值与各运维路由 200/404 边界 |
| DR-08 云厂商与监控工具无关抽象 | 扩展模块内部业务层（`service.ts`、`runner.ts`、`repo.ts`、`routes.ts`、`schemas.ts`）只依赖云厂商无关的 `ObjectStoreAdapter` 与监控无关的 `UptimeMonitorAdapter` 接口，不得出现腾讯云 COS 或 Uptime-Kuma 协议细节；COS V5 签名与 XML API 隔离在 `cos-signer.ts` / `cos-adapter.ts`，Uptime-Kuma 状态页解析隔离在 `kuma-client.ts`。 | 任务书 §7.2、§8.3（V/R/M 边界）；决策 2.a | 架构检查与代码审阅——替换内存假 `ObjectStoreAdapter` / `UptimeMonitorAdapter` 即可跑通全部业务用例与集成测试，零 COS/Kuma 常量泄露到 `service.ts` 与 `schema.ts` |

### 异地容灾手动推送与落库作业态（`R196–R198`）

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| DR-09 严格手动触发纪律与备份事件联动 | 异地容灾**只能**由管理员通过 `POST /api/v1/dr/runs` 手动触发：模块不注册任何定时推送任务，绝不订阅 `backup.run.*` 自动发起推云，数据库层以 `CHECK (trigger = 'manual')` 兜底禁止非手动记录。模块通过只读查询 `EventLog` 的 `backup.run.succeeded` / `backup.run.partial` 与 `backup.service.listLatestRetainedArtifacts()`，在 `GET /api/v1/dr/status` 中计算 `latestBackupAt`、`eligibleArtifactCount`、`pendingArtifactCount` 与 `hasNewerBackup`，仅向管理员展示「有新备份待手动推送」信号。 | 决策 2.a；`BK-17`；`R197`（用户裁定仅手动推） | 集成测试——跑完一轮 `modules/backup` 备份并发出 `backup.run.succeeded` 后，断言 `dr_runs` 行数为 0（绝不自动触发），同时 `GET /api/v1/dr/status` 的 `hasNewerBackup` 翻真、`pendingArtifactCount` 准确反映新增产物数 |
| DR-10 异步触发、库级单飞互斥与空产物保护 | 当管理员调 `POST /api/v1/dr/runs`（可选 `{ force?, projectId? }`）时：若指定 `projectId` 不存在回 404 `not_found`；若筛选后无任何可推送的工程保留备份产物回 409 `dr_no_artifacts`（不新建空运行、不改写新鲜度）；否则在单一事务内插入 `dr_runs`（`status = 'running'`、`totalItems` 与 `totalBytes` 按快照清单预填）并发 `dr-extension.run.started` 事件，立即回 202 `{ run }` 并在后台异步执行，不在请求路径上阻塞等待。通过数据库部分唯一索引 `dr_runs_one_running`（`WHERE status = 'running'`）保证全平台至多一条在途推送；撞锁回 409 `dr_already_running` 并带 `details.runningRunId`。 | `AGENTS.md` 铁律 10；`BK-05`；`R197` | 集成测试——触发后立即 202；在途并发再触发回 409 且 `details.runningRunId` 准确；无备份产物时回 409 `dr_no_artifacts`；不存在的 `projectId` 回 404；`pnpm gate:l0` `blocking` 闸全绿 |
| DR-11 落库进度与历史取代内存 `_dr_job` | 后台执行器推进每一项（以及大文件分片上传期间节流刷新）时，应将 `completedItems`、`succeededCount`、`failedCount`、`skippedCount`、`uploadedBytes`、`currentLabel` 持久化更新至 `dr_runs`，并将每项结果落库为 `dr_items`。`GET /api/v1/dr/runs` 返回按 `startedAt` 降序的历史清单，`GET /api/v1/dr/runs/{runId}` 返回实时或终态 `{ run, items }`（不存在回 404）。进程重启后历史运行、明细与新鲜度完整保留。 | `R198`（旧进程内存 `_dr_job` 重启即丢）；`B-050` | 集成测试——上传中途轮询 `GET /api/v1/dr/runs/{runId}` 可见 `completedItems` 与 `uploadedBytes` 递增；收场后重建应用实例重查，历史运行、明细与 `lastSucceededAt` 全部完好 |
| DR-12 校验优先、幂等去重、流式分片上传与零残留暂存 | 对清单中的每份工程保留产物（已验证 `isSafeFileName(fileName)` 且 `targetKind !== "registry"`），执行器按序执行：<br>1. **远端幂等判重**：当 `force !== true` 时，先对目标对象键 `<prefix>/artifacts/<projectId>/<bindingId>/<fileName>` 发起异步 `HEAD`；若远端已存在且字节数与 `x-cos-meta-sha256` 匹配，记 `skipped` 跳过拉取与上传；<br>2. **流式拉取与强校验**：经 `servers.executor.download` 将远端 `<appRoot>/<projectId>/backups/<fileName>` 流式拉至本机 `0700`/`0600` 暂存文件，流式计算 SHA-256 与字节数并与备份账本核对；**校验不符或拉取失败立即中止该项上传并记 `failed`**；<br>3. **流式上传与分片清理**：不超过 `DR_COS_MULTIPART_THRESHOLD_MIB`（缺省 16 MiB）走流式单 `PUT`（附 `Content-Length` 与 `x-cos-meta-sha256`）；超过阈值走标准 COS XML Multipart Upload（缺省 8 MiB 分片，单片重试至多 2 次），失败或被中止时尽力调 `AbortMultipartUpload` 清理残片；<br>4. **脱敏清单与成功后才修剪**：全批结束后若有成功项，上传脱敏 `manifest.json` 并仅在 `succeeded`/`partial` 时更新 `<prefix>/latest.json`（零密钥/零路径）；每项成功落库后仅对该 `(bindingId, declaredPath)` 超出 `DR_COS_KEEP_COPIES`（缺省 7）的旧远端对象执行修剪，**失败或跳过绝不删除远端好副本**；<br>5. **零本地残留**：无论成功、失败或中止，`finally` 必删除本地临时文件并在运行收场后清理 `<DR_STAGING_ROOT>/<runId>`。 | `R197`、`BK-08`、`AGENTS.md` 铁律 10；任务书 §11 条款 1、7 | 单元测试——COS Auth v5 官方向量校验、分片切分与 XML 构造/解析；集成测试（本地真实 `node:http` 假 COS 服务端）——验证单 `PUT`、分片上传与中止清理、二次触发不带 `force` 命中 `HEAD` 跳过、带 `force: true` 强制重传、篡改校验和拦截不上传、成功后才修剪旧远端副本、收场后暂存目录零残留 |
| DR-13 终态归类、新鲜度警线与历史保留 | 运行收场按明细归类终态：`failedCount === 0` 为 `succeeded`；`succeededCount + skippedCount > 0 && failedCount > 0` 为 `partial`；`succeededCount + skippedCount === 0 && failedCount > 0` 为 `failed`。`GET /api/v1/dr/status` 按当前 `targetFingerprint` 计算：`lastSucceededAt` 取最近一次 `succeeded` 收场时刻、`lastFailedAt` 取最近一次 `failed` 或 `partial` 收场时刻；当 `lastSucceededAt === ""` 或 `now - lastSucceededAt > DR_COS_STALE_HOURS` 时 `stale` 为真。`dr_runs`/`dr_items` 不对 `projects`/`servers`/`deploy_bindings`/`backup_artifacts` 建外键，删除工程、绑定或服务器不被阻塞且容灾历史犹存。 | `B-050`、`BK-12`、`BK-13`、`BK-15`；`R196` | 单元测试（终态归类与新鲜度表驱动）+ 集成测试——全成、半败（验证 `lastFailedAt` 更新且不覆盖 `lastSucceededAt`）、全败、拨表超 168h 变 `stale: true`、切换前缀隔离新鲜度、删工程/绑定后容灾历史仍可查 |
| DR-14 启动对账与优雅关停 | 平台启动听端口之前，`drExtension.service.reconcileAtBoot()` 应将上次进程异常退出残留的 `status = 'running'` 运行行置为 `interrupted`（填 `finishedAt`、清空 `currentLabel`、写人话原因、同事务发 `dr-extension.run.interrupted` 事件），并清扫 `DR_STAGING_ROOT` 下的残留临时目录（若目录存在）。平台关停时，`drExtension.service.shutdown()` 应中止在途下载、COS 上传与 Uptime-Kuma 请求并至多等待 2 秒，不留僵尸连接或子进程。 | `BK-11`、`RL-51`；任务书 §11 条款 15 | 集成测试——直写 `running` 行并放残余暂存文件后重启装配：启动前该行变 `interrupted`、事件落地、残余文件清空且可立启新推送；关停测试验证在途上传被 `AbortSignal` 中止并在 2 秒内收尾 |

### 外部存活状态卡（`R193`）

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| DR-15 只读服务端拉取、独立超时与绕代理 | 当外部存活监控启用时，`kuma-client.ts` 应使用异步 `node:http`/`node:https` 只读请求 `<UPTIME_KUMA_BASE_URL>/api/status-page/<slug>` 与 `/api/status-page/heartbeat/<slug>`，施加单次硬超时 `UPTIME_KUMA_TIMEOUT_MS`（缺省 3000 ms，范围 `500..15000`）与单响应 `1 MiB` 体积上限；当 `UPTIME_KUMA_BYPASS_PROXY=true`（缺省）时每次请求构造独立 `Agent({ keepAlive: false })` 并在收场销毁，100% 绕过 `HTTP_PROXY`/`HTTPS_PROXY`/`NODE_USE_ENV_PROXY=1`；解析输出严格剔除控制字符并规范化为 `UptimeMonitorItem[]`，绝不向上层透出原始 URL、主机、端口或异常栈。 | `R193`；`IN-27`、`GW-39`、`PA-16` 代理隔离实弹教训；`AGENTS.md` 铁律 10 | 单元测试——Uptime-Kuma JSON 解析与异常字段容错；集成测试（本地 `node:http` 假 Kuma）——验证正常解析、设 `HTTP_PROXY` 指向死端口且 `NODE_USE_ENV_PROXY=1` 时仍直连成功、超时在规定毫秒内截断、超 `1 MiB` 响应被拒绝且无地址外泄 |
| DR-16 单飞合并、短期缓存与优雅降级不拖慢 `/prod` | `GET /api/v1/extensions/uptime/status` 应在模块内维护有界内存缓存（新鲜期 `UPTIME_KUMA_CACHE_TTL_SECONDS` 缺省 30 s，旧缓存降级窗 `UPTIME_KUMA_STALE_TTL_SECONDS` 缺省 300 s）与在途单飞合并（并发请求共享同一次上游拉取）：<br>1. 命中新鲜缓存直接 200 返回（`state: "ok"`, `cached: true`），不发上游请求；<br>2. 上游超时、断连或非 200/畸形 JSON 时，若存在未过降级窗的旧缓存，200 返回该缓存并标 `state: "degraded"`、`cached: true` 与脱敏人话提示；若无可用缓存或已过降级窗，200 返回 `state: "unavailable"`、`monitors: []` 与脱敏人话提示；<br>3. 带 `?refresh=true` 时绕过新鲜缓存强制拉取一次（同飞合并，且距上次强制拉取不足 3 秒时直接返回当前缓存防刷上游）；<br>4. 不启后台常驻轮询定时器，仅按需拉取。 | `R193`（旧实现未部署即 503 拖慢管理台）；任务书 §10.3 | 集成测试（注入时钟 + 本地假 Kuma）——验证 30s 内命中缓存上游只收 1 次请求、并发 5 请求仅发 1 次上游、关闭上游后 300s 内回 `degraded` 保留监控项、拨表过 300s 回 `unavailable`、`?refresh=true` 3 秒内冷却、全过程零后台定时器 |

### 模块边界与审计事件

全部事件经 `EventLog.emit` 发出，`source` 固定为 `"dr-extension"`，事件名全部通过 [`packages/contracts/src/events.ts`](../../packages/contracts/src/events.ts) 的 `eventName` 正则校验，payload 均为严格 `z.strictObject`，手动触发携带 `traceId`（等于 `x-request-id`），启动对账不带 `traceId`：

| 事件名 | 触发时机 | `subject` | `payload` 严格键集 |
|---|---|---|---|
| `dr-extension.run.started` | 新容灾运行落库为 `running`（同事务） | `runId` | `runId`、`trigger`（`"manual"`）、`provider`、`force`、`projectId`、`actorId` |
| `dr-extension.run.succeeded` | 运行以 `succeeded` 收场（同事务） | `runId` | `runId`、`trigger`（`"manual"`）、`provider`、`succeededCount`、`skippedCount`、`totalBytes`、`uploadedBytes` |
| `dr-extension.run.partial` | 运行以 `partial` 收场（同事务） | `runId` | `runId`、`trigger`（`"manual"`）、`provider`、`succeededCount`、`failedCount`、`skippedCount`、`totalBytes`、`uploadedBytes` |
| `dr-extension.run.failed` | 运行以 `failed` 收场（同事务） | `runId` | `runId`、`trigger`（`"manual"`）、`provider`、`failedCount`、`skippedCount` |
| `dr-extension.run.interrupted` | 启动对账将残留 `running` 置为 `interrupted`（同事务） | `runId` | `runId`、`trigger`（`"manual"`）、`provider` |

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| DR-17 架构闸合规、单向依赖与文件预算 | 扩展模块落位 `modules/dr-extension`，唯一出口为 `index.ts`；只单向依赖 `@nexus/backup`、`@nexus/servers`、`@nexus/event-log`、`@nexus/timers` 的 `index.ts` 出口与基础包 `@nexus/{db,http-kit,contracts}`，不改 `tools/gates/arch.ts` 与 `dependency-cruiser.mjs`，零循环依赖、零伸入他模块内部文件、零跨模块共享事务、零请求路径同步阻塞调用（`*Sync`）。单文件 ≤ 400 行，`service.ts` ≤ 300 行。 | `AGENTS.md` 铁律 3、4、7、8、10；[ADR 0006](../adr/0006-模块之间的三种关系.md) | 架构与 L0 闸——`pnpm gate:l0` 6/6 全绿（含 `arch` 与 `blocking`），无文件超行 |
| DR-18 五类审计事件与同事务纪律 | 系统应在上表 5 个时机与 `dr_runs` 写库同一事务内发出对应事件（仓储抛错回滚则事件零残留）；所有 payload 严检键集、绝不含密钥、签名、桶 URL、服务器地址或文件系统路径。 | [ADR 0002](../adr/0002-模块解剖与契约管线.md) 决定 6；`BK-16` | 单元测试——5 个事件名过 `eventName`、多键 payload 被拒；集成测试——各场景断言事件类型、`source`、`subject`、`traceId` 与回滚零孤儿事件 |

### 页面与端到端

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| DR-19 `/prod` 可选扩展面板与优雅隐藏 | 在 `/prod` 生产管理台（仅通过 `AdminRequired` 管理员闸后挂载，普通用户零请求）中：<br>1. 先查 `GET /api/v1/extensions/capabilities`：对应能力为 `false` 时**完全不渲染**对应 `Panel` 且**不发出** `/api/v1/dr/*` 或 `/api/v1/extensions/uptime/status` 请求（零 404 报错）；<br>2. 启用 DR 时渲染「异地容灾」`Panel`：展示脱敏目标摘要（`provider` / `bucket` / `region` / `prefix`）、新鲜度 `StatusBadge`、有新本地备份待推送提醒与失败常显行；手动触发使用 `ConfirmButton`（两步确认、8 秒自动复原、无原生弹窗）；推送进行中禁用触发钮、每 3 秒轮询进度并常显已完成项数/已上传字节/当前项脱敏标签与原生语义 `<progress>` 进度条（零行内 `style=`）；下方列出最近推送历史并支持按需展开逐项明细（按 `/prod` 已有名称索引显示工程与服务器名）；409 冲突同步拉取在跑状态，500 保留既有视图并常显带 `requestId` 的 `Notice`；<br>3. 启用 Uptime 时渲染「存活监控」`Panel`：展示汇总 `StatusBadge`、最近拉取时间与手动刷新按钮、按项展示状态徽标/24 小时可用率/延迟；`degraded` 时常显 `Notice tone="info"` 并保留缓存项，`unavailable` 时常显 `Notice tone="error"` 脱敏原因；<br>4. 全部样式与控件取自 `@nexus/ui-kit`（遵循 [ADR 0004](../adr/0004-视觉语言.md)，零行内 `style=` 与硬编码色值/像素），时间走 `formatLocalTime`、体积走 `formatSize`，430px 窄屏零横向溢出。 | [ADR 0004](../adr/0004-视觉语言.md)；`AP-14`、`BK-18`；任务书 §11 条款 2 | 端到端（Playwright）——① 默认未配置时打开 `/prod`：两张扩展卡均不可见、网络面板零 `/api/v1/dr/*` 与 `/uptime/` 请求、既有 `/prod` 面板完好；② 在隔离实例中配置假 COS + 假 Kuma 并走增强后的假备份服务器闭环：管理员两步确认手动推云 → 看到进度推进与收场终态 → 展开明细见产物项 → 验证 Uptime 卡正常显示与上游断连后降级显示缓存；③ 430px 窄屏零横向溢出，全程零原生弹窗与零行内 `style=` |

## 旧系统的做法与教训

提炼自 [`docs/parity/routes.csv`](../parity/routes.csv)（`R193`、`R196–R198`）、[`docs/parity/backlog.md`](../parity/backlog.md)（`B-013`、`B-050`）与 [`docs/spec/backup.md`](backup.md)（仅作行为溯源，实现代理不读旧仓）：

- **进程内存 `_dr_job` 重启即失与 `/proc/net/dev` 粗估进度**：旧 `R197`/`R198` 把推云任务态放在进程内存字典 `_dr_job` 中，并另起线程采 `/proc/net/dev` 估算上传流量；进程重启或崩溃即丢状态、无法判断上次推云是否成功、也不能跨 OS 移植。新版将作业态与逐项明细持久化至 `dr_runs`/`dr_items`，按真实上传字节累计进度并由启动对账收尾中断任务。（→ DR-11、DR-12、DR-14）
- **配置与密钥同盘混存、手写脱敏临时文件风险**：旧 `R197` 从 `nexus-server.json` 读 COS 密钥并试图现场生成 `logs/.dr-config-sanitized.json` 打包上传，既让云密钥落于业务配置文件，又存在脱敏漏字段将口令散列或密钥推去公有云的高危隐患。新版将 COS 凭据完全隔离在进程环境变量白名单中，绝不落盘或入库，且双层硬拒绝上传平台本机 `registry` 快照。（→ DR-04、DR-05、DR-06）
- **硬编码重型云 SDK 与 `127.0.0.1` 写死 503**：旧 `R197` 写死 `qcloud_cos` SDK 与特定桶拓扑；旧 `R193` 写死本机端口与状态页 slug，未铺监控直接回 503 报错且可能受系统代理变量干扰。新版抽象 `ObjectStoreAdapter` / `UptimeMonitorAdapter`，采用零第三方 SDK 的轻协议实现，以独立 `Agent` 绕代理并配单飞缓存降级与优雅隐藏。（→ DR-07、DR-08、DR-15、DR-16、DR-19）
- **坚持人工在环的手动推云纪律**：沿用产品负责人拍板的实弹原则——本地备份按日自动跑，异地推云严格只接受人工两步确认触发，避免本地静默损坏经自动链覆写云端好底。（→ DR-09、DR-19）

## 明确不做的

- 不在 `modules/backup` 或任何通用内核模块中写入腾讯云 COS、Uptime-Kuma 逻辑或依赖任何第三方云厂商 SDK。
- 不将异地容灾挂入每日自动备份流水线，不新增自动定时推云开关。
- 不上传平台本机快照（`targetKind === "registry"`）或数据库凭据表至对象存储。
- 不保留旧路径 `/api/backup/dr-status`、`/api/backup/dr-run`、`/api/backup/dr-job` 与 `/api/platform/kuma`。
- 不在请求路径上同步等待远端文件下载、COS 上传或长时间阻塞等待外部监控。
