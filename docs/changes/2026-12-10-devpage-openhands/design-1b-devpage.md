# 设计 1B：新一代双通道 `/dev` 一体化研发工作台（Slice 1B · `T-0114`）

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-10 |
| 状态 | 定稿（依赖 `T-0113` 冻结的 `@nexus/api-client` 契约，文件范围仅限 `apps/web/**`） |
| 依据 | [proposal.md](proposal.md)、[design-1a-openhands.md](design-1a-openhands.md)、[`docs/adr/0004-视觉语言.md`](../../adr/0004-视觉语言.md)、[`docs/spec/ai-sessions.md`](../../spec/ai-sessions.md)（`A-71`–`A-79`） |

## 1. 信息架构、URL 深链模型与轮询预算

### 1.1 以「确定性工程」为锚点的三区双通道布局

新一代 `/dev` 将原本分散在 `/dev`（只读巡检）、`/sessions/$projectId`（对话与沙盒）、`/projects/$projectId/queue`（队列）与 `/servers`（发版）的高频研发闭环，统一收拢到**以当前聚焦工程为锚点**的一体化工作台：

```mermaid
flowchart LR
  subgraph DevPage["/dev 一体化研发工作台（PageHeader: 刷新 · 批量派单 · 新建工程）"]
    Rail["左栏 ProjectRail<br/>可见工程 · 健康灯号 · 沙盒/队列徽标<br/>(&lt;768px 自动折叠为顶部切换条)"]
    subgraph Main["主工作区（聚焦当前工程 + 通道分段切换器）"]
      C1["通道一：探索与问答 (channel=ask)<br/>main + chat 多主题命名会话 · 永久历史 · 隔天自动唤醒续聊<br/>显著『按当前讨论新建沙盒施工』内联转化栏"]
      C2["通道二：施工工位看板 (channel=build)<br/>一句话入队/开沙盒 · 四阶段工位卡片<br/>同屏闭环：① PreviewPanel + ② 6 键回执卡 + ③ 两步确认合入/发布/废弃 + ④ 默认折叠执行步骤流抽屉"]
    end
  end
  Rail --> Main
  C1 -->|"预填 task + 指令摘要 + sourceSessionId"| C2
```

### 1.2 URL 查询参数与 `prod` 面零泄漏守卫

- **查询参数契约（`parseDevWorkbenchSearch`）**：
  ```ts
  export type DevChannel = "ask" | "build";
  export interface DevWorkbenchSearch {
    project?: string; // 聚焦工程 UUID；缺失或不可见时静默替换为列表首项
    channel?: DevChannel; // 缺省 "ask"；点工位深链或完成讨论转沙盒时切至 "build"
    session?: string; // 通道一选中的 main/chat 会话 UUID（非法或归档回退主会话）
    sandbox?: string; // 通道二聚焦高亮的沙盒 UUID
  }
  ```
  切工程、切通道、切主题均使用 `navigate({ to: "/dev", search, replace: true })`，刷新或复制深链可精确还原现场，不堆积多余浏览器历史栈。
- **`NEXUS_FACE_MODE=prod` 双重硬守卫**：保留 `routes/dev.tsx` 的 `beforeLoad`（`mode === "prod"` 立即 `redirect({ to: "/apps", replace: true })`）与组件渲染首行 `if (faceMode === "prod") return null`，确保生产面**对开发面 API 发出 0 个请求**。
- **反 N+1 轮询与按需懒订阅契约**：
  - 全局聚合源（`GET /api/v1/projects`、`GET /api/v1/sessions/overview`、`GET /api/v1/bindings`、`GET /api/v1/receipts`）维持 `5000 ms` 轮询并保留 `lastGood` 局部故障隔离（单接口 500 仅在该区块常显 `Notice`，不拖垮整页）；
  - 聚焦工程细表（`GET .../sessions`、`GET .../sandboxes`、`GET .../queue/tasks`）**仅对当前 `selectedId` 单工程发起**，切换工程立即中止旧查询；
  - 通道二「执行步骤流」抽屉**默认折叠时不发起任何条目拉取或 SSE 连接**；仅当用户展开某张工位卡的步骤抽屉时，才对该 `sandbox.sessionId` 挂载 `useSessionTranscript`，多沙盒并行时绝不产生连接风暴。

## 2. 左栏 `ProjectRail` 与多工程批量派发

1. **工程清单与态势聚合**：
   - 渲染当前用户可见/有编辑权的全部工程（管理员见全量，协作者见获授权工程），支持按显示名或 `slug` 本地即时搜索，以及 `全部` / `在干活` / `需关注` 三档筛选；
   - 每行展示：**运行健康灯号**（综合线上部署绑定 `healthy` / `unhealthy` / `unknown` 与主会话/沙盒活跃态的 `StatusBadge`）+ **紧凑在途徽标**（在途沙盒数、排队任务数、受阻/冲突数、待发领先数、未读回执数）。
2. **`< 768px` 自动折叠切换**：
   - 在 `< 768px` 窄视口下，`ProjectRail` 默认折叠为单行**当前工程切换条**（展示当前选中工程名、健康灯号、在途徽标与 `切换工程 (N)` 展开按钮）；点击展开工程列表抽屉面板，点选目标工程后**自动收起列表**并将视口交还主工作区，彻底避免工程列表把双通道内容挤出首屏。
3. **多工程批量派发与新建工程**：
   - 页头 `PageHeader.actions` 常驻保留 **`BatchDispatchSlot`（`批量派单`）**、**`新建工程`** 与 **`刷新`** 按钮，多工程统一下单体验零退化。

## 3. 主区通道一：探索与长保留问答（`channel=ask`）

### 3.1 多主题命名会话管理（`AskChannelPanel` + `TopicSessionBar`）

- **主会话幂等常驻 + 多主题并列**：
  - 切入工程后若尚无 `kind: "main"` 会话，幂等调 `POST /api/v1/projects/{projectId}/sessions`（`{ kind: "main" }`，`A-10`/`A-74`）确保 `主会话` 置顶就绪；
  - 主题栏平铺 `主会话`（固定首位，不可收起）与全部未归档的命名主题会话（`kind: "chat"`，显示 `session.name` 与运行态徽标），尾部设 `+ 新建主题` 按钮（点开行内输入条填满足 `TASK_NAME_PATTERN` `/^[A-Za-z0-9_-]{1,40}$/` 的 `name` 调 `{ kind: "chat", name }` 创建并自动选中，不合规或撞名紧挨输入框报字段级红字，支持 `Escape` 取消，零浏览器原生弹窗）。
- **永久历史翻查与隔天追问自动唤醒续聊**：
  - 消息流由共享无黑框组件 `SessionEntryList` 渲染：空会话常显 `"已就绪，发第一条消息开始。"`（`text-ink-2`，严守 `A-73` 不冒充连接中）；支持顶部 `"加载更早的消息"` 游标翻查 Postgres `session_entries` 永久历史；SSE 断流降级 2 秒轮询时顶部常显 `Notice`；
  - **隔天无感续聊**：当会话因空闲或重启处于 `stopped` 时，底部 `Composer` 保持可输入可发送；用户直接发出追问即调 `POST .../messages`，后端自动抽取最新 `main` HEAD 只读快照目录并凭 `conversation_id` 唤醒常驻 OpenHands `resume` 续聊（`A-20`/`A-23`），无需手动先点启动；
  - 会话级操作栏提供 `打断`（仅 `running && working` 时可见）以及按 `${session.id}:${action}` 加键防串台的 8 秒两步确认 `ConfirmButton`（`停止会话`、`重置会话`、仅 `chat` 可见的 `删除` 收起，`A-72`/`A-79`）。

### 3.2 「按当前讨论新建沙盒施工」快捷转化（`DiscussToSandboxBar`）

在通道一面板头部右侧及最新一条助手回复气泡下方，提供显著的 **`按当前讨论新建沙盒施工`** 按钮，点击后在消息流下方展开**内联转化卡**（不遮挡上方聊天记录，方便边看边改，零原生弹窗）：

1. **智能预填（纯函数 `deriveSandboxDraftFromTopic`）**：
   - **任务短名 `task`**：若当前选中 `chat` 会话，直接用其已合 `TASK_NAME_PATTERN` 的 `session.name` 预填；若当前在 `main` 主会话（`name === ""`），预填 `task-MMDD-HHmm` 时间戳短名，保证初始值恒满足 `/^[A-Za-z0-9_-]{1,40}$/`，支持用户就地编辑与失焦/提交校验（重名 `sessions_name_taken` 紧挨输入框报字段级红字）；
   - **施工指令摘要 `prompt`**：自动拼接当前会话标识（`session.name || "主会话"`）、最近一条用户诉求与最新助手方案摘要（上限 4000 字符，可自由编辑），作为派给沙盒的首条施工指令；
   - **因果溯源字段**：请求体自动携带 `sourceSessionId: activeSession.id`（对接 Slice 1A 契约）。
2. **双路转化动作**：
   - 主按钮 **`立即开沙盒施工`**：调 `POST /api/v1/projects/{projectId}/sandboxes`（`{ task, sourceSessionId }`）拿到 `sandbox` 后，立即调 `POST /api/v1/projects/{projectId}/sessions/{sandbox.sessionId}/messages`（`{ text: prompt }`）注入首条施工指令；若沙盒槽位已满（`409 sessions_quota_exceeded`），卡内 `Notice` 常显原因并高亮旁侧入队按钮；
   - 次按钮 **`加入施工队列`**：调 `POST /api/v1/projects/{projectId}/queue/tasks`（`{ text: prompt, sourceSessionId }`），交由后台队列等空槽自动开沙盒。
3. **同页闭环跳转**：提交成功后自动刷新工位缓存，并将 URL 切至 `/dev?project=<id>&channel=build&sandbox=<sandboxId>`，焦点平滑落到新生成的施工工位卡。

## 4. 主区通道二：A2A 风格施工工位看板（`channel=build`）

### 4.1 一句话快派栏与四阶段工位统一投影

- **顶部一句话快派栏（`WorkstationDispatchBar`）**：默认提供单行文本框 + **`加入队列`** 主按钮（`POST .../queue/tasks`，回车即派），支持一键切换为 **`直开沙盒`** 模式（填 `task` + 可选首条指令调 `POST .../sandboxes`），右侧同栏显示沙盒配额余量（如 `在役 1 / 配额 2`）。
- **队列与沙盒去重投影（`buildWorkstationCards` in `lib/dev-workstation.ts`）**：
  - 将 `queue.tasks`、在役沙盒 `activeSandboxes(sandboxes)`（即 `box.state !== "merged" && box.state !== "discarded"`，对齐 `SandboxState` 九态）、`sessions` 与 `selectedReceipts` 按 `sandboxId`（及 `sessionId`）关联合并：**队列派发出的任务与它关联的沙盒合并为同一张工位卡**，手动直开的在役沙盒同样生成工位卡；若带 `sourceSessionId` 则渲染 `"源自讨论：<session.name || '主会话'>"` 可点击回跳标签。
  - 每张活跃工位卡按确定性优先级归入四个阶段（全部徽标严格使用 `@nexus/ui-kit` 的四档合法 `StatusTone = "ok" | "fail" | "warn" | "neutral"`；默认纵向全展按「受阻 → 待合入 → 施工中 → 排队中」排序）：

| 阶段标识 | 阶段名与合法 `StatusTone` | 精确判定条件（对齐 `TaskStatus` 六态、`SandboxState` 九态、`Receipt` 三态） | 核心可执行动作 |
|---|---|---|---|
| `queued` | **排队中**（`neutral`） | `task.status === "queued"`（尚未分配 `sandboxId`） | 查入队时间与指令摘要、两步确认 `取消排队` |
| `building` | **沙盒施工中**（`ok` / 空闲初态 `neutral`） | 在役沙盒（`box.state !== "merged" && box.state !== "discarded"`）且（`task.status === "running"` 或会话 `working === true`，或 `box.state` 为 `"idle" \| "dirty"` 且尚无受阻/失败/完工回执） | 查同源预览控制面板、展开步骤流抽屉、就地 `打断` / 两步确认 `停止` / `废弃` |
| `blocked` | **受阻待确认**（待答复 `warn`；冲突或失败 `fail`） | `task.status === "waiting" \| "failed"`（优先按 `task.waitingReceiptSeq` 取触发等人的回执），或最新回执 `receipt.status === "blocked" \| "failed"` / `receipt.asks.length > 0`，或 `box.state === "conflict" \| "missing" \| "unknown"` | **卡内行内答复框 + `asks[].options` 快捷点选**直接回话续跑（若关联队列 `task.status === "waiting"` 自动串调 `POST .../queue/tasks/{id}/resume`），失败可调 `retry`，冲突态可重试合入 |
| `ready_to_merge` | **完工待合入**（`ok`） | 在役沙盒、会话 `working === false`、无未决受阻/冲突，且（最新回执 `receipt.status === "done"` 或 `task.status === "done"` 或 `box.state === "ready" \| "resolved"`） | 同屏预览验收、核对 6 键回执、两步确认 `合入` → `发布` / `废弃` |

（`box.state === "merged"` 的近期已合入工位收拢在看板底部可折叠区 `"近期已合入"`，供触发 `发布` 或两步确认 `废弃` 释放任务名。）

### 4.2 单工位同屏四件套闭环（① 预览 + ② 6 键回执 + ③ 两步确认 + ④ 无黑框步骤抽屉）

每张在役/已合入工位卡（`WorkstationCard`）在同一视口内闭环以下四件套，零跨页跳转：

1. **① 同源实时预览 `PreviewPanel`（`/preview/{slug}/`）**：
   - 删除原先无逻辑的薄包装 `preview-slot.tsx`，在通道二直接原样挂载既有 `components/preview-relay/preview-panel.tsx`（`projectId` + `projectSlug`，零修改该 387 行文件），同屏完成默认分支或在役沙盒预览目标选择、开发服启停/更新重启、版本核对、`/preview/{slug}/` 同源新窗口打开验证及 `PreviewLogDialog` 脱敏日志查看。
2. **② 6 键完工回执卡（`WorkstationReceiptCard`）**：
   - 当该工位会话或沙盒收到回执（`Receipt`）时，严格对齐 `receiptSchema` 在卡内渲染全部 **6 个业务展示键**：
     - `status`（`"done" | "blocked" | "failed"`）：状态徽标（`done → 完工` `tone="ok"`、`blocked → 受阻待确认` `tone="warn"`、`failed → 执行失败` `tone="fail"`）；
     - `report`（`string`）：核心交付或受阻结论（`text-foreground font-medium`）；
     - `asks`（`Array<{ title: string; options: string[]; key: string }>`）：待拍板问题清单（逐项渲染 `title`，并将不少于 2 项的 `options` 渲染为可一键点选的候选胶囊按钮，下方紧贴行内补充回复框与 `发送并继续施工` 按钮）；
     - `emits`（`Array<{ type: string; object: string; summary: string }>`）：产出物清单（逐项渲染 `type` 短标、`InlineCode(object)` 与 `summary` 一句话说明，`text-ink-2`）；
     - `text`（`string | null`）：非空时渲染补充说明正文（`text-ink-2`，超过 6 行可原地展开全文）；
     - `at`（ISO `datetime`）：经 `formatLocalTime(receipt.at)` 格式化的本地时间戳（配未读态一键 `标为已读`）。
3. **③ 两步确认 `ConfirmButton`（`合入` / `发布` / `废弃`）**：
   - 所有破坏性或变更主干/线上的动作一律采用 8 秒窗口 `ConfirmButton`（按 `${sandbox.id}:${action}` 做 key，零原生 `confirm`）：
     - **`合入`**：调 `POST .../sandboxes/{sandboxId}/merge`；若撞冲突（`409` 或返回 `state: "conflict"`），卡内常显 `Notice` 说明默认分支未受影响且解冲突指令已派入该工位，卡片自动转入 `受阻待确认`；
     - **`发布`**：当工程存在部署绑定（多绑定可下拉切换）时同卡提供两步确认发布——复用 `lib/deploy.ts` 与 `components/servers/release-confirm.tsx`：第一次点击置 `holdArm` 拉取 `GET /api/v1/bindings/{bindingId}/releases/preflight?mode=release` 并在卡内展开预检与迁移摘要；第二次点击调 `POST /api/v1/bindings/{bindingId}/releases`（`202`）并在卡内轮询展示七步发布进度与线上健康结果；
     - **`废弃` / `强制废弃`**：调 `POST .../sandboxes/{sandboxId}/discard`；命中 `sessions_sandbox_unmerged` 保护闸时卡内常显提醒并解锁 `variant="destructive"` 的 `强制废弃` 两步确认按钮（`A-58`）。
4. **④ 默认折叠的「执行步骤流」抽屉（`ExecutionStepDrawer`，彻底去黑框终端化）**：
   - **默认折叠**：平时仅渲染单行开关条（当前运行状态徽标 + 最新一步工具摘要 + 运行中立即可点的 **`打断`** 按钮与两步确认 **`停止`** 按钮）；
   - **结构化步骤流（彻底告别黑框终端）**：展开后在语义浅底面板（`bg-fill` + `border-border`，无任何 `#000` 仿终端黑底、无 ANSI 转义符、无服务器绝对路径）中按序渲染：
     - **思考块（`thinking`）**：紧凑折叠/可读段落（`text-ink-2`）；
     - **工具步骤配对卡（`StepPairCard`）**：按 `callId` 将 `tool_call` 与对应的 `tool_result` 聚合为单张步骤卡——头部展示工具名 `InlineCode`（如 `file_editor`、`bash`）、平台脱敏后的**相对路径或命令首行摘要**与完成状态，点击可展开/收起 `tool_result` 输出明细（超长截断带 `"内容过长，已截断。"` 提示）；
     - **对话与系统事件**：用户追加指令、助手回复与系统提示按时间线穿插，底部附快捷补充指令输入框，头部常驻 **`打断`**（`POST .../interrupt`）与两步确认 **`停止`**（`POST .../stop`）。

## 5. `/sessions/$projectId` 兼容与平滑衔接方案

存量端到端套件（`apps/web/e2e/sessions.spec.ts`、`sessions-archive.spec.ts`、`queue.spec.ts`）与用户已存书签直接依赖 `/sessions/$projectId?session=<uuid>` 路由路径及 `会话清单` / `消息流` / `沙盒面板` 无障碍地标。因此**不做破坏书签与存量 E2E 的盲目 302 强跳**，采用**共享无黑框会话视图 + 双向深链互通**：

1. **保留 `/sessions/$projectId` 路由与地标契约**：原有 URL、`?session=` 预选逻辑与三栏 `aria-label` 地标保持 100% 兼容，存量 E2E 零修改全绿；
2. **共享无黑框消息与步骤组件**：抽离 `components/sessions/session-entry-list.tsx`（含 `StepPairCard` 工具配对卡与 `ADR-0004` 墨级修正），由 `/dev` 双通道与 `/sessions/$projectId` 的 `MessageFlow` 共同消费，两处均彻底无黑框终端；
3. **主入口收拢与一键跳回工作台**：应用侧栏研发主入口定为 `/dev`（`开发工作台`）；`/dev` 内所有操作全部页内闭环（不再外跳 `/sessions/$projectId`）；`/sessions/$projectId` 页头新增 **`在工作台打开`** 链接，一键带 `project`、`channel`、`session` 深链切入 `/dev`。

## 6. 文件拆分树与行数预算（单文件预估均 `≤ 300` 行，硬上限 `400` 行）

> **行数红线守卫**：`apps/web/src/lib/failure.ts`（现 385 行）与 `apps/web/src/components/preview-relay/preview-panel.tsx`（现 387 行）**保持零修改**；删除薄透传 `preview-slot.tsx`；原 382 行的 `lib/dev-workbench.ts` 与 344 行的 `routes/sessions/$projectId.tsx` 同步瘦身至 `≤ 300` 行。

```text
apps/web/
├── src/
│   ├── routes/
│   │   ├── dev.tsx                                      [修改 ~215 行] 路由守卫、URL 四键深链、左轨+双通道装配
│   │   └── sessions/$projectId.tsx                      [修改 ~275 行] 拆出动作辅助钩子，增「在工作台打开」深链
│   ├── components/
│   │   ├── dev-workbench/
│   │   │   ├── project-rail.tsx                         [修改 ~225 行] 健康灯号、沙盒/队列徽标、<768px 自动折叠条
│   │   │   ├── project-focus-header.tsx                 [修改 ~145 行] 工程摘要头 + 通道一/通道二分段切换器
│   │   │   ├── attention-strip.tsx                      [修改 ~195 行] 全局待办计数与快筛条
│   │   │   ├── batch-dispatch-slot.tsx                  [保留  45 行] 多工程批量派发入口
│   │   │   ├── preview-slot.tsx                         [删除   0 行] 移除纯透传薄皮，直接挂载 PreviewPanel
│   │   │   ├── ask-channel-panel.tsx                    [新建 ~245 行] 通道一：主题切换栏 + 历史/续聊 + 转化栏挂载
│   │   │   ├── discuss-to-sandbox-bar.tsx               [新建 ~210 行] 「按当前讨论新建沙盒施工」内联预填转化卡
│   │   │   ├── build-channel-board.tsx                  [新建 ~240 行] 通道二：快派栏 + 四阶段工位看板 + PreviewPanel
│   │   │   ├── workstation-card.tsx                     [新建 ~265 行] 单工位卡：阶段头、受阻行内回话、合入/发布/废弃
│   │   │   ├── workstation-receipt-card.tsx             [新建 ~165 行] 6 键完工回执结构化展示卡（status/report/asks/emits/text/at）
│   │   │   ├── execution-step-drawer.tsx                [新建 ~195 行] 默认折叠执行步骤流抽屉（懒订阅 + 打断/停止）
│   │   │   └── focus-ops-panel.tsx                      [修改 ~220 行] 工程级部署绑定与数据态势折叠摘要
│   │   ├── sessions/
│   │   │   ├── session-entry-list.tsx                   [新建 ~235 行] 共享无黑框消息流 + StepPairCard(callId 工具配对)
│   │   │   └── message-flow.tsx                         [修改 ~190 行] 复用 SessionEntryList，清零完整句子 ink-3
│   │   └── settings/
│   │       ├── assistant-form-fields.tsx                [修改 ~235 行] 种类新增 OpenHands（免填命令，支持模型/技能白名单）
│   │       └── assistant-row.tsx                        [修改 ~280 行] OpenHands 种类标签与空命令展示适配
│   └── lib/
│       ├── dev-workbench.ts                             [修改 ~260 行] 工程行聚合、搜索与 URL search 解析（拆出工位投影）
│       ├── dev-workstation.ts                           [新建 ~220 行] 四阶段工位去重投影与讨论转沙盒预填纯函数
│       ├── dev-workstation.test.ts                      [新建 ~240 行] 四阶段归类、去重、短名清洗与预填纯函数单测
│       ├── use-dev-workbench.ts                         [修改 ~265 行] 聚焦工程 sessions/sandboxes/queue/bindings 聚合钩子
│       ├── use-session-actions.ts                       [新建 ~135 行] 会话 start/stop/interrupt/reset/archive 共享动作钩子
│       ├── assistants.ts                                [修改 ~145 行] adapterLabel("openhands") 与展示辅助
│       └── assistant-form.ts                            [修改 ~290 行] OpenHands 表单状态转换与空 command 校验
├── playwright.config.ts                                 [修改 ~185 行] webServer 托管 fake-openhands-server 并注入 NEXUS_OPENHANDS_SERVER_URL
└── e2e/
    ├── run.ts                                           [修改 ~215 行] 一次性分配 FAKE_OPENHANDS_PORT 经环境变量传入（严守 AGENTS.md 铁律）
    ├── assistants-kit.ts                                [修改 ~175 行] 扩展种类下拉选择与 OpenHands 免命令表单填写辅助
    ├── assistants-openhands.spec.ts                     [新建 ~120 行] 独立文件测 OpenHands 助手登记与探活（不动 372 行的 assistants.spec.ts）
    ├── dev-workbench.spec.ts                            [修改 ~285 行] 瘦身适配双通道默认视图、窄屏折叠轨与 prod 零请求断言
    └── dev-dual-channel.spec.ts                         [新建 ~295 行] 双通道问答续聊、讨论转沙盒、四件套工位闭环 E2E
```

## 7. `ADR-0004` 视觉铁律逐条合规清单

1. **只用命名语义类，零硬编码数值**：全量组件只写 `packages/ui-kit/src/styles.css` 定义的语义类（`text-ui`、`text-body`、`text-caption`、`bg-card`、`bg-fill`、`border-border`、`rounded-card`、`rounded-control`、`shadow-soft`），**0 处** `text-[13px]`、`#hex`、`rgb()` 或内联 `style` 像素/色值；**0 处**网络字体加载。
2. **四级墨阶铁律**：**所有完整句子**（空态提示、回执 `report`/`text`/`asks`、冲突说明、系统事件句子、错误详情、折叠摘要句）一律使用 `text-foreground` 或 `text-ink-2`；`text-ink-3` **仅限**短标签、数量徽标与时间戳；`text-ink-4` **仅限**输入框 `placeholder:text-ink-4`。
3. **无深色分支、唯一强调色、按钮零阴影**：组件内 **0 处** `dark:` 类名；`primary` 仅用于主操作按钮、激活通道/会话指示与焦点环；全部按钮无阴影，阴影仅用于卡片与浮层；所有界面组件从 `@nexus/ui-kit` 取用。
4. **时间与零原生弹窗**：全部给人看的时间统一走 `apps/web/src/lib/time.ts` 的 `formatLocalTime`；错误一律用卡内 `Notice` 或字段级 `role="alert"` 常显，确认一律用 `ConfirmButton`，**0 处** `window.alert` / `confirm` / `prompt`。
5. **`< 768px` 窄屏可用性**：在 `430 × 932` 视口下，`ProjectRail` 自动折叠为顶部工程切换条，通道切换器、内联转化卡、工位卡操作组与步骤抽屉均纵向折行，`document.documentElement.scrollWidth <= window.innerWidth`（零横向滚动条）。

## 8. Playwright E2E 验收矩阵

| 编号 | 验收场景（桌面 `1280×800` + 窄屏 `430×932`） | 关键交互路径 | 硬断言指标 |
|---|---|---|---|
| **E2E-1** | `prod` 部署面隔离守卫 | `NEXUS_FACE_MODE=prod` 下直访 `/dev?project=<id>&channel=build` | 立即重定向至 `/apps`；网络拦截确认 `/api/v1/sessions/*`、`/sandboxes`、`/queue/*` 请求数为 **0** |
| **E2E-2** | 左栏 `ProjectRail` 与 `< 768px` 自动折叠 + 批量派单 | 多工程账号进 `/dev` → 搜索筛选切换工程 → 切 `430×932` 视口展开/选工程自动收起 → 点 `批量派单` | 健康灯号与沙盒/队列徽标准确；`430px` 下选工程后列表自动折叠且 `scrollWidth <= innerWidth`；批量派单对话框正常派发 |
| **E2E-3** | 通道一多主题问答与隔天停止态自动唤醒续聊 | 在 `channel=ask` 新建合规命名主题 `"export-plan"`（校验非 ASCII 名被字段级拦截）→ 发首问拿回复 → 两步确认停止会话 → 再次直接发追问 | 历史轨迹完整保留；停止态无需点启动直接发出追问，会话自动经 `resume` 唤醒返回续聊回复 |
| **E2E-4** | 「按当前讨论新建沙盒施工」零弹窗转化 | 在上述命名主题 `"export-plan"` 点 `按当前讨论新建沙盒施工` → 核对自动预填 `task: "export-plan"` 与指令摘要 → 点 `立即开沙盒施工` | 全程 0 原生弹窗；请求携带 `sourceSessionId`；URL 自动切至 `channel=build&sandbox=<id>`，工位卡带 `"源自讨论：export-plan"` 回跳标签并开始执行 |
| **E2E-5** | 通道二四阶段流转与受阻行内解阻 | 一句话快派入队（`排队中` `task.status="queued"`）→ 派发开沙盒（`沙盒施工中`）→ 代理发 `blocked` + 结构化 `asks` 回执使队列入 `waiting`（`受阻待确认`）→ 卡内点选 `asks` 候选项或填答复发送 | 同一任务不重复渲染两张卡；卡内行内回话并自动调 `resume` 后工位恢复施工，最终推进至 `完工待合入` |
| **E2E-6** | 单工位同屏四件套闭环（预览 + 6 键回执 + 步骤抽屉 + 两步合入/发布/废弃） | 在完工工位核对 `PreviewPanel` 与 6 键回执卡 → 展开默认折叠的「执行步骤流」抽屉（验 `打断`/`停止` 与工具配对卡）→ 两步确认 `合入` → 两步确认 `发布` / `废弃` | 折叠态零轨迹 SSE，展开后呈现相对路径工具配对卡且无黑框/无服务器绝对路径；6 键回执齐全；两步确认完成 CAS 合入与预检发布 |
| **E2E-7** | `/settings` OpenHands 助手登记探活与 `/sessions/$projectId` 回归 | 管理员在 `/settings` 选 `OpenHands` 免命令保存并点 `试一下`；访问 `/sessions/<id>` 点 `在工作台打开`；全跑 `sessions*.spec.ts` 与 `queue.spec.ts` | 探活回 `{ ok: true }` 常显延迟；`/sessions/<id>` 深链精确落入 `/dev` 对应会话；存量会话与队列 E2E 100% 回归全绿 |
