# 设计 P2：应用大厅（`/apps`）、生产管理台（`/prod`）与边缘 `auth_request` 模板

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-06 |
| 状态 | 定稿（Wave 1-C），供 Wave 2 后端与前端实现卡并行开工 |
| 对应的规格 | [规格：应用大厅、生产管理台与工程入口元数据](../../spec/apps-portal.md)（`AP-01` 至 `AP-14`）；联动 [意见规格](../../spec/feedback.md) `FB-43`、[生产认证规格](../../spec/prod-auth.md) `PA-05` 至 `PA-09`、[备份规格](../../spec/backup.md) `BK-18` |
| 读者 | Wave 2 P2 后端实现代理、P2 前端实现代理、独立审查代理 |
| 跟着 | [proposal.md](proposal.md)、[ADR 0002](../../adr/0002-模块解剖与契约管线.md)、[ADR 0004](../../adr/0004-视觉语言.md)、[ADR 0006](../../adr/0006-模块之间的三种关系.md)、[`infra/nginx/edge.conf.example`](../../../infra/nginx/edge.conf.example) |

行为以 `docs/spec/apps-portal.md` 为准。本文新建独立领域模块 `modules/portal`，在不修改 `modules/projects` 既有七键 `Project` 契约的前提下承载应用入口元数据与大厅/管理台只读聚合，并冻结边缘 nginx `auth_request` 模板与 ADR 0004 前端页面设计。

## 目标与非目标

- **目标**：
  1. 新建 `modules/portal`（4 条 OpenAPI 路由、1 张表 `portal_app_entries`、1 条审计事件 `portal.entry.updated`、零请求路径阻塞）；
  2. 在 `modules/projects` 出口仅增 1 条只读计数方法 `groupCoverageByProject()`（供「零组授权告警」使用，不改既有路由与表）；
  3. 扩展 `infra/nginx/edge.conf.example`，补齐生产面 `auth_request` 子请求与 `/signin-oidc` 模板段；
  4. 在 `apps/web` 实现 `/apps` 应用大厅页、`/prod` 生产管理台页、面模式（`faceMode`）路由重定向与侧栏适配、以及到 `/my-feedback?projectId=<projectId>` 的用户意见联动。
- **非目标**：不改 `Project` 7 键响应、不改 `modules/feedback` 后端、不建桌面壳页（`/shell`、`R188`）或科普页（`/arch`、`R189`）、不在 `/prod` 重复编写人员/用户组管理表单。

## 模块边界与依赖方向

```
浏览器 ──会话 cookie──▶ accessGuard ──▶ modules/portal（4 条路由）
                                         ├─ 写：portal_app_entries（FK projects.id ON DELETE CASCADE）
                                         ├─ 写：EventLog.emit（portal.entry.updated，同事务）
                                         ├─ 只读注入：projects.service.{list, slugOf, groupCoverageByProject}
                                         │            （管理员 caller 调 list 返回全量工程；slugOf 兼判存在并取短名）
                                         ├─ 只读注入：deploy.service.{listAllBindings, deployedTargetOf}
                                         └─ 只读注入：servers.service.factsOf
```

- **严格单向依赖（`apps → modules → packages`）**：
  - `modules/portal` 仅依赖 `projects` 出口（引用 `projects` 表建外键 + 注入只读函数）、`deploy` 出口（类型 `BindingShape`/`Health` + 注入只读函数）、`servers` 出口（类型 `ServerFacts`）与 `event-log`。
  - `projects`、`deploy`、`servers`、`feedback`、`identity` 对 `portal` **零 import**，`pnpm run arch` 必过。
  - **纯读库零阻塞**：大厅与管理台接口绝不调执行器、绝不跑 `git`、绝不发外呼 HTTP；健康状态、运行版本、最近探测时刻全部取自 `deploy_bindings` 既有列。
- **单文件 ≤ 400 行、`service.ts` ≤ 300 行拆分计划**：

| 文件 | 职责（均 ≤ 400 行） |
|---|---|
| `modules/portal/index.ts` | 唯一出口：`createPortalModule(deps)`、路由绑定、导出 `portalContract`、`portalAppEntries`、错误码、事件与纯规则 |
| `modules/portal/routes.ts` | 4 条路由纯数据声明（铁律 5） |
| `modules/portal/schemas.ts` | 严格 Zod 形状：`appEntryConfigSchema`、`portalAppSchema`、`prodAdminAppSchema`、`authoritySnapshotSchema` |
| `modules/portal/rules.ts` | 纯函数校验：子路径正则与保留前缀表 `RESERVED_SUBPATHS`、外部 URL 与公网明文 `http://` 拦截 `isInsecureExternalUrl`、允许图标白名单 `ALLOWED_ICONS`、`resolveEntryUrl` |
| `modules/portal/codes.ts` | 三个错误码：`portal_subpath_taken`、`portal_subpath_reserved`、`portal_insecure_entry_url` |
| `modules/portal/events.ts` | `PORTAL_ENTRY_UPDATED = "portal.entry.updated"` 及严格 payload schema |
| `modules/portal/schema.ts` | 单表 `portal_app_entries` 定义（唯一引用 `@nexus/projects` 出口 `projects` 表） |
| `modules/portal/repo.ts` | 全部 SQL（按工程读、全量读、UPSERT、DELETE、生效子路径冲突查重） |
| `modules/portal/service.ts` | 用例门面（≤ 300 行）：`listUserApps`、`listAdminApps`、`upsertEntry`、`resetEntry` |
| `modules/portal/shared.ts` | `PortalDeps`、`Caller`、`DEFAULT_ENTRY` 等共享类型与常量 |
| `modules/portal/module.md` | 一页模块卡 |
| `modules/portal/*.test.ts` | 纯规则表驱动单测（子路径、保留前缀、明文 http 拦截、排序与零组告警判定） |
| `apps/api/src/portal-module.ts` | 组合根接线文件，并在 `compose.ts`、`contract-sources.ts` 注册 |

## 契约（OpenAPI 3.1）

声明于 `modules/portal/routes.ts`，标签 `portal`，全部路径在 `/api/v1/portal` 下（已核对未占用）：

| 方法与路径 | operationId | 访问级别 | 请求入参（严格 Zod） | 成功响应 | 声明的错误状态 |
|---|---|---|---|---|---|
| `GET /api/v1/portal/apps` | `listPortalApps` | `user` | 无 | 200 `{ apps: PortalApp[] }` | 401, 500 |
| `GET /api/v1/portal/admin/apps` | `listProdAdminApps` | `admin` | 无 | 200 `{ apps: ProdAdminApp[] }` | 401, 403, 500 |
| `PUT /api/v1/portal/admin/apps/{projectId}` | `upsertPortalAppEntry` | `admin` | Params：`{ projectId: uuid }`；Body：`AppEntryConfig` | 200 `{ entry: AppEntryConfig, resolvedEntryUrl: string }` | 400, 401, 403, 404, 409, 500 |
| `DELETE /api/v1/portal/admin/apps/{projectId}` | `resetPortalAppEntry` | `admin` | Params：`{ projectId: uuid }` | 200 `{ ok: true }` | 400, 401, 403, 404, 500 |

核心 Zod 形状定义（全用 `z.strictObject`）：

```ts
export const appEntryConfigSchema = z.strictObject({
  entryMode: z.enum(["subpath", "external"]),
  subpath: z.string().max(128),
  externalUrl: z.string().max(512),
  icon: z.string().max(32),
  description: z.string().max(200),
  published: z.boolean(),
  sortOrder: z.number().int().min(-10_000).max(10_000),
});

export const portalAppSchema = z.strictObject({
  projectId: uuid,
  slug: z.string(),
  displayName: z.string(),
  avatar: z.string(),
  icon: z.string(),
  description: z.string(),
  entryUrl: z.string(),
  entryMode: z.enum(["subpath", "external"]),
  health: healthSchema,
  runningVersion: z.string(),
  deployedAt: datetimeOrEmpty,
  role: z.enum(["user", "admin"]),
});
```

- **保留前缀列表（`RESERVED_SUBPATHS`）**：`api`、`git`、`assets`、`login`、`logout`、`signin`、`signin-oidc`、`apps`、`prod`、`feedback`、`my-feedback`、`projects`、`sessions`、`servers`、`data-map`、`receipts`、`people`、`groups`、`settings`、`access-tokens`、`backups`、`ai-gateway`。
- **允许图标集合（`ALLOWED_ICONS`）**：空串（表示回退 `project.avatar` 或短名首字）或封闭的线性 Lucide 图标名子集（`app-window`、`bar-chart-3`、`book-open`、`box`、`briefcase`、`calculator`、`clipboard-list`、`database`、`file-text`、`folder`、`globe`、`layers`、`layout-grid`、`shield`、`sparkles`、`terminal`、`wrench`），避免任意字符串或运行时动态注入。
- **生效子路径冲突查重**：对 `entryMode = "subpath"` 的所有工程（包含未写入 `portal_app_entries`、默认取 `slug` 的工程），其小写归一后的生效子路径不得重名；写入前校验且在 `portal_app_entries.effective_subpath` 上建条件唯一索引兜底并发，撞索引时 `isUniqueViolation` 翻为 `409 portal_subpath_taken`。

## 表与迁移计划

迁移文件：`apps/api/drizzle/<序号>_portal.sql`（合并队列按空位占 `0023+`，`drizzle-kit generate --name portal`）。

```ts
export const portalAppEntries = pgTable(
  "portal_app_entries",
  {
    projectId: uuid("project_id")
      .primaryKey()
      .references(() => projects.id, { onDelete: "cascade" }),
    entryMode: text("entry_mode").notNull().default("subpath"),
    subpath: text("subpath").notNull().default(""),
    /**
     * 仅在 entry_mode = 'subpath' 时存小写生效子路径（subpath 非空则取之，否则取工程 slug），
     * 供唯一索引并发防撞；entry_mode = 'external' 时为 null。
     */
    effectiveSubpath: text("effective_subpath"),
    externalUrl: text("external_url").notNull().default(""),
    icon: text("icon").notNull().default(""),
    description: text("description").notNull().default(""),
    published: boolean("published").notNull().default(true),
    sortOrder: integer("sort_order").notNull().default(0),
    /** 不建外键：改过入口的管理员账号删除不受阻。 */
    updatedById: uuid("updated_by_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check("portal_app_entries_mode_check", sql`${table.entryMode} in ('subpath', 'external')`),
    uniqueIndex("portal_app_entries_subpath_unique")
      .on(table.effectiveSubpath)
      .where(sql`${table.effectiveSubpath} is not null`),
  ],
);
```

- 与既有未建行工程的冲突校验：由于尚未写入 `portal_app_entries` 的工程默认以 `slug` 为生效子路径，用例在事务内先检查是否存在其他工程满足 `lower(other.slug) === candidate` 且未切为 `external` 或其他子路径；对并发写入同子路径再由 `portal_app_entries_subpath_unique` 唯一索引把关。

## 事件

| 事件名 | 触发时机 | `subject` | `payload` 严格键集 |
|---|---|---|---|
| `portal.entry.updated` | `PUT` 实际变更字段或 `DELETE` 删除了自定义行 | `projectId` | `projectId`、`actorId`、`entryMode`、`published`、`reset`（布尔） |

- `source` 为 `"portal"`，`traceId` 等于请求号；与表写入在同一数据库事务提交；原值重发或重置本就默认的行不写库、不发事件（AP-10）。

## 边缘 nginx `auth_request` 模板接线（`infra/nginx/edge.conf.example`）

在 `infra/nginx/edge.conf.example` 中把现有占位应用段（129–142 行）升级为带 `auth_request` 的生产范例，并补上 `/signin-oidc` 代理段（全部地址使用占位符，零真实 IP/域名）：

```nginx
    # OIDC 标准回调路径：转到平台后端（规格 PA-01、AP-11）
    location = /signin-oidc {
        proxy_pass http://<上游地址>;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    # 未登录重定向到平台登录页，携带原相对路径供登录后回跳
    location @nx_login {
        return 302 /login?next=$request_uri;
    }

    # 已登录但无权访问该应用：回到应用大厅并带无权提示
    location @nx_forbidden {
        return 302 /apps?forbidden=1;
    }

    # 每个托管应用复制以下两段（替换 <工程短名>、<子路径>、<应用上游>）：
    location = /_nxauth_<工程短名> {
        internal;
        proxy_pass http://<上游地址>/api/auth/check?app=<工程短名>;
        proxy_http_version 1.1;
        proxy_pass_request_body off;
        proxy_set_header Content-Length "";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Original-URI $request_uri;
    }

    location /<子路径>/ {
        auth_request /_nxauth_<工程短名>;
        auth_request_set $nx_user $upstream_http_x_nexus_user;
        auth_request_set $nx_role $upstream_http_x_nexus_role;

        error_page 401 = @nx_login;
        error_page 403 = @nx_forbidden;

        proxy_pass http://<应用上游>/;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Prefix /<子路径>;
        # 强制覆盖：浏览器伪造的同名头永远进不到应用后端（规格 PA-04、AP-11）
        proxy_set_header X-Nexus-User $nx_user;
        proxy_set_header X-Nexus-Role $nx_role;
    }
```

## 界面设计（严格遵循 ADR 0004）

全部组件来自 `@nexus/ui-kit`，严禁硬编码像素/色值/深色分支/`style=`/原生弹窗。

### 1. 应用大厅页（`apps/web/src/routes/apps.tsx` + `apps/web/src/components/portal/`）

- **布局**：`PageHeader`（标题「应用大厅」、简介「你有权访问的已上线应用」、右侧操作：管理员见「普通用户视角预览」切换钮 + 「生产管理台」链接钮、全员见刷新钮）+ `PageBody`（`wide`，最大宽 1120px）。
- **状态提示条**：
  - 若 URL 带 `forbidden=1`，页顶常显 `Notice`（`tone="info"`，`title="没有访问权限"`，复用 `packages/ui-kit/src/notice.tsx` 既有 `"info" | "error" | "success"` 三档）：「你没有访问那个应用的权限；如需使用请联系管理员授权」。
  - 若管理员开启了普通用户视角预览（写入同源 `nx_as_user=1; Path=/; SameSite=Lax; Max-Age=86400`），页顶常显提示条「当前正以普通用户视角预览托管应用」+「退出预览」按钮。
- **卡片网格**：`grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3`（768px 以下自动单列，无横向溢出）。每张卡片使用 `rounded-card border border-border bg-card p-5 shadow-soft`：
  - 顶部行：图标（按 `icon` 查静态 Lucide 映射表，空则渲染 `avatar` / 首字圆章）+ 标题（`displayName || slug`，`text-body font-semibold`）+ 健康 `StatusBadge`（`healthy` 正常、`unhealthy`/`stopped`/`unreachable` 异常、`unknown` 未知）；
  - 中段：`description`（`text-ui text-ink-2`，最多两行；空则省略）+ 版本元信息（`runningVersion` 等宽 `text-caption text-ink-3` + `formatLocalTime(deployedAt)`）；
  - 底部操作行：主动作链接按钮「打开应用」（`href={entryUrl}`，`target="_blank" rel="noopener noreferrer"`，同源与外链一致不丢当前大厅状态）+ 次动作按钮「提意见」（`<Link to="/my-feedback" search={{ projectId: app.projectId }}>`，直接预选工程，无缝联动 Wave 1-A 用户意见页！）。
- **空态与故障态**：请求失败常显 `Notice`（`tone="error"` + `requestId`）并保留上次已加载列表；列表为空显示居中文案「还没有可用的应用」与引导语。

### 2. 生产管理台页（`apps/web/src/routes/prod.tsx`）

- **访问闸**：非管理员直接渲染既有 `<AdminRequired title="生产管理台" />`，不挂载管理数据子组件（零管理请求发出）。
- **三块布局（`PageBody` wide 1120px）**：
  1. **快捷导航栏**：一排轻卡片直达 `/people`（人员与并号）、`/groups`（用户组授权）、`/feedback`（意见分拣）、`/data-map`（数据地图）、`/settings`（平台设置）。
  2. **生产应用与入口管理 `Panel`**：列表/卡片展示 `GET /api/v1/portal/admin/apps` 全部工程——状态列（已部署/未部署 + 健康徽标 + 运行版本）、可见性列（授权组数；`zeroGroupWarning` 为真时亮 `StatusBadge tone="warn"`「零组授权」并链向 `/groups`）、入口列（`resolvedEntryUrl` 与是否上架徽标）、操作列（「编辑入口」展开面板或抽屉，修改 `entryMode`/`subpath`/`externalUrl`/`icon`/`description`/`published`/`sortOrder`，提交 `PUT`，支持「恢复默认」两步确认调 `DELETE`）。
  3. **备份运维 `Panel` 槽位**：挂载 Slice P3 的备份运维组件（若 P2 先于 P3 合入，先渲染可替换的占位区块并由 P3 前端卡接实）。

### 3. 导航与面模式适配（`apps/web/src/components/app-sidebar.tsx` & `routes/index.tsx`）

- 前端新增只读查询 `useFaceMode()`（复用 `GET /api/v1/auth/oidc/status` 缓存，缺省 `"all"`）。
- `routes/index.tsx`：若 `faceMode === "prod"`，重定向至 `/apps`（`R161`）。
- `app-sidebar.tsx`：
  - `faceMode === "prod"` 时，只显示生产面分组（「应用」组：`应用大厅` `/apps`、`我的意见` `/my-feedback`；管理员另见「管理」组：`生产管理台` `/prod`、`意见` `/feedback`、`人员` `/people`、`用户组` `/groups`、`数据地图` `/data-map`、`设置` `/settings`）；
  - `faceMode === "all"` 时，在「平台」组补入人人可见的 `/apps`（「应用大厅」）与管理员可见的 `/prod`（「生产管理台」），与 Wave 1-A 已落地的 `我的意见`（`/my-feedback`）无缝衔接（并可在 P2 前端卡给 `/my-feedback` 增补 `validateSearch: { projectId?: string }` 以承接大厅卡片预选）。

## Wave 2 任务拆分与验收矩阵

| 任务卡 | 严格 `scope`（互不相交） | 依赖 |
|---|---|---|
| **W2-P2-BE**（后端） | `modules/portal/**`、`modules/projects/{index,service,repo}.ts`（只增 `groupCoverageByProject`）、`apps/api/drizzle/*_portal.sql`、`apps/api/drizzle/meta/**`、`apps/api/src/{portal-module,compose,compose-types,contract-sources}.ts`、`apps/api/src/portal-*.test.ts`、`infra/nginx/edge.conf.example`、`packages/api-client/**` | 本设计定稿 |
| **W2-P2-FE**（前端） | `apps/web/src/routes/{apps,prod,index,my-feedback}.tsx`、`apps/web/src/components/{portal/*,app-sidebar.tsx}`、`apps/web/src/lib/portal*.ts`、`apps/web/src/routeTree.gen.ts`、`apps/web/e2e/portal.spec.ts` | `W2-P2-BE` 与 `W2-P1-BE` 契约合入 |

| 规格条款 | 单元测试 | 集成测试 | 契约测试 | 端到端（Playwright） |
|---|---|---|---|---|
| AP-01..04 | — | 旧路径 404、非法入参 400、执行器/git 零调用 | 4 路由 `x-auth`、无路径/秘密字段、`projects-contract` 不破 | — |
| AP-05..07 | 子路径、保留前缀、公网明文 http 拦截、图标白名单表驱动 | 默认 `/<slug>/` 推导、子路径冲突 409、明文 http 400、保留前缀 400 | 严格 Schema 校验 | — |
| AP-08..10 | 排序与零组授权纯函数 | 可见性过滤、未部署/未上架隐藏、零组告警翻转、删工程级联、事件与原值幂等 | — | — |
| AP-11 | — | — | — | 模板静态审查 + `auth_request` 联调检查 |
| AP-12..14 | 前端大厅/管理台纯辅助函数 | — | — | `/apps` 卡片+提意见带 `projectId` 跳转、`/prod` 编辑入口即时生效+零组告警+非管理员挡板、500 常显、430px 窄屏适配 |
