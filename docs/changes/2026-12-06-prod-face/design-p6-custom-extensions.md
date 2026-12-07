# 设计 P6：第一条客户线定制扩展包（`modules/dr-extension`）与旧生产面切换退役手册

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-07 |
| 状态 | 定稿候选，待审查（Track P6 定制扩展实现设计，供 `W5-P6-BE` / `W5-P6-FE` 并行开工与生产切换执行） |
| 对应的规格 | [规格：异地容灾与外部存活状态定制扩展](../../spec/dr-extension.md)（`DR-01` 至 `DR-19`）；覆盖决策 2.a 保留项 `R196–R198`（腾讯云 COS 异地容灾）与 `R193`（Uptime-Kuma 存活状态卡）；对接[备份规格](../../spec/backup.md)（`BK-03`、`BK-09`、`BK-16`、`BK-17`）、[生产认证规格](../../spec/prod-auth.md)（`PA-24`）与[应用大厅规格](../../spec/apps-portal.md)（`AP-14`） |
| 读者 | `W5-P6-BE` 后端实现代理、`W5-P6-FE` 前端实现代理、独立审查代理、编排者、生产切换运维人员 |
| 跟着 | [proposal.md](proposal.md)、[design-p1-auth.md](design-p1-auth.md)、[design-p2-apps.md](design-p2-apps.md)、[design-p3-backup.md](design-p3-backup.md)、[design-p5-ai-gateway.md](design-p5-ai-gateway.md)、[`docs/charter.md`](../../charter.md)、[ADR 0002](../../adr/0002-模块解剖与契约管线.md)、[ADR 0004](../../adr/0004-视觉语言.md)、[ADR 0006](../../adr/0006-模块之间的三种关系.md) |

行为要求以 [`docs/spec/dr-extension.md`](../../spec/dr-extension.md) 为准。本文定义 Track P6（`m`）在代码里的精确落点：通用内核与定制扩展的架构边界与架构闸核对、腾讯云 COS 异地容灾的契约/表/零 SDK 轻协议上传/对账与事件、Uptime-Kuma 服务端只读缓存降级、`/prod` 可选扩展界面（ADR 0004）、`W5-P6-BE` / `W5-P6-FE` 严格 `scope` 与验收矩阵，以及零内网标识占位符版的旧生产面（`nexus-prod`）切换与退役运行手册。

## 目标与非目标

- **目标**：
  1. 新建可插拔定制扩展模块 `modules/dr-extension`（`@nexus/dr-extension`）：2 张表（`dr_runs`、`dr_items`）、1 条迁移（`0028_dr_extension.sql`）、6 条 `admin` 声明式路由、5 类 `EventLog` 事件、云厂商无关的 `ObjectStoreAdapter` 与监控工具无关的 `UptimeMonitorAdapter`；
  2. 以零第三方云 SDK 的腾讯云 COS XML Auth v5 轻量流式/分片适配取代旧 `qcloud_cos` 与进程内存 `_dr_job`（`R196–R198`），严守手动触发、双层排除 `registry` 本机快照、校验优先、成功后修剪、凭据仅走环境变量；
  3. 以服务端只读异步拉取 + 独立超时 + 默认绕代理 + 单飞 TTL/降级缓存实现 Uptime-Kuma 存活状态卡（`R193`），绝不拖慢 `/prod`；
  4. 保证未配置环境变量时零加载、零报错、运维路由不挂载（404）、`/prod` 通过轻量能力发现优雅隐藏；
  5. 交付可直接按步骤执行的旧版 `nexus-prod` 一次切换、应急回滚、一周护航与彻底退役运行手册（全占位符脱敏）。
- **非目标**：不修改 `modules/backup`、`modules/servers` 或任何通用内核模块的业务代码（仅允许只增补强测试假件 `modules/backup/testing/fake-backup-server.ts` 的确定性字节与 `download()` 契约，以打通 `SERVERS_EXECUTOR=fake` 端到端闭环）；不修改 `tools/gates/arch.ts`、`packages/config/dependency-cruiser.mjs`、`pnpm-workspace.yaml`、`apps/web/e2e/run.ts` 或 `apps/web/playwright.config.ts`；不把异地推云挂入定时自动链；不上传平台本机 `registry` 快照；不保留旧路径 `/api/backup/dr-*` 与 `/api/platform/kuma`；不引入第三方云 SDK 运行时依赖。

---

## 1. 架构边界（通用内核 vs 定制扩展）与架构闸合规分析

### 1.1 逐项核对架构闸与构建链，裁定落位 `modules/dr-extension`

依据 [`docs/charter.md`](../../charter.md) §5.2、§7.2、§8.3（V/R/M 模型）与本仓真实门禁实现逐条核对：

| 门禁 / 工具 | 真实巡查规则（已实读当前 `main`） | 若另起根级 `extensions/` | 落位可插拔 `modules/dr-extension` |
|---|---|---|---|
| [`tools/gates/arch.ts`](../../../tools/gates/arch.ts) | `TARGETS = ["apps", "modules", "packages"]`，校验 `depcruise` 覆盖这三棵树下全部源文件、零漏看 | **完全漏扫或须改门禁**，存在脱离依赖方向监督的风险 | **100% 自动巡查，零改动** |
| [`packages/config/dependency-cruiser.mjs`](../../../packages/config/dependency-cruiser.mjs) | 动态扫描 `modules/` 子目录，为每个模块自动生成 `module-<name>-only-public-interface` 与 `module-<name>-schema-depends-on-nothing-internal` 规则，并强制 `sql-only-in-repo-and-schema`、`routes-call-services-not-repo`、`modules-reach-no-apps` | 规则不覆盖，需改写核心架构规则 | **自动享受全部 9 类硬规则保护，零改动** |
| [`tools/gates/blocking.ts`](../../../tools/gates/blocking.ts) | `REQUEST_PATH` 仅扫描 `modules/*` 与 `apps/api/src/*`，拦截所有 `*Sync(` 阻塞调用 | 请求路径同步阻塞将漏检 | **100% 纳入请求路径零阻塞门禁** |
| [`pnpm-workspace.yaml`](../../../pnpm-workspace.yaml) & [`apps/api/drizzle.config.ts`](../../../apps/api/drizzle.config.ts) | 工作区与 Drizzle schema 发现固定为 `modules/*` 与 `../../modules/*/schema.ts` | 需修改工作区、迁移扫描与 `ts-versions.ts` | **开箱即用，迁移线性可重放** |

**落位裁决**：

1. **仓内可插拔独立模块 `modules/dr-extension`（包名 `@nexus/dr-extension`）**：在不改动任何一行构建或门禁基础设施的前提下，100% 纳入 L0/L1/L2 全链路机器裁判。
2. **严格的「通用内核 vs 定制扩展」单向绝缘层（守住任务书 §8.3）**：
   - **反向零依赖**：`modules/backup`、`modules/servers`、`modules/portal` 等全部通用内核模块对 `@nexus/dr-extension` **零 import**；`apps/web` 仅通过生成的 `@nexus/api-client` 契约消费，绝不 import 服务端模块。
   - **内部协议抽象**：`modules/dr-extension` 内部将「编排用例/表/路由」与「具体云厂商/监控工具协议」彻底劈开——`service.ts`、`runner.ts`、`repo.ts`、`routes.ts`、`schemas.ts` 只认识 `ObjectStoreAdapter` 与 `UptimeMonitorAdapter` 两个纯接口；腾讯云 COS 签名与 XML API 隔离在 `cos-signer.ts` / `cos-adapter.ts`，Uptime-Kuma 状态页解析隔离在 `kuma-client.ts`。
   - **未来多客户线（R → M）无缝拆出路径**：`apps/api` 仅通过独立的 `config-dr-extension.ts` 与 `dr-extension-module.ts`（加上 `compose.ts` / `compose-bindings.ts` / `contract-sources.ts` / `shutdown.ts` 各 1–5 行装配接线）接入该模块。当发布线 `R` 向第二条客户线 `M2` 交付时：① 默认不配环境变量即零加载、零路由暴露；② 若需切换为阿里云 OSS / 华为 OBS / MinIO / Prometheus 等，仅在客户 `M2` 侧实现 `ObjectStoreAdapter` / `UptimeMonitorAdapter` 注入组合根即可，内核表、OpenAPI 契约与前端界面全部复用、零分叉。

### 1.2 依赖方向与装配拓扑

```
管理员浏览器 ──Cookie──▶ originGuard ──▶ accessGuard(admin) ──▶ jsonBodyGuard
                                                                      │
       ┌──────────────────────────────────────────────────────────────┘
       ▼
  modules/dr-extension（唯一出口 index.ts）
   ├─ 路由组 A（常挂，零库/零外网）：GET /api/v1/extensions/capabilities
   ├─ 路由组 B（drEnabled 才挂）：GET /dr/status · POST /dr/runs · GET /dr/runs · GET /dr/runs/{runId}
   ├─ 路由组 C（uptimeEnabled 才挂）：GET /extensions/uptime/status
   ├─ 表（schema.ts / repo.ts）：dr_runs（部分唯一索引单飞 + CHECK trigger='manual'）、dr_items（CHECK kind!='registry'）
   ├─ 事件（EventLog，同事务）：dr-extension.run.{started,succeeded,partial,failed,interrupted}
   ├─ 只读依赖（均仅走 index.ts 出口）：
   │    ├─ @nexus/backup（BackupArtifactShape, backupDirOf, isSafeFileName, BACKUP_RUN_*；运行时经回调调 listLatestRetainedArtifacts）
   │    ├─ @nexus/servers（Connection, Executor, ExecutorError, reasonFor, ServerFacts）
   │    ├─ @nexus/event-log（EventLog.emit + EventLog.list 只读查 backup.run.{succeeded,partial}）
   │    └─ @nexus/timers（Timers，仅用于关停宽限超时，零后台定时推送循环）
   └─ 可插拔出站适配器（未配置时不实例化）：
        ├─ ObjectStoreAdapter ──▶ cos-adapter.ts + cos-signer.ts（零 SDK，node:https + node:crypto）
        └─ UptimeMonitorAdapter ─▶ kuma-client.ts + uptime-cache.ts（node:http/https 独立 Agent 绕代理 + TTL/降级缓存）
```

| 层 | 允许依赖 | 明确不依赖 |
|---|---|---|
| `modules/dr-extension` | `@nexus/backup`（`index.ts`）、`@nexus/servers`（`index.ts`）、`@nexus/event-log`（`index.ts`）、`@nexus/timers`（`index.ts`）、`@nexus/{db,http-kit,contracts}`、`hono`、`@hono/zod-openapi`、`drizzle-orm`、`zod`、Node 内建模块 | 任何他模块内部文件、`modules/projects`（工程存在性经组合根回调传入）、`modules/deploy`、`modules/data-map`、任何第三方云厂商/监控 SDK |
| `modules/backup` 及全部内核模块 | 保持现有依赖一字不变 | **绝不 import `@nexus/dr-extension`** |
| `apps/api` | `@nexus/dr-extension`（仅 `index.ts` 出口） | 不伸入模块内部文件 |
| `apps/web` | `@nexus/api-client`、`@nexus/contracts`、`@nexus/ui-kit` | 绝不 import 任何 `modules/*` |

### 1.3 未配置零加载、零报错与路由可控显隐矩阵

| `DR_EXTENSION_ENABLED` | `DR_COS_*` 四必填项 | `UPTIME_KUMA_*` 两必填项 | 适配器实例化与暂存目录 | `/api/v1/extensions/capabilities` | `/api/v1/dr/*`（4 条） | `/api/v1/extensions/uptime/status` | `/prod` 页面表现 |
|---|---|---|---|---|---|---|---|
| `auto`（缺省） | 全部未设 | 全部未设 | 零加载适配器；不建 `DR_STAGING_ROOT`；启动零报错 | `200` `{ dr: { enabled: false, provider: null }, uptime: { enabled: false, provider: null } }` | **不挂载**（`404`） | **不挂载**（`404`） | 两张扩展卡均隐藏，零后续请求、零 404 |
| `auto` | 齐备且合法 | 全部未设 | 仅实例化 COS 适配器并建 `0700` `DR_STAGING_ROOT` | `200` `{ dr: { enabled: true, provider: "cos" }, uptime: { enabled: false, provider: null } }` | **挂载**（`admin`） | **不挂载**（`404`） | 仅渲染「异地容灾」卡，隐藏监控卡 |
| `auto` | 全部未设 | 齐备且合法 | 仅实例化 Kuma 客户端与内存缓存，不建暂存目录 | `200` `{ dr: { enabled: false, provider: null }, uptime: { enabled: true, provider: "uptime-kuma" } }` | **不挂载**（`404`） | **挂载**（`admin`） | 仅渲染「存活监控」卡，隐藏容灾卡 |
| `auto` | 齐备且合法 | 齐备且合法 | 双适配器就绪 | `200` 两项均为 `enabled: true` | **挂载**（`admin`） | **挂载**（`admin`） | 同时渲染两张扩展卡 |
| `false` | 任意 | 任意 | **强制零加载**（总开关熔断，不建暂存目录） | `200` 两项均为 `enabled: false` | **不挂载**（`404`） | **不挂载**（`404`） | 两张扩展卡均隐藏 |
| `auto` | 缺 1–3 项或非法 | 任意 | **启动阶段 `loadConfig` 立即报错退出**（仅报变量名，不回显密钥） | — | — | — | — |
| `auto` | 任意 | 缺 1 项或非法 | **启动阶段 `loadConfig` 立即报错退出**（仅报变量名） | — | — | — | — |

- **`NEXUS_FACE_MODE` 行为**：Track P6 与 `modules/backup` 同属生产面运维能力，在 `all`、`prod`、`dev` 三种面模式下均以环境变量配置为准（纯开发面机器通常不配 `DR_COS_*`/`UPTIME_KUMA_*` 即自动隐藏；生产面 `NEXUS_FACE_MODE=prod` 配置后即在 `/prod` 生效）。
- **OpenAPI 契约静态一致性**：`contractSources()` 始终包含 `drExtensionContract`（铁律 5：纯静态声明，不读环境变量、不起库），确保 `pnpm contracts` 与 L2 `contracts` 一致性闸在任意环境下输出确定一致，前端 `@nexus/api-client` 始终拥有完整类型。

### 1.4 `modules/dr-extension/` 文件拆分计划（单文件 ≤ 400 行，`service.ts` ≤ 300 行）

| 文件 | 职责 | 预计行数 |
|---|---|---:|
| `index.ts` | 唯一出口：`createDrExtensionModule(deps)`、分组路由绑定（`capabilitiesBindings` / `drBindings` / `uptimeBindings`）、转出契约/表/事件/适配器接口与测试假件 | ~195 |
| `routes.ts` | 6 条 `admin` 路由纯数据声明（仅依赖 `@nexus/http-kit`、`schemas.ts`，铁律 5） | ~145 |
| `schemas.ts` | 全部严格 Zod v4 形状（`z.uuid()`、`z.iso.datetime()`、`z.strictObject`） | ~170 |
| `codes.ts` | `dr_already_running`、`dr_no_artifacts` 错误码常量 | ~20 |
| `events.ts` | 5 个 `dr-extension.run.*` 事件名常量、严格 payload schema 与 `parseEventPayload` | ~110 |
| `schema.ts` | 2 张 Drizzle 表 `dr_runs`、`dr_items`（零内部 import，数据库级 CHECK 与部分唯一索引） | ~105 |
| `repo.ts` | 全部 SQL（唯一 SQL 入口）：单飞插入、进度更新、明细写入、终态收口、重启中断、新鲜度与待推送聚合、远端修剪查询 | ~255 |
| `service.ts` | 用例门面（严格 ≤ 270 行）：`capabilities`、`status`、`listRuns`、`getRun`、`startRun`、`uptimeStatus`、`reconcileAtBoot`、`shutdown`、`whenIdle` | ~250 |
| `runner.ts` | 后台单飞容灾执行器：双重排除 `registry`、`HEAD` 判重、`servers.executor.download` 拉取、流式 SHA-256 核验、调 `ObjectStoreAdapter` 上传、写脱敏清单、成功后修剪旧远端副本、节流写库进度、`finally` 清暂存 | ~290 |
| `staging.ts` | 暂存目录工具（异步 `node:fs/promises`）：建 `0700` 目录、流式算 SHA-256 与 MD5/字节数、安全删临时文件、启动清扫残余暂存目录（零 `*Sync`） | ~115 |
| `object-store.ts` | 云厂商无关接口 `ObjectStoreAdapter`、`ObjectStoreError` 与对象键/前缀纯函数（`<prefix>/artifacts/<projectId>/<bindingId>/<fileName>`） | ~95 |
| `cos-signer.ts` | 纯函数腾讯云 COS XML Auth v5 签名器（HMAC-SHA1、`rfc3986Encode`、规范请求、带 `x-cos-security-token` 支持）与最小 XML 构造/解析（`<UploadId>`、`<CompleteMultipartUpload>`、`<Code>`） | ~160 |
| `cos-adapter.ts` | 零 SDK 腾讯云 COS 实现：基于 `node:http`/`node:https`（可选独立 `Agent({ keepAlive: false })` 绕代理）、流式 `HEAD`/`PUT`/8 MiB Multipart Upload/`AbortMultipartUpload`/`DELETE`、每分片最多 2 次重试、`AbortSignal` 硬中止 | ~285 |
| `uptime-monitor.ts` | 监控工具无关接口 `UptimeMonitorAdapter` 与规范化/汇总纯函数 | ~75 |
| `kuma-client.ts` | Uptime-Kuma 状态页只读客户端：异步拉 `/api/status-page/<slug>` 与 `/api/status-page/heartbeat/<slug>`、独立超时、绕代理 `Agent`、`1 MiB` 限体与脱敏解析 | ~190 |
| `uptime-cache.ts` | 内存单飞合并、新鲜期 TTL 缓存、降级窗缓存与 `?refresh=true` 3 秒冷却器（零后台定时器） | ~125 |
| `shared.ts` | `DrExtensionDeps`、`DrTuning`、`DEFAULT_DR_TUNING`、`DrLog`、终态归类、新鲜度计算、脱敏人话表 `sentences`、行投影 `toDrRun` / `toDrItem` | ~180 |
| `testing/fake-object-store.ts` | 内存假 `ObjectStoreAdapter` + 本地真实 `node:http` 假 COS 服务端夹具（供协议级集成测试与 E2E 复用） | ~210 |
| `testing/fake-uptime.ts` | 内存假 `UptimeMonitorAdapter` + 本地真实 `node:http` 假 Kuma 服务端夹具 | ~120 |
| `*.test.ts` | 单元测试：`cos-signer.test.ts`、`object-store.test.ts`、`kuma-client.test.ts`、`uptime-cache.test.ts`、`events.test.ts`、`shared.test.ts` | 按文件 ≤ 240 |
| `module.md` | 模块卡（职责、公开出口、表、事件、环境变量与实测记录） | ~110 |

---

## 2. 腾讯云 COS 异地容灾精确设计（`R196–R198`）

### 2.1 OpenAPI 3.1 契约与严格 Zod v4 形状

全文档唯一安全方案维持 `cookieSession`（[ADR 0002](../../adr/0002-模块解剖与契约管线.md)、`DR-01`），全部 6 条路由均由 `route("admin", ...)` 声明（`x-auth: "admin"`、`security: [{ cookieSession: [] }]`），统一标签 `dr-extension`：

| 方法与路径 | `operationId` | 挂载条件 | 入参（严格 Zod v4） | 成功响应 | 声明错误状态 |
|---|---|---|---|---|---|
| `GET /api/v1/extensions/capabilities` | `getExtensionCapabilities` | 常挂 | 无 | `200` `extensionCapabilitiesSchema` | `401, 403, 500` |
| `GET /api/v1/dr/status` | `getDrStatus` | `drEnabled` | 无 | `200` `drStatusSchema` | `401, 403, 500` |
| `POST /api/v1/dr/runs` | `startDrRun` | `drEnabled` | 可选 Body：`startDrRunRequestSchema` | `202` `startDrRunResponseSchema` | `400, 401, 403, 404, 409, 500` |
| `GET /api/v1/dr/runs` | `listDrRuns` | `drEnabled` | Query：`listDrRunsQuerySchema` | `200` `drRunListSchema` | `400, 401, 403, 500` |
| `GET /api/v1/dr/runs/{runId}` | `getDrRun` | `drEnabled` | Params：`drRunParamsSchema` | `200` `drRunDetailSchema` | `400, 401, 403, 404, 500` |
| `GET /api/v1/extensions/uptime/status` | `getUptimeStatus` | `uptimeEnabled` | Query：`uptimeStatusQuerySchema` | `200` `uptimeStatusSchema` | `400, 401, 403, 500` |

核心严格 Zod v4 形状（`modules/dr-extension/schemas.ts`，全量采用 `z.uuid()` 与 `z.iso.datetime()`）：

```ts
import { z } from "zod";

const uuid = z.uuid();
const datetime = z.iso.datetime();
const datetimeOrEmpty = z.union([datetime, z.literal("")]);
const nonNegativeInt = z.number().int().min(0);
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

export const DR_LIMITS = {
  defaultRunsLimit: 20,
  maxRunsLimit: 100,
} as const;

export const drRunStatusSchema = z.enum([
  "running",
  "succeeded",
  "partial",
  "failed",
  "interrupted",
]);
export const drItemTargetKindSchema = z.enum(["db", "file", "dir"]);
export const drItemStatusSchema = z.enum(["succeeded", "failed", "skipped"]);

export const capabilityEntrySchema = z.strictObject({
  enabled: z.boolean(),
  provider: z.string().min(1).nullable(),
});

export const extensionCapabilitiesSchema = z.strictObject({
  dr: capabilityEntrySchema,
  uptime: capabilityEntrySchema,
});

export const drTargetSummarySchema = z.strictObject({
  provider: z.string().min(1),
  bucket: z.string().min(1),
  region: z.string().min(1),
  prefix: z.string().min(1),
});

export const drRunSchema = z.strictObject({
  id: uuid,
  trigger: z.literal("manual"),
  provider: z.string().min(1),
  status: drRunStatusSchema,
  force: z.boolean(),
  projectId: uuid.nullable(),
  createdById: uuid.nullable(),
  startedAt: datetime,
  finishedAt: datetimeOrEmpty,
  totalItems: nonNegativeInt,
  completedItems: nonNegativeInt,
  succeededCount: nonNegativeInt,
  failedCount: nonNegativeInt,
  skippedCount: nonNegativeInt,
  totalBytes: nonNegativeInt,
  uploadedBytes: nonNegativeInt,
  currentLabel: z.string(),
  summary: z.string(),
});

export const drItemSchema = z.strictObject({
  id: uuid,
  artifactId: uuid,
  bindingId: uuid,
  projectId: uuid,
  serverId: uuid,
  targetKind: drItemTargetKindSchema,
  declaredPath: z.string().min(1),
  fileName: z.string().min(1),
  sizeBytes: nonNegativeInt,
  sha256: sha256Hex,
  status: drItemStatusSchema,
  reason: z.string(),
  finishedAt: datetime,
});

export const drStatusSchema = z.strictObject({
  target: drTargetSummarySchema,
  runningRunId: uuid.nullable(),
  lastSucceededAt: datetimeOrEmpty,
  lastFailedAt: datetimeOrEmpty,
  lastRun: drRunSchema.nullable(),
  stale: z.boolean(),
  staleThresholdHours: z.number().int().min(1),
  keepCopies: z.number().int().min(1),
  latestBackupAt: datetimeOrEmpty,
  eligibleArtifactCount: nonNegativeInt,
  pendingArtifactCount: nonNegativeInt,
  hasNewerBackup: z.boolean(),
});

export const startDrRunRequestSchema = z.strictObject({
  force: z.boolean().optional(),
  projectId: uuid.optional(),
});

export const startDrRunResponseSchema = z.strictObject({
  run: drRunSchema,
});

export const listDrRunsQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(DR_LIMITS.maxRunsLimit).optional(),
});

export const drRunListSchema = z.strictObject({
  runs: z.array(drRunSchema),
});

export const drRunParamsSchema = z.strictObject({
  runId: uuid,
});

export const drRunDetailSchema = z.strictObject({
  run: drRunSchema,
  items: z.array(drItemSchema),
});

export const drAlreadyRunningBodySchema = z.strictObject({
  error: z.strictObject({
    code: z.literal("dr_already_running"),
    message: z.string(),
    requestId: z.string(),
    details: z.strictObject({ runningRunId: uuid }),
  }),
});

export const drNoArtifactsBodySchema = z.strictObject({
  error: z.strictObject({
    code: z.literal("dr_no_artifacts"),
    message: z.string(),
    requestId: z.string(),
  }),
});

export const drConflictBodySchema = z.union([drAlreadyRunningBodySchema, drNoArtifactsBodySchema]);

export const uptimeStatusQuerySchema = z.strictObject({
  refresh: z.enum(["true", "false"]).optional(),
});

export const uptimeMonitorStateSchema = z.enum(["up", "down", "pending", "maintenance", "unknown"]);

export const uptimeMonitorItemSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  group: z.string(),
  status: uptimeMonitorStateSchema,
  uptime24h: z.number().min(0).max(100).nullable(),
  pingMs: nonNegativeInt.nullable(),
  checkedAt: datetimeOrEmpty,
});

export const uptimeSummarySchema = z.strictObject({
  total: nonNegativeInt,
  up: nonNegativeInt,
  down: nonNegativeInt,
  degraded: nonNegativeInt,
});

export const uptimeStatusSchema = z.strictObject({
  provider: z.string().min(1),
  state: z.enum(["ok", "degraded", "unavailable"]),
  cached: z.boolean(),
  fetchedAt: datetimeOrEmpty,
  summary: uptimeSummarySchema,
  monitors: z.array(uptimeMonitorItemSchema),
  reason: z.string(),
});
```

- **409 响应精确联合声明**：`POST /api/v1/dr/runs` 的 409 响应直接内联 `drConflictBodySchema`（`z.union([drAlreadyRunningBodySchema, drNoArtifactsBodySchema])`，两者均在 `modules/dr-extension/schemas.ts` 内建，避开 `packages/http-kit/src/responses.ts` 注释所述的预加载 `errorBody` `$ref` 限制，同 `modules/backup/routes.ts` 97–100 行先例），使前端 `@nexus/api-client` 精确感知两种冲突码与 `details.runningRunId`；请求体按 `required: false` 声明，支持空体或 `{}` 调用。
- **投影一致（`toDrRun` / `toDrItem`）**：`DrRun.finishedAt` 将数据库 `null` 投影为空串 `""`（对齐 `BackupRun`）；进行中 `currentLabel` 格式固定为 `${targetKind} · ${declaredPath}`（零路径前缀/主机名），终态与启动对账一律清空为 `""`。

### 2.2 落库表结构与迁移计划（取代进程内存 `_dr_job`）

迁移文件：`apps/api/drizzle/0028_dr_extension.sql`（当前 `main` 最新迁移为 `0027_app_tasks.sql`，合并队列按空位经 `pnpm --filter @nexus/api db:generate --name dr_extension` 顺延生成并过 `migrate:check`）。

沿用 `modules/backup/schema.ts` 的无外键审计原则（`BK-15`、`DR-13`）：不对 `projects`、`servers`、`deploy_bindings`、`backup_artifacts`、`identity_users` 建外键，确保删除工程/绑定/服务器/账号永不被容灾历史阻塞；同时在数据库层用 `CHECK` 约束焊死「仅手动触发」与「绝不含 `registry`」两条红线：

```ts
import { desc, sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * 异地容灾两张表（规格 DR-05、DR-09..DR-14，2026-12-07）。
 * 零内部 import（架构闸 module-dr-extension-schema-depends-on-nothing-internal）；
 * 不对工程/服务器/绑定/备份产物建外键，确保删工程与修剪备份不被容灾历史阻塞。
 */
export const drRuns = pgTable(
  "dr_runs",
  {
    id: uuid("id").primaryKey(),
    /** 固定 'manual'，数据库 CHECK 约束禁止任何自动触发（规格 DR-09）。 */
    trigger: text("trigger").notNull().default("manual"),
    /** 适配器标识，默认 COS 实现为 'cos'。 */
    provider: text("provider").notNull(),
    /** <provider>:<bucket>:<region>:<prefix> 非密钥目标指纹，用于隔离多桶/多前缀新鲜度。 */
    targetFingerprint: text("target_fingerprint").notNull(),
    /** running | succeeded | partial | failed | interrupted */
    status: text("status").notNull(),
    force: boolean("force").notNull().default(false),
    projectId: uuid("project_id"),
    createdById: uuid("created_by_id"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    totalItems: integer("total_items").notNull().default(0),
    completedItems: integer("completed_items").notNull().default(0),
    succeededCount: integer("succeeded_count").notNull().default(0),
    failedCount: integer("failed_count").notNull().default(0),
    skippedCount: integer("skipped_count").notNull().default(0),
    totalBytes: bigint("total_bytes", { mode: "number" }).notNull().default(0),
    uploadedBytes: bigint("uploaded_bytes", { mode: "number" }).notNull().default(0),
    /** 进行中当前处理项的脱敏标签（如 "db · data/app.db"），终态清空。 */
    currentLabel: text("current_label").notNull().default(""),
    summary: text("summary").notNull().default(""),
  },
  (table) => [
    check("dr_runs_trigger_check", sql`${table.trigger} = 'manual'`),
    check(
      "dr_runs_status_check",
      sql`${table.status} in ('running', 'succeeded', 'partial', 'failed', 'interrupted')`,
    ),
    check("dr_runs_counts_check", sql`${table.totalItems} >= 0 and ${table.completedItems} >= 0`),
    check("dr_runs_bytes_check", sql`${table.totalBytes} >= 0 and ${table.uploadedBytes} >= 0`),
    // 全平台单飞互斥：至多一条处于 running 态（规格 DR-10）。
    uniqueIndex("dr_runs_one_running")
      .on(sql`(1)`)
      .where(sql`${table.status} = 'running'`),
    index("dr_runs_started_at_idx").on(desc(table.startedAt), desc(table.id)),
    index("dr_runs_target_status_idx").on(
      table.targetFingerprint,
      table.status,
      desc(table.finishedAt),
    ),
  ],
);

export const drItems = pgTable(
  "dr_items",
  {
    id: uuid("id").primaryKey(),
    runId: uuid("run_id")
      .notNull()
      .references(() => drRuns.id, { onDelete: "cascade" }),
    targetFingerprint: text("target_fingerprint").notNull(),
    artifactId: uuid("artifact_id").notNull(),
    bindingId: uuid("binding_id").notNull(),
    projectId: uuid("project_id").notNull(),
    serverId: uuid("server_id").notNull(),
    /** 仅允许 db | file | dir，数据库层硬拒绝 registry（规格 DR-05）。 */
    targetKind: text("target_kind").notNull(),
    declaredPath: text("declared_path").notNull(),
    /** 仅安全 basename（规格 DR-04）。 */
    fileName: text("file_name").notNull(),
    /** 远端对象相对键，仅内部用于判重与成功后修剪，不直接暴露给未脱敏日志。 */
    objectKey: text("object_key").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull().default(0),
    sha256: text("sha256").notNull(),
    /** succeeded | failed | skipped */
    status: text("status").notNull(),
    /** 平台写的人话原因，绝不含密钥、路径、URL 或原始 stderr。 */
    reason: text("reason").notNull().default(""),
    finishedAt: timestamp("finished_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check("dr_items_kind_check", sql`${table.targetKind} in ('db', 'file', 'dir')`),
    check("dr_items_status_check", sql`${table.status} in ('succeeded', 'failed', 'skipped')`),
    index("dr_items_run_id_idx").on(table.runId),
    // 供 pendingArtifactCount 快速判定该目标是否已成功上传过同一 artifactId + sha256。
    index("dr_items_target_artifact_ok_idx")
      .on(table.targetFingerprint, table.artifactId, table.sha256)
      .where(sql`${table.status} = 'succeeded'`),
    // 供成功后按 (bindingId, declaredPath) 列出远端已上传副本并修剪超出 DR_COS_KEEP_COPIES 的旧对象。
    index("dr_items_target_retention_idx")
      .on(table.targetFingerprint, table.bindingId, table.declaredPath, desc(table.finishedAt))
      .where(sql`${table.status} = 'succeeded'`),
  ],
);
```

### 2.3 对接 `modules/backup` 与 `registry` 排除策略

1. **产物来源（只读出口 `listLatestRetainedArtifacts()`）**：
   - `modules/backup/index.ts` 已在 `BackupService` 上公开 `listLatestRetainedArtifacts(): Promise<BackupArtifactShape[]>`，其 SQL 已过滤 `status = 'retained' AND target_kind <> 'registry' AND binding_id IS NOT NULL`，为每个 `(bindingId, declaredPath)` 返回最新一份保留工程产物。
   - **双重防线（`DR-05`）**：`modules/dr-extension/runner.ts` 拿到清单后必须再执行一次白名单筛选：仅放行 `targetKind === "db" || targetKind === "file" || targetKind === "dir"`、且 `bindingId !== null && projectId !== null && serverId !== null`、且 `isSafeFileName(fileName)` 的条目；若意外遇到 `registry` 或空关联项，立即剔除并记 `log.warn`，绝不读取 `<BACKUP_ROOT>/registry/`；同时 `dr_items_kind_check` 在库层兜底禁止插入 `registry`。
   - **明确排除与未来加密边界**：本切片严禁将平台本机快照（含用户口令散列、会话哈希、OIDC 密钥关联数据、应用令牌哈希等高敏控面数据）以明文形式传往任何公有云对象存储。若未来某条客户线确需控面异地容灾，须另立 ADR 与变更提案，在平台出境前以客户离线持有的主密钥执行认证加密（AEAD，如 AES-256-GCM / `age`）并通过独立校验流上传，绝不复用未加密工程备份通道。
2. **消费 `backup.run.*` 事件（仅只读观察，绝不自动推云）**：
   - `GET /api/v1/dr/status` 调用只读 `eventLog.list({ type: BACKUP_RUN_SUCCEEDED, limit: 1 })` 与 `eventLog.list({ type: BACKUP_RUN_PARTIAL, limit: 1 })`（常量直接 import 自 `@nexus/backup` 出口），与 `listLatestRetainedArtifacts()` 的最新 `createdAt` 取最大值作为 `latestBackupAt`；
   - 随后用本模块 `repo.listUploadedArtifactKeys(db, targetFingerprint, artifactIds)` 比对当前最新保留工程产物：未在当前目标指纹上以相同 `(artifactId, sha256)` 成功上传过的条数记为 `pendingArtifactCount`，`hasNewerBackup = pendingArtifactCount > 0`。
   - 每日 `04:33` 定时备份完成并发出 `backup.run.succeeded` 后，管理台自动亮出「有 N 份新备份待手动推送」，**而后台不启动任何自动上传**（严格满足决策 2.a 与 `DR-09`）。

### 2.4 `DR_COS_*` 环境变量白名单与配置隔离（`apps/api/src/config-dr-extension.ts`）

参照 `config-backup.ts` 与 `config-ai-gateway.ts` 的拆出先例，所有扩展配置字段与校验函数集中在新建文件 `apps/api/src/config-dr-extension.ts`，`apps/api/src/config.ts`（当前 392 行）仅增加 4 行（→ **396/400 行**，守住铁律 8）。

| 环境变量 | 类型 / 缺省 / 范围 | 敏感度与校验规则 |
|---|---|---|
| `DR_EXTENSION_ENABLED` | `"auto" \| "false"`，缺省 `"auto"` | 总开关；设为 `"false"` 时强制禁用 DR 与 Uptime 两者 |
| `DR_COS_SECRET_ID` | 非空字符串，**四必填组之一** | **高敏凭据**：不 trim、仅驻留内存、绝不进库/日志/事件/响应；空白视作未设 |
| `DR_COS_SECRET_KEY` | 非空字符串，**四必填组之一** | **高敏凭据**：同上 |
| `DR_COS_BUCKET` | 桶名，**四必填组之一** | 正则 `/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/`（如 `<bucket-name>-<appid>`） |
| `DR_COS_REGION` | 地域码，**四必填组之一** | 正则 `/^[a-z0-9][a-z0-9-]{1,31}$/`（如 `ap-shanghai`） |
| `DR_COS_PREFIX` | 相对前缀，缺省 `"nexus-dr"` | 正则 `/^[A-Za-z0-9][A-Za-z0-9/_-]{0,127}$/`，禁 `..`、`//`、首尾 `/` |
| `DR_COS_ENDPOINT` | 可选自定义端点 URL | 仅 `http:`/`https:`、禁账号/查询串/片段；**`NODE_ENV=production` 时强制 `https:`**；绝不回接口或事件 |
| `DR_COS_SECURITY_TOKEN` | 可选临时 STS 令牌 | **高敏凭据**：仅驻留内存，存在时自动附于 `x-cos-security-token` 并参与签名 |
| `DR_COS_STORAGE_CLASS` | `"STANDARD" \| "STANDARD_IA" \| "ARCHIVE"`，缺省 `"STANDARD"` | 随 `x-cos-storage-class` 写入对象 |
| `DR_COS_KEEP_COPIES` | 整数 `1..90`，缺省 `7` | 每个 `(bindingId, declaredPath)` 在远端保留的成功副本数 |
| `DR_COS_STALE_HOURS` | 整数 `1..2160`，缺省 `168`（7 天） | 新鲜度警线小时数 |
| `DR_COS_TIMEOUT_SECONDS` | 整数 `10..600`，缺省 `120` | 单次 COS HTTP 请求（含单片上传）超时秒数 |
| `DR_COS_PART_SIZE_MIB` | 整数 `5..64`，缺省 `8` | 分片上传单片体积（MiB） |
| `DR_COS_MULTIPART_THRESHOLD_MIB` | 整数 `5..128`，缺省 `16` | 超过该阈值切为分片上传（不得小于 `DR_COS_PART_SIZE_MIB`） |
| `DR_COS_BYPASS_PROXY` | 布尔 `"true"\|"false"\|"1"\|"0"`，缺省 `true` | 为真时使用独立 `Agent({ keepAlive: false })` 绕过系统代理环境变量 |
| `DR_STAGING_ROOT` | 路径，缺省 `<DATA_DIR>/dr-staging` | 仅当 DR 启用时在启动阶段建 `0700` 目录；设成空串启动即报错（同 `BACKUP_ROOT`） |

**全有全无校验**：`DR_COS_SECRET_ID`、`DR_COS_SECRET_KEY`、`DR_COS_BUCKET`、`DR_COS_REGION` 四项出现 1–3 项时，`loadConfig` 立即抛出 `环境变量不合法：\n<缺失变量名>: 腾讯云 COS 容灾配置不完整，必须同时提供 DR_COS_SECRET_ID、DR_COS_SECRET_KEY、DR_COS_BUCKET 与 DR_COS_REGION`，**绝不输出任何环境变量值**。

### 2.5 `ObjectStoreAdapter` 抽象与零 SDK 轻实现 vs 官方 SDK 权衡

#### 抽象接口（`modules/dr-extension/object-store.ts`）

```ts
export interface ObjectStoreTarget {
  readonly provider: string;
  readonly bucket: string;
  readonly region: string;
  readonly prefix: string;
  readonly fingerprint: string;
}

export interface RemoteHeadResult {
  exists: boolean;
  sizeBytes: number;
  sha256: string;
}

export interface UploadFileInput {
  objectKey: string;
  localPath: string;
  sizeBytes: number;
  sha256: string;
  md5Base64?: string | undefined;
  contentType: string;
  onProgress?: (uploadedBytes: number) => void;
  signal?: AbortSignal | undefined;
}

export interface ObjectStoreAdapter {
  readonly target: ObjectStoreTarget;
  headObject(objectKey: string, signal?: AbortSignal): Promise<RemoteHeadResult>;
  uploadFile(input: UploadFileInput): Promise<{ etag: string }>;
  putJson(objectKey: string, body: string, signal?: AbortSignal): Promise<void>;
  deleteObject(objectKey: string, signal?: AbortSignal): Promise<void>;
}
```

#### 零 SDK 轻实现（推荐）vs 官方 `cos-nodejs-sdk-v5` 权衡评估

| 评估维度 | 方案 A：零第三方 SDK 轻量 COS XML API + 官方 Auth v5（**推荐采纳**） | 方案 B：引入 `cos-nodejs-sdk-v5` 官方 SDK |
|---|---|---|
| 供应链与依赖安全 | **新增 0 个第三方 npm 包**，只用 Node 24/26 原生 `node:crypto`、`node:http`/`node:https`、`node:fs`，100% 契合 `pnpm-workspace.yaml` 最小信任面（`minimumReleaseAge`、`allowBuilds`） | 引入十余个传递依赖（含老旧请求库与 XML 解析器），扩大审计与漏洞面 |
| 请求路径零阻塞与关停可控 | 复用仓内已实弹验证的异步 `node:http`/`node:https` + 独立 `Agent` + `AbortSignal` 模式（同 `modules/ai-gateway/outbound.ts`、`modules/inspection/outbound.ts`），100% 过 `blocking` 闸且 2 秒内干净关停 | SDK 内部状态机、定时重试与流封装较黑盒，难以严格保证无遗留句柄与 2 秒硬中止 |
| 协议面积与长期维护 | 仅需 6 条十年未变的 COS XML 端点（`HEAD`、`PUT`、`POST ?uploads`、`PUT ?partNumber&uploadId`、`POST ?uploadId`、`DELETE ?uploadId` / `DELETE`），签名算法（COS Auth v5 HMAC-SHA1）公开稳定，全实现仅 ~445 行、拆两文件均 ≤ 300 行 | 携带 STS、数据处理、媒体转码、目录同步等 95%+ 本项目永不使用的功能 |
| 假件契约保真度 | 签名纯函数可直接对照腾讯云官方测试向量做单元测试；上传/分片/中止/错误分类可直接对着本地 `node:http` 假 COS 服务端跑真实 HTTP 协议级集成测试（践行 `AGENTS.md`「假件与真件同一契约」） | 离线测试往往被迫 mock SDK 函数，掩盖真实 HTTP 头、签名编码与分片 XML 错误 |
| 凭据隔离 | `secretId`/`secretKey`/`securityToken` 仅封存在 `cos-signer.ts` 闭包，报错只归类 `auth_failed` / `bucket_not_found` / `network_error` / `timed_out` / `aborted` / `remote_error`，绝不将请求头或密钥带入 Error 对象 | 需额外包装与清洗 SDK 异常对象，防范配置或签名头随错误栈落入日志 |

**结论**：采纳 **方案 A（零第三方 SDK 的 COS XML Auth v5 轻量流式实现）**。

#### 腾讯云 COS XML Auth v5 与流式/分片上传关键细节

1. **COS Auth v5 签名（`modules/dr-extension/cos-signer.ts`）**：
   - `keyTime = "${startSec};${endSec}"`（默认签发有效期 900 秒，取注入时钟 `now()`，单元测试确定可测）；
   - `signKey = hmacSha1Hex(secretKey, keyTime)`；
   - `urlParamList` / `httpParameters`：查询参数键小写排序，RFC 3986 编码（编码 `! ' ( ) *`），`key=value` 按 `&` 拼接（无值参数如 `uploads` 编码为 `uploads=`）；
   - `headerList` / `httpHeaders`：签名头固定取小写排序的 `host`（值为 `url.host`，含自定义端口以便本地 `node:http` 假 COS 与真 HTTPS COS 共用同一套签名逻辑）、`content-length`（有体时）、`content-md5`（单 PUT / Complete 时）及全部 `x-cos-*`（含 `x-cos-meta-sha256`、`x-cos-storage-class`、可选 `x-cos-security-token`）；
   - `httpString = "${method.toLowerCase()}\n${canonicalPathname}\n${httpParameters}\n${httpHeaders}\n"`（`canonicalPathname` 固定以 `/` 开头为 `/${objectKey}`，全部对象键已限制为安全 ASCII `[A-Za-z0-9._/-]`，路径规范化无歧义）；
   - `stringToSign = "sha1\n${keyTime}\n${sha1Hex(httpString)}\n"`；
   - `signature = hmacSha1Hex(signKey, stringToSign)`；
   - `Authorization = "q-sign-algorithm=sha1&q-ak=${secretId}&q-sign-time=${keyTime}&q-key-time=${keyTime}&q-header-list=${headerList}&q-url-param-list=${urlParamList}&q-signature=${signature}"`。
2. **默认端点与对象键布局**：
   - 默认端点：`https://${bucket}.cos.${region}.myqcloud.com`（配置 `DR_COS_ENDPOINT` 时覆写基址，保留路径键）；
   - 工程产物对象键：`${prefix}/artifacts/${projectId}/${bindingId}/${fileName}`；
   - 脱敏运行清单对象键：`${prefix}/runs/${stamp}-${runId.slice(0, 8)}/manifest.json`（零密钥、零主机、零服务器绝对路径，仅含 `schemaVersion`、`runId`、`startedAt`、`finishedAt`、统计数与每项元数据）；
   - 最新指针对象键：`${prefix}/latest.json`（仅在终态为 `succeeded` 或 `partial` 且至少 1 项成功/跳过时更新；全败时不覆盖）。
3. **流式单 PUT 与 8 MiB 分片上传（零全量缓冲、零 `*Sync`）**：
   - **Step 1（远端判重）**：`force !== true` 时先发 `HEAD`；命中 `200` 且 `content-length === artifact.sizeBytes` 且 `x-cos-meta-sha256 === artifact.sha256` 则直接记 `skipped`，零 SSH 流量、零上行流量。
   - **Step 2（流式拉取与强校验）**：调用 `executor.download(conn, `${backupDirOf(facts.appRoot, artifact.projectId)}/${artifact.fileName}`, tmpPath, { timeoutMs, signal, traceId })` 经管道落入 `<DR_STAGING_ROOT>/<runId>/<itemId>.tmp`（`chmod 0o600`）；再以单遍 `createReadStream(tmpPath)` 同时计算真实字节数、`sha256` 与 `md5Base64`；若字节数或 `sha256` 与备份账本不符，立即标记 `failed`（「拉取后的校验和与备份账本不一致，已中止上传」），绝不向云端推坏文件。
     - **假件契约一致（`SERVERS_EXECUTOR=fake`，践行 `AGENTS.md`「假件要和真件同一个契约」）**：当前 [`modules/backup/testing/fake-backup-server.ts`](../../../modules/backup/testing/fake-backup-server.ts) 仅对标识字符串算合成 `sha256` 且 `download()` 透传 `base.download()`（无 `downloadSource` 时写出 0 字节），会令 `SERVERS_EXECUTOR=fake` 下校验 100% 失败。`W5-P6-BE` 只增补强该测试假件（**不动 `modules/backup` 业务代码**）：备份成功时按确定性种子生成精确 `sizeBytes` 字节（按块计算真实 `sha256` 存入账本与内存映射，修剪时同步移除），并在 `download()` 命中该假路径时异步写出同字节内容至 `localPath`（未命中则透传 `base.download()`，零回归）；组合根将同一份假备份执行器同时注入 `wireBackup` 与 `wireDrExtension`。
   - **Step 3（流式上传）**：
     - `sizeBytes <= multipartThresholdBytes`（默认 `16 MiB`）：单次 `PUT`，请求体直接由 `createReadStream(tmpPath)` 管道送入 `https.ClientRequest`，带 `Content-Length`、`Content-MD5`、`x-cos-meta-sha256`、`x-cos-storage-class`。
     - `sizeBytes > multipartThresholdBytes`：`POST /<key>?uploads` 解析 `<UploadId>` → 按 `partSizeBytes`（默认 `8 MiB`，最多 10,000 片支持至 80 GiB）顺序以 `createReadStream(tmpPath, { start, end })` 流式 `PUT ?partNumber=N&uploadId=...`（单片失败按指数退避重试至多 2 次，每片完成后回调 `onProgress` 并按 ≥ 1 秒节流回写 `dr_runs.uploaded_bytes`）→ 全部完成后发 `POST ?uploadId=...` 提交 `<CompleteMultipartUpload>` XML → 若任意分片终败或收到 `AbortSignal`，尽力发 `DELETE ?uploadId=...` 中止分片任务避免云端滞留计费。
   - **Step 4（成功后才修剪旧远端副本 & `finally` 清暂存）**：
     - 新副本成功落入 `dr_items` 后，查同一 `(targetFingerprint, bindingId, declaredPath)` 按 `finished_at DESC` 排在 `DR_COS_KEEP_COPIES` 之后的旧 `object_key`，去重后逐一调用 `adapter.deleteObject(oldKey)`（删除失败仅记 `log.warn`，不翻转本次已成功结果；本次失败或跳过则**绝不**执行任何远端删除）；
     - 每项在 `finally` 中 `rm(tmpPath, { force: true })`；运行收场在 `finally` 中 `rm(runStagingDir, { recursive: true, force: true })`。

### 2.6 重启对账、优雅关停与 `EventLog` 事件

- **启动对账（`reconcileAtBoot`）**：在 `wireDrExtension` 内执行（听端口之前，同 `wireDataJobs`）：
  1. 查 `dr_runs WHERE status = 'running'`，逐条在事务内更新为 `status = 'interrupted'`、`finished_at = now`、`current_label = ''`、`summary = '平台重启时推云中断'`，并同事务发出 `dr-extension.run.interrupted`（不带 `traceId`）；
  2. 若 `drEnabled === true` 且 `DR_STAGING_ROOT` 存在，异步清扫其下全部残余子目录/临时文件。
- **优雅关停（`shutdownApp`）**：在 `apps/api/src/shutdown.ts` 中紧随 `composed.backup?.service.shutdown()` 调用 `await composed.drExtension?.service.shutdown()`：置 `stopping = true`、触发在途 `AbortController.abort()`（同时中止 SSH 下载、COS 上传与在途 Kuma 拉取）、等待活动任务最多 `2000 ms`（经 `@nexus/timers`）、清空 Uptime 内存缓存；未启用时幂等空操作。
- **五类 `EventLog` 事件（`modules/dr-extension/events.ts`）**：
  - `source: "dr-extension"`（符合 `moduleName` 正则 `/^[a-z][a-z0-9-]*$/`）；
  - 事件名全部三段小写：`dr-extension.run.started`、`dr-extension.run.succeeded`、`dr-extension.run.partial`、`dr-extension.run.failed`、`dr-extension.run.interrupted`（全部通过 [`packages/contracts/src/events.ts`](../../../packages/contracts/src/events.ts) `eventName` 正则）；
  - 每条发出前经对应 `z.strictObject` 校验，与 `dr_runs` 写库共处同一事务，零路径/零凭据/零端点 URL。

### 2.7 组合根接线（守住 `compose.ts` 与 `config.ts` ≤ 400 行）

1. **新建 `apps/api/src/config-dr-extension.ts`**：导出 `drExtensionEnvFields`、`resolveDrExtensionConfig(data, nodeEnv)`、`DrExtensionRuntimeConfig`；`apps/api/src/config.ts` 仅增 4 行（392 → **396/400**）。
2. **新建 `apps/api/src/dr-extension-module.ts` & 小改 `apps/api/src/backup-module.ts`**：`backup-module.ts` 抽出只读辅助 `resolveBackupExecutor(input, baseExecutor)`（在 `SERVERS_EXECUTOR=fake` 时返回共享的 `createFakeBackupServer(...).executor`，真实模式返回 `servers.executor`）；`dr-extension-module.ts` 导出 `DrExtensionOptions`（测试缝：`repo?`、`objectStore?`、`uptimeMonitor?`、`executor?`、`timers?`、`stagingRoot?`、`tuning?`、`enabledOverride?`）、`wireDrExtension(input, parts)`（默认消费 `parts.backupExecutor`，内部调用 `await mod.service.reconcileAtBoot()`）与 `ensureDrStagingRoot(root)`（建 `0700` 目录）。
3. **`apps/api/src/compose-types.ts`**：增加 `DrExtensionOptions` 转出、`ComposeInput.drExtensionConfig?`、`ComposeInput.drExtension?`、`Composed.drExtension`。
4. **`apps/api/src/compose.ts`**（当前 386 行 → 仅增 5 行至 **391/400**）：先取 `const backupExecutor = resolveBackupExecutor(input, servers.executor)` 同时交给 `wireBackup` 与紧随其后的 `const drExtension = await wireDrExtension(input, { backup, servers, projects, eventLog, backupExecutor })`，并将 `drExtension` 纳入 `mods` 与返回值。模块启动期零后台定时器，与 `prod-auth-isolation.integration.test.ts` 的 `timers.pendingCount() === 0` 断言天然零冲突。
5. **`apps/api/src/compose-bindings.ts`**：始终挂载 `capabilitiesBindings`；仅当 `mods.drExtension.capabilities.dr.enabled` 时挂载 `drBindings`；仅当 `mods.drExtension.capabilities.uptime.enabled` 时挂载 `uptimeBindings`。
6. **`apps/api/src/contract-sources.ts`**：加入 `drExtensionContract`。
7. **`apps/api/src/main.ts`**：若 `config.drExtension.dr !== undefined`，在连库前调用 `await ensureDrStagingRoot(config.drExtension.dr.stagingRoot)`；将 `drExtensionConfig: config.drExtension` 透传 `composeApp`。
8. **`apps/api/src/shutdown.ts`**：在 `composed.backup?.service.shutdown()` 之后增加 `await composed.drExtension?.service.shutdown()`。
9. **`apps/api/src/testing/{boot-options,kit}.ts`**：透传可选 `drExtension` 与 `drExtensionConfig`。

---

## 3. Uptime-Kuma 存活状态卡精确设计（`R193`）

### 3.1 `UPTIME_KUMA_*` 环境变量白名单

| 环境变量 | 类型 / 缺省 / 范围 | 说明与校验规则 |
|---|---|---|
| `UPTIME_KUMA_BASE_URL` | 可选 URL，**两必填组之一** | 仅 `http:`/`https:`、禁账号/口令/查询串/片段，去尾斜杠；空白视作未设；绝不回接口或事件 |
| `UPTIME_KUMA_SLUG` | 状态页 slug，**两必填组之一** | 正则 `/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/`，与 `UPTIME_KUMA_BASE_URL` 同存同缺 |
| `UPTIME_KUMA_TIMEOUT_MS` | 整数 `500..15000`，缺省 `3000` | 单次上游 HTTP 拉取硬超时（毫秒） |
| `UPTIME_KUMA_CACHE_TTL_SECONDS` | 整数 `5..300`，缺省 `30` | 新鲜缓存有效期（秒） |
| `UPTIME_KUMA_STALE_TTL_SECONDS` | 整数 `30..3600`，缺省 `300` | 上游故障时的降级缓存保留窗（秒，须 `>= UPTIME_KUMA_CACHE_TTL_SECONDS`） |
| `UPTIME_KUMA_BYPASS_PROXY` | 布尔 `"true"\|"false"\|"1"\|"0"`，缺省 `true` | 为真时每次请求构造独立 `Agent({ keepAlive: false })` 绕过 `HTTP_PROXY`/`HTTPS_PROXY`/`NODE_USE_ENV_PROXY=1` |

### 3.2 只读服务端拉取、代理隔离与脱敏解析（`kuma-client.ts`）

- **无密公开状态页读取**：并发发起两路只读 `GET`（共用同一个单次 `AbortController` 与总超时 `UPTIME_KUMA_TIMEOUT_MS`，并挂载 `Accept: application/json`）：
  1. `${baseUrl}/api/status-page/${slug}`：遍历 `publicGroupList[]`，提取分组名 `group.name` 与每个监控项 `monitor.id`、`monitor.name`（按原始顺序保留）；
  2. `${baseUrl}/api/status-page/heartbeat/${slug}`：按 `String(monitor.id)` 取 `heartbeatList[id]` 最后一条心跳的 `status`（`1 → "up"`、`0 → "down"`、`2 → "pending"`、`3 → "maintenance"`、其余 `"unknown"`）、`ping`（非负整数四舍五入，否则 `null`）、`time`（尽量转为 ISO 8601，非法则 `""`），并取 `uptimeList["${id}_24"]`（`0..1` 乘 100 保留两位小数，否则 `null`）。
- **出站安全硬边界（对齐 `modules/inspection/outbound.ts` 与 `modules/ai-gateway/outbound.ts`）**：
  - 使用 `node:http` / `node:https` `request`，**禁止**使用全局 `fetch` 或默认全局 Agent；
  - `bypassProxy === true` 时显式 `new transport.Agent({ keepAlive: false })` 并在 `finally` 中 `agent.destroy()`，100% 免疫 `NODE_USE_ENV_PROXY=1` 将本机或内网监控地址劫持至公司代理；
  - 限制单响应最大读取字节 `1 MiB`（`1_048_576`），超限立即销毁连接并报错；禁止自动跟随重定向（`3xx` 直接归为不可达，防内网 SSRF 跳转）；
  - 文本字段剔除控制字符并截断至 120 码点；底层网络错误连同 `requestId` 记入结构化日志，向上层只抛脱敏原因枚举（`timed_out` / `unreachable` / `bad_response` / `aborted`）。

### 3.3 单飞合并、缓存与优雅降级（`uptime-cache.ts`）

- **零后台定时器**：不轮询，仅在管理员打开 `/prod` 或点击手动刷新时触发。
- **状态转移规则**：
  1. `refresh !== true` 且 `cache !== null` 且 `now - cache.fetchedAtMs < cacheTtlMs` → 立即回 `200 { ...cache, state: "ok", cached: true, reason: "" }`（< 1 ms，零外网）；
  2. `refresh === true` 且 `cache !== null` 且 `now - cache.lastAttemptMs < 3000` → 直接返回当前缓存（3 秒冷却防狂点压垮上游）；
  3. 需要拉取时复用 `inFlight: Promise<UptimeStatus>`（并发请求单飞合并，仅发出 1 次上游拉取）：
     - 拉取成功：写入 `cache`，回 `200 { provider, state: "ok", cached: false, fetchedAt, summary, monitors, reason: "" }`；
     - 拉取失败/超时且 `cache !== null` 且 `now - cache.fetchedAtMs <= staleTtlMs`：保留 `cache` 监控列表，回 `200 { provider, state: "degraded", cached: true, fetchedAt: cache.fetchedAt, summary: cache.summary, monitors: cache.monitors, reason: "监控服务暂时不可达，当前显示最近一次缓存结果" }`；
     - 拉取失败/超时且无有效缓存：回 `200 { provider, state: "unavailable", cached: false, fetchedAt: "", summary: { total: 0, up: 0, down: 0, degraded: 0 }, monitors: [], reason: "监控服务暂不可达或请求超时" }`。
- **不拖慢 `/prod` 的双层保障**：前端 `UptimeStatusPanel` 作为独立 React Query 与 `ProdAppsPanel`、`BackupOpsPanel` 完全并行渲染；服务端 3 秒硬超时 + 30 秒缓存命中使常规刷新在毫秒内返回。

---

## 4. 前端界面设计（遵循 [ADR 0004](../../adr/0004-视觉语言.md)）

### 4.1 `/prod` 挂载与优雅隐藏

在 [`apps/web/src/routes/prod.tsx`](../../../apps/web/src/routes/prod.tsx)（当前 71 行，仅增 ~14 行 → ~85 行 ≤ 400）的 `ProdPage`（已过 `AdminRequired` 闸，非管理员不渲染、零请求）中：

1. 挂载 `useExtensionCapabilities()`，调 `GET /api/v1/extensions/capabilities`（`staleTime: 60_000`）；
2. 仅当 `capabilities?.dr.enabled === true` 时启用 `useDrOps(backup.nameIndex)` 并渲染 `<DrOpsPanel model={dr} />`（紧接 `<BackupOpsPanel />` 之下）；未启用或加载中不渲染、**零请求发往 `/api/v1/dr/*`**；
3. 仅当 `capabilities?.uptime.enabled === true` 时启用 `useUptimeStatus()` 并渲染 `<UptimeStatusPanel model={uptime} />`（位于 `<DrOpsPanel />` 之下）；未启用不渲染、**零请求发往 `/api/v1/extensions/uptime/status`**；
4. 页面顶栏 `refreshAll()` 顺手刷新已启用的扩展查询；任一扩展未启用时 `/prod` 视觉布局与既有 `portal.spec.ts` / `backup.spec.ts` 保持一字不差。

### 4.2 异地容灾面板（`<DrOpsPanel />`）

全部控件严格取自 `@nexus/ui-kit`（`Panel`、`Button`、`ConfirmButton`、`StatusBadge`、`Notice`、`ItemList`、`InlineCode`），图标取自 `lucide-react`（`CloudUpload`、`RefreshCw`、`ChevronDown`、`ChevronUp`），零硬编码色值/像素、零浏览器原生 `alert`/`confirm`/`prompt`：

- **顶部摘要与手动触发区**：
  - 展示目标摘要：`InlineCode` 展示 `provider · bucket · region · prefix`（零密钥/零 URL），辅助文案展示 `每路径保留 N 份 · 警线 H 小时`；
  - 徽标组（严格复用 `StatusBadge` `"ok" | "fail" | "warn" | "neutral"` 四档）：
    - 新鲜度：`lastSucceededAt === ""` 亮 `warn`「尚未推送」；`stale === true` 亮 `warn`「超过 N 天未推送」；否则亮 `ok`「已同步 · `<formatLocalTime>`」；
    - 待推送：`hasNewerBackup === true` 亮 `warn`「有 M 份新备份待推送」（附最近本地备份时间 `formatLocalTime(latestBackupAt)`）；
    - 失败常显：若 `lastFailedAt !== ""` 且（`lastSucceededAt === ""` 或 `lastFailedAt > lastSucceededAt`），常显 `text-destructive`「最近失败：`<formatLocalTime(lastFailedAt)>`」；
  - **两步确认手动推云按钮**：使用 `ConfirmButton`（`variant="default"`、`size="sm"`、`confirmLabel="再点一次确认推云"`、`confirmTitle="将手动把最新保留的工程备份推送至异地对象存储，不含平台本机快照"`，8 秒自动复原）；运行中或发起中 `disabled={model.busy}`；确认后调用 `POST /api/v1/dr/runs`，立即切入每 3 秒轮询 `/api/v1/dr/status`、`/api/v1/dr/runs` 与当前运行 `/api/v1/dr/runs/{runId}` 直至收场。
- **实时进度条（运行中）**：
  - 使用 `Notice tone="info"`（严格复用 `ui-kit` 的 `"info" | "error" | "success"` 三档，不改 `ui-kit`）展示：`已完成 X / Y 项（Z%）· 已上传 <formatSize(uploadedBytes)> / <formatSize(totalBytes)>`（`font-mono tabular-nums`）、当前处理项 `currentLabel`（`whitespace-normal break-all` 防窄屏溢出）、开始时刻 `formatLocalTime(activeRun.startedAt)`，以及原生语义 `<progress value={completed} max={Math.max(1, total)} aria-label="异地容灾推送进度" className="h-1.5 w-full overflow-hidden rounded-full bg-fill accent-primary [&::-webkit-progress-bar]:bg-fill [&::-webkit-progress-value]:bg-primary [&::-moz-progress-bar]:bg-primary" />`（**严禁使用行内 `style={{ width }}`**，完全遵循 [ADR 0004](../../adr/0004-视觉语言.md) 零行内样式与零硬编码色值红线）。
- **错误常显与错误码翻译**：
  - 专属错误码（`dr_already_running`、`dr_no_artifacts`）的中文解释收敛在 `apps/web/src/lib/dr-extension.ts` 的 `explainDrExtensionFailure`（包装 `explainFailure`，**不修改**已达 385/400 行的 `apps/web/src/lib/failure.ts`）；
  - 409 `dr_already_running` 常显 `Notice tone="error"` 并立即拉取状态切入轮询；5xx 保留上次成功快照并常显带 `requestId` 的 `Notice tone="error"`。
- **最近推送历史与按需明细（`<DrRunsList />`）**：
  - 列出最近 20 次 `DrRun`（开始时间、终态 `StatusBadge`、成功/跳过/失败计数、已传体积与摘要）；
  - 点击展开行时按需调 `GET /api/v1/dr/runs/{runId}` 展示逐项 `DrItem`（复用 `backup.nameIndex` 反查工程名与服务器名、相对路径、文件名、体积、状态徽标与失败人话原因）；768px 以下与 430px 窄屏自动纵向折行，零横向溢出。

### 4.3 存活状态面板（`<UptimeStatusPanel />`）

- 面板头右侧配刷新按钮（触发 `?refresh=true`）；顶部汇总行展示 `StatusBadge`（`正常 X` `ok`、`异常 Y` `fail`、`待定/维护 Z` `warn`）与最近拉取时间 `formatLocalTime(fetchedAt)`；
- `state === "degraded"` 时在顶部常显 `Notice tone="info"`（「监控服务暂不可达，当前展示缓存结果」）并保留下方监控清单；
- `state === "unavailable"` 时常显 `Notice tone="error"`（展示后端脱敏人话 `reason`，不含任何内网地址或端口）；
- 监控清单使用 `ItemList` 按组或名称展示每一项：名称、分组标签（`text-caption text-ink-3`）、状态 `StatusBadge`（`up→ok`、`down→fail`、`pending/maintenance→warn`、`unknown→neutral`）、24 小时可用率（`font-mono tabular-nums`，如 `99.98%`）与延迟（如 `14 ms`）；窄屏折行不溢出。

### 4.4 前端文件拆分计划

| 文件 | 职责 | 预计行数 |
|---|---|---:|
| `apps/web/src/lib/dr-extension.ts` | `@nexus/api-client` 契约类型提取、查询键、进度百分比/新鲜度/状态徽标纯函数、`explainDrExtensionFailure` | ~220 |
| `apps/web/src/lib/dr-extension.test.ts` | 纯函数单元测试（进度/新鲜度/Uptime 状态/错误码翻译/409 `runningRunId` 提取） | ~180 |
| `apps/web/src/lib/use-dr-extension.ts` | `useExtensionCapabilities`、`useDrOps`、`useDrRunDetail`、`useUptimeStatus` 钩子（含 3 秒轮询与失败保留上次好快照） | ~280 |
| `apps/web/src/components/dr-extension/dr-ops-panel.tsx` | 异地容灾主面板（摘要、徽标、`ConfirmButton` 两步触发、实时进度条） | ~175 |
| `apps/web/src/components/dr-extension/dr-runs-list.tsx` | 推送历史清单与按需展开逐项 `DrItem` 明细 | ~170 |
| `apps/web/src/components/dr-extension/uptime-status-panel.tsx` | 外部存活状态卡（汇总、降级/不可用常显、监控项清单与手动刷新） | ~150 |
| `apps/web/src/routes/prod.tsx` | 仅挂载按能力条件渲染的两张面板与刷新联动 | ~85 |

---

## 5. 并行实现任务拆分（`W5-P6-BE` / `W5-P6-FE`）与验收矩阵

### 5.1 任务卡与严格 `scope`（零重叠）

| 任务卡 | 严格 `scope`（互不相交） | 依赖 |
|---|---|---|
| **W5-P6-BE**（后端） | `modules/dr-extension/**`、`modules/backup/testing/fake-backup-server.ts`（仅测试假件补齐确定性字节与 `download()` 契约，零改业务代码）、`apps/api/package.json`（仅增 `"@nexus/dr-extension": "workspace:*"`）、`pnpm-lock.yaml`（零新增外部 npm 包）、`apps/api/drizzle/*_dr_extension.sql`、`apps/api/drizzle/meta/**`、`apps/api/src/{config-dr-extension,config,backup-module,dr-extension-module,compose-types,compose,compose-bindings,contract-sources,main,shutdown}.ts`、`apps/api/src/testing/{boot-options,kit}.ts`、`apps/api/src/dr-extension-*.test.ts`、`packages/api-client/**` | 本规格与设计审查通过 |
| **W5-P6-FE**（前端） | `apps/web/src/lib/dr-extension.ts`、`apps/web/src/lib/dr-extension.test.ts`、`apps/web/src/lib/use-dr-extension.ts`、`apps/web/src/components/dr-extension/**`、`apps/web/src/routes/prod.tsx`（仅挂载可选扩展面板）、`apps/web/e2e/dr-extension.spec.ts`、`apps/web/e2e/dr-extension-kit.ts` | `W5-P6-BE` 契约合入 `main` |

- **`W5-P6-FE` 端到端自包含拉起策略（不改 `e2e/run.ts` 与 `playwright.config.ts`）**：
  1. **未配置优雅隐藏用例**：直接复用 `playwright.config.ts` 默认拉起的无扩展环境变量服务（`baseURL`），只读打开 `/prod` 断言两卡不可见、零 `/api/v1/dr/*` 与 `/api/v1/extensions/uptime/*` 请求、零 404，不影响既有 `portal.spec.ts` / `backup.spec.ts`；
  2. **启用假 COS + 假 Kuma 实弹用例**：由 `apps/web/e2e/dr-extension-kit.ts`（仅用 Node 内建 `node:http`/`node:child_process`/`node:fs/promises`，**严禁 import `modules/*`**，严格遵守 `dependency-cruiser.mjs` `web-only-via-contract` 规则）在独立 `mktemp` 临时目录与空闲端口上拉起：① 本地 `node:http` 假 COS（校验真实 COS Auth v5 签名头、承接 `HEAD`/`PUT`/分片/`latest.json`）；② 本地 `node:http` 假 Kuma（支持用例内动态关停以触发 `degraded` 降级缓存）；③ 带 `DR_COS_*`、`UPTIME_KUMA_*`、`SERVERS_EXECUTOR=fake` 与临时 `DATA_DIR` 的独立 `apps/api` 实例（先经 `create-user.ts` 建测试账号与 `0600` 占位 `deploy-key`）；④ 指向该后端的独立 Vite 实例。`afterAll` 整树回收全部子进程、关闭本地 HTTP 服务并删除临时目录，从而既不污染默认 `playwright.config.ts` 多服务启动，又能与并行 `chromium` 项目零冲突跑通完整闭环。

### 5.2 规格条款验收矩阵（`DR-01`–`DR-19`）

| 条款 | 单元测试 | 集成测试（PGlite + 真路由 + 本地 HTTP 假件） | 契约测试（OpenAPI 3.1） | 端到端（Playwright） |
|---|---|---|---|---|
| DR-01..02 | — | 未登录 401、普通用户 403、伪造回环/身份头 401；未知键/越界/非法 UUID 全回 400 且零写库零事件 | 6 条路由全 `admin` + `cookieSession`；全文档唯一 `securityScheme`；请求体 `additionalProperties: false` | 非管理员访问 `/prod` 零请求 |
| DR-03..05 | 过滤混入的 `registry` 产物断言零上传 | 4 条旧路径均回 404；哨兵密钥/路径/上游报错跑全流程扫描响应/表/事件/日志零泄密；数据库层直插 `registry` 被 CHECK 拒 | 响应 Schema 扫描零密钥/路径/URL/stderr 字段；`DrItem.targetKind` 仅 `db\|file\|dir` | — |
| DR-06..08 | `dr-extension-config.test.ts`（空环境、缺项、非法桶/前缀/生产非 HTTPS 端点、报错不回显密钥）；`cos-signer.test.ts` | 4 种启停组合 + `DR_EXTENSION_ENABLED=false` 验证 `capabilities` 与路由 200/404 显隐；未配置时零创建 `DR_STAGING_ROOT` | — | 默认未配置启动时 `/prod` 隐藏两卡且零 404 |
| DR-09..11 | — | 跑完 `modules/backup` 备份后 `dr_runs` 保持 0 行且 `dr/status` 提示 `hasNewerBackup=true`；触发即 202、并发 409 带 `runningRunId`、无产物 409 `dr_no_artifacts`、不存在工程 404；中途轮询见进度递增、重启后历史犹存 | `DrRun` 18 键、`DrItem` 13 键、`DrStatus` 12 键、409 `runningRunId` Schema | `/prod` 两步确认推云见 3 秒进度推进与历史展开 |
| DR-12..14 | COS Auth v5 官方向量、XML 解析、终态与新鲜度表驱动纯函数 | 本地 `node:http` 假 COS 验证单 PUT、8 MiB 分片与中止清理、`HEAD` 幂等跳过、`force: true` 重传、SHA-256 篡改拒传、成功后才修剪旧副本、暂存目录零残留、启动对账 `interrupted` + 残余清扫、关停 2 秒中止 | — | — |
| DR-15..16 | Uptime JSON 规范化与异常容错、`uptime-cache` 单飞/TTL/降级/冷却纯函数 | 本地 `node:http` 假 Kuma 验证正常解析、设 `HTTP_PROXY` + `NODE_USE_ENV_PROXY=1` 仍直连、超时截断、超 1 MiB 拒绝、30s 缓存与 5 并发单飞、断连后 300s 内 `degraded` 与过后 `unavailable`、3s 刷新冷却 | `UptimeStatus` 7 键、`UptimeMonitorItem` 7 键 | `/prod` 见存活监控项与上游断连后降级缓存提示 |
| DR-17..18 | 5 个事件名过 `eventName`、多键 payload 被拒 | 5 类事件 `source`/`subject`/`traceId` 全断言；仓储抛错回滚零孤儿事件；`pnpm gate:l0` 6/6 全绿（含 `arch` 与 `blocking`） | — | — |
| DR-19 | `apps/web/src/lib/dr-extension.test.ts` | — | — | 未配置隐藏 + 全开实弹推云与监控降级 + 430px 窄屏无横向溢出 + 零原生弹窗 |

---

## 6. 旧生产面（`nexus-prod`）切换与退役运行手册（全占位符脱敏版）

> **脱敏红线声明**：本手册严禁出现任何真实内网/公网 IPv4、真实主机名、真实域名、真实用户名、真实口令、真实公司名或真实密钥。全部环境特定值均以尖括号占位符表示，执行时仅从客户受控主机环境变量或离线运维台账注入，绝不提交回代码仓。

### 6.1 占位符字典

| 占位符 | 含义 | 填写来源（不入仓） |
|---|---|---|
| `<生产域名>` | 同事浏览器访问生产面的 HTTPS 域名（须与 `PUBLIC_ORIGIN` 一致） | 边缘 DNS / 证书配置 |
| `<边缘主机>` | 运行边缘 nginx（终结 TLS）的 Linux 服务器 | 客户运维台账 |
| `<新版应用主机>` | 运行新版 `nexus` 后端服务的服务器 | 客户运维台账 |
| `<旧版生产主机>` | 现役旧版 `nexus-prod` 所在服务器 | 客户运维台账 |
| `<服务账户>` | 非 root / 非管理员的最小权限运行账号（任务书 §11 条款 7） | 主机账号规划 |
| `<新版后端端口>` | 新版后端仅监听 `127.0.0.1:<新版后端端口>` 的服务端口 | `server.json` / systemd unit |
| `<隧道落点端口>` | 边缘回环反代落点端口（同机部署时即 `<新版后端端口>`） | 边缘 nginx 与隧道配置 |
| `<旧版只读端口>` | 切换后旧版 `nexus-prod` 仅限内网运维只读核查的旁路端口 | 切换窗口临时端口 |
| `<页面静态目录>` | 边缘 nginx 提供 `apps/web/dist` 的静态根目录 | 边缘 nginx `root` |
| `<数据库地址>` | 新版 PostgreSQL 连接串 `DATABASE_URL`（仅驻留服务账户环境） | 客户数据库运维 |
| `<OIDC发行者地址>` | 企业身份中心 Issuer URL（`OIDC_ISSUER`） | 企业 IdP 管理台 |
| `<COS桶名>` / `<COS地域>` / `<COS前缀>` | 腾讯云 COS 容灾目标桶、地域码与实例隔离前缀 | 客户云控制台 |
| `<监控地址>` / `<监控页标识>` | 可选 Uptime-Kuma 内部地址与公开状态页 slug | 客户监控台账 |
| `<托管应用短名>` / `<工程子路径>` / `<应用上游>` | 每个挂载于生产面下的托管应用标识与回环/内网监听地址 | 工程部署绑定清单 |

### 6.2 切换前 Go / No-Go 门禁清单

在确定切换窗口前，以下各项必须 **100% 勾选通过**（对应[任务书](../../charter.md) §7.5）：

- [ ] **版本与质量闸**：生产面核心切片 P1–P5（以及该客户线选用的 Track P6）全部合入发布线，目标提交在 CI 上 `pnpm verify` 与 `pnpm gate:l3` 全绿。
- [ ] **至少 2 次全量彩排**：已在独立演练机与拷贝数据上完成 ≥ 2 次从空环境装机、登录并号、打开托管应用、AI 网关流式调用、备份与手动推云的全流程演练并记录总耗时；演练暴露的问题均已闭环。
- [ ] **运行目录与最小权限**：`<新版应用主机>` 上 `DATA_DIR`、`BACKUP_ROOT`（`0700`）、`DATA_JOBS_ROOT`、`DR_STAGING_ROOT`（启用 DR 时 `0700`）全部归属 `<服务账户>`；`DEPLOY_KEY_FILE` 权限收紧为仅 `<服务账户>` 可读且不带口令；各目标应用服务器已对登录账号执行 `loginctl enable-linger <远端登录账号>`。
- [ ] **配置与凭据就位**：服务账户环境变量已就位 `NODE_ENV=production`、`NEXUS_FACE_MODE=prod`（单机全量时 `all`）、`PUBLIC_ORIGIN=https://<生产域名>`、`DATABASE_URL=<数据库地址>`、`OIDC_ISSUER`/`OIDC_CLIENT_ID`/`OIDC_CLIENT_SECRET`、`DEPLOY_KEY_FILE`，以及可选的 `DR_COS_*` 与 `UPTIME_KUMA_*`；已用 `create-user.ts --admin --password-stdin` 创建首个保底管理员账号。
- [ ] **托管应用令牌下发**：所有需要调 AI 网关的托管应用已配好新版 `nx_gw_*` 应用令牌；所有需要向开发面队列投递任务的托管应用已配好开发面 `nx_task_*` 令牌（若启用 P4）。
- [ ] **工程声明与首轮备份绿灯**：全部生产托管工程仓库均已校验 `nexus.deploy.json` 与 `nexus.data.json`，且新版 `modules/backup` 已成功跑通至少 1 轮备份，`/data-map` 备份列无红点。
- [ ] **边缘 nginx 预校验**：基于 [`infra/nginx/edge.conf.example`](../../../infra/nginx/edge.conf.example) 替换占位符生成候选配置（含 `/signin-oidc`、`/api/`、`/api/v1/ai-gateway/relay`、`/api/datajobs` 与每个托管应用的 `/_nxauth_<托管应用短名>` + `auth_request` 强制覆盖 `X-Nexus-User`/`X-Nexus-Role`），已完成脱机语法检查。

### 6.3 一次切换窗口执行步骤（含验证锚点）

建议选择业务低峰 30 分钟窗口，全程按序执行并记时：

1. **Step 1 · 宣布冻结与旧面冷备（T+0 min）**
   - 通知同事进入短时切换窗口；暂停旧版管理操作与新数据导入。
   - 在 `<旧版生产主机>` 对旧 sqlite / `nexus-server.json` / `.jsonl` 日志执行一次最终冷备归档并记录 SHA-256 校验和。
2. **Step 2 · 停用旧定时任务并切旧面至只读旁路（T+5 min）**
   - 停止并禁用旧版外置定时器（`nexus-daily-backup.timer`、`nexus-registry-backup.timer` 及任何旧跨机同步脚本），杜绝新旧两套写者同时写备份或配置目录（任务书 §11 条款 14）。
   - 将旧版 `nexus-prod` 迁至仅内网运维可达的 `<旧版只读端口>`（切掉公网入口），保留供一周护航期只读核查历史。
3. **Step 3 · 启动新版后端与隧道（T+8 min）**
   - 以 `<服务账户>` 启动新版后端（与反向隧道，若跨机部署）；数据库线性迁移随启动自动执行。
   - 核对健康探针与日志：
     ```sh
     curl -fsS http://127.0.0.1:<新版后端端口>/api/v1/system/health
     ```
     确认返回 `"status":"ok"` 且 `"db":"ok"`，日志中无 `level >= 40` 的配置或对账错误。
4. **Step 4 · 发布前端静态产物并切换边缘 nginx（T+12 min）**
   - 将已构建的 `apps/web/dist` 同步至 `<边缘主机>:<页面静态目录>`。
   - 启用新版 nginx vhost 配置并热重载：
     ```sh
     nginx -t && systemctl reload nginx
     ```
5. **Step 5 · 切换后 7 项即时冒烟验证（T+15–25 min）**
   - **① 身份与 SSO**：真实浏览器访问 `https://<生产域名>`，走企业 OIDC 完成登录（含已有本地账号安全并号 `sso-absorb`）及保底管理员口令登录。
   - **② 应用大厅与 `auth_request`**：访问 `/apps` 打开 2 个代表性托管应用（`https://<生产域名>/<工程子路径>/`），确认页面与业务数据正常、后端收到的 `X-Nexus-User`/`X-Nexus-Role` 为边缘覆盖值；无痕窗口访问应用被 302 导向 `/login?next=…`；无权普通账号访问被 302 导向 `/apps?forbidden=1`。
   - **③ AI 网关中继**：触发一次托管应用流式对话，核对 SSE 正常输出且 `/prod`（或 AI 网关面板）用量记账增长。
   - **④ 生产备份与数据地图**：管理员在 `/prod` 点击「立即备份全部」，确认轮询收场为 `succeeded`，切换 `/data-map` 确认备份份数与最新时刻全部亮绿灯、平台本机快照文件在 `<BACKUP_ROOT>/registry/` 为 `0600`。
   - **⑤ 异地容灾手动推云（若启用 COS）**：在 `/prod`「异地容灾」卡看到待推送提示，点击 `ConfirmButton` 两步确认手动推云，确认进度推进、收场为 `succeeded`、COS 目标 `<COS桶名>/<COS前缀>/artifacts/...` 与 `latest.json` 到账，且**绝无 `registry` 快照上传**。
   - **⑥ 存活状态卡（若启用 Uptime-Kuma）**：确认 `/prod`「存活监控」卡正常展示各监控项与 24 小时可用率，不阻塞页面主内容加载。
   - **⑦ 旧路径与权限边界封堵**：确认 `GET /api/backup/dr-status`、`POST /api/backup/dr-run`、`GET /api/platform/kuma`、`POST /api/auth/machine-grant` 均回 `404`；伪造 `X-Forwarded-For` 回环头访问管理接口仍回 `401`。
6. **Step 6 · 宣布切换完成并进入一周护航期（T+25 min）**
   - 通知同事恢复正常使用，所有新增写入一律在新版完成。

### 6.4 紧急回滚预案（RTO ≤ 5 分钟）

- **触发条件**：切换后出现阻断性故障（全员无法登录、核心托管应用 `auth_request` 大面积 5xx/403、AI 网关流式不可用）且 10 分钟内无法现场恢复。
- **执行步骤**：
  1. 在 `<边缘主机>` 切回旧版 nginx vhost 配置并执行 `nginx -t && systemctl reload nginx`；
  2. 在 `<旧版生产主机>` 恢复旧版 `nexus-prod` 写服务端口与原外置定时备份定时器；
  3. **保留现场，严禁删库**：完整保留新版 PostgreSQL 数据、`<新版应用主机>` 日志（`api.log`）与边缘 nginx 错误日志，交给代理按[任务书](../../charter.md) §6.8 复现出红、修复、干净上下文验绿后再择窗重切。

### 6.5 一周护航期观测纪律（D+1 至 D+7）

依据[任务书](../../charter.md) §7.5：

- **写入单一真相**：护航期内全部生产业务写入只走新版；旧版仅在 `<旧版只读端口>` 保活供运维与同事只读核对历史，严禁向旧版补录数据。
- **每日巡检清单**：
  1. 核对 `/prod` 备份运维面板：确认每日 `04:33` 定时备份自动跑通，`staleCount === 0`、`failedBindingCount === 0`，本机注册表快照按 14 代正常递增；
  2. 核对 `/prod` 异地容灾卡（若启用）：护航期内至少执行 1 次人工两步确认推云并核验 `stale === false`；
  3. 核对 AI 网关健康状态与用量记账、意见反馈收件与 `/prod` 日志告警；
  4. 凡同事反馈的任何异常，立即记录复现路径并走代理缺陷闭环，不在旧仓热修代码（任务书 §7.6）。

### 6.6 护航期满彻底退役旧版 `nexus-prod` 清单（D+7+）

确认护航期 7 天零 P0/P1 阻断且 `<旧版只读端口>` 连续 48 小时零访问后执行：

- [ ] **离线封存旧数据**：将旧版最终只读冷备包（含旧 sqlite、`nexus-server.json`、旧 `.jsonl` 审计日志与校验和清单）转存至客户离线加密归档媒介并双人核验可读。
- [ ] **停用并清理旧服务与定时器**：在 `<旧版生产主机>` 停止并 `systemctl disable` 旧 `nexus-prod` 服务、`nexus-daily-backup.timer`、`nexus-registry-backup.timer` 及旧跨机身份/意见同步脚本；在 `<边缘主机>` 删除旧版停用的 nginx vhost 备份配置。
- [ ] **收拢旧特权面（消除历史 `sudo` 债务）**：核查并移除 `<旧版生产主机>` 与应用服务器上仅为旧版 `nexus-prod` 开设的 `sudoers` 白名单条（如 `srv_io`、`python3`、`chown`、`tar` 等免密提权规则），确认新版全链路仅以零提权 `<服务账户>` 运行。
- [ ] **轮换旧明文配置中曾出现过的外部凭据**：将历史上曾在旧 `nexus-server.json` 明文落盘过的 OIDC Client Secret、腾讯云 COS SecretKey、AI 上游 API Key 逐一轮换为新凭据并更新至新版服务账户隔离环境变量，确保即便旧归档文件失窃也无任何有效线上密钥。
- [ ] **退役签收留档**：在客户自身运维台账中记录退役日期、归档校验和与签收人（不写入本代码仓）。
