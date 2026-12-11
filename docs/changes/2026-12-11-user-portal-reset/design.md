# 设计：用户主界面（`/apps` 应用门户）重置、业务域分组契约与三态双视角侧栏导航

| 项 | 内容 |
|---|---|
| 所属提案 | [`proposal.md`](proposal.md)（Wave 4） |
| 任务卡 | `T-0123`（后端迁移 `0035`、`modules/portal` 契约与测试）、`T-0124`（三态双视角侧栏、重置版 `/apps`、`/prod` 分组配置与 Playwright E2E） |
| 关联规格与决策 | [`docs/charter.md`](../../charter.md)、[`docs/adr/0004-视觉语言.md`](../../adr/0004-视觉语言.md)、[`docs/spec/apps-portal.md`](../../spec/apps-portal.md)、[`docs/architecture/workspace.dsl`](../../architecture/workspace.dsl)（`E1-2`、`E1-4`） |

---

## 1. 现状代码通读与六项契约事实校准

动笔前已逐行核对现状后端、前端与既有 Playwright E2E，确立以下六项权威事实（实现代理严禁偏离）：

1. **迁移序号链（`apps/api/drizzle/meta/_journal.json:244-250`）**：
   - 主干最新迁移为 `idx: 34`、`tag: "0034_cybernetics_and_gateway_bridge"`（共 35 条，`0000..0034`）。
   - 本变更迁移确定为 **`idx: 35`**、文件名 **`apps/api/drizzle/0035_portal_app_category.sql`**（`tag: "0035_portal_app_category"`），合入后 `pnpm --filter @nexus/api migrate:check` 总计 **36 条**。
2. **门户写入口权威路径与整单写入语义（`modules/portal/routes.ts:19-67`、`service.ts:57-142`）**：
   - 权威写路由路径为 **`PUT /api/v1/portal/admin/apps/{projectId}`**（`operationId: "upsertPortalAppEntry"`，无 `/entry` 后缀；重置路由为同路径 `DELETE`），本变更保持路径一字不改。
   - 现有 `upsertEntry` 为整单写入 + `sameEntryConfig` 原值重发幂等（值未变时不写库、不发 `portal.entry.updated` 事件）。为确保所有不传 `category` 的既有调用方与测试零破坏，`PUT` 请求体 `upsertAppEntryInputSchema` 将 `category?: string` 设为**可选字段**，而输出契约 `AppEntryConfig` 与 `PortalApp` 暴露**必填** `category: string`。
3. **契约变更的 P2 跨包类型检查链（`apps/web/src/lib/portal.ts:26,46,337`、`backup.test.ts:157`）**：
   - `apps/web/src/lib/portal.ts` 通过 `export type AppEntryConfig = ProdAdminApp["entry"]` 直接绑定 `@nexus/api-client` 生成类型。当 `T-0123` 执行 `pnpm contracts` 使输出 `AppEntryConfig` 变为 8 键后，`portal.ts` 中的 `DEFAULT_ENTRY_CONFIG`、`parseEntryDraft` 返回对象以及 `apps/web/src/lib/backup.test.ts` 中的 `ProdAdminApp` 夹具在 `pnpm gate:l1`（全仓 35 包 `typecheck`）下会立即校验 `category` 字段。
   - 因此 `T-0123` 的 `scope` 显式纳入 `apps/web/src/lib/portal.ts` 与 `apps/web/src/lib/backup.test.ts` 做最小 `category: ""` 字面量对齐，确保 `T-0123` 单独跑 `pnpm verify` 全绿；完整前端拆分与交互在 `T-0124` 落地。
4. **意见模块真实接口与办结状态枚举（`modules/feedback/routes.ts:32-96`、`schemas.ts:20,74-86`）**：
   - `GET /api/v1/feedback/mine`（`listMyFeedback`）返回的每条 `PublicFeedback` **已内嵌完整公开时间线 `posts`**（仅含 `"user" | "answer" | "notice"`，服务端已剥离 `"internal"` 内部备注；**不存在独立的 `GET /api/v1/feedback/{id}` 路由**）。
   - 提交新意见为 `POST /api/v1/feedback`（`{ projectId, type, text }`）；追加留言/回复追问的权威路由为 **`POST /api/v1/feedback/{feedbackId}/replies`**（`operationId: "replyToFeedback"`，请求体 `{ text }`，两者共用同一账号 60 秒限频 `429 feedback_rate_limited`）。
   - `feedbackStatusSchema` 五态枚举为 `"pending" | "questioned" | "queued" | "done" | "rejected"`——其中办结状态枚举值为 **`"done"`**（界面中文为「完结」），在 `questioned` 状态下调用 `/replies` 会自动将意见重开回 `"pending"`（「待分拣」）。
5. **跨面建仓边界与 `/dev?project=<id>` 缓存竞态防护（`apps/api/src/compose-bindings.ts:38-47,114-122`、`apps/web/src/routes/dev.tsx:55-74`、`apps/web/src/lib/use-bridge-status.ts:94-116`）**：
   - 后端 `POST /api/v1/projects` 仅在 `all` 与 `dev` 面挂载，纯 `prod` 面不挂载（裸 Git 仓仅驻留 `Dev` 面）。
   - `POST /api/v1/bridge/sso-tickets` 请求体字段名为 **`{ nextPath?: string }`**，前端 `useJumpToDevWorkbench()` 已封装 `jumpToDev(nextPath)` 与 `canJumpToDev` 判定。
   - `/dev` 路由已通过 `parseDevWorkbenchSearch` **原生支持 `?project=<uuid>` 预选参数**；但当 TanStack Query 已缓存旧的 `["projects", "list"]` 时，若在 `/apps` 新建工程后仅调 `invalidateQueries` 就立即跳往 `/dev?project=<newId>`，`dev.tsx:64-74` 的 URL 校准 `useEffect` 会在重取返回前因旧列表不含 `<newId>` 而将 URL 覆写回首项工程！因此必须在 `CreateProjectDialog` 创建成功回调中**同步执行 `queryClient.setQueryData(["projects", "list"], ...)` 预写入新工程**，彻底消除跳转竞态。
6. **沉浸舞台窄屏抽屉开关与模态框无障碍属性（`packages/ui-kit/src/shell.tsx:219-236`、`dialog.tsx:92-114`）**：
   - `AppShell` 在 `< 768px` 下收起左侧栏，展开按钮原仅内嵌在 `PageHeader` 中；为让 `/apps?open=<projectId>` 的极简工具条在 `< 768px` 下同样能拉开左侧栏并回收焦点，`packages/ui-kit` 提取并导出共用 `ShellContext` 的 **`ShellNavToggle`** 组件。
   - `packages/ui-kit/src/dialog.tsx` 基于原生 `<dialog>` + `showModal()` 并经 `createPortal(..., document.body)` 挂载到顶层（天然不卸载底层 `<iframe />`），补齐显式 `aria-modal="true"` 属性以确保无障碍树与 E2E 属性断言一致。

---

## 2. 后端设计：迁移 `0035` 与 `modules/portal` 业务域分组扩展（`T-0123`）

### 2.1 数据库迁移与表定义

1. **`apps/api/drizzle/0035_portal_app_category.sql`**：
   ```sql
   ALTER TABLE "portal_app_entries" ADD COLUMN "category" text DEFAULT '' NOT NULL;
   ```
   同步更新 `apps/api/drizzle/meta/_journal.json`（追加 `idx: 35`、`tag: "0035_portal_app_category"`）与 `apps/api/drizzle/meta/0035_snapshot.json`。存量行平滑回填为空串 `''`（表示未分组），零锁表重写风险。
2. **`modules/portal/schema.ts` & `modules/portal/repo.ts`**：
   - `portalAppEntries` 增加 `category: text("category").notNull().default("")`；
   - `createPortalRepo().upsert` 的 `onConflictDoUpdate.set` 增加 `category: row.category`。

### 2.2 `category` 清洗与校验纯规则（`modules/portal/rules.ts`）

- `LIMITS` 新增 `categoryMax: 32`。
- 新增纯函数 `validateCategory(raw: string): { ok: true; value: string } | { ok: false; message: string }`：
  1. **禁控制字符**：若 `/[\p{Cc}\u{2028}\u{2029}]/u.test(raw)` 为真（含 `\u0000`、`\n`、`\r`、`\t` 等控制与行分隔符），立即拒绝（返回 `400 invalid_request`，`details: { field: "category" }`）；
  2. **去除首尾空白**：`const trimmed = raw.trim()`（纯空白串规整为 `""`，即清空分组）；
  3. **码点长度 `0..32`**：按 Unicode 码点数 `codepoints(trimmed) <= LIMITS.categoryMax`（`32` 个汉字或四字节字符均计 `32`），超出返回 `400 invalid_request`（`details: { field: "category" }`）。
- `DEFAULT_ENTRY`（`modules/portal/shared.ts`）新增 `category: ""`；`toAppEntryConfig(row)` 映射 `category: row.category`；`sameEntryConfig(left, right)` 精确比对全部 **8** 个字段（含规整后的 `category`）。

### 2.3 OpenAPI 契约与 `portal-contract.test.ts` 精确键数核对表

| 契约 Schema / 位置 | 变更前键数 | 变更后键数 | 必填键（`required`） | 可选键 | `additionalProperties` | 新增字段定义 |
|---|---|---|---|---|---|---|
| `AppEntryConfig`（`ProdAdminApp.entry` 与 `PUT` 200 `entry` 输出） | 7 | **8** | **8 键全必填**：`category`, `description`, `entryMode`, `externalUrl`, `icon`, `published`, `sortOrder`, `subpath` | 无 | `false` | `category: z.string()` |
| `UpsertAppEntryInput`（`PUT /api/v1/portal/admin/apps/{projectId}` 请求体） | 7 | **8** | **7 键必填**（原 7 键不变） | **`category`**（1 键可选） | `false` | `category: z.string().max(128).optional()`（Zod 层放宽至 128 UTF-16 单元以容纳 `trim` 前空白与四字节字符，精确 32 码点与控制字符由 `validateCategory` 守门） |
| `PortalApp`（`GET /api/v1/portal/apps` 200 `apps[]`） | 12 | **13** | **13 键全必填**：原 12 键 + `category` | 无 | `false` | `category: z.string()`（未建自定义行时默认 `""`） |
| `AuthoritySnapshot`（`ProdAdminApp.authority`） | 7 | **7（不变）** | 7 键全必填 | 无 | `false` | 无 |
| `ProdAdminApp`（`GET /api/v1/portal/admin/apps` 200 `apps[]`） | 12 | **12（不变）** | 11 键必填 | `directUserCount` | `false` | 其内嵌 `entry` 升级为 8 键 `AppEntryConfig` |
| `portal.entry.updated`（审计事件 `payload`） | 5 | **5（不变）** | `actorId`, `entryMode`, `projectId`, `published`, `reset` | 无 | `false` | 保持 5 键稳定契约；仅修改 `category` 时同样触发落库并发 `reset: false` 事件 |

- **`apps/api/src/portal-contract.test.ts` 同步断言明细**：
  - `APP_ENTRY_KEYS` 扩为 8 键（加入 `"category"`），`PORTAL_APP_KEYS` 扩为 13 键（加入 `"category"`）；
  - `ProdAdminApp.entry` 与 `upsertPortalAppEntry 200 entry` 继续用 `strict(schema, APP_ENTRY_KEYS, ...)` 断言 8 键全必填；
  - `putBody` 断言 `keysOf(putBody)` 等于 `APP_ENTRY_KEYS.sort()`（8 键）、`requiredOf(putBody).sort()` 等于去掉 `"category"` 后的 7 键、`putBody.additionalProperties === false`；
  - `AP-04` 敏感字段黑名单（`appRoot`、`port`、`host`、`secret`、`token`、`key` 等）保持原样零放宽，`"category"` 不触碰任何敏感词。

### 2.4 `upsertEntry` 省略 `category` 与幂等写入真值表

| 场景 | 库内既有行 `existing` | `PUT` 请求体 `input.category` | 规整后落库 `category` | 是否写库 & 发 `portal.entry.updated` | 设计依据 |
|---|---|---|---|---|---|
| 1. 存量 7 键调用方首次写入口 | `undefined`（未建行） | `undefined`（省略） | `""` | 若其余 7 键全同 `DEFAULT_ENTRY` 则**零写零事件**；否则写库并发事件 | 100% 兼容 `portal-events` / `portal-flow` / `portal-guards` 全部既有 7 键请求 |
| 2. 存量 7 键调用方更新已分组工程 | `existing.category = "销售与合同"` | `undefined`（省略） | `"销售与合同"`（保留既有分组） | 若其余 7 键与 `existing` 相同则**零写零事件**（幂等）；否则更新其余字段并保留分组 | 防止不知晓 `category` 的旧脚本在切换 `published` 或 `sortOrder` 时误擦除管理员已配好的分组 |
| 3. 管理台设置或修改分组 | 任意 | `"  销售与合同  "` | `"销售与合同"` | 与既有 8 键不同时写库并发 `reset: false` 事件；原值重发**零写零事件** | 首尾空白自动剥离，原值重发严格幂等 |
| 4. 管理台显式清空分组 | `existing.category = "销售与合同"` | `""` 或 `"   "` | `""` | 写库更新为 `""` 并发 `reset: false` 事件 | 显式传空串即可把应用移回未分组 |
| 5. `DELETE` 恢复默认配置 | 仅自定义了 `category = "销售与合同"` | — | 删除自定义行（聚合回退 `""`） | 删行并发 `reset: true` 事件；再次 `DELETE` 零删零事件 | `sameEntryConfig` 含 `category` 比对，确保仅改过分组的行重置时同样留有审计事件 |

---

## 3. 前端设计一：三态双视角侧栏与既有 E2E 兼容矩阵（`T-0124`）

### 3.1 两套正交导航树与三角色可见性矩阵

将原 `app-sidebar.tsx` 的 `ALL_NAV_GROUPS` + `PROD_NAV_GROUPS` 重构为正交的 **`PORTAL_NAV_GROUPS`（`应用门户`）** 与 **`DEV_NAV_GROUPS`（`研发中枢`）**：

| 视角 / 导航树 | 分组标题（`SidebarLabel`） | 菜单项（顺序固定） | 普通用户（无管辖工程） | 工程管理员（`!isAdmin && hasAnyAdministeredProject`） | 系统管理员（`isAdmin`） |
|---|---|---|---|---|---|
| **`应用门户`**<br/>（`PORTAL_NAV_GROUPS`，用于 `faceMode === "prod"` 及 `all` 模式的门户视角） | `应用` | `应用大厅 (/apps)`、`我的意见 (/my-feedback)` | 可见（共 2 项） | 可见 | 可见 |
| 〃 | `管理` | `生产管理台 (/prod)` | 隐藏 | **可见**（仅此 1 项） | **可见** |
| 〃 | `管理`（续） | `意见 (/feedback)`[角标]、`人员 (/people)`、`用户组 (/groups)`、`数据地图 (/data-map)`、`AI 网关 (/ai-gateway)`[角标]、`设置 (/settings)` | 隐藏（整组不渲染） | 隐藏 | **全部直接铺开可见**（共 2+7=9 项） |
| 〃 | 侧栏底部 `SidebarFooter` | `前往研发工作台`（仅 `canJumpToDev === true` 时渲染） | 可见（若启用跨面桥） | 可见（若启用跨面桥） | 可见（若启用跨面桥） |
| **`研发中枢`**<br/>（`DEV_NAV_GROUPS`，用于 `faceMode === "dev"` 及 `all` 模式的研发视角；**移除 `/apps`、`/my-feedback`、`/prod`**） | `开发`（保留组名 `"开发"` 且首项为 `"工作台"`） | `工作台 (/dev)`、`待我接球 (/stalker)`[角标]、`文献馆 (/literature)`、`工程 (/projects)`、`会话 (/sessions)`、`服务器 (/servers)`、`回执 (/receipts)`[角标] | 可见（研发成员，共 7 项） | 可见（共 7 项） | 可见 |
| 〃 | `平台`（全项 `adminOnly: true`） | `控制芯核 (/cybernetics)`[角标]、`意见 (/feedback)`[角标]、`人员 (/people)`、`用户组 (/groups)`、`数据地图 (/data-map)`、`AI 网关 (/ai-gateway)`[角标]、`设置 (/settings)`、`系统状态 (/)` | 隐藏（整组不渲染，零治理轮询请求） | 隐藏（整组不渲染，零治理轮询请求） | **全部可见**（共 7+8=15 项） |

> [!IMPORTANT]
> **角标组件零越权请求守恒**：`FeedbackNavBadge`、`AiGatewayNavBadge`、`CyberneticsNavBadge` 仅在对应 `NavItem` 通过 `isAdmin` 过滤并实际挂载时才渲染，确保普通用户与非系统管理员的工程管理员发出 **0 条** `/api/v1/feedback/counts` 或控制芯核管理接口请求。

### 3.2 `faceMode` × 路由 × `localStorage` 路由-视角映射真值表

本地存储键名固定为 `const NAV_PERSPECTIVE_STORAGE_KEY = "nexus.nav.perspective"`，合法取值为 `"portal" | "dev"`（`localStorage` 读写包在 `try/catch` 中，隐私模式或异常值安全回退 `"dev"`）。

| `faceMode` | 当前路由 `pathname` / 用户动作 | 分段切换器 `[应用门户 \| 研发中枢]` | 生效导航视角 | `localStorage` 副作用与导航行为 | `/` 根路由与既有测试对齐依据 |
|---|---|---|---|---|---|
| **`"prod"`** | 访问 `/` | **隐藏** | 固定 `应用门户` | `index.tsx` `beforeLoad` 立即 `redirect({ to: "/apps", replace: true })` | 对齐 `AP-12`、`portal.spec.ts:333-335` |
| **`"prod"`** | 访问任意允许页面（`/apps`、`/prod`、`/people` 等） | **隐藏** | 固定 `应用门户` | 不读写视角切换；访问 `/dev`、`/stalker`、`/literature`、`/cybernetics` 仍由各路由 `beforeLoad` 重定向回 `/apps` | 对齐 `dev-workbench.spec.ts:268`、`wave3-stalker-cybernetics.spec.ts:56-59` |
| **`"dev"`** | 访问任意页面 | **隐藏** | 固定 `研发中枢` | 不显示门户三项（`/apps`、`/my-feedback`、`/prod`） | 消除纯 `dev` 面混入生产门户项 |
| **`"all"`** | 访问**门户专属路由**：`/apps`、`/my-feedback`、`/prod` | **显示**（高亮 `应用门户`） | 自动切为 **`应用门户`** | 自动同步写入 `localStorage = "portal"`；系统管理员直接见完整门户+管理 9 项菜单 | 用户进门户页或刷新 `/apps`、`/prod` 始终看到门户菜单 |
| **`"all"`** | 访问**研发专属路由**：`/`（系统状态）、`/dev`、`/stalker`、`/literature`、`/cybernetics`、`/projects*`、`/sessions*`、`/servers*`、`/receipts*` | **显示**（高亮 `研发中枢`） | 自动切为 **`研发中枢`** | 自动同步写入 `localStorage = "dev"` | `index.tsx` 在 `all` 下保持「系统状态」；登录默认落 `/` 时自动处于 `研发中枢`，使 `shell.spec.ts`、`dev-workbench.spec.ts`、`wave3` 等 25+ 研发套件 100% 零改动通过 |
| **`"all"`** | 访问**双面共有/中性路由**：`/feedback`、`/people`、`/groups`、`/data-map`、`/ai-gateway`、`/settings`、`/access-tokens` 或未匹配 404 路径 | **显示**（保持当前高亮） | **保持不变**：取当前内存态 / `localStorage`（若首次无记录则缺省 `"dev"`） | **不覆写** `localStorage`，侧栏菜单不跳变 | 系统管理员从 `/apps` 点进 `/people` 或 `/feedback` 时侧栏仍留在 `应用门户`；`login.spec.ts:29-48` 首访 `/no-such-page` 缺省 `"dev"` 保持 `"系统状态"` 链接存在且非激活 |
| **`"all"`** | 用户**主动点击**分段按钮 `应用门户` | **显示**（切至 `应用门户`） | **`应用门户`** | 写入 `localStorage = "portal"` 并执行 `navigate({ to: "/apps", search: {} })`（若当前在 `/apps?open=<id>` 则收起舞台回大厅网格） | 一键回门户主页 |
| **`"all"`** | 用户**主动点击**分段按钮 `研发中枢` | **显示**（切至 `研发中枢`） | **`研发中枢`** | 写入 `localStorage = "dev"` 并执行 `navigate({ to: "/dev" })` | 一键进研发工作台 |

### 3.3 分段切换器与侧栏链接实现要点

- **DOM 位置与无障碍**：`SidebarPerspectiveSwitcher` 置于 `SidebarBrand` 下方、`<nav aria-label="主导航">` **外部上方**（`<div role="group" aria-label="导航视角" className="mx-2 mb-1 grid grid-cols-2 gap-1 rounded-control bg-fill p-1">`）。
  - 放在 `<nav aria-label="主导航">` 之外有两个硬收益：① 全仓既有 E2E 的 `page.getByRole("navigation", { name: "主导航" })` 只命中导航链接，不被切换按钮污染；② `< 768px` 窄屏抽屉内（`AppShell` 仅对 `closest("nav a, nav button")` 自动关抽屉）点击视角按钮可直观看到菜单树切换。
  - 两个按钮均设 `type="button"` 与 `aria-pressed={active}`；激活态使用 `bg-card font-medium text-foreground`（配半像素边框 `border border-border`），非激活态使用 `text-ink-2 hover:text-foreground`——**严禁在按钮上加 `shadow-soft`（严守 `ADR-0004`「按钮没有阴影」）**。
- **侧栏滚动防裁切（`packages/ui-kit/src/shell.tsx`）**：`AppShell` 外框为 `h-dvh overflow-hidden`，叠加双视角分段切换器与 `DEV_NAV_GROUPS` 系统管理员 15 项菜单后高度超过 `720px..800px` 常见视口，因此 `<SidebarNav>` 必须具备 **`min-h-0 flex-1 overflow-y-auto`**，确保导航区独立纵向滚动、绝不将底部 `SidebarFooter`（`前往研发工作台` 与 `AccountMenu`）挤出视口裁切。
- **侧栏「应用大厅」链接退出舞台**：`SidebarLink` 在 `to === "/apps"` 时显式传 `search={{}}`，且当 `pathname === "/apps"` 时高亮为当前项；用户在 `/apps?open=<projectId>` 沉浸运行应用时点击左侧栏「应用大厅」，URL 查询串被清空，一键回到大厅应用网格。

### 3.4 受影响既有 Playwright E2E 逐项兼容与同步适配矩阵

| E2E 套件文件 | 既有关键断言（行号与选择器） | 新设计下的兼容性判定 | 处置策略（是否在 `T-0124` `scope` 同步更新） |
|---|---|---|---|
| `apps/web/e2e/shell.spec.ts` | `L48` `signIn(page)` 落 `/`；`L102` 窄屏抽屉内点 `getByRole("link", { name: "系统状态" })` 关抽屉；`L189` 点 `h1` `"系统状态"`；键盘与 `Escape` 焦点还原 | **100% 零改动兼容**：`/` 在 `all` 下自动落入 `研发中枢`，系统管理员可见 `"系统状态"`；切换器位于 `<nav>` 外不干扰抽屉关闭逻辑 | **零修改**（不在 `scope` 内，回归必绿） |
| `apps/web/e2e/prod-auth.spec.ts` | `L103,151` 口令登录落 `/`（`HOME`）；`L197` 侧栏账号菜单退出；`L275` 直访 `/people` 测并号与 `430px` | **100% 零改动兼容**：不依赖 `/` 下的门户侧栏链接 | **零修改** |
| `apps/web/e2e/cross-face-bridge.spec.ts` | 双实例真集群：`prod` 实例落 `/apps`、测 `aside` 内 `前往研发工作台` 与 `/my-feedback`；`dev` 实例测 `/people`、`/dev`、`/feedback` | **100% 零改动兼容**：`prod` 面固定 `PORTAL_NAV_GROUPS` + `前往研发工作台`；`dev` 面从不访问门户三路由 | **零修改** |
| `apps/web/e2e/wave3-stalker-cybernetics.spec.ts` | `L49-59` `prod` 面隐藏 `待我接球/文献馆/控制芯核` 并重定向 `/apps`；`L77-83` `all` 面普通用户登录落 `/` 即断言 `mainNav` 可见 `待我接球` 与 `文献馆`；`L151` 点 `待我接球` | **100% 零改动兼容**：`all` 面 `/` 处于 `研发中枢`，普通用户可见「开发」组全部 7 项且「平台」治理组隐藏（0 越权请求） | **零修改** |
| `apps/web/e2e/dev-workbench.spec.ts` & `dev-dual-channel.spec.ts` | `dev-workbench.spec.ts:79-84` 断言 `/` 标题 `"系统状态"` 且 `mainNav` 中 `"开发"` 组首项为 `"工作台"`；`L241-244` 普通成员登录落 `/` 点 `"工作台"` 且 0 次 `/feedback/counts` | **100% 零改动兼容**：`DEV_NAV_GROUPS` 保留分组标题 `"开发"` 且首项为 `"工作台"`，治理角标对非管理员零挂载 | **零修改** |
| `apps/web/e2e/login.spec.ts` | `L29-48` 未登录访 `/no-such-page?tab=1#frag`，登录后停在 404 页并断言 `getByRole("link", { name: "系统状态" }).not.toHaveClass(/bg-fill-strong/)` | **100% 零改动兼容**：未知路径在 `localStorage` 为空时缺省 `"dev"` 视角，`"系统状态"` 链接存在且因 `exact: true` 不高亮 | **零修改** |
| `apps/web/e2e/my-feedback.spec.ts` | `L61,68-77` 普通用户在 `all` 模式 `signIn`（落 `/`）后立即在 `mainNav` 查找 `"我的意见"` 链接 | **需同步适配 3 行**：`/` 现为 `研发中枢`，`"我的意见"` 归属 `应用门户` | **纳入 `T-0124` `scope`**：登录后先点击侧栏视角按钮 `应用门户`（顺带验证普通用户切视角落 `/apps` 且隐藏 `^意见`），再点 `我的意见` 执行后续全部 11 步断言 |
| `apps/web/e2e/two-tier-admin.spec.ts` | `L100,173` `alicePage` 在 `/dev` 页直接断言并点击 `mainNav` 中的 `"生产管理台"`；`L240,253` 在 `/apps` 卡片点 `"管理访问与入口"` | **需同步适配 2 处**：① `/dev` 处于 `研发中枢` 不展示 `"生产管理台"`，需先点 `应用门户` 切换器；② 紧凑卡片管理链接名改为 `"入口设置"` | **纳入 `T-0124` `scope`**：从 `/dev` 切 `应用门户` 后验证工程管理员可见 `"生产管理台"` 且零 403；将卡片管理入口选择器更新为 `"入口设置"`（仍直达 `/prod?project=<id>` 拉开访问授权抽屉） |
| `apps/web/e2e/portal.spec.ts`（及新增 `portal-reset.spec.ts`） | `L105-106,256` 落 `/` 后直点门户项；`L184` 卡片 `"打开应用"` 原断言 `target="_blank"`；`L297` 卡片 `"提意见"` 原跳 `/my-feedback?projectId=` | **本轮核心重置对象**：主打开改为壳内 `?open=<id>`，新标签改为次要 `"新标签打开"`，`"提意见"` 改为拉开右侧原位抽屉 | **纳入 `T-0124` `scope`**：同步升级 `portal.spec.ts` 并新增 `portal-reset.spec.ts` 全覆盖双视角切换、沉浸舞台、`<iframe />` 保活抽屉、待我回应提醒条、业务域分组筛选搜索与新建我的工程 |

---

## 4. 前端设计二：`/apps` 用户主界面五大核心体验与 `/prod` 分组配置（`T-0124`）

### 4.1 `(A1)` 壳内全幅沉浸应用舞台（`/apps?open=<projectId>`）

1. **路由查询参数扩展（`apps/web/src/lib/portal.ts`）**：
   - `AppsSearch` 扩展为 `{ forbidden?: string; open?: string }`；`appsSearchFrom(search)` 对非空字符串 `search.open` 执行 `.trim()` 提取。
2. **全幅零双滚动条布局（`PortalStageView`）**：
   - 当 `search.open` 非空且在 `model.apps` 中命中 `activeApp` 时，`AppsPortalPage` 不渲染 `PageHeader` / `PageBody`，改为直接向 `AppShell` 右侧槽输出 `<div className="flex h-dvh flex-col overflow-hidden bg-background">`（与 `AppShell` 的 `h-dvh` 等高且 `overflow-hidden`，使外层 `div.overflow-y-auto` `scrollHeight === clientHeight`，彻底杜绝双滚动条）：
     - **顶部极简上下文工具条**（`<header aria-label="应用舞台工具条" className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border bg-surface px-3 md:px-4">`）：
       - 左侧（`flex min-w-0 items-center gap-2`）：`<ShellNavToggle />`（仅 `< 768px` 显示，复用 `AppShell` 抽屉开关与焦点回收）+ `Button`（`variant="ghost" size="sm"`，`aria-label="返回大厅"`，含 `ArrowLeft` 图标与 `返回大厅` 文案，点击调 `navigate({ to: "/apps", search: {} })`）+ 紧凑 `<PortalIcon className="size-7" />` + `<h1 className="truncate text-ui font-semibold text-foreground">{portalDisplayName(activeApp)}</h1>` + 健康状态圆点（`<span role="img" aria-label={"健康状态：" + health.label} title={health.label + "：" + health.detail} className={cn("size-2 shrink-0 rounded-full", healthDotClass)} />`，`healthy` 用 `bg-success`，异常三态用 `bg-destructive`，其余用 `bg-ink-4`）。
       - 右侧（`flex shrink-0 items-center gap-1.5`）：
         - `就地提意见` 按钮（`<Button variant="secondary" size="sm" aria-label="就地提意见" onClick={() => openFeedbackDrawer({ lockedProjectId: activeApp.projectId })}>`，窄屏 `< sm` 可收起文字仅留图标+`aria-label` 防挤压）；
         - 管理员专属 `入口设置` 图标链接（仅 `canManage` 为真时渲染：`<Link to="/prod" search={{ project: activeApp.projectId }} aria-label="入口设置" title="入口设置" className={buttonClass({ variant: "ghost", size: "icon-sm" })}><SlidersHorizontal /></Link>`）；
         - `新标签打开` 外链图标按钮（`<a href={activeApp.entryUrl} target="_blank" rel="noopener noreferrer" aria-label="新标签打开" title="新标签打开" className={buttonClass({ variant: "ghost", size: "icon-sm" })}><ExternalLink /></a>`）。
     - **下方全幅舞台**：
       ```tsx
       <iframe
         key={activeApp.projectId}
         src={activeApp.entryUrl}
         title={portalDisplayName(activeApp)}
         className="min-h-0 w-full flex-1 border-0 bg-background"
       />
       ```
3. **`<iframe />` 零卸载保活机制**：
   - 右侧意见抽屉 `PortalFeedbackDrawer` 作为 `AppsPortalPage` 的同级兄弟节点挂载，底层基于 `@nexus/ui-kit` `<Dialog>` 通过 `createPortal(..., document.body)` 渲染到 `document.body` 顶层。开关抽屉、在抽屉内提意见或回复追问时，`PortalStageView` 与 `<iframe />` 的组件树位置、`key` 和 `src` 完全不变，**绝不触发 `<iframe />` 卸载或重载**。
4. **无效或无权 `?open=<id>` 回退提示卡**：
   - 当 `model.apps !== undefined`（列表已就绪）但找不到 `projectId === search.open` 的应用时，渲染标准 `PageHeader`（`title="应用大厅"`）+ `PageBody` 内的回退 `Panel`：标题 `"找不到该应用，或你当前没有访问权限"`、辅助正文 `text-ink-2` 说明原因，并提供 `"返回应用大厅"` 按钮一键清掉 `?open` 回到大厅网格。

### 4.2 `(A2.1)` 「待我回应」轻量接球提醒条（`PortalFeedbackStrip`）

- 在 `/apps` 大厅网格态订阅 `useOutcome(["feedback", "mine"], fetchMine, FEEDBACK_POLL_MS)`（纯用户级读接口，拉取失败时静默隐藏提醒条，不干扰应用大厅主列表）：
  1. **最高优先级：`status === "questioned"`（追问待回应）**：
     - 当存在 `questioned` 项时（按服务端返回的最新在前取首条 `target = questioned[0]`），在大厅顶部展示轻量提醒条（`role="region" aria-label="待我回应提醒"`，`rounded-card border border-border bg-card px-4 py-3 shadow-soft`）：
     - 展示 `<StatusBadge tone="warn">待我回应</StatusBadge>` + 中文提示句（`text-ui text-foreground`，如 `你有 ${questioned.length} 条意见正在等待补充说明` 并附所属应用名与最新追问摘要）+ 右侧主动作按钮 **`立即回应`**（点击打开右侧抽屉，切至「我的意见」视图并自动展开 `target.id`、聚焦留言框）。
  2. **次优先级：近期刚 `status === "done"` 办结摘要**：
     - 当无 `questioned` 项，但存在 `status === "done"` 且 `updatedAt` 在最近 7 天内、且 `item.id` 未被当前浏览器记入 `localStorage` 已读键（`nexus.portal.dismissedDoneFeedback`）的意见时，展示柔和摘要条（`<StatusBadge tone="ok">近期办结</StatusBadge>` + `你在「${appName}」提交的意见已完结` + `查看详情` 按钮拉开抽屉定位该条 + `知道了` 按钮记入已读收起）。

### 4.3 `(A2.2)` 右侧原位「就地提意见与追问互动」抽屉（`PortalFeedbackDrawer`）

- **容器与响应式**：复用 `@nexus/ui-kit` `<Dialog>`，样式类 `className="my-0 mr-0 ml-auto max-h-dvh w-full max-w-full p-0 sm:max-w-lg sm:p-3"`（`< 768px` 全宽贴边，`>= 640px` 右侧滑出抽屉，`Escape` 或点遮罩关闭并将焦点归还触发按钮，零原生弹窗）。
- **双视图分段与上下文预选**：
  - 抽屉内顶部提供紧凑双分段切换 `[提新意见 | 我的意见]`（当存在 `questioned` 项时在 `我的意见` 右侧附待回应计数）：
    - 从舞台工具条「就地提意见」打开：默认落 `提新意见`，且 `lockedProjectId = activeApp.projectId`——应用字段直接锁定为当前应用中文名（免去下拉寻找，杜绝提错应用）；
    - 从大厅卡片「提意见」图标打开：默认落 `提新意见`，且 `initialProjectId = cardApp.projectId` 默认预选该应用（允许用户在下拉框改选其他可见应用）；
    - 从大厅页头「我的意见 / 提意见」或提醒条「立即回应 / 查看详情」打开：若带 `focusFeedbackId` 则自动落 `我的意见` 并展开目标意见行。
  - **`提新意见` 区（`PortalFeedbackSubmitForm`）**：复用 `POST /api/v1/feedback`（类型 `问题 / 想法 / 咨询`、正文 `1..2000` 码点行内校验、429 限频 `Notice` 常显保留输入）；可选工程列表合并 `portalApps` 与 `GET /api/v1/projects`（抽屉打开时才懒加载 `projects` 与 `people`，确保 `/apps` 首屏零多余请求）。
  - **`我的意见` 区（`PortalFeedbackThreadList`）**：
    - **置顶待回应排序（`sortDrawerFeedbackItems`）**：将 `status === "questioned"` 的待回应意见置顶排列，其余状态保持最新在前；
    - 展开行直接复用 `apps/web/src/components/my-feedback/public-timeline.tsx` 渲染公开处理记录（绝不含 `internal` 备注），并提供原位回复表单调用 **`POST /api/v1/feedback/{feedbackId}/replies`**（发送成功后该条意见自动重开回 `待分拣`，顶部「待我回应」提醒条即时消退或减一）。
  - **抽屉底部常驻出口**：左侧保留 `<Link to="/my-feedback" search={contextProjectId ? { projectId: contextProjectId } : {}}>在独立页面查看全部 →</Link>`，右侧为 `关闭` 按钮，保持 `/my-feedback` 独立路由 100% 兼容。

### 4.4 `(A2.3)` 「新建我的工程」引导入口（对齐 C4 `E1-4`）

- 在 `/apps` 大厅 `PageHeader` 右侧动作区（及窄屏次级动作行）提供次按钮 **`新建我的工程`**（`variant="secondary" size="sm"`，`Plus` 图标）：
  1. **`faceMode === "all" || faceMode === "dev"`**：
     - 点击打开既有 `<CreateProjectDialog>`（调用 `POST /api/v1/projects`，后端原子初始化 Git 裸仓并将创建者写入 `project_members(role='admin')` 成为该工程管理员）。
     - 在 `CreateProjectDialog` 成功分支内，除既有 `recordAdministeredProjectCreated` 外，**同步调用 `primeCreatedProjectInCache(queryClient, project)`** 将新工程头插写入 `["projects", "list"]` 缓存并使 `["sessions", "overview"]` 等失效；随后写入 `writeStoredPerspective("dev")` 并执行 `navigate({ to: "/dev", search: { project: project.id } })`，侧栏自动切入 **`研发中枢`** 且 `/dev` 首帧精确聚焦该新工程。
  2. **`faceMode === "prod"`**：
     - 读取 `useJumpToDevWorkbench()`：当 `canJumpToDev === true`（已配置 `face-bridge`）时渲染 `新建我的工程` 按钮，点击调用 `jumpToDev("/dev")`（即 `POST /api/v1/bridge/sso-tickets`，请求体 `{ nextPath: "/dev" }`）单点换票跳转至 `Dev` 工作台；若换票失败（如 `403 bridge_account_conflict` 或 `502`），在大厅 `PageBody` 顶部常显 `Notice`（带 `requestId`）；
     - 当 `canJumpToDev === false`（未启用 `face-bridge`）时，**不渲染**该按钮。

### 4.5 `(A2.4)` `/prod` 业务域分组配置与 `/apps` 即时搜索筛选

1. **`/prod` 入口编辑对话框（`ProdEntryDialog` + `ProdCategoryField`）**：
   - 新增「业务域分组」字段：上方提供五大企业价值链预设快捷芯片 **`产品与研发`**、**`销售与合同`**、**`生产与质量`**、**`财务与人力`**、**`运营与通用`**（点击一键填入，当前命中项以 `bg-brand-soft text-primary` 标识，非空时附 `清空` 按钮），下方 `<TextInput label="业务域分组">` 支持输入任意 `<= 32` 码点的自定义短分组名（实时字数提示与控制字符/超长行内报错）。
   - `ProdAdminAppRow` 在「已上架 / 未上架」徽标旁，若 `app.entry.category !== ""` 则展示 `<StatusBadge tone="neutral">{app.entry.category}</StatusBadge>`。
2. **`/apps` 大厅筛选与即时搜索栏（`PortalFilterBar`）**：
   - 当 `model.apps` 非空时渲染在卡片网格上方：
   - **即时关键词搜索框**：`<TextInput aria-label="搜索应用" placeholder="搜索应用名称、简介或业务分组…" />`，大小写不敏感匹配 `displayName`、`description`、`category` 与 `slug`（虽卡片正面隐藏 `slug`，搜索仍可按短名命中，兼顾老用户习惯），非空时附一键「清空搜索」按钮。
   - **业务域分组筛选芯片组**（`role="group" aria-label="业务域分组筛选"`，纯函数 `collectPortalCategoryTabs(apps)` 计算）：
     - 首项固定为 **`全部`**；
     - 随后为当前已上架可见应用中出现的去重非空 `category` 集合（五大预设按价值链固定顺序排前，自定义分组按 `zh-CN` 字典序排后）；
     - 若当前可见应用中**既有已分组应用（`category !== ""`）又有未分组应用（`category === ""`）**，末尾自动追加 **`其他/未分组`** 芯片（过滤 `app.category === ""`）。
   - 筛选结果为空时展示「没有匹配当前筛选条件的应用」与「清除筛选」按钮，绝不与「还没有可用的应用」混淆。

### 4.6 `(A3)` 去工程噪音的紧凑清爽应用卡片（`PortalAppCard`）

- **做减法（彻底移除普通用户噪音）**：从 `PortalAppCard` 正面删除英文短名 `slug` 副标题行、删除 `版本 {runningVersion}`、删除 `deployedAt` 时间戳。
- **保留的四要素与克制快捷动作**：
  1. 头部左侧：`<PortalIcon>`（36px 圆章）+ **中文应用名**（`<Link to="/apps" search={{ open: app.projectId }}>` 覆盖主标题与主打开动作，仅当 `displayName === ""` 时回退 `slug`）+ 若 `app.category !== ""` 则附轻量 `text-caption text-ink-3` 分组标签；头部右侧：紧凑健康状态（圆点 + `正常/异常/未知` `StatusBadge`）。
  2. 中部：一句话简介（`line-clamp-2 text-ui text-ink-2`；为空时不留大块空白）。
  3. 底部动作栏：左侧主动作 `<Link to="/apps" search={{ open: app.projectId }} className={buttonClass({ variant: "secondary", size: "sm" })}>打开应用</Link>`（壳内舞台打开，无 `target="_blank"`）；右侧一排克制 `icon-sm` 快捷图标按钮——`提意见`（拉开原位抽屉并预选该应用）、`新标签打开`（`<a href={app.entryUrl} target="_blank" rel="noopener noreferrer" aria-label="新标签打开">`）、以及 `canManage` 为真时的管理员专属 `入口设置`（直达 `/prod?project=<id>`）。

---

## 5. 前端组件拆分图、行数预算（全部 `≤ 250` 行）与窄屏无障碍方案

### 5.1 组件架构与单文件行数预算表

存量 `apps/web/src/lib/portal.ts` 已达 `375` 行、`app-sidebar.tsx` 已达 `275` 行、`prod-entry-dialog.tsx` 已达 `267` 行。`T-0124` 按深模块职责主动拆解，确保**每一个新增与修改的前端文件预算行数 `≤ 250` 行（硬红线 `≤ 300` 行）**：

```mermaid
flowchart TD
  SIDEBAR["components/app-sidebar.tsx (≤170行)"] --> SWITCHER["lib/nav-perspective.ts (≤120行)"]
  SIDEBAR --> GROUPS["components/sidebar-nav-groups.ts (≤165行)"]
  APPS["routes/apps.tsx (≤230行)"] --> STAGE["components/portal/portal-stage-view.tsx (≤150行)"]
  APPS --> STRIP["components/portal/portal-feedback-strip.tsx (≤120行)"]
  APPS --> FILTER["components/portal/portal-filter-bar.tsx (≤130行)"]
  APPS --> CARD["components/portal/portal-app-card.tsx (≤110行)"]
  APPS --> DRAWER["components/portal/portal-feedback-drawer.tsx (≤190行)"]
  DRAWER --> THREADS["components/portal/portal-feedback-threads.tsx (≤210行)"]
  APPS --> CREATE["components/projects/create-project-dialog.tsx (≤185行)"]
  PROD["components/portal/prod-apps-panel.tsx (≤225行)"] --> ENTRY["components/portal/prod-entry-dialog.tsx (≤245行)"]
  ENTRY --> CATFIELD["components/portal/prod-category-field.tsx (≤100行)"]
  ENTRY --> DRAFT["lib/portal-entry-draft.ts (≤200行)"]
  APPS --> LIBPORTAL["lib/portal.ts (≤220行)"]
```

| 文件路径 | 动作 | 预算行数 | 职责边界 |
|---|---|---|---|
| `packages/ui-kit/src/shell.tsx` | 修改 | ~245 行 | 提取 `ShellNavToggle` 与 `PageHeader` 共用窄屏开关与焦点回收；`SidebarNav` 补 `min-h-0 flex-1 overflow-y-auto` 防底栏裁切 |
| `packages/ui-kit/src/dialog.tsx` | 修改 | ~150 行 | `<dialog>` 补显式 `aria-modal="true"`，保持 `createPortal` 顶层模态 |
| `packages/ui-kit/src/index.ts` | 修改 | ~55 行 | 导出 `ShellNavToggle` |
| `apps/web/src/lib/nav-perspective.ts` | 新增 | ≤ 120 行 | 三态双视角纯函数真值表、`localStorage` 安全读写与钩子 |
| `apps/web/src/components/sidebar-nav-groups.ts` | 新增 | ≤ 165 行 | `NavItem`/`NavGroup` 类型、`PORTAL_NAV_GROUPS` 与 `DEV_NAV_GROUPS` 纯声明 |
| `apps/web/src/components/app-sidebar.tsx` | 修改 | ≤ 170 行 | 装配品牌栏、`[应用门户 \| 研发中枢]` 分段切换器、导航树与跨面跳转页脚 |
| `apps/web/src/lib/portal.ts` | 拆分瘦身 | ≤ 220 行 | 门户契约类型、展示纯函数、`?open` & `?forbidden` 解析、`nx_as_user`、五大分组预设、搜索与分组芯片计算（从 375 行降至 ≤ 220 行） |
| `apps/web/src/lib/portal-entry-draft.ts` | 拆出新增 | ≤ 200 行 | `EntryDraft`（含 `category`）、草稿校验 `parseEntryDraft`、地址预览与 `explainPortalFailure` |
| `apps/web/src/lib/use-portal.ts` | 修改 | ≤ 235 行 | 大厅与生产管理台取数/变更钩子 |
| `apps/web/src/routes/apps.tsx` | 重置修改 | ≤ 230 行 | 编排舞台态 `?open=<id>` 与大厅网格态、页头「新建我的工程」、抽屉开关状态 |
| `apps/web/src/components/portal/portal-stage-view.tsx` | 新增 | ≤ 150 行 | `h-dvh overflow-hidden` 沉浸舞台、极简上下文工具条、`<iframe />` 与无效 `?open` 回退卡 |
| `apps/web/src/components/portal/portal-feedback-strip.tsx` | 新增 | ≤ 120 行 | `(A2.1)` `questioned` 待我回应提醒条与近期 `done` 办结摘要条 |
| `apps/web/src/components/portal/portal-filter-bar.tsx` | 新增 | ≤ 130 行 | `(A2.4)` 即时关键词搜索框与企业业务域分组筛选芯片栏 |
| `apps/web/src/components/portal/portal-app-card.tsx` | 重置修改 | ≤ 110 行 | `(A3)` 去工程噪音紧凑卡片（主点击壳内打开 + 提意见 / 新标签打开 / 入口设置图标） |
| `apps/web/src/components/portal/portal-feedback-drawer.tsx` | 新增 | ≤ 190 行 | `(A2.2)` 右侧原位滑出意见抽屉外壳、`[提新意见 \| 我的意见]` 切换与锁定/预选提单表单 |
| `apps/web/src/components/portal/portal-feedback-threads.tsx` | 新增 | ≤ 210 行 | 抽屉内 `questioned` 置顶意见清单、复用 `<PublicTimeline>` 与原位 `/replies` 回复重开 |
| `apps/web/src/components/portal/prod-category-field.tsx` | 新增 | ≤ 100 行 | `/prod` 五大企业价值链预设芯片与 `<= 32` 字自定义分组输入框 |
| `apps/web/src/components/portal/prod-entry-dialog.tsx` | 修改 | ≤ 245 行 | 接入 `ProdCategoryField` 与 `portal-entry-draft.ts`（保持 ≤ 250 行） |
| `apps/web/src/components/portal/prod-apps-panel.tsx` | 修改 | ≤ 225 行 | 管理行展示非空业务域分组徽标 |
| `apps/web/src/components/projects/create-project-dialog.tsx` | 修改 | ≤ 185 行 | 创建成功同步预热 `["projects", "list"]` 缓存，保障 `/apps` → `/dev?project=<id>` 首帧命中 |

### 5.2 `430×932` 窄屏响应式、键盘焦点与 `ADR-0004` 视觉铁律

1. **`430×932`（`< 768px`）零横向溢出方案**：
   - 大厅网格 `grid-cols-1 md:grid-cols-2 lg:grid-cols-3` 在窄屏自动单列；业务域筛选芯片栏采用 `flex flex-wrap gap-1.5` 自然折行（不用横向裸滚动条以免截断芯片或撑破 `scrollWidth`）；
   - 沉浸舞台顶部 48px 工具条：左侧标题容器 `min-w-0 flex-1` + `truncate`，右侧动作区 `shrink-0`，窄屏 `< sm` 下「返回大厅」「就地提意见」自动收起长文字仅保留线性图标与完整 `aria-label`，总固定宽度 `< 300px`，在 `430px` 视口下留足标题空间且零横向溢出；
   - 右侧意见抽屉在 `< 640px` 下 `max-w-full p-0` 全宽贴合视口，内部表单单列垂直排布。
2. **无障碍、焦点环与动效克制**：
   - 所有仅含图标的动作按钮（`新标签打开`、`提意见`、`入口设置`、`返回大厅`、`清空搜索`）必须具备精确中文 `aria-label`，键盘 `Tab` 顺序与视觉从左到右一致，`:focus-visible` 统一走 `styles.css` 2px `--ring`；
   - 抽屉与模态框遵循 `motion-reduce:animate-none`，`Escape` 仅关闭最顶层抽屉/菜单而不误收窄屏导航抽屉，关闭后焦点精确归还触发按钮。
3. **`ADR-0004` 红线自检**：
   - 仅使用 `packages/ui-kit/src/styles.css` 具名语义类；完整可读句子仅用 `text-foreground` 与 `text-ink-2`（`text-ink-3` 仅作短标签/计数，`text-ink-4` 仅作占位）；
   - **零 `dark:` 类名、零硬编码 `#hex`/`rgb`/`13px`、零内联 `style`、零网络字体、零按钮阴影、零浏览器原生弹窗**；所有给人看的时间一律调用 `formatLocalTime`。
