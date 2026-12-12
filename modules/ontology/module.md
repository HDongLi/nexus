# 模块卡：企业纯粹客观语义本体（ontology）

| 项 | 内容 |
|---|---|
| 名字 | `@nexus/ontology-module`（契约名 `"ontology"`，游标名 `"ontology.projector"`，避开零业务依赖基础协议包 `@nexus/ontology` 同名冲突） |
| 一句话 | 严守休谟法则（纯粹客观事实 `Is`）的跨模块延续体（Continuant）状态账本、一跳 `O2O` 语义关系图幂等投影器与只读图查询接口 |
| 2026-12-12 | T-0134（Wave 7A-BE）按设计 §2.2 落地 |

## 职责

1. **只陈述客观事实（`Is`）**：基于 `@nexus/ontology` 规范实体 URI（`nx://<objectType>/<objectId>`）与 `EventLog` 升序游标（`listAfter` + `subscribe` + `@nexus/timers` 定时轮询兜底，自跳过 `ontology.*`），确定性、幂等地将十类客观实体与六类对象对对象（`O2O`）有向语义关系物化至本模块私有关系表。
2. **延续体生命周期与不可篡改快照**：上游删除、解绑或完结事件不物理抹除历史实体与关系，平滑将 `lifecycle_state` 置为 `'retired'`；仅在对象首次创建、`lifecycle_state`、`title` 或规范化客观属性 `attributes` 发生变化时追加 `ontology_object_snapshots`（带 `(uri, event_id)` 唯一约束，游标重放零膨胀）。
3. **两级管理员诱导子图可见域裁剪**：提供三条只读 `GET` 接口（仅在 `all` 与 `dev` 面挂载并启动游标，`prod` 面回 `404` 且零后台定时器）。系统管理员可查阅全图；工程管理员与协作者仅可见所属可编辑工程对象及与其存在一跳 `O2O` 边相连的全局对象（跨工程对端边同步裁剪）；无工程编辑权的普通用户回空摘要/空列表、单对象详情回 `404 ontology_object_not_found`。

## 公开接口

- `createOntologyModule(deps)` → `{ bindings, service }`
- `ontologyContract`（静态路径全部排在参数路径 `/objects/{objectType}/{objectId}` 之前）：
  - `GET /api/v1/ontology/summary`（`user`，`getOntologySummary`）
  - `GET /api/v1/ontology/objects`（`user`，`listOntologyObjects`，支持 `objectType`、`lifecycleState`、`projectId`、`relation`、`q`、`limit`）
  - `GET /api/v1/ontology/objects/{objectType}/{objectId}`（`user`，`getOntologyObject`）

## 事件

- 发出：无（纯只读客观事实物化投影模块）。
- 订阅（经 `EventLog.listAfter` 游标）：
  - `projects.project.{created,updated,deleted}`
  - `servers.server.{created,updated,reachable,unreachable,deleted}`
  - `deploy.binding.{created,updated,up,down,deleted}`、`deploy.release.{started,succeeded,failed,interrupted}`
  - `feedback.item.{created,accepted,completed,rejected,returned,replied}`
  - `sessions.sandbox.{created,merged,conflicted,discarded}`
  - `ai-gateway.provider.{created,updated,deleted}`、`ai-gateway.route.{upserted,deleted}`、`cybernetics.route.applied`
  - `mcp-gateway.catalog.{skill,server}.{upserted,deleted}`、`mcp-gateway.project.{skill,server}.{upserted,deleted}`、`mcp-gateway.project.bindings.updated`
  - `agent-topology.node.{created,updated,deleted}`、`agent-topology.edge.{created,deleted}`
  - `literature.telemetry.ingested`

## 拥有的表

- `ontology_cursors`：游标消费断点（`ontology.projector`）。
- `ontology_objects`：十类客观实体延续体与客观属性 JSONB（零跨模块 SQL 外键）。
- `ontology_object_snapshots`：实体属性与生命周期变迁快照（`(uri, event_id)` 唯一约束）。
- `ontology_edges`：六类 `O2O` 有向关系图（`deployed_on`、`bound_to`、`governed_by`、`exposes_tool`、`routes_via`、`collaborates_with`）。

## 不做什么

- **严守休谟法则（`Is` vs `Ought` 物理分离）**：零权限白名单、零角色策略表、零 `allow / deny / require_approval` 裁决逻辑、零审批状态、零写操作控制路由；全站规范裁决唯一归属 `modules/cybernetics`。
- **零业务模块依赖**：不 import 任何上游业务模块，不建立跨模块数据库外键（绝不阻塞上游物理删除），不引入外部图数据库或推理机。
