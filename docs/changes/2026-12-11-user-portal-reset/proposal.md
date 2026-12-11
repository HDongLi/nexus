# 提案：用户主界面（`/apps` 应用门户）重置与三态双视角侧栏导航（Wave 4）

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-11 |
| 状态 | 规格与任务卡定稿（Wave 4：`T-0123` 门户业务域分组迁移与契约扩展 → `T-0124` 三态双视角侧栏与重置版 `/apps` 用户主界面及端到端验证） |
| 依据 | [`docs/charter.md`](../../charter.md)（§2.4 产品五原则、§3.3 P1–P12、§11 实弹条款）、[`docs/adr/0004-视觉语言.md`](../../adr/0004-视觉语言.md)、[`docs/spec/apps-portal.md`](../../spec/apps-portal.md)、[`docs/architecture/workspace.dsl`](../../architecture/workspace.dsl)（`E1-2` 生产访问授权、`E1-4` 用户自建工程自动成为工程管理员） |
| 前序衔接 | Wave 1（`T-0113..T-0114`，双通道 `/dev` 工作台）、Wave 2（`T-0115..T-0118`，两级管理员与 `face-bridge` 跨面单点换票）、Wave 3（`T-0119..T-0122`，`stalker` / `literature` / `cybernetics`，迁移 `0030..0034` 已合入 `main` @ `266bdb9`） |
| 设计与规格 | [`design.md`](design.md)、[`tasks.json`](tasks.json)、常青规格同步增补 [`docs/spec/apps-portal.md`](../../spec/apps-portal.md) |

## 1. 背景与痛点诊断

随着 Wave 1 至 Wave 3 能力全部合入主干，日常使用应用门户的业务同事、工程管理员与平台研发人员在同一个前端外壳中汇合，暴露出两类直接影响使用体验的结构性问题：

1. **侧栏导航大杂烩与纯开发面混入生产门户条目**：
   - 在本机与单机全量模式（`faceMode === "all"`）下，`AppSidebar` 将门户入口、平台治理与全部研发/运维工具共 18 个条目平铺在同一条侧栏中，角色与场景边界模糊；
   - 在纯开发面（`faceMode === "dev"`）下，侧栏沿用 `ALL_NAV_GROUPS`，错误保留了纯生产门户条目（`应用大厅 /apps`、`我的意见 /my-feedback`、`生产管理台 /prod`，而后端在 `dev` 面已屏蔽生产门户管理接口）。
2. **`/apps` 用户主界面停留在「外跳链接清单」，缺少沉浸工作流与反馈接球闭环**：
   - 点击应用卡片一律 `target="_blank"` 跳出平台外壳，用户无法在统一的左侧导航与原位反馈上下文中使用应用；点击「提意见」则整页跳往 `/my-feedback`，打断正在进行的操作；
   - 处理人发出追问（`questioned`）后，用户回到 `/apps` 首屏看不到任何接球提示，导致反馈闭环停滞；
   - 应用卡片正面堆叠英文工程短名 `slug`、运行版本号与发布时间戳等工程噪音，上线应用增多后缺少按企业价值链业务域分组筛选与即时搜索；同时缺少引导业务骨干自建工具（C4 `E1-4`）的「新建我的工程」直通入口。

## 2. 目标与已拍板产品决策

### 2.1 三态双视角侧栏导航（`prod` / `dev` / `all`）

彻底消除 18 项混排与纯开发面门户残留，将导航树正交拆分为 **`应用门户`** 与 **`研发中枢`** 两套视角：

- **`faceMode === "prod"`（纯生产面，固定 `应用门户` 视角）**：
  - **普通用户**（`!isAdmin && !hasAnyAdministeredProject`）：仅见 `应用大厅 (/apps)`、`我的意见 (/my-feedback)`（以及启用 `face-bridge` 时于侧栏底部显示 `前往研发工作台` 单点换票入口）；
  - **工程管理员**（`!isAdmin && hasAnyAdministeredProject`）：见上述两项 + `生产管理台 (/prod)`，并在启用 `face-bridge` 时于侧栏底部显示 `前往研发工作台` 单点换票入口；
  - **系统管理员**（`isAdmin`）：在左侧栏直接铺开全部门户与治理菜单——应用组 `应用大厅 (/apps)`、`我的意见 (/my-feedback)`；管理组 `生产管理台 (/prod)`、`意见 (/feedback)`、`人员 (/people)`、`用户组 (/groups)`、`数据地图 (/data-map)`、`AI 网关 (/ai-gateway)`、`设置 (/settings)`（及启用 `face-bridge` 时的 `前往研发工作台`），隐藏全部纯研发面条目（`工作台 /dev`、`待我接球 /stalker`、`文献馆 /literature`、`控制芯核 /cybernetics`、`工程 /projects`、`会话 /sessions`、`服务器 /servers`、`回执 /receipts`、`系统状态 /`）。
- **`faceMode === "dev"`（纯开发面，固定 `研发中枢` 视角）**：
  - 独立 `DEV_NAV_GROUPS`，**彻底移除** `应用大厅 (/apps)`、`我的意见 (/my-feedback)`、`生产管理台 (/prod)`；
  - **开发者 / 工程管理员**可见「开发」组：`工作台 (/dev)`、`待我接球 (/stalker)`（含角标）、`文献馆 (/literature)`、`工程 (/projects)`、`会话 (/sessions)`、`服务器 (/servers)`、`回执 (/receipts)`（含角标）；
  - **系统管理员**额外可见「平台」治理组：`控制芯核 (/cybernetics)`（含角标）、`意见 (/feedback)`（含角标）、`人员 (/people)`、`用户组 (/groups)`、`数据地图 (/data-map)`、`AI 网关 (/ai-gateway)`（含角标）、`设置 (/settings)`、`系统状态 (/)`。
- **`faceMode === "all"`（本机开发 / 单机全量模式，双视角分段切换）**：
  - 侧栏品牌栏下方提供紧凑分段切换器 **`[应用门户 | 研发中枢]`**（`localStorage` 记忆 + 与当前路由自动同步）：
    - 访问门户专属路由（`/apps`、`/my-feedback`、`/prod`）自动切入 **`应用门户`**（菜单与 `prod` 完全一致）；
    - 访问研发专属路由（`/`、`/dev`、`/stalker`、`/literature`、`/cybernetics`、`/projects*`、`/sessions*`、`/servers*`、`/receipts*`）自动切入 **`研发中枢`**（菜单与 `dev` 完全一致）；
    - 访问双面共有的治理/个人路由（`/feedback`、`/people`、`/groups`、`/data-map`、`/ai-gateway`、`/settings`、`/access-tokens`）保持用户当前选中的视角不跳变；
    - 用户主动点击分段按钮 `应用门户` → 切到 `应用门户` 并导航至 `/apps`（若正处于 `/apps?open=...` 则收起壳内舞台回到大厅网格）；点击 `研发中枢` → 切到 `研发中枢` 并导航至 `/dev`。

### 2.2 用户主界面 `/apps` 重置的五大核心体验

1. **`(A1)` 壳内全幅沉浸舞台打开为主（`/apps?open=<projectId>`）+ 次要「新标签打开」图标**：
   - 点击卡片主区域/主操作，在 Nexus 右侧主区切换为零外边距、全视口高（`h-dvh overflow-hidden flex flex-col`，杜绝外层与内层双滚动条）的沉浸舞台：顶部极简工具条提供「← 返回大厅」、图标、中文应用名、健康圆点，以及右侧「就地提意见」（原位滑出抽屉并锁定当前应用，**绝不卸载或刷新运行中的 `<iframe />`**）、管理员专属「入口设置」（直达 `/prod?project=<id>`）与「新标签打开」外链图标；点击左侧栏「应用大厅」同样一键退出舞台回到应用网格；无效或无权 `?open=<id>` 展示页内回退提示卡。
2. **`(A2.1)` 「待我回应」轻量接球提醒条**：
   - 基于 `GET /api/v1/feedback/mine`，当用户存在处于 `questioned`（追问待回应）的意见（或近期刚 `done` 办结且未关闭提醒的意见摘要）时，在大厅顶部展示轻量提醒条，点击「立即回应」直接在右侧抽屉展开该条意见对话。
3. **`(A2.2)` 右侧原位「就地提意见与追问互动」滑出抽屉**：
   - 在大厅网格态与壳内 `<iframe />` 沉浸运行态均可原位滑出（原生模态 `<dialog>`、`aria-modal="true"`、`Escape` 关闭并归还焦点、`< 768px` 全宽自适应、零浏览器原生弹窗）：支持提交新意见（自动锁定或预选当前应用，调用 `POST /api/v1/feedback`）、置顶查看 `questioned` 待回应意见与公开时间线并原位调用 `POST /api/v1/feedback/{feedbackId}/replies` 回复重开，底部保留「在独立页面查看全部 →」直达 `/my-feedback`。
4. **`(A2.3)` 「新建我的工程」引导入口（对齐 C4 `E1-4`）**：
   - 大厅页头提供清爽次按钮「新建我的工程」：在 `all` / `dev` 模式下弹出新建工程模态框（`POST /api/v1/projects`，创建者自动成为该工程管理员），建成后同步预热缓存、自动切入 `研发中枢` 视角并导航至 `/dev?project=<newProjectId>`；在纯 `prod` 模式下若已启用 `face-bridge` 则调用 `POST /api/v1/bridge/sso-tickets`（`nextPath: "/dev"`）单点换票跳转至 `Dev` 面，未启用 `face-bridge` 时隐藏该按钮。
5. **`(A2.4)` 按企业业务域分组筛选与即时搜索 + `(A3)` 去工程噪音紧凑卡片**：
   - 后端 `modules/portal` 新增迁移 `0035_portal_app_category.sql` 为 `portal_app_entries` 增加 `category text NOT NULL DEFAULT ''`（禁控制字符、首尾去空白、`0..32` 码点），在 `AppEntryConfig` 与 `PortalApp` 输出契约暴露 `category: string`，并在 `PUT /api/v1/portal/admin/apps/{projectId}` 接受可选 `category?: string`（100% 向后兼容存量 7 键调用方）；
   - `/prod` 入口编辑对话框增加「业务域分组」配置（含 `产品与研发`、`销售与合同`、`生产与质量`、`财务与人力`、`运营与通用` 五大企业价值链预设芯片与 `<= 32` 字自定义输入）；`/apps` 提供即时搜索框与业务域分组筛选芯片（`全部` + 已上架非空分组 + 同时存在未分组应用时的 `其他/未分组`）；
   - `/apps` 应用卡片彻底移除英文 `slug` 副标题、`runningVersion` 与 `deployedAt` 时间戳等工程噪音，严格遵守 `ADR-0004` 具名语义令牌与 `430×932` 窄屏零横向溢出。

## 3. 任务卡 DAG 与范围说明

```mermaid
flowchart LR
  BASE["main 基线 (266bdb9): Wave 1..3 (0000..0034) 已全量落地"]
  T123["T-0123 (portal 后端与契约): 0035_portal_app_category.sql + modules/portal category 扩展 + pnpm contracts"]
  T124["T-0124 (web 前端与 E2E): 三态双视角侧栏 + /apps 五大体验重置 + /prod 分组配置 + E2E 同步验证"]
  BASE --> T123 --> T124
```

| 任务卡 | 依赖（`depends_on`） | 归属范围（`scope`） | 核心交付物 |
|---|---|---|---|
| **`T-0123`** | `[]` | `modules/portal/**`、`apps/api/drizzle/*0035*`、`apps/api/drizzle/meta/_journal.json`、`apps/api/src/*portal*`、`packages/api-client/**`、`apps/web/src/lib/portal.ts`、`apps/web/src/lib/backup.test.ts` | 迁移 `0035_portal_app_category.sql`（`idx: 35`）、`modules/portal` `category` 规则/读写/向后兼容幂等、`pnpm contracts` 契约产物、前端 `AppEntryConfig` 字面量最小类型对齐（保障 `T-0123` 独立过全仓 L1 `typecheck`）及单元/契约/集成测试 |
| **`T-0124`** | `["T-0123"]` | `packages/ui-kit/src/{dialog,shell}.tsx`、`packages/ui-kit/src/index.ts`、`apps/web/src/components/*sidebar*`、`apps/web/src/components/portal/**`、`apps/web/src/components/projects/create-project-dialog.tsx`、`apps/web/src/routes/{apps,prod,dev}.tsx`、`apps/web/src/routeTree.gen.ts`、`apps/web/src/lib/{*portal*,nav-perspective*,*my-feedback*}`、`apps/web/e2e/{*portal*,my-feedback.spec.ts,two-tier-admin*.ts}` | 三态双视角侧栏（`[应用门户 \| 研发中枢]`）、重置版 `/apps`（沉浸舞台 `?open=`、待我回应条、原位意见抽屉、新建我的工程、业务域分组筛选搜索、去噪音卡片）、`/prod` 业务域分组配置与 Playwright 端到端全绿 |

> [!NOTE]
> 常青规格 [`docs/spec/apps-portal.md`](../../spec/apps-portal.md) 随本变更包同步增补 `category` 字段形状定义（`AppEntryConfig` 8 键、`PortalApp` 13 键、`PUT` 可选 `category`）以及 `AP-12`、`AP-13`、`AP-14` 的双视角侧栏与 `/apps` 沉浸门户验收条款，供 `T-0123` 与 `T-0124` 作为统一上下文依据。

## 4. 非目标（本变更明确不做）

- **不触碰旧系统路由清点账本**：不修改 `docs/parity/routes.csv` 与 `docs/parity/answers.json`。
- **不在纯 `prod` 面开放裸 Git 建仓接口**：裸 Git 仓库仅驻留 `Dev` 面，`POST /api/v1/projects` 仍仅在 `all` 与 `dev` 面挂载；纯 `prod` 面「新建我的工程」严格走 `face-bridge` 单点换票跳转或未配桥时隐藏。
- **不废弃 `/my-feedback` 独立路由，不新建第二套意见后端接口**：原位意见抽屉 100% 复用既有 `GET /api/v1/feedback/mine`、`POST /api/v1/feedback` 与 `POST /api/v1/feedback/{feedbackId}/replies`，`/my-feedback?projectId=` 独立页面保持完整可用。
- **不新增跨模块共享表、不引入任何新第三方 npm 依赖、不新增 CSS 硬编码色值或字号**：全部视觉令牌严格取自 `packages/ui-kit/src/styles.css`。
