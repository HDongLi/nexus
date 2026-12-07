# 设计 P4：托管应用任务投递入口（`modules/app-tasks`）

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-07 |
| 状态 | 定稿候选，待审查（随生产面第 4 片 P4 立项，供 Wave 3 后端与前端实现卡并行/依次开工） |
| 对应的规格 | [规格：托管应用任务投递入口](../../spec/app-tasks.md)（`AT-01` 至 `AT-18`），覆盖旧路由 `R211`（`docs/parity/answers.json` 已裁决进内核）、消除 `B-013` 回环免鉴权，对接[任务队列规格](../../spec/queue.md)（`Q-08`–`Q-12`）与[生产认证规格](../../spec/prod-auth.md)（`PA-24`） |
| 读者 | Wave 3 P4 后端实现代理、Wave 3 P4 前端实现代理、独立审查代理、编排者 |
| 跟着 | [proposal.md](proposal.md)、[design-p1-auth.md](design-p1-auth.md)、[design-p5-ai-gateway.md](design-p5-ai-gateway.md)、[`docs/charter.md`](../../charter.md)、[ADR 0002](../../adr/0002-模块解剖与契约管线.md)、[ADR 0004](../../adr/0004-视觉语言.md)、[ADR 0006](../../adr/0006-模块之间的三种关系.md)、[`modules/queue/module.md`](../../../modules/queue/module.md) |

行为要求以 [`docs/spec/app-tasks.md`](../../spec/app-tasks.md) 为准。本文定义 P4 薄切片在代码里的精确落点：模块落位裁决与单向依赖边界、文件拆分、OpenAPI 3.1 路由声明与严格 Zod 形状、Drizzle 表与迁移方案、错误码、EventLog 事件、安全守卫与两级限频事务、`NEXUS_FACE_MODE` 边界、工程详情页管理面板设计（ADR 0004），以及 Wave 3 任务拆分与验收矩阵。

## 目标与非目标

- **目标**：
  1. 新建独立轻量领域模块 `modules/app-tasks`（1 张表 `app_task_tokens`、1 条迁移、6 条声明式 OpenAPI 路由、5 类 `EventLog` 事件、先验 Bearer 令牌 + `hono/body-limit` 无损限体守卫、数据库原子分钟/日两级限频）；
  2. 直接复接 `@nexus/queue` 出口的入参校验形状与 `queue.service.enqueueInternal`，自动复用队列安检检查件（`Q-09`）、数据库部分唯一索引判重（`Q-12`）与即时唤醒派发器（`Q-45`），彻底退役旧版生产机 `.jsonl` 信箱与每 5 分钟 SSH 拉取循环（`R211`）；
  3. 明确 `NEXUS_FACE_MODE` 边界（`all`/`dev` 启用，纯 `prod` 隔离模式不挂载并返回 404）；
  4. 在工程详情页（`/projects/$projectId`）嵌入管理员专属的「应用任务投递令牌」`Panel`（ADR 0004，两步确认轮换/吊销，零原生弹窗）。
- **非目标**：不保留旧路径 `POST /api/ai/{name}/message`；不向应用令牌开放读队列、查任务正文或取消/重试等操作；不做批量跨工程派单（`R003`）；不新增环境变量（沿用 `modules/queue` 的模块常量 + 构造 `tuning` 口径，避免触碰已达 392/400 行的 `apps/api/src/config.ts`）；不修改 `modules/projects`、`modules/ai-gateway` 或 `packages/http-kit`。

## 模块落位裁决与依赖方向

### 为什么新建轻量 `modules/app-tasks` 而非并入 `modules/queue`

基于当前 `main`（`8fb0b4e`）实测代码结构，对比两案后确定新建独立轻量模块 **`modules/app-tasks`**：

1. **守住 `modules/queue` 体积与上下文预算（铁律 8、任务书 P11）**：`modules/queue` 当前已有 26 个 `.ts` 文件（共 4,124 行），`index.ts` 为 231/400 行、`service.ts` 为 190/300 行，已集中承载任务状态机、派发器、沙盒创建、回执收尾与工位回收。若将应用令牌表、SHA-256 恒时鉴权守卫、5 条管理路由与限频逻辑并入其中，会令队列模块同时背负「凭据生命周期」与「派发状态机」两种正交职责，并迅速挤压 `index.ts` 与 `service.ts` 行数余量。
2. **避免 `modules/queue` 新增对 `@nexus/projects` 的依赖**：应用投递令牌需要 `project_id REFERENCES projects(id) ON DELETE CASCADE`（删工程自动级联清理、不阻塞工程删除，同 `modules/portal/schema.ts`）。`modules/queue` 当前仅依赖 `@nexus/sessions` 与基础包、**不 import `@nexus/projects`**；将其拆为 `modules/app-tasks` 可让 `modules/queue` 保持既有依赖图与 `queue-contract.test.ts`（7 条 `user` 路由）零变动。
3. **契合既有 `enqueueInternal` 第二扇门先例（[ADR 0006](../../adr/0006-模块之间的三种关系.md)、`Q-10`）**：[任务队列规格](../../spec/queue.md)（`Q-10` 与「明确不做的」条目）明确将 `R211` 定位为坐在 `queue.service.enqueueInternal` 之上的独立入口（同 `modules/feedback` 经 `QueuePort` 调用 `enqueueInternal` 的先例）。`modules/app-tasks` 仅对 `modules/queue` 做极小只增补口（2 处各 1 行，零破坏性变更）：
   - `modules/queue/service.ts`（190 → 191 行 ≤ 300）：为 `EnqueueInternalInput` 增加可选字段 `traceId?: string | undefined;`（底层的 `enqueueCore` 早已定义并消费 `input.traceId`，仅门面类型尚未透出，补齐后 `queue.task.enqueued` 与 `app-tasks.task.submitted` 自动共享同一 `x-request-id`）；
   - `modules/queue/index.ts`（231 → 232 行 ≤ 400）：增加转出 `enqueueInspectionSchema`（与既有 `enqueueTaskRequest`、`taskStatusSchema`、`prioritySchema` 并列，保证校验形状与脱敏响应形状单一事实源）。
4. **事件域与部署面边界干净**：`app-tasks.*` 记录凭据管理与外部投递审计，`queue.*` 记录任务生命周期；`compose-bindings.ts` 中 `appTasks` 与 `queue` 同步受 `!isProdFace` 开关控制，清晰直观。

### 架构与请求管线图

```
管理员浏览器 ──Cookie──▶ originGuard ──▶ accessGuard(admin) ──▶ jsonBodyGuard ──▶ app-tasks 管理路由 (5 条)
                                                                                          │
托管应用/服务 ──Bearer──▶ originGuard ──▶ accessGuard(public) ──▶ appTasksSubmitGuard      │
               (无 Origin 放行)  (未挂载/未知路径 404)    (先验令牌 401 零读体 + bodyLimit 413)
                                                                          │               │
                                                                          ▼               ▼
                                                                   jsonBodyGuard ──▶ modules/app-tasks
                                                                          │               │
                                                        ┌─────────────────┘               ├──────────────┐
                                                        ▼                                 ▼              ▼
                                            @nexus/queue (出口用例)                 app_task_tokens    EventLog
                                            enqueueInternal({                       (FOR UPDATE        (source: "app-tasks")
                                              projectId: token.projectId,            两级窗口计数       5 类严格事件)
                                              text, priority ?? "low",               + last_used_at)
                                              source: "app-tasks-<tokenId>",        FK → projects(id)
                                              dedupeKey, traceId                    ON DELETE CASCADE
                                            }) → 安检 + 判重 + 唤醒派发器
```

### 依赖方向核对（零循环、`pnpm run arch` 合规）

| 层 | 允许依赖 | 明确不依赖 |
|---|---|---|
| `modules/app-tasks` | `@nexus/projects`（仅 `index.ts` 出口的 `projects` 表定义建外键）、`@nexus/queue`（仅 `index.ts` 出口的 Zod 形状、类型与 `QueueService` 类型）、`@nexus/event-log`、`@nexus/db`、`@nexus/http-kit`、`@nexus/contracts`、`hono`、`@hono/zod-openapi`、`drizzle-orm`、`zod`、`node:crypto` | `modules/ai-gateway`（零耦合，令牌工具自持 ~65 行纯 `node:crypto`）、`modules/sessions`、`modules/identity`、`modules/timers`、任何他模块内部文件 |
| `modules/queue` | 保持原依赖不变 | 绝不 import `@nexus/app-tasks` 或 `@nexus/projects` |
| `apps/api` | `@nexus/app-tasks`（仅 `index.ts` 出口） | 不伸入模块内部文件 |
| `apps/web` | `@nexus/api-client`、`@nexus/contracts`、`@nexus/ui-kit` | 绝不 import 任何 `modules/*` |

**无环验证**：`app-tasks → projects`（单向）、`app-tasks → queue → sessions`（单向）、`app-tasks → event-log`（单向），`schema.ts` 仅 import `@nexus/projects` 出口表定义与 `drizzle-orm`（零内部 import，严格满足 `module-app-tasks-schema-depends-on-nothing-internal` 规则）；仅 `repo.ts` 与 `schema.ts` 碰 `drizzle-orm`（满足 `sql-only-in-repo-and-schema`）。

### 文件拆分计划（单文件 ≤ 400 行，`service.ts` ≤ 300 行）

全部位于 `modules/app-tasks/`（Wave 3 通过 `pnpm new:module app-tasks --title "托管应用任务投递凭据与入队入口"` 起步）：

| 文件 | 职责 | 预计行数 |
|---|---|---:|
| `index.ts` | 唯一出口：`createAppTasksModule(deps)`、6 条路由绑定、`appTasksSubmitGuard`（`WeakMap<object, AuthenticatedAppTaskToken>` + `hono/body-limit`）、错误码翻译、转出契约/表/事件/类型 | ~200 |
| `routes.ts` | 5 条 `admin` 管理路由纯数据声明（仅依赖 `@nexus/http-kit`、`schemas.ts`，铁律 5） | ~110 |
| `routes-submit.ts` | 1 条 `public` 投递路由纯数据声明（`POST /api/v1/app-tasks`，复用 `enqueueTaskRequest`） | ~45 |
| `schemas.ts` | 严格 Zod 形状：`appTaskTokenSchema`、`createAppTaskTokenRequest`、`updateAppTaskTokenRequest`、`issuedAppTaskTokenResponse`、`appTaskReceiptSchema`、`submitAppTaskResponse`、名称/NUL/控制字符守卫 | ~130 |
| `codes.ts` | 5 个模块专属错误码常量与 `AppTasksError` 类 | ~45 |
| `events.ts` | 5 个事件名常量、严格 payload Zod schema 与 `parseEventPayload` | ~110 |
| `tokens.ts` | `nx_task_` 256 位随机令牌生成、14 位前缀、SHA-256 散列、可见 ASCII/长度预检 + `crypto.timingSafeEqual` 恒时比对、`appTaskSource(tokenId)` | ~75 |
| `limits.ts` | 纯函数：UTC 分钟键（`YYYY-MM-DDTHH:MM`）、UTC 日键（`YYYY-MM-DD`）、`Retry-After` 秒数计算、`usedToday` 折算、`tokenChangesOf` 变更对比 | ~85 |
| `shared.ts` | `AppTasksDeps`、`AppTasksQueuePort`、`AppTasksTuning`、`DEFAULT_TUNING`、`AppTasksContext`、日志最小接口 | ~95 |
| `schema.ts` | 1 张 Drizzle 表 `app_task_tokens`（零内部 import，外键指向 `@nexus/projects` 导出的 `projects.id` `ON DELETE CASCADE`） | ~65 |
| `repo.ts` | 全部 SQL（唯一 SQL 入口）：清单、按 `id` / `tokenHash` 查、插入、更新、轮换、删除、`FOR UPDATE` 窗口预占与日计数退还 | ~185 |
| `service.ts` | 用例门面（严格 ≤ 260 行）：`listTokens`、`createToken`、`updateToken`、`rotateToken`、`revokeToken`、`authenticateToken`、`submitTask` | ~240 |
| `*.test.ts` | 单元测试：`tokens.test.ts`、`limits.test.ts`、`events.test.ts`、`schemas.test.ts` | 按文件 ≤ 200 |
| `module.md` | 模块卡（职责、公开出口、表、事件、调参与实测记录） | ~90 |

## OpenAPI 3.1 契约与严格 Zod 形状

### 路由总表（6 条操作）

全文档唯一安全方案维持 `cookieSession`（[ADR 0002](../../adr/0002-模块解剖与契约管线.md)、`AT-01`），绝不向 `apps/api/src/contract.ts` 增加第二种 `securityScheme`：

#### 1. 管理面（`appTasksContract`，标签 `app-tasks`，全部 `route("admin", ...)`，`x-auth: "admin"` + `cookieSession`）

| 方法与路径 | `operationId` | 参数 / 请求体（严格 Zod） | 成功响应 | 声明错误状态 |
|---|---|---|---|---|
| `GET /api/v1/app-tasks/tokens` | `listAppTaskTokens` | Query: `listAppTaskTokensQuery`（`{ projectId?: uuid }`） | `200` `{ tokens: AppTaskToken[] }` | `400, 401, 403, 500` |
| `POST /api/v1/app-tasks/tokens` | `createAppTaskToken` | Body: `createAppTaskTokenRequest` | `201` `{ token: AppTaskToken, secret: string }` | `400, 401, 403, 404, 409, 500` |
| `PATCH /api/v1/app-tasks/tokens/{tokenId}` | `updateAppTaskToken` | Params: `tokenIdParam` + Body: `updateAppTaskTokenRequest` | `200` `{ token: AppTaskToken }` | `400, 401, 403, 404, 409, 500` |
| `POST /api/v1/app-tasks/tokens/{tokenId}/rotate` | `rotateAppTaskToken` | Params: `tokenIdParam`（无请求体） | `200` `{ token: AppTaskToken, secret: string }` | `400, 401, 403, 404, 500` |
| `DELETE /api/v1/app-tasks/tokens/{tokenId}` | `revokeAppTaskToken` | Params: `tokenIdParam` | `200` `{ ok: true }` | `400, 401, 403, 404, 500` |

#### 2. 应用投递面（`appTasksSubmitContract`，标签 `app-tasks-submit`，`route("public", ...)`，`x-auth: "public"`，无 `cookieSession`）

| 方法与路径 | `operationId` | 请求体（严格 Zod） | 成功响应 | 声明错误状态 |
|---|---|---|---|---|
| `POST /api/v1/app-tasks` | `submitAppTask` | Body: `enqueueTaskRequest`（直接复用 `@nexus/queue`） | `201` `submitAppTaskResponse`（新建，`deduplicated: false`）<br>`200` `submitAppTaskResponse`（判重命中，`deduplicated: true`） | `400, 401, 403, 413, 422, 429, 500` |

*(注：`POST /api/v1/app-tasks` 位于 `/api/v1/*` 的 `originGuard` 之后，浏览器携带异源 `Origin` 会被拦截回 `403 csrf_origin_mismatch`，不带 `Origin` 的服务端/脚本调用直接放行，故声明 `403`，与 `design-p5-ai-gateway.md` 4 条 POST 中继路由口径完全一致。`packages/http-kit/src/responses.ts` 已包含 `413` 与 `429` 中文描述，无需改动基础包。)*

### 严格 Zod 形状（`modules/app-tasks/schemas.ts`）

```ts
import {
  enqueueInspectionSchema,
  enqueueTaskRequest,
  prioritySchema,
  taskStatusSchema,
} from "@nexus/queue";
import { z } from "zod";

export const TOKEN_NAME_MAX_CODEPOINTS = 64;
export const RATE_LIMIT_PER_MINUTE_MIN = 1;
export const RATE_LIMIT_PER_MINUTE_MAX = 1_000;
export const DAILY_LIMIT_MIN = 1;
export const DAILY_LIMIT_MAX = 10_000;
export const DEFAULT_RATE_LIMIT_PER_MINUTE = 10;
export const DEFAULT_DAILY_LIMIT = 100;

const uuid = z.uuid();
const datetime = z.iso.datetime();
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/** Unicode 码点计数（同 sessions/queue 口径）。 */
export function codepointLength(value: string): number {
  return [...value].length;
}

/** 令牌名称：无控制字符（含 \u0000），去首尾空白后 1..64 码点。 */
export const tokenNameSchema = z
  .string()
  .refine((v) => !CONTROL_CHAR_RE.test(v), "令牌名称不能含控制字符或空字符")
  .refine((v) => {
    const len = codepointLength(v.trim());
    return len >= 1 && len <= TOKEN_NAME_MAX_CODEPOINTS;
  }, `令牌名称要在 1 到 ${String(TOKEN_NAME_MAX_CODEPOINTS)} 个码点之间`);

const rateLimitPerMinuteSchema = z
  .number()
  .int()
  .min(RATE_LIMIT_PER_MINUTE_MIN)
  .max(RATE_LIMIT_PER_MINUTE_MAX)
  .nullable();

const dailyLimitSchema = z.number().int().min(DAILY_LIMIT_MIN).max(DAILY_LIMIT_MAX).nullable();

export const tokenIdParam = z.strictObject({ tokenId: uuid });
export const listAppTaskTokensQuery = z.strictObject({ projectId: uuid.optional() });

/** AppTaskToken 恰好 11 键（AT-05、AT-06），绝不含 secret 与 tokenHash。 */
export const appTaskTokenSchema = z.strictObject({
  id: uuid,
  projectId: uuid,
  name: z.string(),
  tokenPrefix: z.string(),
  rateLimitPerMinute: rateLimitPerMinuteSchema,
  dailyLimit: dailyLimitSchema,
  usedToday: z.number().int().min(0),
  lastUsedAt: datetime.nullable(),
  createdById: uuid.nullable(),
  createdAt: datetime,
  updatedAt: datetime,
});

export const createAppTaskTokenRequest = z.strictObject({
  projectId: uuid,
  name: tokenNameSchema,
  rateLimitPerMinute: rateLimitPerMinuteSchema.optional(),
  dailyLimit: dailyLimitSchema.optional(),
});

export const updateAppTaskTokenRequest = z
  .strictObject({
    name: tokenNameSchema.optional(),
    rateLimitPerMinute: rateLimitPerMinuteSchema.optional(),
    dailyLimit: dailyLimitSchema.optional(),
  })
  .refine((v) => Object.keys(v).length > 0, "至少提供一个要修改的字段");

export const listAppTaskTokensResponse = z.strictObject({
  tokens: z.array(appTaskTokenSchema),
});

export const singleAppTaskTokenResponse = z.strictObject({
  token: appTaskTokenSchema,
});

/** 仅签发 201 与轮换 200 返回：明文 secret 只出现这一次（AT-05、AT-07）。 */
export const issuedAppTaskTokenResponse = z.strictObject({
  token: appTaskTokenSchema,
  secret: z.string().min(1),
});

export const okResponse = z.strictObject({ ok: z.literal(true) });

/** 投递请求体严格复用队列 enqueueTaskRequest（含 text/dedupeKey 码点与 \u0000 校验、strictObject）。 */
export const submitAppTaskRequest = enqueueTaskRequest;

/** 最小 6 键投递回执：不回显 text/createdById/reason/sandboxId，防止 dedupeKey 碰撞泄密（AT-13）。 */
export const appTaskReceiptSchema = z.strictObject({
  id: uuid,
  projectId: uuid,
  status: taskStatusSchema,
  priority: prioritySchema,
  dedupeKey: z.string(),
  createdAt: datetime,
});

export const submitAppTaskResponse = z.strictObject({
  task: appTaskReceiptSchema,
  deduplicated: z.boolean(),
  inspection: enqueueInspectionSchema.optional(),
});
```

*(注：`toReceipt(row: TaskRow)` 直接经 `@nexus/queue` 出口导出的 `toTask(row)` 归一后再投影 6 个键，确保 `dedupeKey: row.dedupeKey ?? ""`（`TaskRow.dedupeKey` 为 `string | null`，对齐 `modules/queue/index.ts`）、`status`、`priority` 与 ISO 8601 `createdAt` 同源不漂移。)*

### 错误码清单（`modules/app-tasks/codes.ts`）

| 常量键 | 错误码值 | HTTP 状态 | `details` 形状 | 触发条件 |
|---|---|---|---|---|
| `tokenInvalid` | `app_tasks_token_invalid` | `401` | 无 | `Authorization: Bearer` 缺失、非 Bearer、含非 ASCII/控制字符、长度 > 128、库中无此哈希、已轮换或已吊销、或对应工程已级联删除 |
| `tokenNameTaken` | `app_tasks_token_name_taken` | `409` | 无 | 同一 `projectId` 下已存在不区分大小写的同名令牌 |
| `payloadTooLarge` | `app_tasks_payload_too_large` | `413` | `{ maxBytes }` | 投递请求体超过上限（缺省 `262144` 字节 = `256 KiB`） |
| `textBlocked` | `app_tasks_text_blocked` | `422` | `{ hits: Array<{ type, count }> }` | 队列安检检查件拦截了任务说明（`Q-09`） |
| `rateLimited` | `app_tasks_rate_limited` | `429` | `{ window: "minute" \| "day", limit, used, retryAfterSeconds }` | 命中单枚令牌每分钟限频或当日限额；同步设置响应头 `Retry-After: <retryAfterSeconds>` |

其余标准场景复用平台统一码：`invalid_request`（400）、`auth_required`（401）、`auth_forbidden`（403）、`csrf_origin_mismatch`（403）、`not_found`（404）、`internal_error`（500）。

## 表与迁移计划

迁移文件：`apps/api/drizzle/0027_app_tasks.sql`（当前 `main` 最新迁移为 `0026_ai_gateway.sql`，合入队列时按空位经 `pnpm --filter @nexus/api db:generate --name app_tasks` 顺延生成并跑 `migrate:check`）。

单表 `app_task_tokens` 同时承载凭据元数据与持久化固定窗口限频计数，**零后台清扫定时器、零进程内持久态、重启不丢额度**：

```ts
import { projects } from "@nexus/projects";
import { desc, sql } from "drizzle-orm";
import {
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
 * 托管应用任务投递令牌表（AT-05..AT-08、AT-14，设计 P4，2026-12-07）。
 * 零内部 import（架构闸 schema-depends-on-nothing-internal）。
 * project_id 对工程表建 ON DELETE CASCADE 外键：删除工程自动清理令牌、不阻塞工程删除（ADR 0006 决定 1/4）。
 * created_by_id 不建外键：签发过令牌的管理员账号删除不受阻。
 */
export const appTaskTokens = pgTable(
  "app_task_tokens",
  {
    id: uuid("id").primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** 64 位小写十六进制 SHA-256 散列，绝不存明文。 */
    tokenHash: text("token_hash").notNull().unique(),
    /** 明文前 14 位展示前缀（nx_task_ + 6 位随机字符）。 */
    tokenPrefix: text("token_prefix").notNull(),
    /** 每 UTC 分钟上限（1..1000），null 表示不限。 */
    rateLimitPerMinute: integer("rate_limit_per_minute"),
    /** 每 UTC 自然日新建入队上限（1..10000），null 表示不限。 */
    dailyLimit: integer("daily_limit"),
    /** 当前分钟窗口键 YYYY-MM-DDTHH:MM（UTC）；空串表示尚未使用。 */
    minuteWindow: text("minute_window").notNull().default(""),
    minuteCount: integer("minute_count").notNull().default(0),
    /** 当前自然日窗口键 YYYY-MM-DD（UTC）；空串表示尚未使用。 */
    dailyWindow: text("daily_window").notNull().default(""),
    dailyCount: integer("daily_count").notNull().default(0),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    createdById: uuid("created_by_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    // 同工程内令牌名称不区分大小写唯一（AT-05、AT-06）。
    uniqueIndex("app_task_tokens_project_name_lower_idx").on(
      table.projectId,
      sql`lower(${table.name})`,
    ),
    index("app_task_tokens_project_created_idx").on(table.projectId, desc(table.createdAt)),
    check(
      "app_task_tokens_rate_minute_check",
      sql`${table.rateLimitPerMinute} is null or (${table.rateLimitPerMinute} >= 1 and ${table.rateLimitPerMinute} <= 1000)`,
    ),
    check(
      "app_task_tokens_daily_limit_check",
      sql`${table.dailyLimit} is null or (${table.dailyLimit} >= 1 and ${table.dailyLimit} <= 10000)`,
    ),
    check("app_task_tokens_minute_count_check", sql`${table.minuteCount} >= 0`),
    check("app_task_tokens_daily_count_check", sql`${table.dailyCount} >= 0`),
  ],
);

export type AppTaskTokenRow = typeof appTaskTokens.$inferSelect;
export type NewAppTaskTokenRow = typeof appTaskTokens.$inferInsert;
```

**数据库错误翻译纪律（ADR 0006 决定 4）**：`createToken` 先以 `projectExists(projectId)` 给清晰 404，同时在 `INSERT` 捕获 `@nexus/db` 的 `isForeignKeyViolation(err)`（并发删工程时翻成 `404 not_found`）与 `isUniqueViolation(err)`（同工程并发撞名翻成 `409 app_tasks_token_name_taken`）；`updateToken` 改名同样沿 `cause` 链捕获 `isUniqueViolation(err)` 翻成 `409`。

## EventLog 事件设计（`modules/app-tasks/events.ts`）

- 所有事件 `source` 固定为 `"app-tasks"`（通过 `packages/contracts/src/events.ts` 的 `moduleName` 正则 `/^[a-z][a-z0-9-]*$/`）。
- 全部 5 个事件名均为三段小写，通过 `eventName` 正则 `/^[a-z][a-z0-9-]*\.[a-z][a-z-]*(?:\.[a-z][a-z-]*){0,2}$/`：

| 常量 | 事件名 | `subject` | 事务关系 | 严格 Payload Schema（`z.strictObject`） |
|---|---|---|---|---|
| `TOKEN_CREATED` | `app-tasks.token.created` | `tokenId` | 与 `INSERT app_task_tokens` 同事务 | `{ tokenId, projectId, name, tokenPrefix, rateLimitPerMinute, dailyLimit, actorId }` |
| `TOKEN_UPDATED` | `app-tasks.token.updated` | `tokenId` | 与 `UPDATE app_task_tokens` 同事务（无变化不发） | `{ tokenId, projectId, actorId, changes }`（`changes`: `{ name?: { from, to }, rateLimitPerMinute?: { from, to }, dailyLimit?: { from, to } }`，至少 1 项） |
| `TOKEN_ROTATED` | `app-tasks.token.rotated` | `tokenId` | 与轮换 `UPDATE` 同事务 | `{ tokenId, projectId, tokenPrefix, actorId }` |
| `TOKEN_REVOKED` | `app-tasks.token.revoked` | `tokenId` | 与 `DELETE app_task_tokens` 同事务 | `{ tokenId, projectId, name, tokenPrefix, actorId }` |
| `TASK_SUBMITTED` | `app-tasks.task.submitted` | `taskId` | 仅在 `enqueueInternal` 返回 `created` 后独立写入（见下文事务边界说明）；判重 200 与拦截 422 不发 | `{ taskId, projectId, tokenId, priority, dedupeKey, inspectionRedacted }` |

**跨模块不共享事务（铁律 7）的精确处理**：

- 4 类管理事件严格与 `app_task_tokens` 写操作共处同一事务，写库抛错回滚时事件零残留；
- 投递路径中，`modules/app-tasks` 绝不将自身 `tx` 传给 `queue.service.enqueueInternal`：`queue.enqueueInternal` 会在自己的事务内原子写入 `queue_tasks` 并发 `queue.task.enqueued`（携带 `source: "app-tasks-<tokenId>"` 与同一 `traceId`）。待其返回 `{ kind: "created", task, hits }` 后，`app-tasks` 再发 `app-tasks.task.submitted`（同一 `traceId`）；若该次二次审计落盘偶发异常，仅记 `log.error` 而不推翻已落库的 `201` 响应（因为任务和 `queue.task.enqueued` 均已持久落地）。

## 安全守卫、令牌格式、来源记法与两级限频

### 1. 令牌生成与恒时鉴权（`modules/app-tasks/tokens.ts`）

- **格式**：`APP_TASK_TOKEN_PREFIX = "nx_task_"`（8 字符）+ `randomBytes(32).toString("base64url")`（43 字符）= 51 字符；展示前缀 `tokenPrefix = token.slice(0, 14)`（含前缀与 6 位随机字符，避免展示时误撞）；存储 `tokenHash = createHash("sha256").update(token, "utf8").digest("hex")`（64 位小写 hex）。
- **语法预检与恒时比对**：提取 `Authorization` 头时，不区分大小写匹配 `Bearer ` 前缀；令牌须非空、纯可见 ASCII（`/^[\x21-\x7e]{1,128}$/`），拒收空串、空格、控制字符、Unicode 非 ASCII（防止异常字符在编解码或库查询层炸出 500）及超长串；命中哈希行后使用 `crypto.timingSafeEqual` 对 32 字节摘要执行恒时比对。
- **队列 `source` 记法**：`export const appTaskSource = (tokenId: string): string => \`app-tasks-${tokenId}\`;`。UUID 仅含小写 `[0-9a-f-]`，拼接结果严格满足 `modules/queue/schemas.ts` 的 `SOURCE_PATTERN = /^[a-z][a-z0-9-]*$/` 且不等于 `"api"`，**无需改动队列校验规则**，同时清晰标明托管应用来源与令牌编号、不含任何密钥或前缀。

### 2. `appTasksSubmitGuard` 与中间件顺序（`apps/api/src/app.ts`）

在 `apps/api/src/app.ts` 中，将 `deps.appTasksSubmitGuard` 挂在 `accessGuard` 之后、`jsonBodyGuard` 之前（与 `aiGatewayRelayGuard` 同层并列）：

```ts
if (deps.appTasksSubmitGuard !== undefined) {
  api.use(`${API_PREFIX}/app-tasks`, deps.appTasksSubmitGuard);
}
```

守卫执行三步：

1. **防御性路径/方法核对 + 先验 Bearer 令牌（零正文读取）**：仅当精确匹配 `POST /api/v1/app-tasks` 时介入（未知子路径已先被 `accessGuard` 回 404）；调用 `service.authenticateToken(c.req.header("authorization"))`，失败立回 `401 app_tasks_token_invalid`，**零读取请求体**（即使携有管理员 Cookie、回环头或畸形非 JSON 体，均先回 401）。
2. **保存单请求上下文**：将 `{ id, projectId, name }` 写入模块私有 `WeakMap<object, AuthenticatedAppTaskToken>`（以 Hono 单请求 `Context` 实例 `c` 为键，不受下方 `bodyLimit` 重建 `c.req.raw` 影响，且不向 `@nexus/http-kit` 耦合任何业务类型）。
3. **无损限体（`hono/body-limit`）**：上限取 `tuning.maxBodyBytes`（默认 `DEFAULT_MAX_BODY_BYTES = 256 * 1024`，即 `256 KiB`；足够容纳 20,000 码点 UTF-8 / JSON 转义正文 + 128 码点判重键并留 2× 余量）。超限回 `413 app_tasks_payload_too_large`（`details: { maxBytes }`）；未超限时由 `bodyLimit` 无损重放请求体供 `jsonBodyGuard` 与 Zod 校验使用。

### 3. 原子预占 + 判重/拦截退还的两级限频事务（`service.ts` + `repo.ts`）

进入 `service.submitTask(auth, input, traceId)` 后按以下顺序执行：

1. **事务 1（行锁校验与预占）**：在 `db.transaction` 内执行 `SELECT ... FROM app_task_tokens WHERE id = $1 FOR UPDATE`：
   - 行不存在（在守卫与处理函数之间被并发吊销或工程被删）→ 抛 `401 app_tasks_token_invalid`；
   - 按 `now = ctx.now()` 计算 `minuteKey = utcMinuteOf(now)`（`YYYY-MM-DDTHH:MM`）与 `dayKey = utcDayOf(now)`（`YYYY-MM-DD`）；
   - `minUsed = row.minuteWindow === minuteKey ? row.minuteCount : 0`；
   - `dayUsed = row.dailyWindow === dayKey ? row.dailyCount : 0`；
   - 若 `row.rateLimitPerMinute !== null && minUsed >= row.rateLimitPerMinute` → 抛 `429 app_tasks_rate_limited`（`window: "minute"`，`limit: row.rateLimitPerMinute`，`used: minUsed`，`retryAfterSeconds = secondsUntilNextUtcMinute(now)`）；
   - 若 `row.dailyLimit !== null && dayUsed >= row.dailyLimit` → 抛 `429 app_tasks_rate_limited`（`window: "day"`，`limit: row.dailyLimit`，`used: dayUsed`，`retryAfterSeconds = secondsUntilNextUtcDay(now)`）；
   - 否则在同一事务内更新：`minuteWindow = minuteKey`、`minuteCount = minUsed + 1`、`dailyWindow = dayKey`、`dailyCount = dayUsed + 1`、`lastUsedAt = now`。
2. **直调队列（事务外，守住铁律 7）**：
   ```ts
   const enqueued = await ctx.deps.queue.enqueueInternal({
     projectId: auth.projectId,
     text: input.text,
     priority: input.priority ?? "low",
     source: appTaskSource(auth.id),
     ...(input.dedupeKey === undefined ? {} : { dedupeKey: input.dedupeKey }),
     traceId,
   });
   ```
3. **分支收尾与日配额退还**：
   - `enqueued.kind === "created"`：发出 `app-tasks.task.submitted`（失败记日志不推翻 201），返回 `{ status: 201, body: { task: toReceipt(enqueued.task), deduplicated: false, ...(enqueued.hits.length > 0 ? { inspection: { hits: enqueued.hits } } : {}) } }`；
   - `enqueued.kind === "existing"`：调用 `repo.refundDailyCount(db, auth.id, dayKey)`（`WHERE id = $1 AND daily_window = $2`，`daily_count = GREATEST(0, daily_count - 1)`，退还日额度但保留分钟计数防重试风暴），不发新事件，返回 `{ status: 200, body: { task: toReceipt(enqueued.task), deduplicated: true } }`；
   - `enqueued.kind === "blocked"`：退还日额度（保留分钟计数），回 `422 app_tasks_text_blocked`（`details: { hits: enqueued.hits }`）；
   - `enqueued.kind === "invalid"`：退还日额度，记错误日志，回 `400 invalid_request`；
   - 意外异常：尽力退还日额度（吞掉退还失败仅记日志），将原异常抛出回 `500`。

### 4. 边缘反向代理兼容性

[`infra/nginx/edge.conf.example`](../../../infra/nginx/edge.conf.example) 既有的 `location /api/` 块已配置 `proxy_http_version 1.1`、保留请求头（含 `Authorization`）且 `client_max_body_size 24m`（远高于 256 KiB），`POST /api/v1/app-tasks` 开箱即用，无需新增专用 `location` 块。

## `NEXUS_FACE_MODE` 边界与组合根接线（`apps/api`）

| `NEXUS_FACE_MODE` | 后端队列与派发器 | `app-tasks` 路由（5 管理 + 1 投递）与 `appTasksSubmitGuard` | 前端工程详情页管理面板 |
|---|---|---|---|
| `all`（缺省，单机全量） | 运行 | **完整挂载**，直通本地 `queue.service.enqueueInternal` | 管理员可见、普通用户隐藏零请求 |
| `dev`（独立开发面） | 运行 | **完整挂载**，接受来自生产主机托管应用的 HTTPS Bearer 投递 | 管理员可见、普通用户隐藏零请求 |
| `prod`（纯生产面隔离，`PA-24`） | 停用、未挂载 | **完全不挂载**（路由与守卫均不挂），所有 `/api/v1/app-tasks*` 请求由 `accessGuard` 回 `404 not_found` | 工程详情路由本就不在 `prod` 侧栏；防御性判断 `faceMode !== "prod"` |

**组合根精确改动点（严格守住 `compose.ts` ≤ 400 行）**：

1. **新建 `apps/api/src/app-tasks-module.ts`**（参照 `apps/api/src/feedback-module.ts` 与 `ai-gateway-module.ts`）：
   - 导出 `AppTasksOptions`（测试缝：`repo?`、`enqueueInternal?`、`projectExists?`、`tuning?`）与 `wireAppTasks(input, parts)`；
   - 定义 `disabledAppTasksQueuePort`（在 `isProdFace` 时注入防误用，同 `feedback-module.ts` 的 `disabledQueuePort`）；
   - 正常模式下将 `projectExists: (id) => parts.projects.service.slugOf(id).then((slug) => slug !== undefined)` 与 `queue: { enqueueInternal: ... }` 传入 `createAppTasksModule`。
2. **`apps/api/src/compose-types.ts`**：增加 `AppTasksOptions` 转出、`ComposeInput.appTasks?: AppTasksOptions` 与 `Composed.appTasks: AppTasksModule`。
3. **`apps/api/src/compose.ts`**（当前 377 行，新增约 8 行 → ~385 行 ≤ 400）：在 `queue` 创建之后调用 `wireAppTasks(input, { queue: isProdFace ? undefined : queue, projects, eventLog })`，将 `appTasks` 加入 `mods` 与返回值。无需在启动或 `shutdown.ts` 中登记（本模块零后台定时器、零常驻连接）。
4. **`apps/api/src/compose-bindings.ts`**（当前 101 行，新增约 6 行 → ~107 行）：将 `{ name: appTasksContract.name, bindings: mods.appTasks.bindings }` 放入 `...(isProdFace ? [] : [ ... ])` 数组（与 `queue` 同块），并将 `...(isProdFace ? {} : { appTasksSubmitGuard: mods.appTasks.submitGuard })` 传给 `createApp`。
5. **`apps/api/src/app.ts`**（当前 138 行，新增约 5 行 → ~143 行）：`AppDeps` 增加可选 `appTasksSubmitGuard?: MiddlewareHandler<AppEnv> | undefined`；在 `aiGatewayRelayGuard` 下方、`jsonGuard` 循环之前注册 `api.use(\`${API_PREFIX}/app-tasks\`, deps.appTasksSubmitGuard)`。
6. **`apps/api/src/contract-sources.ts`**：加入 `appTasksContract` 与 `appTasksSubmitContract`（`pnpm contracts` 重新生成 `packages/api-client/{openapi.json,src/schema.d.ts}`）。
7. **`apps/api/src/testing/{boot-options,kit}.ts`**：透传可选 `appTasks?: AppTasksOptions` 供集成测试换桩或收窄 `maxBodyBytes`。

## 前端管理入口设计（ADR 0004）

- **挂载位置（单一入口、零重复）**：嵌入工程详情页 `apps/web/src/routes/projects/$projectId.tsx`（当前 340 行，仅增 ~4 行保持 ≤ 400 行），位于 `<ClonePanel />` 之后、`<DeleteProjectPanel />` 之前。
  - **为何落在工程详情页而非 `/prod` 主体**：每枚令牌强绑定单一 `projectId`，且 `app-tasks` 仅在包含开发面队列的 `all`/`dev` 模式下挂载，与 `/projects/$projectId` 的作用域和部署面生命周期 1:1 对齐；在纯 `prod` 隔离模式下无开发队列，避免在 `/prod` 画出一块永远 404 的入口。
  - **权限与零 403 纪律**：仅当 `me.data?.isAdmin === true && faceMode !== "prod"` 时挂载 `<AppTasksTokensPanel projectId={project.id} />`；普通用户与非管理员工程创建者完全不渲染该面板，**不发任何** `/api/v1/app-tasks/tokens` 请求。
- **视觉与交互细则（遵循 [ADR 0004](../../adr/0004-视觉语言.md)）**：
  - 全部样式只用语义类（`text-ui`、`text-caption`、`text-ink-2`、`text-ink-3`、`border`、`fill`、`rounded-control`、`font-mono tabular-nums`），零硬编码色值与像素；全部控件取自 `@nexus/ui-kit`（`Panel`、`Button`、`ConfirmButton`、`CopyButton`、`Dialog`、`InlineCode`、`ItemList`、`Notice`、`StatusBadge`、`TextInput`），零浏览器原生 `alert`/`confirm`/`prompt`。
  - **一次性明文提示卡**：签发或轮换成功后，在面板顶部渲染 `Notice`（`tone="success"`，严格复用 `@nexus/ui-kit` 既有的 `"info" | "error" | "success"` 三档，不改动 `ui-kit`，亦对齐既有访问令牌一次性密文卡的成功提示语义；醒目标注「明文仅显示这一次，关闭或刷新后无法再次查看」），以等宽字（`whitespace-normal break-all`）展示 `secret` 并配 `CopyButton` 与「我已保存，收起」按钮；`secret` 仅存在组件 `useState` 中，**绝不写入** React Query 缓存、`localStorage` 或 `sessionStorage`。
  - **令牌清单行**：使用 `ItemList` 展示该工程下的令牌（按 `GET /api/v1/app-tasks/tokens?projectId={projectId}`）：
    - 名称、`InlineCode` 展示 `tokenPrefix`（附 `…` 掩码）、限频摘要（如「10 次/分 · 今日 3/100」或「不限」）、最近使用时间（`formatLocalTime(token.lastUsedAt)`，未用显示「尚未使用」）；
    - 操作区：「编辑」（打开 `Dialog` 修改名称与分钟/日限频，空输入表示不限）、「轮换」（`ConfirmButton`，两步确认、8 秒自动复原）、「吊销」（`ConfirmButton` 危险态，两步确认、8 秒自动复原）；窄屏（<768px）自动折行堆叠，零横向溢出。
  - **签发与接入示例**：面板头右侧提供主按钮「签发令牌」（打开 `Dialog` 填名称与可选限频）；底部附可折叠/精简的接入说明与 `CopyButton`，展示 `POST <window.location.origin>/api/v1/app-tasks`、`Authorization: Bearer <你的令牌>` 与最小 JSON 示例 `{ "text": "…", "priority": "low", "dedupeKey": "…" }`。
  - **错误常显**：拉取失败、签发/编辑/轮换/吊销失败（含 409 重名、400 校验错）均在对应卡片或对话框内以 `Notice`（`tone="error"`，带 `requestId`）常显；`app_tasks_*` 专属错误码的中文说明收敛在 `apps/web/src/lib/app-tasks.ts`（在调用 `explainFailure` 之上补充映射，不改动 `apps/web/src/lib/failure.ts`）。
- **前端文件拆分**：
  - `apps/web/src/lib/app-tasks.ts`（查询键、限频格式化、`app_tasks_*` 错误码中文翻译、纯函数校验与状态更新辅助）
  - `apps/web/src/components/app-tasks/app-tasks-tokens-panel.tsx`（面板容器、一次性明文卡、接入示例）
  - `apps/web/src/components/app-tasks/token-row.tsx`（单行展示与 `ConfirmButton` 两步轮换/吊销）
  - `apps/web/src/components/app-tasks/token-form-dialog.tsx`（签发/编辑共用严格表单 `Dialog`）
  - `apps/web/src/routes/projects/$projectId.tsx`（仅挂载管理员 `AppTasksTokensPanel`）

## Wave 3 实现任务拆分与验收矩阵

| 任务卡 | 严格 `scope`（互不相交） | 依赖 |
|---|---|---|
| **W3-P4-BE**（后端） | `modules/app-tasks/**`、`modules/queue/service.ts`（仅加可选 `traceId` 字段 1 行）、`modules/queue/index.ts`（仅增转出 `enqueueInspectionSchema` 1 行）、`apps/api/package.json`（新增 `@nexus/app-tasks` 依赖）、`apps/api/drizzle/*_app_tasks.sql`、`apps/api/drizzle/meta/**`、`apps/api/src/{app-tasks-module,app,compose,compose-types,compose-bindings,contract-sources}.ts`、`apps/api/src/testing/{boot-options,kit}.ts`、`apps/api/src/app-tasks-*.test.ts`、`apps/api/src/prod-auth-isolation.integration.test.ts`（补 2 条 `prod` 404 断言）、`packages/api-client/**`、`pnpm-lock.yaml` | 本规格与设计审查通过 |
| **W3-P4-FE**（前端） | `apps/web/src/lib/app-tasks*.ts`、`apps/web/src/components/app-tasks/**`、`apps/web/src/routes/projects/$projectId.tsx`（仅挂载面板）、`apps/web/e2e/app-tasks.spec.ts` | `W3-P4-BE` 契约合入 `main` |

### 规格条款验收矩阵（`AT-01`–`AT-18`）

| 条款 | 单元测试 | 集成测试（PGlite + 真路由） | 契约测试（OpenAPI 3.1） | 端到端（Playwright） |
|---|---|---|---|---|
| AT-01 | — | — | 5 条 `admin`（`cookieSession`）+ 1 条 `public`（无 `security`）；全文档仅 `cookieSession`；既有 `queue`/`identity`/`prod-auth` 契约测试零回归 | — |
| AT-02 | `tokenNameSchema` / 控制字符与码点表驱动 | 未知键（含 `projectId`/`source`/`secret`）、`\u0000`、越界限频均 400 且零写库/零事件 | 所有请求体 `additionalProperties: false` | — |
| AT-03 | — | `POST /api/ai/demo/message`、`GET /api/v1/app-tasks`、未知子路径全 404；`DATA_DIR` 零信箱文件 | — | — |
| AT-04 | `appTaskSource` 不含密钥/前缀 | 哨兵路径与真实 `secret` 跑通全流程：扫描读响应、事件表、队列行、日志缓冲零命中 | 读/更新/投递回执 Schema 扫描无 `secret`/`tokenHash`/`path` | — |
| AT-05..08 | `issueAppTaskToken` 格式/熵/前缀、`tokenChangesOf` | 签发 201 一次性明文、404 不存在工程、409 同工程撞名（大小写无关）、不同工程允许同名；局部更新原值不发事件；轮换旧密文立 401 且计数不重置；吊销立 401 历史任务犹在；删工程外键级联清令牌且不阻删 | `AppTaskToken` 11 键、`IssuedAppTaskToken` 2 键 | — |
| AT-09 | — | 未登录 401、普通用户/同工程组成员 403、伪造回环与身份头仍 401 | — | 普通用户打开工程详情零请求 |
| AT-10..11 | `extractBearerToken`（Unicode/空/超长/Basic）、`constantTimeHashEquals` | 仅带管理员 Cookie 回 401；无有效令牌 + 非 JSON 正文先回 401；`Content-Length` 与分块流超限回 413；合法大 JSON 201；异源 `Origin` 403 | 投递路由含 400/401/403/413/422/429/500 | — |
| AT-12..13 | — | 默认 `priority=low`、`source="app-tasks-<tokenId>"`、`createdById=null`；安检拦截 422 / 脱敏 201 带 `inspection`；同 `dedupeKey` 首次 201 二次 200（`deduplicated: true`），取消后再投 201；与人工任务撞键不泄露 `text`/`createdById` | `AppTaskReceipt` 恰好 6 键（无 `text`/`createdById`/`sandboxId`） | 投递后在工程队列页见新任务与来源 |
| AT-14 | UTC 分钟/日窗口与 `Retry-After` 计算 | 分钟限频 429 + `Retry-After` + 拨表 61 秒恢复；日限额对判重/拦截退还、超限 429 + 拨过 UTC 零点恢复；重启应用计数保留 | — | — |
| AT-15 | — | `faceMode="all"`/`"dev"` 全通；`faceMode="prod"` 全 6 条路由（含有效/无效 Bearer）均 404 | — | — |
| AT-16 | — | `pnpm run arch` 0 违规、0 循环；文件行数核验（单文件 ≤ 400，`service.ts` ≤ 300） | — | — |
| AT-17 | 5 事件名过 `eventName`、payload 严检拒多键 | 5 类事件类型/`source`/`subject`/`traceId` 全断言；仓储抛错回滚无孤儿事件；`task.submitted` 与 `queue.task.enqueued` 共用 `traceId` | — | — |
| AT-18 | `apps/web/src/lib/app-tasks.test.ts` 纯函数单测 | — | — | 管理员在 `/projects/$projectId` 签发→复制明文→实弹投递→队列页核验→两步确认轮换与吊销；普通用户无入口且零请求；430px 窄屏无横向溢出、零原生弹窗 |
