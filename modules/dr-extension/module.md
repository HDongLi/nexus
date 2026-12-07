# 模块卡：异地容灾与外部存活监控定制扩展（`modules/dr-extension`）

| 项 | 内容 |
|---|---|
| 规格 | [`docs/spec/dr-extension.md`](../../docs/spec/dr-extension.md)（`DR-01`–`DR-19`） |
| 设计 | [`docs/changes/2026-12-06-prod-face/design-p6-custom-extensions.md`](../../docs/changes/2026-12-06-prod-face/design-p6-custom-extensions.md) |
| 唯一出口 | `modules/dr-extension/index.ts`（`@nexus/dr-extension`） |
| 依赖边界 | 单向只读依赖 `@nexus/backup`、`@nexus/servers`、`@nexus/event-log`、`@nexus/timers` 出口与基础包 `@nexus/{db,http-kit,contracts}`；通用内核模块对本模块零依赖；零新增第三方 npm 包 |

## 职责

- **能力发现与按需显隐**：常挂 `GET /api/v1/extensions/capabilities`（零库查、零外网），未配置环境变量或 `DR_EXTENSION_ENABLED=false` 时零加载外部适配器、零创建 `DR_STAGING_ROOT`、对应运维路由不挂载（404）。
- **云厂商无关的异地容灾编排（`R196–R198`）**：
  - 仅支持管理员手动触发（数据库 `CHECK (trigger = 'manual')`，零自动定时推送、绝不自动响应 `backup.run.*` 推云）；
  - 双层硬排除平台本机快照（`listLatestRetainedArtifacts()` + `filterEligibleArtifacts` + `dr_items_kind_check`），绝不推送 `registry` 快照或凭据；
  - 经 `HEAD` 幂等判重、`servers.executor.download` 拉取至 `0700`/`0600` 暂存、SHA-256 强校验、流式单 `PUT` / 8 MiB Multipart Upload（含失败残片 `AbortMultipartUpload`）、成功后才修剪旧远端副本、收场写脱敏 `manifest.json` / `latest.json` 并于 `finally` 清扫暂存目录；
  - 默认内置零第三方 SDK 的 COS XML Auth v5 适配器（`cos-signer.ts` / `cos-adapter.ts`，provider 标识 `"cos"`）。
- **外部存活监控状态卡（`R193`）**：
  - 通过 `UptimeMonitorAdapter` 与 Uptime-Kuma 只读状态页客户端异步拉取，独立 `Agent({ keepAlive: false })` 绕代理、硬超时、1 MiB 限体、禁 3xx 重定向；
  - 内置单飞合并、30 秒新鲜期缓存、300 秒降级窗缓存与 3 秒强制刷新冷却，零后台定时器。

## 数据表（2 张，无跨模块外键）

- `dr_runs`：单次手动推云顶层作业态与实时进度（`CHECK trigger = 'manual'`、部分唯一索引 `dr_runs_one_running` 保单飞互斥）。
- `dr_items`：逐份产物执行明细（`CHECK target_kind in ('db','file','dir')` 硬拒绝 `registry`，支持去重与保留轮换查询）。

## 路由（6 条，全 `admin` + `cookieSession`）

- 常挂：`GET /api/v1/extensions/capabilities`
- 仅 `dr.enabled` 挂载：`GET /api/v1/dr/status`、`POST /api/v1/dr/runs`（202 异步）、`GET /api/v1/dr/runs`、`GET /api/v1/dr/runs/{runId}`
- 仅 `uptime.enabled` 挂载：`GET /api/v1/extensions/uptime/status`

## EventLog 事件（5 类，`source = "dr-extension"`）

`dr-extension.run.started`、`dr-extension.run.succeeded`、`dr-extension.run.partial`、`dr-extension.run.failed`、`dr-extension.run.interrupted`（均与 `dr_runs` 写库同事务发出，手动触发带 `traceId`，启动对账不带 `traceId`）。

## 环境变量（`apps/api/src/config-dr-extension.ts`）

- 总开关：`DR_EXTENSION_ENABLED`（`"auto" | "false"`，缺省 `"auto"`）
- 异地容灾（四必填同存同缺）：`DR_COS_SECRET_ID`、`DR_COS_SECRET_KEY`、`DR_COS_BUCKET`、`DR_COS_REGION`；可选 `DR_COS_PREFIX`、`DR_COS_ENDPOINT`、`DR_COS_SECURITY_TOKEN`、`DR_COS_STORAGE_CLASS`、`DR_COS_KEEP_COPIES`、`DR_COS_STALE_HOURS`、`DR_COS_TIMEOUT_SECONDS`、`DR_COS_PART_SIZE_MIB`、`DR_COS_MULTIPART_THRESHOLD_MIB`、`DR_COS_BYPASS_PROXY`、`DR_STAGING_ROOT`
- 外部存活监控（两必填同存同缺）：`UPTIME_KUMA_BASE_URL`、`UPTIME_KUMA_SLUG`；可选 `UPTIME_KUMA_TIMEOUT_MS`、`UPTIME_KUMA_CACHE_TTL_SECONDS`、`UPTIME_KUMA_STALE_TTL_SECONDS`、`UPTIME_KUMA_BYPASS_PROXY`
