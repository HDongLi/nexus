# 规格：开发者工作台（`/dev`）

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-07 |
| 状态 | 定稿候选，待审查（随 Phase 2A 切片 D1 立项，供 D1-FE 实现与独立审查依据） |
| 对应 | 变更 [`docs/changes/2026-12-07-dev-workbench/design-d1-dev-page.md`](../changes/2026-12-07-dev-workbench/design-d1-dev-page.md)；旧路由 `R067`（`/dev`）、`R068`（`/devface`）、`R069`（静态产物），承接 `R118`（`/api/tick` 已退役）所表达的态势刷新需求；对接[工程](projects.md)、[AI 会话](ai-sessions.md)、[任务队列](queue.md)、[发布](release.md)、[数据工单](data-jobs.md)、[数据地图](data-map.md)、[生产认证](prod-auth.md)（`PA-24`）与[视觉语言 ADR 0004](../adr/0004-视觉语言.md) |
| 读者 | 实现代理照它做，审查代理照它验 |

## 它管什么

管「开发者在同一页内俯瞰所辖工程态势、聚焦单个工程完成日常高频研发操作，并一步直达各专项深度页面」的前端工作台路由 `/dev`：

1. **多工程全局态势俯瞰**：汇总当前用户看得见的全部工程，把分散在工程清单、主会话与沙盒总览（`/api/v1/overview`）、发布绑定健康与待发布（`/api/v1/bindings`）、数据地图新鲜度与异常（`/api/v1/data-map`）以及回执收件箱未读数（复用全局 `useReceiptInbox`）的信号收拢到顶部态势条与左侧工程切换轨，一眼看出哪个工程在干活、哪个沙盒有冲突、哪条绑定不健康或待发布、有多少未读回执。
2. **选中工程聚焦驾驶舱**：仅对当前选中的单个工程按需拉取其详情（最新提交）、任务队列（在途任务 + 行内快速入队）、沙盒详情、数据工单近期状态与本工程回执摘要，提供一键深链至会话、队列、工程详情、文档、数据工单与服务器发布页，避免跨所有工程发起 N+1 请求风暴。
3. **部署面严格隔离（`NEXUS_FACE_MODE`）**：在 `all` 与 `dev` 模式下于侧栏「开发」组首位展示「工作台」（`/dev`）并正常挂载；在纯生产面隔离模式 `prod`（`PA-24`）下侧栏不展示、直接访问 `/dev` 在路由 `beforeLoad` 阶段即重定向至 `/apps` 且对开发面接口发出**零请求**。
4. **D2 / D3 零冲突扩展槽**：在聚焦区与页头预留独立的预览槽位与批量派单槽位；D1 独立交付时两槽位为空渲染、零多余网络请求，待 D2（服务端预览）与 D3（批量派单）合入后无缝接入。

**明确不管**：

- 不新增任何后端 HTTP 路由，不重建旧版 `GET /api/tick`（`R118` 已退役）跨模块聚合接口；全部数据均通过 `@nexus/api-client` 消费既有只读/写入契约。
- 不在 `/dev` 复制完整的会话对话流（保留在 `/sessions/$projectId`）、完整队列历史与裁决操作（保留在 `/projects/$projectId/queue`）、完整文档树与分片上传（保留在 `/projects/$projectId/docs`）或服务器连接与发布步骤日志（保留在 `/servers`）。
- 不修改根路由 `/`（`all`/`dev` 保持「系统状态」，`prod` 保持跳转 `/apps`），避免破坏既有页面约定与端到端测试。
- 不在本切片中设计或挂载 DSH 面板/iframe（`R046–R048` 保持延后）。

## 术语

| 词 | 意思 |
|---|---|
| 开发者工作台（`/dev`） | 聚合多工程态势与单工程高频研发操作的前端 SPA 页面；所有已登录用户在非 `prod` 部署面均可访问，看到的数据严格受后端工程与服务器可见性控制 |
| 全局态势源 | 与选中工程无关的四路低成本读源：`GET /api/v1/projects`、`GET /api/v1/overview`、`GET /api/v1/bindings`、`GET /api/v1/data-map`，外加全局共享的 `useReceiptInbox()` 与管理员可选的 `GET /api/v1/feedback/counts` |
| 聚焦源 | 仅对当前选中的单个 `projectId` 启用的按需读源：`GET /api/v1/projects/{projectId}`、`GET /api/v1/projects/{projectId}/queue/tasks`、`GET /api/v1/projects/{projectId}/sandboxes`、`GET /api/v1/projects/{projectId}/data-jobs` |
| 工程切换轨 | 工作台左侧（窄屏顶部）的可见工程列表，含名称/短名本地搜索与状态筛选（全部 / 在干活 / 需关注） |
| 需关注（Attention） | 某工程满足以下任一条件：存在冲突沙盒记录、存在不健康/不可达/停滞或待发布的启用绑定、存在数据地图异常或陈旧数据、或存在未读回执 |
| 扩展槽（Slot） | D1 预留的独立空组件占位（`PreviewSlot`、`BatchDispatchSlot`），供 D2-FE 与 D3-FE 后续并行替换而不修改 `/dev` 路由主体 |

下文的「任务书」指 [`docs/charter.md`](../charter.md)；`R`、`B` 编号见 [`docs/parity/routes.csv`](../parity/routes.csv) 与 [`docs/parity/backlog.md`](../parity/backlog.md)；`A`、`Q`、`P`、`RL`、`DJ`、`DM`、`PA`、`AP` 编号分别对应既有常青规格。

## 要求

验收覆盖三类测试：**单元测试**（纯函数：URL 参数校验、工程态势聚合、筛选与排序、空/异常降级推导，不碰 DOM 与网络）、**组件/渲染检查**（类型检查 + 构建 + ADR 0004 静态核对）、**端到端测试**（Playwright 真浏览器 + 真 Cookie，含桌面 `1280px`、窄屏 `430px` 与深色模式 `.dark`）。

### 路由、导航与部署面隔离

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| DW-01 `/dev` 路由与登录闸 | 系统应在前端应用注册独立路由 `/dev`（支持可选查询参数 `?project=<uuid>`），位于根路由登录闸保护之下：未登录访问 `/dev` 时自动重定向至 `/login?next=...`，登录成功后回跳至原 `/dev` 地址（保留合法的 `?project` 参数）。页面标题应为「开发工作台 · nexus」。 | `R067`、`R068`；任务书 §3.4；`I-35` | 端到端——未登录直访 `/dev` 跳转 `/login`，登录后自动回到 `/dev`；已登录打开 `/dev` 显示页头「开发工作台」与对应文档标题 |
| DW-02 侧栏入口与根路由兼容 | 在非 `prod` 部署面（`faceMode === "all" \| "dev"`），侧栏「开发」分组应将「工作台」（`/dev`，`exact: true`）置于首位，所有已登录用户可见（不设 `adminOnly`）。既有根路由 `/`（`all`/`dev` 展示「系统状态」，`prod` 跳转 `/apps`）与既有导航项顺序和路径保持不变。 | `R068`；`AP-12` | 端到端——`all` 模式下普通用户与管理员侧栏「开发」组首位均可见「工作台」且高亮正确；访问 `/` 仍正常展示「系统状态」 |
| DW-03 `NEXUS_FACE_MODE=prod` 彻底隔离 | 当后端通过 `GET /api/v1/auth/oidc/status` 宣告 `faceMode === "prod"` 时：侧栏（`PROD_NAV_GROUPS`）不得出现「工作台」入口；直接访问 `/dev` 应在路由 `beforeLoad` 阶段经 `faceModeQuery` 立即重定向至 `/apps`（`replace: true`），且组件层面防御性阻断挂载，确保浏览器向 `/api/v1/overview`、`/api/v1/bindings`、`/api/v1/projects/*/queue/tasks`、`/api/v1/projects/*/sandboxes` 发出**零请求**。 | `PA-24`、`AP-12`；任务书 §11 条款 8 | 端到端（`NEXUS_FACE_MODE=prod`）——登录后侧栏无「工作台」；直访 `/dev` 落到 `/apps`；Playwright 请求监听断言上述开发面接口请求数为 0 |
| DW-04 零新增后端路由与纯契约消费 | `/dev` 页面的全部服务端数据读写必须经 `@nexus/api-client` 发起，不得手写接口路径或手工定义与契约脱节的响应类型，亦不得新建后端 `/api/tick` 或跨模块聚合路由。 | `AGENTS.md` 铁律 2；`R118`（已判退役） | 架构闸与类型检查——`apps/web/src/routes/dev.tsx`、`lib/dev-workbench*.ts` 与 `components/dev-workbench/**` 零手写 `fetch("/api/...")` 路径，全量 `tsc` 与 `pnpm run arch` 通过 |

### 全局态势聚合与工程切换

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| DW-05 顶部态势条与快速筛选 | `/dev` 页头下方应渲染 4 张紧凑态势卡（桌面 4 列、窄屏 2 列）：<br>1. **工程与会话**：可见工程总数、主会话「在干活」数与在跑聊天位总数（来自 `/api/v1/projects` + `/api/v1/overview`）；<br>2. **沙盒与冲突**：在役沙盒总数与冲突记录数（有冲突时高亮 `StatusBadge tone="warn"`，点击可一键切到「需关注」筛选）；<br>3. **未读回执**：两栏未读回执之和（直接复用全局 `useReceiptInbox()`，零重复轮询，点击直跳 `/receipts`）；<br>4. **发布与数据**：启用绑定的异常/待发布数与数据地图异常/陈旧工程数（来自 `/api/v1/bindings` + `/api/v1/data-map`，点击直跳 `/servers` 或 `/data-map`）。<br>仅当 `currentUser.isAdmin === true` 时额外在态势条或页头显示「待分拣意见」入口（复用 `/api/v1/feedback/counts`）；非管理员**不得**发起 `/api/v1/feedback/counts` 请求。 | `R067`、`R068`、`R118`；`A-08`、`A-88`、`DM-60` | 单元测试（`summarizeWorkbench` 计数纯函数）+ 端到端——普通用户打开 `/dev` 网络请求中不含 `/api/v1/feedback/counts` 且 4 张态势卡数据与后端一致；管理员可见待分拣意见计数 |
| DW-06 工程切换轨、搜索与筛选 | 工作台左侧（窄屏顶部）应展示当前用户看得见的全部工程，按「需关注优先、其次在干活、其余按工程列表顺序」或默认列表顺序（可切换筛选：全部 / 在干活 / 需关注）排列，并提供按显示名或短名（大小写不敏感）的即时本地搜索框。每行展示头像字、显示名、短名、主会话态圆点（复用 `overviewDot`）、在役沙盒数与异常/待发布简标。点击某工程即切换右侧聚焦区并将 `?project=<projectId>` 同步至地址栏（`replace: true`）。 | `R068`；`A-08`、`P-10` | 单元测试（筛选、搜索、排序与选中落点纯函数）+ 端到端——输入短名片段过滤列表、切换「需关注」筛选、点选工程后地址栏 `?project=` 更新且聚焦区切换 |
| DW-07 合法与非法 `?project` 参数处理 | 当地址栏携带 `?project=<value>` 时：若为合法 UUID 且存在于当前可见工程清单，应选中该工程；若非 UUID、不存在或当前用户不可见，应静默回落到可见工程清单首项（不提示「该工程存在但你无权查看」，防止工程存在性探测），并清除或替换为合法选中项；若可见工程清单为空，应展示带「新建工程」按钮的友好引导空态（复用既有 `CreateProjectDialog`）。 | `P-11`、`P-38` | 单元测试（`resolveSelectedProjectId` 表驱动：合法可见、合法不可见、非法字符串、空列表）+ 端到端——携带不存在 UUID 打开 `/dev?project=...` 正常回落首项，不报 404 死页 |

### 单工程聚焦驾驶舱与防 N+1 约束

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| DW-08 按需单工程取数（零 N+1） | 页面仅允许对当前选中的单个 `projectId` 发起单工程明细查询（`GET /api/v1/projects/{projectId}`、`GET /api/v1/projects/{projectId}/queue/tasks`、`GET /api/v1/projects/{projectId}/sandboxes`、`GET /api/v1/projects/{projectId}/data-jobs`），绝不得在挂载时遍历所有可见工程批量发单工程请求；无选中工程时 4 条聚焦查询均 `enabled: false`。 | 任务书 §10.3；`A-09` | 端到端（3 个以上可见工程）——加载 `/dev` 后断言针对 `queue/tasks`、`sandboxes`、`data-jobs` 各自仅对当前选中 `projectId` 发出 1 路请求，其余未选中工程请求数为 0 |
| DW-09 聚焦工程抬头与全套深链 | 聚焦区顶部应展示选中工程的显示名、短名、默认分支最新提交（8 位短哈希、完整哈希 `title` 悬停、提交时间走 `formatLocalTime`、提交标题），并提供 5 个直达深链按钮：**会话**（`/sessions/$projectId`）、**队列**（`/projects/$projectId/queue`）、**详情**（`/projects/$projectId`）、**文档**（`/projects/$projectId/docs`）、**数据**（`/projects/$projectId/data`）。 | `R068`；`P-25` | 端到端——在 `/dev` 点击各深链可无错直达对应页面，提交时间按本地格式渲染 |
| DW-10 任务队列聚焦与行内快速入队 | 聚焦区「任务队列」卡应展示当前工程全部在途任务（排队、在跑、等人，复用 `splitTasks` / `taskStatusInfo`）及最近收场计数，并在卡内提供可展开的「快速入队」表单（直接复用既有 `EnqueueForm`，保持相同的码点校验、安检 422 拦截常显、脱敏提示与 201/200 立即写回队列缓存，不重复造轮子）。队列卡每 5 秒轮询一次，与 `/projects/$projectId/queue` 共享 `["queue", "tasks", projectId]` 查询键。 | `Q-56`–`Q-59` | 端到端——在 `/dev` 聚焦区直接提交一条任务说明，不跳转页面即可在在途任务列表中立即看见该任务；点击「完整队列」进入 `/projects/$projectId/queue` 数据一致 |
| DW-11 沙盒与会话聚焦卡 | 聚焦区「沙盒与会话」卡应展示主会话状态（含启动/进入链接）、在跑聊天位数、沙盒配额摘要（复用 `quotaLine`）与在役沙盒列表（每条含任务名、`sandboxStateInfo` 徽章、`aheadBehindLine` 与直达 `/sessions/$projectId?session=<sessionId>` 链接）。沙盒清单每 5 秒轮询一次，与会话页共享 `["sandboxes", "list", projectId]` 查询键。 | `A-47`、`A-71`、`A-79` | 端到端——工程存在活跃沙盒时，聚焦区展示其任务名、状态徽章与直达链接，点击跳转至该沙盒对应会话 |
| DW-12 发布、数据工单、数据地图与回执聚焦卡 | 聚焦区下方应汇总当前选中工程的运维与产出状态：<br>1. **发布绑定**：从已拉取的 `/api/v1/bindings` 中按 `projectId` 本地过滤（零额外请求），展示每条绑定的健康状态、待发布徽章、已发布版本与跳转 `/servers` 链接；<br>2. **数据工单与数据地图**：展示当前工程最近 5 条数据工单状态（15 秒轮询 `GET /api/v1/projects/{projectId}/data-jobs`）与从 `/api/v1/data-map` 本地过滤出的数据资产新鲜度/告警摘要；<br>3. **近期回执**：从全局 `useReceiptInbox()` 本地筛选出属于该工程的最近 5 条完工/平台回执（带未读标识）与直达 `/receipts` 链接。 | `R067`、`R068`、`R118`；`RL-65`、`DJ-65`、`DM-60`、`A-84` | 单元测试（单工程过滤与裁剪纯函数）+ 端到端——选中工程后卡内正确展示该工程的绑定/工单/数据地图/回执摘要与空态引导 |

### 容错、刷新节制、扩展槽与视觉纪律

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| DW-13 局部失败隔离与陈旧快照保留 | 工作台任一数据面板（总览、绑定、数据地图、队列、沙盒、数据工单等）拉取失败时，应仅在该面板内以 `Notice tone="error"` 常显中文原因与 `requestId`（走 `explainFailure`），绝不得让整个 `/dev` 页面白屏或清空其他正常面板；若之前已有成功快照（`lastGood`），后续轮询失败应保留既有数据并在顶部叠加「拉取失败」常显条（不把失败冒充成空列表）。若任一接口回 401 `auth_required`，经既有 `useEndpoint` 自动送回登录页。 | `DM-63`、`A-71`、`Q-57`；任务书 §11 条款 2 | 端到端（Playwright 拦截单路接口返回 500）——`/api/v1/data-map` 返回 500 时仅对应区块常显错误与请求号，工程切换轨与队列聚焦区仍完全可用；首轮成功后次轮 500 保留既有内容 |
| DW-14 轮询节制与手动全量刷新 | 全局总览（`/api/v1/overview`）与选中工程队列/沙盒按 5 秒轮询；发布绑定、数据地图与选中工程数据工单按 15 秒轮询；工程清单（`/api/v1/projects`）与工程详情按需拉取不高频轮询；回执复用 `useReceiptInbox()`（30 秒，后台标签自动暂停）。页头应提供手动「刷新」按钮，一次点击刷新全局态势与当前选中工程聚焦源。 | `R118`；`A-08`、`Q-59`、`DM-60` | 代码检查与端到端——点击页头「刷新」触发重取；切出选定工程后旧工程的队列/沙盒轮询立刻停止 |
| DW-15 页头新建工程联动 | 页头应提供「新建工程」按钮（直接复用既有 `CreateProjectDialog`），新建成功后直接把新工程写入 `["projects", "list"]` 缓存并自动将工作台聚焦切换到新工程（更新 `?project=<newId>`）。 | `P-37` | 端到端——在 `/dev` 点击「新建工程」完成建仓后，无需离开工作台即可看到新工程在左侧选中且右侧聚焦其提交与快捷入口 |
| DW-16 D2 / D3 零冲突扩展槽 | `/dev` 组件树应挂载两个独立槽位组件：`PreviewSlot`（位于聚焦区「沙盒与会话」与「发布与数据」之间）与 `BatchDispatchSlot`（位于页头动作区）。D1 交付时两槽位返回 `null`、不发任何请求；后续 D2-FE 与 D3-FE 仅需替换对应槽位文件即可集成，无需改动 `/dev` 路由主体。 | 任务书 §3.1、§6.6（并行零冲突） | 静态检查——两个槽位文件独立存在且由 `dev.tsx` 显式挂载，D1 阶段零多余请求 |
| DW-17 视觉语言（ADR 0004）与深浅主题 | 全部基础控件取自 `@nexus/ui-kit`（`PageHeader`、`PageBody`、`Panel`、`Button`、`buttonClass`、`ItemList`、`ItemAvatar`、`ItemMain`、`ItemMeta`、`itemRowClass`、`StatusBadge`、`Notice`、`TextInput`、`InlineCode`），颜色/字号/圆角/阴影全部使用语义令牌，零硬编码像素或十六进制色值，零组件内 `dark:` 分支，零浏览器原生 `alert`/`confirm`/`prompt`，所有面向人的时间走 `formatLocalTime`。 | [ADR 0004](../adr/0004-视觉语言.md)；`AGENTS.md` 铁律 6 | 静态扫描（0 硬编码色值/原生弹窗/`dark:` 分支）+ 端到端（切换 `.dark` 主题核对渲染正常、无对比度断裂） |
| DW-18 窄屏可用性（<768px） | 在 `430px` 等 `<768px` 窄视口下，侧栏收进抽屉，工作台自动从左右分栏折为上下流式布局：顶部 4 张态势卡折为 2×2 网格，左侧工程切换轨收敛为紧凑的工程选择面板/可折叠列表，聚焦区深链按钮组与任务行自动换行，整页零横向溢出（`document.documentElement.scrollWidth <= window.innerWidth`）。 | [ADR 0004](../adr/0004-视觉语言.md) 决定 6；`AGENTS.md` 界面约定 | 端到端（`430×900` 视口）——打开 `/dev`、切换工程、展开快速入队，断言无横向溢出且所有交互按钮可点 |

## 旧系统的做法与教训

提炼自 [`docs/parity/routes.csv`](../parity/routes.csv)（`R067`、`R068`、`R118`）、[`docs/charter.md`](../charter.md) 附录 A 与 [`docs/parity/backlog.md`](../parity/backlog.md)（`B-024`、`B-057`、`B-059`）：

- **两个巨型单文件工作台割裂演进**：旧系统同时维护 `dev.html`（3,980 行）和 `devpage.html`（3,042 行），两页功能互有残缺、页面资源重复、多个按钮仍调用服务端早已删除的本机预览路由导致恒 404（`C007`/`C017`/`C020`/`C022`）。新版以单一 `/dev` SPA 路由作开发者驾驶舱，按模块职责拆分为 ≤ 400 行的组件，且绝不在界面上画后端尚未实现的死入口（`B-009` 教训）。（→ DW-01、DW-16）
- **`/api/tick` 跨模块大锅饭与先截后滤越权债**：旧 `R118` 为省请求数把工程、服务器、AI、数据工单和事件库硬拼成一个后端端点，顺带埋下 `B-024`（先全局截断再过滤）和跨模块耦合。新版遵循任务书 §3.4，让前端直接复用各模块既有低延迟只读接口与共享查询缓存，并仅对当前选中的单个工程按需拉取明细。（→ DW-04、DW-08）
- **局部接口故障拖垮整页与把失败当空态**：旧工作台某一子请求失败时常导致整页卡死或误画「暂无数据」。新版要求每个区块独立容错、保留 `lastGood` 并常显带 `requestId` 的 `Notice`。（→ DW-13）

## 明确不做的

- 不新建任何后端路由或数据库表。
- 不在 `/dev` 中内嵌第三方终端或 DSH iframe（`R046–R048` 留待 `/dev` 落地后另行拍板）。
- 不做自定义拖拽仪表盘、卡片自由排版或持久化布局配置。
- 不改变既有 `/`、`/projects`、`/sessions`、`/servers`、`/data-map`、`/receipts` 路由的行为与 URL 结构。
