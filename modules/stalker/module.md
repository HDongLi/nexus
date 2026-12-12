# 模块卡：在途任务球权计分牌与死线吹哨人（stalker）

| 项 | 内容 |
|---|---|
| 名字 | `@nexus/stalker-module`（契约名与事件 `source` 为 `"stalker"`，避开基础协议包 `@nexus/stalker` 同名冲突） |
| 一句话 | 基于 `@nexus/stalker` 8×8 守卫转移矩阵与 `EventLog` 升序游标的平台在途任务球权计分牌、死线违约吹哨人与吸收马尔可夫统计源 |
| 2026-12-10 | T-0120（Wave 3 Slice 3A-BE）按设计 3A §2–§3 落地 |
| 2026-12-12 | T-0135（Wave 7B-BE）DEMO 深化：球权只认组织责任主体、正交执行阶段、道义违约二分、在途父子嵌套事务树（迁移 0040） |

## 职责

1. 经 `EventLog` 升序游标（`listAfter` + `subscribe` + `@nexus/timers` 兜底轮询，自跳过 `stalker.*`）自动摄入意见反馈、任务队列、代码沙盒、6 键完工回执、七步发布与外部监控恢复事件，确定性映射为 `@nexus/stalker` 8×8 转移矩阵步进。
2. 通过 `@nexus/timers` 定时扫描 `deadline_at <= now` 的未结在途项，经 `clock` 方向切片执行原子 CAS 翻为 `expired`、永久锁死 `breached_at`，并同事务发出 `stalker.item.overdue` 违约吹哨事件。
3. **DEMO 角色/执行管道剥离（T-0135）**：球权 `ballKind` 只认组织责任主体 `system_admin | project_admin | agent_role | submitter | none`；队列待派、沙盒履约改由正交列 `executionStage`（`idle | queued | in_sandbox | awaiting_child`）表达，不进 8×8 状态基。消费 `agent-topology.task.dispatched`：追溯项仍停在开卷的 `directive + queued` 时，把岗位接球时限折算的 `deadlineAt` 与目标岗位同步过来（派单先于入队到达时直接开卷）。
4. **道义违约二分（T-0135）**：`has_pledged` 开卷或步进到 `pledge` 即永久为真；首次超期按它锁定 `breach_kind`（`unaccepted_timeout` 未接单超时 / `pledge_breach` 承诺后违约），救援、再超期都不改写；`stalker.item.overdue` 携带 `breachKind`，`metrics` 顶层给出两类计数。
5. **在途父子嵌套事务树（T-0135）**：非终态父单可派生子请示 / 子提问（`source_kind = 'subitem'`，关联键 `<父键>:sub:<哈希>`，按 `(父单, idempotencyKey)` 幂等）；派生只把父单 `executionStage` 挂成 `awaiting_child`，矩阵态、球权、`hop_count` 不动；最后一张子单进 `declare` 的同一事务里锁父单、恢复执行阶段并发 `stalker.subitem.settled`。
6. 提供「待我接球 `my-ball`」「超期悬空榜 `overdue`」「工程在途列表 `items`」「吸收马尔可夫指标 `metrics`」与受控扩展步进入口 `POST /api/v1/stalker/steps`；仅在 `all` 与 `dev` 面挂载，`prod` 面统一回 `404`。

## 公开接口

- `createStalkerModule(deps)` → `{ bindings, service }`
- `stalkerContract`（静态路径全部排在 `/items/{itemId}` 之前）：
  - `GET /api/v1/stalker/my-ball`（`user`，`listMyBallStalkerItems`）
  - `GET /api/v1/stalker/overdue`（`user`，`listOverdueStalkerItems`）
  - `GET /api/v1/stalker/metrics`（`user`，`getStalkerMarkovMetrics`）
  - `POST /api/v1/stalker/steps`（`user`，`recordStalkerStep`）
  - `GET /api/v1/stalker/items`（`user`，`listStalkerItems`）
  - `POST /api/v1/stalker/items/{itemId}/subitems`（`user`，`createStalkerSubitem`；系统管理员或本工程研发编辑者，不可见 `404 stalker_item_not_found`、只读 `403`、父单已封存 `409`）
  - `GET /api/v1/stalker/items/{itemId}`（`user`，`getStalkerItem`，返回 `{ item, steps, parent, subitems }`）

## 事件

- 发出：`stalker.item.stepped`、`stalker.item.overdue`（带 `breachKind`）、`stalker.item.opened`（子单开卷）、`stalker.subitem.settled`（子单全结唤醒父单）（`source = "stalker"`，`z.strictObject` 强校验）。
- 订阅（经 `EventLog.listAfter` 游标）：`feedback.item.*`、`queue.task.*`、`sessions.session.{created,started}`、`sessions.sandbox.{created,merged,discarded}`、`sessions.receipt.recorded`、`deploy.release.succeeded`、`literature.telemetry.ingested`、`agent-topology.task.dispatched`。

## 拥有的表

- `stalker_cursors`：游标消费断点。
- `stalker_items`：五元组 $S_t = (x_t, b_t, d_t, k_t, h_t)$、永久违约时间 `breached_at`，及正交属性 `execution_stage`、`has_pledged`、`breach_kind`。
- `stalker_steps`：步进审计链与 8×8 马尔可夫频次聚合样本。

## 不做什么

- **绝不当派单邮差**：零 import、零调用 `sessions`、`queue`、`deploy`、`face-bridge`、`feedback`、`cybernetics`。
- **不挂载旧版公文写信与重复回执入口**：`POST /api/letters` 与 `POST /api/receipt` 已正式退役（回 `404`）。
