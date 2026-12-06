# 规格：应用大厅、生产管理台与工程入口元数据

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-06 |
| 状态 | 定稿（Wave 1-C），作为 Slice P2 实现与独立审查依据 |
| 对应 | 变更 `docs/changes/2026-12-06-prod-face/`；旧路由 `R161`（根路径跳转）、`R177`（我的应用清单）、`R190`（`/apps` 应用大厅）、`R162`（`/prod` 生产管理台）、`R194`（生产应用聚合）、`R191`（用户意见页联动）；参考 [意见规格](feedback.md) FB-43、[生产认证规格](prod-auth.md) PA-05 至 PA-09 |
| 读者 | 实现代理照它做，审查代理照它验 |

## 它管什么

管面向普通用户的**应用大厅**（`/apps`）、面向管理员的**生产管理台**（`/prod`），以及两者背后的**工程应用入口元数据**与**边缘反向代理接线契约**：

1. **应用入口元数据（`modules/portal`）**：为每个工程可选配置门户展示与访问入口——入口模式（同源子路径 `subpath` 或外部链接 `external`）、子路径、外部地址（拦截公网明文 `http://`）、图标、一句话简介、是否在大厅上架（`published`）与排序权重（`sortOrder`）。不修改工程模块既有的七键 `Project` 契约。
2. **用户应用大厅读面（`GET /api/v1/portal/apps`）与 `/apps` 页面**：基于 `projects.canSee`（`G-32`）过滤当前用户可见、已发布生效且处于上架状态的工程，纯读库零阻塞返回名称、简介、入口地址、健康状态、运行版本与生效角色；支持卡片一键直达应用、直达该工程的用户意见页（`/my-feedback?projectId=<projectId>`，`R191` 联动）及管理员只降不升的普通用户视角预览。
3. **生产管理台读面（`GET /api/v1/portal/admin/apps`）与 `/prod` 页面**：面向管理员聚合全部工程（含未部署、未上架与「已部署但零组授权」告警），支持在线编辑应用入口元数据、联动人员/用户组/意见分拣/备份面板，不复制一套独立的人员与组管理代码。
4. **边缘 nginx `auth_request` 模板契约**：规定生产面边缘代理如何将 `location /<子路径>/` 接入 `GET /api/auth/check?app=<短名>`，强制覆盖 `X-Nexus-User` 与 `X-Nexus-Role` 请求头并透传 `X-Forwarded-Prefix`。

不管：用户意见后端接口（已在 `modules/feedback` 落地，`R212–R215`）与用户意见页本身（由并行任务 W1-A 交付 `/my-feedback`，本规格只定义大厅卡片与侧栏到 `/my-feedback` 的联动契约）；桌面壳页与科普页（`R188` `/shell`、`R189` `/arch` 已在 `routes.csv` 裁定退役）；桌面壳专属的离线包、本地副本与 `pywebview` 桥（`R205–R210`、`R163`，任务书 D-2 已退役）；Uptime-Kuma 面板（`R193`，决策 2.a 归 Track P6 定制包）。

## 术语

| 词 | 意思 |
|---|---|
| 应用大厅 | `/apps` 页面：普通用户登录后默认看到的可用应用卡片网格 |
| 生产管理台 | `/prod` 页面：管理员查看全部生产应用运行态、零组授权告警、配置入口元数据与操作备份的控制台 |
| 入口元数据 | `portal_app_entries` 中的一行：决定工程在 `/apps` 的展示信息与点击后的跳转地址；缺省时按工程短名推导出默认子路径 `/<slug>/` |
| 权威生效绑定 | 由 `deploy.service.deployedTargetOf(projectId)` 推导出的该工程最近一次发成的启用绑定（与 `DM-20`、`DJ-46` 同一把尺子） |
| 零组授权告警 | 工程已部署上线但没有任何用户组通过 `project_groups` 获得该工程可见性，导致普通同事在 `/apps` 看不到它的机械告警 |
| 保留前缀 | 平台自身占用的顶层路径前缀（如 `api`、`git`、`assets`、`apps`、`prod`、`login`、`feedback`、`my-feedback` 等），禁止被应用子路径占用 |

下文的「任务书」指 `docs/charter.md`；`R`、`B` 编号见 `docs/parity/routes.csv`、`docs/parity/backlog.md`；`P`、`G`、`RL`、`DM`、`FB`、`PA` 编号分别对应各常青规格。

## 要求

### 形状定义

- `AppEntryConfig` 恰好七个键：`{ "entryMode": "subpath" | "external", "subpath": 字符串, "externalUrl": 字符串, "icon": 字符串, "description": 字符串, "published": 布尔, "sortOrder": 整数 }`。
- `PortalApp` 恰好十二个键：`{ "projectId": UUID, "slug": 字符串, "displayName": 字符串, "avatar": 字符串, "icon": 字符串, "description": 字符串, "entryUrl": 字符串, "entryMode": "subpath" | "external", "health": Health, "runningVersion": 字符串, "deployedAt": ISO时间或空串, "role": "user" | "admin" }`。
- `AuthoritySnapshot` 恰好七个键：`{ "serverId": UUID, "serverName": 字符串, "health": Health, "runningVersion": 字符串, "deployedCommit": 四十位十六进制或空串, "deployedAt": ISO时间或空串, "healthCheckedAt": ISO时间或空串 }`。
- `ProdAdminApp` 恰好十一个键：`{ "projectId": UUID, "slug": 字符串, "displayName": 字符串, "avatar": 字符串, "deployed": 布尔, "enabledBindingCount": 整数, "groupCount": 整数, "zeroGroupWarning": 布尔, "entry": AppEntryConfig, "authority": AuthoritySnapshot | null, "resolvedEntryUrl": 字符串 }`。

### 路由与总则

| 路由 | 访问级别 | 请求入参 | 成功时 |
|---|---|---|---|
| `GET /api/v1/portal/apps` | user | 无 | 200 `{ "apps": PortalApp[] }`，按 `sortOrder` 升序、再按 `slug` 升序 |
| `GET /api/v1/portal/admin/apps` | admin | 无 | 200 `{ "apps": ProdAdminApp[] }`，覆盖全部工程（含未部署与未上架），已部署在前，同组内按 `sortOrder` 升序、`slug` 升序 |
| `PUT /api/v1/portal/admin/apps/{projectId}` | admin | 严格对象 `AppEntryConfig` | 200 `{ "entry": AppEntryConfig, "resolvedEntryUrl": 字符串 }` |
| `DELETE /api/v1/portal/admin/apps/{projectId}` | admin | 路径参数 `projectId`（UUID） | 200 `{ "ok": true }`（恢复为默认子路径配置，幂等） |

新增错误码（其余复用 `invalid_request`、`not_found`、`auth_required`、`auth_forbidden`、`csrf_origin_mismatch`）：

| 错误码 | 状态码 | 什么时候 |
|---|---|---|
| `portal_subpath_taken` | 409 | 生效子路径与其他工程的生效子路径冲突（不分大小写） |
| `portal_subpath_reserved` | 400 | 子路径首段命中平台保留前缀 |
| `portal_insecure_entry_url` | 400 | 外部链接模式使用了公网明文 `http://` 地址或非 `http`/`https` 协议 |

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| AP-01 四条路由与访问级别 | 门户模块应交出上表四条路由，访问级别与表一致：`GET /api/v1/portal/apps` 为 `user`，其余三条管理路由为 `admin`；且不得修改 `modules/projects` 既有 `Project` 七键响应契约。 | [ADR 0002](../adr/0002-模块解剖与契约管线.md) 决定 2、3；`R177`、`R194` | 契约测试——断言四条路由的 `x-auth` 与 Schema 严格性；既有 `projects-contract.test.ts` 一字不改全绿 |
| AP-02 严格入参校验 | 当 `PUT /api/v1/portal/admin/apps/{projectId}` 请求体出现未声明键、`projectId` 非 UUID、`description` 超过 200 码点、`sortOrder` 非整数或超出 `-10000..10000`、`icon` 不在允许集合时，系统应回 400 `invalid_request`，不写库、不发事件。 | [ADR 0002](../adr/0002-模块解剖与契约管线.md) 决定 5 | 集成测试——表驱动非法请求各回 400，表行与事件数不变 |
| AP-03 旧路径不保留 | 当请求打到旧路径 `/api/my/apps`、`/api/platform/prod-apps`、`/api/dev-console-base`、`/api/session/echo` 时，系统应回 404 `not_found`。 | `routes.csv`；决策 2.a | 集成测试——四个旧路径均回 404 |
| AP-04 零阻塞与零路径外泄 | 两条读接口应纯读数据库与内存快照，**绝不在请求路径上执行子进程（`systemctl`、`git`）或同步 HTTP 健康探测**；所有响应与事件绝不包含服务器应用路径（`appRoot`）、主机连接信息、服务单元名或内部监听端口。 | `AGENTS.md` 铁律 10；`R177`/`R194` 旧阻塞教训（`prod/app.py:1273-1340`）；`B-010`、`DM-06` | 集成测试——执行器与 git 执行器换成计数桩：调用两条读接口后桩调用数均为 0；契约测试扫描响应不含 `appRoot`/`appDir`/`port`/`service`/`host`/`password`/`secret` 字段 |

### 工程应用入口元数据与可见性

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| AP-05 默认入口推导 | 当某工程尚未在 `portal_app_entries` 建立自定义配置行时，系统应按以下默认值参与聚合：`entryMode = "subpath"`、`subpath = ""`（生效子路径为工程 `slug`，解析为 `/<slug>/`）、`externalUrl = ""`、`icon = ""`、`description = ""`、`published = true`、`sortOrder = 0`。 | `R177`（`prod/app.py:802` 默认 `{base}/{name}/`） | 集成测试——新建工程并完成部署、不调用 `PUT`：`/api/v1/portal/apps` 自动出现该工程，其 `entryUrl` 为 `/<slug>/` |
| AP-06 子路径规则与冲突检查 | 当 `entryMode` 为 `subpath` 时，`externalUrl` 必须为空串；`subpath` 为空串时生效子路径取工程 `slug`，非空时必须匹配 `^[a-z0-9][a-z0-9/_-]{0,127}$`（无首尾 `/`、无 `..`、无连续 `//`、无空白与控制字符），其首段不得命中保留前缀（`api`、`git`、`assets`、`login`、`logout`、`signin`、`signin-oidc`、`apps`、`prod`、`feedback`、`my-feedback`、`projects`、`sessions`、`servers`、`data-map`、`receipts`、`people`、`groups`、`settings`、`access-tokens`、`backups`、`ai-gateway`），否则回 400 `portal_subpath_reserved`；若生效子路径（小写归一）与其他工程的生效子路径冲突，回 409 `portal_subpath_taken`。 | `infra/nginx/edge.conf.example:127`；防止子路径遮盖平台接口或两工程抢同一前缀 | 单元测试（子路径规则表驱动）+ 集成测试——配置 `api/demo` 回 400 `portal_subpath_reserved`；将工程 B 的 `subpath` 设为工程 A 的 `slug` 回 409 `portal_subpath_taken` |
| AP-07 外部链接与防公网明文 | 当 `entryMode` 为 `external` 时，`subpath` 必须为空串，`externalUrl` 必须为合法 URL（总长 ≤ 512，不含控制字符与内嵌账密）：允许 `https://`，仅当目标主机为 `localhost`、回环或 `.local`/`.internal` 私有后缀时允许 `http://`；公网域名或公网地址使用明文 `http://` 或其他协议（如 `javascript:`、`data:`）一律回 400 `portal_insecure_entry_url`。 | `R177`（`prod/app.py:748-767,797-802`，台账 BUG-2026-10-27-06 拦截公网明文 http 混合内容） | 单元测试——表驱动 `https://app.example.com/` 通过、`http://localhost:3000/` 通过、`http://app.example.com/` 与 `javascript:alert(1)` 均拒绝；集成测试返回 400 `portal_insecure_entry_url` |
| AP-08 用户大厅按 `projects.canSee` 过滤 | 当已登录用户调 `GET /api/v1/portal/apps` 时，系统应仅返回同时满足三条条件的工程：<br>1. 调用者通过 `projects.canSee`（`G-32`：管理员可见全部，非管理员仅可见自建或所属用户组被授权的工程）；<br>2. 该工程存在权威生效绑定（`deploy.service.deployedTargetOf(projectId)` 非空，即至少有一条启用且已发成过的绑定）；<br>3. 该工程入口配置 `published` 为真。<br>未部署、已停用或未上架的工程不出现在大厅清单中；若大厅读面看到某个工程处于 `external` 模式且历史上落库了不合法地址，同样不得透出不安全链接。 | `R177`；`G-32`、`DM-20`、`B-040`（全平台单一权限判定） | 集成测试——造 4 个工程（已发且可见、已发但不可见、未发但可见、已发但 `published=false`）：普通用户仅拿到第 1 个；管理员拿到第 1 和第 2 个；停用绑定后该工程从大厅消失 |
| AP-09 生产管理台全量聚合与零组告警 | 当管理员调 `GET /api/v1/portal/admin/apps` 时，系统应返回全部工程，每条带 `deployed`（是否存在权威生效绑定）、`enabledBindingCount`、被授权的用户组数量 `groupCount`、以及 `zeroGroupWarning = deployed && groupCount === 0`；权威绑定存在时附 `authority` 快照（服务器名、健康态、运行版本、发成提交与最近探测时刻），否则 `authority` 为 `null`。非管理员调回 403 `auth_forbidden`。 | `R194`（`prod/app.py:1273-1340`、`prod.html:766-802` 零组授权机械警徽） | 集成测试——已部署但无组关联的工程 `zeroGroupWarning: true`；把该工程加入某组后变为 `false`；未部署工程 `deployed: false`、`zeroGroupWarning: false`；非管理员回 403 |
| AP-10 删工程级联清理与审计事件 | 当工程被删除时，`portal_app_entries` 对应行应通过数据库外键 `ON DELETE CASCADE` 自动删除（不阻挡工程删除）；每次经 `PUT` 或 `DELETE` 实际变更入口元数据时，应在同事务中发 `portal.entry.updated`（`source: "portal"`、`subject: projectId`、`payload: { projectId, actorId, entryMode, published, reset }`）；值未变化时不写库、不发事件。 | [ADR 0006](../adr/0006-模块之间的三种关系.md) 决定 1、3、4；`P-31`、`G-39` | 集成测试——改入口后事件表多一条且 `traceId` 对上；原值重发事件数不变；删工程后 `portal_app_entries` 行同步消失 |

### 边缘 nginx `auth_request` 模板契约

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| AP-11 边缘代理托管应用模板 | 仓库的边缘 nginx 模板（`infra/nginx/edge.conf.example`）应提供可复制的托管应用接入范例段，包含：<br>1. 内部子请求 `location = /_nxauth_<工程短名>`：`internal;`、`proxy_pass http://<上游地址>/api/auth/check?app=<工程短名>;`、`proxy_pass_request_body off;`、`proxy_set_header Content-Length "";`；<br>2. 应用代理段 `location /<子路径>/`：挂 `auth_request /_nxauth_<工程短名>;`，用 `auth_request_set` 读取 `$upstream_http_x_nexus_user` 与 `$upstream_http_x_nexus_role` 并**强制覆盖**上游请求头 `X-Nexus-User`、`X-Nexus-Role`，设置 `X-Forwarded-Prefix /<子路径>`，并将 `error_page 401 = @nx_login;`（302 到 `/login?next=$request_uri`）与 `error_page 403 = @nx_forbidden;` 接妥；<br>3. 同步提供 `location = /signin-oidc` 代理段指向后端，保障 OIDC 标准回调路径可达；<br>4. 模板中全部主机名、域名、端口与路径均用占位符，不得写入真实地址或内部拓扑。 | `tools/ops/nginx/app-segment.template`、`nexus-443.platform.template`；`infra/nginx/edge.conf.example:125-142`；`PA-05` 至 `PA-08`；任务书 §11 条款 7 | 审查与静态检查——核对模板指令齐全且零真实 IP/域名/主机名；端到端或集成测试验证 `auth_request` 401/403/200 三态语义 |

### 页面、侧栏与用户意见联动（`R161`、`R162`、`R190`、`R191`）

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| AP-12 根路径与面模式导航 | 前端外壳读取 `GET /api/v1/auth/oidc/status` 的 `faceMode`：<br>1. 在 `faceMode === "prod"` 下，访问 `/` 应自动重定向到 `/apps`（`R161`），侧栏仅渲染生产面导航（`应用大厅` `/apps`、`我的意见` `/my-feedback`；管理员另见 `生产管理台` `/prod`、`意见` `/feedback`、`人员` `/people`、`用户组` `/groups`、`数据地图` `/data-map`、`设置` `/settings`），隐藏开发面专属菜单（工程/会话/服务器/回执）；<br>2. 在 `faceMode === "all"`（或 `dev`）下，保留既有 `/` 系统状态首页，并在侧栏「平台」组下提供人人可见的 `应用大厅`（`/apps`）与既有 `我的意见`（`/my-feedback`），管理员另见 `生产管理台`（`/prod`）。 | `R161`（`prod/app.py:197`）；`PA-24` 权限域隔离；[ADR 0004](../adr/0004-视觉语言.md) | 端到端——`prod` 模式下打开 `/` 落到 `/apps` 且侧栏无会话/服务器入口；`all` 模式下 `/apps`、`/my-feedback`、`/prod` 均可达 |
| AP-13 应用大厅页（`/apps`） | 所有已登录用户均可打开 `/apps`。页面使用 `PageHeader`、`PageBody`（宽列 1120px）与卡片网格（窄于 768px 自动折为单列，无横向溢出）。每张应用卡显示：图标/头像字、显示名（空则短名）、简介、健康状态 `StatusBadge`、运行版本（等宽字）、主动作「打开应用」（按 `entryUrl` 打开）和次动作「提意见」（跳转 `/my-feedback?projectId=<projectId>`，预选该工程，联动 `R191`）。管理员在页头可看到「普通用户视角预览」切换（写/清 `nx_as_user=1` cookie，开启时页顶常显提示条与一键退出）与「生产控制台」入口（跳转 `/prod`）。加载失败时用 `Notice` 常显原因与 `requestId`，不画成空态；无可用应用时展示清晰空态说明。 | `R190`（`server/web/apps.html`）；`R191`（`apps.html:814-887`）；`FB-43`；[ADR 0004](../adr/0004-视觉语言.md) | 端到端——普通用户看到已授权上架应用卡、点击「提意见」带 `projectId` 进入 `/my-feedback`；500 失败常显 `Notice`；430px 窄屏无横向溢出；零硬编码色值/像素、零原生弹窗 |
| AP-14 生产管理台页（`/prod`） | 仅管理员可打开 `/prod`；非管理员直接访问显示 `AdminRequired` 挡板卡且不发任何管理请求。页面包含：<br>1. **应用与入口总览**：展示全部工程的部署状态、权威服务器、健康态、运行版本、授权组数；`zeroGroupWarning` 为真时常显警示徽标「零组授权（普通用户不可见）」并提供前往 `/groups` 的链接；每行可打开内联/抽屉编辑入口元数据（`entryMode`、`subpath`/`externalUrl`、`icon`、`description`、`published`、`sortOrder`）并调用 `PUT /api/v1/portal/admin/apps/{projectId}`，失败原因常显于表单内；支持「恢复默认」（两步确认调 `DELETE`）；<br>2. **备份运维区**：承载 Slice P3 备份状态摘要、新鲜度告警、最近失败记录与「立即备份」触发钮；<br>3. **快捷管理导航**：直达 `/people`、`/groups`、`/feedback`、`/data-map` 与 `/settings`，不重复造轮子。 | `R162`、`R194`（`server/web/prod.html:759-842`）；[ADR 0004](../adr/0004-视觉语言.md)；`settings.tsx` 挡板先例 | 端到端——非管理员看到挡板卡且零管理请求；管理员在 `/prod` 修改某工程简介与上架开关后刷新 `/apps` 立即生效；零组授权工程亮警示徽标；430px 窄屏无横向溢出 |

## 旧系统的做法与教训

读的是旧仓 `server/nexus_server/prod/app.py`、`server/web/apps.html`、`server/web/prod.html`、`tools/ops/nginx/app-segment.template`。

- **请求路径同步探测拖垮大厅**：旧 `R194`/`R177`（`prod/app.py:1273-1340`）每次打开大厅都串行跑 `systemctl`、`git` 与 3 秒超时 HTTP 探测；新版完全复用 `modules/deploy` 的后台探测结果，读接口纯查库。（→ AP-04）
- **公网明文 `url_override` 引发混合内容与明文裸奔**：旧 `prod/app.py:748-802` 实弹后才补上拦截公网明文 `http://`（BUG-2026-10-27-06），新版在写入口元数据那一刻直接拒绝。（→ AP-07）
- **零组授权无告警致普通用户全空**：旧 `prod.html:766-802` 记录了上线新工程忘挂用户组导致全员大厅空白的实弹事故，并引入了机械告警徽标；新版将 `zeroGroupWarning` 做进接口契约与 `/prod` 视图。（→ AP-09、AP-14）
- **双轨权限字段漂移**：旧系统存在已退役的个人 `roles` 与组 `roles` 混用（`B-040`），新版严格复用 `projects.canSee`（`G-32`）唯一真源。（→ AP-08）

## 明确不做的

- 不重建旧版 `/shell` 桌面壳页（`R188`）与 `/arch` 科普页（`R189`）。
- 不做桌面壳离线包打包/下载、预热进度条、本地副本切换与 `pywebview` 通信桥（`R205–R210`、`R163`）。
- 不在 `/prod` 复制一套独立的人员/用户组/意见分拣 CRUD 代码：复用既有 `/people`、`/groups`、`/feedback` 页面与接口。
- 不在 `modules/portal` 里引入第二套工程可见性表或按工程角色表。
