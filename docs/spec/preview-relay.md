# 规格：服务端预览中继（`modules/preview-relay`）

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-07 |
| 状态 | 定稿候选，待审查（随 Phase 2A 切片 D2 立项，供 D2-BE 与 D2-FE 实现及独立审查依据） |
| 对应 | 变更 [`docs/changes/2026-12-07-dev-workbench/design-d2-preview-relay.md`](../changes/2026-12-07-dev-workbench/design-d2-preview-relay.md)；旧本机端路由 `C006`、`C007`、`C016`、`C017`、`C020`、`C022`、`C023`（`docs/parity/answers.json` `preview-relay` 已裁决进内核）与原反代/WS 桥能力（`docs/parity/workers.md`）；待办 `B-010`、`B-013`；对接[工程](projects.md)、[AI 会话](ai-sessions.md)、[发布](release.md)与[生产认证](prod-auth.md)（`PA-24`） |
| 读者 | 实现代理照它做，审查代理照它验 |

## 它管什么

管「在本机端与桌面壳退役（任务书 D-2）后，由服务端按工程按需拉起开发版或沙盒快照实例，并通过平台同源安全反向代理向有权限的开发者提供 HTTP 与 WebSocket 预览入口」这一完整领域，落地为独立模块 `modules/preview-relay`：

1. **受控预览实例生命周期（7 条 OpenAPI `user` 路由）**：看得见工程的开发者可查询全部/单工程预览状态（`C020`）、启动开发分支或活跃沙盒只读快照预览（`C006`、`C022`）、更新代码并重启（`C023`）、停止预览（`C007`）、核对运行中提交是否落后于目标分支头（`C016`）以及异步尾读预览运行日志（`C017`）。
2. **回环端口池与进程树监管**：从平台配置的回环端口段（默认 `19100..19299`）安全分配并锁定 `127.0.0.1` 端口，在独立运行目录中以 `git archive` 只读抽码（不触碰裸仓、不修改或 `stash` 任何沙盒工作树），以白名单最小环境变量与隔离数据根目录（`NEXUS_DATA_ROOT`）执行可选构建与启动，探活就绪后开放代理；支持单工程单飞互斥、全局并发上限、空闲超时自动回收、启动对账与优雅关停整树收进程。
3. **同源 HTTP 与 WebSocket 安全反向代理（`/preview/{slug}/*`）**：每次 HTTP 请求与 WebSocket 升级握手强制验证平台会话 Cookie、工程可见性与同源来源（防 CSRF 与跨站 WebSocket 劫持 CSWSH）；上游严格锁定模块登记表中的 `127.0.0.1:<port>`（彻底防 SSRF）；入站剥离平台会话 Cookie 防止预览应用窃取登录态，出站改写 `Set-Cookie` 与 `Location`、加安全响应头、强制覆写身份头（`X-Nexus-User`、`X-Nexus-Role`、`X-Nexus-Preview`、`X-Forwarded-Prefix`）。
4. **部署面严格隔离（`NEXUS_FACE_MODE`）**：仅在 `all` 与 `dev` 模式挂载预览路由、`/preview/*` 代理、WS 升级处理器与空闲清扫定时器；在纯生产面隔离模式 `prod`（`PA-24`）下完全不挂载，所有控制面与代理请求一律回 404 / 拒绝升级。

**明确不管**：

- 将生产数据强制同步至开发/预览目录（`R034` 在 `docs/parity/answers.json` 已裁决归第一条客户线定制包 `m`，内核只提供隔离的本机预览数据根目录 `NEXUS_DATA_ROOT`）。
- 一次启动或停止全部工程预览（`C009`、`C010` 已判退役）、自动轮询复活预览（原 `workers.md` `_auto_preview_tick` 随本机端退役）及本机端 HTML 横幅注入脚本（`nexus-banner.js` 退役，改由工作台 UI 展示版本落后与重启按钮）。
- 容器级或操作系统级多租户沙箱隔离（`B-017` 另立专题；本片严格守住环境变量白名单、会话 Cookie 剥离、回环端口池锁定与同源鉴权）。
- DSH 第三方交互层代理（`R046–R048` 保持延后）。

## 术语

| 词 | 意思 |
|---|---|
| 预览实例（PreviewInstance） | 一个工程在服务端托管的唯一预览运行记录（每工程至多 1 条），状态取 `stopped`、`starting`、`running`、`stopping`、`failed` 五者之一 |
| 预览阶段（PreviewPhase） | 实例在生命周期中的细粒度阶段：`idle`、`extracting`、`building`、`booting`、`healthy`、`stopping` |
| 预览目标（Target） | 预览抽取代码的只读来源：`branch`（工程默认分支 `main` 的最新提交）或 `sandbox`（某活跃沙盒的当前分支提交） |
| 预览声明 | 随代码提交存储在仓库根目录的 `nexus.preview.json`（优先）或回落复用既有 `nexus.deploy.json`，定义 `start`、`build?`、`healthPath?`、`readyTimeoutSeconds?` |
| 版本落后（`stale`） | 当 `runningCommit !== ""` 且 `latestCommit !== ""` 且两者不等时为 `true`，提示开发者已有新提交尚未更新到运行中的预览实例 |
| 同源中继入口（`entryPath`） | 运行态实例对外开放的相对入口路径 `/preview/<slug>/`（非运行态为空串 `""`）；响应永不暴露内部回环端口或主机绝对路径 |
| 单飞互斥（Single-Flight） | 同一工程同时只允许一次状态迁移（启动/重启/停止），并发发起第二次立即回 `409 preview_relay_in_flight` |
| 空闲超时（Idle Timeout） | 预览实例自上次收到已鉴权 HTTP 请求或 WebSocket 活动起超过阈值（缺省 30 分钟）后，由后台清扫定时器自动停止并释放端口与进程 |

下文的「任务书」指 [`docs/charter.md`](../charter.md)；`C`、`R`、`B` 编号见 [`docs/parity/routes.csv`](../parity/routes.csv) 与 [`docs/parity/backlog.md`](../parity/backlog.md)；`P`、`A`、`RL`、`PA`、`DW` 编号对应既有常青规格。

## 要求

验收覆盖四类测试：**单元测试**（纯函数：预览声明校验、端口池挑选、路径与头清洗、Cookie 剥离与 `Location` 重写、日志脱敏与事件校验，不碰数据库与真实进程）、**集成测试**（进程内数据库 PGlite + 真路由 + 真实/桩回环 HTTP/WS 子进程，注入时钟与定时器）、**契约测试**（读生成的 OpenAPI 3.1 文档）、**端到端测试**（Playwright 真浏览器在 `/dev` 与工程详情页完成启停、打开同源 `/preview/<slug>/`、版本核对、日志查看与更新重启）。

### 形状定义

- `PreviewInstance` 恰好十九个键（严格对象，**绝不含 `port`、`pid` 或服务器路径**）：
  `{ "projectId": UUID, "slug": 字符串, "status": PreviewStatus, "phase": PreviewPhase, "targetKind": "branch" | "sandbox", "sandboxId": UUID | null, "targetRef": 字符串, "runningCommit": 字符串, "latestCommit": 字符串, "stale": 布尔, "entryPath": 字符串, "startedById": UUID | null, "startedAt": ISO时间 | null, "stoppedAt": ISO时间 | null, "lastActiveAt": ISO时间 | null, "idleExpiresAt": ISO时间 | null, "failureReason": 字符串, "stopReason": PreviewStopReason, "updatedAt": ISO时间 | null }`。
- `PreviewVersionCheck` 恰好五个键（严格对象）：
  `{ "targetRef": 字符串, "runningCommit": 字符串, "latestCommit": 字符串, "stale": 布尔, "checkedAt": ISO时间 }`。
- `PreviewLogTail` 恰好四个键（严格对象）：
  `{ "text": 字符串, "totalBytes": 整数, "truncated": 布尔, "updatedAt": ISO时间 | null }`。

### 路由与总则

| 路由 | 访问级别 | 鉴权方式 | 对应旧路由 | 入参 | 成功回应 |
|---|---|---|---|---|---|
| `GET /api/v1/previews` | `user` | 会话 Cookie | 工作台总览读 | 无 | 200 `{ "previews": PreviewInstance[] }`（仅可见工程） |
| `GET /api/v1/projects/{projectId}/preview` | `user` | 会话 Cookie | `C020` | 路径 `projectId` | 200 `{ "preview": PreviewInstance }` |
| `POST /api/v1/projects/{projectId}/preview/start` | `user` | 会话 Cookie | `C006`、`C022` | 路径 `projectId` + 严格体 `{ "sandboxId"?: UUID }` | 202 `{ "preview": PreviewInstance }`（新起管线）；同目标已运行回 200 |
| `POST /api/v1/projects/{projectId}/preview/stop` | `user` | 会话 Cookie | `C007` | 路径 `projectId`（无体） | 200 `{ "preview": PreviewInstance }` |
| `POST /api/v1/projects/{projectId}/preview/restart` | `user` | 会话 Cookie | `C023` | 路径 `projectId` + 严格体 `{ "sandboxId"?: UUID }` | 202 `{ "preview": PreviewInstance }` |
| `POST /api/v1/projects/{projectId}/preview/version-check` | `user` | 会话 Cookie | `C016` | 路径 `projectId`（无体） | 200 `{ "preview": PreviewInstance, "version": PreviewVersionCheck }` |
| `GET /api/v1/projects/{projectId}/preview/log` | `user` | 会话 Cookie | `C017` | 路径 `projectId` + 查询 `{ "tailBytes"?: 1..65536 }` | 200 `{ "log": PreviewLogTail }` |
| `ALL /preview/{slug}`、`/preview/{slug}/*` 及 `WS UPGRADE /preview/{slug}/*` | *(非 OpenAPI 代理面，同 `/git/*`)* | 会话 Cookie + 可见性 + 同源校验 | 原 `proxy.py` / `_ws_bridge` | 任意 HTTP/SSE/WS | 同源透传；`/preview/{slug}`（无尾斜杠）回 `302 /preview/{slug}/` |

模块专属错误码（统一形状 `{ error: { code, message, requestId, details? } }`，其余复用 `invalid_request`、`auth_required`、`csrf_origin_mismatch`、`not_found`、`internal_error`）：

| 错误码 | 状态码 | 什么时候 |
|---|---|---|
| `preview_relay_in_flight` | 409 | 同一工程的预览正处于 `starting` 或 `stopping` 迁移途中（单飞互斥） |
| `preview_relay_capacity_reached` | 409 | 全平台活跃预览实例数已达 `PREVIEW_MAX_INSTANCES` 上限 |
| `preview_relay_sandbox_closed` | 409 | 请求预览的沙盒已合入或已废弃，无法启动 |
| `preview_relay_declaration_missing` | 422 | 目标提交中既无 `nexus.preview.json` 也无 `nexus.deploy.json` |
| `preview_relay_declaration_invalid` | 422 | 预览/部署声明 JSON 语法错误、含未知键或字段违反校验规则 |
| `preview_relay_payload_too_large` | 413 | `/preview/{slug}/*` 代理请求体超过 `PREVIEW_MAX_BODY_MIB` 上限 |
| `preview_relay_upstream_failed` | 502 | 无法连上本机预览进程或上游意外断连 |
| `preview_relay_not_running` | 503 | `/preview/{slug}/*` 代理请求到达时预览实例未处于 `running` 态 |
| `preview_relay_port_exhausted` | 503 | 配置的回环端口段内暂时无可用端口 |
| `preview_relay_upstream_timeout` | 504 | 等待本机预览进程响应头超时 |

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| PR-01 七条 OpenAPI 路由与唯一安全方案 | 系统应声明上表 7 条 OpenAPI 路由，访问级别均为 `user`，全部标注 `x-auth: "user"` 并挂 `cookieSession`；全 OpenAPI 文档 `securitySchemes` 仍仅含 `cookieSession` 一项；`/preview/*` 代理面不进 OpenAPI（同 `/git/*`）。不得改动 `projects`、`sessions`、`queue`、`deploy` 既有路由声明。 | [ADR 0002](../adr/0002-模块解剖与契约管线.md)；`C006`、`C007`、`C016`、`C017`、`C020`、`C022`、`C023` | 契约测试——断言 7 条路由 `operationId`、`x-auth=user`、`security=[{ cookieSession: [] }]`、全文档仅 `cookieSession`、既有契约测试零回归 |
| PR-02 严格入参校验与旧路径不保留 | 全部控制面路由路径参数 `projectId` 与请求体 `sandboxId` 必须为严格 UUID，`start`/`restart` 请求体采用严格对象（未知键如 `port`/`host`/`command`/`env`/`url` 一律 400 `invalid_request`）；`tailBytes` 须为 `1..65536` 整数（缺省 `8192`）。请求打到旧本机端路径（`/api/projects/{slug}/start`、`/dev-preview/start`、`/sync-restart`、`/version-check`、`/log`、`/status`）一律回 404 `not_found`。 | [ADR 0002](../adr/0002-模块解剖与契约管线.md) 决定 5；`C006`–`C023` | 契约测试（`additionalProperties: false`）+ 集成测试——注入未知键、非法 UUID、越界 `tailBytes` 均回 400；旧路径全部回 404 |
| PR-03 工程可见性统一 404 与零回环例外 | 全部 7 条控制面路由与 `/preview/{slug}/*`（HTTP 与 WS）均强制验证会话 Cookie，绝不对回环地址或任何转发头（`X-Forwarded-For`、`X-Real-IP`、`X-Nexus-User`、`X-Nexus-Role`）免鉴权或升权；当调用者不可见目标工程或工程不存在时一律回完全一致的 404 `not_found`（WS 握手回 `404 Not Found` 并断开），禁止借错误文案或状态码探测工程存在性。 | `B-013`、`P-11`、`GA-13` | 集成测试——未登录回 401；乙访问甲的工程全部 7 条路由与 `/preview/<甲slug>/`（HTTP + WS）均回 404 且响应与不存在工程逐字一致；伪造回环头与身份头均被拒绝 |
| PR-04 零内部端口、进程号与服务器路径外泄 | 所有控制面 JSON 响应、错误体、`EventLog` 载荷以及 `/preview/*` 的错误/重定向响应中，均不得出现内部监听端口号、`pid`、`PROJECTS_ROOT`、`DATA_DIR`、`PREVIEW_ROOT` 等服务器绝对路径或原始子进程错误堆栈；底层诊断信息仅连同 `requestId` 记入服务端结构化日志；日志尾读输出中对上述配置根路径做脱敏替换。 | `B-010`、`P-05`、`Q-06`、`RL-06`；任务书 §11 条款 6、7 | 契约测试——扫描响应 Schema 不含 `port`/`pid`/`path`/`root`/`command`/`env` 键；集成测试——使用哨兵根路径跑通启动/失败/日志/代理全流程，断言响应体、事件表均零命中 |

### 声明解析、起停管线与单飞监管

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| PR-05 预览声明解析与 `nexus.deploy.json` 回落 | 启动或重启预览时，系统应从目标提交（只读 `git show <commit>:<file>`）优先读取 `nexus.preview.json`；若该文件不存在，自动回落读取 `nexus.deploy.json`（沿用 `RL-26` 声明）。两者皆不存在回 422 `preview_relay_declaration_missing`；存在但 JSON 畸形、含表外键、命令为空白/含控制字符或换行、或 `healthPath` 不合规回 422 `preview_relay_declaration_invalid`，不落状态、不起进程。 | `C022`、`RL-26`；`B-020`（绝不向工程仓提交配置） | 单元测试（声明表驱动：`preview.json` 优先、回落 `deploy.json`、缺键/多键/控制字符/换行拦截）+ 集成测试——无声明工程回 422 且表与事件无新增 |
| PR-06 开发分支与活跃沙盒只读快照启动 | 当调 `POST .../preview/start` 未传 `sandboxId` 时，系统以工程默认分支 `main` 最新提交为目标；当传入 `sandboxId` 时，经只读 `sandboxSnapshot` 校验该沙盒属于本工程（跨工程回 404 `not_found`）且未合入未废弃（已关闭回 409 `preview_relay_sandbox_closed`），以其沙盒分支当前提交为目标。抽码一律走只读 `git archive` 解包至 `PREVIEW_ROOT/<projectId>/runs/<runId>/`（不含 `.git`），绝不修改裸仓或沙盒工作树，绝不执行隐式 `git stash`。 | `C006`、`C022`；消除 `C023` 静默 stash 与分支分叉旧债 | 集成测试——默认分支启动与活跃沙盒启动均成功；传他工程 `sandboxId` 回 404；传已合入/已废弃 `sandboxId` 回 409；验证抽码目录无 `.git` 且原沙盒工作树未改动 |
| PR-07 异步非阻塞起停管线与幂等语义 | 启动（`start`）与更新重启（`restart`）在完成前置校验（可见性、单飞、容量、声明、端口预留）并落库 `status="starting"`、发 `preview-relay.instance.starting` 后，应立即回 `202 { preview }`（落库段 p95 ≤ 200 ms），随后在进程内监管器异步执行「抽码 → 可选构建 → 拉起子进程 → 每 500 ms 健康探活（至多 `readyTimeoutSeconds`，缺省 90 秒）」。若实例已处于 `running` 且目标（`targetKind`/`sandboxId`）与提交均一致，重复调 `start` 应幂等回 `200 { preview }` 而不重启。 | 任务书 §10.3、铁律 10；`C006`、`C022` | 集成测试——`start` 立回 202，后台完成后 `GET .../preview` 变 `running` 且 `entryPath="/preview/<slug>/"`；同目标再调 `start` 回 200 且进程未重启；健康超时或早退翻 `failed` 并发 `preview-relay.instance.failed` |
| PR-08 单工程单飞与全局并发上限 | 同一工程处于 `starting` 或 `stopping` 期间，任何并发 `start` 或 `restart` 均回 `409 preview_relay_in_flight`；若当前处于 `running` 而 `start` 切换了不同目标（如切到另一沙盒）回 `409 preview_relay_in_flight` 并提示先停止或调 `restart`。当全平台处于 `starting` 或 `running` 态的预览实例总数已达 `PREVIEW_MAX_INSTANCES`（缺省 8）时，为新工程启动预览回 `409 preview_relay_capacity_reached`。 | 任务书 §11 条款 5；防单机内存与端口耗尽 | 集成测试——模拟构建挂起期间并发第二次 `start` 回 409 `preview_relay_in_flight`；设上限 2 后第 3 个工程 `start` 回 409 `preview_relay_capacity_reached`，停掉 1 个后恢复 202 |
| PR-09 回环端口池分配与数据库唯一锁定 | 监管器仅从 `[PREVIEW_PORT_MIN, PREVIEW_PORT_MAX]`（缺省 `19100..19299`）挑选未在内存预留且本机 `127.0.0.1` 探测可绑定的端口，并在 `preview_instances.port` 借助部分唯一索引 `WHERE port IS NOT NULL` 落库锁定；端口全部被占时回 `503 preview_relay_port_exhausted` 且不留半截记录；实例停止或失败后立即释放端口并置 `port = null`。 | 任务书 §11 条款 5；`C006` | 单元测试（端口池挑选与跳过已占端口）+ 集成测试——2 端口小池并发启 2 工程互不撞口，第 3 工程回 503；停 1 个后端口可复分配 |
| PR-10 白名单进程环境与整树终止 | 预览子进程（含构建与服务）一律使用最小 OS 环境变量白名单（`PATH`/`PATHEXT`/`HOME`/`USERPROFILE`/`TEMP`/`TMP`/`TMPDIR`/`SYSTEMROOT`/`COMSPEC`/`NODE_ENV=development`）加平台约定的 5 项预览变量（`PORT`、`HOST=127.0.0.1`、`NEXUS_PREVIEW_PORT`、`NEXUS_PREVIEW_BASE_PATH=/preview/<slug>`、`NEXUS_DATA_ROOT=<previewRoot>/<projectId>/data`），绝不透传平台 `process.env`（如 `DATABASE_URL`、OIDC/安检密钥），亦绝不在平台代码里写死任何工程专名环境变量。停止、超时、失败与关停必须整树终止子进程（POSIX `detached: true` + 进程组信号 `SIGTERM` → 5 秒宽限 → `SIGKILL`；Windows `taskkill /PID <pid> /T /F`），并持续消费 `stdout`/`stderr` 防管道写满死锁。 | `C006`（消除工程专名环境变量债）；`A-26`、`B-017`；`AGENTS.md` 跨平台连树收教训 | 集成测试——以哨兵环境变量 `DATABASE_URL`/`NEXUS_SECRET_TEST` 启动预览桩进程，断言子进程环境中零泄露且收到 `PORT`/`HOST`/`NEXUS_PREVIEW_BASE_PATH`/`NEXUS_DATA_ROOT`；验证带孙进程的桩在 `stop` 后整树退出无残留 |
| PR-11 停止、更新重启、版本核对与异步尾读日志 | 1. `POST .../preview/stop`（`C007`）：已停止时幂等回 200；运行或启动中时置 `stopping` 并终止进程树与活跃 WS 连接，更新为 `stopped`（`stopReason="manual"`）并发 `preview-relay.instance.stopped`，回 200；<br>2. `POST .../preview/restart`（`C023`）：若当前在跑则先优雅停旧进程，再重读目标分支/沙盒最新提交、重新抽码构建并拉起，立回 202；<br>3. `POST .../preview/version-check`（`C016`）：只读执行一次 `git log -1` 更新 `latestCommit` 与 `stale`，回 200 `{ preview, version }`；<br>4. `GET .../preview/log`（`C017`）：以异步文件 IO 读当前工程旋转日志文件末尾 `tailBytes` 字节（默认 8192，上限 65536），对平台根路径做脱敏后回 200 `{ log }`，无日志时回空串不报错。 | `C007`、`C016`、`C017`、`C023`；铁律 10 | 集成测试——推新提交后调 `version-check` 返回 `stale: true` 与新旧提交号；调 `restart` 后 `runningCommit` 追平新提交且 `stale: false`；`log` 返回截断标记与末尾字节且无路径泄露；`stop` 后再调 `stop` 幂等 200 |

### 同源 HTTP 与 WebSocket 反向代理安全护栏

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| PR-12 `/preview/{slug}/*` HTTP 流式反代与防 SSRF | 当已鉴权且对工程可见的请求访问 `/preview/{slug}` 时，返回 `302 Location: /preview/{slug}/`；访问 `/preview/{slug}/*` 时，系统严格校验 `slug` 格式、拒绝含 `..` 路径穿越、`\u0000`、CR/LF 或 `//` 协议相对路径的请求（回 400）；确认实例 `status === "running"`（否则回 `503 preview_relay_not_running`）且登记端口位于 `[portMin, portMax]` 内后，剥离 `/preview/{slug}` 前缀转发至 `http://127.0.0.1:<port><subpath><query>`；流式透传请求体与响应体（支持 SSE 与二进制下载），超 `PREVIEW_MAX_BODY_MIB`（缺省 20 MiB）回 `413 preview_relay_payload_too_large`，上游连接失败回 502、响应头超时回 504。绝不接受任何来自请求头或查询串的目标主机或端口参数。 | 原 `proxy.py`；防 SSRF；铁律 10 | 单元测试（路径规范化与穿越/SSRF 拒绝表驱动）+ 集成测试——经 `/preview/<slug>/hello?x=1` 拿到上游响应；停机时回 503；超限请求体回 413；`..` 与 `//evil.example` 回 400 |
| PR-13 会话 Cookie 剥离、出站头消毒与身份头覆写 | 在向本机预览上游转发 HTTP 与 WebSocket 握手请求前，系统必须：<br>1. 从入站 `Cookie` 头中彻底剥离平台 `SESSION_COOKIE`（其余应用自有 cookie 保留）；<br>2. 删除客户端伪造的 `X-Nexus-User`、`X-Nexus-Role`、`X-Nexus-Preview`、`X-Forwarded-Prefix`，并由服务端强行覆写为当前认证用户的 `username`、`isAdmin ? "admin" : "user"`、`"1"`、`"/preview/<slug>"`；<br>3. 对预览上游返回的响应：丢弃任何试图设置 `SESSION_COOKIE` 的 `Set-Cookie` 头，将其余 `Set-Cookie` 的 `Path=` 重写限定至 `/preview/<slug>/`；将指向 `/` 或 `http://127.0.0.1:<port>/` 的 `Location` 重定向改写为 `/preview/<slug>/...`（不泄露回环端口）；附加 `X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`X-Frame-Options: SAMEORIGIN`。 | `B-013`、`PA-04`、`AP-11`；同源会话隔离防线 | 单元测试（Cookie 剥离、`Set-Cookie` 改写、`Location` 重写纯函数）+ 集成测试——回显桩断言收不到 `nexus_session` 且收到的 `X-Nexus-User`/`X-Nexus-Role` 等于真登录人（忽略伪造头）；上游发 `Set-Cookie: nexus_session=evil; Path=/` 被拦截、普通应用 Cookie 路径被改写为 `/preview/<slug>/`；`Location: /next` 被改写为 `/preview/<slug>/next` |
| PR-14 HTTP 写方法 CSRF 与 WebSocket 防 CSWSH | `/preview/{slug}/*` 上的非安全 HTTP 方法（`POST`、`PUT`、`PATCH`、`DELETE`）必须通过既有 `originAllowed` 同源校验，异源回 `403 csrf_origin_mismatch`。WebSocket 升级握手（`GET /preview/{slug}/*` + `Upgrade: websocket`）因依赖 Cookie 鉴权，必须存在合法 `Origin` 头且与 `PUBLIC_ORIGIN`（或请求 Host+Proto）完全同源，否则直接以 `HTTP/1.1 403 Forbidden` 拒绝并销毁连接（防跨站 WebSocket 劫持 CSWSH）。 | `I-36`、`I-37`；RFC 6455 CSWSH 防护 | 集成测试——异源 `POST /preview/<slug>/act` 回 403；缺失或异源 `Origin` 的 WS 升级回 403；同源且持有效 Cookie 的 WS 升级成功建立双向透明隧道，验证文本与二进制帧双向互通，且 `stop` 后活跃 WS 连接被立即断开 |

### 空闲清理、对账、关停、边界与审计事件

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| PR-15 活动续命与空闲超时自动回收 | 每次通过鉴权的 `/preview/{slug}/*` HTTP 请求或 WebSocket 数据帧应刷新该实例内存中的 `lastActiveAt`（节流每 60 秒批量回写库，避免代理热路径每次静态资源都写库）。后台清扫定时器（`@nexus/timers`，60 秒一拍且 `.unref()`）扫描所有 `running` 实例，空闲超过 `PREVIEW_IDLE_TIMEOUT_MINUTES`（缺省 30 分钟）即自动终止进程树、释放端口、置 `stopped`（`stopReason="idle_timeout"`）并发 `preview-relay.instance.stopped`。 | 任务书 §11 条款 5、15 | 集成测试（注入时钟与假定时器）——启动后拨表 29 分钟发一次 `/preview/<slug>/` 续命不被回收；再静置 31 分钟触发一拍自动停机、端口释放、事件发出 |
| PR-16 启动对账、优雅关停与工程删除清理 | 1. **启动对账（`reconcileAtBoot`）**：平台启动听端口前，将库中残留的 `starting`/`running`/`stopping` 行统一置为 `stopped`（`stopReason="platform_restart"`、`port=null`）并发 `preview-relay.instance.stopped`，异步清理 `PREVIEW_ROOT` 下孤儿临时运行目录，不自动复活旧进程；<br>2. **优雅关停（`shutdown`）**：平台关停时清除清扫定时器、断开全部活跃 WS 隧道、整树终止全部在跑预览子进程（总宽限 ≤ 5 秒）；<br>3. **工程删除级联**：`preview_instances.project_id` 建 `REFERENCES projects(id) ON DELETE CASCADE` 外键，不阻塞工程删除；工程删除后 `/preview/<slug>/*` 立即因 `bySlug` 为空回 404，清扫拍发现内存句柄对应库行消失即强杀残留进程并清理磁盘目录。 | `A-64`、`A-65`、`RL-51`、`AT-08`；任务书 §11 条款 15 | 集成测试——预置 `running` 行调用 `reconcileAtBoot` 后归 `stopped` 且端口清空；调用 `shutdownApp` 后全部子进程退出且定时器清零；预览运行中删工程不阻塞，随后代理 404 且清扫拍回收进程 |
| PR-17 四类审计事件与同事务纪律 | 全部事件经 `EventLog.emit` 发出，`source` 固定 `"preview-relay"`，`subject` 为 `projectId`，事件名全部通过 `packages/contracts/src/events.ts` 正则，payload 为严格 `z.strictObject`，绝不含 `port`、`pid`、路径或日志正文：<br>• `preview-relay.instance.starting`（与置 `starting` 同事务）：`{ projectId, slug, targetKind, sandboxId, targetRef, commit, actorId, cause }`（`cause`: `"start" \| "restart"`）；<br>• `preview-relay.instance.started`（与置 `running` 同事务）：`{ projectId, slug, targetKind, sandboxId, commit, durationMs, actorId }`；<br>• `preview-relay.instance.stopped`（与置 `stopped` 同事务）：`{ projectId, slug, reason, actorId? }`；<br>• `preview-relay.instance.failed`（与置 `failed` 同事务）：`{ projectId, slug, phase, reason, actorId? }`。 | [ADR 0002](../adr/0002-模块解剖与契约管线.md) 决定 6；`P-35`、`RL-53` | 单元测试（4 事件名通过 `eventName`、payload 严检拒多键）+ 集成测试——全生命周期断言事件类型、`subject`、`traceId` 与写库同事务回滚 |
| PR-18 `NEXUS_FACE_MODE` 边界与单向依赖 | 在 `NEXUS_FACE_MODE=prod` 模式下，组合根绝不挂载 `preview-relay` 的 7 条 OpenAPI 路由、`/preview/*` HTTP 代理、WS `upgrade` 处理器、启动对账与空闲清扫定时器，一切控制面与代理请求回 404 `not_found`。模块仅单向依赖 `@nexus/projects`、`@nexus/sessions`（仅出口）、`@nexus/event-log`、`@nexus/timers` 与基础包，单文件 ≤ 400 行、`service.ts` ≤ 300 行。 | `PA-24`、`AGENTS.md` 铁律 3、7、8；[ADR 0006](../adr/0006-模块之间的三种关系.md) | 集成测试（`prod` 模式下 7 条路由与 `/preview/<slug>/` 均 404，后台定时器数为 0）+ 架构闸 `pnpm run arch` 0 违规 |

### 边缘代理、开发代理与前端界面

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| PR-19 边缘 nginx 与 Vite 开发代理配置 | `apps/web/vite.config.ts` 应新增 `/preview` 代理转发至后端（`changeOrigin: false, ws: true`）；`infra/nginx/edge.conf.example` 应补充 `location /preview/` 模板块（`proxy_http_version 1.1`、透传 `Upgrade`/`Connection`、关闭 `proxy_buffering`/`proxy_cache`、`client_max_body_size 24m`、`proxy_read_timeout 3600s`），全程零真实主机名与内网 IP。 | `GA-01`、`GW-35`；任务书 §11 条款 4、7 | 静态核对模板与开发配置 + 端到端通过 Vite 同源代理访问 `/preview/<slug>/` 与 WS 互通 |
| PR-20 工作台与工程详情预览控制面板（ADR 0004） | 通过替换 `/dev` 的 `PreviewSlot`（并在 `/projects/$projectId` 工程详情页挂同款精简面板），在非 `prod` 部署面对看得见工程的开发者提供「开发预览」`Panel`（全部控件取自 `@nexus/ui-kit`、零硬编码值、零原生弹窗、768px 下自适应折行）：<br>1. 展示当前状态 `StatusBadge`、阶段、目标（默认分支 `main` 或下拉选择活跃沙盒）、运行提交与版本落后提示（「落后于最新提交」`StatusBadge tone="warn"`）及空闲回收倒计时/到期时间（`formatLocalTime`）；<br>2. 操作按钮：启动 / 打开预览（新标签打开同源 `/preview/<slug>/`，仅 `running` 时可用）/ 核对版本 / 更新重启 / 停止（`ConfirmButton` 两步确认，8 秒复原）/ 查看日志（打开 `Dialog` 以等宽字展示末尾日志并支持刷新）；<br>3. `starting`/`stopping` 期间自动 2 秒轮询，进入稳态（`running`/`stopped`/`failed`）后降为 15 秒或停止高频轮询；所有错误（含 422 缺少声明、409 容量满/单飞）在卡内以 `Notice tone="error"`（带 `requestId`）常显。 | [ADR 0004](../adr/0004-视觉语言.md)；`C006`–`C023`、`DW-16` | 端到端（Playwright，使用内置测试回环应用桩）——在 `/dev` 启动预览 → 轮询变运行中 → 打开 `/preview/<slug>/` 验真实内容与身份头 → 推新提交点「核对版本」见落后徽章 → 点「更新重启」追平 → 点「查看日志」见输出 → 两步确认「停止」；`430px` 窄屏零横向溢出 |

## 旧系统的做法与教训

提炼自 [`docs/parity/routes.csv`](../parity/routes.csv)（`C006`、`C007`、`C016`、`C017`、`C020`、`C022`、`C023`）与 [`docs/parity/workers.md`](../parity/workers.md)（`g-client`）：

- **本机端专名硬编码与跨机克隆债**：旧 `C006` 进程托管器写死了某单个工程专用环境变量名；旧 `C013`/`C022` 需要把仓库 SSH 克隆到每个开发者电脑并本地维护端口配置。新版在服务端从既有裸仓以 `git archive` 只读抽码、统一注入 5 项标准预览环境变量，零工程专名硬编码。（→ PR-06、PR-10）
- **更新重启误跟生产分支并静默 `git stash`**：旧 `C023` 同步重启仍快进合并生产分支并与开发分支分叉，且静默把未提交改动收进 `stash`。新版服务端预览始终以裸仓默认分支 `main` 或显式选中的沙盒分支只读快照启动，彻底消除工作区污染与分叉。（→ PR-06、PR-11）
- **公网反代泄露平台会话或开放通配 CORS**：旧本机端对 `/api/` 全开通配 CORS 且零鉴权（`workers.md` g-client）；若直接同源反代不剥离 Cookie，任意预览中的实验代码都能读到开发者平台会话。新版强制同源鉴权、剥离 `SESSION_COOKIE`、隔离 `Set-Cookie` 路径、防 SSRF 与防 CSWSH。（→ PR-12、PR-13、PR-14）
- **服务端残留 404 死按钮**：旧版服务端工作台仍挂着指向本机端的启动/停止/状态/日志按钮，点击全部 404。新版控制面与代理面同源一体、契约驱动生成 `@nexus/api-client`，按钮与路由一一对应。（→ PR-01、PR-20）

## 明确不做的

- 不保留旧本机端 `/api/projects/{slug}/start`、`/dev-preview/start`、`/sync-restart`、`/version-check`、`/log`、`/status` 路径。
- 不实现自动预览轮询复活（`_auto_preview_tick`）、批量启动/停止全部工程（`C009`/`C010`）或 HTML 横幅脚本注入（`nexus-banner.js`）。
- 不在内核中实现跨机 `sudo`/`ssh` 拉取生产数据（`R034` 归定制包 `m`）。
- 不允许预览子进程继承平台数据库连接串、OIDC 密钥、部署钥匙或安检凭据。
