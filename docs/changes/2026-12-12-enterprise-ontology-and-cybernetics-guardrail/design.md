# 技术设计：企业纯粹客观本体深化与控制芯核统一护栏（Wave 7）

> 日期：2026-12-12
> 任务卡范围：`T-0133` .. `T-0138`
> 前置主干基线：`apps/api/drizzle/meta/_journal.json` 最新迁移 `idx: 38`（`0038_agent_org_topology`）

---

## 1. 现仓代码真相、休谟法则物理隔离不变量与并行合流协议

### 1.1 休谟法则（`Is` vs `Ought`）与架构铁律核验

1. **依赖单向性（`apps → modules → packages`）**：
   - `packages/ontology`（包名 `@nexus/ontology`）仅依赖 `zod`，位于最底基础层，可被 `modules/ontology`、`modules/literature`、`modules/mcp-gateway`、`modules/cybernetics` 与 `apps/web` 安全引用，绝不反向依赖任何模块或 `db`/`http-kit`。
   - `modules/ontology`（包名 `@nexus/ontology-module`，避免与基础包同名冲突）只订阅 `EventLog` 读取历史与实时领域事件物化私有表，零 import 业务模块。
   - `modules/mcp-gateway` 与 `modules/cybernetics` **互不 import**：`mcp-gateway` 仅在 `McpGatewayDeps` 上暴露窄回调签名 `evaluateToolGuardrail?: (input: McpToolGuardrailInput) => Promise<McpToolGuardrailDecision>`，由组合根 `apps/api` 通过延迟绑定闭包把 `cybernetics.service.evaluateToolGuardrail` 注入 `wireMcpGateway`。
2. **休谟法则硬边界**：
   - `packages/ontology` 与 `modules/ontology` 严禁包含任何 `role`、`permission`、`policy`、`allow/deny`、`approval` 字段或写控制路由；所有 HTTP 路由均为只读 `GET`。
   - `modules/mcp-gateway` 只存工具客观物理可变性 `mutability` 与 `target_object_types`，并在 JSON-RPC `tools/call` 入口执行控制芯核返回的裁决，绝不建规则表或审批表。
   - `modules/agent-topology` 只在职能节点存客观岗位接球响应时限 `response_sla_seconds`（派单时计算初始死线），绝不建工具权限白名单或拦截器。
   - `modules/cybernetics` 是全平台唯一的护栏与策略引擎，统一管理规则版本、审批单（`cybernetics_approvals`）与裁决审计（`cybernetics_evaluations`）。

### 1.2 组合根 `apps/api/src/compose.ts` 行数红线与瘦身设计（`<= 385` 行）

现仓真相：`apps/api/src/compose.ts` 已达 **393 行**（逼近 400 行铁律红线），`apps/api/src/compose-boot.ts` 仅 **194 行**。
在 `T-0137` 中严禁往 `compose.ts` 直接堆叠模块构造代码，必须同步执行组合根抽离：

- 在 `apps/api/src/compose-boot.ts` 新增 `wireGovernanceDevModules(deps)`，将 `stalker`、`literature`、`cybernetics`、`ontology` 与 `hall` 五个模块的构造逻辑统一迁入 `compose-boot.ts`（使 `compose-boot.ts` 约 255 行 `<= 400` 行，`compose.ts` 从 393 行压降至 **约 360 行 `<= 385` 行**）。
- 延迟绑定闭包接线（零循环依赖）：
  ```ts
  let cyberneticsRef: CyberneticsModule | undefined;
  const mcpGateway = wireMcpGateway({
    db,
    clock,
    eventLog,
    projects: projects.service,
    inspection: inspection.service,
    secretKeyMaterial: mcpSecretMaterial,
    allowLoopbackUpstream: options.mcpAllowLoopbackUpstream,
    evaluateToolGuardrail: (req) =>
      cyberneticsRef === undefined
        ? Promise.resolve({ verdict: "allow" })
        : cyberneticsRef.service.evaluateToolGuardrail(req),
  });
  ```
  随后在 `wireGovernanceDevModules` 创建 `cybernetics` 后赋值 `cyberneticsRef = gov.cybernetics`；`prod` 面不启动 `cybernetics` 亦不挂载 `mcp-gateway`，`all`/`dev` 面在请求进入前已完成闭包绑定。
- 部署面隔离：`modules/ontology` 与 `stalker`、`literature`、`cybernetics`、`mcp-gateway`、`agent-topology` 一致，**仅在 `all` 与 `dev` 面挂载 HTTP 路由并启动后台游标**；当 `NEXUS_FACE_MODE=prod` 时整组 `/api/v1/ontology/*` 不注册（恒回 `404 not_found`），且 `bootCoreDevModules` 在 `isProdFace` 为真时跳过 `ontology.service.start()`（`prod` 面 0 后台定时器）；`shutdown.ts` 在停机序列补齐 `await composed.ontology?.service.shutdown()`。

### 1.3 并行开发与合流零冲突协议（`T-0133..T-0138`）

1. **`packages/contracts` 零修改**：`packages/contracts/src/events.ts` 的通用正则 `moduleName = /^[a-z][a-z0-9-]*$/` 与 `eventName = /^[a-z][a-z0-9-]*\.[a-z][a-z-]*(?:\.[a-z][a-z-]*){0,2}$/` 已天然覆盖本波次全部模块名与事件名（如 `stalker.subitem.settled`、`literature.case.phase-transitioned`），全波次严禁触碰 `packages/contracts/**`。
2. **数据库迁移编号与并行本地连续 `idx` 约定**：
   - 主干最新迁移为 `idx: 38`（`0038_agent_org_topology`）。本波次预分配四个互不重名的 SQL 迁移标签：
     - `T-0134`：`0039_enterprise_ontology.sql`（目标 `main` `idx: 39`）
     - `T-0135`：`0040_stalker_demo_and_subitems.sql`（目标 `main` `idx: 40`）
     - `T-0136`：`0041_literature_phase_and_domains.sql`（目标 `main` `idx: 41`）
     - `T-0137`：`0042_cybernetics_tool_guardrails.sql`（目标 `main` `idx: 42`）
   - 并行工作树规则：`check-migrations.ts` 校验 `_journal.json` 的 `entry.idx === i` 连续递增。各并行分支在各自独立 worktree 开发时，SQL 文件名使用预分配唯一标签（`0039_*`..`0042_*`，绝不撞文件名），本地 `_journal.json` 追加一条紧接当前末尾的连续 `idx` 以跑绿本分支 `pnpm --filter @nexus/api migrate:check`；合入 `main` 时由 `shepherd` 按顺序统一编排 `_journal.json` 为 `idx: 39, 40, 41, 42`。
3. **契约生成、跨模块单测防撞与串行合流约定**：
   - `T-0134` 新建 `modules/ontology`，暂不改动 `apps/api/src/**` 与 `packages/api-client/**`；`T-0137`（`depends_on: ["T-0133", "T-0134"]`）与 `T-0135`、`T-0136` 并行推进，负责将 `ontology` 与其余模块统一接入 `apps/api` 并运行 `pnpm contracts`。因 `T-0134`–`T-0137` 并行分支在本地校验时共享机械文件 `apps/api/drizzle/meta/{_journal.json,*snapshot.json}`、`packages/api-client/**` 与 `pnpm-lock.yaml`，合入 `main` 时由 `shepherd` 按迁移序号（`0039 → 0040 → 0041 → 0042`）串行 rebase 对齐 `_journal.json` 并重跑 `pnpm contracts`，零手写源码冲突。
   - 跨模块与前端夹具类型对齐：① 全仓后端除 `stalker` 自身外仅有 `modules/agent-topology/agent-topology.test.ts` 第 289–290 行使用旧字面量 `"project_queue"` / `"sandbox_session"`，由 `T-0135` 适配为 `"agent_role"`，而 `T-0137` 将岗位 SLA 单测写入独立新文件 `modules/agent-topology/sla-dispatch.test.ts`（零触碰 `agent-topology.test.ts`）；② `T-0135` 将新增违约统计计数置于 `getMarkovMetricsResponse` **顶层**（与 `metrics` 并列，绝不侵入 `stalkerMarkovMetricsViewSchema` / `StalkerMarkovMetrics`），避免触碰前端 `wave3.test.ts` 与 `literature-taxonomy.test.ts` 中的 `StalkerMarkovMetrics` 夹具；③ `T-0136` 同步更新 `apps/web/src/lib/literature-taxonomy.test.ts` 的 `LiteratureFacets` 夹具（10 键 `byObjectType` + `phaseMatrix`）；④ `T-0137` 同步更新 `apps/web/src/lib/cybernetics.ts` 穷尽 `switch` 分支与 `apps/web/src/lib/agent-topology.test.ts` 的 `makeFunc` 节点夹具（补 `responseSlaSeconds: null`），确保每一张并行卡各自跑 `pnpm contracts` + `pnpm gate:l1` 时 `@nexus/web` 类型检查 100% 全绿且互不争写文件。

---

## 2. 支柱 A：客观语义本体（`packages/ontology` + `modules/ontology`）

### 2.1 基础包 `packages/ontology`（`T-0133`，包名 `@nexus/ontology`）

仅依赖 `"zod": "^4.6.7"`（开发依赖 `"vitest": "5.1.1"`），目录结构：

- `packages/ontology/src/types.ts`（`<= 160` 行）：
  - 十类规范客观实体类型（覆盖文献馆既有 7 类并新增能力与岗位 3 类）：
    ```ts
    export const ONTOLOGY_OBJECT_TYPES = [
      "project",
      "host",
      "release",
      "feedback",
      "sandbox",
      "ai_route",
      "mcp_server",
      "skill",
      "agent_role",
      "external",
    ] as const;
    export type OntologyObjectType = (typeof ONTOLOGY_OBJECT_TYPES)[number];
    ```
    配套 `ONTOLOGY_OBJECT_TYPE_LABELS` 中文标签映射与 `ontologyObjectTypeSchema`。
  - 六类对象对对象（`O2O`）客观关系谓词：
    ```ts
    export const ONTOLOGY_RELATIONS = [
      "deployed_on",       // 发布单/工程 部署于 主机
      "bound_to",          // 发布单/意见/沙盒/职能节点/绑定 归属或绑定于 工程/主机
      "governed_by",       // 下级工程或职能节点 受督导于 上级职能节点
      "exposes_tool",      // 工程 装配暴露 MCP 服务器或 Skill
      "routes_via",        // AI 路由对象 经由 模型提供商路由
      "collaborates_with", // 组织拓扑节点 横向协同 另一节点
    ] as const;
    export type OntologyRelation = (typeof ONTOLOGY_RELATIONS)[number];
    ```
    配套 `ONTOLOGY_RELATION_LABELS` 与 `ontologyRelationSchema`。
  - 延续体生命周期客观状态：
    ```ts
    export const ONTOLOGY_LIFECYCLE_STATES = ["active", "retired"] as const;
    export type OntologyLifecycleState = (typeof ONTOLOGY_LIFECYCLE_STATES)[number];
    ```
  - 工具客观物理可变性分级（纯事实属性：描述调用该工具对外部状态造成的物理改变性质，不含任何谁可调用的策略）：
    ```ts
    export const ONTOLOGY_TOOL_MUTABILITIES = [
      "read_only",        // 只读查询：不修改外部系统持久化状态
      "reversible_write", // 可逆写入：创建草稿、发评论或可幂等回滚的常规写操作
      "critical_write",   // 高危关键写：不可逆删除、资金/账本变更、生产配置改写等高影响写操作
    ] as const;
    export type OntologyToolMutability = (typeof ONTOLOGY_TOOL_MUTABILITIES)[number];
    ```
    配套 `ONTOLOGY_TOOL_MUTABILITY_LABELS` 与 `ontologyToolMutabilitySchema`。
- `packages/ontology/src/uri.ts`（`<= 140` 行）：
  - 规范实体 URI 语法：`nx://<objectType>/<objectId>`。
  - 校验规则：前缀必须精确为 `"nx://"`；按前缀后的**第一个 `"/"`** 切分为 `<objectType>` 与 `<objectId>`（从而无歧义兼容 `nx://ai_route/local:text`、`nx://agent_role/func:<uuid>`、`nx://external/sap:ORD-01` 等含冒号或子斜杠的标识）；`<objectType>` 必须属于 `ONTOLOGY_OBJECT_TYPES`；`<objectId>` 经 `.trim()` 后非空且原串首尾无空白、长度 `1..160`、不含控制字符 `/[\p{Cc}\u{2028}\u{2029}]/u` 且不含空白字符 `/\s/u`。
  - 导出纯函数：`formatOntologyUri(objectType, objectId): string`（非法输入抛确定性 `RangeError`）、`tryFormatOntologyUri(objectType, objectId): string | null`、`parseOntologyUri(uri: string): { ok: true; uri: string; objectType: OntologyObjectType; objectId: string } | { ok: false; reason: string }`、`isOntologyUri(value: string): boolean` 与 `ontologyUriSchema`。
- `packages/ontology/src/index.ts` 与 `packages/ontology/src/ontology.test.ts`（100% 分支覆盖单测）。

### 2.2 独立持久化模块 `modules/ontology`（`T-0134`，包名 `@nexus/ontology-module`）

#### 2.2.1 私有表结构（`modules/ontology/schema.ts` 与 `0039_enterprise_ontology.sql`）

四张私有表，**零跨模块 SQL 外键**（不阻塞 `projects` / `servers` 等模块物理删除）：

1. `ontology_cursors`：
   - `consumer text PRIMARY KEY`（固定 `'ontology.projector'`）
   - `last_event_id bigint NOT NULL DEFAULT 0`
   - `updated_at timestamptz NOT NULL`
2. `ontology_objects`：
   - `uri text PRIMARY KEY`（`CHECK (uri LIKE 'nx://%/%')`）
   - `object_type text NOT NULL`（`CHECK (object_type IN ('project','host','release','feedback','sandbox','ai_route','mcp_server','skill','agent_role','external'))`）
   - `object_id text NOT NULL`
   - `project_id uuid`（可空；用于两级管理员按工程可见域过滤，零外键）
   - `title text NOT NULL`
   - `subtitle text NOT NULL DEFAULT ''`
   - `lifecycle_state text NOT NULL DEFAULT 'active'`（`CHECK (lifecycle_state IN ('active','retired'))`）
   - `attributes jsonb NOT NULL DEFAULT '{}'::jsonb`（纯客观事实，如 MCP 服务器的 `mutability`、`transport`、主机的 `reachability`、智能体岗位的 `functionalRole` 与 `responseSlaSeconds`）
   - `first_event_id bigint NOT NULL`、`last_event_id bigint NOT NULL`
   - `created_at timestamptz NOT NULL`、`updated_at timestamptz NOT NULL`
   - 唯一索引 `ontology_objects_type_id_unique (object_type, object_id)`；查询索引 `(object_type, lifecycle_state, updated_at DESC)` 与 `(project_id, updated_at DESC)`。
3. `ontology_object_snapshots`（属性与生命周期变迁不可篡改留痕）：
   - `id bigserial PRIMARY KEY`
   - `uri text NOT NULL REFERENCES ontology_objects(uri) ON DELETE CASCADE`
   - `event_id bigint NOT NULL`
   - `event_type text NOT NULL`
   - `lifecycle_state text NOT NULL`（`CHECK (lifecycle_state IN ('active','retired'))`）
   - `title text NOT NULL`
   - `attributes jsonb NOT NULL DEFAULT '{}'::jsonb`
   - `summary text NOT NULL`
   - `occurred_at timestamptz NOT NULL`
   - 唯一索引 `ontology_object_snapshots_uri_event_unique (uri, event_id)`（保证游标重放 100% 幂等）及索引 `(uri, id DESC)`。
4. `ontology_edges`（`O2O` 有向语义关系图）：
   - `from_uri text NOT NULL`
   - `relation text NOT NULL`（`CHECK (relation IN ('deployed_on','bound_to','governed_by','exposes_tool','routes_via','collaborates_with'))`）
   - `to_uri text NOT NULL`
   - `lifecycle_state text NOT NULL DEFAULT 'active'`（`CHECK (lifecycle_state IN ('active','retired'))`）
   - `project_id uuid`（可空，记录关系所属工程便于范围过滤）
   - `attributes jsonb NOT NULL DEFAULT '{}'::jsonb`
   - `first_event_id bigint NOT NULL`、`last_event_id bigint NOT NULL`
   - `created_at timestamptz NOT NULL`、`updated_at timestamptz NOT NULL`
   - 复合主键 `PRIMARY KEY (from_uri, relation, to_uri)`；邻接查询索引 `(from_uri, lifecycle_state)`、`(to_uri, lifecycle_state)`、`(relation, lifecycle_state)`。

#### 2.2.2 上游 `EventLog` 确定性幂等物化规则（`projector.ts` + `projector-rules.ts`）

遵循 ADR-0008（`eventLog.listAfter` + `eventLog.subscribe` + `@nexus/timers` 兜底轮询，跳过 `ontology.*`）：

| 上游事件族 | 物化对象 URI 与生命周期 | 物化 / 退役 `O2O` 关系边 |
|---|---|---|
| `projects.project.created` / `updated` / `deleted` | `nx://project/<projectId>`（`deleted` → `retired`，其余 `active`） | `deleted` 时将该工程相关活跃入出边平滑置 `retired` |
| `servers.server.created` / `updated` / `reachable` / `unreachable` / `deleted` | `nx://host/<serverId>`（`attributes.reachability`，`deleted` → `retired`） | `deleted` 时将指向该主机的活跃边置 `retired` |
| `deploy.binding.created` / `updated` / `up` / `down` / `deleted` | 确保两端 `nx://project/<projectId>`、`nx://host/<serverId>` 占位存在 | `(nx://project/<projectId>, 'bound_to', nx://host/<serverId>)`（`binding.deleted` → 边置 `retired`） |
| `deploy.release.started` / `succeeded` / `failed` / `interrupted` | `nx://release/<releaseId>`（`attributes: { commit, trigger, releaseStatus }`） | `(nx://release/<releaseId>, 'bound_to', nx://project/<projectId>)`、`(nx://release/<releaseId>, 'deployed_on', nx://host/<serverId>)`；`succeeded` 时同步激活 `(nx://project/<projectId>, 'deployed_on', nx://host/<serverId>)` |
| `feedback.item.created` / `accepted` / `completed` / `rejected` / `returned` | `nx://feedback/<itemId>`（`completed` / `rejected` → `retired`；`returned` → `active`） | `(nx://feedback/<itemId>, 'bound_to', nx://project/<projectId>)` |
| `sessions.sandbox.created` / `merged` / `conflicted` / `discarded` | `nx://sandbox/<sandboxId>`（`merged` / `discarded` → `retired`） | `(nx://sandbox/<sandboxId>, 'bound_to', nx://project/<projectId>)` |
| `ai-gateway.route.upserted` / `deleted`、`cybernetics.route.applied` | `nx://ai_route/<node>:<capability>`（本机默认 `local:<capability>`；`deleted` → `retired`） | `providerId` 存在时建立 `(nx://ai_route/<node>:<capability>, 'routes_via', nx://external/provider:<providerId>)` |
| `mcp-gateway.catalog.skill.upserted` / `deleted`、`mcp-gateway.project.skill.upserted` / `deleted` | `nx://skill/<skillId>`（`attributes: { slug, scope, mutability }`，缺省 `'read_only'`；`deleted` → `retired`） | 工程级 Skill 维护 `(nx://project/<projectId>, 'exposes_tool', nx://skill/<skillId>)`（`deleted` → 边置 `retired`） |
| `mcp-gateway.catalog.server.upserted` / `deleted`、`mcp-gateway.project.server.upserted` / `deleted` | `nx://mcp_server/<serverId>`（`attributes: { slug, scope, transport, mutability, targetObjectTypes }`，缺省 `'reversible_write'`；`deleted` → `retired`） | 工程级 MCP 维护 `(nx://project/<projectId>, 'exposes_tool', nx://mcp_server/<serverId>)`（`deleted` → 边置 `retired`） |
| `mcp-gateway.project.bindings.updated` | 确保被引用的全局 `skillIds` / `serverIds` 节点存在 | 将该 `projectId` 对全局 `nx://skill/*` 与 `nx://mcp_server/*` 的 `exposes_tool` 边对齐到最新绑定集合（解绑项置 `retired`，新绑项置 `active`） |
| `agent-topology.node.created` / `updated` / `deleted` | `nx://agent_role/<nodeId>`（`attributes: { functionalRole, domainCategory, responseSlaSeconds, enabled }`；`deleted` → `retired`） | `hostProjectId` 非空时维护 `(nx://agent_role/<nodeId>, 'bound_to', nx://project/<hostProjectId>)` |
| `agent-topology.edge.created` / `deleted` | 拓扑节点 ID 映射：`project:<uuid>` → `nx://project/<uuid>`，`func:<id>` → `nx://agent_role/func:<id>` | `edgeKind === 'supervises'`（上级督导下级）→ `(toUri, 'governed_by', fromUri)`；`edgeKind === 'collaborates'` → `(fromUri, 'collaborates_with', toUri)`；`edge.deleted` → 对应边置 `retired` |
| `literature.telemetry.ingested` | `hostNode` 非空时幂等登记 `nx://host/<hostNode>`；关联 `projectId` 时维护 `bound_to` | — |

> 幂等快照控制：仅当对象首次创建、`lifecycle_state` 变化、`title` 变化或 `attributes` JSON 规范化摘要变化时追加 `ontology_object_snapshots`（带 `(uri, event_id)` 唯一约束 `ON CONFLICT DO NOTHING`），避免高频心跳膨胀快照表。

#### 2.2.3 只读 HTTP 路由契约（`modules/ontology/routes.ts`）

访问级别均为 `user`，按两级管理员可见范围裁剪（系统管理员看全图；工程管理员/协作者看 `projectId IN editableProjectIds` 的对象及与其有一跳 `O2O` 边相连的全局对象；普通无可读工程权限用户返回空摘要/空列表，单对象不可见回 `404 ontology_object_not_found`）。静态路由严格排在动态参数路由之前：

1. `GET /api/v1/ontology/summary`（`getOntologySummary`）：
   返回 `{ totalObjects, activeObjects, retiredObjects, totalActiveEdges, byObjectType: Record<OntologyObjectType, { active: number; retired: number }>, byRelation: Record<OntologyRelation, number>, lastProjectedEventId }`。
2. `GET /api/v1/ontology/objects`（`listOntologyObjects`）：
   查询参数：`objectType?`、`lifecycleState?`（`'active' | 'retired'`）、`projectId?`、`relation?`（筛选至少拥有一条该谓词活跃入/出边的对象）、`q?`（匹配 `uri`、`title`、`subtitle`、`objectId`）、`limit?`（默认 `50`，上限 `200`）。返回 `{ items: OntologyObjectView[] }`。
3. `GET /api/v1/ontology/objects/{objectType}/{objectId}`（`getOntologyObject`）：
   返回 `{ object: OntologyObjectView, outgoingEdges: OntologyNeighborEdgeView[], incomingEdges: OntologyNeighborEdgeView[], snapshots: OntologySnapshotView[] }`（每条邻居边附带对端对象的 `title`、`objectType`、`objectId` 与 `lifecycleState`，前端一键点击即可在图谱内连续跳转）。

#### 2.2.4 `modules/ontology` 文件拆分与行数预算

`schema.ts`（~130 行）、`schemas.ts`（~160 行）、`routes.ts`（~110 行）、`repo.ts`（写与投影 upsert，~230 行）、`repo-queries.ts`（只读聚合与一跳邻居查询，遵守 `repo|repo-[a-z0-9]+` 正则，~220 行）、`projector-rules.ts`（纯函数事件到对象/边增量指令，~260 行）、`projector.ts`（游标循环，~150 行）、`service.ts`（`<= 180` 行）、`shared.ts`（~70 行）、`index.ts`（~90 行）、`module.md`、`ontology.test.ts`、`ontology.integration.test.ts`。

---

## 3. 支柱 B：`Stalker` DEMO 角色/管道剥离、违约二分与父子嵌套事务树（`T-0135`）

### 3.1 组织责任角色 `ball_kind` 与技术执行阶段 `execution_stage` 正交剥离

1. **`packages/stalker/src/types.ts` 协议纯化**：
   - `STALKER_BALL_KINDS` 从 6 项收敛为 **4 类组织责任角色 + 终态 `none`**：
     ```ts
     export const STALKER_BALL_KINDS = [
       "system_admin",
       "project_admin",
       "agent_role",
       "submitter",
       "none",
     ] as const;
     ```
     彻底移除 `"project_queue"` 与 `"sandbox_session"`。
   - 新增技术执行管道阶段枚举：
     ```ts
     export const STALKER_EXECUTION_STAGES = [
       "idle",           // 空闲 / 等待人工决策或已封存
       "queued",         // 已入工程队列等待执行器认领
       "in_sandbox",     // 沙盒会话正在履约执行
       "awaiting_child", // 已派生并发子事务，挂起等待子单全部收口
     ] as const;
     export type StalkerExecutionStage = (typeof STALKER_EXECUTION_STAGES)[number];
     ```
   - `defaultBallHolderFor` 默认球权同步更新：`"directive"` → `{ kind: "agent_role", targetId: null, label: "代理角色待接令" }`，`"pledge"` → `{ kind: "agent_role", targetId: null, label: "代理角色履约中" }`。
2. **既有事件投影平滑映射（`modules/stalker/projector*.ts`）**：
   - `feedback.item.accepted` / `queue.task.enqueued` → `ballWith: { kind: "agent_role", targetId: projectId, label: "工程代理角色（队列待派）" }`，`executionStage = "queued"`；
   - `sessions.session.created`（沙盒/诊断会话）/ `sessions.sandbox.created` / `queue.task.started` → `ballWith: { kind: "agent_role", targetId: sandboxId ?? sessionId, label: "工程代理角色（沙盒履约中）" }`，`executionStage = "in_sandbox"`；
   - 收到 `blocked` / `done` / `failed` 回执切球回 `project_admin` 或封存 `declare`（`ballKind: "none"`）→ `executionStage = "idle"`；
   - **对接岗位接球 SLA**：消费 `agent-topology.task.dispatched` 事件——若载荷携带 `deadlineAt`（由 `agent-topology` 按目标节点 `response_sla_seconds` 或显式时限算出）且对应在途 `stalker_items` 尚未被更早死线锁定，自动将该 `deadlineAt` 与目标岗位标签同步至追溯项。
3. **`modules/agent-topology/graph.ts` 兼容性核验**：`aggregateStalkerCountsByProject` 的 `pendingBallCount` 仅统计 `project_admin | system_admin | submitter`，在途 `agent_role` 仍计入 `activeStalkerCount` 而不污染人工待接球计数，语义天然自洽；仅需将 `modules/agent-topology/agent-topology.test.ts` 第 289–290 行测试夹具中的 `"project_queue"` / `"sandbox_session"` 更新为 `"agent_role"`。

### 3.2 道义违约二分（`has_pledged` 与 `breach_kind`）

- **不变量**：`8×8` `STALKER_TRANSITION_MATRIX` 与 `computeMarkovAbsorptionMetrics`（6×6 瞬态子阵 $N=(I-Q)^{-1}$）**零改动**。
- `packages/stalker` 新增：
  ```ts
  export const STALKER_BREACH_KINDS = [
    "unaccepted_timeout", // 未接单超时：从未进入 pledge 承诺态便超期
    "pledge_breach",      // 承诺后违约：已进入过 pledge 立约后未能按期交付
  ] as const;
  export type StalkerBreachKind = (typeof STALKER_BREACH_KINDS)[number];
  ```
- `StalkerGuardTuple` 扩充 `executionStage: StalkerExecutionStage`、`hasPledged: boolean`（一旦开卷或步进到达 `to === "pledge"` 即永久置 `true`，同一追溯项生命周期内绝不回退为 `false`）与 `breachKind: StalkerBreachKind | null`（当 `direction === "clock"` 进入 `"expired"` 时，若 `current.breachKind === null` 则永久锁定为 `current.hasPledged ? "pledge_breach" : "unaccepted_timeout"`，后续 `Ex → Dr` 救援重派亦保留首次违约性质留痕）。
- `modules/stalker/overdue-scanner.ts` 与 `events.ts`：`casExpireItem` 原子写入 `breach_kind = coalesce(stalker_items.breach_kind, ...)`；吹哨事件 `stalker.item.overdue` 载荷新增 `breachKind: stalkerBreachKindSchema`；`GET /api/v1/stalker/metrics` 的 `getMarkovMetricsResponse` 在**顶层**（与 `metrics: stalkerMarkovMetricsViewSchema` 并列，不改动 `stalkerMarkovMetricsViewSchema` 内层形状）新增 `unacceptedTimeoutCount` 与 `pledgeBreachCount` 实证统计字段。

### 3.3 父子并发嵌套事务树（`parent_item_id` 激活）

1. **子单开卷规则**：
   - 根任务开卷态 `STALKER_INITIAL_STATES = ["opinion", "directive", "pledge", "request"]` 保持不变（根任务仍禁止无上下文裸发 `query`）。
   - 新增 `STALKER_SUBITEM_KINDS = ["request", "query"] as const`；`AdvanceStalkerInput` 增加可选 `isSubitem?: boolean`，当 `current === null && input.isSubitem === true` 时放行 `"request"` 与 `"query"` 两类子事务开卷。
2. **新增派生子单路由 `POST /api/v1/stalker/items/{itemId}/subitems`（`createStalkerSubitem`，`user` 级）**：
   - 路径 `/api/v1/stalker/items/{itemId}/subitems` 注册在 `GET /api/v1/stalker/items/{itemId}` 之前。
   - 权限门禁：调用者须对该父单所属工程具备 `projects.canEdit(projectId, userId)` 权限或为系统管理员（不可见回 `404 stalker_item_not_found`，普通只读成员回 `403 stalker_forbidden`）。
   - 状态门禁：父单必须处于非终态（`!parent.isTerminal`，否则回 `409 stalker_already_terminal`）。
   - 请求体：`{ kind: "request" | "query", title, summary, ballWith?, deadlineAt?, idempotencyKey }`（按 `(parentItemId, idempotencyKey)` 幂等：重发同一 `idempotencyKey` 直接返回既有子单，`deduplicated: true`）。
   - 同事务原子效果：
     1. 创建子单（`parent_item_id = parent.id`，`correlation_key = "${parent.correlationKey}:sub:${shortHash}"`，`project_id = parent.projectId`，初始态为 `request` 或 `query`，默认球权：子 `request` 归 `project_admin`、子 `query` 归 `submitter` 或显式传入的 `ballWith`）及首条 `stalker_steps`；
     2. 父单**保持 `matrix_state`、`ball_kind`、`ball_target_id`、`ball_label` 与 `hop_count` 完全不变（绝不消耗父单 `hop_count`！）**，仅将 `parent.execution_stage` 更新为 `'awaiting_child'`；
     3. 发射 `stalker.item.opened` 与 `stalker.step.recorded`。
3. **子单全结自动唤醒父单与 `stalker.subitem.settled` 事件**：
   - 区分「旧版已封存父单退回重开新周期（`parent.isTerminal === true`）」与「在途并发父单等待子单（`parent.isTerminal === false && parent.executionStage === 'awaiting_child'`）」：
   - 每当任一 `parent_item_id IS NOT NULL` 的子单经 `POST /api/v1/stalker/steps` 或 `EventLog` 投影进入终态 `declare`（`is_terminal = true`）时，在**同一数据库事务**内锁读父单 `FOR UPDATE`：若父单非终态且 `execution_stage === 'awaiting_child'`，查询 `SELECT count(*) FROM stalker_items WHERE parent_item_id = parent.id AND is_terminal = false`；若未结子单数为 `0`，自动将父单 `execution_stage` 恢复为活跃履约阶段（有活跃 `sandboxId`/`sessionId` 恢复 `'in_sandbox'`，有未结 `taskId` 恢复 `'queued'`，否则恢复 `'idle'`），并同事务发射 `stalker.subitem.settled`：
     `{ parentItemId, settledChildItemId, totalSubitems, projectId, parentState, restoredExecutionStage }`。
4. **父子详情查询扩充**：
   - `GET /api/v1/stalker/items/{itemId}` 响应扩充为 `{ item: StalkerItemView, steps: StalkerStepView[], parent: StalkerItemView | null, subitems: StalkerItemView[] }`；`StalkerItemView` 同步暴露 `executionStage`、`hasPledged`、`breachKind` 与 `parentItemId`。
5. **迁移 `0040_stalker_demo_and_subitems.sql`**：
   - 新增 `execution_stage`、`has_pledged`、`breach_kind` 三列与 `stalker_items_parent_idx` 索引；**先对 `stalker_items` 与 `stalker_steps` 两表执行 `UPDATE` 回填（`stalker_items` 将存量 `'project_queue'` 回填为 `ball_kind='agent_role', execution_stage='queued'`、`'sandbox_session'` 回填为 `ball_kind='agent_role', execution_stage='in_sandbox'`、存量 `matrix_state='pledge'` 回填 `has_pledged=true`、存量 `breached_at IS NOT NULL` 回填 `breach_kind`；`stalker_steps` 同步将存量 `'project_queue'` / `'sandbox_session'` 的 `ball_kind` 回填为 `'agent_role'`）**；随后仅在 `stalker_items` 上 `DROP CONSTRAINT "stalker_items_ball_kind_check"`（注意：现网 `stalker_steps` 上仅有 `stalker_steps_direction_check`，原本并无 `stalker_steps_ball_kind_check`，严禁对 `stalker_steps` 执行不存在的 `DROP CONSTRAINT`），最后在 `stalker_items` 重建 `stalker_items_ball_kind_check` 并在 `stalker_steps` 首次新增 `stalker_steps_ball_kind_check`，确保空库与存量库 100% 无损可重放。
   - 新增子单业务拆分至 `modules/stalker/subitems.ts`（`<= 220` 行）与 `modules/stalker/repo-subitems.ts`（遵守 `repo-[a-z0-9]+` 正则，`<= 180` 行），守住 `service.ts <= 240` 行、全模块单文件 `<= 380` 行。

---

## 4. 支柱 C：文献馆过程相变双轨、多业务域共归属与 `nx://` 对象穿透（`T-0136`）

### 4.1 表结构升级（`0041_literature_phase_and_domains.sql`）

1. `literature_cases` 新增两列：
   - `origin_intent text NOT NULL DEFAULT 'evolution'`（`CHECK (origin_intent IN ('creation','evolution','remediation','incident','governance'))`）：存量行回填 `UPDATE literature_cases SET origin_intent = intent_genre`；新建案卷 `INSERT` 时 `origin_intent = initialGenre`；**在 `ON CONFLICT (case_key) DO UPDATE` 与管理员 `PATCH /api/v1/literature/cases/{caseId}/taxonomy` 中永远不更新 `origin_intent`**，锁定建卷首帧立项意图。
   - `business_domains jsonb NOT NULL DEFAULT '[]'::jsonb`（元素为通过 `validateBusinessDomain` 校验的非空业务域字符串数组，上限 12 个元素）：存量行回填 `CASE WHEN business_domain <> '' THEN jsonb_build_array(business_domain) ELSE '[]'::jsonb END`，并建 GIN 索引 `literature_cases_domains_gin_idx ON literature_cases USING gin (business_domains)`。
     - 当跨工程事件或人工校准携入新业务域 `d`（`d !== ""`）时：主 `business_domain` 仍按既有规则保持首个或人工校准的主域以 100% 兼容旧调用方，同时 `business_domains` 以确定性去重顺序并入 `d`（人工校准主域时将该主域置于 `business_domains[0]` 并保留其余已关联跨工程域）。
     - `GET /api/v1/literature/cases?businessDomain=<d>` 与 `GET /api/v1/literature/facets` 的 `byBusinessDomain` 升级：当 `d === "__unclassified__"` 时匹配 `jsonb_array_length(business_domains) = 0 AND business_domain = ''`；当筛选具体业务域 `d` 时匹配 `business_domain = d OR business_domains @> jsonb_build_array(d::text)`，使跨工程多域协同案卷在所涉任一业务域视图下均精确可见。
2. `literature_case_objects` 升级：
   - 放宽 `literature_case_objects_type_check` 覆盖 `@nexus/ontology` 全部 10 类 `ONTOLOGY_OBJECT_TYPES`（新增 `'mcp_server'`、`'skill'`、`'agent_role'`）；在 `taxonomy-objects.ts` 中对 `mcp-gateway.*` 与 `agent-topology.*` 事件自动提取对应锚点对象。
   - 新增列 `object_uri text NOT NULL DEFAULT ''`，存量行用 `'nx://' || object_type || '/' || object_id` 回填，新写入统一调 `@nexus/ontology` 的 `formatOntologyUri(objectType, objectId)` 生成，并建索引 `literature_case_objects_uri_idx (object_uri)`。
   - `GET /api/v1/literature/cases` 新增可选查询参数 `objectUri?: string`（按规范 `nx://<type>/<id>` 一步穿透筛选关联案卷）。

### 4.2 意图相变审计留痕与 `5×5` 实证相变矩阵（`phaseMatrix`）

1. **单调升格相变留痕**：
   - 在 `upsertCaseOnEntry` 事务内先读取或通过 `RETURNING` 比对升格前 `prevIntentGenre` 与升格后 `nextIntentGenre`：一旦发生 `prevIntentGenre !== nextIntentGenre`（例如常规开发 `evolution` 途中遭遇发布失败或监控掉线自动升格为 `incident`），在同一事务中向 `literature_entries` 追加一条不可篡改相变审计条目（`source: "literature"`, `eventType: "literature.case.phase-transitioned"`, `severity: nextIntentGenre === "incident" ? "warn" : "info"`, `title: "意图相变升格：<原题材中文> → <新题材中文>"`, `attributes: { originIntent, fromGenre: prevIntentGenre, toGenre: nextIntentGenre, triggerEventType }`），并向 `EventLog` 发射 `literature.case.phase-transitioned`（`correlator.ts` 与 `TELEMETRY_INGESTED` 一样跳过自身 `literature.case.phase-transitioned`，防重复写条目；`why.ts` 将其归入 `L2_judgment` 因果层）。
2. **`GET /api/v1/literature/facets` 新增 `phaseMatrix`**：
   - 有序五态基固定为 `LITERATURE_INTENT_GENRES = ["creation", "evolution", "remediation", "incident", "governance"]`：
     ```ts
     export interface LiteraturePhaseMatrix {
       genres: readonly ["creation", "evolution", "remediation", "incident", "governance"];
       counts5x5: number[][];        // [row = origin_intent 索引][col = 当前 intent_genre 索引] 案卷数
       probabilities5x5: number[][]; // 行归一化条件转化概率 P(current = col | origin = row)，空行全 0，保留 4 位小数
       escalatedCases: number;       // origin_intent !== intent_genre 的非对角线相变总卷数
     }
     ```
   - 严格受调用者可见工程范围过滤，与 `totalCases` 同口径。

### 4.3 `modules/literature` 行数红线拆分计划（严守 `repo|repo-[a-z0-9]+` 正则！）

现仓 `modules/literature/{schemas.ts(381),index.ts(380),repo-taxonomy.ts(373),correlator.ts(357),taxonomy.ts(355)}` 均已接近 400 行上限，必须按以下结构拆分（注意：`dependency-cruiser.mjs` 规定含 SQL 文件名只能匹配 `^(?:schema|repo|repo-[a-z0-9]+)$`，**连字符后仅允许单段小写字母与数字**）：

- 新建 `modules/literature/phase-matrix.ts`（纯函数：5×5 相变矩阵计算、多业务域数组去重合并，无 SQL，`~120` 行）；
- 新建 `modules/literature/repo-phase.ts`（合法单段后缀 `repo-phase`！承载 `phaseMatrix` SQL 聚合、`business_domains` 多域分面聚合与相变条目落库，`~190` 行），从 `repo-taxonomy.ts` 卸荷使 `repo-taxonomy.ts <= 330` 行；
- 将分类与相变 DTO 放入 `schemas-taxonomy.ts`（现 156 行 → `~260` 行），使 `schemas.ts` 保持 `<= 375` 行；
- 新建 `modules/literature/exports.ts` 汇总类型与常量重导出，使 `index.ts` 从 380 行压降至 `<= 180` 行。

---

## 5. 支柱 D：控制芯核全站统一护栏引擎（`T-0137`）

### 5.1 `modules/mcp-gateway`：纯客观物理标签与 JSON-RPC 代理执行点

1. **表结构与 DTO 扩充（并入 `0042_cybernetics_tool_guardrails.sql`）**：
   - 为 `mcp_gateway_global_skills`、`mcp_gateway_project_skills` 增加：
     - `mutability text NOT NULL DEFAULT 'read_only'`（`CHECK (mutability IN ('read_only','reversible_write','critical_write'))`）
     - `target_object_types jsonb NOT NULL DEFAULT '[]'::jsonb`
   - 为 `mcp_gateway_global_servers`、`mcp_gateway_project_servers` 增加：
     - `mutability text NOT NULL DEFAULT 'reversible_write'`（`CHECK (mutability IN ('read_only','reversible_write','critical_write'))`）
     - `target_object_types jsonb NOT NULL DEFAULT '[]'::jsonb`
   - 在全局/工程 Skill 与 MCP 服务器的创建（可选字段，省略取上述默认值）、更新（可选字段）、详情/列表视图、`resolveEffectiveCapabilities` 返回值以及 `*.upserted` 领域事件载荷中完整透传 `mutability` 与 `targetObjectTypes: OntologyObjectType[]`（由 `modules/ontology` 自动物化到 `nx://skill/*` 与 `nx://mcp_server/*` 节点属性）。
2. **JSON-RPC `tools/call` 统一护栏接入（`modules/mcp-gateway/rpc-tools.ts`）**：
   - 在 `handleToolsCall` 解析出目标生效 `server` 且通过入参九类敏感凭据安检之后、**发起 `callUpstreamMcpHttp` 真实网络请求之前**，若 `deps.evaluateToolGuardrail` 已注入则调用：
     ```ts
     const decision = await deps.evaluateToolGuardrail({
       projectId: auth.projectId,
       tokenId: auth.id,
       tokenPrefix: auth.tokenPrefix,
       serverId: server.id,
       serverSlug: server.slug,
       sourceScope: server.sourceScope,
       toolName: rawToolParam,            // <serverSlug>__<rawToolName>
       rawToolName: parsedName.rawToolName,
       mutability: server.mutability,
       targetObjectTypes: server.targetObjectTypes,
       traceId,
     });
     ```
   - 裁决分支处理（同步在 `modules/mcp-gateway/events.ts` 的 `rpcOutcomeValues` 中扩充 `"guardrail_denied"` 与 `"approval_required"`）：
     - `decision.verdict === "allow"`：正常转发上游 HTTP MCP，按既有出参脱敏流程返回结果；
     - `decision.verdict === "deny"`：**零上游网络请求**，发射 `mcp-gateway.rpc.called`（`outcome: "guardrail_denied"`），返回 HTTP 200 + 标准 JSON-RPC 2.0 错误对象：
       `{ jsonrpc: "2.0", id: req.id ?? null, error: { code: -32043, message: decision.reason, data: { verdict: "deny", ruleId: decision.ruleId, mutability: server.mutability } } }`；
     - `decision.verdict === "require_approval"`：**零上游网络请求**，发射 `mcp-gateway.rpc.called`（`outcome: "approval_required"`），返回 HTTP 200 + 标准 JSON-RPC 2.0 错误对象：
       `{ jsonrpc: "2.0", id: req.id ?? null, error: { code: -32044, message: decision.reason, data: { verdict: "require_approval", approvalId: decision.approvalId, ruleId: decision.ruleId, mutability: server.mutability } } }`。

### 5.2 `modules/agent-topology`：客观岗位接球 SLA（零权限引擎）

- `agent_topology_nodes` 表新增可空列 `response_sla_seconds integer`（`CHECK (response_sla_seconds IS NULL OR (response_sla_seconds >= 60 AND response_sla_seconds <= 86400))`），并在 `modules/agent-topology/repo.ts` 的 `AgentTopologyNodePatch` 与 `updateNode().set({...})` 白名单中同步持久化 `responseSlaSeconds`。
- 在 `functionalTopologyNodeSchema`、`createTopologyNodeRequest`、`updateTopologyNodeRequest` 及 `agent-topology.node.created` / `updated` 事件载荷中暴露 `responseSlaSeconds: number | null`（默认 `null`）。
- 在 `modules/agent-topology/dispatch.ts`（`executeTopologyDispatch`）：
  - 当调用方显式传入 `deadlineMinutes` 时以显式值为准；
  - 当未传 `deadlineMinutes` 时，若目标节点为职能节点且配置了 `responseSlaSeconds`（或目标工程节点的直属上级职能节点配置了 `responseSlaSeconds`），自动计算 `deadlineAt = new Date(now.getTime() + responseSlaSeconds * 1000).toISOString()`，写入 `agent-topology.task.dispatched` 事件载荷（扩充 `responseSlaSeconds: number | null` 与精确 `deadlineAt`），驱动 `modules/stalker` 自动设定首轮接球死线。

### 5.3 `modules/cybernetics`：全站唯一工具护栏裁决与审批闭环

1. **表约束与索引升级（`0042_cybernetics_tool_guardrails.sql`）**：
   - 现网 `cybernetics_rules` 拥有 `cybernetics_rules_action_check`（`IN ('alert_only', 'enqueue_project_diagnosis', 'upsert_ai_gateway_route')`），而 `cybernetics_approvals` 原本无 `action_kind` CHECK：`0042` 迁移仅在 `cybernetics_rules` 上 `DROP` 并重建 `cybernetics_rules_action_check` 扩充为 `IN ('alert_only', 'enqueue_project_diagnosis', 'upsert_ai_gateway_route', 'allow_critical_mcp_tool')`，同时在 `cybernetics_approvals` 上**首次新增** `cybernetics_approvals_action_check`（同一 4 值集合）；**原样保留 `cybernetics_rules_gateway_approval_mandatory`（`CHECK (action_kind <> 'upsert_ai_gateway_route' OR require_approval = true)`）硬约束绝不放宽**！
   - 在 `cybernetics_evaluations` 上 `DROP` 并重建 `cybernetics_evaluations_verdict_check`，在既有 7 值基础上扩充加入 `'guardrail_allowed'` 与 `'guardrail_denied'`（同步扩充 `events.ts` 的 `actionKindValues` 与 `evaluationVerdictValues`）。
   - 在 `cybernetics_approvals` 上新增部分唯一索引 `cybernetics_approvals_mcp_tool_inflight_unique ON cybernetics_approvals (project_id, capability) WHERE status IN ('pending', 'executing') AND action_kind = 'allow_critical_mcp_tool' AND project_id IS NOT NULL AND capability IS NOT NULL`，确保同一工程对同一命名空间工具 `<serverSlug>__<toolName>` 的并发高危调用幂等复用同一张待确认单。
2. **第 4 条内置种子规则（`modules/cybernetics/seed.ts`）**：
   - `id: "rule-critical-mcp-write-guard"`
   - `name: "高危关键写 MCP 工具调用控制芯核护栏"`
   - `triggerKind: "mcp-gateway.tools.call"`
   - `actionKind: "allow_critical_mcp_tool"`
   - `enabled: true`、`cooldownSeconds: 0`、`maxHops: 3`、`requireApproval: true`
   - `config: { targetMutabilities: ["critical_write"], mode: "require_approval", grantTtlSeconds: 3600 }`
   - 系统管理员可通过既有 `PATCH /api/v1/cybernetics/rules/rule-critical-mcp-write-guard` 动态切换启停、将 `config.mode` 切换为 `"deny"`（代码级硬拦截）或 `"require_approval"`（人工审批放行，也可把 `"reversible_write"` 加入 `targetMutabilities` 升级管控），每次变更自动递增规则 `version` 并写入 `cybernetics_rule_versions` 快照。
3. **`service.evaluateToolGuardrail(input)` 裁决算法（新建 `modules/cybernetics/guardrail.ts` + `repo-guardrail.ts`）**：
   - 读取规则 `rule-critical-mcp-write-guard`：
     1. 若规则 `enabled === false` 或 `input.mutability` 不在 `targetMutabilities`（默认 `read_only` 与 `reversible_write` 不命中高危集合）：直接返回 `{ verdict: "allow", ruleId: rule.id }`（高频只读调用零写表阻塞，保持毫秒级转发）。
     2. 若命中 `targetMutabilities` 且 `config.mode === "deny"`（或 `requireApproval === false && config.mode !== "allow"`）：记录 `cybernetics_evaluations`（`verdict: "guardrail_denied"`, `ruleVersion: rule.version`）并发射 `cybernetics.evaluation.recorded`，返回 `{ verdict: "deny", ruleId: rule.id, reason: "控制芯核护栏已硬阻断高危关键写工具调用（critical_write）。" }`。
     3. 若命中且为审批模式（默认 `mode === "require_approval"` 或 `requireApproval === true`）：
        - 先在 `cybernetics_approvals` 查询是否存在同一 `(project_id = input.projectId, action_kind = 'allow_critical_mcp_tool', capability = input.toolName, status = 'approved')` 且 `decided_at >= now - grantTtlSeconds` 的有效已批准记录：
          - **已获批有效期内**：记录 `cybernetics_evaluations`（`verdict: "guardrail_allowed"`, `approvalId: approved.id`）并发射 `cybernetics.evaluation.recorded`，返回 `{ verdict: "allow", ruleId: rule.id, approvalId: approved.id }`！
          - **尚未获批**：在 `cybernetics_approvals` 幂等创建或复用 `pending` 确认单（`actionKind: "allow_critical_mcp_tool"`, `projectId: input.projectId`, `targetNode: input.serverSlug`, `capability: input.toolName`, `payload: { projectId: input.projectId, serverId: input.serverId, serverSlug: input.serverSlug, toolName: input.toolName, rawToolName: input.rawToolName, mutability: input.mutability, targetObjectTypes: input.targetObjectTypes, tokenPrefix: input.tokenPrefix, grantTtlSeconds }`）；首次创建时写 `cybernetics_evaluations`（`verdict: "approval_created"`, `approvalId`）并发射 `cybernetics.approval.created` 与 `cybernetics.evaluation.recorded`；返回 `{ verdict: "require_approval", approvalId, ruleId: rule.id, reason: "高危关键写 MCP 工具调用需系统管理员在控制芯核批准（单号 <approvalId>）。" }`。
4. **`modules/cybernetics/approvals.ts` 批准分支扩展**：
   - 在 `approvePendingApproval` 中区分 `claimed.actionKind`：
     - `'upsert_ai_gateway_route'`：保持既有 `gateway.applyRoute` 跨面/本机下发逻辑 100% 不变；
     - `'allow_critical_mcp_tool'`：不调用 `ai-gateway`，直接计算 `expiresAt = new Date(now + grantTtlSeconds * 1000).toISOString()`，调用 `markApprovalApproved(id, actorId, { kind: "mcp_tool_grant", projectId: claimed.projectId, serverSlug: claimed.targetNode, toolName: claimed.capability, grantTtlSeconds, expiresAt }, note, doneIso)`，并同事务发射 `cybernetics.approval.decided`（载荷 `decision: "approved"`）后唤醒 `eventLog.notify()`。
5. **前端类型穷举与夹具同步**：`T-0137` 运行 `pnpm contracts` 后，同步在 `apps/web/src/lib/cybernetics.ts` 的 `cyberneticsActionLabel` 与 `evaluationVerdictBadgeOf` 中补齐 `"allow_critical_mcp_tool"`、`"guardrail_allowed"`、`"guardrail_denied"` 分支标签，并在 `apps/web/src/lib/agent-topology.test.ts` 的 `makeFunc` 夹具中补齐 `responseSlaSeconds: null`，保证 `pnpm gate:l1` 全仓 `typecheck` 零报错。

---

## 6. 前端控制台与工作台升级、行数预算、E2E 与 C4 状态翻转（`T-0138`）

### 6.1 控制台侧栏 `<= 7` 项铁律核验与路由门禁

- `apps/web/src/lib/workspace-shell.ts`：`CONSOLE_ROUTE_PREFIXES` 加入 `"/ontology"`。
- `apps/web/src/components/sidebar-nav-groups.ts`：三工作区导航由 `PORTAL_HALL_NAV_ITEMS`、`PORTAL_STAGE_NAV_ITEMS`、`WORKBENCH_NAV_ITEMS` 与 `CONSOLE_NAV_GROUPS` 组成；在 `CONSOLE_NAV_GROUPS` 的第一组 `智能治理`（现为 5 项：`/cybernetics`、`/agent-topology`、`/feedback`、`/ai-gateway`、`/settings`）中紧随 `/agent-topology` 插入：
  `{ to: "/ontology", label: "企业本体", icon: Waypoints, exact: false, faces: ["all", "dev"], minRole: "projectAdmin" }`。
  升级后 `智能治理` 分组共 **6 项（严格 `<= 7`）**，第二组 `资源与身份` 保持不变（`all` 面 7 项 / `dev` 面 6 项 / `prod` 面 4 项，同样 `<= 7`）；`faces: ["all", "dev"]` 确保 `prod` 面主导航不渲染 `/ontology`。
- 导航计数联动同步：加入 `/ontology` 后，`all` 面控制台侧栏 `systemAdmin` 可见项由 `5 + 7 = 12` 变为 **`6 + 7 = 13`**，`projectAdmin` 可见项在 `all` 面由 `1 + 3 = 4` 变为 **`2 + 3 = 5`**（`dev` 面由 `1 + 2 = 3` 变为 `2 + 2 = 4`）；`T-0138` 同步更新 `apps/web/src/lib/workspace-shell.test.ts` 以及既有端到端套件 `apps/web/e2e/three-isolated-workspaces*.ts`、`apps/web/e2e/portal-reset.spec.ts`、`apps/web/e2e/two-tier-admin.spec.ts` 中的控制台导航项计数断言。
- `/ontology` 路由门禁：`faceMode === "prod"` 时于 `beforeLoad` 立即 `redirect({ to: "/apps" })` 且组件同步早退 `return null`（发出 0 个 API 请求）；普通 `regular` 用户展示 `<AdminRequired title="企业本体" />` 且零越权请求。

### 6.2 六张页面升级清单与 `<= 300` 行文件拆分预算

所有界面严守 [0004 视觉语言](../../adr/0004-视觉语言.md)（仅用命名语义类、句子仅用 `text-foreground` / `text-ink-2`、无 `dark:` 分支、按钮无阴影、时间走 `formatLocalTime`、`< 768px` 窄屏自适应零横向溢出、错误一律经 `failureOf` 行内常显）：

| 页面路由 | 核心交互与展示要求 | 新增/拆分组件（确保每文件 `<= 300` 行） |
|---|---|---|
| **`/ontology`（新增）** | 顶部本体规模与关系谓词统计摘要栏；左侧 `nx://<type>/<id>` 检索面板（按 10 类对象、生命周期 `active/retired`、6 类 `O2O` 谓词与关键词过滤）；右侧对象详情抽屉/面板（展示规范 `nx://` URI、客观属性如 `mutability`/`responseSlaSeconds`、一跳出边与入边可点击连续漫游、状态快照时间线，以及一键穿透至 `/literature?objectUri=nx://...` 的案卷深链） | `routes/ontology.tsx`、`lib/ontology.ts`、`lib/use-ontology.ts`、`components/ontology/ontology-summary-bar.tsx`、`components/ontology/ontology-object-list.tsx`、`components/ontology/ontology-neighbor-panel.tsx` |
| **`/stalker`（升级）** | 卡片与详情抽屉同时展示纯化后的组织责任主体徽标（系统管理员/工程管理员/代理角色/提单人）与正交技术执行阶段徽标（空闲/队列待派/沙盒执行中/挂起等子单）；超期项醒目区分「未接单超时」与「承诺后违约」两类徽标及顶部统计；详情抽屉展示父单链接、并发子单列表与「派生子请示/子提问」行内表单 | 新增 `components/stalker/stalker-subitem-panel.tsx`（避免既有 `stalker-card.tsx` 超 300 行） |
| **`/literature`（升级）** | 案卷卡片与详情展示 `originIntent → intentGenre` 相变轨迹徽标（发生升格时高亮演化箭头）、多业务域标签组 `businessDomains[]`、锚点对象规范 `nx://` URI 标签（点击跳往 `/ontology` 定位该对象）；分面栏上方新增可折叠「`5×5` 实证意图相变矩阵」热力表（展示频次、条件相变概率与跨态升格总卷数） | 新增 `components/literature/phase-matrix-panel.tsx`（保持 `taxonomy-facets-bar.tsx` 与 `use-literature.ts <= 300` 行） |
| **`/mcp-gateway`（升级）** | 全局与工程级 Skill / MCP 服务器列表展示客观可变性标签徽标（`只读查询` / `可逆写入` / `高危关键写`）与关联对象类型；新建/编辑表单提供 `mutability` 选择器与 `targetObjectTypes` 多选标签 | 新增 `components/mcp-gateway/mutability-fields.tsx`（为 283 行的 `global-catalog-panel.tsx` 与 261 行的 `project-custom-panel.tsx` 减负，确保 `<= 300` 行） |
| **`/agent-topology`（升级）** | 职能节点表单支持配置可选「岗位接球响应时限（秒，60..86400）」，泳道节点卡片显示 SLA 徽标，派单面板在未填显式时限时提示自动继承目标岗位 SLA | 更新 `topology-node-form.tsx`、`topology-dispatch-form.tsx`（均控制在 `<= 295` 行） |
| **`/cybernetics`（升级）** | 待确认单面板同时支持「AI 网关路由切换确认单」与「高危 MCP 工具调用放行确认单（`allow_critical_mcp_tool`）」（清晰展示工程、`<serverSlug>__<toolName>`、客观标签 `高危关键写`、授权有效时长及 8 秒两步确认 `ConfirmButton` 批准/驳回）；规则面板与熔断审计流支持 `rule-critical-mcp-write-guard` 配置（切换 `需人工确认` / `代码硬阻断`）及 `guardrail_allowed` / `guardrail_denied` 筛选 | 新增 `components/cybernetics/mcp-approval-card.tsx`（将 284 行的 `approvals-panel.tsx` 拆薄至 `<= 250` 行） |

### 6.3 全链路端到端测试与 C4 架构图状态翻转

1. **新增 Playwright E2E `apps/web/e2e/enterprise-ontology-guardrail.spec.ts`**：
   - 串起完整实弹闭环：建工程并登记业务域 → 注册客观标签为 `critical_write` 的本地 HTTP MCP 测试服务器与 `nxgw_` 令牌 → 配置带 `responseSlaSeconds` 的职能岗位并派单 → 在 `/ontology` 核验 `nx://project/*`、`nx://mcp_server/*`、`nx://agent_role/*` 及 `exposes_tool`、`governed_by` 等 `O2O` 边自动物化 → 在 `/stalker` 派生子请示核验父单置 `awaiting_child` 且 `hopCount` 不变、办结子单后父单自动恢复 → 调用 `POST /api/v1/mcp-gateway/rpc` `tools/call` 触发控制芯核 `-32044` 物理拦截并生成待确认单 → 系统管理员在 `/cybernetics` 批准该单后重试 `tools/call` 获放行并写入审计流 → 在 `/literature` 核验 `5×5` 相变矩阵与 `nx://` 对象穿透，外加 430×932 窄屏零横向溢出断言。
2. **C4 架构图与架构工作台状态翻转**：
   - 在 `T-0138` 收口时，同步检查 `docs/architecture/workspace.dsl` 与架构可视化工作台 `nexus_arch_studio.html`，将本波次已全部落地的 Wave 7 语义本体容器/组件、控制芯核统一工具护栏关系流等标签从 `Planned` / `PlannedFlow` 翻转为 `Implemented`（以及对应的 `SyncFlow` / `EventFlow`），仅保留尚未实施的 `hall` 占位节点为 `Planned`。
