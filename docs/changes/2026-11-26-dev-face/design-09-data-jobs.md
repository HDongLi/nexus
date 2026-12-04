# 设计：数据工单——两族路由、暂存与工人、和工程的两头契约

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-03 |
| 状态 | 定稿（2026-12-03 编排者裁决：九题全按推荐；规格四处勘误已落）。实现照它做，改动走新的变更；文末「待裁点」「编排者裁决」两节留作记录 |
| 对应的规格 | [规格：数据工单](../../spec/data-jobs.md)（81 条，DJ-01 到 DJ-81，2026-12-03 定稿）。本稿随带规格的三处带日期勘误和发布规格的一处（文末「对规格的勘误」） |
| 读者 | 后端实现代理（T-0089）、页面实现代理（T-0090）、审查代理；给各工程写接入说明的人只看规格的「外部契约（兼容）」一节，不看本文 |
| 跟着 | [proposal.md](proposal.md)、[设计 05](design-05-queue.md)（派发器、一拍只读库）、[设计 06a](design-06a-servers.md)、[设计 06b](design-06b-deploy.md)（执行器、预检、登记表、启动对账）、[设计 07](design-07-git-access.md)（两族路由、边缘模板、大体积流式）、[设计 08](design-08-project-deletion.md)（记录比工程活得久）、[ADR 0006](../../adr/0006-模块之间的三种关系.md)、[ADR 0007](../../adr/0007-新建工程的耗时与预算例外.md) |

行为以规格为准。规格把这一片定成**新模块 `data-jobs`**：自己收件、自己排队、自己派工，调各工程自己的导入、导出接口；对外的契约有两头——工程调平台的九条旧路径（兼容面）和平台调工程的两个请求。规格没写到、实现要拿主意的地方，本文定下并说为什么。文里所有地址都是占位符。

## 目标与非目标

**目标**：照规格把这一片落成可以并行实现的两张卡——契约（两族路由）、两张表一条迁移、六个事件、状态机、工人、暂存盘、对账、清扫、对发布模块和工程模块的只读出口、边缘模板的两段、工程下的「数据」页。

**非目标**（规格「明确不做的」之外，本设计再加三条）：不替各工程实现身份中继（工程怎么知道自己页面前的这个人是谁，归环境的部署件，本稿只在边缘模板里留位）；不做暂存盘上「没有行的目录」的孤儿清扫（「遗留」）；不给整包收件设上限（规格明确不做限流和配额，边缘模板跟着不设）。

## 术语

规格术语表里的词照用。本稿新用四个：

| 词 | 意思 |
|---|---|
| 交接目录 | 服务器上 `<交接目录>`：应用根目录下 `<工程编号>/data-jobs/<工单编号>/`，一条工单一个。导入的文件、导出的成品落在这一层；请求体文件落在它下面平台自己的子目录 `.nexus/` 里（2026-12-03 勘误，见「暂存盘的布局」后的说明） |
| 请求体文件 | 平台调工程前写好、传到交接目录的那份 JSON（`request.json`）：调工程脚本从它读请求体，业务参数不上服务器的进程列表 |
| 派工器 | 规格里的「工人」在代码里的样子：队列模块那个按需醒来的定时器（`createDispatcher`）加一张在途调用的登记表 |
| 序号 | 工单表上全平台递增的整数 `seq`：兼容面上的 `job`、清单的次序、派工的先后都用它 |

## 模块边界

```
浏览器 ──会话 cookie──▶ 访问闸 ──▶ /api/v1/…（页面一族）──▶ data-jobs 模块 ──┬──▶ data_jobs / data_job_sessions + 事件（同事务）
工程的网页 ──平台的会话 cookie──▶ 访问闸 + 来源校验 ──▶ /api/datajobs…（兼容面，一层翻译）┘  ├──▶ 暂存盘 <暂存根>（jobs/、sessions/）
                                                                     ├──▶ 派工器：定时器 unref、登记、关停清；在途调用登记表（不留线程）
                                                                     ├──▶ deploy 出口：deployedTargetOf（只读）──▶ servers 出口：connectionOf / factsOf / executor
                                                                     │        └─▶ 执行器 run / upload / download ──▶ <服务器> 上的交接目录和回环上的工程数据接口
                                                                     └──▶ projects 出口：canSee、bySlug、list（只读）
发布预检 ──组合根接线──▶ data-jobs.service.runningCount(projectId)（只读，只数在跑的）
平台启动：…→ 服务器 → 发布对账 → 数据工单对账（在跑的回排队、收件中的置失败）→ 清扫一轮并约下一轮 → 叫醒一拍 → 听端口
平台关停：Git 端点 → 发布 → 数据工单（清定时器、中止在途的调用，至多等 2 秒，不改状态）→ 服务器 → 队列 → 会话 → 关库
```

- **依赖只有一个方向**：`data-jobs` 依赖 `projects`、`servers`、`deploy` 的出口和基础包；这四个模块对 `data-jobs` 零 import；对身份、队列、会话模块零 import。表的引用方向和它一致（两张表都不建指向别模块表的外键，「表」一节）。`pnpm run arch` 要过。
- **对工程模块**：看不看得见只问 `canSee`（G-32，组合根接线，同队列、发布）；兼容面的 `app` 是短名，要多问一句「这个短名是哪个工程」——工程模块出口只增一个只读方法（下表）。
- **对发布模块**：零 import 之外的两件事。① 派工前要由发布绑定知道工程的数据接口在哪——发布模块出口只增一个只读查询（下表），本模块不读绑定表。② 预检的在途检查：发布模块预检时问本模块一句只读查询，**形状由发布模块定、组合根接线**（同 P-40 问队列的做法；反过来 import 就成环）。原因码 `data_job_in_flight` 是发布模块的码。
- **对服务器模块**：和发布模块同样的四样——`connectionOf`、`factsOf`、`executor`，外加本片要它加的一个 `download`（只增）。
- **对事件日志**：写库和发事件同一个事务（DJ-62）；发出去之前先过 `events.ts` 的形状，多一个键当场抛（DJ-61 靠这道闸）。这道闸是接着的这件事有用例钉着（2026-12-04 同步，审查 D-05）：一条单元用例拿上下文的 `emit` 发一个多键的 payload、断言它拒绝；事件集成里对着真的库和事件日志、经测试探针 `emitThroughGate` 按装模块时的同一段接线再走一遍。
- **对队列模块**：本模块的派工器和队列的是同一件东西（按需醒来的定时器、异常隔离加日志限流）。它们现在住在 `modules/queue`，本片把它们**原样搬进 `@nexus/timers`**，队列改从包里拿（裁决 2）。

| 对谁 | 要什么 | 形状 | 只增还是有改 |
|---|---|---|---|
| 工程模块 `projects` | 短名换工程 | `service.bySlug(slug: string): Promise<{ id: string } \| undefined>`——只读库，不判可见性（可见性另问 `canSee`）；包一行现成的 `repo.findBySlug` | 只增 |
| 工程模块 `projects` | 可见工程的全集（兼容面不指定工程时先滤后截） | 现成的 `service.list(caller)`：回调用者看得见的工程记录 | 不动 |
| 发布模块 `deploy` | 这个工程最近一次发成的启用中的绑定 | `service.deployedTargetOf(projectId: string): Promise<{ bindingId: string; serverId: string; port: number } \| undefined>`——`WHERE project_id = $1 AND enabled AND deployed_commit <> '' ORDER BY deployed_at DESC LIMIT 1`，端口取那一版记在绑定上的部署声明；只读库、不跑 git、不调执行器 | 只增 |
| 发布模块 `deploy` | 预检多问一句在跑的数据工单 | `DeployDeps.runningDataJobs?: (projectId: string) => Promise<number>`；预检的原因码多一个 `data_job_in_flight`，发起回 409 同一个码（规格 RL-35、RL-38） | 有改（预检和发起各加一句，已有的原因码次序不变） |
| 服务器模块 `servers` | 把服务器上的一个文件取回平台 | `Executor.download(target, remotePath, localPath, options): Promise<void>`——真实实现是同一条连接上的 `cat`，标准输出经管道落进本地文件（二进制安全，不整份进内存）；假执行器记一笔并可落真目录 | 只增 |
| `@nexus/timers` | 派工器和异常隔离 | `createDispatcher`、`createLogThrottle`、`guarded` 从队列模块搬来（裁决 2） | 搬家，行为不变 |
| 应用层 `apps/api` | 挂兼容面、接线、配置、关停顺序 | 下面「文件怎么分」 | 有改 |

组合根的接线在 `apps/api/src/data-jobs-module.ts`（`deploy-module.ts` 的先例；`compose.ts` 已贴着 400 行，只往里加十来行）：

```ts
createDataJobsModule({
  db, eventLog,
  canSeeProject: (caller, projectId) => projects.service.canSee(caller, projectId),
  bySlug: (slug) => projects.service.bySlug(slug),
  visibleProjects: (caller) => projects.service.list(caller),
  deployedTarget: (projectId) => deploy.service.deployedTargetOf(projectId),
  servers: { connectionOf: servers.service.connectionOf, factsOf: servers.service.factsOf },
  executor, stagingRoot, timers, log, now, tuning?,
});
```

`data-jobs` 排在发布模块之后建（要用它的出口）；发布模块预检要的 `runningDataJobs` 是一个稍后才装好的闭包（同 `onMerged` 的接法）。`ComposeInput` 加 `dataJobs?: DataJobsOptions`（测试缝：`repo`、`executor`、`timers`、`tuning`、`stagingRoot`），`Composed` 加 `dataJobs`。

### 文件怎么分

每个文件 ≤400 行、`service.ts` ≤300 行（铁律 8）。SQL 只在 `repo.ts`、`repo-sessions.ts`（闸认 `repo-*.ts`）和 `schema.ts`；`schema.ts` 不依赖本模块别的文件。`routes.ts`、`compat-routes.ts` 只依赖 `http-kit` 和 `zod`（铁律 5）。

| 文件 | 一句话职责 |
|---|---|
| `modules/data-jobs/index.ts` | 唯一出口：装配、两族路由的绑定、结果翻话、导出契约、码、事件、表、调参的缺省 |
| `routes.ts`、`schemas.ts` | 页面一族的五条声明（纯数据）；`DataJob` 十五键、查询串、路径参数 |
| `compat-routes.ts`、`compat-schemas.ts` | 兼容面九条的声明（纯数据）；清单条目十键、`progress`、几条请求体和查询串 |
| `codes.ts`、`events.ts`、`sentences.ts` | 八个失败码；六个事件与 payload 形状；原因那句人话、工程回应到 `cause` 的归族、兼容面状态码的翻法（纯函数） |
| `schema.ts`、`repo.ts`、`repo-sessions.ts` | 两张表；工单的 SQL（领单、收场、取消、重试、清单、计数、清扫）；分片会话的 SQL |
| `shared.ts` | 依赖的形状、上下文（`emit`）、`Caller`、`DataJobsTuning` 与缺省 |
| `service.ts` | 门面，只做分派 |
| `jobs.ts` | 清单、读一条、取消、重试、给预检的计数 |
| `receive.ts`、`sessions.ts` | 整包收件（开单、流式落盘、进度、收齐、收不全）；分片会话五个动作和会话内的一次一片 |
| `staging.ts`、`http-files.ts` | 暂存盘布局、原子改名、删除、文件名净化；`Range` 解析、`Content-Disposition`、流式回（纯函数加一件流） |
| `download.ts` | 取件的用例：先 `stat` 定状态码，再一块一块回 |
| `compat.ts` | 兼容面这一层翻译：`app` 换工程、整数编号换行、行翻成清单条目、状态码对照 |
| `dispatch.ts`、`call.ts`、`remote.ts` | 领单的事务、在途登记表、一条工单的步骤；调工程那一段（请求体文件、传文件、调、读结果）；四支脚本的常量和交接路径（纯数据） |
| `sweeper.ts`、`reconcile.ts` | 每 60 分钟一轮的清扫和它的定时器；启动对账 |
| `testing/project-server.ts` | 最小参考工程（按契约认两个请求头、读 `staged_path`、写 `out_path`），可按预设演回应；记下每次调用。写成品前不替平台建目录（契约说目录平台已经建好；2026-12-03 勘误，审查 D-03） |
| `testing/fake-handoff.ts` | 假的交接执行器：套在服务器模块假执行器外面，认得出本模块四支脚本和两个传文件命令，交接目录落真目录，「调」那一步真的向参考工程发 HTTP。传文件时父目录不在就失败，不替平台建目录（和真的 `cat > 路径` 一样；2026-12-03 勘误，审查 D-03——原先两头都替平台建了，备目录那一步改坏了没人知道） |
| `testing/shape-gate.ts` | 形状闸的探针（只给集成测试）：按装模块时的同一段接线在调用者给的事务里发一条事件，不合形状的在写之前抛（2026-12-04 增，审查 D-05） |
| `*.test.ts` | 文件名净化、`Range`、`Content-Disposition`、清单条目的翻法、脚本常量的静态断言、事件形状、缺省值（都不碰数据库） |

| `apps/api`、别的模块 | 改什么 |
|---|---|
| `apps/api/src/data-jobs-module.ts`（新）、`compose.ts`、`main.ts`、`shutdown.ts`、`config.ts` | 接线与测试缝；启动顺序加「对账、清扫、叫醒」三句；关停顺序加一句；配置项 `DATA_JOBS_ROOT` |
| `apps/api/src/app.ts`、`contract-sources.ts` | 三道闸多挂 `/api/datajobs`、`/api/datajobs/*`；契约来源加两行 |
| `apps/api/src/testing/data-jobs-stage.ts`、`data-jobs-*.integration.test.ts`、`data-jobs-contract.test.ts`、`data-jobs-probe.integration.test.ts`、`edge-nginx.test.ts`、`deploy-preflight.integration.test.ts`、`servers-executor.integration.test.ts` | 集成现场、十来个集成文件、契约测试、真脚本的探测测试、模板测试、预检和执行器各加的用例 |
| `modules/deploy/{preflight,release,schemas,codes,shared,service,index,repo}.ts`、`module.md` | 预检和发起各加一句、原因码和失败码各加一个、只读查询 `deployedTargetOf` |
| `modules/projects/{service,index}.ts`、`module.md` | `bySlug` |
| `modules/servers/{executor,ssh-executor}.ts`、`testing/fake-executor.ts`、`module.md` | `download` |
| `packages/timers/src/*`、`modules/queue/{dispatcher,index,throttle}.ts` | 派工器和异常隔离搬家（裁决 2） |
| `apps/web` | 「数据」页、一行工单、失败翻译、工程详情的入口、端到端（T-0090） |
| `infra/nginx/edge.conf.example`、`README.md` | 边缘模板两段；配置一项、给各工程的接入说明一节 |

## 契约

两族路由共用同一份用例；**兼容面只是一层翻译**（`compat.ts`）：它把旧路径、旧参数、旧形状翻成用例的入参，把结果翻回旧的成功体和旧的状态码。页面一族照仓里的约定走。

### 页面一族（规格「路由与总则」的五条）

声明在 `routes.ts`，路径都在 `/api/v1` 下（Grep 过，`data-jobs` 这个段还没人用）。字段名 ASCII，和既有路由风格一致。

| 方法与路径 | operationId | 访问级别 | 请求 | 成功 | 声明的失败 |
|---|---|---|---|---|---|
| `GET /api/v1/projects/{projectId}/data-jobs` | `listDataJobs` | user | 查询串 `limit`?（0 到 200 的整数，缺省 50，管的是已收场那一段的条数） | 200 `{ dataJobs: DataJob[] }`：在途的全部在前（排队按序号、其后在跑的），其后已收场的 `limit` 条、新的在前 | 400、401、404、500 |
| `GET /api/v1/data-jobs/{dataJobId}` | `getDataJob` | user | 路径参数 `dataJobId`（编号） | 200 `{ dataJob: DataJob }` | 400、401、404、500 |
| `GET /api/v1/data-jobs/{dataJobId}/download` | `downloadDataJob` | user | 可带 `Range` | 200 或 206，`application/octet-stream` 流；头见「取件」 | 400、401、404、409、410、416、500 |
| `POST /api/v1/data-jobs/{dataJobId}/cancel` | `cancelDataJob` | user | 无 | 200 `{ dataJob: DataJob }` | 400、401、403、404、409、500 |
| `POST /api/v1/data-jobs/{dataJobId}/retry` | `retryDataJob` | user | 无 | 200 `{ dataJob: DataJob }` | 400、401、403、404、409、500 |

- **`DataJob` 恰好十五个键**，严格对象（规格「几样形状」）：`id`、`projectId`、`kind`、`filename`、`status`、`size`、`declaredBytes`、`reason`、`params`、`createdById`、`attempt`、`createdAt`、`startedAt`、`finishedAt`、`serverName`。没有的时间（`startedAt`、`finishedAt`）是 **`null`**（同队列的 `Task`；规格那段对 `params`、`createdById` 也写的是 `null`，「空」读作 null）；没有的串（`reason`、`serverName`）是空串；`createdById` 没有是 `null`。时间是带时区的 ISO 8601。
- **`limit` 给 0** 回在途的全部、已收场的零条（DJ-24 的「在途的全部在前」不因 `limit` 变化）。查询串是严格对象，多一个键 400（DJ-02）。
- 两条 POST 改状态，过来源校验（I-35），403 是 `csrf_origin_mismatch`。
- **四个失败码是页面一族独有的**（`codes.ts`）：`data_jobs_not_cancellable`、`data_jobs_not_retryable`、`data_jobs_staging_gone`（都 409）、`data_jobs_not_ready`（409）、`data_jobs_artifact_gone`（410）；取件的 `Range` 越界是 `data_jobs_range_not_satisfiable`（416）。找不到和看不见是已有的 `not_found`（404，两句话逐字相同）；形状不合是 `invalid_request`（400）；没登录 `auth_required`（401）。`message` 文案不固定。

### 兼容面九条（规格「外部契约（兼容）」甲的表，一字不差）

声明在 `compat-routes.ts`，都挂在 `/api/datajobs` 下（没有 `/v1`），访问级别都是 user，鉴权只有会话 cookie（DJ-67）。路径模板里的参数名照旧契约写（`{job}`、`{id}` 不改成编号的叫法）；操作名加 `compat` 前缀，免得和页面一族撞名。

| # | 方法与路径 | operationId | 查询参数 | 请求头 | 请求体 | 成功 | 状态码 |
|---|---|---|---|---|---|---|---|
| 1 | `POST /api/datajobs` | `compatCreateDataJob` | `app`（工程短名）、`filename`?（没给用 `upload.bin`，DJ-13） | 平台的会话 cookie | 文件的原始字节，不是表单 | 200 `{ ok: true, job: <序号>, size: <字节数> }` | 200、400、401、403、404、500 |
| 2 | `GET /api/datajobs` | `compatListDataJobs` | `app`?、`limit`?（缺省 100） | 同上 | 无 | 200 `{ jobs: [ { id, ts, app, filename, kind, size, status, progress, error, note } ] }`，新的在前 | 200、400、401、403、404 |
| 3 | `POST /api/datajobs/export` | `compatEnqueueExport` | `app`（工程短名）、`filename`?（没给用 `export.zip`，DJ-26） | 同上 | 可以没有；有就是一个 JSON 对象（业务参数，至多 16 KiB） | 200 `{ ok: true, job: <序号> }` | 200、400、401、403、404、500 |
| 4 | `GET /api/datajobs/{job}/download` | `compatDownloadDataJob` | — | 同上；可以带 `Range` | 无 | 200 或 206，文件流 | 200、206、400、401、403、404、410、416 |
| 5 | `POST /api/datajobs/chunk/begin` | `compatBeginChunkSession` | `app`（工程短名）、`filename`?（没给用 `upload.bin`）、`size`?（总字节数，省略或 0 是收口时不核） | 同上 | 无 | 200 `{ ok: true, sid: "<会话编号>", offset: 0 }` | 200、400、401、403、404 |
| 6 | `GET /api/datajobs/chunk` | `compatProbeChunkSession` | `sid` | 同上 | 无 | 200 `{ ok: true, size: <已收字节数> }` | 200、400、401、403、404 |
| 7 | `POST /api/datajobs/chunk` | `compatAppendChunk` | `sid`、`offset`（这一片的起点，非负整数） | 同上 | 这一片的原始字节 | 200 `{ ok: true, size: <累计字节数> }` | 200、400、401、403、404、409、413 |
| 8 | `POST /api/datajobs/chunk/finish` | `compatFinishChunkSession` | `sid`、`size`?（省略用开会话时申报的） | 同上 | 无 | 200 `{ ok: true, job: <序号>, size: <字节数> }` | 200、400、401、403、404 |
| 9 | `POST /api/datajobs/chunk/abort` | `compatAbortChunkSession` | `sid` | 同上 | 无 | 200 `{ ok: true }` | 200、401、403、404 |

必给与否照旧契约的读法：`app`、`sid` 没给、给了换不到的，都是 404（「工程没登记」「会话不存在」），不另立 400——各工程的网页是按状态码分支的（DJ-65）；`offset` 没给或不是非负整数是 400；两个 `filename` 都可以省，省了用各自的缺省名（净化后是空的也是它，DJ-13）。

- 清单条目十个键的含义照规格：`id` 等于序号；`ts` 是 `YYYY-MM-DD HH:MM:SS`，取平台进程的本地时间（裁决 6；接入说明里写一句「这是平台所在机器的本地时间」）；`kind` 是 `ingest`、`export`；`status` 五值（收件中算 `queued`）；`progress` 是 `{ phase, done, total }`，`phase` 六值；`error`、`note` 是人话，没有是空串。多出来的键可以有，少的、改名的不行（DJ-64）。
- **状态码照旧契约**（DJ-65），失败体一律是平台的统一形状 `{ error: { code, message, requestId } }`。机器认的码这样给：

| 状态码 | 什么时候 | `code` |
|---|---|---|
| 400 | 收件中断（DJ-11）；追加时流中断；收口尺寸不符或会话里没有数据（DJ-18）；业务参数不是 JSON 对象或超过 16 KiB（DJ-28）；查询串里 `limit` 不是整数、`size`/`offset` 缺了或不是非负整数；取件时这条没有成品（DJ-29） | `invalid_request`；最后一行是 `data_jobs_not_ready` |
| 401 | 没带 cookie、会话失效；只带 `Authorization`（I-21） | `auth_required` |
| 403 | 调用者看不见这个工程（DJ-58）；写方法带了别的来源的 `Origin`（I-35） | `auth_forbidden`；`csrf_origin_mismatch` |
| 404 | `app` 没给或工程没登记（短名换不到）；`sid` 没给、会话不存在、已收口、已清扫（一句文案）；取件时 `job` 没有这一条或不是整数 | `not_found` |
| 409 | 追加时盘上字节数和 `offset` 不等（DJ-15） | `data_jobs_chunk_offset_mismatch` |
| 410 | 取件时成品已被清扫（DJ-33） | `data_jobs_artifact_gone` |
| 413 | 一片超过上限（DJ-16） | `data_jobs_chunk_too_large` |
| 416 | 取件的 `Range` 越界（DJ-31） | `data_jobs_range_not_satisfiable` |

- **八个码都在 `codes.ts`**：页面一族独有五个，两族共用三个（`data_jobs_artifact_gone`、`data_jobs_range_not_satisfiable`、`data_jobs_not_ready`——它在兼容面上是 400）。起名照 `http-kit` 那套 `<模块>_<事>`（同 `queue_not_retryable`、`deploy_binding_disabled`）。平台通用的五个不在这张表里。
- **翻译层怎么翻**（`compat.ts`，全是纯函数，表驱动的单元测试钉住）：

| 旧契约里的 | 翻成 |
|---|---|
| `app` | `bySlug` 换不到 → 404「工程没登记」；换到了再问 `canSee`，看不见 → 403 `auth_forbidden`（规格 DJ-58「照旧」） |
| `job`、`{job}` | 序号换行；换不到 404 |
| 工单的 `status` | `receiving` → `queued`，其余同名 |
| `progress.phase` | 导入：收件中 `receiving`、排队 `queued`、在跑 `ingesting`、完成 `done`；导出：排队、在跑、失败都是 `exporting`，完成 `ready`；导入失败或已取消的：没派出去过（`startedAt` 空）是 `queued`，派过是 `ingesting` |
| `progress.done`、`total` | 导入是已收和申报；导出只在完成时有数（都是成品大小），否则都是 0 |
| `error`、`note` | `reason` 非空且状态是失败进 `error`；其余带原因的场合（已取消、重新排队）进 `note`；都是平台写的人话 |
| `ts` | 工单的 `createdAt` 按平台进程的本地时间（裁决 6）拼成 `YYYY-MM-DD HH:MM:SS` |

- **三道闸多挂一段**：`apps/api/src/app.ts` 里来源校验、访问闸、请求体检查现在只挂 `/api/v1/*`；这一片给 `/api/datajobs` 和 `/api/datajobs/*` 各挂一遍（和 `/git`、`/git/*` 同一个写法）。兼容面的访问级别照 `route("user", …)` 声明，访问闸查表查得到；没声明的路径照旧 404（DJ-03、DJ-59）。
- **整包收件的请求体是字节流**：声明里写成 `application/octet-stream`（生成器只认 zod 的 schema，给一个字符串 schema 就是文档里的二进制），处理函数读 `c.req.raw.body` 一块一块落盘（「收件」）；请求体检查那一道对它不看（只看声明了 JSON 的路由）。导出入队的请求体声明成可省的 JSON 对象（`z.record(z.string(), z.unknown())`），没带 `Content-Type` 的空请求照过。
- **兼容面进不进接口文档：进**，单独一个标签 `data-jobs-compat`（页面一族是 `data-jobs`），`contract-sources.ts` 加两行。理由三条：① 访问级别、鉴权方式写进文档才有东西可钉——DJ-63 的 `x-auth` 都是 user、DJ-67 的「只认 cookie」靠 GA-08 那条「全文档没有第二种鉴权方式」的契约测试顺带盖住；② `app.test.ts` 里「每个操作都标了访问级别」那条盯着它们；③ 一条生成管线、一份产物，不为九条另起一份文档。代价是页面用的生成客户端里多九条页面永远不调的操作——铁律 2 管的是不手写路径，多几条没人调的函数不碍事；DJ-03 的契约测试另外钉住「以 `/api/datajobs` 开头的恰是九条」。
- **OpenAPI 产物**：`pnpm contracts` 重生成 `packages/api-client/openapi.json` 和 `packages/api-client/src/schema.d.ts`，和代码一起提交（T-0089）。`app.test.ts` 里「文档和代码一致」那条会盯着重生成。
- **契约测试怎么钉住兼容面**（形状冻结，不随页面演进）：`apps/api/src/data-jobs-contract.test.ts` 读生成的文档——九条操作逐条对上面那张表的方法、路径、查询参数名和必给与否、`x-auth`、`security`；清单条目恰好十个键、`status` 五值、`phase` 六值；十四条路由的请求体和响应里没有名字含 `path`、`staging`、`dir` 的字段（DJ-05）。成功体逐键对类型、失败体逐状态码对表（DJ-64、DJ-65、DJ-74）是 `data-jobs-contract-roundtrip.integration.test.ts`：拿最小参考工程对拍（「验证」）。页面一族以后怎么改都动不到这九条的测试；要改兼容面，先改规格那一节。

## 表

迁移一条：`0018_data_jobs.sql`（现有迁移到 `0017`；合入时以当时下一个空位为准），由 `drizzle-kit generate --name data_jobs` 从 `schema.ts` 生成，连同快照和日志。集成测试里真跑过表才算数（`migrate:check` 只重放 SQL）。

| 表 | 列 | 键与约束 |
|---|---|---|
| `data_jobs` | `id`（uuid）、`seq`（bigserial）、`project_id`（uuid）、`kind`（text）、`filename`（text）、`status`（text）、`size`（bigint，缺省 0）、`declared_bytes`（bigint，缺省 0）、`reason`（text，缺省空串）、`params`（jsonb，可空）、`created_by_id`（uuid，可空）、`last_actor_id`（uuid，可空：最近一次取消或重试的人）、`attempt`（integer，缺省 1）、`server_id`（uuid，可空）、`server_name`（text，缺省空串）、`created_at`、`started_at`（可空）、`finished_at`（可空） | 主键 `id`。检查约束：`kind` 两值、`status` 六值、`attempt ≥ 1`。`seq` 唯一。索引 `(status, seq)`（领单和计数）、`(project_id, seq)`（页面清单）。**没有外键**（下面） |
| `data_job_sessions` | `id`（text，32 位十六进制）、`project_id`（uuid）、`filename`（text）、`declared_bytes`（bigint，缺省 0）、`created_by_id`（uuid，可空）、`created_at`、`last_active_at` | 主键 `id`。索引 `(last_active_at)`（过期清扫）。**没有外键** |

```sql
CREATE TABLE data_jobs (
  id uuid PRIMARY KEY, seq bigserial NOT NULL UNIQUE, project_id uuid NOT NULL,
  kind text NOT NULL, filename text NOT NULL, status text NOT NULL,
  size bigint NOT NULL DEFAULT 0, declared_bytes bigint NOT NULL DEFAULT 0,
  reason text NOT NULL DEFAULT '', params jsonb, created_by_id uuid, last_actor_id uuid,
  attempt integer NOT NULL DEFAULT 1, server_id uuid, server_name text NOT NULL DEFAULT '',
  created_at timestamp with time zone NOT NULL, started_at timestamp with time zone, finished_at timestamp with time zone,
  CONSTRAINT data_jobs_kind_check CHECK (kind IN ('ingest', 'export')),
  CONSTRAINT data_jobs_status_check CHECK (status IN ('receiving', 'queued', 'running', 'done', 'failed', 'canceled')));
CREATE INDEX data_jobs_status_seq_idx ON data_jobs (status, seq);
CREATE INDEX data_jobs_project_seq_idx ON data_jobs (project_id, seq);
```

- **`seq` 一列管三件事**：兼容面上的整数编号（DJ-66，全平台递增）、派工的先后（DJ-45「按入队先后」）、清扫时「最近 500 条」的次序。队列模块给 `enqueue_seq` 补过一次号（迁移 0017），就是因为表的物理次序靠不住；这里一开始就用序列。重试不改序号：它还是最早入队的那条，排在前面。
- **两张表都不建外键**（规格 DJ-76 的勘误，见文末）：`project_id` 只存编号——工单的记录按 RL-59 现在的口径比工程活得久（T-0078 之后发布记录也是这样），带「不许删」的外键的话有过工单的工程就删不掉。`created_by_id`、`last_actor_id`、`server_id` 同理（建过工单的账号照样能删，服务器删了历史还认得 `server_name`）。分片会话的 `project_id` 跟工单表一个做法。
- **没有「暂存路径」列**：文件在暂存盘上的位置由 `id` 和 `filename` 算出来（`staging.ts` 的纯函数），表里不存路径（DJ-05、DJ-57「表里只记它在暂存里的相对位置」——这里连相对位置都不记，编号就是位置）。
- **收场时刻就是 `finished_at`**：完成、失败是各自的时刻，已取消是取消那一刻；启动对账置失败的也是。清扫的 24 小时从它起算，页面也显示它。
- 仓储：`createDataJobsRepo()` 回一个带两半的对象（工单、会话），接口 `DataJobsRepo`；测试缝是 `DataJobsOptions.repo`（换成写入之后故意抛错的，验事件跟着回滚，DJ-62）。

## 事件

六个事件在 `events.ts`，`source` 是 **`data-jobs`**（规格勘误：驼峰的 `dataJobs` 过不了 `moduleName`、`eventName` 的形状闸——两处正则只认小写字母、数字、连字符），`subject` 是工单编号，payload 全是严格对象，发出之前先过形状。

| 事件 | 谁发 | 什么时候 | payload |
|---|---|---|---|
| `data-jobs.job.queued` | 收齐（请求）、收口（请求）、导出入队（请求）、重试（请求） | 工单进入排队 | `dataJobId`、`projectId`、`kind`、`filename`、`attempt`、`actorId?`——四种场合都是人触发的，都带 `actorId`（规格「由人触发的写事件都带 `actorId`」）；形状上可省只防以后有平台自己开单的场合。重试时 `attempt` 大于 1 |
| `data-jobs.job.started` | 派工器 | 领单，置在跑 | `dataJobId`、`projectId`、`kind`、`attempt` |
| `data-jobs.job.succeeded` | 派工器 | 完成（导入：工程回 200；导出：成品取回之后） | `dataJobId`、`projectId`、`kind`、`size`、`durationMs` |
| `data-jobs.job.failed` | 派工器、收件、收口、对账 | 失败 | `dataJobId`、`projectId`、`kind`、`cause`（`not_connected`、`bad_response`、`timeout`、`unreachable`、`no_artifact`、`short_read` 六者之一） |
| `data-jobs.job.canceled` | 取消（请求） | 置已取消 | `dataJobId`、`projectId`、`kind`、`actorId` |
| `data-jobs.job.interrupted` | 启动对账 | 处置了一条在途的 | `dataJobId`、`projectId`、`kind`、`outcome`（`requeued`、`failed`） |

- **`actorId` 和 `traceId`**：由人触发的带 `actorId`（取消、重试必有；头一回开出工单的没有）和该请求的 `traceId`（等于响应头的请求号）。派工器、清扫、启动对账发的**两样都不带**——不是带空串，是缺这个键（同发布模块）。清扫删记录不发事件（规格的六个里没有它）。
- **`cause` 怎么归**（`sentences.ts`，纯函数）：404 是 `not_connected`；别的非 200 是 `bad_response`；调到 30 分钟是 `timeout`；连不上服务器、连不上工程、没有发成过的实例、传不过去取不回来都是 `unreachable`（裁决 4）；回 200 但交接路径上没有非空文件是 `no_artifact`；收件中断、收口后尺寸不符是 `short_read`。
- payload 里没有暂存里的路径、交接路径、工程回应的原文、业务参数（DJ-61）：六个 `filename` 是净化过的文件名，不带路径。

## 行为

### 状态机

| 从 | 到 | 谁触发 | 同一事务里 | 事件 |
|---|---|---|---|---|
| （没有） | 收件中 `receiving` | 整包收件的请求（先开单再落盘） | 插行：`kind`、文件名、申报长度（`Content-Length`，没有是 0）、创建人 | 无 |
| （没有） | 排队 `queued` | 分片收口、导出入队 | 插行（收口先改名再插行，「分片会话」） | `queued` |
| 收件中 | 排队 | 请求体正常收齐且长度对上（DJ-10） | 改状态、记已收字节 | `queued` |
| 收件中 | 失败 `failed` | 请求体中途断开或短读（DJ-11）；启动对账（DJ-56） | 改状态、原因、收场时刻；删暂存文件在事务之后 | `failed`（`short_read`）；对账是 `interrupted`（`failed`） |
| 收件中 | 已取消 `canceled` | 取消（DJ-36） | 改状态、`last_actor_id`、收场时刻；删暂存文件在事务之后 | `canceled` |
| 排队 | 在跑 `running` | 派工器领单（DJ-45） | 核对还是排队才改：状态、开始时刻、`server_id`、`server_name` | `started` |
| 排队 | 失败 | 派工器领单时没有发成过的绑定、或这台没有连接档案（DJ-46） | 核对还是排队才改：状态、原因、收场时刻（不经过在跑） | `failed`（`unreachable`） |
| 排队 | 已取消 | 取消 | 同上 | `canceled` |
| 在跑 | 完成 `done` | 工程回 200（导入）；成品取回暂存之后（导出，DJ-50） | 改状态、完成时刻（导出带 `size`） | `succeeded` |
| 在跑 | 失败 | DJ-51 的几种、交接的文件传不过去或取不回来、到 30 分钟（DJ-71） | 改状态、原因、收场时刻 | `failed` |
| 在跑 | 排队 | 启动对账（DJ-56） | 改状态、原因「平台重启，重新排队」、清开始时刻和服务器 | `interrupted`（`requeued`） |
| 失败、已取消 | 排队 | 重试（DJ-40） | 核对还是这两种之一才改：状态、清原因、`attempt` 加一、`last_actor_id`、清开始时刻、完成时刻和服务器 | `queued`（带 `actorId`） |
| 完成、失败、已取消 | （删行） | 清扫（DJ-57） | 删行；删暂存在事务之后 | 无 |

每次改状态都是**一条带条件的 `UPDATE … WHERE id = $1 AND status = $2`**（核对现状再写，Q-13 的同一条）：对不上现状就回 0 行，调用方照「别人刚改了」回 409（DJ-41）。没有先查后写。

### 收件（整包，`receive.ts`）

1. **先开单**：插一行 `receiving`（申报长度取 `Content-Length`，没有是 0），再打开 `<暂存根>/jobs/<工单编号>/<文件名>` 的写流。收件中不派（DJ-08）。
2. **一块一块落盘**：`c.req.raw.body` 读到一块写一块，背压靠写流的 `drain`；内存里只有当前一块（DJ-07）。
3. **进度**：每收一块数着字节；距上一次落库满 5 秒才写一次 `size`（`UPDATE … WHERE status = 'receiving'`，DJ-09）。
4. **收齐**：请求体读完，申报了长度就比已收——相等才置排队（事务里发 `queued`），回 `{ ok, job, size }`，叫醒派工器一拍（DJ-10）。少了走第 5 步。
5. **收不全**：流出错（客户端断开）或长度对不上，置失败、原因「文件没收完：收到 N 字节，申报 M 字节」（事务里发 `failed`），事务之后删文件，不派（DJ-11）。客户端已经走了就没人在乎回应；只关了写端的还读得到 400。
6. 写盘出错（盘满）同第 5 步，原因说盘。

### 分片会话（`sessions.ts`）

| 动作 | 做什么 |
|---|---|
| 开会话 `begin` | 生成 32 位十六进制的会话编号；插一行（工程、净化后的文件名、申报长度、开始时刻、最近活动时刻）；建目录和一个 0 字节的 `data` 文件；顺带清扫一轮过期会话；回 `{ ok, sid, offset: 0 }`（DJ-12） |
| 探测 | `stat` 数据文件回字节数（盘上是真相，表里不存）；会话行不在（过期、已收口、没开过）一律 404、一句文案（DJ-14） |
| 追加一片 | **同一个会话同一时刻只收一片**：进程内每个会话一条互斥链（`Map<会话编号, Promise>`），拿到才看盘上字节数——等于 `offset` 才追加，回累计；不等回 409，`message` 带盘上的字节数（DJ-15、DJ-17）。片先读进内存再追加，读到上限加一个字节就停、回 413，一个字节不落盘（DJ-16）；读的途中流断了，落了多少算多少，回 400 |
| 收口 `finish` | 对账：收口给的长度，没给用开会话时申报的，都没有就不核；对不上回 400（文案带两个数），会话留着（DJ-18）。数据文件不在回 400。对上了：建这条工单的目录、**一次改名**把 `data` 挪成 `<暂存根>/jobs/<新编号>/<文件名>`（同一个文件系统，没有拷贝窗口）、插一行排队的工单（事务里发 `queued`）、删会话行，回 `{ ok, job, size }`，叫醒一拍（DJ-19）。改名在先、插行在后：插行失败就删掉刚建的目录、回 500，客户端重开会话 |
| 放弃 `abort` | 删目录和行，回 `{ ok: true }`；会话不在回 404（DJ-20） |
| 活动时刻 | 开、探测、追加、收口尝试都写 `last_active_at`（DJ-21） |

### 暂存盘的布局（`staging.ts`）

```
<暂存根>/jobs/<工单编号>/<文件名>        导入收下的文件（工程读走后删）、导出取回的成品（取走窗内留着）
<暂存根>/jobs/<工单编号>/.nexus/request.json   请求体文件：调工程前写、传过去、传完就删（在平台自己的子目录里）
<暂存根>/sessions/<会话编号>/data        分片会话的数据文件（收口时改名挪走）
```

`<暂存根>` 是配置项 `DATA_JOBS_ROOT`（「配置」）。路径都由编号和净化过的文件名拼出来，净化后的文件名不含路径分隔符（DJ-13），拼不出暂存根以外的位置。

**2026-12-03 勘误（独立审查 T-0102 的 D-01、D-06）**：

- 请求体文件原先和上传的文件同一层（`<工单编号>/request.json`）：上传的文件名恰好是 `request.json` 时，平台把请求体传到同一个位置上盖掉它，工程第一次读到的就是请求体而不是上传的文件；工程回了非 200，暂存里的原文件也已经没了，重试被拒。现在本地暂存盘和服务器上的交接目录同形：请求体文件放在工单目录下的 `.nexus/request.json`（上传的文件名净化过、不含分隔符，落不进子目录），净化把 `.nexus` 这个名字保留给平台（上传的文件叫它就换成 `upload.bin`，不分大小写、尾部的点不算）。`MKDIR_SCRIPT` 多一个可省的第二个参数（这个子目录），`REMOVE_SCRIPT` 清交接目录时连它一起清。2026-12-04 同步（复核新出的问题 1）：`.nexus` 在 Windows 上的短名 `NEXUS~1` 这一族（`nexus~` 后面跟数字，不分大小写、尾部的点不算）也算保留名——开着短名的卷上，往 `<交接目录>/NEXUS~1` 传文件就是往这个子目录上写。交给工程的 `staged_path`、`out_path` 不变。
- 文件名的上限按 **UTF-8 字节**算（至多 255 个，在码点边界上切），不是规格 DJ-13 写的码点：文件系统认的是字节，255 个汉字是 765 字节，存不进去时原先整包回 400 说「磁盘可能满了」、分片收口回 500 还把会话卡在半截。现在长名字截到存得下；收口时改名仍没成回 400（一句说实话的原因），会话和数据文件都留着、能放弃。

### 派工那一跳（`dispatch.ts`、`call.ts`、`remote.ts`）

**选在服务器上经执行器发这次调用**（候选一），不经服务器的入口地址从平台直接发（候选二）。理由：规格 DJ-46 把数据接口定成「那台服务器的回环地址加部署声明里的端口」（RL-28 同一句：在服务器上探，不从平台跨网络探），DJ-72 的安全又建立在「工程的端口只许反向代理和平台到达，外面打不到」上。候选二要工程的数据接口从平台跨网络够得着——要么端口对外开（外面的人带上两个请求头就是平台），要么服务器上再立一层对外的反向代理（多一条要靠部署保证的规矩，而且代理得替平台把外面的同名头盖掉）。候选一只用已有的那条受信通路：执行器的 ssh 连接。平台和发布模块探健康走的是同一条路，信创环境也已经有「没有 curl 也在服务器上探」的先例（06b 裁决第 3 题）。代价是每次调用多一回 ssh 握手，30 分钟的调用要这条连接一直开着（「遗留」记了一笔）。

**工单派给哪台**：`deploy.service.deployedTargetOf(projectId)`——发成过的那一条启用中的绑定，多台时 `deployed_at` 最新的；发成时刻最新的那条停用了，就派给启用中的里发成时刻最新的（DJ-46）。取绑定的查询在「模块边界」的表里。取回 `bindingId`、`serverId`、`port`，再问服务器模块 `connectionOf(serverId)`（连接档案）和 `factsOf(serverId)`（名字、应用根目录）。三样有一样取不到（没有绑定、没配连接档案、应用根目录是空串、平台没配部署钥匙）就是「没有可达的数据接口」，领单事务里直接置失败（`unreachable`），原因各一句人话，不碰执行器。

**交接目录**在服务器上：`<应用根目录>/<工程编号>/data-jobs/<工单编号>/`，和发布目录（`releases/`、「当前」）并排，发布的收尾脚本只动 `releases/` 下的东西，碰不到它。远端路径只由应用根目录（服务器模块已收窄的式子）、两个编号（都是 UUID 的形状，纯函数先校验）、净化过的文件名拼成；`remote.ts` 把四支脚本和拼法放在一处，单元测试钉住每一支：`rm -rf` 只出现在删除那一支、没有 `sudo`、参数只经 `"$n"`。

| 脚本 | 起 | 做什么 | 参数 |
|---|---|---|---|
| `MKDIR_SCRIPT` | `sh` | `mkdir -p -- "$1"`；第二个参数给了再 `mkdir -p -- "$2"`（2026-12-03 勘误） | 交接目录（导出时它就是 `out_path` 的父目录，DJ-48）；第二个参数是请求体文件的子目录 `<交接目录>/.nexus` |
| `CALL_SCRIPT` | `bash` | 向回环上的工程数据接口发一次 `POST`：两个请求头、`Content-Type: application/json`，请求体从文件读；**正文在前、状态码在最后一行**（同探健康的读法，正文只留前 4 KiB）；拿到任何状态码退出 0，连不上退出 3，工具自己超时退出 4，三级工具都没有退出 5 | 端口、路径（`/api/ingest` 或 `/api/export`）、请求体文件、这一次的秒数上限 |
| `STAT_SCRIPT` | `sh` | 文件在且非空退出 0；不在退出 3；空文件退出 4 | 交接路径 |
| `REMOVE_SCRIPT` | `sh` | `rm -rf -- "$1"` | 交接目录 |

`CALL_SCRIPT` 发请求的工具三级回退——有 `curl` 用 `curl`，没有用 `wget`，再没有用 bash 的 `/dev/tcp` 手发（裁决 3）：和探健康那支同一个次序、同一个理由（信创环境缺省未必有 curl，bash 一定有）。请求体一律从文件进（`--data-binary @文件`、`--post-file=文件`、`cat` 进套接字），业务参数不上服务器上的进程列表。**假件和真件同一个契约**（`AGENTS.md` 2026-11-30 的教训）：`apps/api/src/data-jobs-probe.integration.test.ts` 拿真脚本对着本地起的 HTTP 服务跑——200、404、500 各回什么、连不上退出几、没人的端口、空回应；三级工具各跑一遍，机器上没有哪级工具的那条跳过（`deploy-probe` 的写法）。

**一条工单的步骤**（`dispatch.ts` 的 `runJob`，一串 `await`，不留线程；每一步的远端命令都带着这条调用的中止信号和请求号或工单编号）：

| 步 | 导入 | 导出 | 时限（缺省） |
|---|---|---|---|
| ① 领单 | 派工器的一拍：按序号取第一条排队的，**一个事务**里核对还是排队才置在跑、记开始时刻、服务器，发 `started`（DJ-45）。取不到目标就置失败（上面） | 同左 | — |
| ② 备目录 | `MKDIR_SCRIPT(交接目录, 请求体文件的子目录)` | 同左——`out_path` 的父目录一并建好，三层不存在也成（DJ-48） | 30 秒 |
| ③ 送文件 | `executor.upload(暂存文件 → <交接目录>/<文件名>)` | 不送文件 | 10 分钟 |
| ④ 送请求体 | 把 `{ staged_path, filename }` 写进 `<暂存根>/jobs/<编号>/.nexus/request.json`，`upload` 到 `<交接目录>/.nexus/request.json`，本地那份删掉 | 同左，内容是 `{ out_path, filename, …业务参数 }` | 30 秒 |
| ⑤ 调 | `CALL_SCRIPT(端口, /api/ingest, 请求体文件)` | `CALL_SCRIPT(端口, /api/export, 请求体文件)` | 30 分钟加 10 秒的余量 |
| ⑥ 看成品 | 不看 | `STAT_SCRIPT(out_path)`：不在或空 → 失败 `no_artifact`（DJ-50） | 30 秒 |
| ⑦ 取回 | 不取 | `executor.download(<交接目录>/<文件名> → <暂存根>/jobs/<编号>/<文件名>)`，字节数记进 `size` | 10 分钟 |
| ⑧ 清交接目录 | `REMOVE_SCRIPT(交接目录)` | 同左 | 30 秒 |
| ⑨ 收场 | 一个事务：完成、记完成时刻，发 `succeeded`；事务之后删暂存里的文件（DJ-49） | 一个事务：完成、完成时刻、`size`，发 `succeeded`；成品留在暂存里（DJ-50） | — |

- **⑤ 的结果怎么读**（DJ-70、DJ-51）：执行器拒绝成 `timed_out` 是超时；拒绝成连不上那一族（`unreachable`、`auth_rejected`、`host_unknown`、`host_key_mismatch`）或脚本退出 3、5 是连不上；`remote_failed` 且退出 4 是超时；退出 0 才读最后一行的状态码——200 成功，404「工程没有接导入（导出）接口」（`not_connected`），别的「工程的导入（导出）接口回应了 HTTP 几」（`bad_response`）。正文的原文连同工单编号、状态码写平台的日志，永不进 `reason`、事件、回应（DJ-05、DJ-51）。成功回应的正文平台不解析（DJ-70）。
- **失败之后**（DJ-52）：导入失败的，暂存里的文件留着给重试；导出失败的，交接路径上工程写了一半的文件删掉——⑧ 对失败也走。**例外**：⑤ 没带回工程的确切回应就失败的（超时、连服务器的连接断了）不清交接目录——工程可能还在读那个文件、写那个成品；重试是同一条工单、同一个目录，`cat >` 盖掉旧的。
- **② 到 ⑧ 里哪一步失败**都走同一个收场：一个事务置失败（`cause` 按「事件」那一节的归族，`reason` 一句人话），发 `failed`。
- **2026-12-03 勘误（审查 D-07、D-08、D-09）**：
  - **领单和取目标的先后**：取目标那几句（发布模块、服务器模块的只读查询）实际在领单的事务**之前**读——进程内的库只有一条连接，放进事务里会互相等死（集成测试第一次跑实弹；发布模块发起时也是先读 `factsOf` 再开事务）。这几毫秒里绑定被人停用或改到另一台时，跑步骤以**领单时记下的那台**为准：连接档案、应用根目录按它取，发布绑定再读一遍只为拿端口；读到的绑定不是那一台，就按 `unreachable` 失败（一句「工程的数据接口此刻不在领到这台工单时记下的服务器上了，请重试」），不派到行上没记的服务器上去；重试会重新领单。
  - **bash 那一级怎么读回应**：读回应的那一支先起（后台、落进请求体文件旁边的 `.response` 文件），再发请求头和请求体；工程没读完请求体就回话并断开（没接入的 404、认不得请求头的 401）时，往已经关掉的连接里写请求体会失败，可回应已经由后台那一支收下了。原先「发完再读」在 Windows 的 bash 上拿不到状态码，被报成「连不上工程的数据接口」。（Linux 上没有实跑。）
  - **平台日志**：清交接目录失败、调工程那一步执行器自己拒绝时，日志只记错误的类别和退出码，不带执行器的命令（里面有交接目录的路径）和标准错误（里面有连接档案的主机）——任务卡验收第 7 条「响应、事件、日志里不出现暂存根和交接目录的值」。工程回应的原文照旧连同工单编号、状态码进日志。2026-12-04 同步（复核新出的问题 2）：平台自己出的错也是同一个口径——收口时改名没成、工单的收场、清交接目录碰上执行器之外的错，日志只记 `code`、`syscall` 和类名，不带消息、路径、调用栈（里面是暂存盘上的位置）。
- **在途调用登记表**（`dispatch.ts`，形状照发布模块的 `runner.ts`）：`Map<工单编号, { flight, abort }>`。派工器的每一拍只做两样：数在跑的、领单；领到的才 `start(工单)` 起一条 flight。`whenIdle()`、`state()`、`shutdown()` 同 runner：关停先置 stopping、清派工器的定时器、`abort()` 每条在跑的命令（执行器收掉进程、拒绝成 `aborted`），至多等 2 秒；flight 看到 `stopping` 直接返回、**不写任何状态**（DJ-55）——在途那条停在排队或在跑，留给启动对账。之后 `wake()` 不再叫得醒。
- **并发**：`concurrency`（缺省 1）是全平台的同时在跑数，不分工程。一拍里领到在跑的数够 N 为止；N 是 1、另起一个派工器实例时两条拍抢同一条，领单的 `UPDATE` 让恰有一条成（DJ-45）。
- **一拍里除了领单只读库**（DJ-44、DJ-25）：数在跑的、取排队的、领单三句 SQL；取目标那几句只读别的模块的查询、不开事务，在领单的事务之前（见上面 2026-12-03 的勘误）；不碰暂存、不调执行器（③ 起都在事务之后）。
- **一拍的异常**（DJ-53）：每条工单的领单和 flight 都包一层 `guarded`（队列模块那件，限流按「工单编号加错误首行」记次数：前 3 次每次都记，之后每 10 次记一次）：出错的那一条这一拍跳过、下一拍重来，别的照常；派工器不因为异常停摆。领单没对上（`lost`，别人刚改了这条）的那一条这一拍也不再取（2026-12-04 同步，审查 D-04）：取排队的和领单的两句哪天对不上，一拍照样结束、不空转。
- **不留线程**（DJ-54、任务书条款 15）：等工程回应期间只是一条挂着的 ssh 子进程和一个 Promise；平台的别的请求照常。定时器只经构造参数 `timers` 设与清，句柄记在模块里，真实现 unref。

**两头带什么**（DJ-68、DJ-69、DJ-72）：平台调工程时带 `X-Nexus-User: nexus-queue`、`X-Nexus-Role: admin`、`Content-Type: application/json`，请求体恰好是契约的那两个键（导出加业务参数，里面的 `out_path`、`filename` 在入队时就剥掉了，DJ-27）。两个请求头的名字和值只出现在 `CALL_SCRIPT` 这一支常量里。工程调平台时带的是平台的会话 cookie——路由里不判别的（DJ-67）。

### 启动对账（`reconcile.ts`，DJ-56）

组合根在发布模块对账**之后**、听端口之前调 `service.reconcileAtBoot()`（在发布之后：在跑的发布被它记成发成之后，这里领单才看得到那条绑定）。三句，各一个事务：

| 库里是 | 处置 | 事件 |
|---|---|---|
| 在跑 | 置回排队，原因「平台重启，重新排队」，清开始时刻和服务器 | `interrupted`（`requeued`） |
| 收件中 | 置失败，原因「平台重启时没收完」，事务之后删暂存里的文件 | `interrupted`（`failed`） |
| 排队、完成、失败、已取消 | 不动。失败的和已取消的**不自动重试** | 无 |

对完清扫一轮、约下一轮，然后叫醒一拍——不等它跑完（同队列的做法）。

### 清扫（`sweeper.ts`，DJ-21、DJ-34、DJ-57）

一个对象，一轮是 `sweepNow()`；每轮结束才约下一轮（60 分钟），启动时跑一轮。定时器经 `timers`、登记、unref、关停清。不在任何请求的路上。

| 清什么 | 判据 | 做什么 |
|---|---|---|
| 过期的分片会话 | `last_active_at` 距今满 12 小时（用记下的时刻，不看目录的修改时刻） | 删目录、删行 |
| 收场满 24 小时的工单 | `finished_at` 距今满 24 小时 | 删行；删 `<暂存根>/jobs/<编号>/`（导入失败留的文件、导出留的成品都跟着没） |
| 收场的条数 | 已收场的多于 500 条 | 按序号从旧的删起，删到 500；删行、删目录 |

DJ-34 的取走窗（成品留 24 小时）就是第二行：成品和这条记录同一轮里一起没——所以「过了取走窗」的 410、「暂存已被清扫」的 409 只在文件丢了、记录还在的时候走得到（规格勘误，见文末）。导入成功的工单在收场那一步就删了暂存文件，清扫时目录已经是空的。

### 取消与重试（`jobs.ts`）

| 用例 | 次序 |
|---|---|
| `cancel(caller, 编号, traceId)` | 看不看得见 → 不可见 404。一条 `UPDATE … SET status = 'canceled', last_actor_id, finished_at WHERE id = $1 AND status IN ('receiving', 'queued')`，事务里发 `canceled`；回 0 行时分两种回 409 `data_jobs_not_cancellable`：在跑的说「工程正在处理，等它收场」（DJ-37），已收场的说它已经收场（DJ-38）。事务之后删暂存里的文件。**收件中的取消**：置已取消后立即试着删；还写着的那个流在收场时发现状态已不是收件中，关掉句柄再删一次（Windows 上开着句柄的文件删不掉，平台所在的 Linux 删得掉，两头都要收干净）；它不再把状态改回排队 |
| `retry(caller, 编号, traceId)` | 看不看得见 → 404。状态不是失败或已取消 → 409 `data_jobs_not_retryable`。导入的暂存文件不在 → 409 `data_jobs_staging_gone`（「导入的文件已经被清理，请重新上传」）。过了就一条 `UPDATE … SET status = 'queued', reason = '', attempt = attempt + 1, last_actor_id, started_at = NULL, finished_at = NULL WHERE id = $1 AND status IN ('failed', 'canceled')`，事务里发 `queued`（带 `actorId`、`attempt`），叫醒一拍（DJ-40）。重试走和第一次一样的派工、一样的契约 |

- 谁能取消、重试：看得见这条工单所属工程的人，不看是谁提的；管理员全量（DJ-42）。判据只有 `canSee` 一处（DJ-59）。
- **取消撞上派工**（DJ-41）：两条 `UPDATE` 各带各的状态条件，库让恰有一个成。真 Postgres 上并发验（进程内的库把请求串行化了），记进模块卡。

### 取件（`download.ts`，两族共用）

1. 看不看得见 → 页面族 404，兼容面 403（照旧）。不是已完成的导出 → 页面族 409 `data_jobs_not_ready`，兼容面 400 同一个码（DJ-29）。
2. `stat` 成品：不在 → 410 `data_jobs_artifact_gone`（两族同码，文案「导出的文件过了取走期限，已被清理，请重新导出」，DJ-33）。
3. 解 `Range`（`http-files.ts`，纯函数，表驱动单元测试）：`bytes=start-end` → 206，正文是 start 到 end，`Content-Range: bytes start-end/总长`、`Content-Length`；`bytes=start-` 到末尾；起点不小于总长 → 416 `data_jobs_range_not_satisfiable`；别的写法当没给，回 200 全量（DJ-31）。
4. 头：`Accept-Ranges: bytes`、`Content-Type: application/octet-stream`、`Content-Disposition: attachment; filename="<ASCII 兜底>"; filename*=UTF-8''<百分号编码>`（RFC 5987，DJ-32）。
5. **流式回**：`stat` 定了状态码之后才打开文件，`createReadStream(path, { start, end, highWaterMark: 64 KiB })` 接成网页的流，一块至多 64 KiB，不整份进内存（DJ-30）。文件在 `stat` 之后、打开之前没了，流出错、连接断开——成品正在被清扫的那一瞬，不做别的。客户端断开由请求的中止信号识别，读流随手关掉。

### 权限（DJ-58、DJ-59、DJ-04）

提、看、取、取消、重试问同一个判据 `canSeeProject(caller, projectId)`。页面一族看不见一律 404、一句「没有这个数据工单或工程」（和编号不存在逐字相同）；兼容面看不见一律 403 `auth_forbidden`、没登记的工程 404（旧契约的状态码）。清单：页面一族按工程一条判定；兼容面指定了工程问一句，没指定先取调用者看得见的工程全集（`projects.service.list`）再 `WHERE project_id = ANY($1) ORDER BY seq DESC LIMIT $2`——**先滤后截**在一句 SQL 里（DJ-22、DJ-23）。不按来源地址放行（DJ-06）：访问闸不认地址，本模块不加任何按来源的判断。

## 认证两边

**工程调平台**（DJ-67）：带平台的会话 cookie，只认 cookie（I-21）；写方法过来源校验（I-35）。前提是「各工程挂在和平台同一个来源下」——这是一件由部署保证的事，`infra/nginx/edge.conf.example` 加两段（T-0089 落笔）：

```nginx
    # 数据工单的收件（POST /api/datajobs…）是原始字节，不是表单：平台对流式收件不设上限，边缘也不先掐。
    # 这一段比 /api/ 更长，优先命中；其余的 /api/… 照旧走上面那段。
    location /api/datajobs {
        proxy_pass http://127.0.0.1:<隧道落点端口>;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_request_buffering off;      # 请求体不缓冲：上传边到边流进后端
        proxy_buffering off;              # 取件的流边到边回（206 也一样）
        proxy_cache off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        client_max_body_size 0;           # 0 是不设限；超线不在这里回 413
    }

    # 一个工程挂在平台同一来源下的一个子路径（每个工程抄一段）。
    #   <工程子路径>   例：apps/demo/（不以 / 开头、以 / 结尾；不许用 api）
    #   <工程的上游>   边缘连得到这个工程的地址；工程的端口只在它那台服务器的回环上听，中间怎么接归环境的部署件
    location /<工程子路径>/ {
        proxy_pass http://<工程的上游>;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        # 平台调工程数据接口时带的两个头：浏览器送来的一律盖成空，不透传（规格 DJ-72）。
        # 工程要知道当前是谁，由环境的部署件在这里填它自己的取值——唯独不能把外面的原值带过去。
        proxy_set_header X-Nexus-User "";
        proxy_set_header X-Nexus-Role "";
    }
```

- **三件部署前提**（写进 README「给各工程的接入说明」一节，和规格那一节一起给工程的人看）：① 工程的页面从平台来源下的一个子路径出；② 这个来源下根上的 `/api/` 是平台的——工程网页调平台用的 `/api/datajobs…` 是绝对路径，落在那一段，带的就是平台的 cookie；工程自己的后端接口要挂在它自己的子路径下，不能也用根上的 `/api/`；③ 工程的数据接口端口只在它那台服务器的回环上听（或对外封死），只有同机的反向代理和平台（经执行器）到得了。第三条的真机验收（从外面直接打工程的数据接口端口打不通）留到发布前，规格已这样说。
- **验收**（GA-36 那一类，`apps/api/src/edge-nginx.test.ts` 加两条，读模板、不碰数据库）：`location /api/datajobs` 段的 `proxy_pass` 和 `/api/` 段相同、`proxy_request_buffering off`、`proxy_buffering off`、`client_max_body_size` 是 `0` 或不低于分片上限的缺省值（1 MiB）、`proxy_read_timeout` 不低于 600 秒；工程那一段（`location` 的前缀带尾斜杠、不以 `api` 起头）里有 `proxy_set_header X-Nexus-User` 和 `X-Nexus-Role`，值**不是** `$http_x_nexus_user`、`$http_x_nexus_role`（浏览器送来的不透传），且这一段没把 `/api/` 截走（前缀不是它的前缀）。
- 真机上经边缘的一次大上传、一次断到一半的 `Range` 续取、一次挂满 30 分钟的调用，留到发布前（规格「未确定」）。

**平台调工程**（DJ-72）：两个请求头是 `CALL_SCRIPT` 的常量，单元测试钉住；参考工程按契约只认这两个头——平台带对了它就做，不带或带错就 401（契约测试 `data-jobs-contract-roundtrip`：改掉平台请求里一个请求头的名字，红）。

## 页面（T-0090）

**落点**：工程下一页，和队列页并列——`apps/web/src/routes/projects/$projectId_.data.tsx`，路由 `/projects/$projectId/data`（文件名的下划线是逃出工程详情的嵌套，同 `$projectId_.queue.tsx`）。入口放在工程详情页抬头右侧的动作位（一个「数据」的次要按钮，和队列页抬头上「回会话页」同一个写法）；本页抬头带「回工程详情」。队列页的入口不动。

取数都走生成的客户端（DJ-77）：`GET /api/v1/projects/{projectId}/data-jobs` 总在取，**5 秒一轮**（DJ-80 的初值）；进页面那一次先问一句工程详情（看不见的工程是 404 那张卡，同队列页）。

| 元素 | 内容 |
|---|---|
| 两块 | 「在途的」（收件中、排队、在跑）和「最近收场的」；在途为空时如实说「没有在途的数据工单。」 |
| 一行 | 方向徽章（导入、导出）、文件名、中文状态（收件中、排队、在跑、完成、失败、已取消）、已收和申报（导入：「已收 1.2 MiB，申报 3 MiB」，申报是 0 就只说已收；导出完成后是成品大小）、原因（`reason` 有字就常显，`ink-2` 的句子）、时间（`createdAt`，`formatLocalTime`）、**派给了哪台**（`serverName` 非空才显示「派给了 <服务器名>」；还没派或派不出去时不显示） |
| 取走 | 已完成的导出给一个「取走」的链接（直链，见下）；浏览器自己带 `Range` 续传，文件名是中文 |
| 取消 | 收件中、排队的给「取消」，点一下，不走两步确认（DJ-79；裁决 5——取消一条排队的导入可以重传，不算危险动作） |
| 重试 | 失败、已取消的给「重试」，点一下 |
| 失败 | 任何请求失败，原因常显在那一行下面（`Notice`），带着重取一次把页面带到现状；不用浏览器原生弹窗 |
| 空态 | 「还没有数据工单。在工程的网页里上传或请求导出，这里会出现第一条。」——如实说页面自己没有替工程上传的入口（规格「未确定」里那一条） |

- **「取走」是直链**：`<a href>` 指向取件的地址，浏览器导航过去才带得上它自己的续传和中文文件名（下载管理器靠 `Range` 接着取，DJ-81 的「拖到一半断开再用 Range 接着取」）。经生成的客户端取成一块 blob 再存，整份进内存、也续不了。铁律 2 的字面是「不手写接口路径」——这里把那个路径字面量收在 `lib/data-jobs.ts` 的**一处**，并用生成的 `paths` 类型钉住（字面量改成不是契约里的键就编译不过）。裁决 7 落的是直链；另一条路（经客户端取成块再存、放弃续传）没采纳，记在「待裁点」第 7 题。
- **重试被拒 `data_jobs_staging_gone`**：那一行的「重试」从此点不动，旁边常显「暂存已清理，请重新上传」（DJ-78）。页面没法预先知道暂存在不在——`DataJob` 的十五个键是规格定的，没有这一样；所以是点了一下被拒之后才这样（裁决 8：不给 `DataJob` 加键）。
- **失败翻译**（`apps/web/src/lib/failure.ts` 加六句，照既有写法；状态对不上的两个照服务器给的话转述）：

| 码 | 标题 | 那一句 |
|---|---|---|
| `data_jobs_not_cancellable` | 现在取消不了 | 服务器给的话（「工程正在处理，等它收场」或「已经收场」）；没给就说「它可能已经开始跑了，刷新后再看。」 |
| `data_jobs_not_retryable` | 这条工单不能重试 | 服务器给的话；没给就说「只有失败或已取消的工单能重试。」 |
| `data_jobs_staging_gone` | 暂存已清理 | 「导入的文件已经被清理，请重新上传。」 |
| `data_jobs_not_ready` | 还没有成品 | 「只有已完成的导出才有文件可取。」 |
| `data_jobs_artifact_gone` | 成品已过期 | 「导出的文件过了取走期限，已被清理。请重新导出。」 |
| `data_job_in_flight`（发布预检的原因，服务器页的确认卡里逐条显示） | 有数据工单还在跑 | 「等它收场再发布；状态在工程的数据页。」 |

- 窄窗口（768 像素以下）一行折成一列（文件名、状态和字节、时间、动作）；数值不进页面；每个文件 ≤400 行，取数和拼装拆进 `lib/data-jobs.ts`（类型从生成客户端取、在途和已收场的拆分、轮询）和 `components/data-jobs/job-row.tsx`、`job-list.tsx`。

## 端到端（T-0090，DJ-81）

`apps/web/e2e/data-jobs.spec.ts` 加 `data-jobs-kit.ts`：真浏览器、真 cookie、页面自己的源，后端用假的交接执行器（`SERVERS_EXECUTOR=fake` 时组合根套上 `testing/fake-handoff.ts`）。**「工程的网页」是一个真的 HTTP 服务**（小抄起的，几十行，按契约的两个接口写，另出一张网页：用 `fetch` 把一个文件整包传给 `/api/datajobs?app=…`、分片传一个两片的大文件、请求导出并带业务参数），经页面服务器的开发代理挂在**页面自己的源下的一个子路径**，它的 `/api/…` 走同源的 `/api` 代理到后端——和边缘模板的形状一一对应（工程在平台来源下的子路径、`/api/` 是平台的）。假的交接执行器「调」那一步要向这个工程服务发 HTTP：它每次调之前读 `<DATA_DIR>/data-jobs/fake-project.json` 里的端口（小抄起好服务后写，没有这个文件就演连不上）。工程要先发成过：用发布端到端的小抄走一遍假服务器的发布。

走查（规格 DJ-81，一个串行组）：

1. 在工程的网页里整包传一个小文件：5 秒内面板出现一条导入，由排队到在跑再到完成，那一行写着派给了哪台服务器；工程服务记下的调用里有这个文件（`staged_path` 上的内容和传的一样）。
2. 分片传一个两片的大文件，第二片故意报错偏移拿到 409，回探后续传，收口：面板上多一条导入。
3. 请求导出并带业务参数：面板上由排队到完成；点「取走」拿到文件；拖到一半断开再用 `Range` 接着取（小抄用原始 HTTP 演断和续）。
4. 对一条排队的点取消：已取消，工程服务没有被调。
5. 让工程服务的导入接口回 500：面板上失败并显示原因；点重试：又排队。
6. 另一个看不见这个工程的账号登录后直接敲地址：404 的那张卡。

全程 `watchForMistakes`（没有浏览器原生弹窗）；数据带本轮的时间戳。

## 配置

`apps/api/src/config.ts` 加一项，照「环境变量是配置的唯一来源」的既有规矩，启动时校验：

- `DATA_JOBS_ROOT`：暂存盘的根目录（规格「暂存根…是配置项」）。不给就是 `<DATA_DIR>/data-jobs`（`defaultDataJobsRoot(dataDir)`，同 `PROJECTS_ROOT` 的做法）；启动时建出来。留空算配错、起不来（同一个理由：抄模板忘了填不该把几个 G 的文件悄悄放进数据目录）。

时长和上限都是模块的构造参数 `DataJobsTuning`（`shared.ts`），缺省是规格「未确定」里的初值，单元测试钉住缺省值表：

| 项 | 缺省 | 管什么 |
|---|---|---|
| `tickMs` | 1 秒 | 有排队的工单时一拍多久 |
| `concurrency` | 1 | 全平台同时 in 跑的工单数 |
| `callTimeoutMs` | 30 分钟 | 一次调工程至多等多久（DJ-71） |
| `transferTimeoutMs` | 10 分钟 | 一次传文件（送、取）至多等多久 |
| `stepTimeoutMs` | 30 秒 | 建目录、送请求体、看成品、清交接目录各一步 |
| `chunkMaxBytes` | 1 MiB | 一片的上限（DJ-16） |
| `progressFlushMs` | 5 秒 | 收件进度多久落一次库（DJ-09） |
| `sessionIdleMs` | 12 小时 | 分片会话多久没活动算过期（DJ-21） |
| `settledTtlMs` | 24 小时 | 收场的工单留多久（DJ-57、DJ-34） |
| `settledKeep` | 500 | 收场的至多留几条（DJ-57） |
| `sweepIntervalMs` | 60 分钟 | 清扫几小时一轮（DJ-21、DJ-57） |
| `shutdownWaitMs` | 2 秒 | 关停时等在途的调用多久 |
| `settledLimit` / `settledLimitMax` | 50 / 200 | 页面清单已收场那一段的缺省和上限（DJ-24） |
| `compatLimit` | 100 | 兼容面清单的缺省条数（DJ-24） |

## 验证

规格 DJ-01 到 DJ-81 每一条的落点。集成测试把暂存根指到临时目录、执行器换成 `testing/fake-handoff.ts`（交接目录落真目录）、定时器和时钟用假的；参考工程是 `testing/project-server.ts`。

| 规格 | 验什么 | 在哪一层、哪个文件 |
|---|---|---|
| DJ-01、DJ-02、DJ-04 | 五条操作的 `x-auth` 都是 user、路径参数名如上；`limit` 是 −1、201、`abc`，`dataJobId` 不是 UUID 各回 400，工单数、事件数不变；乙访问甲工程的工单：四条按编号的加清单逐条 404，去掉请求号后与访问不存在的编号逐字相等 | 契约 `data-jobs-contract`；集成 `data-jobs-guards` |
| DJ-03 | 数据工单模块声明的路由里以 `/api/datajobs` 开头的恰是九条；页面用的那份文档里它们在、标签是 `data-jobs-compat` | 契约 `data-jobs-contract` |
| DJ-05、DJ-61 | 十四条路由的响应里没有名字含 `path`、`staging`、`dir` 的字段；每个场景的响应正文和六个事件序列化后都不含暂存根、交接目录的值；让参考工程回一句带路径的报错：`reason` 是一句人话，日志里有带工单编号和原文的行 | 契约 `data-jobs-contract`；集成 `data-jobs-events`、`data-jobs-worker` |
| DJ-06、DJ-59 | 未登录打十四条路由一律 401，带来源是回环地址、私网地址、`X-Forwarded-For` 写回环地址也是 401，参考工程的调用数是 0；可见性判定换成恒假的桩：非管理员十四条路由不是 404 就是 403 | 集成 `data-jobs-guards` |
| DJ-07、DJ-08、DJ-09、DJ-10 | 3 MiB 的请求体：200、读表一条、`size` 和文件字节数相同；慢慢发：第一块发出后暂存文件里已经有字节，发一半停住拨三轮参考工程调用数是 0、状态是收件中，放开后下一拍才派；发 10 秒读表的更新次数不超过 4 次、清单里 `size` 单调不减；收齐读表是排队 | 集成 `data-jobs-receive`（真监听的服务、原始 HTTP 的小抄，同 `git-streaming`） |
| DJ-11 | 申报 262144 字节、只发 4096 就关写端：读表失败、`reason` 含「没收完」、暂存里没有文件、拨三轮调用数是 0 | 集成 `data-jobs-receive` |
| DJ-12、DJ-14、DJ-15、DJ-16、DJ-17、DJ-18、DJ-19、DJ-20、DJ-21 | 开会话读会话表一行五个字段对上、数据文件 0 字节；追加两片探测、三种不存在各 404 且去掉请求号后逐字相等；`abc` 加 `def` 是 6、错偏移 409、再从 3 追加是 9；上限设 1 KiB 发 1025 字节 413 且 `size` 不变、再发 10 字节成功；并发两片同偏移一成一拒、文件不交错；申报 10 传 5 收口 400、补 5 再收口 200；全流程后暂存里的内容逐字节等于发出的、会话表没有它、探测 404；放弃后表和目录都没了；注入时钟拨 11 小时追加再拨 11 小时仍在、满 12 小时拨一轮没了、没人开会话也清 | 集成 `data-jobs-chunks` |
| DJ-13 | 表驱动：`a/b.pdf`、`a\b.pdf` 是 `b.pdf`；`..`、`.`、空串、`/` 是 `upload.bin`；含换行不通过；256 个字符截到 255 | 单元 `staging.test.ts` |
| DJ-22、DJ-23、DJ-24、DJ-25 | 甲乙各提一条、管理员两条；甲指定乙的工程 403；甲一条旧工单加乙的 100 条更新的：甲的清单里有他那条；120 条：兼容面缺省 100 条、`limit=0`、`-3` 回空，页面族回在途的全部加 50 条已收场、新的在前、没有重；读清单和读一条时参考工程、文件系统的写桩调用数都是 0，派工器不醒 | 集成 `data-jobs-list`、`data-jobs-guards` |
| DJ-26、DJ-27、DJ-28 | 请求后读表一条排队、参考工程此刻调用数是 0、下一拍才调；带 `{ ids: [1, 2], out_path: "/x", filename: "y" }`：读表 `params` 恰是 `{ ids: [1, 2] }`，参考工程收到的 `out_path` 是平台给的；数组、不是 JSON 的文字、17 KiB 各 400，工单数不变 | 集成 `data-jobs-export` |
| DJ-29、DJ-30、DJ-31、DJ-32、DJ-33、DJ-34、DJ-35 | 排队的导出、已完成的导入、失败的导出各取一次：页面族 409、兼容面 400；参考工程的成品换成写一块、等一会儿、再写一块：客户端在它结束前收到第一块，`gate:l0` 的零同步检查通过；`bytes=0-`、`bytes=100-199`、`bytes=1000-`、`bytes=abc`、没带 `Range` 五种的头和字节数如表；中文文件名两个头都在、解出来都是原名；把成品直接删掉再取：410；完成后 23 小时取件 206、取三次仍在、满 24 小时拨一轮清扫后成品和记录都没了（勘误后的验收）；重试一条失败的导出并让它成功：取到的等于第二次写的内容 | 集成 `data-jobs-download` |
| DJ-36、DJ-37、DJ-38、DJ-39、DJ-40、DJ-41、DJ-42 | 取消一条排队：读表已取消、暂存里没有、拨三轮调用数 0、事件一条；让参考工程挂住：取消 409、状态还在跑、没被中止，收场后再取消还是 409；三种终态各 409；失败的导入暂存在 200、把暂存文件直接删掉再重试 409 `data_jobs_staging_gone`、失败的导出 200、排队的 409 `data_jobs_not_retryable`；重试后读表排队、`reason` 空、`attempt` 是 2，事件一条带 `actorId`，下一拍参考工程又收到的请求体和第一次相同；真 Postgres 上并发一个取消和一拍派工（记模块卡）；甲提的工单同组的乙取消 200、不同组的丙 404 | 集成 `data-jobs-actions` |
| DJ-43、DJ-44、DJ-45 | 没有排队：定时器队列空；收齐一条立刻多一拍；N 是 1 排两条：派出一条后另一条等前者收场；N 是 2 两条都在跑；关停后定时器队列空；排队的数超过 N 时拨一拍除了派出那条没有别的文件写入；三条先后入队被调的次序和入队一致；两个派工器实例并发两拍同一条只被调一次 | 集成 `data-jobs-worker` |
| DJ-46、DJ-47、DJ-48、DJ-49、DJ-50、DJ-73 | 一条发成过的绑定：执行器收到一次传输入交接目录，参考工程拿到的 `staged_path` 在交接目录里、内容一样，收到的是 `POST`、`/api/ingest`、两个请求头、请求体两个键，工单变完成、暂存里没有那个文件、事件一条；没有绑定、启用中的绑定都没发成过：置失败、原因一句人话、执行器和参考工程调用数都是 0；两条启用中的绑定发成时刻一先一后：派给新的那条、`serverName` 是那台的名字；最新那条停用后派给启用中的里最新的；交接路径指向三层不存在的目录参考工程直接写成功，请求体含平台给的两个键加业务参数；参考工程写 1 KiB：执行器收到一次取回、暂存里有这 1 KiB、`size` 是 1024；让取回失败：读表失败、原因一句人话 | 集成 `data-jobs-worker` |
| DJ-51、DJ-52、DJ-70、DJ-71 | 表驱动：404、500、挂到 30 分钟、连不上、回 200 不写文件、写空文件各一种：读表失败、`reason` 含表里那句、不含参考工程回的原文，日志里有带工单编号的原文；导入失败后暂存里的文件仍在；导出失败且写了半个文件：交接路径上没有它；挂到上限失败、`cause` 是 `timeout`、之后不再等它；缺省值 | 集成 `data-jobs-worker`；单元 `sentences.test.ts`、`shared.test.ts` |
| DJ-53 | 两条排队，其中一条的仓储读取抛错：另一条照常派出；日志里有带工单编号的错误行；下一拍它恢复后照常派出；同一个错误连着出现，日志限流 | 集成 `data-jobs-worker-errors` |
| DJ-54 | 一条挂在参考工程上 60 秒（注入时钟）：期间读清单的延迟不超过平时的两倍；关停后进程在 10 秒内退出、没有遗留线程 | 集成 `data-jobs-lifecycle` |
| DJ-55、DJ-56 | 一条挂在参考工程上的工单关停：定时器队列空、状态还是排队或在跑；直写表造在跑、收件中、排队、失败各一条，重建模块和应用：分别是排队（原因含「重启」）、失败、排队、失败，参考工程被调的次序按入队先后，失败那条没有再调，事件两条 | 集成 `data-jobs-lifecycle` |
| DJ-57 | 直写表造 500 条收场加一条 25 小时前的、暂存里放着文件：拨一轮那条和它的文件没了、其余 500 条都在；再直写一条更新的、拨一轮最旧的被挤掉；没有任何请求时拨一轮清扫照跑；关停后清扫的定时器不挂 | 集成 `data-jobs-lifecycle` |
| DJ-58 | 同组的乙给甲的工程开会话、收件、导出都成；不同组的丙：兼容面 403、页面族 404；不存在的工程兼容面 404 | 集成 `data-jobs-guards` |
| DJ-60、DJ-62 | 逐场景断言六个事件的类型、`source`、`subject`、键集合、`traceId` 等于响应头；派工器、清扫、对账发的不带 `traceId`；让仓储在写入后抛错：收齐、派出、完成、失败、取消、重试各回滚一次，事件表没有新行；六个事件名过 `eventName` | 集成 `data-jobs-events`；单元 `events.test.ts` |
| DJ-63、DJ-64、DJ-65、DJ-66 | 九条操作逐条对表：方法、路径、查询参数名与必给与否、`x-auth`、`security`；每条打一次成功场景，回应里契约写到的键都在、类型对，清单条目十个键；每条的每种失败各打一次，状态码与表一致、失败体都是统一形状；开两条工单 `job` 是两个递增的整数、清单条目的 `id` 等于它；`app` 给短名成、给编号或显示名 404 | 契约 `data-jobs-contract`；集成 `data-jobs-contract-roundtrip`（参考工程对拍：平台对它调一遍导入导出，它对平台走一遍整包、分片全流程、回探、放弃、取件；改掉平台请求里一个请求头的名字红，改掉九条里一条成功体的键名红——DJ-74） |
| DJ-67 | 带甲的会话 cookie、同来源的 `Origin` 打九条都成；不带 cookie 一律 401；只带 `Authorization` 401；带乙的 cookie 乙看不见这个工程 403；带别的来源的 `Origin` 发收件 403 `csrf_origin_mismatch`；模板里工程那一段的指令（上面「认证两边」的验收） | 集成 `data-jobs-guards`；单元 `edge-nginx.test.ts` |
| DJ-68、DJ-69、DJ-72 | 参考工程收到的请求与契约表逐项相等；两个请求头逐字如上；参考工程只认这两个头：不带就是 401；真脚本对着本地服务：200、404、500、空回应各回什么、连不上退出几 | 集成 `data-jobs-contract-roundtrip`、`data-jobs-probe`；单元 `remote.test.ts`（四支脚本的静态断言、两个请求头只在调那一支里） |
| DJ-75、DJ-76 | `pnpm run arch` 通过；模块卡照模板填实。直写表造一条在跑、一条排队的，把只读查询的桩接进预检：回「1」，两条都收场后回「0」 | `pnpm run arch`；集成 `deploy-preflight`（加一条）、`data-jobs-worker` |
| RL-35、RL-38（发布规格） | 八种原因各造一个，`data_job_in_flight` 那个：预检 `deployable` 假、`reasons` 恰含它，发起回 409 同一个码；桩回「一条排队、零条在跑」时 `deployable` 真；桩抛错 500、不回 `deployable` 真；队列里有在跑的任务不拦 | 集成 `deploy-preflight`、`deploy-release` |
| DJ-77、DJ-78、DJ-79、DJ-80、DJ-81 | 「端到端」的六步走查；`pnpm run arch` 通过 | 端到端 `data-jobs.spec.ts`（T-0090） |

其余几层：

| 验的是什么 | 在哪一层 |
|---|---|
| 文件名净化、`Range` 的解析（五种写法加越界）、`Content-Disposition` 两种文件名的拼法、清单条目的翻法（六种状态乘两种方向表驱动）、工程回应到 `cause` 的归族、远端路径的拼法（编号不合成式就抛）、四支脚本的静态断言、六个事件名与 payload 形状、调参的缺省值表、配置项的缺省与校验 | 单元测试，不碰数据库 |
| 真实执行器的 `download`：可执行文件换成 `node`——标准输出里流出来的字节一个不差落进本地文件（几 MiB 的随机字节）、超时后进程已收、中止后进程已收；`upload` 既有那条不变 | 集成 `servers-executor`（加两条） |
| 真脚本（`CALL_SCRIPT` 三级工具、`STAT_SCRIPT`、`MKDIR_SCRIPT`、`REMOVE_SCRIPT`）对着本地 HTTP 服务和临时目录跑一遍 | 集成 `data-jobs-probe`（机器上没有 bash 或哪级工具的那条跳过） |
| 迁移空库可重放、重放幂等；第 6 片的 `deploy-preflight`、`deploy-release` 原样全绿（预检多问的那一句没接桩时等于没问） | `pnpm --filter @nexus/api migrate:check`；既有集成测试一条断言不改 |

- 集成测试住在 `apps/api/src/data-jobs-*.integration.test.ts`，公用件 `apps/api/src/testing/data-jobs-stage.ts`：现场（甲、乙、丙、管理员各带登录，一个工程和组，假执行器套假的交接执行器，参考工程起在回环的临时端口上，假定时器，两族路由的小抄，直读两张表和事件）。
- **测试怎么不踩前几片的坑**：等条件用拨表加 `whenIdle()`；参考工程的挂起用注入的定时器计时，拨到时限就收；整包收件用真监听的服务加原始 HTTP（`app.request()` 造不出「发一半就断开」和慢发，同 `git-streaming` 的做法）；起真进程的用例给显式超时并摊开 warn/error（`dumpWarnings`）。
- L2 的集成预算是 420 秒：这一片多十来个文件，估计多四十到六十秒；超了由编排者再裁分层，不在设计里预留。

## 预算

读接口（清单、读一条）p95 ≤ 100 毫秒，写接口（取消、重试）≤ 200 毫秒（任务书 §10.3）：一句带可见性条件的 SQL，加一条事件。

**收件、取件、分片的追加是传输，不是接口**，照 ADR 0007 的写法记例外（收口时写进任务书 §10.3）：整包收件和取件的单次上界是边缘的读写超时加余量，数字留到发布前量，记进 `modules/data-jobs/module.md` 的「实测」。分片的追加每片至多 1 MiB，整片读进内存再追加，按写接口的线量（一句 `stat`、一次追加、一次 `UPDATE`），实现时在集成测试里量，记进模块卡。

一拍（后台，不在请求路径上）：两句只读加领单的事务，毫秒级；一条工单从头到尾至多「30 分钟加两回传输」。

## 卡拆分

两张实现卡，T-0089（后端）、T-0090（页面），已经登记。前端不必等后端整张卡：T-0089 的路由声明和重生成的客户端一落，T-0090 就能开工。**两张的范围不相交**：契约产物、本文、`tasks.json` 归后端那张；页面那一侧实现时定下的、和本文不一样的地方写进 T-0090 的回执，由编排者落笔到本文（「实现后的勘误（页面这一侧）」）。审查卡等这两张之后由编排者定。

| 编号 | 卡 | scope | 验收 | 依赖 |
|---|---|---|---|---|
| T-0089 | 实现：数据工单（后端） | `modules/data-jobs/**`、`modules/deploy/**`、`modules/servers/**`、`modules/projects/**`、`modules/queue/**`、`packages/timers/**`、`packages/api-client/**`、`apps/api/**`、`infra/nginx/edge.conf.example`、`README.md`、本文、`tasks.json` | tasks.json 里那一份 | T-0084 |
| T-0090 | 实现：数据工单（页面） | `apps/web/**`、`packages/ui-kit/**` | tasks.json 里那一份 | T-0084（走通要等 T-0089 的五条路由和重生成的客户端） |

## 不做什么（照规格「明确不做的」）

限流和配额；平台替工程做导入导出；细粒度的进度回报；在契约里加取消、重试的调用；定时任务、依赖、子任务、按工程的并行度；文件内容进库；本机端的出站箱和桌面壳；生产数据对齐开发环境；旧账本的迁移；跨工程的全局面板；页面替工程上传的入口（规格「未确定」，本文不做）。本设计再加：各工程的身份中继；暂存盘上孤儿目录的清扫；服务器上超时后残留交接目录的巡检（「遗留」）。

## 待裁点（2026-12-03，设计代理提给编排者）

每题三样：题面、证据、选项、推荐。2026-12-03 编排者逐题裁决如下，正文已按裁决写定，本节留作记录。

1. **在途的工单挡不挡删除工程。** 题面：删除工程的四句检查（会话、发布、队列）之外，要不要再问数据工单一句。证据：规格「未确定」只说记录按 RL-59 的口径留着；删除能走到事务那一步时启用中的绑定已经没了（设计 08 裁决 2），排队的数据工单下一拍领单就置失败「没有发成过的实例」，不会留下永远等人的死行——队列当时要挡是因为等人的任务永远等人（设计 08 待裁点 3）；在跑的那条随工程的进程收场。选项：a. 不挡，记录比工程活得久（`project_id` 不建外键，同发布记录）；b. 挡，只看在跑的，原因码 `data_job_running`，`project_id` 建「不许删」的外键。← 推荐 a。
   裁决：a（2026-12-03，编排者）。
2. **派工器放哪。** 题面：数据工单的派工器和异常隔离就是队列模块的那三样（`createDispatcher`、`createLogThrottle`、`guarded`，都不含业务）。从哪儿拿。证据：ADR 0006 允许调对方出口，但让数据工单依赖队列模块只为一个定时器，读起来像两条队列没分家；抄一份是三处同形的拷贝（06b 刚把三份假定时器合成一份）。选项：a. 原样搬进 `@nexus/timers`，队列改从包里拿（它的十三个集成文件一条断言不改）；b. 数据工单抄一份，队列不动；c. 队列出口加导出，数据工单 import 队列。← 推荐 a（搬过去那几个函数的测试跟着搬，行为不变）。
   裁决：a（2026-12-03，编排者）。
3. **在服务器上调工程用哪个工具。** 题面：`CALL_SCRIPT` 是一次带 JSON 请求体的 `POST`，要带回状态码和正文开头。证据：探健康那支是三级回退（信创环境缺省未必有 curl，06b 裁决第 3 题）；`wget` 要从它打印的回应头里读状态码，bash 的 `/dev/tcp` 要自己发请求行和几个头。选项：a. 三级回退，同探健康；b. 只用 `curl`，没有就失败、原因说「这台服务器上没有 curl」。← 推荐 a：多三十来行脚本换一条不额外要求服务器装东西的规矩，探测测试照 `deploy-probe` 的写法每级各跑一遍。裁 b 时 README 写明服务器要有 curl。
   裁决：a（2026-12-03，编排者）。
4. **交接的文件传不过去、取不回来，`cause` 归哪一类。** 题面：规格的六个 `cause` 里没有「平台和服务器之间的文件传输失败」。证据：连不上那一族、传不过去、没有发成过的实例，对告警（第 8 片）是同一件事——平台没能和工程完成这次交接；`bad_response` 说的是工程回了话。选项：a. 都归 `unreachable`，`reason` 那句人说清是哪一种；b. 归 `bad_response`；c. 请规格加第七个值。← 推荐 a。
   裁决：a（2026-12-03，编排者）。
5. **取消和重试点一下还是两下。** 题面：规格 DJ-79 定的是「取消点一下；重试点一下」，任务卡 T-0084 的验收写的是「两步确认用 ui-kit 的 ConfirmButton」。证据：取消一条排队的导入会删掉刚上传的文件，要重传；重试没有损失；条款 2 说「危险动作」才两步。选项：a. 照规格，都点一下，失败原因常显；b. 取消用 `ConfirmButton` 两下，重试点一下。← 推荐 a；裁 b 时只换那一只按钮，其余不变。
   裁决：a（2026-12-03，编排者）。
6. **兼容面清单里 `ts` 的时区。** 题面：旧契约写 `YYYY-MM-DD HH:MM:SS`，没写时区；新平台的时间一律是带时区的 ISO。证据：各工程的网页多半把这串原样显示；旧系统多半是平台进程的本地时间（规格没记，读码所见里没有这一条）。选项：a. 平台进程的本地时间，和旧系统在同一台机器上时逐字相同；b. 协调世界时，接入说明写明；c. 给每个工程配。← 推荐 a，接入说明里写一句「这是平台所在机器的本地时间」。
   裁决：a（2026-12-03，编排者）。
7. **「取走」走直链还是经客户端。** 题面：页面取数一律走生成的客户端（铁律 2），可下载要续传、要中文名，得是浏览器直接导航到那个地址。证据：经客户端取成一块再存，整份进内存、续不了；路径字面量可以用生成的 `paths` 类型钉住，改了契约就编译不过。选项：a. 直链，字面量收在一处并用类型钉住（页面其余的取数照旧走客户端）；b. 经客户端取成块再存，放弃续传。← 推荐 a。
   裁决：a（2026-12-03，编排者）。
8. **「暂存已清理」要不要让页面预先知道。** 题面：DJ-78 要「重试点不动，旁边常显」，可 `DataJob` 的十五个键里没有「暂存在不在」。证据：按 DJ-57，收场满 24 小时记录和文件同一轮一起没，所以「记录在、文件不在」只在暂存盘丢了文件的时候出现，极少；点一下被拒（409 `data_jobs_staging_gone`）之后页面就知道了。选项：a. 不加键，点了被拒之后那一行的按钮点不动、句子常显；b. 请规格加第十六个键 `stagingGone`，读清单时 `stat` 一次。← 推荐 a。
   裁决：a（2026-12-03，编排者）。
9. **执行器加 `download`。** 题面：导出的成品要从服务器取回平台，执行器现在只有 `run` 和 `upload`。证据：`run` 的标准输出是按文本收的字符串、整份进内存（上限 64 MiB），二进制文件走它既会坏字节又吃内存；`upload` 的镜像 `cat` 加管道落盘是同一个形状、同一条连接、同一张失败分类表。选项：a. 服务器模块出口只增 `download`；b. 在服务器上把成品编码成文本经 `run` 取回。← 推荐 a。
   裁决：a（2026-12-03，编排者）。

## 对规格的勘误（2026-12-03，随本稿出；编排者同日裁决：四处照写）

四处已经写进规格（都带日期、状态行留了一笔；第一行里「事件一节的引言」和那张事件表是在定稿时补齐的，原先只在模块边界一节带过），这里列明是对应哪一条：

| 规格 | 改了什么 | 为什么 |
|---|---|---|
| 数据工单 DJ-75 一节、事件一节的引言 | 模块名是 `data-jobs`（不是驼峰的 `dataJobs`），事件名 `data-jobs.job.*` | `moduleName`、`eventName` 只认小写字母、数字、连字符，驼峰过不了形状闸；规格自己留了「设计若换了模块名，事件名的头一段跟着改」 |
| 数据工单 DJ-76 | 工单表的工程编号**不建**指向工程表的外键（原文「引用工程表，不许删，不级联」） | 和同一句的后半「工程删了，记录按 RL-59 的口径留着」相抵：RL-59 自 T-0078 起的口径是历史比工程活得久，带「不许删」的外键的话有过工单的工程就删不掉 |
| 数据工单 DJ-33、DJ-34、DJ-39 的验收 | 「拨过清扫后取件 410」「满 24 小时拨一轮清扫：410」「拨过清扫后重试 409」改成「把暂存里的成品、文件直接删掉再取、再重试」；DJ-34 那格后半改成「清扫后成品和记录都没了，再取是 404」。码都不变 | 按 DJ-57，收场满 24 小时的记录和文件在同一轮里一起没——拨过清扫这条工单已经不在库里，回的是 404，到不了这两个码 |
| 发布规格的错误码表 | 加一行 `data_job_in_flight`（409）：发起发布时这个工程有在跑的数据工单 | RL-38 已写「发起回 409 同一个码」，错误码表里漏了这一行 |

## 遗留（不阻塞本片，记在案）

- **一条调用要 ssh 连接开到 30 分钟**，中间没有数据来往：执行器没设 ssh 的保活，中间设备掐不掐这条空闲连接没有量过。真机验收时挂一条满 30 分钟的调用看一眼；掐了的话让脚本每一分钟往标准错误敲一个心跳，或在执行器的参数里加保活（动服务器模块）。
- **超时后服务器上的交接目录没人巡检**：调用没带回工程的回应就失败的那种（超时、连接断了）不清交接目录，重试会盖掉；一直不重试的话那个目录留在服务器上。发布的收尾只管 `releases/`。量出是问题再给清扫加一句「交接目录里工单已经收场满 24 小时的删掉」。
- **暂存盘上没有行的目录没人清**：收口时改名成了、插行失败会删目录；平台恰死在这两步之间就留下一个没有行的目录。只在暂存根下、占盘不碍事；要清的话给清扫加一句「目录没有对应的行就删」。
- **真并发**（DJ-41 的取消撞上领单、两个派工器实例抢同一条）要在真 Postgres 上验，进程内的库把请求串行化了。
- **真实域名下的端到端**（任务书条款 4）、经边缘的一次大上传和一次断点续取、第三条部署前提的真机验收（从外面打工程的数据接口端口打不通），留到发布前。
- 兼容面进接口文档之后，页面用的生成客户端里有九条页面不调的操作；没有机械闸拦着页面去调它们，靠代码审查。
- 收件中的取消在 Windows 上要等写流关掉才删得掉文件；平台所在的 Linux 当场就删。两头行为不同但结果一样。
- `ts` 的时区定的是平台进程的本地时间（裁决 6）：和旧系统在同一台机器上逐字相同，各工程的网页原样显示即可、不做换算。平台迁到别的时区的机器上时这串会跟着变——接入说明里写明「这是平台所在机器的本地时间」。

## 编排者裁决（2026-12-03）

文末九道待裁点**全部采纳推荐**，「对规格的勘误」四处**照写**（模块名 `data-jobs`、工单表的工程编号不建外键、DJ-33、DJ-34、DJ-39 的验收改法、发布规格错误码表加一行）。

1. 在途的工单不挡删除工程：a——记录比工程活得久，`project_id` 不建外键。
2. 派工器放哪：a——`createDispatcher`、`createLogThrottle`、`guarded` 原样搬进 `@nexus/timers`，队列改从包里拿（它的集成文件一条断言不改）。
3. 在服务器上调工程：a——三级回退，同探健康那支。
4. 交接的文件传不过去、取不回来：a——归 `unreachable`，`reason` 说清是哪一种。
5. 取消和重试：a——都点一下，失败原因常显（照规格 DJ-79；取消一条排队的导入可以重传，不算危险动作）。
6. 兼容面清单里 `ts` 的时区：a——平台进程的本地时间，接入说明写一句。
7. 「取走」：a——直链，字面量收在一处并用生成的 `paths` 类型钉住。
8. 「暂存已清理」：a——不加键，点了被拒之后那一行的按钮点不动、句子常显。
9. 执行器加 `download`：a——服务器模块出口只增 `download`。

### 收口之后的两条测试口径（2026-12-04，review-09 三处收口的结论里带的；编排者记）

- 「日志不含暂存根」的 `not.toContain(stagingRoot)` 在 Windows 上是空判（JSON 序列化后反斜杠成对，和路径原文比不上）：真正拦住改坏的是「`code`、`syscall` 在最上层」的形状断言；要把 contain 那条也做实，先把两边反斜杠换成正斜杠再比。Linux（CI）上路径是正斜杠，contain 那条天然有效。
- 收口回 400 的用例只在 Windows 上跑得起来（Linux 上净化后的名字不超过 255 字节，没有自然触发；CI 上跳过）——对应的改坏在 Linux 集成路上会存活，靠 Windows 本机和单元那两条守着。


### 实现后的勘误（页面这一侧，2026-12-04）

实现照本设计落地，以下和上面写的不一样、或是实现时才定下的，同日独立审查（[review-09b-data-jobs-page.md](review-09b-data-jobs-page.md)）逐条裁定，修复轮（五处低级含口径 ③⑦）同日落定，以代码为准：

- **六句失败翻译放 `lib/data-jobs-failure.ts`**，`failure.ts` 只加一句转问（它 377 行，贴着 400 行线；同 `project-docs-failure.ts` 的拆法）。取数与动作另放一个文件 `lib/use-data-jobs.ts`（「文件怎么分」只列了 `lib/data-jobs.ts` 和两个组件）；动作的编排再拆一层不碰 React 的 `runJobAction`（`lib/data-jobs-action.ts`，审查 D-04：仓里没有页面测试库，钩子跑不进单元——两次重取各恰一次由替身钉住）。
- **一行多显示两样**：「收场」时间（`finishedAt` 有才列；取走窗的 24 小时从它起算）和「第 N 次」（`attempt` 大于 1 才显示）。
- **字节数写成 KB/MB/GB、按 1024 进位**，全站同一支 `formatSize`（会话页的附件、工程文档页原用它；审查 D-05 实测两支本就同为 1024 进位、数值相同，差的只是单位名——本文例子「已收 1.2 MiB，申报 3 MiB」读作「已收 1.2 MB，申报 3.0 MB」。GB 一档是这次补的：导出成品上得了 GiB，原先会显示成「1024.0 MB」）。
- **第三种空态**：清单不空、已收场为空时，已收场那块说「最近没有收场的数据工单。」；清单为空时两块各说一句。
- **清单取失败时，原因常显在「在途的」那一块里**：一块失败两块都空着，不拿旧的行冒充现状，下一轮轮询自己回来；那一刻「最近收场的」只有标题。
- **动作成功之后也重取一次**：带回的那条先写进清单（不等下一轮），紧接着重取一次——重试之后派工器立刻领走，不重取的话页面会给着最多 5 秒的「排队」和一个点了会被拒的「取消」。
- **「暂存已清理，请重新上传」只留按钮旁那一句**（审查 D-02，口径 ⑦）：重试被拒 `data_jobs_staging_gone` 时那一行加锁，这一次不记行级失败——这是一个定下来的状态，不是一次刚出的错。锁和那句记在页面的状态里，刷新之后要多挨一下被拒才又锁上。失败翻译表里那一句留着（查表通用）。
- **已取消的导入不给「重试」**（审查 D-01）：取消时后端已删暂存里的文件，重试必被拒；已取消的**导出**不查暂存、照给（规格 DJ-78 同日出勘误）。
- **在途的动作按工单号记成集合**（审查 D-03）：原先只记一个编号，两行同时在途时另一行收场就把这一行的灰也撤了；现在一条收场只撤自己的，同一条在途回拦不发第二个请求。
- **页标题「<显示名> · 数据」**（同工程文档页；浏览器标签页的标题是「数据 · nexus」）。
- **入口「数据」和并排的「文档」同是一个次要按钮**，不是「回会话页」那种幽灵小按钮——并排的两个入口该一个样子。
- **读屏的名字**：按钮和链接带着文件名（「取消 <文件名>」「重试 <文件名>」「取走 <文件名>」），两块各是一个带名字的区域，清单是带名字的列表。
- **导出没完成时不说字节数**（完成的导出说「成品 <大小>」）。
- **`data_job_in_flight` 两句并存**：确认卡里逐条显示的那句在 `lib/deploy.ts` 的 `REASON_SENTENCES`；失败表里这一句是发起发布那一下被 409 拒时接住的。失败翻译那张表里这一行的括号「服务器页的确认卡里逐条显示」说的是前一句。
- **已收场那块至多 50 条**（接口的缺省，规格 DJ-24），页面不传 `limit`。
- **端到端比六步多三条**：5b 暂存被清后的重试、窄窗口、还没有工单的工程。第 1 步不断言中间态（排队、在跑各只停一拍），改用「让导入挂住」在第 4、5 步钉「在跑」「排队」；「5 秒内」的读数记在注解里。
- **假工程网页的挂法**：`E2E_PROJECT_PORT` 加页面服务器的开发代理（`vite.config.ts`，不设变量这条代理不存在），同一浏览器上下文的两个标签页共享 cookie；现场名带本轮时间戳，重试的那一轮带尝试序号。
