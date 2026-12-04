# 模块卡：数据地图——每个工程的数据在哪、多大、多久前改过，权威库是哪一处，发布目录里长出来了什么（data-map）

| 项 | 内容 |
|---|---|
| 名字 | `@nexus/data-map` |
| 一句话 | 数据地图：每个工程的数据在哪、多大、多久前改过，权威库是哪一处，发布目录里长出来了什么 |
| 2026-12-04 | 随 T-0097 建模块并填实：两条路由、两张表、数据声明、测量轮与审计轮、发成即量、读路径、假的数据服务器。以[规格](../../docs/spec/data-map.md) DM-01 到 DM-50 里归后端的部分为准（页面与端到端归 T-0098），落在哪见[设计 13](../../docs/changes/2026-11-26-dev-face/design-13-data-map.md)；实现时和设计不一样的逐条记在设计 13 文末「实现后的勘误」 |

## 职责

把「工程的数据在哪、现在怎么样」聚合成一份只读的地图。工程在自己的仓库根目录写一份**数据声明**（`nexus.data.json`，随提交走，和部署声明并列），说它有哪些数据：几条相对数据根目录的路径。平台定时在服务器上**看一眼**（只读：`stat`、`du`，不提权、不写任何东西）声明的每条路径在不在、多大、多久前改过，库文件的三个侧车在不在；另一轮看一眼正在跑的发布目录的顶层有没有**长出来的大目录**（不在代码里、不在白名单里、够大）。每个落点（一条绑定一处）把结果记在库里；读接口只读库，不连服务器、不跑 git。

**权威库**不另记：由工程发成过的启用绑定推出来（规则住发布模块的 `deployedTargetOf`，和设计 09 同一把尺子），每次读的时候算，不落库、不发事件。

对别的模块只问、只读（规格 DM-07）：可见的工程和绑定是工程、发布、服务器三个模块自己的清单，连接档案、服务器名字和应用根目录是服务器模块的 `connectionOf`、`factsOf`，执行器是服务器模块那一个实例，数据声明和顶层的名字从工程的裸仓读（git，只读）。环境变量零新增。不管：备份怎么做（只订一个可替换来源的形状，这一片不接）；页面上怎么画（T-0098）；真连远端的验收（集成测试全用假执行器和假的数据服务器）。

## 公开接口

- `createDataMapModule(deps)` → `{ bindings, service, measure, audit }`：路由、用例门面、两个定时轮（接口同发布模块的探测：`runRound`、`sync`、`whenIdle`、`shutdown`、`state`）。`deps`：`db`、`visibleProjects(caller)`、`visibleBindings(caller)`、`allBindings()`、`deployedTargetOf(projectId)`、`servers { connectionOf, factsOf }`、`executor`、`git`、`repoPathOf`；可选 `repo`、`timers`（缺省真定时器，unref）、`log`、`now`、`tuning`、`backup`。
- 用例（`service.`）：`read(caller, projectId?)`（只读库；看不见和不存在都回 `{ kind: "not_found" }`，同一句话由路由给）、`refresh()`（让下一轮测量立刻开始，不等结果）、`onReleaseSucceeded(input)`（发成即量）、`start()`、`shutdown()`、`whenIdle()`、`state()`。
- 路由（声明在 `routes.ts`）：

  | 方法与路径 | 访问级别 | 作用 |
  |---|---|---|
  | `GET /api/v1/data-map` | user | 数据地图；查询串只有可省的 `projectId`（严格对象，多一个键 400）。200 `{ generatedAt, projects }`，工程按短名升序，只含调用者看得见的工程、每处落点只在他也看得见那台服务器时才在 |
  | `POST /api/v1/data-map/refresh` | user | 让下一轮测量立刻开始：202 `{ ok: true }`；一轮在跑时不再排第二轮，也回 202 |

- 也从出口出门的：契约 `dataMapContract`、`DEFAULT_TUNING`、`LIMITS`、仓储 `createDataMapRepo`、两张表、八个接口形状、`authorityOf`、声明的小件（`DATA_DECLARATION_FILE`、`DEFAULT_PATHS_MAX`、`validateDataDeclaration`）、两支脚本和拼法（`MEASURE_SCRIPT`、`AUDIT_SCRIPT`、`AUDIT_WHITELIST`、`AUDIT_CAP_MULTIPLIER`、`LIST_SEPARATOR`、`SCRIPT_ARG0`、`remoteCommand`、`scriptOf`、`dataRootOf`）、输出的解析（纯函数）、假的数据服务器 `createFakeDataServer`。

## 文件

| 文件 | 放什么 |
|---|---|
| `index.ts` | 唯一出口：装配、两条路由的绑定、导出 |
| `routes.ts`、`schemas.ts` | 两条路由的声明（纯数据）；八个接口形状、查询串、上限 |
| `service.ts` | 门面，只做分派 |
| `read.ts` | 读路径：可见的工程和绑定、权威库（`authorityOf`，纯函数）、拼出每个落点；没有行的落点怎么合成；备份一地问谁 |
| `declaration.ts` | 数据声明的校验（纯函数）、从裸仓的发成那个提交里读、读提交顶层的名字 |
| `remote.ts` | 两支脚本的常量、数据根目录的拼法（从发布模块出口转出）、命令的拼法、白名单 |
| `measure.ts`、`audit.ts` | 测量轮的一台服务器：读声明、一条命令、解析十三格、落库；审计轮的一台服务器同理（解析是纯函数） |
| `rounds.ts` | 两个定时轮（借 `createKeepalive`）、有界的并发、发成即量、关停 |
| `sentences.ts` | 各情形的那几句人话（声明的五种来路、路径量不到、`problem`、审计的原因） |
| `repo.ts`、`schema.ts` | 全部 SQL；两张表与约束 |
| `shared.ts` | 依赖的形状、`Caller`、`DataMapTuning` 与缺省、上下文（原始输出只进日志） |
| `testing/fake-data-server.ts` | 数据服务器：套在服务器模块假执行器外面，认得出两支脚本，按一张表演回应；结局可编排；给了编排文件就每次命令前重读 |
| `*.test.ts` | 声明的校验（表驱动）、两支脚本的静态断言、输出的解析、读路径、拼法、缺省值、数据服务器（都不碰数据库） |

集成测试住在 `apps/api/src/data-map-*.integration.test.ts`（守门、事件与只读、测量、一轮怎么跑、数据声明与数据根目录、权威库、审计、备份、生命周期、回调与关停、真脚本的探测），契约测试 `apps/api/src/data-map-contract.test.ts`；公用件 `apps/api/src/testing/data-map-stage.ts`（路由小抄、读地图、备好一处发成过的落点、直读两张表和事件）。现场本身复用 `testing/deploy-stage.ts`——数据地图的落点就是发成过的绑定。平台关停那一条在 `shutdown.integration.test.ts` 文末。

## 数据声明

`nexus.data.json`，仓库根目录，和 `nexus.deploy.json` 并列、随提交走。JSON、严格对象，恰好一个键 `paths`：

```json
{ "paths": [
  { "path": "data/app.db", "kind": "file", "note": "主库；每夜热备两份" },
  { "path": "files/pdfs", "kind": "dir", "note": "上传的PDF；来源是网页上传" } ] }
```

一条路径恰好三个键：`path`（用斜杠分隔、不以斜杠开头，每一段都不是空串、`.`、`..`，不含空白和控制字符，至多 512 个字符）、`kind`（`file`、`dir`）、`note`（至多 200 个码点，可以空）。一份声明可以一条都没有；至多 200 条（调参）。一份里任何一条不合形，整份是 `invalid`。没有数据的工程不用建这个文件；部署声明的校验一个字不改，两份各读各的。

**从发成的那个提交里读**（规格 DM-12）：`git --git-dir <裸仓> show <提交>:nexus.data.json`，不从默认分支的最新提交读——回退之后按回退那一版的声明看。只在后台读（两个定时轮、发成即量），读接口不跑 git。五种来路（规格 DM-13）：`deployed`、`missing`（那一版里没有这个文件）、`invalid`、`unreadable`（git 失败或超时）、`not_deployed`（这条绑定还没发成过）；git 的标准错误只进日志。

**数据根目录**是 `<应用根目录>/<工程编号>/data`（拼法 `dataRootOf`，发布模块出口上的）：和 `releases`、`current` 并列，发布换了它不换。发布模块在取码那一步把它建出来，并在服务单元里多给一行 `Environment=NEXUS_DATA_ROOT=<数据根目录>`，工程从这一个变量找到它（设计 13 裁决 1）。

## 两个定时轮

各借一个 `createKeepalive`（服务器模块出口上的定时器骨架：互斥、重估、关停同一套）。约不约只看「有没有发成过的绑定」（一条 `EXISTS`，停用的也算）；没配部署钥匙也照约——要把「没配钥匙」如实写到每一处上。

| | 测量轮 | 审计轮 |
|---|---|---|
| 节拍 | 每轮**结束**后 `measureRoundMs`（缺省 60 秒）；每轮开始先写 `data_map_rounds.started_at`（读接口的 `generatedAt`） | 每轮结束后 `auditRoundMs`（缺省 5 分钟）；不写 `started_at` |
| 一轮 | 发成过的绑定按服务器归组，每台服务器至多开一次执行器，一条 `MEASURE_SCRIPT` 问完；超时 `measureTimeoutMs`（缺省 10 秒） | 同样归组，一条 `AUDIT_SCRIPT` 问完；超时 `auditTimeoutMs`（缺省 30 秒） |
| 并发 | 有界池，`concurrency` 缺省 4；一台出错只影响这一台 | 同左 |

**测量那一台**：① 连接档案、应用根目录、部署钥匙缺一样，各一句人话写进这台服务器每个落点的 `problem`，不碰执行器；② 每个落点读发成那个提交里的声明（本轮里同一提交只读一次）；③ 一条命令，参数是每个落点一组（数据根目录、条数、每条两个：类别、相对路径）——路径只经 `"$n"` 交给脚本，不拼进源码；④ 十三格的行按「组号:条号」归档，格数不对的那一行按那条 `unreadable`，组号读不出的丢弃并记日志；⑤ 一个事务写每个落点一行。执行器拒绝、输出读不懂：只写 `problem`（和这一轮读到的声明），`paths`、`measured_at` 留着上一轮的（规格 DM-35）。被中止什么都不写。

**审计那一台**：读发成那个提交顶层的名字（`git ls-tree -z --name-only <提交>`；读不出只影响这一处：`reason` 说清单读不出来、不进命令）；一条命令，参数是应用根目录、阈值、封顶、白名单，随后每个落点一组（工程编号、代码里的名字）。命令成了 `checkedAt` 是现在、`findings` 按体积降序、`reason` 空（有一行量不到时说「有的目录量不到」）；「当前」不在是「发布目录不在了」；执行器拒绝是「完整性检查没有量成：…」——后两种发现和 `checkedAt` 留着上一轮的（规格 DM-44）。

**发成即量**：发布模块发成的事务提交之后调 `service.onReleaseSucceeded`（组合根接线，可省、不等待、抛错只记日志）：对这一条绑定所在的那台服务器只带它一条，量一次、审计一次，再叫两个定时器重估。

**让下一轮立刻开始**：`refresh()` 只是 `void measure.runRound()`——没在跑就现在开跑，在跑的话回的是那一轮的许诺、不再排第二轮；请求立刻回 202。只踢测量轮。

**关停**：两个定时器清掉、在跑的轮和发成即量中止（至多等 2 秒），不改任何落点的状态。排在发布模块之后、服务器模块之前。

## 读路径怎么拼

只有库里的读和各模块的只读判定，不连服务器、不跑 git、不起子进程。给了 `projectId` 只回那一个工程，看不见和不存在都回 404（同一句话）；没给回调用者看得见的全部工程（一个也看不见是一份空的地图）。每个工程问一次 `deployedTargetOf`，答案和调用者看得见的绑定一比就是 `authority` 和每处的 `isAuthority`——推出来的那台他看不见时 `state` 仍是 `single`，两个键是空串。落点按服务器名字升序，工程按短名升序。没有行的落点：没发成过是 `not_deployed`；发成过、还没有量到是 `unreadable` 加「还没有量到这一处，下一轮再试」。备份：没接来源是 `null`；来源抛错也是 `null`、记一行日志；只对看得见的落点问。

## 拥有的表

迁移 `apps/api/drizzle/0021_data_map.sql`（drizzle-kit 生成，`--name data_map`）。

| 表 | 存什么 |
|---|---|
| `data_map_locations` | 一条绑定一行：`binding_id`（主键，引用发布模块的绑定表、随绑定删 `ON DELETE CASCADE`）、`project_id`、`server_id`（只存编号、不建外键）、`deployed_commit`、`measured_at`（可空）、`problem`（缺省空串）、`declaration`、`paths`、`audit`（三个 jsonb）、`updated_at`。按工程有索引 |
| `data_map_rounds` | 只有一行：`started_at`（可空：一轮都没跑过）——读接口的 `generatedAt` |

量到什么整行换掉，没有历史；量不到的那一轮不换 `paths`、`measured_at`；审计量不出来只换 `audit.reason`。绑定移除了，库把这一行连同结果带走（规格 DM-37）；工程删掉时停用的绑定跟着没，这一行也跟着没。

## 事件

**不发事件**（规格 DM-04）：没有 `events.ts`，不接事件日志。

## 调参

`DEFAULT_TUNING`：`measureRoundMs` 60 秒、`auditRoundMs` 5 分钟、`measureTimeoutMs` 10 秒、`auditTimeoutMs` 30 秒、`concurrency` 4、`shutdownWaitMs` 2 秒、`auditThresholdBytes` 100 MB（按 1024²）、`pathsMax` 200。封顶是阈值的四倍。都是初值、没有实测依据，都能从构造参数 `tuning` 替换。

## 规格和设计没写到、实现时定下的

- **量不到和不在怎么分**（2026-12-04 拿真脚本对真目录跑出来的，见 `apps/api/src/data-map-probe.integration.test.ts`）：在（`test -e`）但读不了、或最近的在的祖先目录进不去，是 `unreadable` + `permission`；不在、且祖先目录进得去，才是 `missing`；父目录自己不在就往上找。**不能拿 stat 成不成判在不在**：stat 只要父目录可进就量得出大小，「大小量得出」不等于「读得了」；进不去的父目录下的路径 stat 也量不出，不能因为大小是空的就当成「不在」。
- **两支脚本里没有 `${`**（`String.raw` 的模板串里它是插值）：参数的拆分交给 `cut`、`basename`、`dirname`。工具只用 POSIX 一定会有的 `stat`、`du`、`grep`、`cut`、`tr`、`basename`、`dirname`（设计 13 列的 `readlink` 没用上）。
- **审计命令里两张清单用单元分隔符（`\u001f`）隔开**，脚本里换成行再逐行比：带换行的参数在 Windows 的 MSYS 外壳上会被拆成几个参数（2026-12-04 实弹），Linux 的 ssh 不拆，但真脚本要在开发机上也对得上真目录跑得通；名字里本来不许有控制字符。
- **审计的「当前」读不了**（在但不可读、不可进）回一行 `unreadable`，和单个目录量不到同一句。
- **量不到的那一轮也换 `declaration`**：声明是从发成的提交来的、不从服务器来——连不上时也如实写（回退、发了新版之后声明跟着走，不必等量成才换）。设计 13 写的是「只换 `problem`」。
- **一句平台回的话分不清是哪支命令**：审计命令自己非零退出是「完整性检查的命令在这台服务器上没有跑成」，测量是「量文件的命令…没有跑成」；连不上那一族照旧用执行器现成的句子，超时的那句跟着各自的时限（10 秒、30 秒）。
- **借来的 `createKeepalive` 自己记的两句话说的是「验活」**：数据地图的两个轮经一层包着记，前面带上「测量轮：」「审计轮：」，日志里认得出是谁。
- **假的数据服务器**（`createFakeDataServer`）：认不出的命令原样交给底下的执行器（验活、验证连接照旧）；`calls` 记每一条本模块的命令（主机、哪一支、参数、时刻）；`script` 自上往下第一条对上的算数，`timeout` 是挂到 `timeoutMs` 按超时拒绝，`hang` 停在闸后面 `releaseHanging()` 才接着走，`stdout` 给了就原样回（验「读不懂的输出」和「不外漏原文」）；给了 `worldFile` 就每次命令前重读（端到端中途改），文件里的条目按内容认「用过几次」。

## 不做什么

- 不写别的模块的表、不调别的模块的写用例；在服务器上只跑不改东西的命令；不往工程仓库提交。
- 不发事件；不接事件日志。
- 不在响应里带服务器上的路径、连接档案、部署钥匙、命令的原始输出（只进日志，带着轮次编号）。
- 不做备份（只订来源的形状）；不做旧版的流向图；不列「服务器上没人认的数据目录」。
- 读接口不连服务器、不跑 git、不起子进程。
