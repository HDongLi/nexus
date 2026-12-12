# 技术设计：前端三界面彻底分离（门户总入口 · 开发者工作台 · 平台/服务器控制台）

## 1. 事实校准与底座不变量

### 1.1 后端保持 `Prod + Dev` 双底座，零契约改动

1. **物理拓扑不变**：继续沿用 `all`（一体化全功能）、`prod`（面向用户的生产服务面）、`dev`（研发与平台底座面）三种部署面配置（来自 `GET /api/v1/auth/oidc/status` 的 `faceMode` 字段，`apps/web/src/lib/face-mode.ts:6,20`），不拆分第 3 套后端进程或第 3 套数据库，零新增跨库同步链路。
2. **`modules/face-bridge` 换票目标路径已原生兼容**：
   - 后端 `sanitizeBridgeNextPath`（`modules/face-bridge/schemas.ts:30-56`）允许任意以单斜杠 `/` 开头、非 `//` 且不命中 `/login`、`/bridge/login`、`/signin-oidc`、`/api` 的站内相对路径；
   - 前端 `sanitizeBridgeTarget`（`apps/web/src/lib/face-bridge.ts:46-60`）对 `/dev`、`/cybernetics`、`/projects`、`/system` 均原样放行（`trimmed === "/"` 原样返回 `"/"` 并在 `dev` 面由根路由重定向至 `"/dev"`；仅空串、非单斜杠前缀或鉴权自环路径回退至 `"/dev"`）；
   - 因此从 `prod` 面点击「开发者工作台 ↗」（传 `nextPath: "/dev"`）或点击「开发者控制台 ↗」（系统管理员传 `nextPath: "/cybernetics"`、工程管理员传 `nextPath: "/projects"`），后端 `POST /api/v1/bridge/sso-tickets` 与对端 `/bridge/login#ticket=...&next=...` **100% 原生放行，无需修改任何后端代码或 OpenAPI 契约**。

### 1.2 根路径 `/` 重定向与 `/system` 独立路由迁移

1. **根路由 `apps/web/src/routes/index.tsx` 改为纯 `beforeLoad` 重定向**：
   - 通过 `const mode = await context.queryClient.ensureQueryData(faceModeQuery)` 读取当前部署面：
     - `mode === "dev"`：`throw redirect({ to: "/dev", replace: true })`；
     - `mode === "all" || mode === "prod"`：`throw redirect({ to: "/apps", replace: true })`；
   - `component` 仅返回 `null`，不再承载任何页面视图。
2. **新建 `apps/web/src/routes/system.tsx`（`createFileRoute("/system")`）**：
   - 原 `index.tsx` 的「系统状态」页（标题 `"系统状态 · nexus"`、「健康状态」与「启动信息」双面板及 10 秒探针轮询）整体平滑迁入 `/system`；
   - 增加与 `/cybernetics` 一致的 `prod` 面双重守卫：`beforeLoad` 在 `mode === "prod"` 时 `throw redirect({ to: "/apps", replace: true })`，组件首行 `if (faceMode === "prod") return null;`，确保纯 `prod` 面不暴露研发底座探针页；在 `all` 与 `dev` 模式下保持已登录直达可读，归入界面三控制台并在侧栏向系统管理员展示。
   - 同步更新 TanStack Router 生成的路由树 `apps/web/src/routeTree.gen.ts`。

### 1.3 全站路由到三界面壳层的确定性映射（移除 `nav-perspective.ts`）

彻底删除 `apps/web/src/lib/nav-perspective.ts`、`nav-perspective.test.ts`、`SidebarPerspectiveSwitcher`（`[应用门户 | 研发中枢]`）以及 `localStorage` 键 `nexus.nav.perspective`。新建纯函数模型 `apps/web/src/lib/workspace-shell.ts`，由 `(faceMode, pathname)` **无状态、确定性**推导当前激活壳层 `WorkspaceKind = "portal" | "workbench" | "console"`：

| 路由集合（全站 29 条路由 + 未匹配 404） | `faceMode === "all"` | `faceMode === "prod"` | `faceMode === "dev"` | 说明 |
|---|---|---|---|---|
| `/login`、`/bridge/login` | 无外壳（`isPublicPath`） | 无外壳（`isPublicPath`） | 无外壳（`isPublicPath`） | 独立全屏鉴权页，不挂载 `AppShell` |
| `/` | `beforeLoad` → `/apps` | `beforeLoad` → `/apps` | `beforeLoad` → `/dev` | 总入口按部署面确定性分流 |
| `/apps`（含 `?open=<id>`）、`/my-feedback` | **`portal`** | **`portal`** | **`workbench`**（纯 `dev` 面不铺门户链接） | 界面一 · 应用门户核心路由 |
| `/access-tokens` 与未匹配 404（`NotFoundPage`） | **`portal`** | **`portal`** | **`workbench`** | 个人令牌与 404 在 `all`/`prod` 留门户壳层，在纯 `dev` 留工作台壳层 |
| `/dev`、`/stalker`、`/mcp-gateway`、`/literature`、`/sessions`、`/sessions/$projectId`、`/receipts` | **`workbench`** | 路由级 `beforeLoad` → `/apps`（过渡态回 `"portal"` 零轮询角标） | **`workbench`** | 界面二 · 开发者工作台全部 7 条路由 |
| `/prod` | **`console`** | **`console`** | **`console`** | 界面三 · 生产应用上架/分组/授权/备份/容灾/存活 |
| `/cybernetics`、`/agent-topology`、`/projects`、`/projects/$projectId`、`/projects/$projectId/data`、`/projects/$projectId/docs`、`/projects/$projectId/queue`、`/servers` | **`console`** | 侧栏全部隐藏（其中 `/cybernetics`、`/agent-topology` 既有路由级守卫 → `/apps`；`/projects*` 与 `/servers` 不改动既有路由守卫） | **`console`** | 界面三 · 研发工程与组织治理路由 |
| `/feedback`、`/people`、`/groups`、`/groups/$groupId`、`/data-map`、`/ai-gateway`、`/settings`、`/system` | **`console`** | **`console`**（`/system` 守卫 → `/apps`） | **`console`** | 界面三 · 全站身份、资源与底座治理路由 |

---

## 2. 三套独立界面壳层精确规格

### 2.1 品牌标识矩阵（`resolveWorkspaceBrand`）

| 壳层 `WorkspaceKind` | `faceMode === "all"` | `faceMode === "prod"` | `faceMode === "dev"` |
|---|---|---|---|
| `portal`（界面一 · 应用门户） | `nexus` | `nexus` | — |
| `workbench`（界面二 · 开发者工作台） | `nexus · 开发者` | — | `nexus · 开发者` |
| `console`（界面三 · 平台 / 服务器控制台） | `nexus · 平台控制台` | `nexus · 服务器控制台` | `nexus · 平台控制台` |

### 2.2 界面一 · 应用门户（`portal` · 总入口 `/apps`）

1. **`<SidebarNav label="主导航">`（严格固定 2 项，零管理项、零轮询角标）**：
   - 无论普通用户、工程管理员还是系统管理员，门户 `主导航` **永远只有以下 2 项**，严禁混入人员、用户组、数据地图、AI 网关、设置、控制芯核、生产管理台等任何管理菜单，且不挂载任何管理/研发角标查询：
     1. **`应用大厅` / `应用列表`（`/apps`）**：
        - 在大厅列表态（`pathname !== "/apps"` 或 `search.open` 为空）：图标 `LayoutGrid`，文案 **`应用大厅`**，链接 `to="/apps"`；
        - 在壳内全幅沉浸舞台态（`pathname === "/apps"` 且 `search.open` 非空）：保持当前项高亮（`bg-fill-strong text-foreground`），图标切换为 `ArrowLeft`，文案动态切换为 **`应用列表`**，链接 `to="/apps"`（清空 `search`），点击即可一键退回应用大厅（对齐旧版 `server/web/apps.html` `#side-apps` 的 `← 应用列表` 交互）；
     2. **`我的意见`（`/my-feedback`）**：图标 `MessageSquareText`，文案 **`我的意见`**。
2. **门户顶栏与新建工程去耦合（`apps/web/src/routes/apps.tsx`）**：
   - 移除 `CreateProjectDialog.onCreated` 中废弃的 `writeStoredPerspective("dev")` 调用，新建工程成功后执行 `navigate({ to: "/dev", search: { project: project.id } })`，落到 `/dev` 自动切换为界面二 `nexus · 开发者` 壳层；
   - 移除 `/apps` 页头 `PageHeader.actions` 中与侧栏重复的 `<Link to="/prod">生产管理台</Link>` 按钮，使门户顶栏聚焦于用户与预览动作（`新建我的工程`、`意见与互动`、`普通用户视角预览`、`刷新`）；空态面板 `PortalNoAppsPanel` 的首次上架引导链接，以及每张应用卡片/沉浸舞台顶栏面向系统管理员与所辖工程管理员的「入口设置」（跳 `/prod?project=<id>`，落入界面三控制台壳层）保持原样丝滑可用。
3. **独立工作区新标签入口区（`<div role="region" aria-label="工作区入口">`，对齐 `server/web/apps.html`）**：
   - 位于 `<SidebarNav label="主导航">` 下方、`SidebarFooter` 上方；当用户在当前部署面与角色下无任何可跳转工作区（例如未配跨面桥的纯 `prod` 普通用户）时整块不渲染：
   - **分组一：`开发面`**（当 `faceMode === "all"`，或 `faceMode === "prod" && canJumpToDev` 时渲染分组标题 `开发面`）：
     - **`开发者工作台`**（附 `ArrowUpRight` `aria-hidden="true"` 呈现 `↗` 视觉外链符号）：新标签页打开 `/dev`（`prod` 模式下走 §3 同步手势跨面换票 `nextPath: "/dev"`）；
     - **`开发者控制台`**（仅 `isAdmin || hasAnyAdministeredProject` 可见，附 `ArrowUpRight` `aria-hidden="true"`）：新标签页打开研发平台控制台首页 `resolveDevConsoleHomePath(isAdmin)`——**系统管理员落 `/cybernetics`，非系统管理员的工程管理员落 `/projects`**（`prod` 模式下走 §3 同步手势跨面换票并传入对应 `nextPath`）。
   - **分组二：`生产面`**（当 `(faceMode === "all" || faceMode === "prod") && (isAdmin || hasAnyAdministeredProject)` 时渲染分组标题 `生产面`）：
     - **`服务器控制台`**（附 `ArrowUpRight` `aria-hidden="true"`）：`<a href="/prod" target="_blank" rel="noopener noreferrer">` 新标签页打开 `/prod` 生产管理控制台。

### 2.3 界面二 · 开发者工作台（`workbench` · 品牌 `nexus · 开发者`）

1. **`<SidebarNav label="主导航">`（单组扁平无小节标题，严格最多 6 项，零平台治理项）**：
   1. **`工作台`**（`/dev`，`exact: true`）
   2. **`待我接球`**（`/stalker`，挂载 `StalkerNavBadge`）
   3. **`能力网关`**（`/mcp-gateway`，`minRole: "projectAdmin"`，仅 `isAdmin || hasAnyAdministeredProject` 可见）
   4. **`文献馆`**（`/literature`）
   5. **`会话`**（`/sessions`，前缀匹配含 `/sessions/$projectId`）
   6. **`回执`**（`/receipts`，挂载 `ReceiptNavBadge`）
   - 工作台壳层**严禁挂载** `CyberneticsNavBadge`、`FeedbackNavBadge`、`AiGatewayNavBadge`，确保写代码会话期间零管理接口轮询、零 `403`。
2. **底部轻量跨工作区新标签跳板（`<div role="region" aria-label="工作区入口">`）**：
   - 当 `isAdmin || hasAnyAdministeredProject` 时：渲染 **`开发者控制台`**（附 `ArrowUpRight` `aria-hidden="true"`，`<a href={isAdmin ? "/cybernetics" : "/projects"} target="_blank" rel="noopener noreferrer">`）；
   - 当 `faceMode === "all"` 时：渲染 **`应用门户`**（附 `ArrowUpRight` `aria-hidden="true"`，`<a href="/apps" target="_blank" rel="noopener noreferrer">`）；
   - 纯 `faceMode === "dev"` 普通开发者无跨区项时整块自动隐藏。

### 2.4 界面三 · 平台 / 服务器控制台（`console` · 治理管理面）

1. **`<SidebarNav label="主导航">` 两小节编排与按 `faceMode × ConsoleRole` 精准裁剪**：
   - 角色定义：`ConsoleRole = "systemAdmin" | "projectAdmin" | "regular"`（其中 `isAdmin === true` 为 `systemAdmin`；`!isAdmin && hasAnyAdministeredProject` 为 `projectAdmin`；其余为 `regular`）。
   - 两小节定义（**每小节严格 `≤ 7` 项**；当过滤后仅剩 1 个非空小节时省略小节标题，2 个小节均非空时渲染 `智能治理` 与 `资源与身份` 标题）：
     - **小节一 · `智能治理`（最多 5 项）**：
       1. `控制芯核`（`/cybernetics`，`CyberneticsNavBadge`，`faces: ["all", "dev"]`，`minRole: "systemAdmin"`）
       2. `组织拓扑`（`/agent-topology`，`faces: ["all", "dev"]`，`minRole: "projectAdmin"`）
       3. `意见`（`/feedback`，`FeedbackNavBadge`，`faces: ["all", "dev", "prod"]`，`minRole: "systemAdmin"`）
       4. `AI 网关`（`/ai-gateway`，`AiGatewayNavBadge`，`faces: ["all", "dev", "prod"]`，`minRole: "systemAdmin"`）
       5. `设置`（`/settings`，`faces: ["all", "dev", "prod"]`，`minRole: "systemAdmin"`）
     - **小节二 · `资源与身份`（最多 7 项）**：
       1. `生产管理台`（`/prod`，`faces: ["all", "prod"]`，`minRole: "projectAdmin"`）
       2. `工程`（`/projects`，`faces: ["all", "dev"]`，`minRole: "projectAdmin"`）
       3. `服务器`（`/servers`，`faces: ["all", "dev"]`，`minRole: "projectAdmin"`——工程管理员可查看服务器与所辖工程绑定发布，`GET /api/v1/servers`、`/bindings`、`/releases` 均为 `user` 级，零 `403`）
       4. `人员`（`/people`，`faces: ["all", "dev", "prod"]`，`minRole: "systemAdmin"`）
       5. `用户组`（`/groups`，`faces: ["all", "dev", "prod"]`，`minRole: "systemAdmin"`）
       6. `数据地图`（`/data-map`，`faces: ["all", "dev", "prod"]`，`minRole: "systemAdmin"`）
       7. `系统状态`（`/system`，`faces: ["all", "dev"]`，`minRole: "systemAdmin"`）

2. **控制台侧栏 `faceMode × ConsoleRole` 裁剪真值表**：

| 部署面 `faceMode` | 系统管理员 `systemAdmin` | 工程管理员 `projectAdmin`（零 `403`） | 普通用户 `regular`（直输 URL 兜底） |
|---|---|---|---|
| `all` | `智能治理` 5 项（控制芯核、组织拓扑、意见、AI 网关、设置）+ `资源与身份` 7 项（生产管理台、工程、服务器、人员、用户组、数据地图、系统状态） | `智能治理` 1 项（组织拓扑）+ `资源与身份` 3 项（生产管理台、工程、服务器） | 0 管理菜单项（零管理角标请求，靠底部跳板或 `<AdminRequired>`「回首页」返回） |
| `prod` | `智能治理` 3 项（意见、AI 网关、设置）+ `资源与身份` 4 项（生产管理台、人员、用户组、数据地图） | 单组 1 项（生产管理台） | 0 管理菜单项 |
| `dev` | `智能治理` 5 项（控制芯核、组织拓扑、意见、AI 网关、设置）+ `资源与身份` 6 项（工程、服务器、人员、用户组、数据地图、系统状态） | `智能治理` 1 项（组织拓扑）+ `资源与身份` 2 项（工程、服务器） | 0 管理菜单项 |

3. **控制台底部跨工作区新标签跳板（`<div role="region" aria-label="工作区入口">`）**：
   - **`应用门户`**（附 `ArrowUpRight` `aria-hidden="true"`）：`faceMode === "all" || faceMode === "prod"` 时可见，`<a href="/apps" target="_blank" rel="noopener noreferrer">`；
   - **`开发者工作台`**（附 `ArrowUpRight` `aria-hidden="true"`）：
     - `faceMode === "all" || faceMode === "dev"` 时为 `<a href="/dev" target="_blank" rel="noopener noreferrer">`；
     - `faceMode === "prod" && canJumpToDev` 时为同步手势跨面换票按钮（`nextPath: "/dev"`，新标签页打开对端 `/dev`）。

---

## 3. 跨面单点换票同步手势开新标签页协议（防浏览器弹窗拦截）

在 `faceMode === "prod"` 且启用跨面桥（`canJumpToDev === true`）时，点击「开发者工作台 ↗」或「开发者控制台 ↗」需要先请求 `POST /api/v1/bridge/sso-tickets` 签发一次性短效票据再打开对端 `Dev` 地址。若在 `await` 异步返回后再调用 `window.open`，现代浏览器会因脱离用户同步点击手势（transient user activation）直接拦截新标签页。

为此在 `apps/web/src/lib/face-bridge.ts` 与 `apps/web/src/lib/use-bridge-status.ts` 中定义无拦截同步手势开窗协议：

1. **同源跳板（`viaBridgeSso === false`）**：
   - 直接渲染原生 `<a href={targetPath} target="_blank" rel="noopener noreferrer">`，天然支持左键新开标签页、中键点击与 `Cmd/Ctrl + Click`。
2. **跨面换票新标签跳板（`viaBridgeSso === true`，`jumpToDev(nextPath, { newTab: true })`）**：
   - **第 1 步（点击事件同步帧内、`await` 之前）**：调用纯辅助函数 `openBlankBridgeTab(window)` 执行 `const popup = win.open("about:blank", "_blank"); if (popup !== null) popup.opener = null;`。
     - 关键细节：**不能**在 `window.open` 第三参数传 `"noopener"`，否则规范要求浏览器返回 `null`，后续无法向该新标签页写入 `redirectUrl`；改为拿回 `WindowProxy` 后在同步帧立即置 `popup.opener = null`，既切断反向 `window.opener` 引用防 tabnabbing，又保留导航句柄。
   - **第 2 步（异步签票）**：携带清洗后的目标路径 `const safeNext = sanitizeBridgeTarget(nextPath)` 请求 `POST /api/v1/bridge/sso-tickets`（记录 `activeTargetPath = safeNext` 以精准显示被点按钮的延迟加载文案，同时锁定 `inFlight` 防止并发连点）。
   - **第 3 步（成功分支 `201`）**：若 `popup !== null && !popup.closed`，调用 `popup.location.replace(result.data.redirectUrl)` 将空白新标签页无历史残留地替换为对端 `/bridge/login#ticket=...&next=...`；若极端情况下浏览器仍返回 `popup === null`，降级为当前页 `window.location.assign(result.data.redirectUrl)`，保证导航不丢失。
   - **第 4 步（失败分支 `401` / `403` / `502` / `503` / 网络异常）**：**立即调用 `if (popup !== null && !popup.closed) popup.close()` 关闭空白占位标签页**，绝不残留空白孤儿页；`auth_required` 走 `expire()` 回登录页，其余错误（如 `403 bridge_account_conflict`、`502 bridge_peer_unreachable`）通过 `explainBridgeFailure(result.failure, result.details)` 写入**侧栏 `<aside>` 底部/工作区入口区共享的常显 `<Notice tone="error">`**（含 `requestId`，零浏览器原生弹窗）。
3. **同页换票兼容与 `AccountMenu` 共享错误出口**：
   - `/apps` 页头「新建我的工程」在 `prod` 模式下继续调用 `bridgeJump.jumpToDev("/dev")`（默认同页跳转）；
   - `AccountMenu` 触发 `<MenuItem onSelect>` 后浮层菜单会立即卸载关闭，因此错误提示**严禁**放进菜单弹层内部，而是由 `AppSidebar` 持有单一共享 `bridgeJump = useJumpToDevWorkbench()` 实例并将 `onJumpToDev={() => void bridgeJump.jumpToDev("/dev", { newTab: true })}` 传入 `AccountMenu`（菜单项文案同步统一为 **`开发者工作台`**），签票失败时关闭空白新标签并在**侧栏 `<aside>` 内**常显带 `requestId` 的 `<Notice tone="error">`（与既有 `locator("aside").getByRole("alert")` 契约完全一致）。

---

## 4. 组件拆分、文件行数预算与 `ADR-0004` 视觉规范

### 4.1 `T-0131` 文件职责与行数预算（手写前端文件全部严格 `≤ 260` 行，硬上限 `≤ 300` 行）

| 文件路径 | 操作 | 职责 | 预算行数 |
|---|---|---|---|
| `apps/web/src/lib/workspace-shell.ts` | 新增 | `WorkspaceKind`、`ConsoleRole`、`resolveWorkspaceShell`、`resolveWorkspaceBrand`、`resolveDevConsoleHomePath`、`resolveCrossWorkspaceLaunchers` 纯函数模型 | ~150 行 |
| `apps/web/src/lib/workspace-shell.test.ts` | 新增 | 三部署面 × 全路由 × 三角色 × 跨面桥开关全矩阵单元测试（含分组项数 `≤ 7` 与零管理泄露不变量断言） | ~210 行 |
| `apps/web/src/lib/nav-perspective.ts` | 删除 | 退役 Wave 4 双视角 `localStorage` 状态模块 | 0 行 |
| `apps/web/src/lib/nav-perspective.test.ts` | 删除 | 退役 Wave 4 双视角单测（由 `workspace-shell.test.ts` 完整取代） | 0 行 |
| `apps/web/src/lib/face-bridge.ts` | 修改 | 新增 `openBlankBridgeTab` / `settleBlankBridgeTab` 同步手势开窗与异常关窗纯辅助函数 | ~225 行 |
| `apps/web/src/lib/face-bridge.test.ts` | 修改 | 新增同步手势开窗、`opener = null` 剥离、换票成功 `location.replace`、换票失败 `close()` 与降级跳转单测 | ~220 行 |
| `apps/web/src/lib/use-bridge-status.ts` | 修改 | `useJumpToDevWorkbench` 扩展 `jumpToDev(nextPath, { newTab })` 与 `activeTargetPath` 状态 | ~150 行 |
| `apps/web/src/components/sidebar-nav-groups.ts` | 重构 | 按 `portal`（2 项，含 `?open=` 动态 `← 应用列表`）、`workbench`（6 项）、`console`（两小节 5+7 项按面与角色裁剪）声明纯数据导航表 | ~210 行 |
| `apps/web/src/components/sidebar-workspace-launchers.tsx` | 新增 | 渲染门户「开发面 / 生产面」与工作台/控制台底部 `_blank` 工作区入口区及跨面换票行内 `<Notice>` | ~135 行 |
| `apps/web/src/components/app-sidebar.tsx` | 重构 | 移除视角切换器；按 `resolveWorkspaceShell` 装配专属品牌、主导航、按需懒挂载角标、工作区跳板与底栏账号菜单 | ~195 行 |
| `apps/web/src/components/account-menu.tsx` | 修改 | `prod` 跨面菜单项文案对齐为「开发者工作台」，回调复用 `AppSidebar` 共享 `bridgeJump.jumpToDev("/dev", { newTab: true })`（错误在 `<aside>` 内常显） | ~145 行 |
| `apps/web/src/routes/index.tsx` | 重构 | 纯 `beforeLoad` 根路径重定向（`dev` → `/dev`；`all`/`prod` → `/apps`） | ~25 行 |
| `apps/web/src/routes/system.tsx` | 新增 | 承接原 `index.tsx`「系统状态」页（含 `prod` 面重定向守卫、健康状态与启动信息面板） | ~185 行 |
| `apps/web/src/routes/apps.tsx` | 修改 | 移除废弃 `writeStoredPerspective` 与页头重复的「生产管理台」按钮，保持全部既有深链与舞台/抽屉能力 | ~255 行 |
| `apps/web/src/routeTree.gen.ts` | 生成更新 | TanStack Router 注册 `/system` 路由 | 生成物 |
| `docs/spec/apps-portal.md` | 修改 | 更新常青规格 `AP-12`（三界面物理隔离与同步手势跨区跳板），并同步对齐 `AP-13` 第 2 条（舞台态侧栏动态切换 `应用列表` 退回大厅）与第 4 条（移除已废弃的「自动切研发中枢」措辞） | ~125 行 |

### 4.2 `ADR-0004` 视觉与窄屏铁律核验

1. **命名语义类**：工作区入口链接与按钮统一使用 `packages/ui-kit/src/styles.css` 已登记语义类（`text-ui`、`text-caption`、`text-ink-2`、`text-ink-3`、`hover:bg-fill`、`hover:text-foreground`、`rounded-control`、`border-border`），**零 `dark:` 前缀、零硬编码 `#hex` / `rgb` / `13px`、零内联 `style`、按钮零阴影**。
2. **可访问名称确定性**：工作区跳板的右上角外链指示图标 `<ArrowUpRight className="size-3.5 shrink-0 text-ink-3" aria-hidden="true" />` 标记 `aria-hidden="true"`，使无障碍角色名称严格为 `"开发者工作台"`、`"开发者控制台"`、`"服务器控制台"`、`"应用门户"`，兼顾视觉 `↗` 提示与测试选择器确定性。
3. **`430×932` / `< 768px` 窄屏抽屉零溢出与真实收起机制（零 `packages/ui-kit` 改动）**：
   - `packages/ui-kit/src/shell.tsx` 未导出 `ShellContext`，其 `<aside onClick>` 通过原生事件委托 `closest("nav a, nav button")` 自动收起窄屏抽屉；
   - 因此侧栏总高度由 `SidebarNav`（`flex-1 overflow-y-auto`）弹性吸收滚动，底部 `<div role="region" aria-label="工作区入口">` 内：**同源 `_blank` `<a target="_blank">` 跳板包裹在 `<nav aria-label="跨工作区跳转">` 中**（点击打开新标签页时命中 `nav a` 自动收起窄屏抽屉，且与全部带 `{ name: "主导航" }` 的既有主导航查询零冲突）；**`prod` 跨面换票 `<button type="button">` 与共享 `<Notice tone="error">` 置于 `<nav>` 之外（仍在 `<div role="region" aria-label="工作区入口">` 内）**，避免异步换票返回 `403`/`502` 前提前收起抽屉遮挡侧栏错误提示。

---

## 5. 全量 Playwright E2E 同步适配清单与新增验收矩阵（`T-0132`）

### 5.1 既有 E2E 套件逐文件扫描与适配清单（全量排查现仓全部 41 个 `.spec.ts` 及辅助文件：21 个 `.spec.ts` + 5 个辅助文件需适配，20 个 `.spec.ts` 零修改兼容）

| # | 文件路径 | 既有假设与受影响行号 | `T-0132` 精确适配方案 |
|---|---|---|---|
| 1 | `apps/web/e2e/sign-in.ts` | `L10`：`waitForURL((url) => url.pathname === "/")` | 改为等待根重定向落定：`waitForURL((url) => url.pathname === "/apps" || url.pathname === "/dev")` |
| 2 | `apps/web/e2e/login.spec.ts` | `L9` `HOME` 匹配 `/`；`L48` 在 `/no-such-page` 断言侧栏 `"系统状态"` 未高亮 | `HOME` 更新为 `/^https?:\/\/[^/]+\/apps$/`；`L48`（404 落门户壳层）改为断言 `"应用大厅"` 链接不含激活类 `bg-fill-strong` |
| 3 | `apps/web/e2e/session.spec.ts` | `L21-38`：`signIn` 后原地断言标题 `"系统状态 · nexus"` 与「健康状态 / 启动信息」 | `signIn` 落 `/apps` 后显式 `await page.goto("/system")` 再验证系统状态标题、两张卡片与退出登录回跳 `/system` |
| 4 | `apps/web/e2e/system.spec.ts` | `L10, L34`：`signIn` 后在 `/` 断言「健康状态 / 启动信息」 | 增加断言 `/` 自动重定向至 `/apps`，再 `await page.goto("/system")` 验证健康探针与启动信息 |
| 5 | `apps/web/e2e/shell.spec.ts` | `L102` 窄屏抽屉点 `"系统状态"`；`L189` 窄屏顶栏标题 `"系统状态"` | `signIn` 落 `/apps` 门户壳层：`L102` 改为点抽屉内 `"我的意见"`（或 `"应用大厅"`）测自动收起；`L189` 改为断言 `h1` `"应用大厅"` |
| 6 | `apps/web/e2e/password.spec.ts` | `L92, L128, L153`：重登后断言 `toHaveURL(/\/$/)` | 更新为 `toHaveURL(/\/apps$/)` |
| 7 | `apps/web/e2e/prod-auth.spec.ts` | `L8`：`HOME = /^https?:\/\/[^/]+\/$/` | 更新为 `HOME = /^https?:\/\/[^/]+\/apps$/` |
| 8 | `apps/web/e2e/feedback.spec.ts` | `L270`：`<AdminRequired>` 点「回首页」后断言 `toHaveURL(/\/$/)` | `/` 重定向至 `/apps`，更新为 `toHaveURL(/\/apps$/)` |
| 9 | `apps/web/e2e/portal-e2e-kit.ts` | `L27-33` `perspectiveGroup` / `switchToPortalPerspective`；`L66-71` `dev` 面期望落 `/` `"系统状态"`；`L232` 沉浸舞台内点侧栏 `"应用大厅"` | 移除视角切换器辅助函数；`mockFaceAndSignIn(page, "dev")` 期望落 `/dev` 且 `h1` 为 `"开发工作台"`；`L232` 舞台态侧栏退回大厅链接更新为 `{ name: "应用列表", exact: true }`（同步验证舞台态动态文案！） |
| 10 | `apps/web/e2e/portal.spec.ts` | `L57-60, L189-193` 依赖门户侧栏点 `"生产管理台"`；`L234-253` 断言 `prod` 管理员在 `/apps` 侧栏同栏看到 9 项管理菜单 | 在 `/apps` 断言 `mainNav` 严格仅 `应用大厅` 与 `我的意见`（管理员亦零管理项混入，侧栏「工作区入口」可见 `服务器控制台` `_blank` 链接）；进入 `/prod`（`nexus · 服务器控制台`）后断言控制台 `mainNav` 呈现 7 项 `prod` 管理菜单且隐藏研发项 |
| 11 | `apps/web/e2e/portal-reset.spec.ts` | `L33-111` 测旧双视角切换器；`L188-190` 新建工程跳 `/dev` 后断言 `perspectiveGroup` | 更新为三界面分离断言：`dev` 面落 `/dev`（`nexus · 开发者` 6 项）、`all` 面 `/` 落 `/apps`（`nexus` 2 项 + 工作区入口）；`/apps`「新建我的工程」建成跳 `/dev?project=<id>` 后断言品牌切换为 `nexus · 开发者` |
| 12 | `apps/web/e2e/my-feedback.spec.ts` | `L68-74`：`signIn` 后点 `导航视角 -> 应用门户` | 删除切换器点击：`signIn` 已直接落 `/apps`，原位在 `mainNav` 点击 `"我的意见"` |
| 13 | `apps/web/e2e/two-tier-admin.spec.ts` | `L71-73, L99-101, L172-183`：点视角切换器并在 `/apps` `mainNav` 找 `"生产管理台"` | 删除切换器点击；验证 `alice` 建工程前 `/apps` 无控制台跳板，建工程晋升工程管理员后 `/apps` 出现 `开发者控制台` / `服务器控制台` 新标签入口，进入 `/prod` 控制台壳层后仅见 `生产管理台`、`工程`、`服务器`、`组织拓扑` 4 项且零系统管理项、零 `403` |
| 14 | `apps/web/e2e/cross-face-bridge.spec.ts` | `L62, L67-68, L164`：查找 `"前往研发工作台"` 并在当前页拦截跨面跳转 | 更新选择器为 `"开发者工作台"`；步骤 2 验证 `403 bridge_account_conflict` 时同步打开的空白新标签被自动关闭且原页侧栏/账号菜单常显 `alert`；步骤 4 改为 `alicePage.context().route(...)` + `alicePage.context().waitForEvent("page")` 在新开标签页中验证首帧 `#ticket` 剥离、免密落 `/dev`（`nexus · 开发者`）及重放票据拒绝 |
| 15 | `apps/web/e2e/dev-workbench.spec.ts` | `L78-85, L241-243`：`signIn` 后未跳 `/dev` 即断言侧栏首项为 `"工作台"` | `signIn` 后验证 `/` 落 `/apps`，再 `await page.goto("/dev")`（及 `memberPage.goto("/dev")`）验证 `nexus · 开发者` 侧栏首项 `"工作台"` 且零 `/api/v1/feedback/counts` 请求 |
| 16 | `apps/web/e2e/wave3-stalker-cybernetics.spec.ts` | `L77-84`：`signIn(userPage)` 后直接在默认页查工作台侧栏 `"待我接球"` / `"文献馆"` | `signIn(userPage)` 后先 `await userPage.goto("/dev")` 进入工作台壳层再核验 `mainNav` |
| 17 | `apps/web/e2e/wave3-steps.ts` | `L13`（`runLiteratureTokensFlow` 紧接 `signIn` 落 `/apps` 后）点 `"文献馆"`；`L82-84`（`runCyberneticsFlow` 从 `/dev` 工作台进入）点 `/^控制芯核/`；`L191`（`runLiteratureSearchWhyAndTagFlow` 从 `/cybernetics` 控制台进入）点 `"文献馆"` | 文献馆属工作台壳层、控制芯核属控制台壳层：`L13` 先 `await page.goto("/dev")` 再点侧栏 `"文献馆"`；`L82-84` 改为 `await page.goto("/cybernetics")` 并验证控制台 `mainNav` `/^控制芯核/` 激活；`L191` 改为 `await page.goto("/literature")`（或先 `goto("/dev")` 再点 `"文献馆"`）切回工作台壳层 |
| 18 | `apps/web/e2e/literature-taxonomy.spec.ts` | `L31, L158, L181`：`signIn` 落默认页后直接点侧栏 `"文献馆"` | `signIn` 后先 `await page.goto("/dev")` 进入工作台壳层再点侧栏 `"文献馆"` |
| 19 | `apps/web/e2e/mcp-gateway.spec.ts` | `L73-80`：`signIn` 后直接断言侧栏首项 `"工作台"` 及 `"能力网关"` 可见性 | `signIn` 后分别 `goto("/dev")` 在工作台壳层下验证管理员/工程管理员可见 `"能力网关"`、纯普通协作者不可见 |
| 20 | `apps/web/e2e/mcp-gateway-steps.ts` | `L25-31`：`signIn` 后直接点侧栏 `"能力网关"` | `signIn` 后先 `await page.goto("/dev")` 再点侧栏 `"能力网关"` |
| 21 | `apps/web/e2e/agent-topology.spec.ts` | `L145, L214-220`：`signIn` 后在默认页查侧栏 `"组织拓扑"` 与 `"控制芯核"` | `signIn` 后导航至 `/agent-topology`（控制台壳层）再验证系统管理员/工程管理员侧栏裁剪 |
| 22 | `apps/web/e2e/ai-gateway.spec.ts` | `L83-87`：`signIn` 后在默认页断言侧栏 `/^AI 网关/` 链接 | `signIn` 后先进入控制台（如 `await page.goto("/system")` 或 `/ai-gateway`）再断言控制台 `mainNav` 中的 `AI 网关` 入口与角标 |
| 23 | `apps/web/e2e/assistants.spec.ts` | `L58-59`：`signIn` 后在默认页断言 `settingsNav(page)` 可见 | 先 `await openSettings(page)` 进入 `/settings` 控制台壳层再断言 `settingsNav(page)` 可见 |
| 24 | `apps/web/e2e/inspection.spec.ts` | `L70-71`：`signIn` 后在默认页点击侧栏 `"设置"` | 先 `await page.goto("/system")` 进入控制台壳层再点击侧栏 `"设置"`（`L335` 非管理员在 `/settings` 仍见 0 `"设置"` 链接保持不变） |
| 25 | `apps/web/e2e/sessions.spec.ts` | `L92`：在 `/projects`（控制台壳层）断言工作台侧栏 `sessionsNav` 可见 | 改为 `await page.goto("/dev")`（或 `/sessions`）在工作台壳层断言 `sessionsNav` 可见 |
| 26 | `apps/web/e2e/servers-kit.ts` | `L175`：`expectNoAdmin` 断言无所辖工程的普通成员在 `/servers` 侧栏仍见 `"服务器"` 链接 | `/servers` 在控制台侧栏归属 `minRole: "projectAdmin"`，普通成员直输 `/servers` 页面只读仍可读但控制台 `mainNav` 隐藏管理菜单：将 `L175` 更新为 `toHaveCount(0)`，保留全部只读卡片与零管理请求断言 |

> **已逐一核验零文件修改即可兼容的其余 20 个 `.spec.ts` 套件**（与上表 21 个 `.spec.ts` 合计覆盖现仓全部 **41** 个 `.spec.ts`，均在 `signIn` 后直接调用 `page.goto("<目标路由>")`）：
> `app-tasks.spec.ts`、`assistants-openhands.spec.ts`、`backup.spec.ts`、`batch-dispatch.spec.ts`、`data-jobs.spec.ts`、`data-map.spec.ts`、`deploy.spec.ts`、`dev-dual-channel.spec.ts`、`dr-extension.spec.ts`、`git-access.spec.ts`、`groups.spec.ts`、`people.spec.ts`、`preview-relay.spec.ts`、`project-docs.spec.ts`、`projects.spec.ts`、`queue.spec.ts`、`receipts.spec.ts`、`servers.spec.ts`、`sessions-archive.spec.ts`、`theme.spec.ts`。

### 5.2 新增 `apps/web/e2e/three-isolated-workspaces.spec.ts` 验收矩阵

新建端到端套件专项锁定三界面彻底分离的全部核心契约：

1. **三部署面根路径 `/` 分流与 `/system` 独立路由**：`all` 与 `prod` 访问 `/` 均 `replace` 落 `/apps`（品牌 `nexus`）；`dev` 访问 `/` 落 `/dev`（品牌 `nexus · 开发者`）；`all` / `dev` 访问 `/system` 正常呈现「系统状态」且归属 `nexus · 平台控制台`，`prod` 访问 `/system` 自动弹回 `/apps`。
2. **门户壳层零管理污染与 `?open=` 舞台态动态退回**：即便以系统管理员登录 `/apps`，`mainNav` 链接总数严格等于 **2**（`应用大厅`、`我的意见`），零管理项、零 `[应用门户 | 研发中枢]` 切换器；点开应用进入 `/apps?open=<id>` 舞台时侧栏首项动态变为 `应用列表` 并保持激活态，点击即一键退回大厅且恢复为 `应用大厅`。
3. **新标签页 `_blank` 跨工作区跳板（`all` 同源模式）**：从 `/apps` 点击「开发者工作台」在新标签打开 `/dev`（品牌 `nexus · 开发者`，主导航仅 6 项纯开发菜单）；系统管理员点「开发者控制台」在新标签打开 `/cybernetics`（品牌 `nexus · 平台控制台`，两小节 `5 + 7` 项）；工程管理员点「开发者控制台」在新标签打开 `/projects`（仅见所辖 4 项，零 `403`）；点「服务器控制台」在新标签打开 `/prod`。
4. **`prod` 跨面单点换票同步手势开新标签与失败自动关窗**：模拟 `faceMode: "prod"` + `bridge/status` 启用跨面桥：
   - 点击「开发者控制台」验证 `POST /api/v1/bridge/sso-tickets` 请求体携带 `nextPath: "/cybernetics"`（系统管理员）或 `nextPath: "/projects"`（工程管理员），同步打开的新标签页成功跳转至返回地址；
   - 当 `sso-tickets` 返回 `403 bridge_account_conflict` 时，验证同步打开的 `about:blank` 新标签页被自动 `close()` 关闭（`context.pages()` 不残留空白页），且当前页侧栏内常显带 `requestId` 的错误提示。
5. **既有页内跨区深链丝滑切换壳层**：从 `/apps` 点「新建我的工程」建成跳 `/dev?project=<id>` 自动呈现 `nexus · 开发者` 壳层；从 `/apps` 应用卡点「入口设置」跳 `/prod?project=<id>` 自动呈现 `nexus · 平台控制台` 壳层。
6. **三套壳层 `430×932` 窄屏抽屉零横向溢出**：在 `/apps`（门户）、`/dev`（工作台）、`/cybernetics` 与 `/prod`（控制台）三套壳层下逐一展开窄屏导航抽屉，断言 `scrollWidth <= clientWidth` 且无任何按钮/文字裁切。
