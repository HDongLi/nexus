# 提案：全系统职能 Agent 组织拓扑编排画布（0 常驻进程声明式组织树 + 规约向下继承 + 受控言行矩阵派单）（Wave 5C）

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-11 |
| 状态 | 规格与任务卡定稿（Wave 5C：`T-0129` 后端正交模块 `modules/agent-topology`、迁移 `0038` 与受控派单契约 → `T-0130` 前端 `/agent-topology` 组织拓扑编排画布及 Playwright 端到端测试） |
| 依据 | [`docs/charter.md`](../../charter.md)（§2.4 产品五原则、§3.3 P1–P12、§11 实弹条款）、[`docs/adr/0004-视觉语言.md`](../../adr/0004-视觉语言.md)、[`docs/architecture/workspace.dsl`](../../architecture/workspace.dsl)（`D1-1` `8×8` 言行状态转移网、`D1-2` Stalker 中心球权总账、`E1-8` 控制芯核防循环硬熔断） |
| 前序衔接 | Wave 1..3（`T-0113..T-0122`：`@nexus/stalker` `8×8` 矩阵核、`modules/stalker`、`modules/literature`、`modules/cybernetics`）、Wave 4（`T-0123..T-0124`：`portal` 企业业务域 `category` 与 `[应用门户 \| 研发中枢]` 双视角侧栏）、Wave 5A/5B（`0036..0037` 顺延至本包预分配迁移 `0038_agent_org_topology.sql`） |
| 设计与任务卡 | [`design.md`](design.md)、[`tasks.json`](tasks.json) |

## 1. 背景与要解决的结构性问题

随着平台内托管与在研工程数量增长，跨工程治理（全局研发宪章对齐、业务域公共能力标签复用、跨工程意见分诊、安全合规审查、跨机可用性巡检）如果停留在「单工程各自维护提示词」或引入「多常驻智能体自由自然语言传话」，会同时陷入两种反模式：

1. **多常驻守护进程与自由闲聊黑盒**：传统多智能体框架为每个组织角色常驻独立守护进程，依靠自然语言层层转述任务。这既在空闲期持续消耗进程与上下文配额，又容易产生无限反问死循环、职责漂移与不可审计的私聊黑盒，违背 [`docs/charter.md`](../../charter.md) §2.4「为做事的人服务、人始终在环上」与 §11 第 15 条「不留永生线程」原则。
2. **组织级规约与工程执行工位脱节**：平台已具备在册工程（`modules/projects`）、门户业务域分类（`modules/portal` `category`）、任务队列（`modules/queue`）以及 `@nexus/stalker` `8×8` 言行状态转移矩阵与 `hop ≤ 3` 硬熔断底座，但缺少一层**零常驻开销的声明式组织拓扑层**来回答两件事：
   - **规约与能力如何自顶向下确定性继承**：工程管理员如何透明看到本工程从「全局总控节点 → 业务域主管节点」继承了哪些职责宪章与公共能力声明；
   - **跨节点协作如何按确定性契约派单**：系统管理员如何沿着经数学无环校验的拓扑边，在 `@nexus/stalker` `8×8` 方向切片与 `hop ≤ 3` 硬熔断管辖下，编译结构化任务单投递到目标工程队列工位，并自动纳入 `Stalker` 球权雷达与 `Literature` 文献馆因果案卷。

## 2. 核心产品与架构决策

### 2.1 从确定性工具出发重构组织：0 常驻进程声明式拓扑

新建独立正交业务模块 **`modules/agent-topology`**（包名 `@nexus/agent-topology`），严格挂载于 `all` 与 `dev` 面（纯 `prod` 面不挂载，统一回 `404`）：

- **0 常驻守护进程开销**：全部拓扑节点与连线均为 PostgreSQL 中的纯声明式元数据。模块内部**零后台轮询循环、零常驻会话进程、零自然语言闲聊中继**，仅在查询血缘或触发受控派单时按需唤醒目标工程队列工位。
- **两类拓扑节点**：
  1. **自动物化工程节点（`kind: "project"`，规范标识 `project:<projectId>`）**：平台在册的每个工程天然物化为一个确定性的工程叶子节点，实时聚合工程显示名、门户业务域 `category`、在途队列任务数以及 `Stalker` 活跃事项/待接球/超期违约计数。无需手工重复建节点；新建或删除工程实时反映在拓扑图中，且对 `projects` 表零外键阻塞。
  2. **系统管理员编排的跨工程职能节点（`kind: "functional"`，规范标识 `func:<uuid>`）**：支持五类现代组织职能角色——`"executive"`（全局总控节点）、`"domain_lead"`（业务域主管节点）、`"triage"`（跨工程分诊节点）、`"security_reviewer"`（安全合规审查节点）、`"ops_inspector"`（跨机可用性巡检节点）；绑定节点名称、业务域标签 `domainCategory`、职责宪章摘要 `charterPrompt`（入库过 `inspection` 凭据安检）、公共能力声明列表 `inheritedSkills`、可选承载宿主工程 `hostProjectId` 与启停开关 `enabled`。

### 2.2 两类有向连接边与有向无环图（DAG）数学守卫

- **`"supervises"`（管辖继承边：上级职能节点 → 下级职能节点或工程节点）**：
  - 工程节点严格作为纵向管辖树叶子（禁止工程节点作为 `"supervises"` 的起点）；
  - 每次写入在排他事务内强制执行纯函数 **DAG 零环路检测**与**最大层级深度校验（节点层级深度 `≤ 4`，等价于纵向管辖边跳数 `≤ 3`，严格对齐 `@nexus/stalker` 纵向跳数边界 $h \le H = 3$）**，违反分别回 `409 topology_cycle_detected`（携带环路路径 `cyclePath`）或 `409 topology_max_depth_exceeded`。
- **`"collaborates"`（横向协同边：职能节点 ↔ 职能节点或工程节点）**：
  - 至少一端须为跨工程职能节点，且禁止与同一对节点间的纵向管辖祖先/后代关系重叠，精确对应 `@nexus/stalker` 的 `peer`（`↔`）方向切片。

### 2.3 确定性规约向下继承与受 `@nexus/stalker` 管辖的标准派单

1. **两级管理员透明血缘查询**（`GET /api/v1/agent-topology/projects/{projectId}/lineage` 与 `GET /api/v1/agent-topology/nodes/{nodeId}/lineage`，路由级 `user` + 用例层两级管理员门禁）：
   - 沿已启用（`enabled === true`）的纵向 `"supervises"` 祖先链自顶向下按拓扑层级确定性合并上级 `charterPrompt` 与 `inheritedSkills`；
   - **系统管理员**可读写全局拓扑与任意节点血缘；**工程管理员**可只读查看所辖工程的组织拓扑血缘与横向协同关系（无关工程回 `404` 严防存在性泄露，零探测性 `403` 请求）。
2. **受 `8×8` 言行矩阵与 `hop ≤ 3` 管辖的确定性任务派发**（`POST /api/v1/agent-topology/dispatch`，`admin` 级）：
   - 强制校验 `hop <= 3`（超限回 `409 topology_hop_limit_exceeded`）、存在有效拓扑连线且两端节点均处于启用状态；
   - 由拓扑边推导组织言行方向（沿 `"supervises"` 向下为 `"down"`、沿 `"supervises"` 向上为 `"up"`、沿 `"collaborates"` 横向为 `"peer"`），直接调用 `@nexus/stalker` 纯函数校验 `(direction, speechAct)` 在 `8×8` 矩阵与三维方向切片中的合法性（如沿 `"supervises"` 向下派发 `"directive"` 指令、沿 `"collaborates"` 横向发起 `"query"` 或 `"opinion"`；跨方向越权如沿 `"collaborates"` 下达 `"directive"` 一律回 `409` 拦截）；
   - 通过校验后自动合并目标节点有效继承规约，调用 `modules/queue` `enqueueInternal(source="agent-topology")` 投递结构化任务单，并向 `EventLog` 发射携带同一 `taskId` 与 `caseKey: "task:<taskId>"` 的 `agent-topology.task.dispatched` 事件，零侵入自动汇入 `Stalker` 球权雷达与 `Literature` 文献馆因果案卷。

### 2.4 分层泳道可视化编排画布与右侧属性抽屉（`/agent-topology`）

- 新增前端路由 **`/agent-topology`**，挂载至 `研发中枢` → `平台` 分组（对系统管理员提供完整可视化编排与受控派单演练；对工程管理员提供所辖工程只读组织血缘视图；纯普通用户展示 `AdminRequired` 挡板且零越权请求；`prod` 面 `beforeLoad` 立即重定向至 `/apps` 零泄漏）。
- **宽屏三层泳道式组织结构图 + 纯 SVG / 语义连线**：顶层（全局总控与跨工程横向职能节点）→ 中层（业务域主管节点）→ 底层（按业务域自动分组的在册工程叶子节点，叠加实时在途队列/待接球/超期违约状态徽标）；SVG 连线 100% 采用 `packages/ui-kit/src/styles.css` 语义类名与 `currentColor`，零硬编码 `#hex`/`px`、零内联 `style`；`< 768px`（`430×932`）自动切换为紧凑层级树视图零横向溢出。
- **右侧属性与编排抽屉**：四页签（`节点属性`、`拓扑连线` 带客户端即时防环与超深提示、`继承规约链`、`受控派单演练` 带直达 `/stalker` 与 `/literature` 深链），全部前端单文件严格 `≤ 300` 行。

## 3. 任务卡 DAG 与范围划分

```mermaid
flowchart LR
  BASE["main 基线 + 预分配迁移序 0038"]
  T0129["T-0129 (agent-topology 后端与契约): 0038 迁移 + DAG/血缘/言行派单 + 组合根与契约"]
  T0130["T-0130 (web 前端与 E2E): /agent-topology 泳道画布 + 右侧编排抽屉 + 只读血缘 + E2E"]
  BASE --> T0129 --> T0130
```

| 任务卡 | 依赖（`depends_on`） | 归属范围（`scope`） | 核心交付物 |
|---|---|---|---|
| **`T-0129`** | `[]` | `modules/agent-topology/**`、`apps/api/drizzle/*0038*`、`apps/api/drizzle/meta/_journal.json`、`apps/api/package.json`、`apps/api/src/*agent-topology*`、`apps/api/src/{compose,compose-types,compose-bindings,contract-sources}.ts`、`packages/api-client/**` | 迁移 `0038_agent_org_topology.sql`（`idx: 38`）、`modules/agent-topology`（DAG 防环与 `depth ≤ 4` 守卫、自顶向下规约继承、`@nexus/stalker` 言行方向校验 + `hop ≤ 3` 派单编译）、组合根 `all`/`dev` 挂载、`pnpm contracts` 生成物与 L1/L2 测试 |
| **`T-0130`** | `["T-0129"]` | `apps/web/src/components/*sidebar*`、`apps/web/src/components/agent-topology/**`、`apps/web/src/routes/agent-topology.tsx`、`apps/web/src/routeTree.gen.ts`、`apps/web/src/lib/nav-perspective*`、`apps/web/src/lib/*agent-topology*`、`apps/web/e2e/agent-topology.spec.ts` | `/agent-topology` 路由与 `研发中枢 -> 平台` 侧栏入口、三层泳道图 + 纯语义令牌 SVG 连线、`< 768px` 紧凑层级树、右侧编排与派单演练抽屉、工程管理员只读血缘视图及 `agent-topology.spec.ts` E2E |

## 4. 非目标（本变更明确不做）

- **不启动任何常驻 Agent 守护进程或后台轮询线程**：组织节点平时 `0` 进程开销，不维护跨节点自然语言多轮闲聊通道。
- **不直接读写其他模块的数据库表、不添加跨模块阻塞工程删除的 SQL 外键**：跨模块只经组合根显式注入只读/入队端口交互，删除工程永不被拓扑表阻塞。
- **不在纯生产面（`NEXUS_FACE_MODE=prod`）开放组织拓扑路由或界面**：`prod` 面 API 恒回 `404`，前端路由 `beforeLoad` 立即跳回 `/apps`。
- **不引入任何第三方流程图/画布重型库（如 React Flow / D3 / Cytoscape）**：完全基于 React 语义布局、原生 SVG 锚点曲线与 `@nexus/ui-kit` 原生组件实现，零新增第三方运行时依赖。
