# 设计 D3：多工程批量派单（`modules/batch-dispatch`）

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-07 |
| 状态 | 定稿候选，待审查（供 Phase 2A `D3-BE` 与 `D3-FE` 依序开工） |
| 对应的规格 | [规格：多工程批量派单](../../spec/batch-dispatch.md)（`BD-01` 至 `BD-13`），覆盖 `docs/parity/routes.csv` 已定进内核的 `R003`（`POST /api/agents/broadcast`），对接 `modules/queue` 的 `enqueueInternal` 与 `/dev` 工作台 `BatchDispatchSlot` |
| 读者 | `D3-BE` 后端实现代理、`D3-FE` 前端实现代理、独立审查代理、编排者 |
| 跟着 | [proposal.md](proposal.md)、[design-d1-dev-page.md](design-d1-dev-page.md)、[`docs/changes/2026-12-06-prod-face/design-p4-app-tasks.md`](../2026-12-06-prod-face/design-p4-app-tasks.md)、[`docs/charter.md`](../../charter.md)、[ADR 0002](../../adr/0002-模块解剖与契约管线.md)、[ADR 0004](../../adr/0004-视觉语言.md)、[ADR 0006](../../adr/0006-模块之间的三种关系.md)、[`modules/queue/module.md`](../../../modules/queue/module.md) |

行为要求以 [`docs/spec/batch-dispatch.md`](../../spec/batch-dispatch.md) 为准。本文定义 `modules/batch-dispatch` 在当前 `main`（`42456ee`）上的精确代码落点：为什么独立成零表模块而不改 `modules/queue`、文件拆分、OpenAPI 3.1 路由与严格 Zod v4 形状、逐工程独立派单与安检分流逻辑、EventLog 事件、组合根接线与 `NEXUS_FACE_MODE` 边界、`/dev` 联动对话框设计（ADR 0004），以及实现任务卡与验收矩阵。

## 目标与非目标

- **目标**：
  1. 新建独立零表轻量模块 `modules/batch-dispatch`（0 张数据库表、0 条迁移、0 新增环境变量、1 条 `user` OpenAPI 路由 `POST /api/v1/batch-dispatch`、2 类 `EventLog` 事件）；
  2. 直接复接 `@nexus/queue` 既有出口（`enqueueTaskRequest`、`enqueueInspectionSchema`、`prioritySchema`、`taskStatusSchema`、`toTask` 与 `queue.service.enqueueInternal`）——**`modules/queue` 与 `apps/api/src/queue-contract.test.ts` 一字不改**（`EnqueueInternalInput` 已在 `main` `42456ee` 具备 `createdById` 与 `traceId`，`source: "batch-dispatch"` 天然通过 `SOURCE_PATTERN` 且不等于 `"api"`）；
  3. 保证每工程独立可见性判定、独立入队事务与部分失败逐项回报，兼顾全量安检拦截返回 `422` 与部分拦截/脱敏精确回报；
  4. 通过替换 `/dev` 的 `BatchDispatchSlot` 交付与工作台联动的多工程批量派单对话框（与 `D2-FE` 零文件重叠）。
- **非目标**：不保留 `POST /api/agents/broadcast`；不做直进 AI 会话 / tmux 广播或经理知情消息；不建新表或新迁移（避免与 `D2-BE` 迁移号碰撞）；不触碰 `apps/api/src/config.ts`、`apps/api/src/app.ts`、`apps/api/src/main.ts`、`apps/api/src/shutdown.ts` 与 `apps/web/src/lib/failure.ts`。

## 模块落位裁决与依赖方向

### 为什么新建零表 `modules/batch-dispatch` 而不并入 `modules/queue`

对照当前 `main`（`42456ee`）实测代码，选择独立新建 **`modules/batch-dispatch`** 带来四项直接收益（与 P4 `modules/app-tasks` 一脉相承）：

1. **零改动 `modules/queue` 与既有契约测试**：`modules/queue/service.ts`（191/300 行）已提供完整的 `enqueueInternal(input: EnqueueInternalInput)`（包含 `projectId`、`text`、`priority`、`source`、`dedupeKey`、`createdById`、`traceId`），`modules/queue/index.ts`（232/400 行）已导出 `enqueueTaskRequest`、`enqueueInspectionSchema`、`prioritySchema`、`taskStatusSchema`、`toTask`、`TASK_TEXT_MAX_CODEPOINTS`、`DEDUPE_MAX_CODEPOINTS`。独立建模块后 `modules/queue` 与 `queue-contract.test.ts` 一行不动，零回归风险。
2. **零数据库迁移与零冲突**：唯一任务事实源是 `queue_tasks`（含按 `(project_id, dedupe_key)` 的部分唯一索引），审计事实源是 `event_log`。零表设计既遵守任务书 P6（不造重复事实源），也让 `D3-BE` 与 `D2-BE`（新增 `0028_preview_relay.sql`）并行开发时在数据库迁移维度完全解耦。
3. **不触碰已贴 400 行上限的共享文件**：无新环境变量故不碰 `apps/api/src/config.ts`（392/400 行）；无自定义 HTTP 中间件故不碰 `apps/api/src/app.ts`；无后台定时器/长连接故不碰 `apps/api/src/main.ts` 与 `apps/api/src/shutdown.ts`；前端专属错误码翻译收敛在 `apps/web/src/lib/batch-dispatch.ts`，不碰 `apps/web/src/lib/failure.ts`（385/400 行）。
4. **单向依赖无环（`pnpm run arch` 0 违规）**：

```
开发者浏览器 ──Cookie──▶ originGuard ──▶ accessGuard(user) ──▶ jsonBodyGuard ──▶ POST /api/v1/batch-dispatch
                                                                                          │
                                                                                          ▼
                                                                             modules/batch-dispatch
                                                                           (for projectId of projectIds)
                                                                            ├─ canSeeProject(caller, id) [组合根回调]
                                                                            ├─ queue.enqueueInternal({   [@nexus/queue 出口]
                                                                            │    projectId, text,
                                                                            │    priority: input.priority ?? "low",
                                                                            │    source: "batch-dispatch",
                                                                            │    dedupeKey, createdById: caller.id, traceId
                                                                            │  }) → 安检 + 判重 + 独立事务 + 唤醒派发器
                                                                            └─ EventLog (source: "batch-dispatch", 2 类事件)
```

| 层 | 允许依赖 | 明确不依赖 |
|---|---|---|
| `modules/batch-dispatch` | `@nexus/queue`（仅 `index.ts` 出口的 Zod 形状、`toTask` 与 `QueueService` 类型）、`@nexus/event-log`、`@nexus/http-kit`、`@nexus/contracts`、`hono`、`@hono/zod-openapi`、`zod`、`node:crypto` | `@nexus/projects`（可见性回调 `canSeeProject` 由组合根注入）、`@nexus/sessions`、`@nexus/db`（零 SQL、零表）、`drizzle-orm`、任何他模块内部文件 |
| `modules/queue` / `modules/projects` | 保持原依赖与代码零改动 | 绝不 import `@nexus/batch-dispatch` |
| `apps/api` | `@nexus/batch-dispatch`（仅 `index.ts` 出口） | 不伸入模块内部文件 |
| `apps/web` | `@nexus/api-client`、`@nexus/contracts`、`@nexus/ui-kit` | 绝不 import 任何 `modules/*` |

### 文件拆分计划（单文件 ≤ 400 行，`service.ts` ≤ 300 行）

全部位于 `modules/batch-dispatch/`（起步命令：`pnpm new:module batch-dispatch --title "多工程通用批量派单与逐项回报"`；建完删去空模板 `schema.ts`/`repo.ts`，因本模块零 SQL、零表）：

| 文件 | 职责 | 预计行数 |
|---|---|---:|
| `index.ts` | 唯一出口：`createBatchDispatchModule(deps)`、1 条路由绑定、错误码翻译、转出契约/事件/类型/常量 | ~110 |
| `routes.ts` | `POST /api/v1/batch-dispatch` 纯数据声明（仅依赖 `@nexus/http-kit`、`schemas.ts`，铁律 5） | ~55 |
| `schemas.ts` | 严格 Zod v4 形状：`BATCH_MAX_PROJECTS = 20`、`batchDispatchRequest`、`batchTaskSummarySchema`（7 键）、`batchDispatchItemSchema`、`batchDispatchSummarySchema`、`batchDispatchResponse` | ~130 |
| `codes.ts` | 模块错误码 `batch_dispatch_text_blocked` 与人话常量 | ~25 |
| `events.ts` | 2 个事件名常量、严格 payload Zod Schema 与 `parseEventPayload` | ~75 |
| `shared.ts` | `BatchDispatchDeps`、`BatchDispatchQueuePort`、`BatchDispatchTuning`、`DEFAULT_TUNING`、`Caller`、`toBatchTaskSummary`、`mergeBlockedHits`、`summarizeResults` | ~115 |
| `service.ts` | 用例门面（严格 ≤ 180 行）：`dispatch(caller, input, traceId)`（逐工程可见性校验 + 独立 `enqueueInternal` + 异常隔离 + 422/200 分流 + 审计事件） | ~160 |
| `*.test.ts` | 单元测试：`schemas.test.ts`、`events.test.ts`、`shared.test.ts` | 按文件 ≤ 180 |
| `module.md` | 模块卡（职责、公开出口、事件、调参、不做什么） | ~80 |

## OpenAPI 3.1 契约与严格 Zod v4 形状

### 路由表（`batchDispatchContract`，标签 `batch-dispatch`，`cookieSession`）

| 方法与路径 | `operationId` | 访问级别 | 请求体（严格 Zod） | 成功响应 | 声明错误状态 |
|---|---|---|---|---|---|
| `POST /api/v1/batch-dispatch` | `createBatchDispatch` | `user`（`x-auth: "user"` + `cookieSession`） | `batchDispatchRequest`（`required: true`） | `200` `batchDispatchResponse` | `400, 401, 422, 500` |

### 严格 Zod 形状（`modules/batch-dispatch/schemas.ts`）

```ts
import {
  enqueueInspectionSchema,
  enqueueTaskRequest,
  prioritySchema,
  taskStatusSchema,
} from "@nexus/queue";
import { z } from "zod";

export const BATCH_MAX_PROJECTS = 20;
export const BATCH_DISPATCH_SOURCE = "batch-dispatch";

const uuid = z.uuid();
const datetime = z.iso.datetime();

/**
 * 批量派单请求体（严格对象，BD-02）：
 * - projectIds：1..20 个不重复 UUID；
 * - text / dedupeKey 直接复用 @nexus/queue 的码点与 U+0000 校验（单一事实源）；
 * - priority 省略时用例层默认取 "low"（Q-11 裁决 6）。
 */
export const batchDispatchRequest = z.strictObject({
  projectIds: z
    .array(uuid)
    .min(1, "至少选择一个目标工程")
    .max(BATCH_MAX_PROJECTS, `单次最多同时派发 ${String(BATCH_MAX_PROJECTS)} 个工程`)
    .refine((ids) => new Set(ids).size === ids.length, "目标工程编号不能重复"),
  text: enqueueTaskRequest.shape.text,
  priority: prioritySchema.optional(),
  dedupeKey: enqueueTaskRequest.shape.dedupeKey,
});

/** 7 键紧凑任务回执：避免在 20 条结果中重复回显最长 20,000 码点的 text 正文（BD-04）。 */
export const batchTaskSummarySchema = z.strictObject({
  id: uuid,
  projectId: uuid,
  status: taskStatusSchema,
  priority: prioritySchema,
  source: z.string(),
  dedupeKey: z.string(),
  createdAt: datetime,
});

const inspectionHitSchema = z.strictObject({
  type: z.string().min(1),
  count: z.number().int().min(1),
});

export const batchDispatchItemSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    projectId: uuid,
    outcome: z.literal("created"),
    task: batchTaskSummarySchema,
    inspection: enqueueInspectionSchema.optional(),
  }),
  z.strictObject({
    projectId: uuid,
    outcome: z.literal("deduplicated"),
    task: batchTaskSummarySchema,
  }),
  z.strictObject({
    projectId: uuid,
    outcome: z.literal("not_found"),
    code: z.literal("not_found"),
    message: z.string().min(1),
  }),
  z.strictObject({
    projectId: uuid,
    outcome: z.literal("blocked"),
    code: z.literal("batch_dispatch_text_blocked"),
    message: z.string().min(1),
    hits: z.array(inspectionHitSchema),
  }),
  z.strictObject({
    projectId: uuid,
    outcome: z.literal("failed"),
    code: z.enum(["invalid_request", "internal_error"]),
    message: z.string().min(1),
  }),
]);

export const batchDispatchSummarySchema = z.strictObject({
  requested: z.number().int().min(1),
  created: z.number().int().min(0),
  deduplicated: z.number().int().min(0),
  blocked: z.number().int().min(0),
  notFound: z.number().int().min(0),
  failed: z.number().int().min(0),
});

export const batchDispatchResponse = z.strictObject({
  batchId: uuid,
  priority: prioritySchema,
  dedupeKey: z.string(),
  summary: batchDispatchSummarySchema,
  results: z.array(batchDispatchItemSchema),
});
```

*(注：`toBatchTaskSummary(row: TaskRow)` 经 `@nexus/queue` 出口 `toTask(row)` 归一后再投影 7 个键，确保 `dedupeKey: row.dedupeKey ?? ""`、`status`、`priority` 与 ISO 8601 `createdAt` 同源不漂移。若构造调参 `tuning.maxProjects` 设为小于 `BATCH_MAX_PROJECTS` 的正整数，用例入口同步校验 `input.projectIds.length > tuning.maxProjects` 回 400 `invalid_request` 以便集成测试低成本验收上限行为。)*

## 逐工程派单算法、安检分流与事务边界（`service.ts`）

```ts
// 伪代码精确主流程（保持 service.ts ≤ 180 行）：
// 1. 生成 batchId = randomUUID()，priority = input.priority ?? "low"，dedupeKey = input.dedupeKey ?? ""；
// 2. 按输入顺序遍历 projectId（不跨工程开事务，守住铁律 7）：
//    a. const visible = await canSeeProject(caller, projectId);
//       if (!visible) → push { projectId, outcome: "not_found", code: "not_found", message: "没有这个工程" }; continue;
//    b. try {
//         const res = await queue.enqueueInternal({
//           projectId,
//           text: input.text,
//           priority,
//           source: BATCH_DISPATCH_SOURCE,
//           ...(input.dedupeKey === undefined ? {} : { dedupeKey: input.dedupeKey }),
//           createdById: caller.id,
//           traceId,
//         });
//         - created → push { projectId, outcome: "created", task: toBatchTaskSummary(res.task), ...(res.hits.length > 0 ? { inspection: { hits: res.hits } } : {}) }
//         - existing → push { projectId, outcome: "deduplicated", task: toBatchTaskSummary(res.task) }
//         - blocked → push { projectId, outcome: "blocked", code: "batch_dispatch_text_blocked", message: BLOCKED_MESSAGE, hits: res.hits }
//         - invalid → push { projectId, outcome: "failed", code: "invalid_request", message: "任务参数不合法" }
//       } catch (err) {
//         log.error({ requestId: traceId, batchId, projectId, err }, "批量派单单工程入队异常");
//         push { projectId, outcome: "failed", code: "internal_error", message: "该工程入队失败，请稍后重试或带请求号联系管理员" };
//       }
// 3. 汇总 summary = summarizeResults(results)；
// 4. 安检全量拦截分流（BD-08）：
//    if (summary.blocked === summary.requested) {
//      // 取首个被拦截项的去重命中清单（同文本命中类型一致，mergeBlockedHits 汇总），不暴露其他工程信息
//      const hits = firstBlockedHits(results);
//      await emitSafe(BATCH_BLOCKED, batchId, { batchId, actorId: caller.id, priority, requestedCount: summary.requested, hits }, traceId);
//      return { kind: "blocked", hits }; // 路由回 422 batch_dispatch_text_blocked (details: { hits })
//    }
// 5. 发出 BATCH_SUBMITTED 审计事件（若事件落盘偶发抛错，仅记 log.error，绝不推翻已落库的各工程任务）；
// 6. 返回 { kind: "ok", response: { batchId, priority, dedupeKey, summary, results } } → 路由回 200。
```

**顺序执行 vs 并发 `Promise.all` 说明**：单批上限为 20，每条 `enqueueInternal` 为纯单行插入 + 事件（实测 < 10 ms，20 工程串行总计 < 150 ms 仍在写预算 200 ms 线内）；顺序执行既保证 `results` 顺序确定、避免同时抢占 20 条连接池槽位，也在 PGlite（单连接）和真 Postgres 下行为完全一致。

## EventLog 事件设计（`modules/batch-dispatch/events.ts`）

- `source` 固定为 `"batch-dispatch"`（通过 `moduleName` 正则 `/^[a-z][a-z0-9-]*$/`）；
- 2 个事件名均通过 `eventName` 正则 `/^[a-z][a-z0-9-]*\.[a-z][a-z-]*(?:\.[a-z][a-z-]*){0,2}$/`：

| 常量 | 事件名 | `subject` | 触发时机 | 严格 Payload Schema（`z.strictObject`） |
|---|---|---|---|---|
| `BATCH_SUBMITTED` | `batch-dispatch.batch.submitted` | `batchId` | 批量派单返回 `200` | `{ batchId, actorId, priority, dedupeKey, requestedCount, createdCount, deduplicatedCount, blockedCount, notFoundCount, failedCount, inspectionRedacted }` |
| `BATCH_BLOCKED` | `batch-dispatch.batch.blocked` | `batchId` | 全部目标工程安检拦截返回 `422` | `{ batchId, actorId, priority, requestedCount, hits }` |

## `NEXUS_FACE_MODE` 边界与组合根接线（`apps/api`）

| `NEXUS_FACE_MODE` | 后端 `POST /api/v1/batch-dispatch` | 前端 `/dev` `BatchDispatchSlot` |
|---|---|---|
| `all`（缺省） | **完整挂载**，直通本地 `queue.service.enqueueInternal` | 可见（对所有已登录用户，前提是可见 ≥1 个工程） |
| `dev`（独立开发面） | **完整挂载**，直通本地 `queue.service.enqueueInternal` | 可见 |
| `prod`（纯生产面隔离，`PA-24`） | **完全不挂载**，返回 `404 not_found` | `/dev` 本身已重定向 `/apps`，零挂载零请求 |

**组合根极简接线（零迁移、不碰 `config.ts`/`app.ts`/`main.ts`/`shutdown.ts`）**：

1. **新建 `apps/api/src/batch-dispatch-module.ts`**（参照 `apps/api/src/app-tasks-module.ts`）：导出 `BatchDispatchOptions`（测试缝：`enqueueInternal?`、`canSeeProject?`、`tuning?`）、`disabledBatchDispatchQueuePort` 与 `wireBatchDispatch(input, parts)`。
2. **`apps/api/src/compose-types.ts`**：新增 `BatchDispatchOptions`、`ComposeInput.batchDispatch?` 与 `Composed.batchDispatch`。
3. **`apps/api/src/compose.ts`**：在 `appTasks` 之后调用 `wireBatchDispatch(input, { queue: isProdFace ? undefined : queue, projects, eventLog })`（约 5 行，结合 D2 抽出的 `compose-boot.ts` 稳居 ≤ 370 行；若 D3 先于 D2 合入，386 + 5 = 391 ≤ 400 行同样安全过闸！）。
4. **`apps/api/src/compose-bindings.ts`**：将 `{ name: batchDispatchContract.name, bindings: mods.batchDispatch.bindings }` 加入 `...(isProdFace ? [] : [ ... ])` 数组。
5. **`apps/api/src/contract-sources.ts`**：加入 `batchDispatchContract`，执行 `pnpm contracts` 更新 `packages/api-client/**`。
6. **`apps/api/src/testing/{boot-options,kit}.ts`**：透传可选 `batchDispatch?: BatchDispatchOptions`。

## `/dev` 工作台联动批量派单界面设计（ADR 0004，`D3-FE`）

- **挂载位置（零冲突）**：仅替换 `apps/web/src/components/dev-workbench/batch-dispatch-slot.tsx`，在 `/dev` 页头动作区渲染次要按钮「批量派单」（`Send` 图标），点击打开 `<BatchDispatchDialog />`；**不修改 `dev.tsx` 主体、不修改 `app-sidebar.tsx`、不修改 `lib/failure.ts`**。
- **对话框交互与视觉细则（严格 `@nexus/ui-kit` + ADR 0004）**：
  - 容器：`<Dialog open onClose={...} title="批量派单" description="把同一条任务独立派发到多个可见工程的任务队列">`；窄屏 `<768px` 自动贴边留白并支持内容区纵向滚动，零横向溢出。
  - **步骤一（编辑与选工程态）**：
    - 目标工程选择区：读取已有 `["projects", "list"]` 缓存，提供本地过滤 `TextInput`、快捷按钮「选中前 20 个可见」「清空」与状态提示 `已选 N / 20`；用语义化列表项渲染每工程（`ItemAvatar` + 显示名/短名 + 选中态按钮/切换，沿用 `apps/web/src/components/groups/pick-row.tsx` 的清晰单点加选/移出风格，零自定义硬编码色值）；打开对话框时自动预选 `defaultProjectId`（若有）；达 20 个上限时禁用继续添加并给出行内 `text-caption text-ink-3` 提示；
    - 表单区：`TextArea`（任务说明，实时显示码点与 20,000 上限校验）、`SelectInput`（优先级，缺省 `"low"`「低」，附 `hint`「批量派单默认低优先级，避免抢占单工程手动任务」）、`<details>` 折叠判重键 `TextInput`（1..128 码点，附 `hint`「各工程按此键独立判重，网络重试不重复入队」）；
    - 提交按钮：选中 1 个工程时普通 `<Button type="submit">派发到 1 个工程</Button>`；选中 ≥ 2 个工程时使用 `<ConfirmButton>` 两步确认（「派发到 N 个工程」→「确认派发到 N 个工程」，8 秒自动复原），提交在途用 `useRef` 单飞锁防连点；
    - 错误区：422 `batch_dispatch_text_blocked` 与其他失败均在对话框顶部以 `Notice tone="error"`（带 `requestId` + `inspectionHitsLine(hits)`）常显，原草稿保留不清空。
  - **步骤二（逐项结果回报态）**：
    - 顶部摘要 `Notice`（`created + deduplicated === requested` 且 `failed + blocked + notFound === 0` 时 `tone="success"`，否则 `tone="info"`），清晰列出「已入队 X · 已判重 Y · 安检拦截 Z · 无权/不存在 W · 失败 F」；
    - 下方 `ItemList` 按响应 `results` 原序逐行展示：工程名/短名、`StatusBadge`（`created`→`ok`「已入队」、`deduplicated`→`neutral`「已判重」、`blocked`→`fail`「安检拦截」、`not_found`→`fail`「无权或不存在」、`failed`→`fail`「入队失败」）、若脱敏则附「已脱敏 K 项」、成功项右侧附「查看队列」链接直达 `/projects/$projectId/queue`；
    - 底部提供「继续派发新一批」（清空结果回到编辑态）与「关闭」按钮；
    - 收到 `200` 后遍历所有 `created`/`deduplicated` 项调用 `queryClient.invalidateQueries({ queryKey: ["queue", "tasks", item.projectId] })`，让 `/dev` 聚焦队列卡即时刷新。
- **前端文件拆分**：
  - `apps/web/src/lib/batch-dispatch.ts`（契约类型推导、多选上限与表单校验、`explainBatchDispatchFailure` 在 `explainFailure` 之上补充 `batch_dispatch_text_blocked` 映射、摘要文案与状态映射纯函数，≤ 220 行）
  - `apps/web/src/lib/batch-dispatch.test.ts`（纯函数表驱动单测，≤ 180 行）
  - `apps/web/src/components/batch-dispatch/batch-dispatch-dialog.tsx`（对话框主容器、提交与缓存刷新、单工程/多工程提交确认，≤ 240 行）
  - `apps/web/src/components/batch-dispatch/project-multi-picker.tsx`（工程搜索与多选上限列表，≤ 140 行）
  - `apps/web/src/components/batch-dispatch/batch-results-list.tsx`（逐项结果 `ItemList` 与直达队列链接，≤ 130 行）
  - `apps/web/src/components/dev-workbench/batch-dispatch-slot.tsx`（替换空槽位挂载按钮与对话框，≤ 35 行）

## 并行实现任务拆分与验收矩阵

| 任务卡 | 严格 `scope` | 依赖 |
|---|---|---|
| **D3-BE**（后端） | 独占：`modules/batch-dispatch/**`、`apps/api/src/batch-dispatch-module.ts`、`apps/api/src/batch-dispatch-*.test.ts`；<br>合并队列串行项：`apps/api/package.json`、`pnpm-lock.yaml`、`apps/api/src/{compose,compose-types,compose-bindings,contract-sources}.ts`、`apps/api/src/testing/{boot-options,kit}.ts`、`apps/api/src/prod-auth-isolation.integration.test.ts`、`packages/api-client/**` | 本规格与设计审查通过（与 `D1-FE`、`D2-BE` 业务代码零重叠，零迁移） |
| **D3-FE**（前端） | `apps/web/src/lib/batch-dispatch.ts`、`apps/web/src/lib/batch-dispatch.test.ts`、`apps/web/src/components/batch-dispatch/**`、`apps/web/src/components/dev-workbench/batch-dispatch-slot.tsx`、`apps/web/e2e/batch-dispatch.spec.ts` | `D1-FE` 与 `D3-BE` 合入 `main`（与 `D2-FE` 零重叠） |

### 规格条款验收矩阵（`BD-01`–`BD-13`）

| 条款 | 单元测试 | 集成测试（PGlite + 真路由） | 契约测试（OpenAPI 3.1） | 端到端（Playwright） |
|---|---|---|---|---|
| BD-01 | — | — | `createBatchDispatch` `x-auth=user` + `cookieSession`；全文档仅 `cookieSession`；既有 `queue-contract.test.ts` 全绿 | — |
| BD-02 | `batchDispatchRequest` 表驱动（0/21 工程、重复 UUID、未知键、`\u0000`、超长） | 非法体回 400 且队列与事件表零变动；收窄 `tuning.maxProjects` 验超限 400 | `additionalProperties: false`、`minItems: 1`、`maxItems: 20` | — |
| BD-03 | — | `POST /api/agents/broadcast` 与 `GET /api/v1/batch-dispatch` 404；未登录与伪造回环头 401；异源 `Origin` 403 | — | — |
| BD-04 | `toBatchTaskSummary` 仅 7 键 | 哨兵路径与错误桩断言响应与事件零泄露 | 响应 Schema 扫描不含 `text`/`path`/`root`/`secret` | — |
| BD-05..07 | `summarizeResults` 计数恒等式 | 混合可见/不可见/不存在 200 且后二者逐字同形；默认 `priority=low`、`source="batch-dispatch"`、`createdById=caller.id`；单工程抛错桩隔离不中断其余工程 | `BatchDispatchResponse` 5 键、`BatchTaskSummary` 7 键 | — |
| BD-08 | `mergeBlockedHits` | 恒拦桩全量 422 且零入队；按工程差异拦桩 200 逐项标 `blocked` 带 `hits`；脱敏桩落脱敏版且 200 带 `inspection` | 声明 `200` 与 `422` 响应 | 粘贴模拟凭据触发 422 常显命中并保留草稿 |
| BD-09 | — | 同 `dedupeKey` 首次全 `created`、补新工程重发旧项 `deduplicated` 新项 `created`、取消后再发新 `created` | — | 同 `dedupeKey` 二次派单页面逐项标「已判重」 |
| BD-10..11 | 2 事件名过 `eventName`、payload 严检 | `batch.submitted` 与 `queue.task.enqueued` 共用 `traceId`；`batch.blocked` 零 `text`；`faceMode="prod"` 404；`pnpm run arch` 0 违规 | — | — |
| BD-12..13 | `apps/web/src/lib/batch-dispatch.test.ts` | — | — | `/dev` 打开对话框、预选当前工程、多选 2 工程两步确认提交、核对逐项「已入队」并跳队列页验 `source="batch-dispatch"`、`430px` 窄屏零横向溢出 |
