# 模块卡：数据工单：导入导出的收件、排队、派工、取件、清扫（data-jobs）

| 项 | 内容 |
|---|---|
| 名字 | `@nexus/data-jobs`（事件上的 `source`、目录名都是 `data-jobs`：驼峰过不了模块名和事件名的形状闸） |
| 一句话 | 数据工单：各工程往平台传文件（导入）、从平台取工程产出的文件（导出）——平台收件、排队、派给工程的数据接口、取件、清扫 |
| 2026-12-03 | 随 T-0089 建模块（设计 09，规格 `docs/spec/data-jobs.md` DJ-01 到 DJ-81）：两族路由（页面一族五条、兼容面九条）、两张表一条迁移、六个事件、工人（按需醒来的派工器）、暂存盘、启动对账、清扫、对发布模块和工程模块的只读出口。页面（工程下的「数据」页）归 T-0090，本卡不做 |
| 2026-12-03（晚） | 独立审查（T-0102）之后修回八处：请求体文件挪进工单目录下平台自己的子目录 `.nexus/`（文件名恰是 `request.json` 的导入原先被盖掉）、文件名上限改按 UTF-8 字节、收口改名没成回 400 不卡会话、跑步骤以领单记下的那台为准、bash 那一级先起读回应的那一支、平台日志不带交接目录和主机；补了备目录、收件中不派、事件形状闸接线、预检桩抛错四处用例。设计 09 同日有勘误 |
| 2026-12-04（凌晨） | 续上：领单没对上（`lost`）的那一条这一拍也不再取——取排队的和领单的两句哪天对不上，一拍也不空转（审查 D-04 的改坏实弹）；形状闸多一个只给集成测试的探针 `emitThroughGate`（审查 D-05），事件集成里对着真的库和事件日志再钉一遍 |
| 2026-12-04（复核后） | 复核（T-0102）新出的三处低级修掉：`.nexus` 在 Windows 上的短名 `NEXUS~1` 这一族也算保留名；平台自己出的错进日志只留 `code`、`syscall`、类名（收口改名没成、工单的收场、清交接目录碰上别的错三处）；「出口另导出」一行去掉没有导出的 `handoffRequestFileOf` |

## 职责

管「一次导入或导出的一生」：收件（整包、分片）→ 排队 → 派工（把文件放进工程所在服务器的交接目录、在服务器上调工程的数据接口、导出再把成品取回）→ 完成 / 失败 / 已取消，以及人取走导出的成品。状态只在库里的两张表；文件留在平台管的暂存盘上，暂存盘不是事实源。

两族路由共用同一份用例：兼容面（`/api/datajobs…`，九条）只是 `compat.ts` 一层翻译——成功体和状态码照旧契约，失败体是平台统一的形状。页面一族（`/api/v1…`，五条）是给平台自己的页面的。

对工程模块只问三样只读的：看不看得见（`canSee`）、短名换编号（`bySlug`）、调用者看得见的工程全集（`list`）。对发布模块只问一样：这个工程最近一次发成的绑定在哪（`deployedTargetOf`）。对服务器模块认出口上的 `connectionOf`、`factsOf` 和执行器（送文件、取文件、四支脚本共用那一个无状态的实例）。对身份模块零运行时调用。对队列模块零 import——派工器那件东西（定时器、互斥、叫醒、关停、异常隔离）从基础包 `@nexus/timers` 拿（2026-12-03 随本卡从队列模块搬过去）。这几个模块对本模块都零 import，反向的接线全在应用层（`apps/api/src/data-jobs-module.ts`）。

不管：页面；工程怎么知道自己页面前的这个人是谁（身份中继归环境的部署件，本卡只在边缘模板里留位）；部署件；暂存盘上「没有行的目录」的孤儿清扫；整包收件的限流和配额（规格明确不做）；协作式取消（契约里没有让工程中止的调用）。

## 公开接口

- `createDataJobsModule(deps)` → `{ bindings, service, handoff, sweeper }`：交给应用挂载的东西。`deps`：`db`、`eventLog`、`canSeeProject`、`bySlug`、`visibleProjects`、`deployedTarget`、`servers`（`Pick<ServersService, "connectionOf" | "factsOf">`）、`executor`、`stagingRoot`（配置项 `DATA_JOBS_ROOT`，启动时已建出来），可选 `repo`、`timers`、`log`、`now`、`tuning`。环境变量零新增：都由应用层配好递进来。
- 用例（`service.`，门面只做分派）：

  | 用例 | 做什么 |
  |---|---|
  | `list(caller, projectId, settledLimit)` | 页面一族的清单：在途的全部（排队按序号、其后在跑、再其后收件中）加已收场的至多 `settledLimit` 条、新的在前；看不看得见按工程一条判定，看不见回 undefined |
  | `get(caller, jobId)` | 读一条；不存在和看不见都回 undefined（处理函数翻成 404） |
  | `cancel(caller, jobId, traceId)` | 一条带条件的更新：还是收件中或排队才改；对不上回 `rejected`（`running` / `settled` 两种 409）。事务之后删暂存里的文件 |
  | `retry(caller, jobId, traceId)` | 只有失败、已取消的能重试；导入要暂存里的文件还在（不在 `staging_gone`）；置回排队、清原因、尝试次数加一，发 `queued`（带 `actorId`） |
  | `runningCount(projectId)` | 给发布预检的只读查询：这个工程在跑的几条——只数在跑的，不看排队和收件中的 |
  | `canSeeProject`、`bySlug`、`visibleProjects` | 透传工程模块的三样 |
  | `bySeq(seq)` | 兼容面的整数编号换行 |
  | `listVisible(projectIds, limit)` | 兼容面的清单：先按看得见的工程滤、再按序号新的在前截 `limit` 条，一句 SQL |
  | `receive(input)` | 整包收件：先开单（收件中）→ 一块一块落盘 → 收齐置排队 |
  | `enqueueExport(caller, input)` | 开一行排队的导出工单 |
  | `enqueue(row, traceId, actorId)` | 开一行排队的工单（测试和平台内的场合） |
  | `sessions.begin / probe / append / finish / abort` | 分片会话的五个动作（都先问调用者看不看得见这个会话的工程） |
  | `download(jobId, rangeHeader, signal)` | 取件：先 stat 定状态码，再一块一块回（一块至多 64 KiB） |
  | `wake()`、`reconcileAtBoot()`、`sweepNow()`、`start()`、`shutdown()`、`whenIdle()`、`state()` | 叫醒一拍；听端口之前的对账（在跑的回排队、收件中的置失败）加清扫一轮；跑一轮清扫；关停（先停派工器、再停清扫，不改任何工单的状态）；测试等的空闲 |

- 路由（声明在 `routes.ts`、`compat-routes.ts`，纯数据；访问级别都是 user，鉴权只有会话 cookie）：

  | 方法与路径 | 作用 |
  |---|---|
  | `GET /api/v1/projects/{projectId}/data-jobs` | 页面一族的清单 `{ dataJobs: DataJob[] }`（`DataJob` 恰好十五个键） |
  | `GET /api/v1/data-jobs/{dataJobId}` | 读一条 `{ dataJob }` |
  | `GET /api/v1/data-jobs/{dataJobId}/download` | 取件：200 / 206 字节流，可以带 `Range` |
  | `POST /api/v1/data-jobs/{dataJobId}/cancel`、`…/retry` | 取消、重试：200 `{ dataJob }` |
  | `POST /api/datajobs?app=&filename=` | 兼容面：整包上传，200 `{ ok, job, size }` |
  | `GET /api/datajobs?app=&limit=` | 兼容面：清单 `{ jobs }`（条目十个键，`ts` 是平台本地时间） |
  | `POST /api/datajobs/export?app=&filename=` | 兼容面：请求导出，200 `{ ok, job }` |
  | `GET /api/datajobs/{job}/download` | 兼容面：取件（同上；不是已完成的导出回 400，照旧契约） |
  | `POST /api/datajobs/chunk/begin`、`GET /api/datajobs/chunk`、`POST /api/datajobs/chunk`、`POST /api/datajobs/chunk/finish`、`POST /api/datajobs/chunk/abort` | 兼容面：分片会话的五个动作 |

  看不见：页面一族一律 404、一句「没有这个数据工单或工程」（和编号不存在逐字相同）；兼容面一律 403 `auth_forbidden`，没登记的工程短名 404。

- 失败码八个（`codes.ts`）：`data_jobs_not_cancellable`、`data_jobs_not_retryable`、`data_jobs_staging_gone`、`data_jobs_not_ready`（前三个 409；`not_ready` 页面一族 409、兼容面 400）、`data_jobs_artifact_gone`（410）、`data_jobs_range_not_satisfiable`（416）、`data_jobs_chunk_offset_mismatch`（409）、`data_jobs_chunk_too_large`（413）。后三个是两族的失败体都要有码才补的（规格的错误码表没列、状态码表列了）。找不到、形状不合、没登录、没权限是全平台已有的四个。

- 出口另导出：`dataJobsContract`、`dataJobsCompatContract`、`dataJobsErrorCodes`、`DEFAULT_TUNING`、`PARAMS_MAX_BYTES`、`createDataJobsRepo`、`ensureStagingRoots`、`sanitizeFilename`、六个事件常量与 `payloadSchemas`、契约的式子（`dataJobSchema` 等）、四支脚本的常量与 `handoffDirOf`、`remoteCommand`、`scriptOf`、`INGEST_PATH`、`EXPORT_PATH`；测试件 `createProjectServer`（按契约独立写的最小参考工程）、`createFakeHandoffExecutor`（假的交接执行器）、`emitThroughGate`（形状闸的探针，只给集成测试）。

## 文件

| 文件 | 放什么 |
|---|---|
| `index.ts` | 唯一出口：装配、十四条路由的绑定、结果翻话、导出 |
| `routes.ts`、`schemas.ts` | 页面一族五条的声明；请求与回应的形状（`DataJob` 十五键） |
| `compat-routes.ts`、`compat-schemas.ts` | 兼容面九条的声明；照旧契约冻结的成功体形状、查询串与路径参数 |
| `compat.ts` | 兼容面这一层翻译里纯函数的那一半：行翻成清单条目、进度、`ts`、业务参数剥键 |
| `codes.ts`、`events.ts` | 八个失败码；六个事件与 payload 形状（严格对象，发出前过形状） |
| `service.ts` | 门面，只做分派（147 行，不到 300 行的线） |
| `shared.ts` | 依赖与结果的形状、上下文（`emit`、`report`、`wake`）、`Caller`、时长与上限的缺省 |
| `receive.ts` | 整包收件（先开单、一块一块落盘、进度落库、收齐置排队、收不全置失败）；导出入队 |
| `sessions.ts` | 分片会话的五个动作和会话内的一次一片（每个会话一条互斥链） |
| `jobs.ts` | 清单、读一条、取消、重试、开出一行排队的工单、给预检的计数 |
| `download.ts` | 取件的用例：结果五种，由处理函数按族翻话 |
| `http-files.ts` | `Range` 解析、`Content-Disposition`、文件流（一块至多 64 KiB） |
| `staging.ts` | 暂存盘的布局、文件名净化（至多 255 个 UTF-8 字节，`.nexus` 和它的 Windows 短名 `NEXUS~1` 这一族保留）、路径的拼法（请求体文件在 `.nexus/` 子目录）、删除、收口时的一次改名 |
| `call.ts` | 一条工单的步骤 ② 到 ⑨ 和失败的收场；以领单记下的那台为准；清交接目录失败、调工程被拒时日志只记类别和退出码 |
| `dispatch.ts` | 派工器：领单的事务、并发、一拍只读库、在途调用的登记表、关停；领单没对上的那一条这一拍不再取 |
| `sweeper.ts` | 清扫（过期会话、收场满 24 小时的记录和文件、至多 500 条），一轮约下一轮 |
| `reconcile.ts` | 启动对账：在跑的回排队、收件中的置失败 |
| `sentences.ts` | 原因那句人话、工程回应到 cause 的归族、各步失败的翻法、错误进日志时留哪几样（纯函数） |
| `remote.ts` | 四支脚本常量（`MKDIR`、`CALL`、`STAT`、`REMOVE`）、交接路径的拼法、两个请求体的拼法 |
| `repo.ts`、`repo-sessions.ts`、`schema.ts` | 这个模块唯一写 SQL 的地方（分片会话那几句在 `repo-sessions.ts`）；两张表 |
| `testing/project-server.ts` | 最小参考工程：按契约独立写的 HTTP 服务，只认两个请求头，记下每次调用，可按预设演回应；写成品前不替平台建目录 |
| `testing/fake-handoff.ts` | 假的交接执行器：认得出四支脚本和两个传文件命令，交接目录落真目录，「调」那一步真的发 HTTP；传文件时父目录不在就失败、不替平台建目录；三类记录带共用的次序号 |
| `testing/shape-gate.ts` | 形状闸的探针（只给集成测试）：按装模块时的同一段接线在调用者给的事务里发一条事件，不合形状的在写之前抛 |
| `*.test.ts` | 文件名净化、路径、`Range`、`Content-Disposition`、清单条目的翻法、脚本常量的静态断言、事件形状、cause 归族、缺省值（不碰数据库） |

集成测试住在 `apps/api/src/data-jobs-*.integration.test.ts`（照规格 DJ 编号逐条）、`deploy-preflight-datajobs`、`servers-download`；契约测试 `data-jobs-contract.test.ts`（只读接口文档）、对拍 `data-jobs-contract-roundtrip.integration.test.ts` 和 `data-jobs-contract-failures.integration.test.ts`（照规格抄的那份形状在 `apps/api/src/testing/data-jobs-contract-shape.ts`，不依赖测试框架）；公用件在 `apps/api/src/testing/data-jobs-stage.ts`（现场）、`data-jobs-read.ts`（直读两张表、直写造现场）和 `data-jobs-http.ts`（以某个人的身份打两族路由的小抄、取件的回应）。

## 一条工单的步骤

派工器不是线程，是一个按需醒来的定时器（`createDispatcher`，基础包 `@nexus/timers`）加一张在途调用的登记表。有排队的工单时每秒一拍，拍完再约；收齐、收口、导出入队、重试、启动对账之后叫醒一拍（经一只 0 毫秒的定时器）；一条都没有时不约定时器。全平台同时至多 N 条在跑（缺省 1）。

1. **领**（一个事务）：数在跑的 → 按序号取第一条排队的 → 核对它还是排队才置在跑、记开始时刻和服务器、发 `started`。取不到目标（没有发成过的绑定、没配连接档案……）就在同一个事务里置失败（`unreachable`，一句人话），不碰执行器。
2. **备目录**：`mkdir -p <应用根目录>/<工程编号>/data-jobs/<工单编号>/`（导出时它就是 `out_path` 的父目录）和它下面的 `.nexus/`（请求体文件的子目录）。
3. **送文件**（导入）：暂存里的文件经执行器放进交接目录。
4. **送请求体**：本地在工单目录的 `.nexus/` 下写一份 `request.json`、传到交接目录的 `.nexus/request.json`、本地那份删掉（不和上传的文件同一层）。
5. **调**：在服务器上向回环上的工程数据接口发一次 `POST`（curl、wget、bash 的 `/dev/tcp` 三级回退），正文在前、状态码在最后一行；工程的原文连同工单编号只进日志。bash 那一级先起读回应的那一支、再发请求头和请求体：工程没读完请求体就回话并断开时照样拿得到状态码。
6. **看成品**（导出）：`stat` 交接路径，不在或空是 `no_artifact`。
7. **取回**（导出）：成品经执行器的 `download` 落进暂存，字节数记进 `size`。
8. **清交接目录**：成了也清；失败了、且工程给过确切回应的，也清；没带回确切回应的不清（工程可能还在读）。
9. **收场**（一个事务）：置完成、发 `succeeded`；导入的暂存文件在事务之后删，导出的成品留着给人取。

② 到 ⑧ 里哪一步失败都走同一个收场：置失败（cause 按归族）、发 `failed`。一串 `await`，不留线程；每条远端命令都带着这条调用的中止信号。关停时看到中止就直接返回、不写任何状态，在途那条停在排队或在跑，留给启动对账。

连接档案和应用根目录按**领单时记下的那台**取；发布绑定再读一遍只为拿端口，读到的不是那一台就按 `unreachable` 失败（「工程的数据接口此刻不在领到这台工单时记下的服务器上了，请重试」），不派到行上没记的服务器上去。

平台日志里不带交接目录的值和连接档案里的主机：清交接目录失败、调工程那一步执行器自己拒绝（连不上、超时、脚本非零退出）时只记错误的类别和退出码，不记执行器的命令和标准错误；工程回应的原文照旧连同工单编号、状态码进日志。

## 事件

都走事件日志，`source` 是 `data-jobs`，`subject` 是工单编号。由人触发的写事件带 `actorId`（操作者）和该请求的 `traceId`（等于响应头的请求号）；派工器、清扫、启动对账发的两样都不带。发事件和写库在同一个事务里；payload 全是严格对象，发出前先过形状，多一个键当场抛——路径、工程的原文、业务参数靠这道闸进不了事件。闸是接着的这件事有用例钉着：单元用例拿上下文的 `emit` 发一个多键的 payload 断言它拒绝，事件集成里对着真的库和事件日志经探针 `emitThroughGate` 再走一遍。

| 事件 | 什么时候发 | payload |
|---|---|---|
| `data-jobs.job.queued` | 开出工单（收齐、收口、导出入队）；重试也发（`attempt` 大于 1、带 `actorId`） | `dataJobId`、`projectId`、`kind`、`filename`、`attempt`、`actorId` |
| `data-jobs.job.started` | 派出，置在跑 | `dataJobId`、`projectId`、`kind`、`attempt` |
| `data-jobs.job.succeeded` | 完成 | `dataJobId`、`projectId`、`kind`、`size`、`durationMs` |
| `data-jobs.job.failed` | 失败（派工失败、收不全、调工程没成） | `dataJobId`、`projectId`、`kind`、`cause`（`not_connected`、`bad_response`、`timeout`、`unreachable`、`no_artifact`、`short_read` 六者之一） |
| `data-jobs.job.canceled` | 取消 | `dataJobId`、`projectId`、`kind`、`actorId` |
| `data-jobs.job.interrupted` | 启动对账处置了一条在途的 | `dataJobId`、`projectId`、`kind`、`outcome`（`requeued`、`failed`） |

订阅：无。清扫删记录不发事件。

## 拥有的表

| 表 | 存什么 |
|---|---|
| `data_jobs` | 工单行：编号（UUID）、`seq`（库发的全平台递增整数，兼容面上的工单号）、工程编号（只存编号、**不建外键**，2026-12-03 勘误：历史比工程活得久）、`kind`、净化过的 `filename`、`status`（收件中、排队、在跑、完成、失败、已取消）、`size`、`declared_bytes`、`reason`、`params`（导出的业务参数，JSON）、开单的人、最后动手的人、`attempt`、服务器编号和发成那一刻的服务器名、三个时刻 |
| `data_job_sessions` | 分片会话行：编号（32 位十六进制）、工程编号（不建外键）、`filename`、申报长度、开的人、建的时刻、最近活动时刻。已收到的字节不在表里：盘上的数据文件是真相 |

约束与索引：`kind`、`status` 的 CHECK，`attempt ≥ 1`；`seq` 唯一；`(status, seq)`、`(project_id, seq)`、会话的 `last_active_at` 三个索引。暂存盘的布局：`<暂存根>/jobs/<工单编号>/<文件名>`、`<暂存根>/jobs/<工单编号>/.nexus/request.json`、`<暂存根>/sessions/<会话编号>/data`；路径都由编号和净化过的文件名拼出来，拼不出暂存根以外的位置。

迁移：`apps/api/drizzle/0018_data_jobs.sql`（drizzle-kit 生成，`--name data_jobs`，`migrate:check` 过）。

## 时长与上限的缺省（`DEFAULT_TUNING`，都能从构造参数换）

一拍 1 秒、并发 1、调工程至多 30 分钟、传文件至多 10 分钟、一步至多 30 秒、一片至多 1 MiB、收件进度 5 秒落一次库、会话 12 小时没活动过期、收场的留 24 小时、至多留 500 条、清扫 60 分钟一轮、关停等在途 2 秒；页面清单已收场一段缺省 50 条（至多 200），兼容面清单缺省 100 条；导出的业务参数至多 16 KiB。数值都是初值，规格「未确定」，量过之后再调。

## 规格没写到、实现时定下的

- **取目标在领单的事务之前**（偏离设计稿的「在领单的事务里」，设计 09 已勘误）：取目标要走发布模块、服务器模块自己的只读查询，进程内的库只有一条连接，放在事务里会和事务互相等死（集成测试第一次跑实弹）。发布模块发起时也是先读 `factsOf` 再开事务。领单的更新仍带状态条件；跑步骤时以领单记下的那台为准（2026-12-03 审查 D-07）：连接档案、应用根目录按它取，发布绑定再读一遍只为拿端口，读到的绑定不是那一台（这几毫秒里被人停用或改到另一台）就按 `unreachable` 失败、请重试，工单行上记的始终是真正去过的那台。
- **领单没对上（`lost`）的那一条这一拍也不再取**（2026-12-04，审查 D-04 的改坏实弹）：取排队的只取排队的，领单那句带条件的更新是第二道保险；两句哪天对不上（比如改坏取排队那一句、让它多取收件中的），原先这一拍每轮都把它取出来、又领不到，一拍空转不结束，测试的收尾也跟着挂住。现在和出错的同样跳过，这一拍照样结束，下一拍它重来。
- **请求体文件不和上传的文件同一层**（2026-12-03 审查 D-01；2026-12-04 复核新出的问题 1：`.nexus` 在 Windows 上的短名 `NEXUS~1` 这一族——`nexus~` 后面跟数字——也算保留名，开着短名的卷上往 `<交接目录>/NEXUS~1` 传文件就是往这个子目录上写；`NEXUS`、`.nexus~1` 这些不是短名的不动）：本地和服务器上都在工单目录的 `.nexus/request.json`。上传的文件名净化过、不含分隔符，落不进子目录；`.nexus` 这个名字保留给平台（不分大小写、尾部的点不算），上传的文件叫它就换成 `upload.bin`。文件名恰是 `request.json` 的导入，交给工程的仍是上传的那个文件，失败后暂存里的原文件也还在、能重试。
- **文件名的上限按 UTF-8 字节算**（2026-12-03 审查 D-06；规格 DJ-13 写的是码点，设计 09 已勘误）：至多 255 个字节、在码点边界上切——文件系统认的是字节，255 个汉字是 765 字节。收口时改名仍没成（文件系统自己的限制，比如 Windows 不收的名字）回 400、一句说实话的原因，会话和数据文件留着、能放弃，不回 500。整包收件写盘没成、错误码是 `ENAMETOOLONG` 时原因也说名字存不下，不说磁盘。
- **一拍里领单出了错的那一条跳过、接着取下一条**（规格 DJ-53「不拖死别的」）：`firstQueued(ex, exclude)` 带上这一拍里出过错的编号；下一拍它们重来。同一个错连着出现，日志限流同队列（前 3 次每次都记，之后每 10 次记一次）。
- **续传的四个动作也问可见性**（规格 DJ-58、DJ-59「判据同源」）：探测、追加、收口、放弃先看调用者看不看得见这个会话的工程，看不见回 403 `auth_forbidden`。会话编号是猜不到的随机数，但既然提、看、取、取消、重试都问同一个判据，续传不例外。
- **「满 12 小时」「满 24 小时」按 `<=` 算**：最近活动时刻、收场时刻恰好等于界限的也算过期。
- **整包收件没有申报长度**（请求没带 `Content-Length`，比如分块传输）：申报长度记 0，收齐不核长度；流中断落了多少算多少，原因里「收到 N 字节」是平台真落盘的字节数（一个很小的请求连同结束标志一起到时，服务端读到之前流就被判中断，N 是 0）。
- **没有专门一句的错**（平台的数据库、文件系统出的）：原因只说「平台处理这条工单时自己的一步没有成，请重试」，归 `unreachable`，日志里只记 `code`、`syscall`、类名；不说成是服务器上的哪一步。完成的写入抛错、跟着来的失败写入也抛时，状态停在在跑，留给启动对账。
- **收件途中被人取消**：工单是已取消，收下的字节没有入队；只关了写端的客户端还读得到 400。
- **收齐、收口的写入抛错时回 500，状态停在收件中**（或会话留着）：启动对账会把收件中的置失败、删文件。
- **失败码八个**：规格的错误码表列了五个，取件的 `Range` 越界（416）、追加时偏移不等（409）、一片超上限（413）三种两族的失败体都要有码，补了 `data_jobs_range_not_satisfiable`、`data_jobs_chunk_offset_mismatch`、`data_jobs_chunk_too_large`；状态码照旧契约。
- **导出的交接目录就是 `out_path` 的父目录**（一次 `mkdir -p`，三层不存在也成）。
- **兼容面的 `progress.phase`**：导出——排队、在跑、失败、已取消都是 `exporting`，完成是 `ready`；导入失败或已取消的按有没有派出去过分 `queued` / `ingesting`。
- **`wget` 那一级把超时和连不上都报成 4**，分不开：按连不上（退出 3）落定，兜底的是执行器自己的时限（30 分钟）。
- **bash 那一级先起读回应的那一支**（2026-12-03 审查 D-08）：读回应的 `cat` 放到后台、落进请求体文件旁边的 `.response` 文件，再发请求头和请求体（写失败不算错），最后等它收尾、读文件、删文件。原先「发完再读」：工程没读完请求体就回话并断开（没接入的 404、认不得请求头的 401）时，往已经关掉的连接里写请求体，连接被复位、回应跟着丢，报成「连不上工程的数据接口」。在 Windows 的 Git Bash 上复现过：空载时旧写法 20 次里 20 次拿不到、新写法 35 次里 35 次拿到；2026-12-04 机器有负载（单次最长 2.7 秒）时又跑三遍，旧写法 63 次里 63 次拿不到、新写法 63 次里 63 次拿到。Linux 上没有实跑。
- **平台日志不带交接目录的值和主机**（2026-12-03 审查 D-09；任务卡第 7 条比规格严）：清交接目录失败只记 `step`、类别、退出码和工单编号；调工程那一步执行器自己拒绝时同样只记类别和退出码，不记标准错误原文（里面可能有 ssh 的主机、服务器上的路径）。代价是排障时看不到那两步的 ssh 原文。平台自己出的错是同一个口径（2026-12-04 复核新出的问题 2）：收口时改名没成、工单的收场、清交接目录碰上执行器之外的错，日志只记 `code`、`syscall`、类名和工单或会话编号，不带消息、路径、调用栈（里面是暂存盘上的位置）；清扫那一轮没跑完的那行还照旧记整条错。
- **页面一族读一条回 `params`**（规格「几样形状」的十五个键之一）：调用者自己给的业务参数回给它；事件里不带。
- **取消在跑的不中止那次调用**（规格 DJ-37）：回 409，参考工程/工程的那次调用照常跑完。
- **暂存盘上「没有行的目录」不扫**（设计 09 的遗留）。

## 验证（2026-12-03 起，开发机 Windows 11、进程内的库；12-04 凌晨审查后重跑）

单元测试六个文件 56 条（不碰数据库；审查后补了文件名按字节、保留名、请求体文件的路径、bash 那一级的先后、事件形状闸的接线）；发布模块单元测试十个文件 167 条（多一个文件 3 条：预检问「在跑的数据工单」时桩抛错往上抛）。契约测试 `data-jobs-contract` 10 条（只读接口文档）。集成测试十六个文件 104 条（另有 1 条本机跳过），分四批跑，按文件的条数：worker 15、guards 7、chunks 13（含 1 条只在 Windows 上跑：名字里带 `*?` 时收口回 400）、receive 7、list 6、export 3、actions 7、download 8、events 7、dispatcher 10、lifecycle 3、contract-roundtrip 4（对拍）、contract-failures 1（每条路由的每种失败）、probe 7（真脚本对着参考工程；另有 `wget` 那一级 1 条本机没有工具，跳过，持续集成上跑）、deploy-preflight-datajobs 3、servers-download 3（真实执行器、node 顶替 ssh）。

改坏就红（2026-12-04，最终代码上）：审查者点名的四处——拿掉备目录（23 条红）、关掉形状闸（事件集成 1 条红、单元 1 条红）、领单多取收件中的（收件 1 条红）、去掉预检那一句（1 条红）；本轮自己出的六处——请求体文件放回同一层（4 条红）、清交接目录失败的日志带原文（1 条红）、不核对领单那台（1 条红）、文件名按码点截（单元 1 条、集成 2 条红）、bash 那一级改回先发后读（静态 1 条、真跑 1 条红）、预检吞掉桩抛的错（1 条红）。共十三处各红一次再复原：逐处 SHA 一致，整轮前后代码的 diff 哈希不变。复核后补的四处（2026-12-04）：去掉短名保留（单元红、收件集成红）、收口日志记回原文（分片集成红，是只在 Windows 上跑的那条）、工单收场日志记回原文（生命周期集成红），也都红过。

既有各组（`deploy-preflight`、`deploy-release`、`boot`、`shutdown`、`servers-executor`、`servers-executor-stdin`、`servers-guards`）和队列模块的十三个集成文件，一条断言没改、全绿。

真机上经边缘的一次大上传、断到一半的 `Range` 续取、挂满 30 分钟的调用，留到发布前。

## 不做什么

- 不做页面；不替各工程实现身份中继；不做部署件。
- 不给整包收件设上限、不做限流和配额；不做协作式取消；不自动重试失败的和已取消的。
- 不读发布模块的表、不读身份模块的表、不读队列模块的表；不 import 这三个模块（依赖方向检查拦）。
- 不自己读环境变量、不自己起线程。派工器和清扫的定时器都经构造参数 `timers` 设与清、句柄记在模块里、真实现 unref、关停清掉。
- 响应、事件、读表的原因里不出现暂存根、交接目录、工程的原文、业务参数的值（事件里）；工程的原文只进日志。
