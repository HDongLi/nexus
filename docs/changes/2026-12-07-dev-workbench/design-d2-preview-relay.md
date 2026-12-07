# 设计 D2：服务端预览中继（`modules/preview-relay`）

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-07 |
| 状态 | 定稿候选，待审查（供 Phase 2A `D2-BE` 与 `D2-FE` 依序开工） |
| 对应的规格 | [规格：服务端预览中继](../../spec/preview-relay.md)（`PR-01` 至 `PR-20`），覆盖 `docs/parity/routes.csv` 已定进内核的 7 条预览路由（`C006`/`C007`/`C016`/`C017`/`C020`/`C022`/`C023`）与同源 HTTP/WS 反代中继，消除 `B-010`/`B-013` 与旧本机端工程专名硬编码/静默 stash 债 |
| 读者 | `D2-BE` 后端实现代理、`D2-FE` 前端实现代理、独立审查代理、编排者 |
| 跟着 | [proposal.md](proposal.md)、[design-d1-dev-page.md](design-d1-dev-page.md)、[`docs/charter.md`](../../charter.md)、[ADR 0002](../../adr/0002-模块解剖与契约管线.md)、[ADR 0004](../../adr/0004-视觉语言.md)、[ADR 0006](../../adr/0006-模块之间的三种关系.md)、[`modules/sessions/module.md`](../../../modules/sessions/module.md)、[`modules/deploy/module.md`](../../../modules/deploy/module.md)、[`modules/projects/module.md`](../../../modules/projects/module.md) |

行为要求以 [`docs/spec/preview-relay.md`](../../spec/preview-relay.md) 为准。本文定义 `modules/preview-relay` 在当前 `main`（`42456ee`）上的精确代码落点：模块依赖边界与行数红线治理、文件拆分、OpenAPI 3.1 路由与严格 Zod 形状、Drizzle 表与迁移、错误码、EventLog 事件、回环端口池与进程树监管、同源 HTTP/WebSocket 防 SSRF/CSWSH 代理实现、配置与组合根接线、前端控制面板与验收矩阵。

## 目标与非目标

- **目标**：
  1. 新建独立领域模块 `modules/preview-relay`（1 张表 `preview_instances`、1 条迁移 `0028_preview_relay.sql`、7 条 OpenAPI `user` 路由、`/preview/{slug}/*` 同源 HTTP + WebSocket 反向代理、4 类 `EventLog` 事件、端口池分配器、单飞监管器与空闲超时清扫器）；
  2. 复用既有 `@nexus/projects`（`projects` 表外键 `ON DELETE CASCADE`、`projectRepoPath`、`DEFAULT_BRANCH`、`GitRunner`）与 `@nexus/sessions`（`createArchiveExtractor`、`createProjectLocks`、只读 `sandboxSnapshot`），**零修改** `projects`、`sessions`、`queue`、`deploy` 模块；
  3. 用 Node 内置 `node:http` / `node:net` 实现零第三方依赖的流式 HTTP 与 WebSocket 双向中继，内置 Cookie 剥离、`Set-Cookie`/`Location` 改写、防 SSRF 与防 CSWSH 护栏；
  4. 守住 `apps/api/src/compose.ts`（当前 386/400 行）、`apps/api/src/config.ts`（当前 392/400 行）与 `apps/web/src/lib/failure.ts`（当前 385/400 行）的 400 行铁律；
  5. 在 `NEXUS_FACE_MODE=prod` 模式下完全不挂载路由、代理、WS 监听与后台清扫。
- **非目标**：不重建 `R034` 生产数据同步（归定制包 `m`）；不引入第三方 `ws` 或 `http-proxy` 依赖；不注入 `nexus-banner.js` 改写预览 HTML；不修改 `modules/projects` 删除阻塞枚举 `DELETE_BLOCKERS`；不触碰 `R046–R048`（DSH 代理）。

## 模块落位、单向依赖与系统架构

### 请求与进程监管全景图

```
开发者浏览器 ──Cookie──▶ originGuard ──▶ accessGuard(user) ──▶ jsonBodyGuard ──▶ preview-relay 控制路由 (7 条)
                                                                                        │
开发者浏览器 ──Cookie──▶ /preview/{slug}/* (HTTP/SSE, app.ts 独立挂载同 /git/*)         │
  (HTTP)         └─────▶ originAllowed(写) → cookieSession → bySlug+canSee → bodyLimit │
                         → 剥 SESSION_COOKIE + 覆写 X-Nexus-* → 127.0.0.1:<port>        │
                                                                                        ▼
开发者浏览器 ──Cookie──▶ server.on("upgrade") (main.ts)                         modules/preview-relay
  (WebSocket)    └─────▶ Origin 强同源(防CSWSH) → cookieSession → bySlug+canSee   ├─ preview_instances (PG)
                         → net.connect(127.0.0.1:<port>) 双向原始隧道             ├─ Supervisor (单飞/端口池/
                                                                                  │   进程树/健康探活/日志)
                                                                                  ├─ IdleReaper (60s @nexus/timers)
                                                                                  └─ EventLog (4 类事件)
                                                                                        │
                                              ┌─────────────────────────────────────────┤
                                              ▼ (单向出口)                              ▼ (单向出口)
                                       @nexus/sessions                          @nexus/projects
                                  createArchiveExtractor /                 projects FK (CASCADE) /
                                  createProjectLocks /                     projectRepoPath / GitRunner /
                                  sandboxSnapshot (经组合根)                canSee / bySlug (经组合根)
```

### 依赖方向核对（`pnpm run arch` 0 违规、0 循环）

| 层 | 允许依赖 | 明确不依赖 |
|---|---|---|
| `modules/preview-relay` | `@nexus/projects`（仅 `index.ts`：`projects` 表 FK、`projectRepoPath`、`DEFAULT_BRANCH`、`GitRunner`、`GitError`）、`@nexus/sessions`（仅 `index.ts`：`createArchiveExtractor`、`createProjectLocks`、`SandboxSnapshot` 类型）、`@nexus/event-log`、`@nexus/timers`、`@nexus/db`、`@nexus/http-kit`、`@nexus/contracts`、`hono`、`@hono/zod-openapi`、`drizzle-orm`、`zod`、Node 内置模块（`node:http`/`node:net`/`node:child_process`/`node:fs/promises`/`node:path`/`node:crypto`） | `modules/deploy`（声明校验逻辑轻量化自持，不耦合发布状态机）、`modules/queue`、`modules/identity`（认证回调由组合根注入）、任何他模块内部文件、任何新增外部 npm 包 |
| `modules/sessions` / `modules/projects` | 保持原依赖不变（零改动） | 绝不 import `@nexus/preview-relay` |
| `apps/api` | `@nexus/preview-relay`（仅 `index.ts` 出口） | 不伸入模块内部文件 |
| `apps/web` | `@nexus/api-client`、`@nexus/contracts`、`@nexus/ui-kit` | 绝不 import 任何 `modules/*` |

**`schema.ts` 规则核对**：`modules/preview-relay/schema.ts` 仅 import `@nexus/projects` 导出的 `projects` 与 `drizzle-orm`，零本模块内部 import，严格通过 `module-preview-relay-schema-depends-on-nothing-internal`；仅 `repo.ts` 与 `schema.ts` import `drizzle-orm`（通过 `sql-only-in-repo-and-schema`）。

### 文件拆分计划（单文件 ≤ 400 行，`service.ts` ≤ 300 行）

全部位于 `modules/preview-relay/`（起步命令：`pnpm new:module preview-relay --title "服务端开发预览实例监管与同源安全中继"`）：

| 文件 | 职责 | 预计行数 |
|---|---|---:|
| `index.ts` | 唯一出口：`createPreviewRelayModule(deps)`、7 条 OpenAPI 路由绑定、导出 `httpProxy` 与 `wsUpgradeHandler`、契约/表/事件/类型转出 | ~220 |
| `routes.ts` | 7 条 `user` 路由纯数据声明（仅依赖 `@nexus/http-kit`、`schemas.ts`，铁律 5） | ~160 |
| `schemas.ts` | 严格 Zod v4 形状：`previewInstanceSchema`（19 键）、`previewVersionCheckSchema`、`previewLogTailSchema`、请求与查询 Schema | ~140 |
| `codes.ts` | 10 个模块专属错误码与人话映射表 | ~60 |
| `events.ts` | 4 个事件名常量、严格 payload Schema 与 `parseEventPayload` | ~100 |
| `declaration.ts` | 纯函数校验 `nexus.preview.json`（优先）与回落 `nexus.deploy.json`、只读 `git show` 与 `git log -1` 提交头读取 | ~170 |
| `ports.ts` | 回环端口池 `[portMin, portMax]` 预留表 + `net.createServer` 异步探测可用回环端口 | ~90 |
| `process.ts` | 白名单预览环境变量构造、跨平台（POSIX 进程组 / Windows `taskkill /T /F`）异步起停与整树收进程、有界旋转日志写入（2 MiB 上限）与异步尾读脱敏 | ~210 |
| `supervisor.ts` | 单工程单飞锁、异步起停管线（抽码 → 可选构建 → 启动 → 500ms 健康探活）、失败收尾、重启、活动时间节流刷库、空闲回收与关停 | ~260 |
| `proxy-headers.ts` | 纯函数：路径规范化防穿越/SSRF、`SESSION_COOKIE` 剥离、`Set-Cookie` 路径重写、`Location` 改写、身份头覆写与安全响应头 | ~150 |
| `http-proxy.ts` | `/preview/{slug}` 与 `/preview/{slug}/*` 流式 HTTP/SSE 反代处理器（含 CSRF 校验、Cookie 鉴权、`canSee`、无损限体 413、上游 `node:http` 流转发） | ~180 |
| `ws-proxy.ts` | `http.Server` `upgrade` 处理器：路径解析、防 CSWSH 强同源 `Origin` 校验、Cookie 鉴权、`canSee`、`net.connect("127.0.0.1", port)` 原始双向隧道与活跃连接登记表 | ~175 |
| `shared.ts` | `PreviewRelayDeps`、`PreviewRelayTuning`、`DEFAULT_TUNING`、`PreviewAuthUser`、`PreviewRelayContext`、`toPreviewInstance` 视图投影 | ~145 |
| `schema.ts` | 1 张表 `preview_instances`（零内部 import，FK 指向 `projects.id` `ON DELETE CASCADE`） | ~75 |
| `repo.ts` | 全部 SQL：按工程/多工程查、原子 upsert/状态迁移、活跃数统计、按端口释放、启动对账 | ~180 |
| `service.ts` | 用例门面（严格 ≤ 260 行）：`list`、`get`、`start`、`stop`、`restart`、`versionCheck`、`readLog`、`reconcileAtBoot`、`startReaper`、`shutdown` | ~230 |
| `testing/fake-preview-app.ts` | 集成/端到端用极轻回环 HTTP+WS 桩脚本（`node` 直接跑，支持回显请求头/Cookie、`/api/health`、`Set-Cookie`、`Location`、WS 回声与慢启动/崩溃/孙进程开关） | ~110 |
| `*.test.ts` | 单元测试：`declaration.test.ts`、`proxy-headers.test.ts`、`ports.test.ts`、`events.test.ts`、`schemas.test.ts` | 按文件 ≤ 200 |
| `module.md` | 模块卡（职责、公开出口、表、事件、配置项、实测） | ~110 |

## OpenAPI 3.1 契约与严格 Zod 形状

### 1. OpenAPI 路由总表（`previewRelayContract`，标签 `preview-relay`，全部 `route("user", ...)`，`cookieSession`）

| 方法与路径 | `operationId` | 入参（严格 Zod） | 成功响应 | 声明错误状态 |
|---|---|---|---|---|
| `GET /api/v1/previews` | `listPreviews` | 无 | `200` `{ previews: PreviewInstance[] }` | `401, 500` |
| `GET /api/v1/projects/{projectId}/preview` | `getProjectPreview` | Params: `projectIdParam` | `200` `{ preview: PreviewInstance }` | `400, 401, 404, 500` |
| `POST /api/v1/projects/{projectId}/preview/start` | `startProjectPreview` | Params: `projectIdParam` + Body: `previewStartRequest`（`required: true`，允许 `{}`） | `202` `{ preview: PreviewInstance }`（新起管线）<br>`200` `{ preview: PreviewInstance }`（同目标已运行幂等） | `400, 401, 404, 409, 422, 500, 503` |
| `POST /api/v1/projects/{projectId}/preview/stop` | `stopProjectPreview` | Params: `projectIdParam`（无请求体） | `200` `{ preview: PreviewInstance }` | `400, 401, 404, 409, 500` |
| `POST /api/v1/projects/{projectId}/preview/restart` | `restartProjectPreview` | Params: `projectIdParam` + Body: `previewStartRequest`（`required: true`，允许 `{}`） | `202` `{ preview: PreviewInstance }` | `400, 401, 404, 409, 422, 500, 503` |
| `POST /api/v1/projects/{projectId}/preview/version-check` | `checkProjectPreviewVersion` | Params: `projectIdParam`（无请求体） | `200` `{ preview: PreviewInstance, version: PreviewVersionCheck }` | `400, 401, 404, 500` |
| `GET /api/v1/projects/{projectId}/preview/log` | `readProjectPreviewLog` | Params: `projectIdParam` + Query: `previewLogQuery` | `200` `{ log: PreviewLogTail }` | `400, 401, 404, 500` |

### 2. 严格 Zod 形状（`modules/preview-relay/schemas.ts`）

```ts
import { z } from "zod";

export const PREVIEW_LOG_DEFAULT_BYTES = 8_192;
export const PREVIEW_LOG_MAX_BYTES = 65_536;

const uuid = z.uuid();
const datetime = z.iso.datetime();

export const previewStatusSchema = z.enum(["stopped", "starting", "running", "stopping", "failed"]);
export const previewPhaseSchema = z.enum([
  "idle",
  "extracting",
  "building",
  "booting",
  "healthy",
  "stopping",
]);
export const previewTargetKindSchema = z.enum(["branch", "sandbox"]);
export const previewStopReasonSchema = z.enum([
  "",
  "manual",
  "idle_timeout",
  "restart",
  "platform_restart",
  "process_exit",
  "project_deleted",
]);

export const projectIdParam = z.strictObject({ projectId: uuid });

export const previewStartRequest = z.strictObject({
  /** 可选：指向该工程一个活跃沙盒的编号；省略时预览默认分支 main 最新提交。 */
  sandboxId: uuid.optional(),
});

export const previewLogQuery = z.strictObject({
  tailBytes: z.coerce.number().int().min(1).max(PREVIEW_LOG_MAX_BYTES).optional(),
});

/** PreviewInstance 恰好 19 键，绝不含 port、pid 或服务器绝对路径（PR-04）。 */
export const previewInstanceSchema = z.strictObject({
  projectId: uuid,
  slug: z.string(),
  status: previewStatusSchema,
  phase: previewPhaseSchema,
  targetKind: previewTargetKindSchema,
  sandboxId: uuid.nullable(),
  targetRef: z.string(),
  runningCommit: z.string(),
  latestCommit: z.string(),
  stale: z.boolean(),
  entryPath: z.string(),
  startedById: uuid.nullable(),
  startedAt: datetime.nullable(),
  stoppedAt: datetime.nullable(),
  lastActiveAt: datetime.nullable(),
  idleExpiresAt: datetime.nullable(),
  failureReason: z.string(),
  stopReason: previewStopReasonSchema,
  updatedAt: datetime.nullable(),
});

export const previewVersionCheckSchema = z.strictObject({
  targetRef: z.string(),
  runningCommit: z.string(),
  latestCommit: z.string(),
  stale: z.boolean(),
  checkedAt: datetime,
});

export const previewLogTailSchema = z.strictObject({
  text: z.string(),
  totalBytes: z.number().int().min(0),
  truncated: z.boolean(),
  updatedAt: datetime.nullable(),
});

export const previewListResponse = z.strictObject({ previews: z.array(previewInstanceSchema) });
export const singlePreviewResponse = z.strictObject({ preview: previewInstanceSchema });
export const versionCheckResponse = z.strictObject({
  preview: previewInstanceSchema,
  version: previewVersionCheckSchema,
});
export const previewLogResponse = z.strictObject({ log: previewLogTailSchema });
```

### 3. 预览声明校验（`modules/preview-relay/declaration.ts`）

优先从目标提交读 `nexus.preview.json`，若 `git show` 报 `does not exist` 则回落读 `nexus.deploy.json`：

- `nexus.preview.json` 严格形状：
  ```ts
  export const previewDeclarationSchema = z.strictObject({
    start: commandSchema, // 1..2000 字符、去空白非空、单行无控制字符/U+2028/U+2029
    build: commandSchema.optional(),
    healthPath: healthPathSchema.default("/api/health"), // 以 / 开头，可见 ASCII，不含 #，≤ 512
    readyTimeoutSeconds: z.number().int().min(5).max(300).optional(),
  });
  ```
- 回落 `nexus.deploy.json` 时，按既有 `RL-26` 严格形状（`start`、`port`、`healthPath?`、`build?`、`migrations?`）校验，读取其 `start`、`build` 与 `healthPath`（忽略其中的生产固定 `port` 与 `migrations`——服务端预览强制使用回环端口池分配端口且不自动跑生产迁移）。

## 表与迁移计划

迁移文件：`apps/api/drizzle/0028_preview_relay.sql`（当前 `main` 最新迁移为 `0027_app_tasks.sql`；合入队列按实际序号顺延经 `pnpm --filter @nexus/api db:generate --name preview_relay` 生成并过 `migrate:check`）。

```ts
import { projects } from "@nexus/projects";
import { sql } from "drizzle-orm";
import { check, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

/**
 * 服务端开发预览实例表（PR-05..PR-16，设计 D2，2026-12-07）。
 * 零内部 import；project_id 外键指向 projects(id) ON DELETE CASCADE，不阻塞工程删除。
 * sandbox_id / started_by_id 不建外键，不阻塞沙盒废弃或账号删除。
 */
export const previewInstances = pgTable(
  "preview_instances",
  {
    projectId: uuid("project_id")
      .primaryKey()
      .references(() => projects.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("stopped"),
    phase: text("phase").notNull().default("idle"),
    targetKind: text("target_kind").notNull().default("branch"),
    sandboxId: uuid("sandbox_id"),
    targetRef: text("target_ref").notNull().default("main"),
    runningCommit: text("running_commit").notNull().default(""),
    latestCommit: text("latest_commit").notNull().default(""),
    /** 平台内部回环端口，仅驻库做唯一锁与排障，永不进入任何 API 响应。 */
    port: integer("port"),
    startedById: uuid("started_by_id"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    stoppedAt: timestamp("stopped_at", { withTimezone: true }),
    lastActiveAt: timestamp("last_active_at", { withTimezone: true }),
    failureReason: text("failure_reason").notNull().default(""),
    stopReason: text("stop_reason").notNull().default(""),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex("preview_instances_port_unique")
      .on(table.port)
      .where(sql`${table.port} is not null`),
    index("preview_instances_status_active_idx").on(table.status, table.lastActiveAt),
    check(
      "preview_instances_status_check",
      sql`${table.status} in ('stopped', 'starting', 'running', 'stopping', 'failed')`,
    ),
    check(
      "preview_instances_phase_check",
      sql`${table.phase} in ('idle', 'extracting', 'building', 'booting', 'healthy', 'stopping')`,
    ),
    check("preview_instances_target_kind_check", sql`${table.targetKind} in ('branch', 'sandbox')`),
    check(
      "preview_instances_port_range_check",
      sql`${table.port} is null or (${table.port} >= 1024 and ${table.port} <= 65535)`,
    ),
  ],
);
```

## EventLog 事件设计（`modules/preview-relay/events.ts`）

`source` 固定为 `"preview-relay"`（通过 `moduleName` 正则）；全部 4 个事件名通过 `packages/contracts/src/events.ts` 的 `eventName` 正则：

| 常量 | 事件名 | `subject` | 事务关系 | 严格 Payload Schema（`z.strictObject`） |
|---|---|---|---|---|
| `INSTANCE_STARTING` | `preview-relay.instance.starting` | `projectId` | 与写 `status='starting'` 同事务 | `{ projectId, slug, targetKind, sandboxId, targetRef, commit, actorId, cause }`（`cause`: `"start" \| "restart"`） |
| `INSTANCE_STARTED` | `preview-relay.instance.started` | `projectId` | 与写 `status='running'` 同事务 | `{ projectId, slug, targetKind, sandboxId, commit, durationMs, actorId }` |
| `INSTANCE_STOPPED` | `preview-relay.instance.stopped` | `projectId` | 与写 `status='stopped'` 同事务 | `{ projectId, slug, reason, actorId? }`（人工停止带 `actorId`；空闲/对账/关停/删工程省略） |
| `INSTANCE_FAILED` | `preview-relay.instance.failed` | `projectId` | 与写 `status='failed'` 同事务 | `{ projectId, slug, phase, reason, actorId? }`（`reason` 为平台人话，零路径/堆栈） |

## 安全反向代理、端口池与进程监管细则

### 1. 同源 HTTP 反代（`http-proxy.ts` + `proxy-headers.ts`）

在 `apps/api/src/app.ts` 中照 `deps.git` 先例独立挂载（不进 `guardedPaths` 避免 `jsonBodyGuard` 拦 HTML/二进制/流式正文；在 `requestId` 与 `requestLogger` 之后自然享有请求 ID 与访问日志）：

```ts
if (deps.preview !== undefined) {
  for (const path of ["/preview", "/preview/*"]) {
    api.all(path, (c) => deps.preview!.handle(c));
  }
}
```

单次 HTTP 请求处理严格按以下 9 步顺序执行：

1. **路径解析与防穿越（零 IO）**：要求路径严格匹配 `/preview/<slug>` 或 `/preview/<slug>/<rest>`；校验 `slug` 合工程短名规则（`/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/`）；拒绝含 `%2e%2e`/`..` 穿越段、`\u0000`、CR/LF 或 `//` 协议相对前缀（回 400 `invalid_request`）。
2. **CSRF 来源检查（写方法）**：非 `GET`/`HEAD`/`OPTIONS` 调用 `originAllowed`（复用与 `originGuard` 一致的逻辑，比对 `PUBLIC_ORIGIN` 或请求 Host+Proto），不通过立回 `403 csrf_origin_mismatch`（零读体）。
3. **Cookie 鉴权（零读体）**：读取 `SESSION_COOKIE` 调注入的 `authenticateSession(token)`；无效立回 `401 auth_required`。
4. **工程可见性（防枚举）**：`bySlug(slug)` + `canSee(caller, project.id)`；任一不满足回 `404 not_found`（与不存在完全同字）。
5. **尾斜杠规范化**：仅路径恰为 `/preview/<slug>` 且为 `GET`/`HEAD` 时回 `302 Location: /preview/<slug>/`（保留查询串）。
6. **查找运行态与防 SSRF 端口核验**：从监管器内存表查该 `projectId` 的活跃句柄，确认 `status === "running"` 且 `port >= portMin && port <= portMax`；未运行回 `503 preview_relay_not_running`。
7. **无损限体与活动续命**：对有请求体的请求按 `maxBodyBytes`（默认 `20 MiB`）流式计数，超限中止转发回 `413 preview_relay_payload_too_large`；刷新内存 `lastActiveAt`（节流 60 秒异步写库）。
8. **入站头消毒并流式转发至 `http://127.0.0.1:<port><strippedPath>`**：
   - 剥离 hop-by-hop 头（`connection`、`keep-alive`、`proxy-*`、`te`、`trailer`、`transfer-encoding`、`upgrade`）；
   - **剥离 `SESSION_COOKIE`**：解析入站 `Cookie` 头分号段，剔除所有键名为 `SESSION_COOKIE` 的条目，余下条目原样保留（空则移除 `Cookie` 头）；
   - 强制覆写：`Host: 127.0.0.1:<port>`、`X-Nexus-User: <user.username>`、`X-Nexus-Role: <user.isAdmin ? "admin" : "user">`、`X-Nexus-Preview: 1`、`X-Forwarded-Prefix: /preview/<slug>`、`X-Forwarded-Proto`、`X-Forwarded-Host`、`X-Request-Id`；
   - 响应头超时默认 `30s`（`upstreamHeaderTimeoutMs`），连接客户端 `AbortSignal` 断开即中止上游请求；不缓冲响应体以支持 SSE。
9. **出站头消毒**：
   - `Set-Cookie`：逐条检查，名称等于 `SESSION_COOKIE` 直接丢弃；其余条目的 `Path=` 若缺失或不在 `/preview/<slug>/` 下，强制改写为 `Path=/preview/<slug>/`；
   - `Location`：若以 `/` 开头（且非 `//` 且非已含 `/preview/<slug>/`），改写为 `/preview/<slug><location>`；若指向 `http://127.0.0.1:<port>/...`，改写为 `/preview/<slug>/...`；
   - 固定附加 `X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`X-Frame-Options: SAMEORIGIN`。

### 2. WebSocket 同源双向隧道（`ws-proxy.ts`）

不新增 `ws` 外部依赖，直接在 `apps/api/src/main.ts` 监听成功后（仅 `!isProdFace` 时）挂载：

```ts
if (config.NEXUS_FACE_MODE !== "prod") {
  server.on("upgrade", composed.previewRelay.wsUpgradeHandler);
}
```

握手流程（全部同步/异步非阻塞，拒绝时写标准最小 HTTP 状态行并 `socket.destroy()`）：

1. 解析 `req.url`：不匹配 `/preview/<slug>(/.*)?` 或含路径穿越/控制字符 → `404 Not Found` / `400 Bad Request`。
2. **防 CSWSH 强同源 `Origin` 校验**：必须携带 `Origin` 头且与 `PUBLIC_ORIGIN`（未配时为请求 `Host` + `X-Forwarded-Proto`/http）协议、主机、端口三项完全相等；缺失或不匹配 → `403 Forbidden`。
3. 解析 `Cookie` 头中的 `SESSION_COOKIE` → 调 `authenticateSession`（失败 `401 Unauthorized`）→ `bySlug` + `canSee`（失败 `404 Not Found`）。
4. 查活跃句柄确认 `status === "running"` 且 `port` 在 `[portMin, portMax]` 内（否则 `503 Service Unavailable`）。
5. 发起 `net.connect({ host: "127.0.0.1", port })`（5 秒连接超时）；连上后重拼净化后的 HTTP/1.1 Upgrade 请求头（剥离 `SESSION_COOKIE`、覆写 `Host`/`X-Nexus-*`/`X-Forwarded-Prefix`、保留 `Upgrade`/`Connection`/`Sec-WebSocket-*`），若存在 `head` 缓冲紧跟写入；随后 `socket.pipe(upstream)` 与 `upstream.pipe(socket)`，每次数据包刷新 `lastActiveAt`；将该套接字登记进该工程活跃 WS 集合，停止实例或平台关停时立即批量 `destroy()`。

### 3. 运行目录布局、日志旋转与整树收进程

- 运行目录根：`PREVIEW_ROOT`（默认 `<DATA_DIR>/previews`，`main.ts` 启动时经 `ensurePreviewRoot` 创建，同 `ensureDataJobsRoot`）：
  - `<PREVIEW_ROOT>/<projectId>/runs/<runId>/`：单次启动的只读 `git archive` 解包目录（无 `.git`）；新启动成功后异步删除旧 `runs/*`；
  - `<PREVIEW_ROOT>/<projectId>/data/`：隔离的预览数据目录，通过 `NEXUS_DATA_ROOT` 传给预览进程，跨重启保留；
  - `<PREVIEW_ROOT>/<projectId>/preview.log`（及旋转上一代 `preview.log.1`）：每份上限 `2 MiB`；子进程 `stdout`/`stderr` 从启动第一毫秒起持续流式写入，永不因管道写满卡死子进程。
- **跨平台命令执行与连树收**：构建与启动命令按平台经 `sh -c`（POSIX，`detached: true`，整组 `process.kill(-pid, "SIGTERM")` → 5 秒宽限 → `SIGKILL`）或 `cmd.exe /d /s /c`（Windows，整树 `taskkill /PID <pid> /T /F`）执行；`exited` 认 `exit` 事件不认 `close`（遵守 `AGENTS.md` 2026-12-03 实弹教训）。

## 环境变量配置、组合根接线与 400 行红线治理

### 1. 配置拆分（守住 `apps/api/src/config.ts` 当前 392/400 行）

- **新建 `apps/api/src/config-preview-relay.ts`**（沿用 `config-backup.ts` 与 `config-ai-gateway.ts` 先例）：
  - `PREVIEW_ROOT`: `z.string().min(1).optional()`（默认 `<DATA_DIR>/previews`，留空报错）
  - `PREVIEW_PORT_MIN`: 整数 `1024..65500`，默认 `19100`
  - `PREVIEW_PORT_MAX`: 整数 `1024..65535`，默认 `19299`（联合校验 `PORT_MAX >= PORT_MIN + 15`）
  - `PREVIEW_MAX_INSTANCES`: 整数 `1..64`，默认 `8`
  - `PREVIEW_IDLE_TIMEOUT_MINUTES`: 整数 `5..480`，默认 `30`
  - `PREVIEW_BUILD_TIMEOUT_SECONDS`: 整数 `10..900`，默认 `300`
  - `PREVIEW_READY_TIMEOUT_SECONDS`: 整数 `5..300`，默认 `90`
  - `PREVIEW_MAX_BODY_MIB`: 整数 `1..128`，默认 `20`
- **400 行红线治理**：当前 `config.ts` 已有 **392 行**，直接追加字段与端口范围交叉校验会超 400 行。`D2-BE` 实现时将 `config.ts` 中现有的 OIDC 解析辅助函数（第 212–333 行，约 120 行）原样迁入 `apps/api/src/config-oidc.ts`（对外导出签名 0 变动），`config.ts` 回落至 ~280 行，再引入 `...previewRelayEnvFields`，为后续扩展留出充足余量。

### 2. 组合根接线（守住 `apps/api/src/compose.ts` 当前 386/400 行）

- **新建 `apps/api/src/preview-relay-module.ts`**：导出 `PreviewRelayOptions`（测试缝：自定义启动器/探活器/定时器/端口池/调参）与 `wirePreviewRelay(input, parts)`，内部注入：
  - `projects` 的 `canSee`、`bySlug`、`slugOf`、`list`（用于 `GET /api/v1/previews` 可见过滤）、`projectRepoPath`、`git`；
  - `sessions.service.sandboxSnapshot`（经轻量回调，只读）；
  - `identity.service.authenticate`（用于 `/preview/*` HTTP 与 WS 鉴权）。
- **400 行红线治理**：当前 `compose.ts` 已有 **386 行**；`D2-BE` 将 `compose.ts` 内既有 `servers`/`deploy`/`backup`/`dataMap`/`projectDocs`/`dataJobs`/`portal` 或开发面启动对账段抽出轻量辅助文件 `apps/api/src/compose-boot.ts`（约 60 行），使 `compose.ts` 回落至 ~340 行，之后接入 `previewRelay`（以及并行的 `batchDispatch`）后仍远低于 400 行上限。
- **`compose-bindings.ts`**：将 `{ name: previewRelayContract.name, bindings: mods.previewRelay.bindings }` 与 `preview: mods.previewRelay.httpProxy` 均放入 `...(isProdFace ? [] / {} : ...)` 分支，确保 `prod` 模式完全不挂载。
- **`shutdown.ts`**：在 `composed.projects?.git.shutdown()` 之后、`composed.sessions?.service.shutdown()` 之前调用 `await composed.previewRelay?.service.shutdown()`（先断开预览 WS 并整树收掉预览子进程，再关库）。
- **`contract-sources.ts`**：加入 `previewRelayContract`。
- **`apps/web/vite.config.ts` & `infra/nginx/edge.conf.example`**：各补 `/preview` 反代段（含 `ws: true` / `Upgrade`+`Connection` 透传、关缓冲、`24m` 请求体上限）。

## 前端界面设计（ADR 0004，`D2-FE`）

- **挂载位置（零冲突）**：
  1. 替换 `apps/web/src/components/dev-workbench/preview-slot.tsx`，在 `/dev` 聚焦区「沙盒与会话」与「发布、数据与回执」之间渲染 `<PreviewPanel projectId={projectId} projectSlug={projectSlug} />`（不触碰 `dev.tsx` 主体）；
  2. 在 `apps/web/src/routes/projects/$projectId.tsx`（349 → ~353 行 ≤ 400）的 `<ClonePanel />` 之后、非 `prod` 模式下挂载同款 `<PreviewPanel />`。
- **错误翻译与文件拆分**：
  - `apps/web/src/lib/preview-relay.ts`：查询键、状态/阶段中文映射、在 `explainFailure` 之上补充 10 个 `preview_relay_*` 专属错误码翻译（`explainPreviewFailure`，**不修改 `apps/web/src/lib/failure.ts`**）；
  - `apps/web/src/lib/preview-relay.test.ts`：纯函数单测；
  - `apps/web/src/components/preview-relay/preview-panel.tsx`：主面板（状态/阶段 `StatusBadge`、目标选择器：默认分支 `main` 或从 `["sandboxes", "list", projectId]` 选活跃沙盒、运行提交与「落后于最新提交」`StatusBadge tone="warn"`、到期时间 `formatLocalTime`、操作按钮组：启动 / 打开预览 `<a target="_blank" rel="noopener noreferrer" href={preview.entryPath}>` / 核对版本 / 更新重启 / `ConfirmButton` 停止 / 查看日志）；过渡态（`starting`/`stopping`）2 秒轮询，稳态降为 15 秒；所有失败（422 无声明、409 单飞或容量满）用 `Notice tone="error"`（带 `requestId`）常显；
  - `apps/web/src/components/preview-relay/preview-log-dialog.tsx`：`Dialog` 日志抽屉（等宽滚动区、截断提示、手动刷新、Esc 关闭，零原生弹窗）。
- **端到端自包含闭环（守住 `web-only-via-contract` 与并行安全）**：`apps/web/e2e/preview-relay.spec.ts` 绝不 import 任何 `modules/*` 内部文件；测试中以唯一时间戳短名新建工程并经平台 Git HTTP 端点（`/git/<slug>.git`）推入仅含 `nexus.preview.json` 与极简 Node HTTP/WS 回显脚本的提交，真机走通启动 → `/preview/<slug>/` 真实同源访问 → 推新提交核对版本 → 更新重启 → 日志查看 → `finally` 停机释放端口，不修改 `e2e/run.ts` 或 `playwright.config.ts`。

## 并行实现任务拆分与验收矩阵

| 任务卡 | 严格 `scope` | 依赖 |
|---|---|---|
| **D2-BE**（后端） | 独占：`modules/preview-relay/**`、`apps/api/src/preview-relay-module.ts`、`apps/api/src/config-preview-relay.ts`、`apps/api/src/config-oidc.ts`、`apps/api/src/compose-boot.ts`、`apps/api/src/preview-relay-*.test.ts`、`apps/api/drizzle/*_preview_relay.sql`、`apps/api/drizzle/meta/**`、`apps/api/src/{app,config,main,shutdown}.ts`、`apps/web/vite.config.ts`、`infra/nginx/edge.conf.example`；<br>合并队列串行项：`apps/api/package.json`、`pnpm-lock.yaml`、`apps/api/src/{compose,compose-types,compose-bindings,contract-sources}.ts`、`apps/api/src/testing/{boot-options,kit}.ts`、`apps/api/src/prod-auth-isolation.integration.test.ts`、`packages/api-client/**` | 本规格与设计审查通过（与 `D1-FE`、`D3-BE` 业务代码零重叠） |
| **D2-FE**（前端） | `apps/web/src/lib/preview-relay.ts`、`apps/web/src/lib/preview-relay.test.ts`、`apps/web/src/components/preview-relay/**`、`apps/web/src/components/dev-workbench/preview-slot.tsx`、`apps/web/src/routes/projects/$projectId.tsx`（≤ 5 行挂载）、`apps/web/e2e/preview-relay.spec.ts` | `D1-FE` 与 `D2-BE` 合入 `main`（与 `D3-FE` 零重叠） |

### 规格条款验收矩阵（`PR-01`–`PR-20`）

| 条款 | 单元测试 | 集成测试（PGlite + 真路由 + 桩进程） | 契约测试（OpenAPI 3.1） | 端到端（Playwright） |
|---|---|---|---|---|
| PR-01..02 | Schema 严格对象与越界表驱动 | 未知键/非法 UUID/越界 `tailBytes` 400；7 条旧路径全 404 | 7 条 `user`（`cookieSession`）；全文档仅 `cookieSession`；`additionalProperties: false` | — |
| PR-03..04 | 日志路径脱敏纯函数 | 未登录 401；跨工程 404 同字；伪造回环/身份头失效；哨兵根路径零泄漏（响应/事件/日志） | 响应 Schema 零 `port`/`pid`/`path`/`root`/`command`/`env` 键 | — |
| PR-05..06 | `nexus.preview.json` 与 `deploy.json` 回落表驱动 | 无声明/坏声明 422；默认分支与活跃沙盒只读快照启动成功；跨工程沙盒 404、已关闭沙盒 409；原工作树零改动 | — | — |
| PR-07..10 | 端口池跳过已占与白名单环境纯函数 | 202 异步启动与幂等 200；单飞 409、并发上限 409、端口耗尽 503；环境变量零泄漏；带孙进程 `stop` 整树退出 | — | — |
| PR-11 | — | 推提交后 `version-check` `stale=true` → `restart` 追平；`log` 异步尾读与截断标记；`stop` 幂等 200 | — | 核对版本、更新重启、查看日志、两步停止 |
| PR-12..14 | 路径防穿越/SSRF、Cookie 剥离、`Set-Cookie`/`Location` 改写 | HTTP/SSE 流式转发、413 超限、503 未运行；回显桩确认收不到 `SESSION_COOKIE`、收到真 `X-Nexus-*`；异源 POST 403；无/异源 Origin WS 403；同源 WS 双向互通且 `stop` 立即断开 | — | 真浏览器新标签打开同源 `/preview/<slug>/` 验页面内容 |
| PR-15..18 | 4 类事件名过 `eventName`、payload 严检 | 拨表 29 分钟续命、31 分钟空闲自动停；`reconcileAtBoot` 清理残留；`shutdownApp` 收进程与定时器；删工程不阻塞且清扫回收；`faceMode="prod"` 控制面与 `/preview/*` 全 404；`pnpm run arch` 0 违规 | — | — |
| PR-19..20 | `apps/web/src/lib/preview-relay.test.ts` | — | — | `/dev` 与 `/projects/$projectId` 完整预览闭环；`430px` 窄屏与 `.dark` 主题无溢出/断色 |
