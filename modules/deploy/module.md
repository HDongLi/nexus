# 模块卡：发布：工程绑到服务器、七步发布与自动回退、健康与待发布、自动发布、一键回退（deploy）

| 项 | 内容 |
|---|---|
| 名字 | `@nexus/deploy` |
| 一句话 | 发布：工程绑到服务器、七步发布与自动回退、健康与待发布、自动发布、一键回退 |
| 2026-11-29 | 由模块模板生成。下面每一节都要填实，填不出来的那一节就是还没想清楚的地方 |
| 2026-11-30 | 随开发面重置第 6 片第二波（T-0052）填实：十二条路由、三张表、部署声明、七步与两种失败、时限、探测与待发布、自动发布、一键回退、启动对账与关停、十个事件、假服务器。以[规格](../../docs/spec/release.md) RL-22 到 RL-59、RL-60 到 RL-63 里归发布模块的部分为准，落在哪见[设计 06b](../../docs/changes/2026-11-26-dev-face/design-06b-deploy.md) |

## 职责

管「把一个工程的某个提交发到一台服务器上，并且知道线上现在怎么样」。管理员把工程绑到服务器（一条绑定），看得见这个工程也看得见这台服务器的人就能点发布：平台从要发的那个提交里读工程自己写的部署声明（`nexus.deploy.json`，随提交走），在服务器上走七步——取码、构建、迁移、切换、重启、健康检查、收尾。切换之前失败线上没动；切换之后失败自动切回上一版。一次发布是一条异步的状态机，不占线程；状态全在库里，平台死了启动时对账。

绑定上带着健康（七种取值）和待发布，由每 60 秒一轮的探测算好存库，读路由只读库、不探远端、不跑 git。开了自动发布的绑定，默认分支前移后 60 秒内自己发；一键回退发的是这台服务器上上一次发成的那个提交。

对服务器模块只认出口上的四样：`canSee`（看不看得见一台服务器）、`connectionOf`（连接档案）、`factsOf`（连接档案和应用根目录）、`recordReachability`（探测顺带验活），外加它的 `Executor`（跑命令、传文件）。对工程模块只问 `canSeeProject`、`projectRepoPath`，读它的裸仓（只读）。环境变量零新增：部署钥匙、执行器、裸仓的根、数据目录都是应用层的配置，模块只认构造参数。

不管：服务器登记、连接档案怎么连（服务器模块）；工程自己的配置（平台不往仓库放工程配置，要可发布得工程自己写声明）；真连远端机器的验收（集成测试全用假执行器和假服务器）；页面上怎么画（第 6 片第三波）。

## 公开接口

- `createDeployModule(deps)` → `{ bindings, service, runner, prober }`：交给应用挂载的东西。`deps`：`db`、`eventLog`、`canSeeProject`、`servers`（上面那四样）、`executor`、`git`、`repoPathOf`、`dataDir`；可选 `repo`、`timers`（缺省 `createRealTimers`，来自 `packages/timers`，每个都 unref）、`log`、`now`、`tuning`（测试换桩：时长都能替换，七步的时限可以只换其中几步）。
- 用例（`service.`）：

  | 用例 | 做什么 |
  |---|---|
  | `listBindings(caller, filter)` | 看得见工程也看得见服务器的绑定，每条带健康和待发布。只读库 |
  | `createBinding(caller, input, traceId?)` | 绑。已绑回已有的那条；回 `created`、`existing`、`invalid`（工程或服务器不存在，库的外键拒绝的）。建完立刻算一次待发布 |
  | `setAutoRelease`、`setEnabled(caller, id, value, traceId?)` | 改开关、停用、恢复。值没变不写、不发；回 `ok`、`not_found`。恢复时健康回 `unknown`、清掉上次探测的时刻（没发成过的回 `not_deployed`） |
  | `removeBinding(caller, id, traceId?)` | 移除。这条绑定上有在途的发布回 `in_flight`（库的引用约束拒绝的）；发布历史不删，历史行的 `bindingId` 随约束置空 |
  | `preflight(caller, id, mode, traceId?)` | 预检（`release` 或 `rollback`）：七样，原因七种码按次序只回第一个；远端只跑一条 `true`，至多 10 秒 |
  | `startRelease(caller, id, traceId?)`、`rollback(caller, id, traceId?)` | 发起：同一个事务里核对现状再落记录、发事件；回 `ok`、`rejected`（带原因码、一句人话、预检实际读到的提交）；看不见回「没有」 |
  | `listReleases(caller, filter)` | 发布记录清单：新的在前，一页 50 条，游标翻页；游标不是已有的编号回 `bad_cursor` |
  | `getRelease(caller, id)`、`readLog(caller, id, after)` | 读一条（带七步）、按游标读日志（一页 200 行） |
  | `onMerged(projectId, commit)` | 合入成功那一刻的组合根接线（会话模块的 `onMerged` 接过来）：重算待发布、查自动发布。关停之后不接 |
  | `reconcileAtBoot()` | 听端口之前：原始输出的日志轮换一遍，再处置每条在途的发布 |
  | `start()`、`shutdown()`、`whenIdle()`、`state()` | 启动后看一眼要不要约第一轮探测；关停先停探测再停在途的发布、不改任何发布记录的状态 |

- 路由（声明在 `routes.ts`，操作名就是用例）：

  | 方法与路径 | 访问级别 | 作用 |
  |---|---|---|
  | `GET /api/v1/bindings` | user | 绑定清单（可按工程、服务器过滤） |
  | `POST /api/v1/bindings` | admin | 把工程绑到服务器（已绑回 200 和已有的） |
  | `PATCH /api/v1/bindings/{bindingId}` | admin | 改自动发布开关 |
  | `POST /api/v1/bindings/{bindingId}/disable` | admin | 停用 |
  | `POST /api/v1/bindings/{bindingId}/enable` | admin | 恢复 |
  | `DELETE /api/v1/bindings/{bindingId}` | admin | 移除 |
  | `GET /api/v1/bindings/{bindingId}/releases/preflight` | user | 预检（`mode=rollback` 是回退的预检） |
  | `POST /api/v1/bindings/{bindingId}/releases` | user | 发起发布（202） |
  | `POST /api/v1/bindings/{bindingId}/rollback` | user | 一键回退（202） |
  | `GET /api/v1/releases` | user | 发布记录清单（工程、服务器、状态过滤，游标） |
  | `GET /api/v1/releases/{releaseId}` | user | 读一条（带七步） |
  | `GET /api/v1/releases/{releaseId}/log` | user | 读日志（`after` 游标） |

  五条 admin 的非管理员被访问闸拦在处理函数之前（403）；九条按编号的看不见和不存在回同一句话、同一个 404。

- 也从出口出门的（别的模块和应用只准 import `index.ts`）：契约 `deployContract`、五个失败码 `deployErrorCodes`、仓储 `createDeployRepo`、门面 `createDeployService`、`DEFAULT_TUNING`、`LIMITS`、三张表、十个事件名与 `STEPS`、`DECLARATION_FILE`、`renderUnit`、`digestOf`、十一支远端脚本 `SCRIPTS` 与 `remoteCommand`、`scriptOf`、`unitNameOf`、几个枚举式子、假服务器 `createFakeServerExecutor`、真目录那半 `createFakeFiles` 与 `probeFakeFiles`。

## 文件

| 文件 | 放什么 |
|---|---|
| `index.ts` | 唯一出口：装配、十二条路由的绑定、结果翻话、导出 |
| `routes.ts` | 十二条路由的声明，纯数据 |
| `schemas.ts`、`declaration.ts` | 请求与回应的形状（Binding 十六键、Release 十四键、Preflight 七键）、上限；部署声明的式子、从裸仓读声明、读一个提交的三样 |
| `codes.ts`、`events.ts` | 五个失败码；十个事件与 payload 形状（严格对象，发出前过形状）、七步的常量 |
| `service.ts` | 门面，只做分派 |
| `bindings.ts` | 建绑定、开关、停用恢复、移除、可见性、翻成接口上的形状 |
| `preflight.ts`、`release.ts` | 预检的七种原因和迁移的预告；发起的事务（核对现状再写） |
| `auto.ts` | 自动发布：重算待发布、合入那一刻的回调、`autoCheck`、`deploy.auto.blocked` |
| `steps.ts`、`prepare.ts`、`succeed.ts` | 七步的骨架、一步的开始与结束的留痕、收尾；发起时读好的东西；发成的事务 |
| `fetch.ts`、`migrate.ts`、`after-switch.ts` | 取码；构建与迁移；写服务单元、重启、健康检查 |
| `commands.ts`、`remote.ts`、`unit.ts` | 跑一条远端命令、一步的时间预算；十一支脚本、远端路径、命令的拼法；服务单元全文与散列（纯函数） |
| `failure.ts`、`reconcile.ts`、`runner.ts` | 失败两种与自动回退、失败的事务；启动对账；在途发布的登记表、总时限、关停 |
| `prober.ts`、`health.ts` | 一轮探测的三段；健康七态、连续不健康的计数、翻转的判定（纯函数） |
| `sentences.ts` | 原因那几句人话、执行器结局的归族、两支命令输出的读法（纯函数） |
| `repo.ts`、`repo-releases.ts`、`schema.ts` | 这个模块唯一写 SQL 的地方（闸允许 `repo-*.ts`）：绑定与日志那一半、发布记录那一半；三张表、部分唯一索引、外键 |
| `shared.ts` | 依赖与上下文（`emit`、`report`、`record`）、`Caller`、时长与上限、原始输出日志的轮换、写进平台日志的报错怎么脱掉远端命令的参数 |
| `testing/fake-server.ts`、`testing/fake-types.ts`、`testing/fake-effects.ts`、`testing/fake-wait.ts`、`testing/fake-files.ts` | 假服务器（套在服务器模块假执行器外面，认得出十一支脚本，线上状态是一张表）：执行器与编排、形状、每支脚本在线上做什么三份（2026-12-01 拆开只为每个文件不超 400 行）；它的小件；「落真目录」那一半（tar、sh、真符号链接） |
| `*.test.ts` | 声明的规则表、事件形状、健康七态、远端命令与服务单元、登记表、七步的次序（都不碰数据库） |

集成测试住在 `apps/api/src/deploy-*.integration.test.ts`，公用件三份：`apps/api/src/testing/deploy-stage.ts`（现场：甲、乙、丙、管理员各带登录，假服务器、假定时器，十二条路由的小抄）、`deploy-tables.ts`（三张表与 `deploy` 事件的直读、写入之后故意抛错的仓储）、`deploy-flow.ts`（备好一个工程的 `ready`、独占的主机名、命令的书签、会数的 git）。

## 发布怎么跑

**发起**（路由来的）：先过一遍预检。有原因回对应的码（声明缺失或不合形 422 `deploy_declaration_invalid`，其余 409），什么都不落。过了在一个事务里三样：锁住绑定、`INSERT … SELECT … WHERE EXISTS`（绑定还在且启用）落一条 `running` 的记录——撞上两条部分唯一索引（每个工程一条、每台服务器一条在途）就是 409 `deploy_release_in_flight`；发 `deploy.release.started`。事务提交之后才起状态机（先落库再动手）。要发的提交是此刻默认分支的最新提交；触发是 `person`、`auto`、`rollback` 三者之一。

**七步**（状态机，`STEPS` 的次序，表驱动）：每一步同一个事务里记开始、跑、记结束（名字、结局、起止时刻、一句原因），外加一行「<步名>开始」「<步名>结束：<结局>，用了 N 秒」的日志。

| 步 | 做什么 | 时限 |
|---|---|---|
| 取码 | `git archive` 把那个提交导成包、算 sha256、`executor.upload` 传到服务器、在服务器上核对散列解开到 `releases/<编号>`。平台这边的包用完就删 | 120 秒 |
| 构建 | 声明里有 `build` 才跑，在发布目录里；没有就跳过 | 600 秒 |
| 迁移 | 声明里有迁移三样才跑：先 `list`（一行一个名字），空就跳过，不空 `apply`，执行了哪几个写进步骤日志；没有就跳过 | 600 秒 |
| 切换 | 先删残留的临时链接，再新建临时链接、一次改名指到新目录（`current` 任何时刻指的都是完整的目录）。命令没有带回退出码 0 时先问一次「当前」指向哪再定处置（审查 D-02） | 30 秒 |
| 重启 | 按声明生成服务单元全文，散列和上次写上去的不同才写；再重启 | 120 秒 |
| 健康检查 | 服务器上一条命令自己每 2 秒探一次 `http://127.0.0.1:<端口><健康路径>`，回 200 带回第几秒和自报的版本 | 60 秒 |
| 收尾 | 发成的事务**之后**才走：留「当前」和平台点名的那一个——这条绑定最近一条发成的发布目录（编号在发成的事务之前查），其余的发布目录连同半成品、剩下的中转包都清（审查 D-03）。删不掉不算发布失败 | 60 秒 |

一次发布从头到尾至多 20 分钟（`totalMs`，登记表上的一只定时器，到点中止在跑的命令）。时长都是构造参数。

**发成**是一个事务：记录置 `succeeded`、记完成时刻；绑定上写发成的提交、时间、健康、自报的版本、那一版的声明、最近一条发布，连续不健康的轮数清零；发 `deploy.release.succeeded`；这条绑定发过 `down` 的再发一条 `up`；回退的那次成功顺手关掉自动发布（本来就是关的不动、不发）。自报的版本是发成那一刻健康检查读到的那个，同一个值写两处：`running_version`（之后探测每一轮改写）和基准 `deployed_version`（接口上的 `deployedVersion`，只在这里写；回退成功就是回退那一版的）——页面那句「运行的版本和发出去的不一致」比的是现在自报的和这个基准，不比发成的提交号：自报版本号的工程拿版本号对提交号永远「不一致」，第一次真发布（2026-11-30）就这么常亮过。

**失败**分两种（`failure.ts`）。切换之前（取码、构建、迁移）和切换这一步本身：线上没动——尽力删掉这次的发布目录，状态 `failed`、原因「<步名>没有成，线上没动：…」、`switchedBack` 假。切换这一步的命令**没有带回退出码 0**（超时、被拒、回非零；审查 D-02，2026-12-01）时先问一次「当前」（只读的 `readlink`）：指着这次的目录就当成已切换、走下面那一路；指着别的或还没有链接才算没切；问不出来**不删这次的目录**，原因「切换的结果没有确认（…）：线上可能不可用，需要人上机」。切换之后（重启、健康检查）：自动回退——先确认上一次的发布目录还在，把 `current` 一次改名指回去、重做单元那一段、重启、再做一次健康检查；回退后健康是 `failed`、`switchedBack` 真；回退后仍不健康、上一版的目录不在了、或者这台是第一次发布没有上一版，是 `switchedBack` 假、最重的那句「线上可能不可用，需要人上机」。回退那几支命令走另一条信号：只在平台关停时才中止——总时限到了也得把线上切回去。已经执行了的迁移不倒退。两种都发 `deploy.release.failed`，绑定只记最近一条发布、发成的提交不动。收场是哪一种由平台记在发布记录的 `failure_kind` 上（接口上的 `failureKind`，编排者 2026-12-01 补充裁定）：`untouched`、`switched_back`、`not_switched_back`、`unconfirmed`，成功的、在跑的、老记录是空串——页面照它说那一句，不从 `step` 和 `switchedBack` 推（「问不出来」那一种推出来正好相反）。

原因和日志行都是平台写的句子：哪一步、用没用上时限、切没切回。命令的原始输出一个字不进接口，连同发布编号写平台的日志文件（`DATA_DIR/deploy/<工程>/…`，每条绑定至多留最近 10 次发布的）。记一步失败时平台日志里也不带远端命令的参数（服务器上的发布目录、声明里的构建命令），只带是哪一支脚本和几个参数（审查 D-07）。

## 探测与待发布

每轮结束后约 60 秒下一轮（定时器借服务器模块出口的 `createKeepalive`：互斥、重估、关停同一套）；有启用的绑定才约。一轮三段，次序固定：

1. **待发布**：每个有启用绑定的工程读一次默认分支的最新提交（每工程至多一次 git），一个事务给它的启用绑定写 `ahead`（最新提交 ≠ 发成的提交；没发成过的算不一样）。绑定建成时也走一次。
2. **自动发布兜底**：开了开关、待发布的启用绑定逐条 `autoCheck`。
3. **健康**：每台有可探的绑定（启用、发成过）的服务器至多开一次执行器，一条状态命令问完（服务在不在跑、有没有设开机自启、健康路径回不回 200、自报的版本），顺带记验活；一台一个事务落库，写之前锁住重读（这一轮里被停用、或发成了新的一版，手里的结论就不再是它的）。平台没配部署钥匙时这段不跑。

健康的取值按次序判：停用 `disabled`；没发成过 `not_deployed`；连不上 `unreachable`；服务停了又没设自启 `stopped`；不在跑或健康路径不回 200 `unhealthy`；都在 `healthy`；执行器出别的错、或活性自启问不出来 `unknown`（问不出来就是不知道，不画成没在跑）。事件只在翻转时发：连续两轮不是 healthy 才 `deploy.binding.down`，发过 down 的回到 healthy 第一轮就 `up`；没发过 down 的翻转不发。

自动发布的两条路（合入成功那一刻的回调、每轮顺带看 `ahead`）进同一个 `autoCheck`：启用、开了开关、最新提交和发成的不同、这个提交没自动发过。满足就走人间发起同一条用例（触发 `auto`、发起人空）。被预检拦下的分两类：在途、连不上、没配齐——这一轮跳过；声明缺失或不合形——发 `deploy.auto.blocked`（说的是预检实际读到的那个提交，不是这一轮早先读的头——两个提交不同时会同一个提交发两条、头一条点错提交，审查 D-06），之后这个提交不再看（靠库：`auto_blocked_commit` 写过才发）。没有 HTTP 入口、不装钩子。

## 启动对账与关停

**关停**（`shutdown`）：先停探测（清它的定时器、中止在跑的一轮），再停在途的发布——置 stopping、清总时限的定时器、中止两条信号上的命令，至多等 2 秒。状态机看到 stopping 直接返回、不写任何状态；在途那条停在 `running`，线上是哪一版留给启动对账。

**启动对账**（`reconcileAtBoot`，组合根在听端口之前调）：对每条 `running` 的发布问一次服务器 `readlink`（10 秒），按结果分四种，各自一个事务、都发 `deploy.release.interrupted`、都放开占着的绑定，不自动重发：

| 「当前」指向 | 处置 | 状态、outcome |
|---|---|---|
| 不是这次的目录（或者根本没有 `current`） | 什么都不动 | `interrupted`、`not_switched`：「线上还是上一版，请重新发起」 |
| 这次的目录 | 重做单元那一段 → 重启 → 健康检查。健康就照发成记账；不健康按失败两种自动回退 | `succeeded`、`recovered`；`failed`、`rolled_back` 或 `rollback_failed` |
| 连不上 | 什么都不动 | `interrupted`、`unreachable`：「连不上这台服务器，线上是哪一版没有确认」 |

落到记录上的每种处置（2026-12-01 审查 D-04 与编排者补充裁定）都把死那一刻在走的那一步记成失败、原因「平台重启时这一步没有跑完」，都给绑定写最近一条发布，都记 `failure_kind`：`not_switched` 是 `untouched`、`rolled_back` 是 `switched_back`、`rollback_failed` 是 `not_switched_back`、`unreachable` 是 `unconfirmed`；记成成功的那条也把在走的那一步收掉，`failure_kind` 是空串。

## 事件

都走事件日志，`source` 是 `deploy`，`subject` 是绑定编号（绑定那五个）或发布编号。由人触发的写事件带 `actorId`（回退关开关时是点回退的人）和该请求的 `traceId`（等于响应头的请求号）；探测、自动发布、启动对账发的没有请求号。发事件和写库在同一个事务里；发出去之前先过 `events.ts` 里的形状，多一个键当场抛。

| 事件 | 什么时候发 | payload |
|---|---|---|
| `deploy.binding.created` | 绑定建成 | `bindingId`、`projectId`、`serverId`、`actorId` |
| `deploy.binding.updated` | 停用、恢复、自动发布开关真变了；回退成功顺手关开关 | 前三个编号、`actorId`、`changes`（真变了的键各记 `{ from, to }`）、`cause`（`admin` 或 `rollback`） |
| `deploy.binding.deleted` | 移除绑定 | `bindingId`、`projectId`、`serverId`、`actorId` |
| `deploy.binding.down`、`deploy.binding.up` | 健康翻转（见上） | `bindingId`、`projectId`、`serverId` |
| `deploy.release.started` | 发起（人、自动、回退） | `releaseId`、`projectId`、`serverId`、`bindingId`、`commit`、`trigger`、`actorId`（自动发布不带） |
| `deploy.release.succeeded` | 成功 | `releaseId`、`projectId`、`serverId`、`commit`、`trigger`、`durationMs`、`actorId`（自动发布不带） |
| `deploy.release.failed` | 失败（含没能切回） | `releaseId`、`projectId`、`serverId`、`commit`、`trigger`、`step`、`switchedBack`、`actorId`（自动发布不带） |
| `deploy.release.interrupted` | 启动对账处置了一条在途的 | `releaseId`、`projectId`、`serverId`、`commit`、`outcome`（五个值之一） |
| `deploy.auto.blocked` | 自动发布想发、预检因部署声明没过而没发起 | `bindingId`、`projectId`、`serverId`、`commit`、`reasons` |

订阅：无（第 8 片的模块来订）。

## 拥有的表

| 表 | 存什么 |
|---|---|
| `deploy_bindings` | 一条绑定一行：`project_id`、`server_id`（都不许删：外键 `RESTRICT`，`deploy_bindings_pair_unique` 一台一工程一条）、`enabled`、`auto_release`、`deployed_commit`、`deployed_at`、`ahead`、`health`（七个值，库上有 CHECK）、`health_checked_at`、`last_healthy_at`、`running_version`、`deployed_version`（发成那一刻的自报版本，接口上的 `deployedVersion`）、`last_release_id`、`unhealthy_rounds`、`auto_commit`、`auto_blocked_commit`、`unit_digest`、`deployed_declaration`（发成那一版的声明）、`created_at`、`updated_at` |
| `deploy_releases` | 一次发布一行，不删：工程、服务器、发起那一刻的服务器名、`binding_id`（随绑定置空：`ON DELETE SET NULL`）、`occupied_binding_id`（在途时占着绑定，收场放开：`RESTRICT`，有在途发布的绑定删不掉）、`commit`、`trigger`、`status`、`step`、`reason`、`switched_back`、`failure_kind`（这次发布相对线上是怎么收场的：空串或 `untouched`、`switched_back`、`not_switched_back`、`unconfirmed`，库上有 CHECK；接口上的 `failureKind`，2026-12-01 加）、`created_by_id`、`started_at`、`finished_at`、`steps`（七项的 jsonb）、`pending_migrations`（发起那一刻的预告） |
| `deploy_release_logs` | 步骤日志：`(release_id, seq)` 主键、`at`、`text`。一条至多 500 行，写第 N 行时顺手删掉第 N−500 行及更早的 |

约束与索引：在途互斥靠两条**部分唯一索引**（`deploy_releases_one_per_project`、`deploy_releases_one_per_server`，都只管 `status = 'running'` 的行），发起时直接插、撞上就翻成 409，先查后写不管用；清单按 `(started_at DESC, id DESC)` 有索引，游标是行比较；`(binding_id, started_at DESC)` 给「上一次发成的」用。

迁移：`apps/api/drizzle/0010_deploy.sql`（drizzle-kit 生成，`--name deploy`）；`0011_deploy_bindings_deployed_version.sql` 加 `deployed_version` 一列（同法生成，`--name deploy_bindings_deployed_version`，2026-11-30 第一次真发布之后）；`0012_deploy_releases_failure_kind.sql` 加 `failure_kind` 一列和它的 CHECK（同法生成，`--name deploy_releases_failure_kind`，2026-12-01 审查 06b 之后）。

## 规格没写到、实现时定下的

- **执行器多一个 `upload`**（服务器模块出口只增）：取码要传文件。真实实现是同一条 ssh 连接上的 `cat > "$1"`，文件经标准输入流进去（不引 scp、sftp 这第二个可执行文件）；假服务器的 `upload` 也吃 `script` 编排（`step: "upload"`）。
- **服务器模块多一个 `factsOf(serverId)`**（出口只增）：连接档案和应用根目录一次取，少一次往返；对外的可见性判定仍然只走 `canSee`。
- **会话模块多一个可省的 `onMerged`**（`SessionsDeps`，只增）：合入的记账事务提交之后调用，带工程编号和合并提交；回调抛错只记日志，合入的成败不看它。组合根把它接到 `service.onMerged`。
- **合入的回调先看这个工程有没有绑定**：一条也没有就不读默认分支的最新提交（待发布没有可写的行）。整个应用只有一个 git 执行器，合入之后多出的一条命令会把别的用例里「第 k 条命令失败」的桩挪位（2026-11-30 集成测试实弹：第 5 片「合入失败面」收回段的 k=7..11 被挪成了 8..12）。之后才建的绑定由建成那一次重算补上（规格 RL-32）。
- **探测顺带验活**：一轮里那条状态命令成了或连不上了，顺手调服务器模块的 `recordReachability`，不改 06a 的验活定时器。记的时候带上探的那一份档案（2026-11-30 T-0055 跟进审查 D-01：`recordReachability` 多了这个参数）：探在途时档案换了，这一次就不记；没配档案的那台不调（它探不了不是连不上，原先靠服务器模块里「这台有档案」的条件不写，现在等价）。
- **定时器小包 `packages/timers`**：`Timers` 接口、`createRealTimers`（每个都 unref）从一个包出，会话、队列、服务器、发布四个模块共用（原先各带一份同形的，三份 `testing/timers.ts` 删了）。
- **收尾的时限**设计稿没给，给 60 秒；**状态命令的超时**按「一台服务器上可探的绑定数 × 30 秒」给。
- **发起时预检短路**：远端那一条 `true` 只在没有本地原因（停用、在途、没配齐、声明）时才跑；声明先于「有没有上一次」判。
- **部署声明的 `dir` 只给平台算预告**：服务器上跑的只有 `list` 和 `apply`（设计裁决第 4 题）。`dir` 末尾的斜杠去掉再比；`healthPath` 的缺省值在校验时就补上，所以存下来的一定带它。
- **原因里不出现 systemctl 的原话**：写不上单元、重启不成的几句里，认得出「连不上用户级的总线」是说没有 linger；别的都是一句「服务单元写不上」「服务重启没有成」。原话进平台日志。
- **服务单元里 `%` 写成 `%%`**（systemd 的说明符前缀）；单元名是 `nexus-app-<工程编号的十六进制>.service`。
- **准备阶段读不到东西**（绑定被删、没配档案、应用根目录不合成式、声明读不出）记成取码这一步失败：服务器上什么都还没做，发布记录不能停在 `running` 等下一次重启。
- **在途被停用的绑定**：发布照常跑完、照常记账，健康停在 `disabled`（不然停用的那一轮它亮成健康）。
- **发成了 `down` 过的绑定要补一条 `up`**：连续不健康的轮数 ≥ 2 时发成，顺手发（规格勘误的后半句）。
- **切回之前先确认上一版的目录还在**：不在就不切（切过去等于把线上指到一个空目录），按「没能切回」记。上一版的声明优先用绑定上记的（提交对得上），对不上才回裸仓读。
- **对账时 `readlink` 回非零**（没有 `current`，第一次发布没切换过）算「不是这次的目录」，不算连不上（2026-11-30 集成测试实弹：原先把它记成了 unreachable）。
- **`deploy.release.interrupted` 的 payload 恰好是规格表里的五个键**（`releaseId`、`projectId`、`serverId`、`commit`、`outcome`），不带 `trigger`。事件发出前要过形状，形状多要一个键就是对账的事务整段回滚、在途的那条永远停在 `running`（2026-11-30 集成测试实弹：单元测试的夹具也跟着多带了 `trigger`，把错锁成了「绿」；两边一起改回规格；记成成功那一处发事件时也多带了 `trigger`，同一轮改掉）。
- **对账记成成功的那条不带原因**，和平时发成的一样；「记为成功」写在它的日志里（规格 RL-52 只对另外两种处置要求写原因）。
- **回退成功后「待发布」按默认分支此刻的最新提交重算**，不照「发成即不待发布」记：线上是旧提交、默认分支上更新的那个还等着（2026-11-30 集成测试实弹：原先回退后亮成不待发布，要等下一轮探测才纠正）。读不出最新提交按「待发布」记。
- **服务器删了的发布记录照样看得见**：历史活得比服务器久（`server_name` 是发起那一刻记的）。可见性判定时服务器不在库里的那部分按「看得见」放行，只看工程。
- **`createBinding` 立刻重算一次待发布**：不然新绑定要等到下一轮探测才亮「待发布」。回应里带算好的值。
- **清单的游标是末尾那条候选行的编号**（看得见看不见都算），翻页不会因为中间一条被过滤而漏行或重行。
- **迁移的预告至多 500 个名字**；`list` 的输出至多 500 行、每行 1 到 200 个字符、带控制字符算「列不出来」；「执行了哪几个」那一行至多列 20 个名字，多了只说总数。
- **假服务器**：`timeout` 是挂到 `timeoutMs` 按超时拒绝（验每一步的时限），`hang` 是停在闸后面、`releaseHanging()` 才接着走（验发到一半时的样子）；`failAfter` 是真执行了之后回失败——线上状态照脚本改，回执是退出码 1（演「切换命令的回执丢了而服务器其实已经切了」，审查 D-02 之后加）；`times` 让一条编排只对前几次命中的命令生效（编排文件里的条目按内容认「用过几次」，按对象认永远落不到同一条上——审查 D-11，2026-12-01 修）；`setsVersion` 让命中的命令跑成时把线上状态的自报版本换成给定的（健康检查、状态命令都回它；端到端只能经编排文件指挥假服务器，发成那一刻读到哪个版本靠它摆）；给了 `scriptFile` 就每次命令之前重读文件（端到端中途改）；`fake` 可以跨「重启」沿用（线上状态住在它里面）。
- **真目录那三样按能力判，不按平台判**：tar、sh 在不在 PATH 上、建不建得了符号链接、改名盖不盖得住已有的链接，各试一次（`probeFakeFiles`）。Windows 开发机开了开发者模式建得了链接，但改名盖不住（EPERM）：规格 RL-43 那条在它上面跳过，Linux 的持续集成上跑。
- **测试文件比设计说的十个多**：单文件不超 400 行的闸把发起、各步、回退、失败、探测、健康、自动发布、事件、守门、历史、翻页、生命周期拆成了十七个集成测试文件（发起、各步、回退、失败、切换的回执、探测、健康、自动发布、事件、守门、历史、翻页、生命周期、排队、真目录、预检、绑定；「切换的回执」是 2026-12-01 审查 D-02 之后加的）和两个契约测试文件。
- **切换命令没有带回退出码 0 时先问一次「当前」**（审查 D-02，2026-12-01）：问的那条命令走回退用的那条信号（只在关停时中止）、用连接超时那一档。原因括号里说的是**为什么没确认**（回读失败的那一句：连不上那一族照旧一句，别的说「回读「当前」没有成」）；切换那一步自己为什么失败记在那一步的留痕上。`readCurrentTarget` 和启动对账共用。
- **`failure_kind`**（编排者 2026-12-01 补充裁定）：平台记下「这次发布相对线上是怎么收场的」，页面不再从 `step` 和 `switchedBack` 推。`settle` 每一处都显式给（成功的是空串），不靠列的缺省。
- **对账把在走的那一步记成没跑完**（审查 D-04）：记成成功的那条也记（单开一个事务先写，写完平台就关停的话这条还停在 running，下次启动再对一遍）。四种落到记录上的处置都写绑定的最近一条发布。
- **恢复一条绑定，健康回 `unknown`、清 `health_checked_at`**（审查 D-05）；没发成过的绑定探不到，回到 `not_deployed`，不然会永远停在待探测。
- **部署声明的四样命令去掉空白后必须非空**（审查 06b 的观察）：加在四样共用的式子上，不只 `start`——构建、迁移的命令只写空白会「什么都没做却算通过」。

## 实测

留空：读接口的 p95、一次发布的用时、一轮探测的时长，发布前的验收再量（设计 06b「预算」）。

测试规模（2026-11-30，逐个文件单跑数出来的）：集成测试十六个文件 91 条（Windows 开发机上 90 条通过，1 条按能力跳过——规格 RL-43 那条，见上一节），契约 2 个文件 16 条，单元 7 个文件 141 条。T-0061 给 `deploy-health` 加了三条（发成那一刻的基准），那一个文件单跑是 12 条；总数没有重数。T-0062（2026-12-01）单元 9 个文件 164 条（多了 `commands`、`shared` 两个文件）；集成加了「切换的回执」一个文件 4 条，`deploy-release`、`deploy-preflight`、`deploy-health`、`deploy-pages`、`deploy-bindings`、`deploy-auto`、`deploy-real-dirs`、`deploy-lifecycle` 各加一到三条——逐个文件单跑都是绿的，总数没有重数。

## 不做什么

- 不登记服务器、不连服务器、不存钥匙：只拿服务器模块给的执行器和连接档案。读它的表、import 它的内部文件都不做。
- 不替工程写部署配置、不注入环境变量、不替工程记迁移执行到哪了：声明随提交走，待执行什么由工程的命令自己管。
- 不读平台所在用户的 ssh 配置、不装钩子、不开任何供平台来探的接口：自动发布由平台在进程内触发。
- 不自己读环境变量、不自己起线程：七步是一条异步的状态机，定时器（总时限的、探测的、关停等待用的）都经构造参数 `timers` 登记在模块里、关停时清掉。
- 不把看不见和不存在的回应分开，不在任何回应、事件、日志行里带连接档案、应用根目录、命令的原始输出、服务器上的路径。
