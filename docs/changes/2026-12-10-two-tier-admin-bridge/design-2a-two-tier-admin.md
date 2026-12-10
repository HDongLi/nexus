# 设计 2A：两级管理员（系统管理员 vs 工程管理员）与双面工程赋权

| 项 | 内容 |
|---|---|
| 所属提案 | [`proposal.md`](proposal.md)（Wave 2 / Slice 2A） |
| 任务卡 | `T-0115`（后端与契约）、`T-0116`（前端与端到端） |
| 架构视图对齐 | [`docs/architecture/workspace.dsl`](../../architecture/workspace.dsl) `L2`、`L2DT`、`L3`、`E1-2`（`Prod` 访问控制）、`E1-3`（`Dev` 协同编辑赋权）、`E1-4`（新建工程自动晋升） |
| 关联规格与决策 | [`docs/charter.md`](../../charter.md) §11 条款 8、[`docs/adr/0004-视觉语言.md`](../../adr/0004-视觉语言.md)、[`docs/adr/0005-身份与会话的基线.md`](../../adr/0005-身份与会话的基线.md)、[`docs/spec/prod-auth.md`](../../spec/prod-auth.md)、[`docs/spec/apps-portal.md`](../../spec/apps-portal.md) |

---

## 1. 存量代码清点与增量演进裁决（零重复造表）

### 1.1 存量表结构与接口核查

| 模块 | 存量表 / 关键列 | 存量接口与门禁现状 | 存量契约锁（不可破坏） |
|---|---|---|---|
| `modules/identity` | `identity_users`（含 `is_admin boolean`、`is_disabled boolean`）；`identity_groups`；`identity_group_members(group_id, user_id)` | `/api/v1/users*`、`/api/v1/groups*` 全部 `admin` 级；`GET /api/v1/people` 为 `user` 级（返回未停用人员 4 键简表供选人）；`GET /api/auth/check?app=<slug>` 调 `resolveAppAccess` 判定工程可见性，并按全局 `user.isAdmin` 回 `X-Nexus-Role: admin \| user`（`PA-08`） | `identity-contract.test.ts` 与 `people-contract.test.ts` 锁死 `CurrentUser`（4 键）、`Person`（4 键）、`Account`（7 键）、17 条 `/users*`/`/people`/`/groups*` 路由访问级别，且 `securitySchemes` 仅允许 `["cookieSession"]` |
| `modules/projects` | `projects`（含 `created_by_id uuid RESTRICT`）；`project_groups(project_id, group_id)` | `GET/POST /api/v1/projects`、`GET/PATCH/DELETE /api/v1/projects/{projectId}` 为 `user` 级（`PATCH`/`DELETE` 仅允许 `createdById === caller.id \|\| caller.isAdmin`）；`GET/PUT /api/v1/groups/{groupId}/projects` 为 `admin` 级；可见性 `callerScope` 为 `caller.isAdmin \|\| createdById === caller.id \|\| project_groups 命中 caller.groupIds` | `projects-contract.test.ts` 锁死 5 条核心操作（`listProjects`、`createProject`、`getProject`、`updateProject`、`deleteProject`）、成员路径 `MEMBER` 三种方法（`delete`、`get`、`patch`）及响应体 `Project` 精确 7 键（`id`、`slug`、`displayName`、`avatar`、`createdById`、`createdAt`、`updatedAt`），并允许子路径扩展 |
| `modules/portal` | `portal_app_entries`（`project_id PK`、`entry_mode`、`subpath`、`effective_subpath`、`external_url`、`icon`、`description`、`published`、`sort_order`、`updated_by_id`、`created_at`、`updated_at`） | `GET /api/v1/portal/apps`（`listPortalApps`）为 `user` 级；`GET /api/v1/portal/admin/apps`（`listProdAdminApps`）、`PUT/DELETE /api/v1/portal/admin/apps/{projectId}`（`upsertPortalAppEntry` / `resetPortalAppEntry`）全为 `admin` 级，同事务发射 `portal.entry.updated`（以 `reset: boolean` 区分） | `portal-contract.test.ts` 锁死 `ProdAdminApp` 11 键、`PortalApp` 12 键；`portal-flow.integration.test.ts` 锁死普通工程创建者在 `PortalApp.role` 中仍为 `"user"`；`apps/web/src/lib/backup.test.ts` 含 `ProdAdminApp` 字面量夹具（新增字段须 Zod `.optional()`） |

### 1.2 增量演进裁决

1. **绝不重复造表**：
   - 保留 `identity_users.is_admin` 作为**系统管理员**唯一权威真值。
   - 保留 `projects.created_by_id` 作为不可篡改的「初始创建者」历史审计列。
   - 保留 `project_groups(project_id, group_id)` 作为「用户组 → 工程」访问授权关系表，不再另建门户组表。
   - 仅在 `modules/projects/schema.ts` 新增**唯一一张工程级人员角色表 `project_members`**，以复合主键 `(project_id, user_id, role)` 正交表达三种工程级直接人员关系：
     - `'admin'`：**工程管理员**（双面有效：可改工程元数据/删工程、在 `Dev` 管协作者并编辑工程、在 `Prod` 管访问名单与门户卡片）。
     - `'editor'`：**`Dev` 工程协作者**（仅 `Dev` 编辑权有效，由系统管理员或本工程管理员赋权）。
     - `'viewer'`：**`Prod` 直接访问用户**（仅 `Prod` 应用大厅与 `/api/auth/check` 可见性有效；**严禁进入 `Dev` 编辑门禁 `canEdit` / `listEditable`**，刚性兑现任务书 §11 条款 8「生产权限不上开发面」）。
2. **复合主键 `(project_id, user_id, role)` 的正交优势**：
   - 同一用户若先被授予 `Prod` `'viewer'`、后又在 `Dev` 被授予 `'editor'`，两行互不覆盖；当工程管理员在 `Dev` 收回其 `'editor'` 时，仅删除 `role = 'editor'` 行，不会误删其在 `Prod` 的 `'viewer'` 访问权（反之亦然）。

---

## 2. 角色定义、自动晋升与移交规则（`E1-S4`）

### 2.1 两级管理员权责边界

| 能力域 | 系统管理员（`users.is_admin = true`） | 工程管理员（本工程 `role = 'admin'`） | `Dev` 协作者（本工程 `role = 'editor'`） | `Prod` 授权用户/组员（`'viewer'` 或 `project_groups`） |
|---|---|---|---|---|
| 全站人员/用户组/OIDC/服务器/助手/部署绑定写操作/跨面意见分拣 | 全部放行 | 拒绝（`403 auth_forbidden`） | 拒绝（`403 auth_forbidden`） | 拒绝（`403 auth_forbidden`） |
| 新建工程（`POST /api/v1/projects`，非 `prod` 面） | 放行并自动成为本工程 `'admin'` | 任意已登录用户在 `Dev` 新建新工程时自动成为该新工程 `'admin'` | 同左 | 同左（须先进入 `Dev`） |
| 指派 / 增补 / 移交工程管理员（`PUT .../admins`） | 放行（全站任意工程，至少保留 1 人） | 只读查看（`GET .../admins`），不可改（`403 auth_forbidden`） | 拒绝（`403`） | 不可见（`404`） |
| 改工程显示名/头像、删除空工程（`PATCH / DELETE /api/v1/projects/{id}`） | 放行（全站任意工程） | 放行（仅所辖工程） | 拒绝（`403 projects_forbidden`） | 不可见（`404 not_found`） |
| `Dev` 管理本工程协作者（`GET / PUT .../collaborators`） | 放行（全站任意工程） | 放行（仅所辖工程） | 拒绝（`403 projects_forbidden`） | 不可见（`404 not_found`） |
| `Dev` 研发施工（会话、沙盒、队列、预览、文档、Git 推拉、已绑服务器发版） | 放行（全站任意工程） | 放行（所辖工程） | 放行（获赋权工程） | **拒绝（`404 not_found`）** |
| `Prod` 管理本工程访问组/直接用户（`GET / PUT .../access`）与门户卡片（`/api/v1/portal/admin/apps*`） | 放行（全站任意工程） | 放行（仅所辖工程） | 拒绝（`403`） | 拒绝（`403` / `404`） |
| `Prod` `/apps` 大厅可见与 Nginx `GET /api/auth/check?app=<slug>` 放行 | 放行（已部署应用，`X-Nexus-Role: admin`） | 放行（所辖已部署应用，`X-Nexus-Role: user`） | 仅当同时具备 `Prod` 授权或一体模式可见时放行 | 放行（获授权已部署应用，`X-Nexus-Role: user`） |

### 2.2 新建工程自动晋升与存量回填（`E1-S4`）

1. **存量数据无缝回填**：迁移 `0031_two_tier_admin.sql` 将 `projects` 表全部存量行的 `(id, created_by_id, 'admin', created_by_id, created_at)` 幂等回填至 `project_members`。测试夹具 `apps/api/src/testing/projects.ts` 中的 `seedProject` 同步写入该初始 `'admin'` 行，`clearProjects` 同步清理 `project_members`。
2. **新建工程同事务自动晋升**：`modules/projects/create.ts` 在裸仓初始化成功后的数据库事务内，与 `repo.insert`、可选 `autoGroupIds` 绑组及 `eventLog.emit("projects.project.created")` **同一事务**写入 `(project.id, caller.id, 'admin', caller.id, at)`。
   - **事件兼容性约束**：新建工程事务**仅发射既有的 `projects.project.created` 事件**（其 `payload.createdById` 已记录初始创建者暨初始工程管理员），不额外发射 `projects.admins.changed`，保证存量单工程创建事件计数断言（`projects-create-failures.integration.test.ts`）零破坏。
3. **系统管理员指派 / 增补 / 移交工程管理员**：
   - `PUT /api/v1/projects/{projectId}/admins`（`admin` 级）接收 `{ userIds: uuid[] }`（去重后至少 1 人，防止出现无人管辖的孤儿工程；校验所有 `userId` 在 `identity_users` 中存在，否则回 `400 invalid_request`）。
   - 因为 `project_members(role = 'admin')` 是工程管理员的唯一真值（不再硬编码信赖 `projects.created_by_id`），当系统管理员将原创建者从 `userIds` 中移除并替换为新管理员时，原创建者的工程管理员权限被干净移交收回；`PATCH / DELETE /api/v1/projects/{projectId}` 统一改为校验 `caller.isAdmin || await isProjectAdmin(projectId, caller.id)`（先判可见性，不可见仍回 `404 not_found`，可见但非管理员回 `403 projects_forbidden`，严守规格 `P-11`）。

---

## 3. 数据库迁移 `0031_two_tier_admin.sql`

### 3.1 Drizzle Schema 增量（`modules/projects/schema.ts`）

`modules/projects/schema.ts` 新增 `projectMembers` 表定义并从 `modules/projects/index.ts` 导出（`apps/api/drizzle.config.ts` 已包含 `../../modules/projects/schema.ts`）：

```sql
-- apps/api/drizzle/0031_two_tier_admin.sql
CREATE TABLE "project_members" (
  "project_id" uuid NOT NULL,
  "user_id" uuid NOT NULL,
  "role" text NOT NULL,
  "granted_by_id" uuid,
  "created_at" timestamp with time zone NOT NULL,
  CONSTRAINT "project_members_project_id_user_id_role_pk" PRIMARY KEY("project_id","user_id","role"),
  CONSTRAINT "project_members_role_check" CHECK ("project_members"."role" IN ('admin', 'editor', 'viewer'))
);
--> statement-breakpoint
ALTER TABLE "project_members"
  ADD CONSTRAINT "project_members_project_id_projects_id_fk"
  FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "project_members"
  ADD CONSTRAINT "project_members_user_id_identity_users_id_fk"
  FOREIGN KEY ("user_id") REFERENCES "public"."identity_users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "project_members_user_id_idx" ON "project_members" USING btree ("user_id");
--> statement-breakpoint
INSERT INTO "project_members" ("project_id", "user_id", "role", "granted_by_id", "created_at")
SELECT "id", "created_by_id", 'admin', "created_by_id", "created_at"
FROM "projects"
ON CONFLICT ("project_id", "user_id", "role") DO NOTHING;
```

- **外键级联说明**：`project_id` 与 `user_id` 均采用 `ON DELETE CASCADE`（与 `project_groups`、`identity_group_members` 一致）：工程被删除或无工程创建的被同步账号被清理时，成员关系自动级联清除，不阻碍账号或工程回收；`granted_by_id` 仅作审计留痕，不加阻塞式外键。
- **迁移元数据同步**：同步更新 `apps/api/drizzle/meta/_journal.json`（`idx: 31`，`tag: "0031_two_tier_admin"`，接在 Wave 1 的 `0030_openhands_adapter` 之后）与对应快照，通过 `pnpm --filter @nexus/api migrate:check` 重放校验。

---

## 4. 双面可见性与编辑权判定函数及 `Dev` 路由门禁全矩阵（`E1-S3`）

### 4.1 工程模块双口判定语义（`canSee` vs `canEdit`）

`modules/projects` 的 `ProjectsService` 在保留既有 `canSee` / `list` 的同时，新增面向研发施工面的显式编辑门禁口 `canEdit` / `listEditable` 及工程管理员查询口：

```ts
export type ProjectMemberRole = "admin" | "editor" | "viewer";

export interface ProjectsAclService {
  /** Prod 与通用可见性：系统管理员 || project_members 含 ('admin'|'editor'|'viewer') || project_groups 命中 caller.groupIds */
  canSee(caller: Caller, projectId: string): Promise<boolean>;
  list(caller: Caller): Promise<Project[]>;

  /**
   * Dev 研发编辑门禁：
   * - NEXUS_FACE_MODE=dev：系统管理员 || project_members 含 ('admin'|'editor')（严格忽略 'viewer' 与 project_groups）
   * - NEXUS_FACE_MODE=all：系统管理员 || project_members 含 ('admin'|'editor') || project_groups 命中 caller.groupIds（仍严格排除 'viewer'）
   */
  canEdit(caller: Caller, projectId: string): Promise<boolean>;
  listEditable(caller: Caller): Promise<Project[]>;

  /** 是否为指定工程的工程管理员（仅查 project_members.role = 'admin'；系统管理员判定由调用方组合 caller.isAdmin）。 */
  isProjectAdmin(projectId: string, userId: string): Promise<boolean>;
  /** 返回该用户直接担任 role = 'admin' 的全部 projectId（按 projectId 升序）。 */
  listAdministeredProjectIds(userId: string): Promise<string[]>;
  /** 各工程直接授权 Prod 访问用户（role = 'viewer'）的人数映射，供门户管理列表 O(1) 组装。 */
  viewerCoverageByProject(): Promise<ReadonlyMap<string, number>>;
}
```

- **组合根接线切换（`apps/api/src/`，零改动下游业务模块内部代码）**：
  - 当 `faceMode === "dev"` 时，`projects.service.list` 与 `projects.service.canSee` 自身即收敛至 `devCallerScope`（使得 `GET /api/v1/projects` 在纯粹 `Dev` 面直接只返回可编辑工程，未获 `'admin' | 'editor'` 赋权的同步账号登录后看到空工程列表，但可自行点击「新建工程」成为新工程管理员）。
  - 在 `all` 与 `dev` 模式下，`sessions-module.ts`（`canSeeProject` / `listVisibleProjects`）、`compose.ts` 中 `queue`（`canSeeProject`）、`batch-dispatch-module.ts`（`canSeeProject`）、`preview-relay-module.ts`（`projects.canSee` / `projects.list`）、`project-docs-module.ts`（`canSeeProject`）、`deploy-module.ts`（`canSeeProject`）以及 `modules/projects/git-endpoint.ts` 全部统一接入 **`projects.service.canEdit` / `projects.service.listEditable`**！由此，哪怕在一体模式 `all` 下，通过 `PUT /api/v1/projects/{projectId}/access` 被授予 `'viewer'` 的纯应用使用者也绝不能触碰任何 `Dev` 接口。

### 4.2 受研发编辑权管辖的 `Dev` 路由门禁全矩阵（`E1-S3`，严格对齐真实 OpenAPI 路径）

| 能力域 | 受控路由 / 端点（真实 OpenAPI 路径） | 路由声明级别 | 放行主体 | 未授权响应（遵循既有规范） |
|---|---|---|---|---|
| **1. `/dev` 工作台工程列表与概览** | `GET /api/v1/projects`（`dev` 面）、`GET /api/v1/projects/{projectId}`（`dev` 面）、`GET /api/v1/overview` | `user` | 系统管理员、本工程管理员（`'admin'`）、本工程协作者（`'editor'`） | 列表/概览自动过滤不可编辑工程（回 `200` 子集）；单工程详情回 `404 not_found`（防存在性探测） |
| **2. 探索与长保留问答会话** | `GET/POST /api/v1/projects/{projectId}/sessions`；`GET/DELETE /api/v1/projects/{projectId}/sessions/{sessionId}`；`POST /api/v1/projects/{projectId}/sessions/{sessionId}/start`（含 `{ reset: true }` 重置）、`POST .../stop`、`POST .../interrupt`、`POST .../messages`、`GET .../transcript`、`GET .../stream`；`POST /api/v1/projects/{projectId}/attachments` | `user` | 系统管理员、本工程 `'admin'`、本工程 `'editor'` | `404 not_found`（`sessions` 模块既有隐藏语义） |
| **3. 施工沙盒生命周期** | `GET/POST /api/v1/projects/{projectId}/sandboxes`；`POST /api/v1/projects/{projectId}/sandboxes/{sandboxId}/merge`；`POST /api/v1/projects/{projectId}/sandboxes/{sandboxId}/discard` | `user`（注：`GET/POST /api/v1/receipts` 为 `public` 沙盒一次性 Bearer 令牌回执口） | 系统管理员、本工程 `'admin'`、本工程 `'editor'` | `404 not_found` |
| **4. 任务队列与多工程批量派单** | `GET/POST /api/v1/projects/{projectId}/queue/tasks`；`GET /api/v1/projects/{projectId}/queue/tasks/{taskId}`；`POST /api/v1/projects/{projectId}/queue/tasks/{taskId}/{cancel\|pin\|resume\|retry}`；`POST /api/v1/batch-dispatch` | `user` | 系统管理员、本工程 `'admin'`、本工程 `'editor'` | 单工程队列回 `404 not_found`；`batch-dispatch` 对不可编辑工程在单工程结果项记未找到/拒绝，不越权入队 |
| **5. `preview-relay` 预览控制与同源代理** | 7 条控制路由：`GET /api/v1/previews`、`GET /api/v1/projects/{projectId}/preview`、`POST /api/v1/projects/{projectId}/preview/{start\|stop\|restart\|version-check}`、`GET /api/v1/projects/{projectId}/preview/log`；数据面：`ALL /preview` 与 `/preview/{slug}/*`（含 WebSocket Upgrade） | 控制路由 `user`；数据面经 `proxy-gate.ts` 验 `nexus_session` Cookie | 系统管理员、本工程 `'admin'`、本工程 `'editor'` | 未登录访问 `/preview/{slug}/*` 回 `401`；已登录无 `canEdit` 权限一律回 `404 not_found`（不泄露预览实例存在性） |
| **6. `Git Smart HTTP` 仓库推拉** | `GET /git/{slug}.git/info/refs`；`POST /git/{slug}.git/git-upload-pack`；`POST /git/{slug}.git/git-receive-pack` | 应用层 `gitAuthGuard`（个人访问令牌 Basic 认证） | 持有效 PAT 的系统管理员、本工程 `'admin'`、本工程 `'editor'` | 凭据无效回 `401` + `WWW-Authenticate: Basic`；凭据有效但无本工程 `canEdit` 回 `404 not_found`（`GA-13`） |
| **7. 工程文档与已绑服务器发版** | `/api/v1/projects/{projectId}/docs*`；`GET /api/v1/bindings`、`GET /api/v1/bindings/{bindingId}/releases/preflight`、`POST /api/v1/bindings/{bindingId}/releases`、`POST /api/v1/bindings/{bindingId}/rollback`、`GET /api/v1/releases`、`GET /api/v1/releases/{releaseId}`、`GET /api/v1/releases/{releaseId}/log` | `user`（注：`POST /api/v1/bindings`、`PATCH/DELETE /api/v1/bindings/{bindingId}`、`POST .../disable\|enable` 与 `/api/v1/servers*` 保持 `admin`） | 文档：系统管理员、本工程 `'admin'`、`'editor'`；发版：同时满足本工程 `canEdit` 且目标服务器 `servers.canSee` | `404 not_found`；写部署绑定或管服务器对非系统管理员回 `403 auth_forbidden` |
| **8. 工程元数据、协作者与管理员设置** | `PATCH/DELETE /api/v1/projects/{projectId}`；`GET/PUT /api/v1/projects/{projectId}/collaborators`；`GET /api/v1/projects/{projectId}/admins`；`PUT /api/v1/projects/{projectId}/admins` | 前 5 条 `user`；`PUT .../admins` 为 `admin` | 前 5 条：系统管理员或本工程 `'admin'`；`PUT .../admins`：仅系统管理员 | 工程不可见先回 `404 not_found`；工程可见（如 `'editor'`）但非本工程 `'admin'` 回 **`403 projects_forbidden`**；非系统管理员调 `PUT .../admins` 回 **`403 auth_forbidden`** |

---

## 5. `Prod` 面工程访问控制与门户管理下放（`E1-S2`）

### 5.1 工程级访问名单接口（`/api/v1/projects/{projectId}/access`）

- **解决的核心痛点**：存量 `PUT /api/v1/groups/{groupId}/projects` 是「以一个全局用户组为主语，改写该组能看的全部工程」，天然只能由系统管理员操作；工程管理员需要的是「以**自己所辖工程**为主语，配置哪些用户组与哪些具体用户可以访问本工程应用」。
- **窄只读组摘要口（独立 `modules/identity/acl-queries.ts`，不破 `GET /api/v1/groups` 的 `admin` 门禁）**：
  - 为严守 `modules/identity/service.ts`（现已 299/300 行）与 `repo.ts`（现已 383/400 行）行数红线，新建独立文件 **`modules/identity/acl-queries.ts`**（从 `modules/identity/index.ts` 导出 `createIdentityAclQueries(db)`），提供三个纯只读内部查询（不暴露新 HTTP 路由）：
    - `listGroupSummaries(): Promise<Array<{ id: string; name: string; memberCount: number }>>`（按 `name` 升序，仅含组 ID、组名与人数，不含组员名单）。
    - `groupsExist(groupIds: readonly string[]): Promise<boolean>` 与 `usersExist(userIds: readonly string[]): Promise<boolean>`（批量校验存在性，避免 N 次单查）。
  - 由 `apps/api/src/compose.ts` 注入 `createProjectsModule`，供 `GET / PUT /api/v1/projects/{projectId}/access` 与 `PUT .../collaborators`、`PUT .../admins` 使用。
- **双面挂载规则（`apps/api/src/compose-bindings.ts`，保留全部存量 `PROD_PROJECT_OPS`）**：
  - 在 `compose-bindings.ts:33` 存量 `PROD_PROJECT_OPS`（`listProjects`、`getGroupProjects`、`setGroupProjects`）基础上**无损追加**新纯库表操作（不纳入需读裸仓 Git 的 `getProject`）：
    ```ts
    const PROD_PROJECT_OPS = new Set([
      "listProjects",
      "getGroupProjects",
      "setGroupProjects",
      "listAdministeredProjects",
      "getProjectAdmins",
      "setProjectAdmins",
      "getProjectAccess",
      "setProjectAccess",
    ]);
    const DEV_EXCLUDED_PROJECT_OPS = new Set(["getProjectAccess", "setProjectAccess"]);
    ```
  - 由此：系统管理员在 `prod` 面的 `/api/v1/groups/{groupId}/projects` 100% 保持原样可用；`getProjectAccess` / `setProjectAccess` 在 `all` 与 `prod` 面挂载、在纯粹 `dev` 面（`faceMode === "dev"`）屏蔽（回 `404`）；`getProjectCollaborators` / `setProjectCollaborators` 在 `all` 与 `dev` 面挂载、在 `prod` 面屏蔽（回 `404`）。

### 5.2 `modules/portal` 管理路由降级为 `user` + 用例层强门禁

原先 `modules/portal/routes.ts` 将以下 3 条路由全部标为 `route("admin", ...)`，导致非系统管理员的工程管理员被 `accessGuard` 直接拦在门外。Slice 2A 将其访问级别统一改为 **`route("user", ...)`**，并在 `modules/portal/service.ts` 用例层实施强门禁：

1. **`GET /api/v1/portal/admin/apps`（`listProdAdminApps`，`admin` → `user`）**：
   - 若 `caller.isAdmin === true`：返回全量工程的 `ProdAdminApp[]`（行为与存量完全一致）。
   - 若 `caller.isAdmin === false`：调用 `projects.listAdministeredProjectIds(caller.id)`：
     - 若返回空数组（普通用户，未担任任何工程的工程管理员）：**立即返回 `403 auth_forbidden`（`"需要管理员或工程管理员权限"`）**——既防止普通用户枚举应用管理台，又保证存量 `portal-guards.integration.test.ts` 中普通用户 `bob` 访问 `/api/v1/portal/admin/apps` 得 `403 auth_forbidden` 断言 100% 通过！
     - 若非空：仅返回 `projectId ∈ administeredSet` 的工程行！
2. **`PUT /api/v1/portal/admin/apps/{projectId}`（`upsertPortalAppEntry`，`admin` → `user`）** 与 **`DELETE /api/v1/portal/admin/apps/{projectId}`（`resetPortalAppEntry`，`admin` → `user`）**：
   - 用例层第一句执行：`if (!caller.isAdmin && !(await deps.projects.isProjectAdmin(projectId, caller.id))) return err("auth_forbidden", "只有系统管理员或本工程管理员可以管理应用入口", 403);`。
   - 门禁通过后再查工程存在性（不存在按存量契约回 **`404 not_found`**）并执行 `portal_app_entries` 写入或重置，同事务发射既有 **`portal.entry.updated`** 事件（以 `reset: false | true` 区分更新与重置）。
3. **`ProdAdminApp` 契约向后兼容扩充（11 键 → 12 键，必填仍为 11 键）**：
   - 在存量 11 键（`projectId`、`slug`、`displayName`、`avatar`、`deployed`、`enabledBindingCount`、`groupCount`、`zeroGroupWarning`、`entry`、`authority`、`resolvedEntryUrl`）之上增加 `directUserCount: z.number().int().min(0).optional()`（运行时恒填该工程 `role = 'viewer'` 人数；Zod 标 `.optional()` 确保 `T-0115` 不触碰 `apps/web/src/lib/backup.test.ts` 即可 100% 过 `tsc`）。
   - `zeroGroupWarning` 计算升级为：`deployed && groupCount === 0 && directUserCount === 0`（当工程管理员已直接授权个人访问时，不再误报「零访问覆盖」告警）。

---

## 6. 新增 / 变更 HTTP 契约与同事务 `EventLog.emit` 规格

### 6.1 路由总表、注册顺序铁律与 Zod 数据形状

> **拆分与注册顺序铁律**：
> 1. `modules/projects/routes.ts` 现已 232 行，所有新增路由声明拆入纯数据文件 **`modules/projects/acl-routes.ts`**（仅依赖 `@nexus/http-kit` 与 `zod`），由 `routes.ts` 合并导出 `projectRoutes`。
> 2. **静态路径先于参数路径注册（关键）**：`apps/api/src/http/route-match.ts` 按注册顺序执行 `table.find` 首匹配，Hono 路由树同理。因此 **`GET /api/v1/projects/administered`（`listAdministeredProjectsRoute`）必须在 `projectRoutes` 与 `projects.bindings` 中排在 `GET /api/v1/projects/{projectId}`（`getProjectRoute`）之前**，否则 `/api/v1/projects/administered` 会被 `{projectId}` 截获并因非 UUID 报 `400`！

| `operationId` | 方法与路径 | 访问级别 | 挂载面（`all` / `dev` / `prod`） | 请求体 / 响应体 Zod 契约与错误码 |
|---|---|---|---|---|
| `listAdministeredProjects` | `GET /api/v1/projects/administered` | `user` | `all`、`dev`、`prod` | **注册在 `getProject` 之前**。<br>`200`: `{ projectIds: z.array(z.string().uuid()) }`（当前用户 `role = 'admin'` 的工程 ID 列表；前端组合 `user.isAdmin \|\| projectIds.length > 0` 判定入口显隐，全程 0 探测性 403） |
| `getProjectAdmins` | `GET /api/v1/projects/{projectId}/admins` | `user` | `all`、`dev`、`prod` | 用例门禁：不可见回 `404 not_found`；`!(caller.isAdmin \|\| isProjectAdmin)` 回 `403 projects_forbidden`。<br>`200`: `{ projectId: uuid, userIds: z.array(uuid) }` |
| `setProjectAdmins` | `PUT /api/v1/projects/{projectId}/admins` | `admin` | `all`、`dev`、`prod` | 请求体：`{ userIds: uniqueUuidArray.min(1).max(100) }`（空数组或重复 UUID 回 `400 invalid_request`；任一用户不存在回 `400 invalid_request`；工程不存在回 `404 not_found`）。<br>`200`: `{ projectId: uuid, userIds: z.array(uuid) }` |
| `getProjectCollaborators` | `GET /api/v1/projects/{projectId}/collaborators` | `user` | `all`、`dev`（`prod` 回 `404`） | 用例门禁：不可见回 `404 not_found`；`!(caller.isAdmin \|\| isProjectAdmin)` 回 `403 projects_forbidden`。<br>`200`: `{ projectId: uuid, adminUserIds: z.array(uuid), editorUserIds: z.array(uuid) }` |
| `setProjectCollaborators` | `PUT /api/v1/projects/{projectId}/collaborators` | `user` | `all`、`dev`（`prod` 回 `404`） | 用例门禁同上。请求体：`{ userIds: uniqueUuidArray.max(500) }`（任一用户不存在回 `400 invalid_request`；若传入 ID 已在 `adminUserIds` 中，自动保留其 `'admin'` 身份并从 `'editor'` 写入集中幂等剔除重复）。<br>`200`: `{ projectId: uuid, adminUserIds: z.array(uuid), editorUserIds: z.array(uuid) }` |
| `getProjectAccess` | `GET /api/v1/projects/{projectId}/access` | `user` | `all`、`prod`（`dev` 回 `404`） | 用例门禁：不可见回 `404 not_found`；`!(caller.isAdmin \|\| isProjectAdmin)` 回 `403 projects_forbidden`。<br>`200`: `{ projectId: uuid, groupIds: z.array(uuid), userIds: z.array(uuid), availableGroups: z.array(z.object({ id: uuid, name: z.string(), memberCount: z.number().int().min(0) })) }` |
| `setProjectAccess` | `PUT /api/v1/projects/{projectId}/access` | `user` | `all`、`prod`（`dev` 回 `404`） | 用例门禁同上。请求体：`{ groupIds: uniqueUuidArray.max(200), userIds: uniqueUuidArray.max(500) }`（任一组或用户不存在回 `400 invalid_request`）。<br>`200`: `{ projectId: uuid, groupIds: z.array(uuid), userIds: z.array(uuid) }` |
| `listProdAdminApps` / `upsertPortalAppEntry` / `resetPortalAppEntry` | `GET /api/v1/portal/admin/apps`、`PUT / DELETE /api/v1/portal/admin/apps/{projectId}` | **`user`**（原 `admin`） | `all`、`prod`（`dev` 回 `404`） | 用例门禁：`listProdAdminApps` 对 `isAdmin` 回全集，对有管辖工程的用户仅回所辖子集，对无管辖工程的普通用户回 `403 auth_forbidden`；`PUT`/`DELETE` 对 `!(isAdmin \|\| isProjectAdmin)` 回 `403 auth_forbidden`，工程不存在回 `404 not_found` |

### 6.2 同事务 `EventLog.emit` 事件规格（`source = "projects"`）

全部写入操作在 `db.transaction` 内与业务表更新原子提交；当目标集合排序后与存量集合完全一致时，**幂等回 `200` 且不重复发射事件**（对齐既有 `setGroupProjects` 规格 `G-30`）：

| 事件 `type` | `subject` | `payload` 精确结构 | 触发时机 |
|---|---|---|---|
| `projects.admins.changed` | `projectId` | `{ projectId: string, actorId: string, addedUserIds: string[], removedUserIds: string[], userIds: string[] }` | 系统管理员调用 `PUT /api/v1/projects/{projectId}/admins` 且管理员集合实际发生增减时 |
| `projects.collaborators.changed` | `projectId` | `{ projectId: string, actorId: string, addedUserIds: string[], removedUserIds: string[], userIds: string[] }` | 系统管理员或本工程管理员调用 `PUT /api/v1/projects/{projectId}/collaborators` 且 `'editor'` 集合实际发生增减时 |
| `projects.access.changed` | `projectId` | `{ projectId: string, actorId: string, groupIds: string[], userIds: string[], addedGroupIds: string[], removedGroupIds: string[], addedUserIds: string[], removedUserIds: string[] }` | 系统管理员或本工程管理员调用 `PUT /api/v1/projects/{projectId}/access` 且本工程访问组或 `'viewer'` 用户集合实际发生增减时 |

---

## 7. 后端文件拆分预算与契约单测同步清单（`T-0115`）

### 7.1 后端文件拆分（严守单文件 `≤ 400` 行、`service.ts ≤ 300` 行）

| 文件路径 | 动作 | 预算行数 | 职责说明 |
|---|---|---|---|
| `modules/projects/schema.ts` | 修改 | ≤ 85 行 | 增加 `projectMembers` 表定义与主键/角色约束/索引 |
| `modules/projects/acl-routes.ts` | 新建 | ≤ 190 行 | 纯数据声明 7 条工程级管理员/协作者/访问控制路由与 Zod Schema |
| `modules/projects/acl.ts` | 新建 | ≤ 230 行 | `canEdit`、`listEditable`、`isProjectAdmin`、`get/setProjectAdmins`、`get/setProjectCollaborators`、`get/setProjectAccess` 用例实现 |
| `modules/projects/acl-repo.ts` | 新建 | ≤ 190 行 | `project_members` 与按工程维度替换 `project_groups` 的 SQL 仓储函数（保持 `repo.ts` 276 行不破 400 行红线） |
| `modules/projects/events.ts` | 修改 | ≤ 130 行 | 增加 3 类新事件发射辅助函数 |
| `modules/projects/create.ts` / `routes.ts` / `service.ts` / `shared.ts` / `index.ts` | 修改 | 各 ≤ 250 行 | 新建工程同事务写入初始 `'admin'`；`PATCH`/`DELETE` 切 `isProjectAdmin`；确保 `listAdministeredProjects` 先于 `getProject` 注册并绑定 |
| `modules/identity/acl-queries.ts` / `index.ts` | 新建 / 修改 | `acl-queries.ts` ≤ 110 行 | 独立实现并导出 `createIdentityAclQueries(db)`（含 `listGroupSummaries`、`groupsExist`、`usersExist`），**零修改**已贴近上限的 `identity/service.ts`（299 行）与 `identity/repo.ts`（383 行） |
| `modules/portal/routes.ts` / `schemas.ts` / `service.ts` / `read.ts` | 修改 | 各 ≤ 250 行 | 3 条管理路由改为 `user` 级；用例层按 `isAdmin \|\| isProjectAdmin` 过滤/拦截；`ProdAdminApp` 增可选 `directUserCount` |
| `apps/api/src/compose.ts` / `compose-bindings.ts` / 各 `*-module.ts` | 修改 | `compose.ts` ≤ 340 行 | 注入 `faceMode` 与 `createIdentityAclQueries(input.db)`；`Dev` 下游模块统一接 `canEdit` / `listEditable`；双面路由过滤保留 `getGroupProjects`/`setGroupProjects` |

### 7.2 契约单测与集成测试同步清单（`T-0115` 必做）

1. **同步更新 `apps/api/src/portal-contract.test.ts`**：
   - 将 4 条 `/api/v1/portal/*` 路由的 `x-auth` 期望从 `["user", "admin", "admin", "admin"]` 更新为 `["user", "user", "user", "user"]`。
   - `ProdAdminApp` 形状断言从全必填 `strict(adminApp, PROD_ADMIN_APP_KEYS, ...)` 调整为：`keysOf(adminApp)` 精确等于 12 键（`[...PROD_ADMIN_APP_KEYS, "directUserCount"].sort()`），`requiredOf(adminApp)` 仍精确等于原 11 键（`PROD_ADMIN_APP_KEYS.sort()`），`additionalProperties: false`。
2. **确认既有契约单测零修改原样全绿**：
   - `apps/api/src/projects-contract.test.ts`（按 5 个核心 `operationId` 与 `MEMBER` 三方法断言，不限制新增 `/api/v1/projects/administered` 与 `/api/v1/projects/{projectId}/{admins|collaborators|access}`，无需改动即绿）。
   - `apps/api/src/identity-contract.test.ts`、`people-contract.test.ts`、`prod-auth-contract.test.ts` 原样全绿。
3. **新增契约单测 `apps/api/src/projects-acl-contract.test.ts`（L1）**：锁定 7 条新路由的 `operationId`、`x-auth` 访问级别、请求/响应字段集合、禁止泄露字段，以及 `listAdministeredProjects` 在绑定表中的顺序先于 `getProject`。
4. **新增集成测试 `apps/api/src/two-tier-admin.integration.test.ts`（L2）**：
   - 覆盖 `E1-S4`：普通用户 `alice` 新建工程自动成为 `'admin'`，调 `GET /api/v1/projects/administered` 返回该工程 ID（验证未被 `{projectId}` 截获为 400），可 `PATCH`/`DELETE`；系统管理员 `chief` 将 `'admin'` 移交给 `bob` 后，`alice` 再 `PATCH`/管协作者得 `403 projects_forbidden`，`bob` 接管成功，且发射 `projects.admins.changed`。
   - 覆盖 `E1-S3`：在 `faceMode: "dev"` 下，`bob` 赋予 `carol` `'editor'` 后，`carol` 在 `GET /api/v1/projects`、`GET /api/v1/overview`、问答会话、沙盒创建、队列 `/queue/tasks` 入队、`preview-relay` 与 Git HTTP 推拉全部放行，但调 `DELETE` 或 `PUT .../collaborators` 得 `403 projects_forbidden`；收回 `'editor'` 后立即全链路回 `404 not_found`。
   - 覆盖 `E1-S2` 与「生产权限不上开发面」：`bob` 在 `Prod` 调 `PUT /api/v1/projects/{id}/access` 授权用户组与直接用户 `dave`（`'viewer'`），并调 `PUT /api/v1/portal/admin/apps/{id}` 修改门户配置（验证发射 `portal.entry.updated`）；`dave` 调 `GET /api/v1/portal/apps` 与 `GET /api/auth/check?app=<slug>` 立即 `200`（`X-Nexus-Role: user`），但 `dave` 访问任意 `Dev` 会话/沙盒/预览/Git 接口一律 `404`；纯普通用户 `dave` 调 `GET /api/v1/portal/admin/apps` 仍得 `403 auth_forbidden`；系统管理员在 `prod` 面调 `GET/PUT /api/v1/groups/{groupId}/projects` 照常 `200`。

---

## 8. 前端交互设计与文件拆分预算（`T-0116`，`ADR-0004` 合规）

### 8.1 交互闭环设计

1. **轻量工程管理员身份感知（零探测性 403）**：
   - 新增 `apps/web/src/lib/use-administered-projects.ts`：已登录状态下查询 `GET /api/v1/projects/administered`，导出 `{ projectIds, isProjectAdminOf(id), hasAnyAdministeredProject }`。
2. **`Dev` 面「协作与权限」抽屉（对齐 Wave 1 `/dev` 工作台与 `/projects/$projectId`）**：
   - 在 `/dev` 当前选中工程顶栏（`ProjectFocusHeader`）及 `/projects/$projectId` 工程详情页头，当 `user.isAdmin || isProjectAdminOf(projectId)` 为真时显示次级按钮「协作与权限」（普通协作者 `'editor'` 不显示管理写入口，只读可见「协作者」身份徽标）。
   - 点击展开右侧抽屉 `ProjectTeamDrawer`（无原生弹窗，使用 `packages/ui-kit` 抽屉/面板语义件）：
     - **区块一：研发协作者（`Dev` 编辑权）**：基于 `GET /api/v1/people` 搜索过滤已在册人员（排除当前工程管理员），勾选增删并保存至 `PUT /api/v1/projects/{projectId}/collaborators`；卡内常显提示「获授权成员可在研发工作台参与问答、创建沙盒、实时预览与推送代码」，失败统一走 `failureOf(result)` 行内红字提示。
     - **区块二：工程管理员（系统管理员可编辑，工程管理员只读查看）**：系统管理员可增补或移交工程管理员（`PUT /api/v1/projects/{projectId}/admins`）；若操作将清空最后一名管理员则前端禁用移除按钮，移交提交走两步确认 `ConfirmButton`。
3. **`Prod` 面工程级应用管理与访问授权（`/prod` 与 `/apps`）**：
   - **侧栏与路由门禁升级**：`AppSidebar`（`prod` / `all` 模式）在 `user.isAdmin || hasAnyAdministeredProject` 时展示「生产治理」（`/prod`）导航项；`/apps` 应用卡片对本人所辖工程提供「管理访问与入口」快捷深链跳至 `/prod`。
   - **`/prod` 分权渲染（零越权 403 请求）**：
     - 纯普通用户（`!user.isAdmin && !hasAnyAdministeredProject`）：保持既有 `<AdminRequired>` 提示，不发任何管理接口请求。
     - 非系统管理员的工程管理员（`!user.isAdmin && hasAnyAdministeredProject`）：页面标题副文案显示「管理您所辖工程的应用卡片与访问授权」，**仅挂载并请求 `<ProdAppsPanel>`**，隐藏且不挂载系统管理员专属的平台热备（`Backup`）、异地容灾（`DR`）、运行时巡检与平台快捷卡面板！
     - 系统管理员（`user.isAdmin`）：完整渲染全部生产治理面板与全量工程行。
   - **应用行新增「访问授权」面板（`ProdProjectAccessSheet`）**：在 `ProdAppsPanel` 每行操作区紧邻「编辑入口」新增「访问授权」按钮，点击在行内或侧抽屉打开该工程的用户组勾选（来自 `availableGroups`）与直接访问用户搜索多选（来自 `GET /api/v1/people`），提交 `PUT /api/v1/projects/{projectId}/access` 后立即刷新 `listProdAdminApps`（更新「访问组 / 直接用户」计数与零覆盖提醒徽标）。

### 8.2 前端文件拆分预算（全部新增/修改文件 `≤ 300` 行）

| 文件路径 | 动作 | 预算行数 | 职责说明 |
|---|---|---|---|
| `apps/web/src/lib/use-administered-projects.ts` | 新建 | ≤ 90 行 | 封装 `listAdministeredProjects` 请求与工程级管理员派生辅助函数 |
| `apps/web/src/components/projects/project-team-drawer.tsx` | 新建 | ≤ 240 行 | `Dev` 面工程协作者（`'editor'`）增删与系统管理员工程管理员（`'admin'`）指派/移交抽屉 |
| `apps/web/src/components/portal/prod-project-access-sheet.tsx` | 新建 | ≤ 240 行 | `Prod` 面单工程用户组 + 直接访问用户（`'viewer'`）勾选授权面板 |
| `apps/web/src/components/portal/prod-apps-panel.tsx` | 修改 | ≤ 270 行 | 展示「访问组 + 直接用户」覆盖摘要，挂载「访问授权」按钮与 `ProdProjectAccessSheet` |
| `apps/web/src/routes/prod.tsx` | 修改 | ≤ 210 行 | 按 `user.isAdmin` 与 `hasAnyAdministeredProject` 分级挂载面板，确保非系统管理员零越权请求 |
| `apps/web/src/components/app-sidebar.tsx` / `routes/apps.tsx` | 修改 | 各 ≤ 240 行 | 侧栏对工程管理员展示 `/prod` 入口；`/apps` 对所辖工程卡提供管理快捷链接 |
| `apps/web/src/routes/projects/$projectId.tsx` 及 `/dev` 页头组件 | 修改 | 各 ≤ 280 行 | 挂载「协作与权限」按钮与 `ProjectTeamDrawer`，控制设置/删除按钮仅对系统管理员与本工程管理员显式可用 |
| `apps/web/e2e/two-tier-admin.spec.ts` | 新建 | ≤ 260 行 | Playwright 端到端全链路验收（普通用户建工程自动晋升 → `Dev` 赋权协作者同写 → `Prod` 授权访问实时生效且不上 `Dev` → 系统管理员移交管理员；含 `430×932` 窄屏零横向溢出断言） |

### 8.3 `ADR-0004` 视觉合规核查表

- 仅使用 `packages/ui-kit/src/styles.css` 中的命名语义类（`text-ui`、`text-caption`、`text-foreground`、`text-ink-2`、`text-ink-3`、`bg-surface`、`border-border`、`rounded-control`、`shadow-soft`），零硬编码像素或色值、零网络字体。
- 完整说明句一律使用 `text-foreground` 或 `text-ink-2`；`text-ink-3` 仅做字段标签与计数辅助标签；`text-ink-4` 仅做搜索框占位符；组件内零 `dark:` 分支；按钮无阴影；时间统一经 `formatLocalTime` 格式化；`768px` 以下抽屉与列表自动单列折行无横向滚动条。
