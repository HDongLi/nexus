# 模块卡：全系统职能 Agent 组织拓扑编排与受控言行矩阵派单（agent-topology）

| 项 | 内容 |
|---|---|
| 名字 | `@nexus/agent-topology`（契约名与事件 `source` 为 `"agent-topology"`） |
| 一句话 | 零常驻进程声明式全系统组织拓扑树：自动物化工程叶子、排他锁 DAG 防环与 `level <= 4` 守卫、两级管理员血缘规约向下继承、受 `@nexus/stalker` `8×8` 言行矩阵与 `hop <= 3` 管辖的确定性队列派单 |
| 2026-12-11 | T-0129（Wave 5C-BE）按 `docs/changes/2026-12-11-agent-org-topology/design.md` 落地 |
| 2026-12-12 | T-0137（Wave 7D-BE）与迁移 `0042` 增补职能岗位客观接球时限 `response_sla_seconds`（60..86400 秒），派单未传 `deadlineMinutes` 时自动折算初始死线写入 `agent-topology.task.dispatched` |

## 职责

1. **零常驻进程声明式双节点图物化**：系统管理员编排五类跨工程职能节点（`func:<uuid>`：`executive`、`domain_lead`、`triage`、`security_reviewer`、`ops_inspector`，`charterPrompt` 入库过 `inspection` 凭据安检）；平台在册工程通过注入端口实时自动物化为确定性叶子节点 `project:<projectId>`（聚合工程显示名、门户业务域 `category`、在途队列计数与三项 `Stalker` 球权/违约计数，零拓扑表行、零删除工程外键阻塞）。
2. **排他事务有向无环图（DAG）与四层深度数学守卫**：在 `LOCK TABLE "agent_topology_edges" IN EXCLUSIVE MODE` 排他事务内运行零 I/O 纯函数 `validateTopologyEdgeAddition`，强制工程节点禁作 `supervises` 起点、双工程禁私连 `collaborates`、纵横关系正交互斥、`supervises` 子图零环路（带 `cyclePath`）以及全图节点最大层级 `level <= 4`（等价纵向管辖边跳数 `<= 3 === STALKER_DEFAULT_MAX_HOPS`）。
3. **两级管理员血缘继承与受控派单编译**：沿启用态（`enabled === true`）`supervises` 祖先链按四重稳定拓扑序自顶向下合并 `effectiveSkills` 与 `compiledCharter`（支持系统管理员查全局、工程管理员查所辖工程、无关工程回 `404` 防存在性泄露）；派单流水线核验 `hop <= 3`、拓扑边方向与 `@nexus/stalker` `applyStalkerSteps` `8×8` 言行切片后，在事务外调 `queue.enqueueInternal(source="agent-topology")` 并发射同 `task:<taskId>` 案卷键的 `agent-topology.task.dispatched` 事件。

## 公开接口

- `createAgentTopologyModule(deps)` → `{ bindings, service }`
- `agentTopologyContract`（9 条路由，仅 `all` 与 `dev` 面挂载，纯 `prod` 面统一回 `404`）：
  - `GET /api/v1/agent-topology`（`admin`，`getAgentTopology`）
  - `POST /api/v1/agent-topology/dispatch`（`admin`，`dispatchAgentTopologyTask`）
  - `POST /api/v1/agent-topology/edges`（`admin`，`createAgentTopologyEdge`）
  - `DELETE /api/v1/agent-topology/edges/{edgeId}`（`admin`，`deleteAgentTopologyEdge`）
  - `GET /api/v1/agent-topology/projects/{projectId}/lineage`（`user`，`getProjectAgentTopologyLineage`）
  - `POST /api/v1/agent-topology/nodes`（`admin`，`createAgentTopologyNode`）
  - `GET /api/v1/agent-topology/nodes/{nodeId}/lineage`（`user`，`getNodeAgentTopologyLineage`）
  - `PATCH /api/v1/agent-topology/nodes/{nodeId}`（`admin`，`updateAgentTopologyNode`）
  - `DELETE /api/v1/agent-topology/nodes/{nodeId}`（`admin`，`deleteAgentTopologyNode`）

## 事件

- 发出（`source = "agent-topology"`，`z.strictObject` 强校验）：
  - `agent-topology.node.created`、`agent-topology.node.updated`、`agent-topology.node.deleted`
  - `agent-topology.edge.created`、`agent-topology.edge.deleted`
  - `agent-topology.task.dispatched`（携带 `taskId` 与 `caseKey: "task:<taskId>"`，自动归并入 `Literature` 同卷 `L4_outcome` 层）

## 拥有的表

- `agent_topology_nodes`：跨工程职能节点声明表（`id LIKE 'func:%'`，`lower(name)` 唯一索引，零跨模块外键）。
- `agent_topology_edges`：拓扑有向管辖边与横向协同边（`from_node_id <> to_node_id` 自环禁令，`(from_node_id, to_node_id, edge_kind)` 唯一索引）。

## 不做什么

- **零常驻守护进程、零后台轮询定时器、零自然语言多轮闲聊通道**：平时 `0` 进程开销，仅在查询血缘或受控派单时按需唤醒目标工程队列工位。
- **不直接读写其他模块的数据库表、不对 `projects(id)` 建阻塞外键**：跨模块只经组合根显式注入端口交互，工程删除绝不被拓扑表阻塞。
- **不在纯生产面（`NEXUS_FACE_MODE=prod`）开放路由**：`prod` 面全部路由回 `404`。
- **绝不自建工具权限白名单、拦截引擎或审批流**：仅存客观岗位时限 `response_sla_seconds`，严守休谟法则。
