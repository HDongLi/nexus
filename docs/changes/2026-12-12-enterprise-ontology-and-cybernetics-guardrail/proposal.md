# 提案：企业纯粹客观本体深化与控制芯核统一护栏（Wave 7）

> 日期：2026-12-12
> 状态：已拍板（Wave 7 架构规格与分片任务卡 `T-0133..T-0138`）
> 关联架构视图：`docs/architecture/workspace.dsl`、`docs/charter.md`、`docs/adr/0004-视觉语言.md`

## 1. 背景与问题诊断

在前序波次落地「在途球权计分牌（`modules/stalker`）」「三层分面文献馆（`modules/literature`）」「控制芯核（`modules/cybernetics`）」「两级能力与 MCP 安全接入网关（`modules/mcp-gateway`）」与「智能体组织拓扑（`modules/agent-topology`）」以及三工作区物理隔离（`/apps`、`/dev`、`/cybernetics` 控制台）之后，平台的研发协同与运行时治理骨架已经成型。但以**休谟法则（Hume's Law：`Is` 事实判断与 `Ought` 规范裁决物理分离）**、**DEMO 企业本体论（组织责任主体与技术执行机制分离、嵌套并发事务树）**以及**OCEL 2.0 对象中心过程挖掘**三把标尺审视现仓代码，仍存在四处结构性缺口：

1. **客观实体缺少独立语义本体与对象对对象（`O2O`）关系图，且必须严防「本体夹带权限规则」**：
   文献馆的 `literature_case_objects` 目前只记录「某宗事件案卷触及了哪些对象（`E2O`）」，平台尚无一套独立持久化的**客观实体延续体（Continuant）状态账本与对象间拓扑关系图（`O2O`）**，也没有统一的 `nx://<type>/<id>` 规范实体 URI 与工具客观物理可变性分类（`read_only` / `reversible_write` / `critical_write`）。与此同时，架构上必须钉死红线：**本体层只陈述客观事实（`Is`），绝不承载任何权限白名单、拦截策略或审批状态**。
2. **高危 MCP 工具调用缺少控制芯核统一护栏，且必须严防多头策略引擎**：
   `modules/mcp-gateway` 的 `POST /api/v1/mcp-gateway/rpc`（`tools/call`）目前仅对入参与返回体执行九类敏感凭据扫描和速率限制，尚未依据工具对外部世界造成的物理副作用等级接入阻断或人工确认闭环。若在 `mcp-gateway` 或 `agent-topology` 内部私设工具白名单或独立审批表，将形成分裂的第二套策略引擎，破坏 `modules/cybernetics` 作为全站唯一规范裁决中枢（`Ought`）的正交性。
3. **`Stalker` 球权模型混同「组织责任主体」与「技术执行管道」，且缺少道义违约二分与在途父子嵌套事务树**：
   `stalker_items.ball_kind` 现把 `'project_queue'`、`'sandbox_session'` 两类技术执行载体与 `'system_admin'`、`'project_admin'`、`'submitter'` 等组织责任角色并列，造成「技术队列在排队，组织责任人却从计分牌上消失」的 DEMO 范畴混同；死线扫描器把「从未接单立约便放到超时」与「已立下 `pledge` 承诺却跳票」混为同一种 `expired`，缺少道义违约性质二分；此外，`parent_item_id` 仅在退回重开新周期时做历史串联，尚未支持在途父单派生并发子请示（`request`）/ 子提问（`query`）并在全部子单结案后自动唤醒父单的嵌套事务树。
4. **文献馆单列覆盖抹平了「立项意图过程相变」历史，且单字符串业务域无法表达跨工程共归属**：
   `literature_cases.intent_genre` 在发生单调升格（例如 `evolution → incident`）或人工校准时直接覆写原列，建卷首帧的初始意图永久丢失，无法从历史案卷中统计 `5×5` 实证意图相变概率矩阵；同时单列 `business_domain` 在跨工程协同案卷中只能保留首个工程的业务域，丢失跨业务域共归属事实。

## 2. 核心架构决策（零偏离）

### 2.1 总原则：休谟法则（`Is` vs `Ought`）物理隔离矩阵

| 层次与模块 | 哲学定位 | 只允许承载的内容 | 严禁越界触碰的内容 |
|---|---|---|---|
| **客观语义本体**<br>`packages/ontology` + `modules/ontology` | 纯粹 `Is`（世界是什么） | `nx://<type>/<id>` 规范实体 URI、10 类客观实体延续体状态与快照、6 类 `O2O` 关系谓词、工具客观物理可变性枚举（`read_only \| reversible_write \| critical_write`）、基于 `EventLog` 的幂等投影与只读图查询 | **零权限规则、零拦截逻辑、零审批状态、零写操作控制接口** |
| **能力与接入网关**<br>`modules/mcp-gateway` | 能力目录 + 传输执行点 | 登记 Skill 与 MCP 服务器的客观物理标签 `mutability` 与关联对象类型 `targetObjectTypes`；在 JSON-RPC `tools/call` 入口向控制芯核请求裁决并物理执行放行或拦截响应 | **绝不私设策略规则表、角色白名单或独立审批单** |
| **智能体组织拓扑**<br>`modules/agent-topology` | 组织结构 + 客观时限事实 | 工程/职能节点的上下级督导边、横向协同边、章程继承链、客观岗位接球响应时限 `response_sla_seconds`（派单入 `stalker` 时折算为初始接球死线） | **零工具权限白名单、零拦截引擎、零审批流** |
| **控制芯核**<br>`modules/cybernetics` | 全站唯一 `Ought`（允许/禁止/必审） | 读取工具客观 `mutability` 标签、目标对象类型、工程与令牌作用域及后台可配置护栏规则，统一裁决 `allow` / `deny`（代码级硬阻断） / `require_approval`（停靠 `cybernetics_approvals` 待系统管理员批准后同作用域重试放行），并记入 `cybernetics_evaluations` 审计流 | 不侵入 `mcp-gateway` 或 `ontology` 私有表，通过组合根窄闭包向网关提供裁决端口 |

### 2.2 四大功能支柱

1. **支柱 A · 客观语义本体（`packages/ontology` + `modules/ontology`）**：
   - 新建零业务依赖基础包 `packages/ontology`（`@nexus/ontology`，仅依赖 `zod`），统一导出 `nx://<type>/<id>` 解析/构造/校验纯函数（覆盖 `project`、`host`、`release`、`feedback`、`sandbox`、`ai_route`、`mcp_server`、`skill`、`agent_role`、`external` 十类实体）、六类 `O2O` 关系谓词（`deployed_on`、`bound_to`、`governed_by`、`exposes_tool`、`routes_via`、`collaborates_with`）与 `ONTOLOGY_TOOL_MUTABILITIES` Schema。
   - 新建正交持久化模块 `modules/ontology`（`@nexus/ontology-module`，仅在 `all`/`dev` 面挂载并启动后台游标，`prod` 面回 `404` 且零定时器），管理 `ontology_cursors`、`ontology_objects`、`ontology_object_snapshots`、`ontology_edges` 四张私有表（零跨模块 SQL 外键）；订阅 `EventLog` 幂等物化跨模块实体与 `O2O` 关系边（删除或解绑事件平滑置 `lifecycle_state = 'retired'`），对外提供 `/summary`、`/objects`、`/objects/{objectType}/{objectId}` 三条只读 API。
2. **支柱 B · `Stalker` DEMO 角色/执行管道剥离、道义违约二分与父子嵌套事务树（`@nexus/stalker` + `modules/stalker`）**：
   - 将 `ball_kind` 纯化为组织责任主体 `'system_admin' | 'project_admin' | 'agent_role' | 'submitter' | 'none'`，新增正交列 `execution_stage`（`'idle' | 'queued' | 'in_sandbox' | 'awaiting_child'`），原队列待派与沙盒运行平滑映射为 `ballKind: 'agent_role'` + 对应 `executionStage`，并消费 `agent-topology.task.dispatched` 的岗位 SLA 死线。
   - 保持 `8×8` 言行状态转移矩阵与 $N=(I-Q)^{-1}$ 高斯消元吸收马尔可夫核完全不变，新增 `has_pledged: boolean` 与 `breach_kind: 'unaccepted_timeout' | 'pledge_breach' | null`，吹哨事件 `stalker.item.overdue` 同步携带 `breachKind`。
   - 激活 `parent_item_id` 在途并发嵌套事务树：新增 `POST /api/v1/stalker/items/{itemId}/subitems` 支持在途父单派生子请示（`request`）/ 子提问（`query`），派生时父单保留主责任角色且**不消耗父单 `hop_count`**、`execution_stage` 置 `'awaiting_child'`；当父单下全部子单进入 `declare` 吸收终态时同事务自动唤醒父单并发射 `stalker.subitem.settled`。
3. **支柱 C · 文献馆过程相变双轨、多业务域数组与 `nx://` 对象穿透（`modules/literature`）**：
   - `literature_cases` 新增 `origin_intent`（建卷首帧永久锁定初始意图，后续自动单调升格或管理员校准只更新当前 `intent_genre`）与 `business_domains: jsonb`（`string[]`，跨工程关联自动去重合并多业务域，保留主 `business_domain` 并升级 `businessDomain` 检索与分面统计命中数组任一元素）。
   - `literature_case_objects` 扩展支持全部 10 类本体对象并持久化规范 `object_uri`（`nx://<object_type>/<object_id>`）。
   - 单调升格时自动写入不可篡改相变审计条目，并在 `GET /api/v1/literature/facets` 中新增 `5×5` 实证意图相变矩阵 `phaseMatrix`（5×5 频次矩阵、行归一化条件相变概率矩阵与跨态升格总卷数）。
4. **支柱 D · 控制芯核全站统一工具护栏闭环（`modules/cybernetics` × `modules/mcp-gateway` × `modules/agent-topology`）**：
   - `mcp-gateway` 全局与工程级 Skill / MCP 服务器表新增客观标签 `mutability`（Skill 默认 `'read_only'`，MCP 服务器默认 `'reversible_write'`）与 `target_object_types`，创建/更新接口与领域事件同步携带。
   - `agent-topology` 职能节点补充可选客观岗位接球时限 `response_sla_seconds`（`60..86400` 秒），派单未显式指定时限时自动作为初始死线依据。
   - `cybernetics` 新增统一快速护栏裁决出口 `service.evaluateToolGuardrail(input)` 与内置可配置规则 `rule-critical-mcp-write-guard`：对 `critical_write` 的 MCP `tools/call` 默认裁决 `require_approval`（也可由管理员切换为 `deny` 硬阻断），在 `cybernetics_approvals` 幂等创建/复用 `action_kind = 'allow_critical_mcp_tool'` 待确认单并由 `mcp-gateway` 直接物理阻断返回标准 JSON-RPC 错误（含 `approvalId` 与中文原因）；系统管理员在 `/cybernetics` 经两步确认批准后，同一 `(projectId, toolName)` 作用域在授权有效期内重试即获放行并记入 `cybernetics_evaluations` 审计账本。
5. **前端三工作区对齐与控制台 `<= 7` 铁律**：
   - 在控制台（`console`）的 `智能治理` 分组新增 `企业本体`（`/ontology`），该分组由 5 项变为 **6 项（严格 `<= 7`）**；同步升级 `/stalker`、`/literature`、`/mcp-gateway`、`/agent-topology`、`/cybernetics` 五张页面，补齐端到端验收 `enterprise-ontology-guardrail.spec.ts` 并将 C4 架构图中已落地的 Wave 7 节点翻转为 `Implemented`。

## 3. 非目标（Non-Goals）

- **不引入图数据库或 SPARQL/OWL 推理机**：`modules/ontology` 基于现有 PostgreSQL / PGlite 关系表存储实体与一跳 `O2O` 邻接边，保持零外部基础设施膨胀与空库可重放。
- **不在 `ontology`、`mcp-gateway` 或 `agent-topology` 中造策略/权限规则**：一切 `allow / deny / require_approval` 策略配置与审批生命周期只存在于 `modules/cybernetics`。
- **不改动 `@nexus/stalker` 的 `8×8` 状态基维数与 $N=(I-Q)^{-1}$ 数学核**：`execution_stage` 与 `breach_kind` 均为正交属性维，不把 `8×8` 言行矩阵膨胀为更高维稀松矩阵。
- **不放开 `upsert_ai_gateway_route` 必审数据库硬约束**：`cybernetics_rules` 上 `action_kind = 'upsert_ai_gateway_route'` 强制 `require_approval = true` 的数据库 CHECK 原样保留。
- **不激活 `modules/hall` 占位模块**：`hall` 继续保持规划占位状态。

## 4. 任务卡分片与并行拓扑（`T-0133..T-0138`）

```mermaid
flowchart LR
  T133["T-0133<br/>packages/ontology 基础包"]
  T134["T-0134<br/>modules/ontology 模块 + 0039"]
  T135["T-0135<br/>stalker DEMO 剥离/子单/违约二分 + 0040"]
  T136["T-0136<br/>literature 5x5 相变/多域/nx:// + 0041"]
  T137["T-0137<br/>cybernetics 统一护栏 × mcp × topology + 组合根接线 + 0042"]
  T138["T-0138<br/>前端 6 页升级 + E2E + C4 翻转"]

  T133 --> T134
  T133 --> T135
  T133 --> T136
  T133 --> T137
  T134 --> T137
  T134 --> T138
  T135 --> T138
  T136 --> T138
  T137 --> T138
```

- **底座先行（`T-0133`）**：先落地零业务依赖 `@nexus/ontology` 基础包，供后续四条后端线统一引用。
- **中间层高度并行且零手写源码冲突（`T-0134`、`T-0135`、`T-0136`、`T-0137`）**：`T-0134`、`T-0135`、`T-0136` 在 `T-0133` 合入后立即三路并行；`T-0134` 为纯新建模块（不碰 `apps/api/src/**` 与 `packages/api-client/**`），完成后 `T-0137` 立即与 `T-0135`、`T-0136` 并行推进组合根接线与统一护栏闭环。
- **终端收口（`T-0138`）**：在四条后端卡全部合流后统一升级前端工作台/控制台、跑通全链路 Playwright E2E 并完成 C4 架构图 `Implemented` 状态翻转。
