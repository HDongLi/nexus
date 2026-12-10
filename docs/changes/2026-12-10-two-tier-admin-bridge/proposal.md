# 提案：两级管理员权限体系与 `Prod ⇄ Dev` 跨面协同桥（Wave 2）

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-10 |
| 状态 | 规格与架构接缝定稿（Wave 2：Slice 2A 两级管理员 `T-0115`/`T-0116` → Slice 2B 跨面协同桥 `T-0117`/`T-0118`） |
| 依据 | [`docs/charter.md`](../../charter.md)（§2.1 G3/G6、§3.3 P4/P6/P8/P11、§11 条款 8「生产权限不上开发面」）、[`docs/adr/0004-视觉语言.md`](../../adr/0004-视觉语言.md)、[`docs/adr/0005-身份与会话的基线.md`](../../adr/0005-身份与会话的基线.md)、[`docs/architecture/workspace.dsl`](../../architecture/workspace.dsl)（`L2`、`L2-D`/`L2DT`、`L3`、`E1-2`、`E1-3`、`E1-4`、`E1-5`） |
| 设计文档 | [Slice 2A：系统管理员 vs 工程管理员](design-2a-two-tier-admin.md)、[Slice 2B：`Prod ⇄ Dev` 跨面协同桥](design-2b-cross-face-bridge.md)、[任务卡](tasks.json) |

## 1. 背景与架构目标

[`docs/architecture/workspace.dsl`](../../architecture/workspace.dsl) 在 `L2`、`L2DT`（目标双专机物理分离拓扑）以及动态行为视图 `E1-2`～`E1-5` 中确立了两项核心治理机制，但存量代码仍停留在单级全局管理员与单库同机假设：

1. **从「全局单级管理员」演进为「系统管理员 + 工程管理员」两级分权（Slice 2A）**：
   - **现状缺口**：存量 `identity_users.is_admin` 是全站唯一的管理位；普通用户虽然可以通过 `POST /api/v1/projects` 新建工程并成为 `created_by_id`，但既无法在 `Dev` 面邀请或收回其他已注册用户的工程协同编辑权，也无法在 `Prod` 面管理本工程的用户/用户组访问名单与 `/apps` 门户卡片展示（`PUT /api/v1/groups/{groupId}/projects` 与 `/api/v1/portal/admin/apps*` 均被硬编码为全局 `admin` 专属）。同时，存量 `project_groups` 在一体模式下同时充当应用访问与研发可见性依据，缺少显式的 `Dev` 协作者与 `Prod` 访问授权边界。
   - **目标态（`E1-2` / `E1-3` / `E1-4`）**：
     - **系统管理员**（`identity_users.is_admin = true`）专注平台底座治理：全站账号与用户组管理、目标服务器与服务器组门禁、全站工程兜底管辖权与工程管理员指派/增补/移交、跨面意见最终接收分拣。
     - **工程管理员**（工程级 `admin` 角色）专注所辖工程的全生命周期自治：普通已登录用户新建工程时在同一事务内**自动晋升为该工程的工程管理员**（`E1-4`）；在 `Dev` 面为所辖工程赋予或收回其他在册用户的**协作者编辑权**（`E1-3`）；在 `Prod` 面管理所辖工程的**用户/用户组访问授权与门户卡片配置**（`E1-2`），实时驱动 `/apps` 应用大厅与 Nginx `GET /api/auth/check` 单点验票，同时严守「生产权限不上开发面」（任务书 §11 条款 8）。
2. **打通纯粹 `Prod` 生产专机 ⇄ 纯粹 `Dev` 开发中枢专机的跨面协同闭环（Slice 2B）**：
   - **现状缺口**：当生产面（`NEXUS_FACE_MODE=prod`）与开发面（`NEXUS_FACE_MODE=dev`）按 `L2DT` 部署在独立主机、各自持有独立 PostgreSQL 实例时：① `Prod` 本地账号或企业 OIDC 首登 JIT 自动建号产生的人员名单不会出现在 `Dev`，导致 `Dev` 侧系统管理员与工程管理员无法选人赋权；② 已在 `Prod` 登录的工程管理员或研发协作者跳往 `Dev` 时需二次输入口令（而纯 OIDC 同步账号在 `Dev` 无本地口令）；③ 用户在独立 `Prod` 机提交的应用意见仅写入 `Prod` 本地库，无法汇聚至 `Dev` 中枢分拣转入施工队列，办结结论也无法回写 `Prod`「我的意见」。
   - **目标态（`L2DT` / `E1-5`）**：建立基于机间 HMAC-SHA256 签名、时间戳加一次性随机数防重放、持久化退避发件箱（Outbox）的跨面协同桥 `modules/face-bridge`，闭合三条跨面链路：**`Prod → Dev` 无口令用户名单异步同步**（严守口令散列绝不跨机红线）、**`Prod → Dev` 高熵短寿（`≤ 60s`）一次性单点换票免密跳转**（库内仅存 SHA-256 摘要，消费即焚，URL 落地立即剥离防 Referer 泄露）、**`Prod ⇄ Dev` 意见幂等汇聚分拣与公开结论异步回写**（过滤内部备注，绝不阻塞用户请求主路径）。

## 2. 切片顺序、任务卡 DAG 与正交 `scope`

本变更接续 Wave 1（已占用 `T-0113`、`T-0114` 及迁移 `0030_openhands_adapter.sql`），从任务号 **`T-0115`**、迁移号 **`0031`** 起顺延，按「先确立两级管理员模型（Slice 2A），再接通跨面协同桥（Slice 2B）」、每片内部「后端+契约」与「前端+E2E」职责正交切分为 4 张任务卡：

```mermaid
flowchart LR
  W1A["Wave 1A (T-0113): 0030 迁移 + OpenHands 契约"] --> T115["Slice 2A-BE (T-0115): 0031 迁移 + 两级管理员后端与契约"]
  W1B["Wave 1B (T-0114): 新一代 /dev 工作台"] --> T116["Slice 2A-FE (T-0116): Dev 协作者与 Prod 访问授权前端 + E2E"]
  T115 -->|"冻结 2A 契约"| T116
  T115 -->|"0031 → 0032 顺序迁移"| T117["Slice 2B-BE (T-0117): 0032 迁移 + Prod ⇄ Dev 跨面桥后端与契约"]
  T116 --> T118["Slice 2B-FE (T-0118): 跨面免密跳转与跨面意见前端 + E2E"]
  T117 -->|"冻结 2B 契约"| T118
```

| 切片 / 任务卡 | 依赖（`depends_on`） | 归属范围（`scope`） | 并行与正交关系 |
|---|---|---|---|
| **Slice 2A-BE（`T-0115`）** | `["T-0113"]` | `modules/projects/**`、`modules/portal/**`、`modules/identity/**`、`apps/api/**`、`packages/api-client/**`、`packages/contracts/**` | 在 `0030` 之上落地 `0031_two_tier_admin.sql`（`project_members` 单表增量演进）、`E1-2`/`E1-3`/`E1-4` 后端门禁矩阵、`portal` 工程级管理降级校验与契约生成；**零触碰 `apps/web/**`** |
| **Slice 2A-FE（`T-0116`）** | `["T-0114", "T-0115"]` | `apps/web/**` | 在 `/dev` 工作台与 `/projects/$projectId` 落地协作者与工程管理员抽屉，在 `/prod` 与 `/apps` 落地工程管理员访问授权与入口编辑；**与 `T-0117` 文件范围完全不相交（`scope_116 ∩ scope_117 = ∅`），可并行施工** |
| **Slice 2B-BE（`T-0117`）** | `["T-0115"]` | `modules/face-bridge/**`、`modules/identity/**`、`modules/feedback/**`、`apps/api/**`、`packages/api-client/**`、`packages/contracts/**` | 在 `0031` 之上落地 `0032_cross_face_bridge.sql`、新建 `modules/face-bridge` 机间签名桥、无口令名单同步、60s 一次性单点换票、意见双向流转与双 PGlite 实例真实 HTTP 集成测试；**零触碰 `apps/web/**`** |
| **Slice 2B-FE（`T-0118`）** | `["T-0116", "T-0117"]` | `apps/web/**` | 落地 `Prod` 顶栏/侧栏「前往研发工作台」单点换票动作、`Dev` `/bridge/login` URL 片段即时剥离落地页、协作者选人面板同步来源标识、`Dev` `/feedback` 来源节点筛选与 `Prod` `/my-feedback` 跨面进度展示及 E2E |

## 3. 核心架构不变量与边界裁决

1. **增量演进、绝不重复造表，且严守既有公开契约锁**：
   - 复用 `identity_users.is_admin`（系统管理员）、`projects.created_by_id`（历史创建者审计字段）与 `project_groups`（用户组应用访问关系），仅在 `modules/projects` 新增一张 `project_members(project_id, user_id, role)` 关系表统一承载工程级 `'admin'`（工程管理员）、`'editor'`（`Dev` 协作者）与 `'viewer'`（`Prod` 直接访问用户）。
   - 严守 [`ADR-0005`](../../adr/0005-身份与会话的基线.md) 决策 8 与既有契约测试硬约束：不改动 `CurrentUser`（4 键）、`Person`（4 键）、`Account`（7 键）、`Project`（7 键）及 OpenAPI 顶层 `securitySchemes`（唯一保留 `cookieSession`）；机间 M2M 接口统一走应用层 HMAC 门禁中间件，新增可选扩展字段保持前端零改码向后兼容。
2. **「生产权限不上开发面」硬隔离**：
   - `project_members` 中 `role = 'viewer'` 仅作用于 `Prod` 面应用可见性与 `/api/auth/check` 单点验票，在 `Dev` 面与一体模式（`all`）的研发编辑门禁 `canEdit` / `listEditable` 中一律排除；纯粹 `Dev` 模式（`NEXUS_FACE_MODE=dev`）下进一步忽略 `project_groups`，仅放行系统管理员、本工程 `'admin'` 与本工程 `'editor'`。
   - Nginx `GET /api/auth/check` 回传给下游业务应用的 `X-Nexus-Role` 维持全局角色语义（`PA-08`：仅系统管理员回 `"admin"`，普通工程管理员仍回 `"user"`），防止工程级平台管理权越权穿透为下游业务应用内的全局管理员。
3. **跨面零密钥落库、口令散列绝不跨机、主路径零阻塞**：
   - 机间共享密钥仅由环境变量加载至进程内存（`Dev` 侧按 `secretEnvName` 间接引用各 `Prod` 节点独立环境变量），数据库 `0` 明文密钥；名单同步载荷仅含 `{ username, displayName, status, sourceNode }`，`password_hash` 永不出本机；名单推送与意见双向同步全部经持久化 `face_bridge_outbox` 异步投递，远端离线或抖动绝不拖慢登录、建号与提意见主路径。

## 4. 本变更明确不做的事

- **不触碰旧系统清点账本**：严禁修改 `docs/parity/routes.csv` 与 `docs/parity/answers.json`。
- **不引入外部消息中间件或第三方运行时依赖**：机间签名、HTTP 传输、退避队列与单点换票全部基于 PostgreSQL 与 Node 24+ 原生 `node:crypto`、`node:http`、`node:https` 实现，`pnpm-lock.yaml` 零新增外部 npm 包。
- **不下放平台底座高危权限**：全站账号启停与建组（`/api/v1/users*`、`/api/v1/groups*`）、目标服务器登记与 SSH 凭据（`/api/v1/servers*`）、部署绑定创建与启停删除（`/api/v1/bindings*` 写路由）、助手登记（`/api/v1/assistants*`）及跨面意见最终分拣（`/api/v1/feedback/{feedbackId}/{accept|reject|question|note}`）仍严格保留为**系统管理员**专属。
- **不开放 `Dev → Prod` 反向建号或反向单点登录**：账号权威源在各 `Prod` 生产节点（及企业 OIDC），用户名单与免密跳转严格单向由 `Prod → Dev`，意见结论仅按原意见单 ID 定向回写源 `Prod` 节点。
