# 设计 D1：开发者工作台页（`/dev`）

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-07 |
| 状态 | 定稿候选，待审查（供 Phase 2A `D1-FE` 独立并行开工，零后端依赖） |
| 对应的规格 | [规格：开发者工作台](../../spec/dev-workbench.md)（`DW-01` 至 `DW-18`），承接旧 `R067`/`R068` 核心开发工作台体验与 `R118` 刷新诉求，严格遵守 [ADR 0004](../../adr/0004-视觉语言.md) 与 `PA-24`（`NEXUS_FACE_MODE=prod` 隔离） |
| 读者 | `D1-FE` 前端实现代理、`D2-FE`/`D3-FE` 后续接入代理、独立审查代理、编排者 |
| 跟着 | [proposal.md](proposal.md)、[`docs/charter.md`](../../charter.md)、[ADR 0004](../../adr/0004-视觉语言.md)、`apps/web/src/routes/index.tsx`、`apps/web/src/components/app-sidebar.tsx`、`apps/web/src/routes/sessions/index.tsx`、`apps/web/src/routes/projects/$projectId_.queue.tsx`、`apps/web/src/routes/prod.tsx` |

行为要求以 [`docs/spec/dev-workbench.md`](../../spec/dev-workbench.md) 为准。本文定义 `/dev` 页面在当前 `main`（`42456ee`）上的精确代码落点：既有 `@nexus/api-client` 消费矩阵、查询缓存复用与防 N+1 策略、`NEXUS_FACE_MODE=prod` 拦截机制、组件树与文件拆分（单文件 ≤ 400 行）、ADR 0004 布局与窄屏折行方案、D2/D3 零冲突扩展槽契约、以及测试与验收矩阵。

## 目标与非目标

- **目标**：
  1. 在 `apps/web` 新增 `/dev` 开发者工作台路由，将当前分散在工程、会话、沙盒、队列、发布绑定、数据工单、数据地图与回执收件箱中的开发工作流聚合到一页，缩短日常巡检与派单路径；
  2. **零新增后端路由、零改动 `apps/api` 与 `modules/*`**，全部接口 100% 复用既有 `@nexus/api-client` 契约与既有 TanStack Query 缓存键；
  3. 严格守住 `NEXUS_FACE_MODE=prod` 隔离（侧栏隐藏 + `beforeLoad` 重定向 `/apps` + 防御性不挂载，开发面接口零请求）；
  4. 为后续 `D2-FE`（预览控制卡）与 `D3-FE`（批量派单对话框）预留两个独立空槽位文件，保证后续两路前端实现互不冲突。
- **非目标**：不改动 `/`（`apps/web/src/routes/index.tsx`）；不修改 `apps/web/src/lib/failure.ts`（385/400 行）；不新增任何 `@nexus/ui-kit` 组件；不设计或挂载 DSH 面板（`R046–R048` 延后）。

## 既有契约复用矩阵（零新增后端接口）

基于当前 `main`（`42456ee`）的 `packages/api-client/openapi.json` 逐条核实，`/dev` 仅消费以下既有接口：

| 层次 | 接口（`@nexus/api-client`） | 既有/共享查询键 | 轮询周期 | 启用条件 | 用途 |
|---|---|---|---|---|---|
| 全局态势 | `GET /api/v1/projects` | `["projects", "list"]` | 无（手动刷新/建仓写回） | 非 `prod` | 全部可见工程元数据（名称、短名、头像字、顺序） |
| 全局态势 | `GET /api/v1/overview` | `["sessions", "overview"]` | `5000 ms` | 非 `prod` | 每工程主会话态、在跑聊天位、在役沙盒与冲突记录数（纯读库 `A-09`） |
| 全局态势 | `GET /api/v1/bindings` | `bindingsKey`（`["deploy", "bindings"]`，`lib/deploy.ts`） | `15000 ms` | 非 `prod` | 每工程已绑定服务器的健康态、待发布（`ahead`）与版本（纯读库） |
| 全局态势 | `GET /api/v1/data-map` | `["data-map"]` | `15000 ms` | 非 `prod` | 每工程数据资产新鲜度与未声明/陈旧告警摘要（纯读库） |
| 全局态势 | `GET /api/v1/receipts`（经 `useReceiptInbox()`） | 全局 `ReceiptInboxStore` | 复用既有 30s 单例 | 非 `prod` | 未读回执总数 + 按选中 `projectId` 本地筛选近期 5 条回执（零重复轮询） |
| 管理员可选 | `GET /api/v1/feedback/counts`（经 `useCountsMirror()`） | `feedbackCountsKey`（`["feedback", "counts"]`，`lib/use-feedback.ts`） | 只订阅侧栏徽章缓存（零重复请求） | 非 `prod` 且 `me.isAdmin === true` | 管理员待分拣意见计数；普通用户不挂载且零请求 |
| 单工程聚焦 | `GET /api/v1/projects/{projectId}` | `["projects", "detail", projectId]` | 无（切换/手动刷新） | `selectedId !== null` | 当前选中工程最新提交 `head`（commitId、committedAt、subject） |
| 单工程聚焦 | `GET /api/v1/projects/{projectId}/queue/tasks` | `["queue", "tasks", projectId]` | `5000 ms` | `selectedId !== null` | 当前工程在途任务与近期收场计数；快速入队复用 `EnqueueForm` 调 `POST .../queue/tasks` |
| 单工程聚焦 | `GET /api/v1/projects/{projectId}/sandboxes` | `["sandboxes", "list", projectId]` | `5000 ms` | `selectedId !== null` | 当前工程沙盒配额与活跃沙盒精确九态 |
| 单工程聚焦 | `GET /api/v1/projects/{projectId}/data-jobs` | `dataJobsKeys.list(projectId)`（`["data-jobs", projectId, "list"]`，`lib/data-jobs.ts`） | `15000 ms` | `selectedId !== null` | 当前工程最近 5 条数据导入/导出工单状态 |
| 快捷建仓 | `POST /api/v1/projects`（经既有 `CreateProjectDialog`） | — | 按需 | 用户点击「新建工程」 | 新建后写入 `["projects", "list"]` 缓存并自动聚焦新工程 |

**为什么不新建后端聚合接口**：

- 旧版 `GET /api/tick`（`R118`）已被判退役；上述 4 路全局接口均为纯库只读（实测 p95 均远低于 100 ms），且与 `/projects`、`/sessions`、`/servers`、`/data-map` 共享 TanStack Query 缓存——从 `/dev` 跳往任一专项页面均直接命中热缓存；
- 4 路单工程聚焦查询严格受 `enabled: selectedId !== null` 约束，每次只查当前聚焦的那 1 个工程，彻底杜绝 N+1 风暴（`DW-08`）。

## 导航、`NEXUS_FACE_MODE` 隔离与路由参数

### 1. 侧栏改动（`apps/web/src/components/app-sidebar.tsx`）

当前 `app-sidebar.tsx` 为 206 行（远低于 400 行上限）。仅作 2 行增量：

- 从 `lucide-react` 引入 `LayoutDashboard`；
- 在 `ALL_NAV_GROUPS` 的 `"开发"` 分组首位插入：
  ```ts
  // Phase 2A D1（DW-02）：开发工作台聚合入口，非 prod 模式下所有已登录用户可见。
  { to: "/dev", label: "工作台", icon: LayoutDashboard, exact: true },
  ```
- `PROD_NAV_GROUPS` **一字不改**（`prod` 模式下不展示「工作台」）。

### 2. `/dev` 路由入口与 `prod` 隔离（`apps/web/src/routes/dev.tsx`）

严格参照 `apps/web/src/routes/index.tsx`（第 22–28 行）的既有 `faceModeQuery` 模式：

```tsx
export const Route = createFileRoute("/dev")({
  beforeLoad: async ({ context }) => {
    const mode = await context.queryClient.ensureQueryData(faceModeQuery);
    if (mode === "prod") throw redirect({ to: "/apps", replace: true });
  },
  validateSearch: (search: Record<string, unknown>): DevWorkbenchSearch =>
    parseDevWorkbenchSearch(search),
  head: () => ({ meta: [{ title: "开发工作台 · nexus" }] }),
  component: DevWorkbenchRoute,
});
```

- `DevWorkbenchRoute` 渲染层再次检查 `useFaceMode() === "prod"`（防御性返回 `null`），确保任何情况下 `prod` 模式绝不挂载 `DevWorkbenchPage`，对所有开发面接口发出**零请求**（`DW-03`）。
- URL 搜索参数形状 `DevWorkbenchSearch`：`{ project?: string }`。`parseDevWorkbenchSearch` 只接受字符串；`resolveSelectedProjectId(projects, search.project)` 校验 `isProjectId(search.project)` 且在 `projects` 中存在，否则静默回落到 `projects[0]?.id ?? null`（不报「无权查看」，守住 `P-11` 与 `DW-07`）。

## 页面布局与 ADR 0004 视觉设计

严格使用 `@nexus/ui-kit` 既有组件（`PageHeader`、`PageBody`、`Panel`、`Button`、`buttonClass`、`ItemList`、`ItemAvatar`、`ItemMain`、`ItemMeta`、`itemRowClass`、`StatusBadge`、`Notice`、`TextInput`、`InlineCode`）与语义类名，**零硬编码像素/色值、零组件内 `dark:` 分支、零浏览器原生弹窗**：

```
┌─ PageHeader: 标题「开发工作台」 · 副题「多工程态势俯瞰与单工程快捷操作」 ──────────────────┐
│  actions: [刷新(ghost icon-sm)] [BatchDispatchSlot(D3槽)] [新建工程(primary)]                │
└─────────────────────────────────────────────────────────────────────────────────────────────┘
┌─ PageBody wide (max-w-(--container-wide) = 1120px) ─────────────────────────────────────────┐
│  [顶部态势条: grid-cols-2 lg:grid-cols-4 gap-3]                                             │
│   卡1: 工程与会话(可见 N · 在干活 M)  卡2: 沙盒与冲突(在役 X · 冲突 Y → 点选筛选「需关注」)   │
│   卡3: 未读回执(用户+平台未读 → /receipts)  卡4: 发布与数据(异常/待发/陈旧 → /servers|/data-map)│
│   (若 isAdmin=true，卡条旁/内附「待分拣意见 N」轻链 → /feedback)                             │
│                                                                                             │
│  [主分栏: flex flex-col gap-4 md:flex-row md:items-start]                                   │
│  ┌─ 左栏: 工程切换轨 (w-full md:w-72 lg:w-80 md:shrink-0) ──┐ ┌─ 右栏: 选中工程聚焦 (flex-1 min-w-0) ─┐
│  │ Panel「工程 (N)」                                         │ │ 1. 工程抬头卡: 头像+名称+短名+HEAD   │
│  │  - TextInput 搜索（名称/短名）                            │ │    深链: 会话|队列|详情|文档|数据    │
│  │  - 筛选按钮组: 全部 / 在干活 / 需关注                     │ │ 2. Panel「任务队列与快速入队」       │
│  │  - ItemList 工程行:                                       │ │    在途列表 + 展开 <EnqueueForm/>    │
│  │    头像 + 显示名/短名 + 主会话 StatusBadge                │ │ 3. Panel「沙盒与会话」               │
│  │    在役沙盒数 + 冲突/异常/待发简标                        │ │    主会话/聊天位 + 活跃沙盒清单      │
│  │    当前选中行高亮 bg-fill-strong font-medium              │ │ 4. <PreviewSlot projectId={id} />   │
│  │    (窄屏 <768px 超过 6 项时默认折叠展开钮，避免把聚焦区   │ │    (D2 接入点，D1 阶段返回 null)     │
│  │     推到首屏以下)                                         │ │ 5. Panel「发布、数据与回执」         │
│  └───────────────────────────────────────────────────────────┘ │    三段紧凑清单: 绑定/工单+地图/回执 │
│                                                                └──────────────────────────────────────┘
└─────────────────────────────────────────────────────────────────────────────────────────────┘
```

### 细节与状态处理规则

1. **工程行与聚合模型（`apps/web/src/lib/dev-workbench.ts` 纯函数）**：
   - `buildWorkbenchProjects({ projects, overview, bindings, dataMap, unreadByProject })` 为每个可见工程合成 `WorkbenchProjectRow`：
     - `project`（来自 `/projects`）
     - `sessionState`（匹配 `/overview` 中同 `projectId` 条目，缺失时按未就绪/无会话展示，不崩溃）
     - `bindings`（按 `projectId` 过滤的启用/全部绑定）
     - `unhealthyBindings`（启用绑定中 `health` 为 `"unhealthy" | "unreachable" | "stopped"` 的数量）
     - `aheadBindings`（启用绑定中 `ahead === true` 的数量）
     - `dataWarnings`（匹配 `/data-map` 中同 `projectId` 的缺失/陈旧/未声明告警数）
     - `unreadReceipts`（来自 `useReceiptInbox()` 两栏中该工程未读条数）
     - `isWorking`（`sessionState?.session?.status === "running" && sessionState.session.working`）
     - `needsAttention`（`(sessionState?.conflictSandboxes ?? 0) > 0 || unhealthyBindings > 0 || aheadBindings > 0 || dataWarnings > 0 || unreadReceipts > 0`）
2. **局部失败隔离与 `lastGood` 保留（`DW-13`）**：
   - 使用小型自定义钩子 `useStickyEndpoint`（或 `useWorkbenchData` 内按数据源保留 `lastGood` ref/state）：首次加载前显示「正在取……」；曾经成功过的源在后续某次轮询失败时，保留 `lastGood` 渲染既有内容，同时在该块顶部以 `Notice tone="error"`（带 `requestId`）常显「拉取失败」，绝不把失败显示成「还没有」。
   - `projects` 首屏加载失败时渲染可点「重试」的错误卡；`projects` 为空数组时渲染空态引导卡与「新建工程」按钮。
3. **行内快速入队（`DW-10`）**：
   - 聚焦区「任务队列」卡抬头右侧放次要按钮「快速入队」（切换折叠态），展开后直接渲染既有 `apps/web/src/components/queue/enqueue-form.tsx` 的 `<EnqueueForm projectId={projectId} onEnqueued={...} onSessionExpired={expire} />`；
   - `onEnqueued` 沿用 `apps/web/src/routes/projects/$projectId_.queue.tsx` 的 `upsertTask` 写入 `["queue", "tasks", projectId]` 缓存并 `invalidateQueries`，实现零跳转即时看见新任务且零代码重复。
4. **D2 / D3 零冲突扩展槽契约（`DW-16`）**：
   - `apps/web/src/components/dev-workbench/preview-slot.tsx`：
     ```tsx
     export interface PreviewSlotProps {
       projectId: string;
       projectSlug: string;
     }
     /** D2 服务端预览接入槽位（DW-16）；D1 阶段为空渲染、零请求。 */
     export function PreviewSlot(_props: PreviewSlotProps) {
       return null;
     }
     ```
   - `apps/web/src/components/dev-workbench/batch-dispatch-slot.tsx`：
     ```tsx
     export interface BatchDispatchSlotProps {
       defaultProjectId: string | null;
     }
     /** D3 多工程批量派单接入槽位（DW-16）；D1 阶段为空渲染、零请求。 */
     export function BatchDispatchSlot(_props: BatchDispatchSlotProps) {
       return null;
     }
     ```
   - 两个文件体积仅数行，后续 `D2-FE` 与 `D3-FE` 各自只替换自己的槽位文件，互不触碰 `dev.tsx` 主体！
5. **窄屏（<768px）体验（`DW-18`）**：
   - 顶部 4 张态势卡用 `grid-cols-2 lg:grid-cols-4`；
   - 左侧工程切换轨在 `<768px` 占满行宽并位于聚焦区上方，当筛选后工程超过 5 个时默认展示「已选工程 + 前 4 项」并提供「展开全部 N 个工程」切换按钮，避免长工程列表把聚焦区推到两屏以下；
   - 聚焦区深链按钮组用 `flex flex-wrap gap-2`，所有长短名、提交哈希、路径文案加 `min-w-0 truncate` 或 `break-all`，确保 `430px` 视口下零横向溢出。

## 前端文件拆分（全部 ≤ 400 行）

| 文件 | 职责 | 预计行数 |
|---|---|---:|
| `apps/web/src/routes/dev.tsx` | 路由定义、`beforeLoad` `faceMode === "prod"` 重定向、`validateSearch`、页头与双栏装配 | ~160 |
| `apps/web/src/lib/dev-workbench.ts` | 纯函数：`parseDevWorkbenchSearch`、`resolveSelectedProjectId`、`buildWorkbenchProjects`、`filterWorkbenchProjects`、`summarizeWorkbench`、`projectReceiptsOf`、`projectDataWarningsOf` | ~220 |
| `apps/web/src/lib/dev-workbench.test.ts` | 纯函数全表驱动单元测试（筛选、搜索、异常聚合、非法 `?project` 回落、单工程裁剪） | ~200 |
| `apps/web/src/lib/use-dev-workbench.ts` | 数据钩子：全局态势 4 源 + 管理员可选意见计数 + 单工程聚焦 4 源（`enabled: selectedId !== null`）+ `lastGood` 保留与 `refreshAll` | ~180 |
| `apps/web/src/components/dev-workbench/attention-strip.tsx` | 顶部 4 张态势卡 + 管理员待分拣意见轻链 | ~130 |
| `apps/web/src/components/dev-workbench/project-rail.tsx` | 左侧工程切换轨（搜索、全部/在干活/需关注筛选、窄屏折叠、工程行） | ~170 |
| `apps/web/src/components/dev-workbench/project-focus-header.tsx` | 选中工程抬头、最新提交信息与 5 个深链按钮 | ~110 |
| `apps/web/src/components/dev-workbench/focus-queue-panel.tsx` | 聚焦任务队列卡 + 可折叠复用 `<EnqueueForm />` | ~130 |
| `apps/web/src/components/dev-workbench/focus-sandboxes-panel.tsx` | 聚焦沙盒与会话卡（主会话态、配额、在役沙盒直达） | ~120 |
| `apps/web/src/components/dev-workbench/focus-ops-panel.tsx` | 聚焦发布绑定、数据工单、数据地图与本工程近期回执卡 | ~170 |
| `apps/web/src/components/dev-workbench/preview-slot.tsx` | D2 预留空槽位（`PreviewSlot`） | ~10 |
| `apps/web/src/components/dev-workbench/batch-dispatch-slot.tsx` | D3 预留空槽位（`BatchDispatchSlot`） | ~10 |
| `apps/web/src/components/app-sidebar.tsx` | 仅在 `ALL_NAV_GROUPS`「开发」组首位加「工作台」1 项（206 → ~209 行） | +3 |
| `apps/web/src/routeTree.gen.ts` | TanStack Router 生成路由树（增 `/dev`） | 自动生成 |
| `apps/web/e2e/dev-workbench.spec.ts` | Playwright 端到端走查（自建隔离工程、防 N+1、局部 500 容错、以 `page.route` 模拟 `oidc/status` `faceMode: "prod"` 验重定向与零请求、不改 `e2e/run.ts`，`430px` 窄屏与 `.dark`） | ~260 |

## 实现任务卡与验收矩阵

| 任务卡 | 严格 `scope` | 依赖 |
|---|---|---|
| **D1-FE** | `apps/web/src/routes/dev.tsx`、`apps/web/src/lib/dev-workbench.ts`、`apps/web/src/lib/dev-workbench.test.ts`、`apps/web/src/lib/use-dev-workbench.ts`、`apps/web/src/components/dev-workbench/**`、`apps/web/src/components/app-sidebar.tsx`、`apps/web/src/routeTree.gen.ts`、`apps/web/e2e/dev-workbench.spec.ts` | 本规格与设计审查通过（**可与 D2-BE、D3-BE 完全并行**） |

### 规格条款验收矩阵（`DW-01`–`DW-18`）

| 条款 | 单元测试（`dev-workbench.test.ts`） | 静态检查 / 构建 | 端到端（`dev-workbench.spec.ts`） |
|---|---|---|---|
| DW-01..02 | `parseDevWorkbenchSearch` | — | 未登录跳 `/login` 后回跳 `/dev`；侧栏「开发」组首位见「工作台」；`/` 仍为系统状态 |
| DW-03 | — | `PROD_NAV_GROUPS` 不含 `/dev` | `NEXUS_FACE_MODE=prod` 下侧栏无「工作台」、直访 `/dev` 落 `/apps`、开发面接口 0 请求 |
| DW-04 | — | `pnpm run arch`、`tsc`、零手写 `/api/` | — |
| DW-05..07 | `summarizeWorkbench`、`buildWorkbenchProjects`、`filterWorkbenchProjects`、`resolveSelectedProjectId` | — | 态势卡计数准确；普通用户对 `/api/v1/feedback/counts` 零请求；搜索/筛选/点选同步 `?project=`；非法 UUID 静默回落首项 |
| DW-08 | — | — | 3 个可见工程下加载 `/dev`，断言 `queue/tasks`、`sandboxes`、`data-jobs` 仅请求当前选中 `projectId`（0 N+1） |
| DW-09..12 | `projectReceiptsOf`、`projectDataWarningsOf` | — | 5 个深链可达；行内快速入队立即显示新任务；沙盒/绑定/工单/回执卡数据准确 |
| DW-13..15 | — | — | 拦截 `/api/v1/data-map` 返回 500：单卡常显错误与请求号，其余面板正常、已有快照不清空；页头新建工程后自动聚焦新工程 |
| DW-16 | — | 核对两槽位文件存在 | D1 阶段零 `/preview` 与 `/batch-dispatch` 请求 |
| DW-17..18 | — | 0 硬编码色值/像素/原生弹窗/`dark:` 分支；所有文件 ≤ 400 行 | `430px` 窄屏无横向溢出；切换 `.dark` 主题渲染正常 |
