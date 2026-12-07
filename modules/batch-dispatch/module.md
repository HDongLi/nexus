# 模块卡：多工程批量派单（batch-dispatch）

| 项 | 内容 |
|---|---|
| 名字 | `@nexus/batch-dispatch` |
| 一句话 | 面向已登录开发者的多工程通用批量派单、逐工程可见性与异常隔离以及逐项结果回报 |
| 2026-12-07 | 随 Phase 2A D3-BE 建模块并填实：零数据库表、零迁移、零环境变量、1 条 `user` 路由（`POST /api/v1/batch-dispatch`）、2 类 `EventLog` 事件（`batch-dispatch.batch.submitted` 与 `batch-dispatch.batch.blocked`）。以[规格](../../docs/spec/batch-dispatch.md) `BD-01`–`BD-11` 与[设计 D3](../../docs/changes/2026-12-07-dev-workbench/design-d3-batch-dispatch.md) 为准 |

## 职责

取代旧系统 `R003`（`POST /api/agents/broadcast`），把多工程下发收口到通用队列模型与权限边界之内：

1. **单条通用批量派单路由（`POST /api/v1/batch-dispatch`，`user` + `cookieSession`）**：严格校验 1..20 个不重复目标工程 UUID、复用 `@nexus/queue` 出口的 `text`（1..20,000 码点与 `\u0000` 守卫）与可选 `dedupeKey`（1..128 码点与 `\u0000` 守卫），优先级缺省为 `low`。
2. **逐工程独立鉴权与独立入队**：按输入顺序对每个目标工程独立调用 `canSeeProject(caller, projectId)` 与 `queue.enqueueInternal({ projectId, text, priority, source: "batch-dispatch", dedupeKey, createdById: caller.id, traceId })`，跨工程绝不共享事务（铁律 7）。不可见与不存在逐字同形回报 `not_found`；单工程参数拒收或未预期异常均隔离回报 `failed` 且不中断其余工程。
3. **安检拦截与脱敏分流**：全部目标工程均被安检拦截时回 `422 batch_dispatch_text_blocked`（带聚合 `details.hits`）并发 `batch-dispatch.batch.blocked`；部分拦截或脱敏回 `200` 逐项回报，并在脱敏成功项上附 `inspection.hits`。
4. **部署面权限隔离（`NEXUS_FACE_MODE`）**：`all`/`dev` 模式完整挂载并直通本地队列；纯生产隔离模式 `prod` 下完全不挂载，访问回 `404 not_found`。

## 公开接口

- `createBatchDispatchModule(deps)` → `{ bindings, service }`。`deps`：`eventLog`、`canSeeProject`、`queue { enqueueInternal }`；可选 `log`、`now`、`tuning`。
- 路由（声明在 `routes.ts`）：

  | 方法与路径 | operationId | 访问级别 | 作用 |
  |---|---|---|---|
  | `POST /api/v1/batch-dispatch` | `createBatchDispatch` | `user`（`cookieSession`） | 向 1..20 个可见工程独立派发同一条队列任务并逐项回报结果 |

- 专属错误码（`codes.ts`）：`batch_dispatch_text_blocked`（422）。
- 可调参数（`DEFAULT_TUNING`）：`maxProjects = 20`（允许构造调参收窄以便低成本测试上限，不允许放宽超过 20）。

## 文件

| 文件 | 放什么 |
|---|---|
| `index.ts` | 唯一出口：装配、路由绑定、400/422/200 响应映射与公开导出 |
| `routes.ts` | 纯数据路由声明 `POST /api/v1/batch-dispatch`（铁律 5） |
| `schemas.ts`、`codes.ts` | 严格 Zod v4 形状（7 键 `BatchTaskSummary`、5 分支 `BatchDispatchItem`、6 键 `BatchDispatchSummary`、5 键 `BatchDispatchResponse`）与专属错误码/文案 |
| `events.ts` | 2 类事件名常量、严格 payload 形状与 `parseEventPayload` 校验 |
| `shared.ts` | 依赖/默认调参、7 键投影 `toBatchTaskSummary`、命中合并 `mergeBlockedHits` 与汇总计数 `summarizeResults` |
| `service.ts` | 用例门面 `createBatchDispatchService`（逐工程可见性判定、独立入队、故障隔离、422/200 分流与容错发事件） |
| `*.test.ts` | 纯函数、严格 Schema、事件 payload 与用例分支单元测试 |

## 拥有的表与事件

- **表**：零张数据库表、零条迁移（唯一任务事实源为 `queue_tasks`，审计事实源为 `event_log`）。
- **事件（`source = "batch-dispatch"`，`subject = batchId`，共享请求 `traceId`）**：
  - `batch-dispatch.batch.submitted`：返回 `200` 时发出，记录批量计数汇总与 `inspectionRedacted`；不含任务正文 `text`。
  - `batch-dispatch.batch.blocked`：全量安检拦截返回 `422` 时发出，记录 `batchId`、`actorId`、`priority`、`requestedCount`、`hits`；不含任务正文 `text`。

## 不做什么

- 不保留旧路径 `POST /api/agents/broadcast`、直进 AI 会话 / `tmux send-keys` 广播、经理知情消息或 `agent_cards` 标签过滤。
- 不建新数据库表复制任务正文，不与 `modules/queue` 共享事务，不引入跨工程分布式事务或自动补偿取消。
- 不支持未登录或回环/私网 IP 免鉴权调用。
