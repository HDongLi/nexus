# 设计：全系统职能 Agent 组织拓扑编排、确定性规约继承与受控言行矩阵派单

| 项 | 内容 |
|---|---|
| 所属提案 | [`proposal.md`](proposal.md)（Wave 5C） |
| 任务卡 | `T-0129`（后端迁移 `0038_agent_org_topology.sql`、`modules/agent-topology`、契约与集成测试）、`T-0130`（前端 `/agent-topology` 泳道画布、右侧编排抽屉、只读血缘与 Playwright E2E） |
| 关联规格与决策 | [`docs/charter.md`](../../charter.md)（§2.4、§3.3 P1–P12、§5.3、§11）、[`docs/adr/0004-视觉语言.md`](../../adr/0004-视觉语言.md)、[`docs/architecture/workspace.dsl`](../../architecture/workspace.dsl)（`D1-1`、`D1-2`、`E1-8`）、[`docs/changes/2026-12-11-user-portal-reset/design.md`](../2026-12-11-user-portal-reset/design.md)（§3 双视角侧栏） |

---

## 1. 现状代码校准与六项架构接缝事实

动笔前已逐行核对现状代码基线，确立以下六项权威工程事实（实现代理严禁偏离）：

1. **预分配迁移序号与零跨表外键红线（`apps/api/drizzle/meta/_journal.json`、`apps/api/src/scripts/check-migrations.ts`）**：
   - 本变更包数据库迁移固定预分配为 **`idx: 38`**、文件名 **`apps/api/drizzle/0038_agent_org_topology.sql`**（`tag: "0038_agent_org_topology"`，承接主干 `0035_portal_app_category` 及并行波次 `0036..0037`）。
   - `agent_topology_nodes` 与 `agent_topology_edges` **严禁对 `projects(id)` 建立 SQL 外键（`REFERENCES projects`）**：`modules/projects` 执行 `DELETE /api/v1/projects/{projectId}` 时不得被拓扑表以 `23001 / 23503` 阻塞；工程存在性在写入时经注入端口校验，工程删除后拓扑读视图自动剔除已不存在的工程叶子与悬挂边。
2. **四上游模块公开出口已齐备，零侵入上游模块（铁律 3 & 7）**：
   - **工程列表与两级管理员判定（`modules/projects/service.ts:50-135`）**：`projects.service.list({ id, isAdmin: true, groupIds: [] })` 纯读库返回全量在册工程（零 `git` 子进程）；`isProjectAdmin(projectId, userId)`、`canEdit(caller, projectId)` 与 `listAdministeredProjectIds(userId)` 直接支撑两级管理员血缘门禁。
   - **门户业务域分类聚合（`modules/portal/service.ts:27-31`）**：`portal.service.listAdminApps({ id, isAdmin: true, groupIds: [] })` 纯读库返回每个工程的 `entry.category`（`0..32` 码点，未分组为 `""`），无需跨模块直查 `portal_app_entries` 表。
   - **队列在途计数与内部入队（`modules/queue/service.ts:58,92`、`schemas.ts:11-15`）**：`queue.service.projectDeletionCheck(projectId)` 纯读库返回 `{ openTasks }`；`queue.service.enqueueInternal` 接收 `source: "agent-topology"`（合法匹配 `SOURCE_PATTERN = /^[a-z][a-z0-9-]*$/` 且不等于 `"api"`），单条任务说明上限 `TASK_TEXT_MAX_CODEPOINTS = 20_000` 码点，并在独立事务内执行 `inspection.inspect` 与发射 `queue.task.enqueued`。
   - **Stalker 活跃球权聚合（`modules/stalker/service.ts:36-40`）**：`stalker.service.listItems({ id, isAdmin: true, groupIds: [] }, { activeOnly: true, limit: 100 })` 自动先执行 `consumer.catchUp()`，返回全站未封存在途事项（含 `projectId`、`matrixState`、`ballKind`、`status`、`breachedAt`）。
3. **`@nexus/stalker` `8×8` 言行矩阵开卷白名单与两步校验引理（`packages/stalker/src/types.ts:38,58`、`matrix.ts:39-47,228-265,349`）**：
   - `@nexus/stalker` 的 `STALKER_DIRECTION_SLICE` 为：`down: ["opinion", "query", "directive", "declare"]`、`peer: ["opinion", "query", "pledge", "report"]`、`up: ["opinion", "query", "request", "pledge", "report"]`。
   - 注意 `advanceStalker(null, ...)` 在未开卷态（`current === null`）仅放行 `STALKER_INITIAL_STATES = ["opinion", "directive", "pledge", "request"]`，而 `"query"` 与 `"report"` 在协议核中须由已开卷前态转入（`A[Op, Qu] = 1`、`A[Op, Rp] = 1`，且 `"opinion"` 在 `down / peer / up` 三个方向切片中均合法）。
   - 因此，受控派单校验器对在途言行步统一构造确定性校验序列调 `applyStalkerSteps(null, steps)`：当 `speechAct` 属于 `STALKER_INITIAL_STATES` 时单步校验 `[{ to: speechAct, direction, deadlineAt, occurredAt }]`；当 `speechAct` 为 `"query"` 或 `"report"` 时按两步校验 `[{ to: "opinion", direction, occurredAt }, { to: speechAct, direction, deadlineAt, occurredAt }]`。这样既 100% 由 `@nexus/stalker` 原生矩阵与方向切片守门，又完整支持「沿 `"collaborates"` 横向发起 `"query"` / `"opinion"`」及「沿 `"supervises"` 向下派发 `"directive"`」！
4. **`Stalker` 与 `Literature` 零改动自动因果归卷契约（`modules/stalker/projector-queue.ts:39-129`、`modules/literature/correlator.ts:178-243`）**：
   - `queue.enqueueInternal` 创建任务 `taskId` 时同事务发出 `queue.task.enqueued`，`modules/stalker` 游标自动开卷生成 `correlationKey = "task:<taskId>"` 的在途事项并挂上执行死线；
   - `modules/literature/correlator.ts:192,210` 优先读取事件载荷中的 `caseKey` / `correlationKey` 及 `taskId` 归并案卷。因此 `agent-topology.task.dispatched` 事件载荷只需同时携带 `taskId`、`caseKey: "task:" + taskId`、`projectId`、`actorId`、`title` 与 `summary`，即零侵入自动并入同一文献馆因果案卷（`L4_outcome` 层，与同卷 `queue.task.enqueued` 归入同一案卷）。
5. **组合根 `compose.ts` 400 行硬红线守卫（`apps/api/src/compose.ts` 现 380 行）**：
   - 接线逻辑必须独立放入新建的 `apps/api/src/agent-topology-module.ts`（`wireAgentTopology`），`compose.ts` 仅增加 4 行装配引用（保持 `≤ 386` 行，严守铁律 8）；模块无任何后台定时器，无需挂载 `compose-boot.ts` 或 `shutdown.ts`。
6. **双视角侧栏与两级管理员零越权请求对齐（Wave 4 `design.md` §3.1–§3.2）**：
   - `/agent-topology` 归入 `研发中枢`（`DEV_NAV_GROUPS`）→ `平台` 分组，并在 `nav-perspective.ts` 登记为研发专属路径；侧栏项允许系统管理员与拥有所辖工程的工程管理员可见（不挂轮询角标），纯普通用户隐藏整组且直访展示 `<AdminRequired />`（发出 `0` 条拓扑 API 请求）。

---

## 2. 领域模型、节点寻址与 DAG 数学不变量（`T-0129`）

### 2.1 规范节点标识（Canonical Node ID）与两类节点

为消除跨表同步与孤儿节点清理负担，全拓扑采用带类型前缀的确定性节点标识符 `nodeId`：

| 节点类别 `kind` | `nodeId` 规范格式 | 存储来源 | 角色与属性 | 生命周期与删改约束 |
|---|---|---|---|---|
| **职能节点** (`"functional"`) | `func:<uuid>` | `agent_topology_nodes` 表 | `functionalRole` ∈ `{"executive", "domain_lead", "triage", "security_reviewer", "ops_inspector"}`；含 `name`、`domainCategory`、`charterPrompt`、`inheritedSkills`、`hostProjectId`、`enabled`、`sortOrder` | 系统管理员经 `POST / PATCH / DELETE .../nodes*` 增删改；删除节点同事务级联清理关联边 |
| **工程节点** (`"project"`) | `project:<projectId>` | 运行时从 `projects` + `portal` + `queue` + `stalker` 端口实时物化（**0 拓扑表行**） | 自动聚合 `projectId`、`slug`、`name`（`displayName \|\| slug`）、`avatar`、`domainCategory`（门户 `category`）、`openQueueCount`、`activeStalkerCount`、`pendingBallCount`、`overdueCount` | 随在册工程新建/删除实时出现或消失；调 `nodes/{nodeId}` 写接口回 `400 topology_project_node_immutable` |

自动物化工程节点的三项 `Stalker` 计数聚合谓词严格写死如下（对齐 `modules/stalker/projector-queue.ts:65-69` 与 `repo-queries.ts:67-89`，杜绝前后端与 E2E 口径分叉）：
- `activeStalkerCount`：该工程下 `!isTerminal` 的在途追溯事项总数；
- `overdueCount`：该工程下 `!isTerminal && status === "expired"` 的超期违约事项数；
- `pendingBallCount`：该工程下 `!isTerminal && status !== "expired" && (ballKind === "project_admin" || ballKind === "system_admin" || ballKind === "submitter")` 的人工待接球事项数（注：刚经拓扑派单入队时初始球权为 `ballKind === "project_queue"`，因此派单后立即体现为 `openQueueCount` 与 `activeStalkerCount` 递增；待沙盒提交回执或等待人工介入切球后 `pendingBallCount` 递增）。

五类跨工程职能角色语义与默认泳道归属：

| `functionalRole` 枚举值 | 中文规范术语 | 默认泳道层级 `swimlane` | 核心组织职责 |
|---|---|---|---|
| `"executive"` | 全局总控节点 | `"top_global"`（顶层） | 制定全系统公共工程宪章、代码与安全总则，向各业务域主管与横向职能节点下达全局规约 |
| `"triage"` | 跨工程分诊节点 | `"top_global"`（顶层） | 跨工程意见、外部遥测与异常信号归口分诊，横向协同各业务域或目标工程定位归属 |
| `"security_reviewer"` | 安全合规审查节点 | `"top_global"`（顶层） | 独立安全与凭据合规审查，可沿管辖边下发合规要求或沿横向协同边发起审查问询/意见 |
| `"ops_inspector"` | 跨机可用性巡检节点 | `"top_global"`（顶层） | 跨机健康可用性与发布基线核查，横向协同或向上汇报运行风险 |
| `"domain_lead"` | 业务域主管节点 | `"mid_domain"`（中层） | 按企业价值链业务域（如「产品与研发」「销售与合同」等）承上启下，聚合本域专属规约与公共 Skill 并管辖域内工程节点 |

### 2.2 数据库迁移 `0038_agent_org_topology.sql` 与表结构

`modules/agent-topology/schema.ts` 定义两张自有表（零跨模块外键）：

```sql
CREATE TABLE "agent_topology_nodes" (
  "id" text PRIMARY KEY NOT NULL,
  "name" text NOT NULL,
  "functional_role" text NOT NULL,
  "domain_category" text DEFAULT '' NOT NULL,
  "charter_prompt" text DEFAULT '' NOT NULL,
  "inherited_skills" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "host_project_id" uuid,
  "enabled" boolean DEFAULT true NOT NULL,
  "sort_order" integer DEFAULT 0 NOT NULL,
  "created_by_id" uuid,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL,
  CONSTRAINT "agent_topology_nodes_id_prefix_check" CHECK ("id" LIKE 'func:%'),
  CONSTRAINT "agent_topology_nodes_role_check" CHECK (
    "functional_role" IN ('executive', 'domain_lead', 'triage', 'security_reviewer', 'ops_inspector')
  )
);

CREATE UNIQUE INDEX "agent_topology_nodes_lower_name_idx"
  ON "agent_topology_nodes" (lower("name"));

CREATE TABLE "agent_topology_edges" (
  "id" uuid PRIMARY KEY NOT NULL,
  "from_node_id" text NOT NULL,
  "to_node_id" text NOT NULL,
  "edge_kind" text NOT NULL,
  "label" text DEFAULT '' NOT NULL,
  "created_by_id" uuid,
  "created_at" timestamp with time zone NOT NULL,
  CONSTRAINT "agent_topology_edges_no_self_loop_check" CHECK ("from_node_id" <> "to_node_id"),
  CONSTRAINT "agent_topology_edges_kind_check" CHECK ("edge_kind" IN ('supervises', 'collaborates'))
);

CREATE UNIQUE INDEX "agent_topology_edges_pair_kind_idx"
  ON "agent_topology_edges" ("from_node_id", "to_node_id", "edge_kind");
CREATE INDEX "agent_topology_edges_from_idx" ON "agent_topology_edges" ("from_node_id");
CREATE INDEX "agent_topology_edges_to_idx" ON "agent_topology_edges" ("to_node_id");
```

### 2.3 两类有向连接边与纯函数 DAG 数学守卫（`modules/agent-topology/dag.ts`）

每次新增连线 `POST /api/v1/agent-topology/edges` 在事务内对 `"agent_topology_edges"` 加排他表锁（`LOCK TABLE "agent_topology_edges" IN EXCLUSIVE MODE`，PGlite 与 PostgreSQL 双驱动一致防并发成环），再调用零 I/O 纯函数 `validateTopologyEdgeAddition(liveNodes, liveEdges, candidate)` 依次核验以下 6 条不变量：

1. **端点存活与禁自环**：
   - `fromNodeId === toNodeId` → `400 topology_self_loop_forbidden`；
   - `fromNodeId` 或 `toNodeId` 不在当前存活节点集（在库职能节点 ∪ 在册工程物化节点）中 → `404 not_found`。
2. **叶子节点与协同端点约束**：
   - 当 `edgeKind === "supervises"` 时，`fromNode` 必须为职能节点（`kind === "functional"`）；若 `fromNode.kind === "project"`，立即回 **`400 topology_project_cannot_supervise`**（工程节点严格为纵向管辖树叶子）；
   - 当 `edgeKind === "collaborates"` 时，`fromNode` 与 `toNode` 中**至少一端须为职能节点**；若两端均为工程节点，回 **`400 topology_invalid_collaboration_endpoints`**（杜绝工程间网状私连，跨工程横向协同统一经职能节点编排）。
3. **重边与纵横关系正交互斥**：
   - 若同向重边（或 `"collaborates"` 的反向对称边 `(toNodeId, fromNodeId, "collaborates")`）已存在 → **`409 topology_edge_duplicate`**；
   - 令 $G_{\text{sup}}$ 为全部 `"supervises"` 边构成的有向子图：若 `fromNodeId` 与 `toNodeId` 在 $G_{\text{sup}}$ 中已存在祖先/后代有向可达路径，则禁止再建立 `"collaborates"` 边；反之若两者已存在 `"collaborates"` 边，也禁止再建立使两者产生纵向祖先/后代关系的 `"supervises"` 边 → 违反回 **`409 topology_relation_conflict`**（保证任意一对直接相连节点的言行方向切片 `down / up / peer` 唯一确定）。
4. **纵向管辖子图零环路不变量（DAG 无环守卫）**：
   - 对候选 `"supervises"` 边 $u \to v$，在原 $G_{\text{sup}}$ 中执行从 $v$ 出发的确定性 BFS/DFS 寻路；
   - 一旦发现路径 $v = w_0 \to w_1 \to \dots \to w_k = u$，立即拒绝并返回 **`409 topology_cycle_detected`**，`details: { cyclePath: [u, ...pathFromVToU] }`（前端抽屉直接据此展示可读环路链）。
5. **最大层级深度不变量（`maxNodeDepth ≤ 4` ⇔ 纵向边跳数 `maxEdgeHops ≤ 3 === STALKER_DEFAULT_MAX_HOPS`）**：
   - 在无环图 $G'_{\text{sup}} = G_{\text{sup}} \cup \{u \to v\}$ 上按拓扑序精确定义每个节点的 1-基层级深度：
     $$\text{level}(x) = \begin{cases} 1, & \text{in\_deg}_{\text{sup}}(x) = 0 \\ 1 + \max_{(p \to x) \in E'_{\text{sup}}} \text{level}(p), & \text{in\_deg}_{\text{sup}}(x) > 0 \end{cases}$$
   - 对应的纵向管辖边跳数为 $\text{edgeHops}(x) = \text{level}(x) - 1$。
   - **硬上界**：全图任意节点必须满足 **`level(x) ≤ 4`**（即任意有向管辖链至多 **4 层节点 / 3 跳纵向边**，例如 `L1 全局总控 → L2 业务域主管 → L3 专项审查职能 → L4 工程叶子`，严格对齐 `@nexus/stalker` 的 `STALKER_DEFAULT_MAX_HOPS = 3`！）。
   - 若加入 $u \to v$ 后导致 $\max_x \text{level}(x) > 4$，立即拒绝并返回 **`409 topology_max_depth_exceeded`**，`details: { maxNodeDepth: 4, maxEdgeHops: 3, attemptedNodeDepth }`。

---

## 3. 自顶向下能力继承推导与受控派单编译（`T-0129`）

### 3.1 有效规约继承纯函数（`modules/agent-topology/lineage.ts`）

给定存活拓扑图与目标节点 `targetNodeId`（`project:<projectId>` 或 `func:<uuid>`），`computeEffectiveLineage(graph, targetNodeId)` 按以下确定性规则推导：

1. **启用态祖先诱导子图提取**：
   - 沿反向 `"supervises"` 边向上回溯，**仅穿透 `enabled === true` 的上级职能节点**（当某个职能节点被系统管理员置为 `enabled = false` 时，其自身及经由它的上游分支即刻暂停向下传导，无需删边即可实现热停用）。
2. **自顶向下唯一确定性拓扑序**：
   - 对所有命中的启用态祖先节点按四重稳定键升序排列：
     1. `level` 升序（`1 → 2 → 3 → 4`，数学保证任意上级严格排在其下级之前）；
     2. `ROLE_PRIORITY[functionalRole]` 升序（`executive: 0`, `domain_lead: 1`, `security_reviewer: 2`, `ops_inspector: 3`, `triage: 4`）；
     3. `sortOrder` 升序；
     4. `name.localeCompare(..., "zh-CN")` 升序，再以 `nodeId` 字典序兜底。
3. **规约与能力合并结果（`TopologyLineageView`）**：
   - `ancestors`：按上述自顶向下顺序排列的祖先链明细（每项含 `nodeId`、`name`、`functionalRole`、`domainCategory`、`level`、`distance`、`charterPrompt`、`inheritedSkills`）；
   - `peerCollaborators`：与 `targetNode` 通过 `"collaborates"` 直接相连且处于启用态的协同节点列表（含 `nodeId`、`kind`、`name`、`functionalRole`、`edgeId`、`label`）；
   - `effectiveSkills`：按 `ancestors` 自顶向下顺序（若 `targetNode` 本身为启用态职能节点，末尾合并其自身 `inheritedSkills`）去重保序合并后的 `string[]`；
   - `compiledCharter`：按自顶向下顺序将所有非空 `charterPrompt` 拼装为结构化规约文本块（格式：`[L<level> <角色中文名> · <节点名>]\n<charterPrompt>`，多段以 `\n\n` 连接；若均为空则为 `""`）。

### 3.2 受 `@nexus/stalker` `8×8` 言行矩阵与 `hop ≤ 3` 管辖的确定性派单（`dispatch.ts`）

`POST /api/v1/agent-topology/dispatch`（`admin` 级）严禁自然语言自由转发，严格按六步确定性流水线执行：

```mermaid
flowchart LR
  REQ["POST /agent-topology/dispatch"] --> G1["1. 节点存活与 enabled 校验"]
  G1 --> G2["2. hop <= 3 硬熔断校验 (409)"]
  G2 --> G3["3. 拓扑边寻址推导 down / up / peer (409)"]
  G3 --> G4["4. @nexus/stalker 8x8 矩阵与方向切片校验 (409)"]
  G4 --> G5["5. 解析执行落点 targetProjectId + 合并有效血缘规约 (422)"]
  G5 --> Q["6. queue.enqueueInternal + 发 agent-topology.task.dispatched"]
  Q --> DOWNSTREAM["自动汇入 Stalker 球权雷达 & Literature 因果案卷"]
```

`(拓扑边关系 → 言行方向 direction) × speechAct` 合法性真值表（完全由 `@nexus/stalker` 判定）：

| 拓扑边与派发方向 | 推导 `direction` | 允许派发的在途 `speechAct`（`201 / 200`） | 被 `@nexus/stalker` 拦截的 `speechAct`（回 `409 topology_speech_act_not_allowed`） |
|---|---|---|---|
| `fromNode --supervises--> toNode`（上级向下级派单） | `"down"` | **`"directive"`**（指令）、**`"query"`**（提问）、**`"opinion"`**（意见） | `"request"`、`"pledge"`、`"report"`、`"declare"`、`"expired"` |
| `fromNode <--collaborates--> toNode`（平级横向协同） | `"peer"` | **`"query"`**（提问）、**`"opinion"`**（意见）、**`"pledge"`**（承诺）、**`"report"`**（汇报） | `"directive"`（禁平级越权下令）、`"request"`、`"declare"`、`"expired"` |
| `toNode --supervises--> fromNode`（下级向上级呈报） | `"up"` | **`"request"`**（请示）、**`"report"`**（汇报）、**`"query"`**（提问）、**`"opinion"`**（意见）、**`"pledge"`**（承诺） | `"directive"`（禁反向对上级下令）、`"declare"`、`"expired"` |
| `fromNode` 与 `toNode` 无直接拓扑连线 | — | 无（一律拦截） | 全部回 **`409 topology_edge_required`** |
| 任意边但 `hop > 3`（请求允许传 `1..20` 整数供熔断器判定） | 任意 | 无（一律硬熔断拦截） | 全部回 **`409 topology_hop_limit_exceeded`** |

**执行落点与标准任务单编译规则**：
1. **目标队列工位 `targetProjectId`**：
   - 若 `toNode.kind === "project"`：`targetProjectId = toNode.projectId`；
   - 若 `toNode.kind === "functional"`：取 `toNode.hostProjectId`；若 `hostProjectId === null`（或所指工程已被删除），回 **`422 topology_target_missing_host_project`**（提示系统管理员先为该职能节点绑定承载执行的宿主工程）。
2. **结构化任务单文本编译（`compileTopologyDispatchText`）**：
   - 自动调用 `computeEffectiveLineage(graph, toNode.nodeId)` 获取目标节点继承链，生成确定性任务指令（总长安全控制在 `<= 18_000` 码点，严格低于队列 `20_000` 码点上限）：
     ```text
     [组织拓扑受控派单 · 指令 (directive) · 方向 down · 跳数 hop=1/3]
     派单路径：全局总控 (func:...) → 证书与签章工程 (project:...) [边类型：supervises]
     约定死线：2026-12-11T13:00:00.000Z（30 分钟）
     生效继承能力标签：secure-coding, audit-trail

     生效上级组织宪章规约：
     [L1 全局总控节点 · 全局总控]
     所有变更必须附可验证测试并严禁硬编码凭据。

     事项执行目标：
     核查导出接口的错误码一致性并提交回归测试。
     ```
3. **跨模块无共享事务入队与同案卷事件联动（严守铁律 7）**：
   - 在事务外调用 `queue.enqueueInternal({ projectId: targetProjectId, text: compiledText, priority: input.priority ?? "normal", source: "agent-topology", ...(input.dedupeKey ? { dedupeKey: input.dedupeKey } : {}), createdById: caller.id, traceId })`：
     - 若返回 `kind === "blocked"`（命中 9 类敏感凭据规则）：回 **`422 topology_text_blocked`**（`details: { hits }`），零事件写入；
     - 若返回 `kind === "created"` 或 `kind === "existing"`：立即向 `EventLog` 发射 `agent-topology.task.dispatched`（携带 `taskId: task.id`、`caseKey: "task:" + task.id`、`projectId: targetProjectId`、`fromNodeId`、`toNodeId`、`edgeId`、`edgeKind`、`direction`、`speechAct`、`hop`、`deadlineMinutes`、`deadlineAt`、`deduplicated`、`actorId: caller.id`、`title`、`summary`）并调用 `eventLog.notify()`！

---

## 4. HTTP 契约、两级权限门禁与领域事件表（`T-0129`）

### 4.1 9 条 HTTP 路由总表（纯数据声明，仅 `all` 与 `dev` 面挂载，`prod` 面回 `404`）

静态路径段 `dispatch`、`edges`、`projects`、`nodes` 互不冲突；`nodes/{nodeId}/lineage` 排在 `nodes/{nodeId}` 之前：

| # | 方法与路径 | `operationId` | 路由级 `x-auth` | 用例层细粒度权限与关键状态码 |
|---|---|---|---|---|
| 1 | `GET /api/v1/agent-topology` | `getAgentTopology` | `"admin"` | 系统管理员读取全系统职能节点、自动物化工程叶子、全部有效连线与汇总统计（`200 / 401 / 403 / 500`） |
| 2 | `POST /api/v1/agent-topology/dispatch` | `dispatchAgentTopologyTask` | `"admin"` | 受控拓扑派单：新建回 `201`，`dedupeKey` 幂等命中回 `200`；非法入参 `400`，缺节点 `404`，超跳数/无连线/节点停用/言行越权 `409`，未绑宿主工程或凭据安检拦截 `422`（`200 / 201 / 400 / 401 / 403 / 404 / 409 / 422 / 500`） |
| 3 | `POST /api/v1/agent-topology/edges` | `createAgentTopologyEdge` | `"admin"` | 新增 `"supervises"` 或 `"collaborates"` 边：通过 DAG 防环与 `depth <= 4` 校验回 `201`；自环/工程作管辖源/双工程协同回 `400`，缺端点 `404`，重边/纵横冲突/成环/超深回 `409`（`201 / 400 / 401 / 403 / 404 / 409 / 500`） |
| 4 | `DELETE /api/v1/agent-topology/edges/{edgeId}` | `deleteAgentTopologyEdge` | `"admin"` | 删除指定拓扑边回 `200 { ok: true }`；不存在回 `404`（`200 / 400 / 401 / 403 / 404 / 500`） |
| 5 | `GET /api/v1/agent-topology/projects/{projectId}/lineage` | `getProjectAgentTopologyLineage` | `"user"` | **两级管理员共享读口**：工程不存在回 `404`；系统管理员或本工程管理员（`isProjectAdmin`）回 `200 { lineage }`；对本工程有 `canEdit` 但非工程管理员回 `403 auth_forbidden`；无关用户回 `404 not_found`（严防工程存在性泄露，规格 P-11）（`200 / 400 / 401 / 403 / 404 / 500`） |
| 6 | `POST /api/v1/agent-topology/nodes` | `createAgentTopologyNode` | `"admin"` | 新建跨工程职能节点（`charterPrompt` 过 `inspection` 安检）：成功回 `201 { node, inspection? }`；重名回 `409 topology_node_name_taken`，凭据拦截回 `422`（`201 / 400 / 401 / 403 / 409 / 422 / 500`） |
| 7 | `GET /api/v1/agent-topology/nodes/{nodeId}/lineage` | `getNodeAgentTopologyLineage` | `"user"` | 通用节点血缘读口：当 `nodeId` 为 `project:<projectId>` 时复用第 5 条完全相同的两级管理员门禁；当 `nodeId` 为 `func:<uuid>` 时仅系统管理员可读（非系统管理员回 `403 auth_forbidden`，不存在回 `404`）（`200 / 400 / 401 / 403 / 404 / 500`） |
| 8 | `PATCH /api/v1/agent-topology/nodes/{nodeId}` | `updateAgentTopologyNode` | `"admin"` | 更新职能节点属性（至少提供 1 个字段；原值重发零写零事件幂等回 `200`；针对 `project:*` 回 `400 topology_project_node_immutable`）（`200 / 400 / 401 / 403 / 404 / 409 / 422 / 500`） |
| 9 | `DELETE /api/v1/agent-topology/nodes/{nodeId}` | `deleteAgentTopologyNode` | `"admin"` | 删除职能节点并同事务清理其全部关联边，回 `200 { ok: true, removedEdgeCount }`；针对 `project:*` 回 `400`（`200 / 400 / 401 / 403 / 404 / 500`） |

> [!IMPORTANT]
> 全部请求与响应 Schema 均采用 `z.strictObject`（`additionalProperties: false`），所有路由均走 `cookieSession`（确保全平台 OpenAPI 文档 `components.securitySchemes` 仍唯一为 `["cookieSession"]`）。

### 4.2 领域事件契约（`modules/agent-topology/events.ts`，`source: "agent-topology"`）

全部事件名严格匹配 `packages/contracts/src/events.ts` 三段式正则：

| 事件名 `type` | 触发时机与事务边界 | 核心 `payload` 字段 |
|---|---|---|
| `agent-topology.node.created` | 新建职能节点同事务落盘 | `nodeId`, `name`, `functionalRole`, `domainCategory`, `hostProjectId`, `enabled`, `actorId` |
| `agent-topology.node.updated` | 更新职能节点发生实质变更时同事务落盘 | `nodeId`, `name`, `functionalRole`, `enabled`, `actorId` |
| `agent-topology.node.deleted` | 删除职能节点同事务落盘 | `nodeId`, `name`, `removedEdgeCount`, `actorId` |
| `agent-topology.edge.created` | 新建拓扑边通过 DAG 守卫后同事务落盘 | `edgeId`, `fromNodeId`, `toNodeId`, `edgeKind`, `actorId` |
| `agent-topology.edge.deleted` | 删除拓扑边同事务落盘 | `edgeId`, `fromNodeId`, `toNodeId`, `edgeKind`, `actorId` |
| `agent-topology.task.dispatched` | `queue.enqueueInternal` 入队成功后写入并 `eventLog.notify()` | `dispatchId`, `taskId`, `caseKey` (`"task:<taskId>"`), `projectId`, `fromNodeId`, `toNodeId`, `edgeId`, `edgeKind`, `direction`, `speechAct`, `hop`, `deadlineMinutes`, `deadlineAt`, `deduplicated`, `actorId`, `title`, `summary` |

### 4.3 后端模块文件拆分预算与组合根接线

`modules/agent-topology/` 严格遵守单文件 `≤ 400` 行、`service.ts ≤ 300` 行铁律：

| 文件路径 | 预算行数 | 职责边界 |
|---|---|---|
| `modules/agent-topology/module.md` | ~80 行 | 模块卡：职责、0 常驻进程边界、9 条路由、6 类事件、2 张表、不做什么 |
| `modules/agent-topology/schema.ts` | ~70 行 | Drizzle 表定义：`agentTopologyNodes`、`agentTopologyEdges` |
| `modules/agent-topology/codes.ts` | ~90 行 | `AgentTopologyError` 与精确错误码枚举（`topology_cycle_detected`、`topology_max_depth_exceeded`、`topology_hop_limit_exceeded` 等） |
| `modules/agent-topology/schemas.ts` | ~260 行 | 纯数据 Zod 契约 Schema（仅依赖 `zod` 与 `@nexus/stalker`，零 DB I/O） |
| `modules/agent-topology/routes.ts` | ~220 行 | 9 条 HTTP 路由纯声明与 `agentTopologyContract` |
| `modules/agent-topology/events.ts` | ~110 行 | 6 类事件名常量与 Zod payload 校验 |
| `modules/agent-topology/dag.ts` | ~220 行 | 零 I/O 纯函数：DAG 环路检测（含 `cyclePath` 提取）、拓扑层级 `level ≤ 4` 计算、边端点与纵横互斥守卫 |
| `modules/agent-topology/lineage.ts` | ~160 行 | 零 I/O 纯函数：启用态祖先诱导子图、四重稳定拓扑序、`effectiveSkills` 与 `compiledCharter` 合并 |
| `modules/agent-topology/dispatch.ts` | ~230 行 | 受控派单流水线：`hop ≤ 3`、拓扑方向推导、`@nexus/stalker` `applyStalkerSteps` 言行校验、结构化任务单编译、入队与事件联动 |
| `modules/agent-topology/repo.ts` | ~180 行 | 唯一允许写 SQL 的仓储（含 `LOCK TABLE "agent_topology_edges" IN EXCLUSIVE MODE` 排他锁边写入与节点级联删边） |
| `modules/agent-topology/shared.ts` | ~140 行 | 外部只读/入队端口定义（`ProjectsPort`、`PortalPort`、`QueuePort`、`StalkerPort`、`InspectFn`）与图物化组装器 |
| `modules/agent-topology/service.ts` | ≤ 230 行 | 薄用例门面：全图组装、职能节点 CRUD、拓扑边增删、两级管理员血缘查询与受控派单委派 |
| `modules/agent-topology/index.ts` | ~150 行 | 模块唯一出口 `createAgentTopologyModule` |
| `modules/agent-topology/agent-topology.test.ts` | ~280 行 | L1 单元测试：覆盖 DAG 环路路径、4 层上限与第 5 层拦截、叶子禁管辖、多父血缘合并及停用阻断、`8×8` 三方向言行真值表与 `hop > 3` 熔断 |
| `apps/api/src/agent-topology-module.ts` | ~95 行 | 组合根无环接线 `wireAgentTopology`（`prod` 面传禁用队列占位口，非 `prod` 面注入真实 `projects / portal / queue / stalker / inspection / eventLog`） |
| `apps/api/src/agent-topology-contract.test.ts` | ~170 行 | L1 OpenAPI 契约测试：核验 9 条路由、`x-auth`、严格键集合与唯一 `cookieSession` 锁 |
| `apps/api/src/agent-topology-flow.integration.test.ts` | ~290 行 | L2 集成测试：覆盖 `prod` 面全路由 `404`、节点与边 CRUD、并发/显式成环 `409`、`depth > 4` `409`、两级管理员血缘隔离（零存在性泄露）、受控派单（合法 `down/directive` 与 `peer/query` 成功、越权 `peer/directive` 与 `hop=4` `409`）、工程删除零外键阻塞，以及下游 `Stalker` 球权项与 `Literature` 同 `task:<taskId>` 案卷自动归并 |

---

## 5. 前端组织拓扑编排画布与两级管理员体验设计（`T-0130`）

### 5.1 侧栏挂载、路由视角同步与三角色分流

1. **侧栏与视角挂载（衔接 Wave 4 `T-0124`）**：
   - 在 `DEV_NAV_GROUPS`（`研发中枢`）的 **`平台`** 组新增条目：`{ to: "/agent-topology", label: "组织拓扑", icon: GitFork /* 或 Workflow, lucide-react 线性图标 */, exact: false, projectAdminAllowed: true }`（复用 `T-0124` 已在 `sidebar-nav-groups.ts` 定义的 `projectAdminAllowed?: boolean`，不新增自定义字段以避免与并行 `T-0128` 冲突；由于 `PORTAL_NAV_GROUPS` 与 `DEV_NAV_GROUPS` 已按 `perspective` 隔离，在 `app-sidebar.tsx` 将 `projectAdminAllowed` 的可见条件泛化为 `isAdmin || administered.hasAnyAdministeredProject`；不挂轮询角标，对无管辖工程普通用户隐藏）；
   - 在 `nav-perspective.ts` 将 `/agent-topology` 列入研发专属前缀，确保在 `faceMode === "all"` 下访问 `/agent-topology` 自动同步侧栏分段切换器至 **`研发中枢`**；
   - `PORTAL_NAV_GROUPS`（`应用门户` / `prod` 面）不挂载该项。
2. **`/agent-topology` 三角色零越权分流（`apps/web/src/routes/agent-topology.tsx`）**：
   - **`faceMode === "prod"`**：`beforeLoad` 立即 `throw redirect({ to: "/apps", replace: true })` 且组件首行 `if (faceMode === "prod") return null`，发出 **0** 条 `/api/v1/agent-topology*` 请求；
   - **系统管理员（`me.data.isAdmin === true`）**：挂载 `<TopologyAdminWorkspace />`，拉取 `GET /api/v1/agent-topology` 渲染完整分层泳道编排画布与右侧四页签抽屉；
   - **工程管理员（`!me.data.isAdmin && administered.hasAnyAdministeredProject`）**：挂载 `<TopologyProjectLineageView />`，仅调用 `GET /api/v1/agent-topology/projects/{projectId}/lineage` 展示所辖工程的只读组织血缘与横向协同关系，发出 **0** 条 `admin` 级请求（零 `403`）；
   - **无管辖工程普通用户**：直接渲染 `<AdminRequired title="组织拓扑" />`，发出 **0** 条拓扑 API 请求。

### 5.2 分层泳道式组织结构图、纯语义令牌 SVG 连线与 `430×932` 紧凑树

1. **宽屏三层泳道式组织结构图（`>= 768px`，`hidden md:block`）**：
   - 顶部汇总指标条展示：启用职能节点数、在册工程叶子数、管辖边 / 协同边计数、当前最大层级深度 `L<max>/4`（及 `0 常驻守护进程 · 按需队列唤醒` 状态说明）与「新建职能节点」「发起受控派单」主次操作按钮。
   - 画布主体 `<div ref={canvasRef} className="relative space-y-6">` 纵向划分为三条清晰泳道面板：
     - **第一泳道（顶层 · 全局总控与跨工程横向职能）**：排布 `executive`、`triage`、`security_reviewer`、`ops_inspector` 职能节点卡片；
     - **第二泳道（中层 · 业务域主管）**：排布 `domain_lead` 职能节点卡片（展示负责业务域徽标、继承/声明能力标签数、下辖节点数）；
     - **第三泳道（底层 · 在册工程叶子节点 · 按业务域自动分组）**：按工程的门户 `domainCategory`（五大价值链预设优先 + 自定义分组 + `未分组工程`）自动分栏排布所有工程节点卡片，每张工程卡实时叠加 **`在途队列 openQueueCount`**（及 `在途追溯 activeStalkerCount`）、**`待接球 pendingBallCount`**、**`超期违约 overdueCount`** 状态徽标（严格采用 §2.1 聚合谓词；全零时显示 `text-caption text-ink-3` `静默待命`）。
   - **纯 SVG 语义连线叠加层（100% `styles.css` 具名类，零 `#hex`、零 `px`、零内联 `style`）**：
     - 画布内叠放 `<svg aria-hidden="true" viewBox={viewBox} className="pointer-events-none absolute inset-0 size-full overflow-visible">`，通过 `ResizeObserver` 读取各节点卡片 `data-node-id` 锚点相对于 `canvasRef` 的几何坐标生成三次贝塞尔 `<path d="M ... C ..." />`（坐标仅出现在 SVG `viewBox` 与 `d` 数值属性中，**严禁任何 `style={{ ... }}`、硬编码 `#hex`/`rgb` 或 `px` 字符串**）；
     - 连线颜色与线宽全部走 `styles.css` 语义类 + `stroke="currentColor"`：
       - `"supervises"`（纵向管辖继承边，实线）：默认 `className="fill-none stroke-1 text-border-strong"`，与当前选中节点关联的血缘边高亮为 `className="fill-none stroke-2 text-primary"`；
       - `"collaborates"`（横向平级协同边，虚线 `strokeDasharray="4 4"`）：默认 `className="fill-none stroke-1 text-ink-4"`，选中关联时高亮为 `className="fill-none stroke-2 text-primary"`；
     - 每张节点卡底部同时渲染可访问语义关系摘要（如 `上级 1 · 下辖 3 · 协同 1`），保障键盘与读屏器用户无需依赖视觉连线即可完整感知拓扑结构。
2. **窄屏 `430×932`（`< 768px`，`md:hidden`）零溢出紧凑层级树（`TopologyCompactTree`）**：
   - `< 768px` 下自动隐藏宽屏多列泳道与 SVG 浮层，切换为垂直缩进层级树（`<ul role="tree" aria-label="组织拓扑层级树">`）：从 `level === 1` 根职能节点向下按 `"supervises"` 边递归展开子节点（左边框 `border-l border-border-strong pl-3` 表达层级，附 `L1..L4` 徽标与行内 `协同：...` 标签），底部单独归组展示尚未挂载上级的独立工程叶子节点；所有行容器设 `min-w-0` + `flex-wrap`，确保 `430×932` 视口下 `scrollWidth <= innerWidth` 零横向滚动条。

### 5.3 右侧属性与编排抽屉（`TopologyDrawer`）

基于 `@nexus/ui-kit` `<Dialog>`（`className="my-0 mr-0 ml-auto max-h-dvh w-full max-w-full p-2 sm:max-w-lg sm:p-4"`，`Escape` 关闭并归还焦点，零浏览器原生弹窗），提供四个紧凑分段页签：

1. **`节点属性`**：新建或编辑跨工程职能节点（名称、五类角色选择、五大企业业务域快捷芯片 + 自定义输入、`charterPrompt` 宪章摘要、`inheritedSkills` 标签输入、可选 `hostProjectId` 宿主工程下拉、`enabled` 启停开关），以及基于 `ConfirmButton` 的两步确认删除；选中工程节点时展示只读实时聚合指标与跳往 `/dev?project=<id>`、`/stalker` 的快捷入口。
2. **`拓扑连线`（含客户端即时防环与超深提示）**：展示选中节点的入边与出边清单（支持一键移除），并提供新增管辖/协同连线表单。表单在选择候选连线端点时**实时运行纯函数 `previewEdgeGuard(nodes, edges, candidate)`**——若发现将构成有向环路、超出 4 层深度上限、工程叶子作管辖源或纵横关系冲突，立即在表单内常显 `<Notice tone="warn">` 提示具体环路链（如 `将形成管辖环路：全局总控 → 研发域主管 → 全局总控`）并禁用提交按钮；后端返回 `409` 时经 `failureOf` 常显错误与 `requestId`。
3. **`继承规约链`**：调用 `GET /api/v1/agent-topology/nodes/{nodeId}/lineage`，按 `L1 → L2 → ...` 顺序透明展示每一级启用态上级的角色、名称、宪章规约摘要与技能标签，底部展示合并去重后的 `effectiveSkills` 与编译预览 `compiledCharter`（与工程管理员只读视图共用同一套 `<TopologyLineagePanel />` 组件）。
4. **`受控派单演练`**：选择已连线的 `fromNodeId → toNodeId`（自动识别边类型与 `down / peer / up` 言行方向，展示 `@nexus/stalker` 合法言行步集合，同时支持输入 `hop` 演练 `hop <= 3` 守卫）、填写事项执行目标 `goalSummary` 与死线分钟数 `deadlineMinutes`，调用 `POST /api/v1/agent-topology/dispatch`；派发成功后常显回执卡片（含 `taskId`、`caseKey`、`speechAct`、`deadlineAt`）及一键跳转 `/stalker`（待我接球）与 `/literature`（文献馆）核验下游因果链的深链按钮。

### 5.4 前端文件拆分与行数预算表（全部严格 `≤ 240` 行，硬红线 `≤ 300` 行）

| 文件路径 | 动作 | 预算行数 | 职责说明 |
|---|---|---|---|
| `apps/web/src/components/sidebar-nav-groups.ts` / `app-sidebar.tsx` | 修改 | ≤ 180 行 | 在 `研发中枢 -> 平台` 组挂载 `/agent-topology`（`组织拓扑`，系统管理员与工程管理员可见） |
| `apps/web/src/lib/nav-perspective.ts` | 修改 | ≤ 130 行 | 将 `/agent-topology` 登记入研发专属路由自动同步 `研发中枢` 视角 |
| `apps/web/src/lib/agent-topology.ts` | 新增 | ≤ 220 行 | 契约类型别名、中文术语映射、三层泳道分组、客户端即时 DAG 防环与 `depth ≤ 4` 预检纯函数 |
| `apps/web/src/lib/agent-topology.test.ts` | 新增 | ≤ 170 行 | 前端纯逻辑单测：泳道归类、客户端即时防环/超深预检、言行方向筛选 |
| `apps/web/src/lib/use-agent-topology.ts` | 新增 | ≤ 235 行 | 拓扑查询、节点/连线增删改、血缘查询与受控派单状态钩子 |
| `apps/web/src/routes/agent-topology.tsx` | 新增 | ≤ 160 行 | `prod` 重定向守卫、三角色分流（系统管理员工作台 / 工程管理员只读血缘 / 普通用户 `AdminRequired`） |
| `apps/web/src/components/agent-topology/topology-swimlane-canvas.tsx` | 新增 | ≤ 225 行 | `>= 768px` 三层泳道画布与 `ResizeObserver` 纯语义类名 SVG 贝塞尔连线层 |
| `apps/web/src/components/agent-topology/topology-node-card.tsx` | 新增 | ≤ 155 行 | 职能节点卡与自动物化工程叶子卡（含队列/待接球/违约徽标与无障碍关系摘要） |
| `apps/web/src/components/agent-topology/topology-compact-tree.tsx` | 新增 | ≤ 165 行 | `< 768px`（`430×932`）零横向溢出紧凑层级树视图 |
| `apps/web/src/components/agent-topology/topology-drawer.tsx` | 新增 | ≤ 170 行 | 右侧 `<Dialog>` 属性与编排抽屉外壳及四页签切换 |
| `apps/web/src/components/agent-topology/topology-node-form.tsx` | 新增 | ≤ 215 行 | 职能节点新建/编辑表单与 `ConfirmButton` 两步删除 |
| `apps/web/src/components/agent-topology/topology-edges-tab.tsx` | 新增 | ≤ 195 行 | 节点连线清单、新增连线表单与即时防环/超深行内提示 |
| `apps/web/src/components/agent-topology/topology-lineage-panel.tsx` | 新增 | ≤ 165 行 | 自顶向下继承规约链、`effectiveSkills`、`compiledCharter` 与协同节点展示面板 |
| `apps/web/src/components/agent-topology/topology-dispatch-form.tsx` | 新增 | ≤ 200 行 | 受控派单演练表单与派单结果 `/stalker`、`/literature` 深链回执 |
| `apps/web/src/components/agent-topology/project-lineage-view.tsx` | 新增 | ≤ 150 行 | 工程管理员专属只读组织血缘页（零 `admin` 接口调用） |
| `apps/web/e2e/agent-topology.spec.ts` | 新增 | ≤ 245 行 | Playwright E2E：覆盖 `prod` 重定向零泄漏、三角色权限隔离（零探测 403）、建树与即时防环、继承规约链、受控派单汇入 `Stalker`/`Literature` 及 `430×932` 紧凑树零溢出 |
