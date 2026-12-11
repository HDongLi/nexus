# 模块卡：在途任务球权计分牌与死线吹哨人（stalker）

| 项 | 内容 |
|---|---|
| 名字 | `@nexus/stalker-module`（契约名与事件 `source` 为 `"stalker"`，避开基础协议包 `@nexus/stalker` 同名冲突） |
| 一句话 | 基于 `@nexus/stalker` 8×8 守卫转移矩阵与 `EventLog` 升序游标的平台在途任务球权计分牌、死线违约吹哨人与吸收马尔可夫统计源 |
| 2026-12-10 | T-0120（Wave 3 Slice 3A-BE）按设计 3A §2–§3 落地 |

## 职责

1. 经 `EventLog` 升序游标（`listAfter` + `subscribe` + `@nexus/timers` 兜底轮询，自跳过 `stalker.*`）自动摄入意见反馈、任务队列、代码沙盒、6 键完工回执、七步发布与外部监控恢复事件，确定性映射为 `@nexus/stalker` 8×8 转移矩阵步进。
2. 通过 `@nexus/timers` 定时扫描 `deadline_at <= now` 的未结在途项，经 `clock` 方向切片执行原子 CAS 翻为 `expired`、永久锁死 `breached_at`，并同事务发出 `stalker.item.overdue` 违约吹哨事件。
3. 提供「待我接球 `my-ball`」「超期悬空榜 `overdue`」「工程在途列表 `items`」「吸收马尔可夫指标 `metrics`」与受控扩展步进入口 `POST /api/v1/stalker/steps`；仅在 `all` 与 `dev` 面挂载，`prod` 面统一回 `404`。

## 公开接口

- `createStalkerModule(deps)` → `{ bindings, service }`
- `stalkerContract`（静态路径全部排在 `/items/{itemId}` 之前）：
  - `GET /api/v1/stalker/my-ball`（`user`，`listMyBallStalkerItems`）
  - `GET /api/v1/stalker/overdue`（`user`，`listOverdueStalkerItems`）
  - `GET /api/v1/stalker/metrics`（`user`，`getStalkerMarkovMetrics`）
  - `POST /api/v1/stalker/steps`（`user`，`recordStalkerStep`）
  - `GET /api/v1/stalker/items`（`user`，`listStalkerItems`）
  - `GET /api/v1/stalker/items/{itemId}`（`user`，`getStalkerItem`）

## 事件

- 发出：`stalker.item.stepped`、`stalker.item.overdue`（`source = "stalker"`，`z.strictObject` 强校验）。
- 订阅（经 `EventLog.listAfter` 游标）：`feedback.item.*`、`queue.task.*`、`sessions.session.{created,started}`、`sessions.sandbox.{created,merged,discarded}`、`sessions.receipt.recorded`、`deploy.release.succeeded`、`literature.telemetry.ingested`。

## 拥有的表

- `stalker_cursors`：游标消费断点。
- `stalker_items`：五元组 $S_t = (x_t, b_t, d_t, k_t, h_t)$ 与永久违约时间 `breached_at`。
- `stalker_steps`：步进审计链与 8×8 马尔可夫频次聚合样本。

## 不做什么

- **绝不当派单邮差**：零 import、零调用 `sessions`、`queue`、`deploy`、`face-bridge`、`feedback`、`cybernetics`。
- **不挂载旧版公文写信与重复回执入口**：`POST /api/letters` 与 `POST /api/receipt` 已正式退役（回 `404`）。
