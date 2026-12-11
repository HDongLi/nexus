# 模块卡：去官僚化控制芯核（cybernetics）

| 项 | 内容 |
|---|---|
| 名字 | `@nexus/cybernetics` |
| 一句话 | 去官僚化治理与自动响应芯核：版本化规则、三道防循环硬熔断、单服务掉线自动派沙盒排障与跨面 AI 网关模型路由两步确认 |
| 2026-12-10 | 随 Wave 3 Slice 3B（`T-0121`）建立，对齐 [`design-3b-cybernetics-kuma-hall.md`](../../docs/changes/2026-12-10-stalker-literature-cybernetics/design-3b-cybernetics-kuma-hall.md) 与迁移 `0034_cybernetics_and_gateway_bridge.sql` |

## 职责

遵循「人在环上不等于事事审批」原则，仅在 `all` 与 `dev` 模式挂载并运行后台游标循环（`prod` 面回 `404`）：

1. **版本化规则与不可变快照**：启动幂等补齐 3 条内置种子规则（整机离线仅告警、单服务掉线自动派沙盒排障、网关健康降级路由切换确认）；任何实际变更递增 `version` 并写入 `cybernetics_rule_versions` 快照；数据库 `CHECK` 强制锁死修改 `ai-gateway` 模型路由表必须经过系统管理员人工确认。
2. **三道防循环硬熔断**：每次触发按序通过 ① 同指纹冷却窗（缺省 30m）② 因果跳数上限（`hop <= 3`）③ 同卷/同对象在途互斥（调用 `queue.service.taskFactsOf` 核验 `queued | running | waiting` 及待确认单部分唯一索引）；一切自动执行与拦截均落库 `cybernetics_evaluations` 并发出 `cybernetics.evaluation.recorded` 供文献馆 `/why` L2 溯源。
3. **两大自动化与治理闭环**：
   - **生产掉线排障**：整机离线（`kuma.host.down`）仅归卷告警系统管理员、绝不派发代码沙盒；已登记工程单服务掉线（`kuma.service.down`）零前置审批自动入队唤醒隔离沙盒定位根因并要求产出 `blocked + asks` 回执保活沙盒，严防自动合入与裸发生产。
   - **跨面模型路由切换**：系统管理员批准待确认单时执行 `pending → executing → approved` 两阶段原子 CAS（远端失败安全退回 `pending` 并记脱敏 `lastError`），经 `face-bridge` HMAC-SHA256 签名通道直达目标 `Prod` 节点调用 `aiGateway.service.upsertRoute` 生效并回写文献馆核销。

## 公开接口

- `createCyberneticsModule(deps)` → `{ bindings, service }`
- 路由（8 条，全部 `admin` 级，`all`/`dev` 挂载）：
  - `GET /api/v1/cybernetics/rules`
  - `GET /api/v1/cybernetics/rules/{ruleId}/versions`
  - `PATCH /api/v1/cybernetics/rules/{ruleId}`
  - `GET /api/v1/cybernetics/evaluations`
  - `GET /api/v1/cybernetics/approvals`
  - `POST /api/v1/cybernetics/route-proposals`
  - `POST /api/v1/cybernetics/approvals/{approvalId}/approve`
  - `POST /api/v1/cybernetics/approvals/{approvalId}/reject`

## 发出与订阅的事件

- 订阅：`literature.telemetry.ingested`、`face-bridge.gateway.health-changed`、`ai-gateway.health.changed`（跳过 `source === "cybernetics"`）。
- 发出（`source = "cybernetics"`）：`cybernetics.rule.updated`、`cybernetics.evaluation.recorded`、`cybernetics.approval.created`、`cybernetics.approval.decided`、`cybernetics.approval.failed`、`cybernetics.route.applied`。

## 拥有的表

- `cybernetics_cursors`、`cybernetics_rules`、`cybernetics_rule_versions`、`cybernetics_cooldowns`、`cybernetics_approvals`、`cybernetics_evaluations`。

## 不做什么

- 不在整机离线时盲派工程代码沙盒；不跳过人工预览合入直接向生产面发版。
- 不做「连续 3 次误报自动停用规则」。
- 不直接读写 `modules/queue`、`modules/ai-gateway` 或 `modules/face-bridge` 的内部表。
