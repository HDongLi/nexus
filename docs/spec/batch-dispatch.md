# 规格：多工程批量派单（`modules/batch-dispatch`）

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-07 |
| 状态 | 定稿候选，待审查（随 Phase 2A 切片 D3 立项，供 D3-BE 与 D3-FE 实现及独立审查依据） |
| 对应 | 变更 [`docs/changes/2026-12-07-dev-workbench/design-d3-batch-dispatch.md`](../changes/2026-12-07-dev-workbench/design-d3-batch-dispatch.md)；旧路由 `R003`（`POST /api/agents/broadcast`，`docs/parity/answers.json` 已裁决「进内核，做成通用的批量派单」）；待办 `B-010`、`B-013`；对接[任务队列规格](queue.md)（`Q-08`、`Q-09`、`Q-10`、`Q-11`、`Q-12`）、[开发者工作台规格](dev-workbench.md)（`DW-16`）与[生产认证规格](prod-auth.md)（`PA-24`） |
| 读者 | 实现代理照它做，审查代理照它验 |

## 它管什么

管「已登录开发者一次向多个自己看得见的工程各自下发同一条队列任务，并逐工程如实回报入队、判重、安检拦截、无权或单工程失败结果」这一通用批量派单能力，落地为独立零表轻量模块 `modules/batch-dispatch`，彻底取代旧系统 `R003` 平台广播：

1. **单条通用批量派单路由（`POST /api/v1/batch-dispatch`，`user` 级，`cookieSession`）**：接收严格校验的目标工程清单（`projectIds` 1..20 个不重复 UUID）、任务说明（复用队列 1..20,000 码点与 `\u0000` 守卫）、可选优先级（缺省 `low`，避免批量任务抢占手动单工程任务）与可选幂等判重键（复用队列 1..128 码点与 `\u0000` 守卫）。
2. **逐工程独立鉴权与独立 `enqueueInternal`**：按输入顺序逐一调用 `projects.service.canSee(caller, projectId)` 核验可见性，对可见工程独立调用 `queue.service.enqueueInternal({ projectId, text, priority, source: "batch-dispatch", dedupeKey, createdById: caller.id, traceId })`，跨工程不共享数据库事务；任一工程不可见、不存在、被安检拦截或偶发失败绝不回滚也不中断其余工程，全部逐项按原序回报结果。
3. **安检拦截与脱敏处理**：每次入队均经队列既有检查件（`Q-09`）；当提交内容导致全部目标工程均被安检拦截（且零新建、零判重、零其他错误）时，返回 `422 batch_dispatch_text_blocked`（带 `details.hits`），不落库任何任务并发 `batch-dispatch.batch.blocked`；若发生部分拦截（如针对特定工程的检查件规则）或部分脱敏，则在 `200` 逐项结果中如实标明每项的 `blocked`（带 `hits`）或 `inspection`（带脱敏命中统计）。
4. **`/dev` 工作台联动批量派单界面（ADR 0004）**：通过替换 `/dev` 页头的 `BatchDispatchSlot`，让开发者在工作台内一键打开多工程批量派单对话框（工程搜索与多选、上限计数、优先级默认低、可选判重键、≥2 工程两步确认防手滑、逐项结果清单与直达各工程队列链接）。

**明确不管**：

- 旧版 `R003` 的「直进 AI 会话 / `tmux send-keys` 广播模式」「经理知情消息」「`agent_cards` 标签筛选」与「仅管理员深藏入口」（违背任务书 §2.4「不把委派关系做进工具」，新版统一走队列与沙盒隔离）。
- 面向托管应用或外部脚本的无会话机器批量派单（托管应用单工程投递归 `modules/app-tasks`；本片仅面向已登录人会话，绝不按回环/私网 IP 免鉴权 `B-013`）。
- 新建数据库表存储批量派单副本或二次保存任务正文（唯一事实源是 `queue_tasks` 与 `event_log`，遵守任务书 P6 与零迁移冲突原则）。
- 跨工程批量取消、批量置顶、批量合入或批量发布。

## 术语

| 词 | 意思 |
|---|---|
| 批量派单（Batch Dispatch） | 一次提交将同一份任务说明独立入队至 1..20 个目标工程的编排操作，生成当次 `batchId`（UUID）用于审计与前端对账 |
| 单批上限（`BATCH_MAX_PROJECTS`） | 单次请求允许的目标工程数上限，缺省 `20`（允许构造调参 `tuning.maxProjects` 在测试中收窄） |
| 逐项结果（`BatchDispatchItem`） | 响应 `results` 数组中与输入 `projectIds` 同序 1:1 对应的单工程执行结论，其 `outcome` 取 `created`、`deduplicated`、`not_found`、`blocked`、`failed` 五者之一 |
| 紧凑任务回执（`BatchTaskSummary`） | 单项成功（`created` 或 `deduplicated`）时返回的 7 键摘要（不含重复的 20,000 码点 `text` 正文，避免 20 工程响应膨胀） |
| 幂等判重键（`dedupeKey`） | 随批量请求可选传入的 1..128 码点字符串，透传给每个目标工程的 `queue.enqueueInternal`，依靠 `queue_tasks` 的部分唯一索引 `(project_id, dedupe_key)` 实现按工程独立的跨重试幂等 |
| 来源标识（`source`） | 写入每条 `queue_tasks.source` 的固定模块名 `"batch-dispatch"`（符合队列 `SOURCE_PATTERN` 且非 `"api"`），触发人 `createdById` 记为当前登录用户 `caller.id` |

下文的「任务书」指 [`docs/charter.md`](../charter.md)；`R`、`B` 编号见 [`docs/parity/routes.csv`](../parity/routes.csv) 与 [`docs/parity/backlog.md`](../parity/backlog.md)；`Q`、`P`、`PA`、`DW` 编号对应既有常青规格。

## 要求

验收覆盖四类测试：**单元测试**（纯函数：Schema 校验、重复工程编号拦截、汇总计数、全拦截 vs 部分失败状态码推导、事件 payload 校验，不碰数据库）、**集成测试**（进程内数据库 PGlite 打真路由，含多工程可见性隔离、安检恒拦/部分拦/脱敏桩、单工程异常隔离与 `faceMode="prod"` 隔离）、**契约测试**（读生成的 OpenAPI 3.1 文档）、**端到端测试**（Playwright 真浏览器在 `/dev` 完成多工程勾选、两步确认派单、判重重试、安检拦截展示与跳转工程队列核验）。

### 形状定义

- `BatchTaskSummary` 恰好七个键（严格对象）：
  `{ "id": UUID, "projectId": UUID, "status": TaskStatus, "priority": Priority, "source": 字符串, "dedupeKey": 字符串, "createdAt": ISO时间 }`。
- `BatchDispatchSummary` 恰好六个键（严格对象，且 `created + deduplicated + blocked + notFound + failed === requested`）：
  `{ "requested": 整数, "created": 整数, "deduplicated": 整数, "blocked": 整数, "notFound": 整数, "failed": 整数 }`。
- `BatchDispatchItem`（判别联合 / 严格对象）：
  - `outcome: "created"`：`{ "projectId": UUID, "outcome": "created", "task": BatchTaskSummary, "inspection"?: { "hits": [{ "type": 字符串, "count": 整数 }] } }`
  - `outcome: "deduplicated"`：`{ "projectId": UUID, "outcome": "deduplicated", "task": BatchTaskSummary }`
  - `outcome: "not_found"`：`{ "projectId": UUID, "outcome": "not_found", "code": "not_found", "message": 字符串 }`
  - `outcome: "blocked"`：`{ "projectId": UUID, "outcome": "blocked", "code": "batch_dispatch_text_blocked", "message": 字符串, "hits": [{ "type": 字符串, "count": 整数 }] }`
  - `outcome: "failed"`：`{ "projectId": UUID, "outcome": "failed", "code": "invalid_request" | "internal_error", "message": 字符串 }`
- `BatchDispatchResponse` 恰好五个键（严格对象）：
  `{ "batchId": UUID, "priority": Priority, "dedupeKey": 字符串, "summary": BatchDispatchSummary, "results": BatchDispatchItem[] }`。

### 路由与总则

| 路由 | 访问级别 | 鉴权方式 | 请求体 | 成功回应 |
|---|---|---|---|---|
| `POST /api/v1/batch-dispatch` | `user` | 会话 Cookie | 严格对象 `{ "projectIds": UUID[], "text": 字符串, "priority"?: Priority, "dedupeKey"?: 字符串 }` | `200` `BatchDispatchResponse`（每工程逐项回报结果） |

模块专属错误码（统一形状 `{ error: { code, message, requestId, details? } }`，其余复用平台已有 `invalid_request`、`auth_required`、`csrf_origin_mismatch`、`not_found`、`internal_error`）：

| 错误码 | 状态码 | 什么时候 |
|---|---|---|
| `batch_dispatch_text_blocked` | 422 | 全部目标工程均被安检检查件拦截（`blocked === requested`，零任务入队），`details: { hits: Array<{ type, count }> }` |

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| BD-01 单条路由与唯一安全方案 | 系统应声明 `POST /api/v1/batch-dispatch`（`operationId: "createBatchDispatch"`），访问级别为 `user`，显式标注 `x-auth: "user"` 并挂 `cookieSession`；全 OpenAPI 文档 `securitySchemes` 维持唯一方案 `cookieSession`；不得改动 `modules/queue` 既有 7 条路由声明与响应形状。 | [ADR 0002](../adr/0002-模块解剖与契约管线.md)；`R003`；`Q-01` | 契约测试——断言 `x-auth=user`、`security=[{ cookieSession: [] }]`、全文档仅 `cookieSession`、`queue-contract.test.ts` 一字不改全绿 |
| BD-02 严格入参、去重与上限把关 | 当请求体缺键、含未知键（如 `source`/`createdById`/`status`/`mode`/`broadcastAll`/`session`）、`projectIds` 为空或超过上限（缺省 `20`）或含非 UUID 或含重复 UUID、`text` 含 `\u0000` 或去首尾空白后不在 `1..20,000` 码点内、`priority` 不在 `low\|normal\|high`、`dedupeKey` 含 `\u0000` 或不在 `1..128` 码点内时，系统应一律回 400 `invalid_request`，不调用队列、不写库、不发事件。 | [ADR 0002](../adr/0002-模块解剖与契约管线.md) 决定 5；`Q-02`、`Q-08`、`Q-12` | 单元测试（Schema 表驱动：空数组、21 个工程、重复 UUID、未知键、`\u0000`、超长正文与判重键）+ 集成测试——各非法体均回 400 且队列与事件零变动 |
| BD-03 旧路径不保留与零回环免鉴权 | 请求打到旧广播路径 `POST /api/agents/broadcast` 或未声明的 `/api/v1/batch-dispatch/*` 子路径与错误方法（如 `GET /api/v1/batch-dispatch`）一律回 404 `not_found`。未登录或携带伪造回环/身份头（`X-Forwarded-For: 127.0.0.1`、`X-Nexus-User`）一律回 401 `auth_required`；跨站 `Origin` 写请求由前置 `originGuard` 回 403 `csrf_origin_mismatch`。 | `R003`、`B-013`、`I-35`、`I-36` | 集成测试——旧路径与错误方法回 404；未登录与伪造回环头回 401；异源 `Origin` 回 403 |
| BD-04 零服务器路径与零多余正文回显 | 所有响应体（含 `200` 与全部错误体）及 `EventLog` 载荷中不得包含服务器绝对路径、原始数据库错误原文或任何凭据；`BatchTaskSummary` 严格仅含 7 键，不在 20 条结果中重复回显任务正文 `text`，亦绝不泄露调用者不可见工程的存在性。 | `B-010`、`Q-06`、`P-11` | 契约测试（扫描响应 Schema 无 `text`/`path`/`root`/`secret` 键）+ 集成测试（哨兵路径与异常桩验证零泄露） |

### 逐工程独立入队、部分失败、安检与幂等

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| BD-05 逐工程可见性校验（防存在性探测） | 处理 `projectIds` 时，系统应对每个 `projectId` 独立调用工程模块公开可见性判定（`projects.service.canSee(caller, projectId)`）：当某工程不存在或当前用户不可见时，该项记录 `{ projectId, outcome: "not_found", code: "not_found", message: "没有这个工程" }`（不存在与不可见响应逐字完全一致），绝不调用 `enqueueInternal`，且继续处理列表中其余工程。即使全部 `projectIds` 均不可见，亦回 `200` 且 `summary.notFound === requested`（不与路由不存在的 404 混淆）。 | `P-11`、`G-32`、`Q-05` | 集成测试——乙传入 `[乙可见工程, 甲私有工程, 不存在UUID]` 回 200：第 1 项 `created`，后 2 项均为 `not_found` 且字段逐字一致；全不可见时回 200 且队列零入队 |
| BD-06 独立调用 `enqueueInternal`、缺省低优先级与零共享事务 | 对每个通过可见性校验的工程，系统应独立调用 `queue.service.enqueueInternal({ projectId, text, priority: input.priority ?? "low", source: "batch-dispatch", dedupeKey, createdById: caller.id, traceId })`：优先级省略时默认 `low`（显式指定 `normal`/`high` 如实生效）；写入 `queue_tasks.source` 固定为 `"batch-dispatch"`、`createdById` 为当前登录人 UUID、`traceId` 为本次请求 ID；每个工程各自完成事务并立即唤醒队列派发器，绝不跨工程共享数据库事务。 | `Q-10`、`Q-11`（队列规格裁决 6）；`AGENTS.md` 铁律 7 | 集成测试——3 工程批量派单（省略 `priority`）后查 `queue_tasks`：3 条独立任务 `priority="low"`、`source="batch-dispatch"`、`createdById=caller.id`，各自触发 1 条 `queue.task.enqueued` 且共享同一 `traceId` |
| BD-07 部分失败逐项隔离回报 | 当列表中某一工程在 `enqueueInternal` 时返回 `invalid` 或抛出未预期异常（如单工程故障桩），系统应捕获该项异常并记结构化错误日志（含 `requestId` 与 `projectId`），在 `results` 对应位置记录 `{ projectId, outcome: "failed", code, message }`（人话，无底层堆栈），并**继续执行后续工程**，已成功入队的工程绝不回滚，最终返回 `200` 与精确计数 `summary` 及按输入顺序排列的 `results`。 | `R003`；任务书 §11 条款 2、3 | 集成测试——注入队列桩令第 2 个工程抛错：第 1 与第 3 个工程照常入队（`created: 2`），第 2 项回报 `outcome: "failed", code: "internal_error"`，日志记录含同 `requestId` |
| BD-08 安检拦截与脱敏分流处理 | 每工程经 `enqueueInternal` 自动走队列既有检查件（`Q-09`）：<br>1. **全量拦截**：若全部目标工程均被安检判为 `blocked`（`blocked === requested` 且零新建、零判重、零 `not_found`、零 `failed`），系统应返回 `422 batch_dispatch_text_blocked`（`details: { hits }`），任务零落库，发出 `batch-dispatch.batch.blocked`；<br>2. **部分拦截**：若仅部分工程被判 `blocked`（例如混合 `not_found` 或按工程差异规则），系统应返回 `200`，被拦截项回报 `{ projectId, outcome: "blocked", code: "batch_dispatch_text_blocked", message, hits }`，其余工程照常完成；<br>3. **脱敏放行**：若检查件对内容执行脱敏，库中落脱敏版，该项回报 `outcome: "created"` 并附 `inspection: { hits }`。 | `R003`、`Q-09` | 集成测试——恒拦桩对 2 可见工程回 422 且任务数不变；仅拦工程 B 的差异桩回 200（A `created`、B `blocked` 带 `hits`）；脱敏桩落库脱敏版且 200 对应项带 `inspection.hits` |
| BD-09 按工程独立的幂等判重键 | 当请求携带 `dedupeKey` 时，系统将该键原样透传给每个目标工程的 `enqueueInternal`：某工程若尚无同键在途任务（`queued`/`running`/`waiting`）则新建回报 `outcome: "created"`；若已存在同键在途任务则复用既有记录回报 `outcome: "deduplicated"`（不新建任务、不发新的 `queue.task.enqueued`）。因 `queue_tasks` 唯一索引按 `(project_id, dedupe_key)` 建，不同工程互不冲突；重发同一批请求实现端到端幂等重试（已入队项转 `deduplicated`，此前失败/遗漏项补成 `created`）。不带 `dedupeKey` 时每次调用均新建任务。 | `Q-12`；防网络重试重复派单 | 集成测试——带 `dedupeKey="chore-01"` 对 2 工程派单：首次 2 项均 `created`；重发相同请求（增补第 3 工程）返回前 2 项 `deduplicated`（`task.id` 不变）、第 3 项 `created`；取消第 1 工程任务后再发则第 1 项重新 `created` |

### 审计事件、部署面边界与模块自治

所有事件经 `EventLog.emit` 发出，`source` 固定 `"batch-dispatch"`，`subject` 为 `batchId`，事件名通过 `packages/contracts/src/events.ts` 正则，payload 为严格 `z.strictObject`，携带 `traceId`（`x-request-id`）：

| 事件名 | 触发时机 | `subject` | `payload` 严格键集 |
|---|---|---|---|
| `batch-dispatch.batch.submitted` | 批量派单返回 `200`（无论全成功、全判重或部分失败） | `batchId` | `batchId`、`actorId`、`priority`、`dedupeKey`、`requestedCount`、`createdCount`、`deduplicatedCount`、`blockedCount`、`notFoundCount`、`failedCount`、`inspectionRedacted` |
| `batch-dispatch.batch.blocked` | 批量派单触发全量安检拦截返回 `422` | `batchId` | `batchId`、`actorId`、`priority`、`requestedCount`、`hits` |

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| BD-10 两类批量审计事件与零正文原则 | 每次批量派单完成（200）或全量拦截（422）必须发出对应事件，与单工程 `queue.task.enqueued` 共享同一 `traceId`；若批量审计写入偶发失败，仅记 `log.error` 不推翻已对各工程落库的 200 结果。事件 payload 严禁含 `text` 正文、服务器路径或凭据。 | [ADR 0002](../adr/0002-模块解剖与契约管线.md) 决定 6；`AT-17`、`Q-53` | 单元测试（2 事件名通过 `eventName`、payload 严检拒多键）+ 集成测试——验证 `batch.submitted` 与各 `queue.task.enqueued` 共享 `traceId`、`batch.blocked` 命中时发出且不含 `text` |
| BD-11 `NEXUS_FACE_MODE` 边界与模块自治 | 在 `all` 与 `dev` 模式下挂载 `POST /api/v1/batch-dispatch` 并直通本地 `queue.service.enqueueInternal`；在纯生产隔离模式 `prod`（`PA-24`）下完全不挂载，访问回 404 `not_found`。本模块零数据库表、零后台定时器、零新增环境变量、零改动 `modules/queue` 与 `modules/projects`；单向依赖 `@nexus/queue`、`@nexus/event-log`、`@nexus/{http-kit,contracts}`，单文件 ≤ 400 行、`service.ts` ≤ 300 行。 | `PA-24`、`AGENTS.md` 铁律 3、7、8 | 集成测试（`prod` 模式回 404）+ 架构闸 `pnpm run arch` 0 违规 + 行数核验 |

### `/dev` 联动批量派单界面（ADR 0004）

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| BD-12 `/dev` 页头入口与工程多选（ADR 0004） | 通过替换 `/dev` 的 `BatchDispatchSlot`，在非 `prod` 模式下的 `/dev` 页头渲染「批量派单」按钮（所有可见至少 1 个工程的已登录用户可见）；点击打开 `@nexus/ui-kit` `Dialog`（Esc 与内建关闭钮可关，窄屏 `<768px` 全宽自适应滚动，零原生弹窗）：<br>1. 工程多选区复用 `["projects", "list"]` 缓存，提供按显示名/短名搜索、「选中前 20 个可见」「清空」按钮与实时计数（`已选 N / 20`，达上限时禁用其余未勾选项并温和提示）；若当前工作台已选中工程，打开时默认预选该工程；<br>2. 表单区含 `TextArea`（1..20,000 码点校验）、`SelectInput` 优先级（默认 `low`「低」，附提示避免抢占手动单工程任务）、可折叠 `TextInput` 判重键（1..128 码点）。 | [ADR 0004](../adr/0004-视觉语言.md)；`R003`、`DW-16` | 单元测试（纯函数多选上限、表单校验、请求体组装）+ 端到端——在 `/dev` 打开批量派单对话框，预选当前工程、搜索并加选第 2 个工程、核对计数与默认优先级「低」 |
| BD-13 两步防手滑、逐项结果回报与队列缓存联动 | 当勾选工程数 ≥ 2 时，提交动作必须使用 `@nexus/ui-kit` `ConfirmButton` 两步确认（如「派发到 N 个工程」→「确认派发到 N 个工程」，8 秒自动复原），仅选 1 个工程时单步提交。提交后：<br>1. 若返回 `422 batch_dispatch_text_blocked`：对话框内 `Notice tone="error"` 常显安检命中明细（复用 `inspectionHitsLine`）与 `requestId`，保留草稿供修改；<br>2. 若返回 `200`：顶部以 `Notice`（全成功 `tone="success"`，含部分失败/拦截/判重 `tone="info"`）汇总计数，下方 `ItemList` 逐工程渲染工程名、`StatusBadge`（`已入队` `ok`、`已判重` `neutral`、`安检拦截` `fail`、`无权或不存在` `fail`、`入队失败` `fail`）、脱敏计数与直达 `/projects/$projectId/queue` 链接；<br>3. 对所有 `created`/`deduplicated` 的工程主动 `invalidateQueries(["queue", "tasks", projectId])`，关闭对话框后 `/dev` 聚焦区立即可见新任务。 | `Q-57`、`Q-58`；任务书 §11 条款 2 | 端到端（Playwright）——对 2 工程执行两步确认批量派单，验证逐项「已入队」与直达队列页可见 `source="batch-dispatch"` 任务；带同一 `dedupeKey` 再次派单验证「已判重」；粘贴模拟密钥触发安检拦截常显 422 提示；`430px` 窄屏无横向溢出 |

## 旧系统的做法与教训

提炼自 [`docs/parity/routes.csv`](../parity/routes.csv)（`R003`）与 [`docs/spec/queue.md`](queue.md)（`Q-09`、`Q-10`、`Q-11`）：

- **广播直灌 tmux 与经理知情委派耦合**：旧 `R003` 支持绕过队列直接用 `tmux send-keys` 往各工程会话敲字并顺带给内置经理会话发知情消息，既违反「不把委派关系做进工具」（任务书 §2.4），也绕开了沙盒隔离与队列排程。新版彻底收敛为**纯队列批量派单**，每工程独立走 `queue.enqueueInternal`。（→ BD-06）
- **入口仅管理员可见且深藏在组织页**：`docs/parity/routes.csv` `R003` 注明 `BUGS.md:984` 曾记录用户找不到广播功能入口。新版放宽为任意已登录开发者面向自己可见的工程均可用，入口直接放在 `/dev` 开发者工作台页头，并辅以 ≥2 工程两步确认防手滑。（→ BD-05、BD-12、BD-13）
- **无上限、无幂等与全有或全无隐忧**：旧广播没有单批工程上限与幂等判重键，网络超时重发易制造满屏重复任务。新版限定单批上限 20、透传每工程独立 `dedupeKey` 并逐项回报部分失败。（→ BD-02、BD-07、BD-09）

## 明确不做的

- 不保留旧路径 `POST /api/agents/broadcast`、直进 AI 会话模式、经理知情通知与 `agent_cards` 标签过滤。
- 不建新数据库表复制任务正文或批量历史（任务队列 `queue_tasks` 与 `event_log` 为唯一事实源）。
- 不允许任何未登录或回环地址免鉴权调用批量派单。
- 不在批量派单中引入跨工程分布式事务或失败自动补偿取消。
