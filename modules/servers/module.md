# 模块卡：服务器登记：在册服务器的表、谁能看得见、怎么连、连接通不通（servers）

| 项 | 内容 |
|---|---|
| 名字 | `@nexus/servers` |
| 一句话 | 服务器登记：在册服务器的表、谁能看得见、怎么连、连接通不通 |
| 2026-11-29 | 由模块模板生成。下面每一节都要填实，填不出来的那一节就是还没想清楚的地方 |
| 2026-11-30 | 随开发面重置第 6 片第一波（T-0049）填实：十条路由、三张表、认领制的可见性、连接设置、执行器的接口与真实实现、验证连接、验活定时器、六个事件。以[规格](../../docs/spec/release.md) RL-01 到 RL-21、RL-60 到 RL-63 里归服务器模块的部分为准，落在哪见[设计 06a](../../docs/changes/2026-11-26-dev-face/design-06a-servers.md) |
| 2026-11-30 | 第二波（T-0052）只增三样：`Executor` 多一个 `upload`（往服务器上传一个文件），出口多 `factsOf(serverId)`（连接档案和应用根目录一次取），`recordReachability` 给发布模块的探测顺带验活用；定时器的形状、真实现改从基础包 `@nexus/timers` 拿，自带的 `testing/timers.ts` 删了。绑定、健康探测、待发布、发布归 `deploy` 模块 |

## 职责

管「平台记得哪些服务器」。管理员登记一台（名字、入口地址、头像字、备注），给它配连接档案（登录名、主机、端口）和应用根目录，点名「验证连接」看连不连得上。谁看得见按认领制（规格裁决题 7）：没被任何用户组认领的服务器人人看得见；被认领的只有那个组的成员和管理员看得见；看不见和不存在回同一句话、同一个 404（规格 RL-05）。

连服务器这件事本模块只认一个接口 `Executor`。真实实现起系统的 ssh（不读平台所在用户的配置，只用配的那一把钥匙，平台自己的 `known_hosts`）；测试和端到端换仓里的假执行器。平台从头到尾不读部署钥匙的内容，只认它的位置，钥匙由 ssh 自己拿去用（规格 RL-14、设计 06a 裁决第 5 题）。

验活是一个定时器，不是线程：平台配了部署钥匙、库里又有配了档案的服务器时，每轮结束后 180 秒探一轮，串行，一台一条 `true`；通断翻转了才改状态、发事件。读路由（清单、详情、设置）只读库，从不探远端（规格 RL-21）。

对身份模块只问一件事：这个用户组在不在。环境变量零新增：钥匙的位置、用哪个执行器是应用层的配置，模块只认构造参数。

不管：发布、工程和服务器的绑定、健康探测、待发布（第二波的 deploy 模块；它只调本模块出口的 `canSee`、`connectionOf`、`executor`，要用就再加 `recordReachability`）；主机密钥变更之后的人工确认；传文件。

## 公开接口

- `createServersModule(deps)` → `{ bindings, service, keepalive, executor }`：交给应用挂载的东西。`deps`：`db`、`eventLog`、`groupExists`、`executor`；可选 `repo`、`canSee`、`timers`（缺省 `createRealTimers`，每个都 unref）、`log`、`now`、`mono`、`tuning`（测试换桩）。
- 用例（`service.`）：

  | 用例 | 做什么 |
  |---|---|
  | `list(caller)` | 看得见的服务器，按不分大小写的名字升序。只读库 |
  | `get(caller, id)`、`canSee(caller, serverId)` | 读单条、看不看得见；看不见和不存在都是「没有」 |
  | `connectionOf(serverId)` | 连接档案。没配、或服务器不在回「没有」，这不是错 |
  | `create(caller, input, traceId?)` | 登记。回 `ok`、`name_taken`（不分大小写）、`invalid` |
  | `update(caller, id, input, traceId?)` | 改名字、入口地址、头像字、备注。四样新旧一样就不写、不发；回 `ok`、`not_found`、`name_taken`、`invalid` |
  | `remove(caller, id, traceId?)` | 移除。设置和认领关系随约束删掉；回 `ok`、`not_found`、`has_bindings`（库的引用约束拒绝的） |
  | `getSettings(id)` | 读一台的连接设置；服务器不在回「没有」 |
  | `setSettings(actorId, id, input, traceId?)` | 整体替换连接设置。原样重放不写、不发；档案变了把这台的验活复位成 unknown |
  | `verify(actorId, id, traceId?)` | 验证连接：探一次、把结果记到这台上。回 `ok`（带 `latencyMs`）、`failed`（带一句人话 `reason`）、`not_found`、`unconfigured` |
  | `listGroupServers(groupId)`、`setGroupServers(actorId, groupId, serverIds, traceId?)` | 一个组看得见的服务器：读、整体替换。换次序不算变；回 `ok`、`not_found`、`no_change`、`unknown_server` |
  | `recordReachability(id, probed, result, traceId?)` | 按**探的那一份档案** `probed` 把一次探测结果记到服务器上：档案还是这一份才记。回 `flipped` 是翻转了；回 `gone`、`profile_changed`、`contended` 是没记（探完之后档案换了或清掉了就丢，2026-11-30 审查 D-01）。第二波若把健康探测并进验活就用它 |
  | `startKeepalive()`、`shutdown()` | 启动后看一眼要不要约第一轮；关停：清定时器、中止在跑的那一轮，至多等 2 秒，不改任何服务器的状态 |

- 路由（声明在 `routes.ts`，操作名就是用例）：

  | 方法与路径 | 访问级别 | 作用 |
  |---|---|---|
  | `GET /api/v1/servers` | user | 清单 |
  | `POST /api/v1/servers` | admin | 登记 |
  | `GET /api/v1/servers/{serverId}` | user | 读一台 |
  | `PATCH /api/v1/servers/{serverId}` | admin | 改 |
  | `DELETE /api/v1/servers/{serverId}` | admin | 移除 |
  | `GET /api/v1/servers/{serverId}/settings` | admin | 读连接设置 |
  | `PUT /api/v1/servers/{serverId}/settings` | admin | 整体替换连接设置 |
  | `POST /api/v1/servers/{serverId}/verify` | admin | 验证连接 |
  | `GET /api/v1/groups/{groupId}/servers` | admin | 读一个组看得见的服务器 |
  | `PUT /api/v1/groups/{groupId}/servers` | admin | 整体替换一个组看得见的服务器 |

- 也从出口出门的（别的模块和应用只准 import `index.ts`）：真实执行器 `createSshExecutor`、`buildSshArgs`；`ExecutorError`、`classifyFailure`、`reasonFor`、`quoteForRemoteShell`、`joinRemoteCommand`；假执行器 `createFakeExecutor`；三张表和仓储；六个事件名与 payload 的形状；`DEFAULT_TUNING`、`callerScope`。

## 文件

| 文件 | 放什么 |
|---|---|
| `index.ts` | 唯一出口：装配、十条路由的绑定、结果翻话（三个失败码的话）、导出 |
| `routes.ts` | 十条路由的声明，纯数据 |
| `schemas.ts`、`rules.ts` | 请求与回应的形状；名字、入口地址、头像字、备注、连接档案、应用根目录的规则（纯函数，表驱动） |
| `codes.ts`、`events.ts` | 三个失败码；六个事件与 payload 形状（严格对象，发出前过形状） |
| `service.ts` | 门面，只做分派 |
| `registry.ts` | 登记、改、删、清单、读单条；「新旧一样不写」靠带条件的更新 |
| `settings.ts` | 连接设置的读与整体替换；档案变了复位验活 |
| `visibility.ts` | 一个组看得见的服务器（同工程模块的 `group-visibility.ts`） |
| `reachability.ts` | 验证连接、探一台、记一次结果；一轮验活 |
| `keepalive.ts` | 定时器、互斥、重估、关停 |
| `executor.ts` | 接口、`ExecutorError`、按退出码和标准错误分类、一句人话、远端加引号 |
| `ssh-executor.ts` | 真实实现：起系统的 ssh，参数逐个由平台给 |
| `repo.ts`、`schema.ts` | 这个模块唯一写 SQL 的地方；三张表与外键 |
| `shared.ts` | 依赖与结果的形状、上下文（`emit`、`report`、`record`）、`Caller`、可见性范围、时长与上限 |
| `testing/fake-executor.ts`、`testing/fake-repo.ts` | 假执行器；内存仓储（集成测试不打真库时用）。定时器的真实现和假实现都在基础包 `@nexus/timers`（2026-11-30 起，原先自带的 `testing/timers.ts` 删了） |
| `*.test.ts` | 规则表、分类表、加引号、事件形状、验活的重估、登记与设置与可见性的用例（不碰数据库） |

集成测试住在 `apps/api/src/servers-*.integration.test.ts`（七个文件，见下面「测试规模」），公用件在 `apps/api/src/testing/servers-stage.ts`：现场（甲、乙、不在任何组里的丙、管理员，各带一份登录和以这个人身份打路由的短命令）、假执行器、假定时器、路由小抄、三张表与 `servers` 事件的直读。钥匙与验证连接、验活两个文件另有一份共用的夹具 `testing/servers-reachability-kit.ts`（2026-11-30 T-0055：验活那组从原来的一个文件里拆出来，那个文件到了 400 行的上限）。

## 连一次、探一轮

**验证连接**（路由来的）：这台没有连接档案、或者平台没有配部署钥匙，回 `unconfigured`（409）。否则起一条命令（`true`），超时 10 秒，量它用了多少毫秒。成了把这台记成 ok；没成分类（见 `classifyFailure`），记成 unreachable，回那句人话。只有平台自己用不了连服务器的工具（起不来 ssh）才往上抛，路由回 500。

**一轮验活**（定时器来的）：读出所有配了档案的服务器，按编号排，一台一台探。一台出错只影响这一台（记日志，带服务器编号和这一轮的编号）；被中止就停，剩下的不再探、谁的状态都不改；平台用不了连服务器的工具时只记日志，不改这台的状态（那是平台的问题，不是这台服务器的）。一轮跑完重估：还该约就约 180 秒后的下一轮，不该约（档案都清掉了）就不约。

**记一次结果**：状态和原来一样，只挪「最近一次验活的时刻」；翻转了才改状态（通时另写上一次通的时刻），并发一件 `servers.server.unreachable` 或 `servers.server.reachable`。「记」认的是探的那一份档案（`recordReachability` 的 `probed`）：写带条件（「现在是原来那个状态」且「这台现在的档案还是探的那一份」，三个连接列逐个相等），对不上就再看一眼档案——档案换了或清掉了，这一次的结果不是这台现在的，不记（2026-11-30 审查 D-01：探在途的至多 10 秒里管理员可以换档案，旧主机的结果不许记到新档案上）；档案没变说明是被人抢在前面改了状态，重读一遍再试一回。

## 事件

都走事件日志，`source` 是 `servers`，`subject` 是服务器编号（`visibility.changed` 是组编号）。由人触发的写事件带 `actorId`（操作者）和该请求的 `traceId`（等于响应头的请求号）；验活翻转的两件只带 `traceId`（验证连接顺带造成的带，定时器发的不带）。发事件和写库在同一个事务里；发出去之前先过 `events.ts` 里的形状，多一个键当场抛。

| 事件 | 什么时候发 | payload |
|---|---|---|
| `servers.server.created` | 登记 | `serverId`、`name`、`actorId` |
| `servers.server.updated` | 改了名字、入口地址、头像字、备注里的至少一样；连接档案变了；应用根目录变了 | `serverId`、`actorId`、`changes`：改了的几样各记 `{ from, to }`；档案和应用根目录只记 `{ changed: true }`，值不进事件 |
| `servers.server.deleted` | 移除 | `serverId`、`name`、`actorId` |
| `servers.server.unreachable` | 验活从通变成连不上（unknown 变连不上不算翻转，不发） | `serverId` |
| `servers.server.reachable` | 验活从连不上变成通 | `serverId` |
| `servers.visibility.changed` | 一个组看得见的服务器真变了（换次序不算） | `groupId`、`actorId`、`changes.serverIds: { from, to }`（全量的前后两份） |

订阅：无（第 8 片的模块来订）。

## 拥有的表

| 表 | 存什么 |
|---|---|
| `servers` | 一台一行：`name`、`base_url`、`avatar`、`note`、`reachability`（ok、unreachable、unknown，库上有 CHECK）、`reachability_checked_at`、`last_reachable_at`（两个时刻「没有」是 NULL，接口上翻成空串）、`created_at`、`updated_at` |
| `server_settings` | 连接设置，一台至多一行：`conn_user`、`conn_host`、`conn_port`（三个一起有、一起空）、`app_root`。对 `servers.id` 是 `ON DELETE CASCADE` |
| `group_servers` | 哪个组认领了哪台：`(server_id, group_id)` 主键；两边都是 `ON DELETE CASCADE`（删服务器、删组都不留行，也都不发事件） |

约束与索引：名字全平台唯一、比较时不分大小写，靠 `lower(name)` 上的唯一索引 `servers_name_lower_idx`（登记和改名撞上它，翻成 409 `servers_name_taken`）；清单按同一个式子排序，次序总是确定。`group_servers(group_id)` 有索引。第二波建 `bindings` 表时对 `servers.id` 用 `ON DELETE RESTRICT`：移除还有绑定的服务器时库会拒绝，用例翻成 409 `servers_has_bindings`（第一波没有这张表，这条用仓储桩打，见 `registry.test.ts` 和 `servers-registry`）。

迁移：`apps/api/drizzle/0009_servers.sql`（drizzle-kit 生成，`--name servers`，`migrate:check` 过）。

## 规格没写到、实现时定下的

- **「最近一次验活的时刻」每次探都挪**（`reachability_checked_at`）：规格说它是「最近一次验活的时刻」，所以通了再通、连不上再连不上也挪；状态、上一次通的时刻、更新时间和事件只在翻转时动。设计稿写的「回 0 行就是没变」说的是翻转那一步带条件的写，不是这一列。
- **档案变了就把验活复位**：连接档案写入或清掉之后，这台的验活复位成 unknown，两个时刻一并清空——旧的通断不再是这台的（换了主机或登录名）。只改应用根目录不复位。
- **「有档案」的判据是设置行在、且主机不是空**。连接档案和应用根目录可以只配一样：只配应用根目录时三个连接列是空；两样都空时那一行删掉（没配就是没有行）。
- **读一台不存在的服务器的连接设置回 404**（规格只写了写的那一条的 404）。
- **应用根目录的字符集收窄**成字母、数字、点、下划线、连字符、斜杠，以 `/` 开头，不含 `..`，最长 1024 个字符，末尾斜杠去掉：第二波要把它拼进远端的命令（规格没给规则）。入口地址的规则同 `parsePublicOrigin`（http 或 https，不带路径、查询串、片段、账号和口令），存规范形式；留空、只剩空白都算没有。
- **`unconfigured` 的两种情形用同一句话**：平台没配部署钥匙，或者这台没配连接档案。管理员看得出是哪一种（卡上取了设置）。
- **执行器起不来（找不到 ssh）在两条路上不同**：验证连接往上抛、路由回 500，日志点名可执行文件（配置的错不该回 200）；验活只记日志、不改这台的状态。
- **一回命令的输出有上限：64 MiB**（标准输出、标准错误各算，`SshExecutorOptions.maxBuffer` 可改，缺省 `DEFAULT_MAX_BUFFER`；2026-11-30 审查 D-02，随第二波交付）。Node 的缺省是 1 MiB，超了由它收掉进程、没有退出码：第二波的构建一步动辄几 MiB 输出，不设上限的话构建成功会被报成「平台用不了连服务器的工具」。超过上限的按 `remote_failed` 落定，`detail` 写「输出超过上限（64 MiB）」——不当超时（进程还没退时超限的也是这样）、不当起不来。输出只进日志（规格 RL-06），人看到的原因仍是这一步的兜底那一句。
- **`ExecutorError.detail`**（设计稿的形状之外多的一格）：起不来时带着「找不到可执行文件 ssh」这句话，输出超过上限时带着上限，别的时候没有。「找不到」只在退出码不是数字、也不是输出超限时说。
- **记一次结果时档案变了**（清掉，或整体换成另一台）：带条件的更新里带上「三个连接列等于探的那一份」，对不上之后再看一眼——档案还是探的那一份，说明是别的请求抢在前面记了，再试一回；变了就不记，也不当成失败。探之前连得上、探完才换档案的那一台也一样：换了档案先复位成 unknown，旧结果不许再记回去。验证连接照旧把这一次的探测结果回给点的人（他点的是旧档案那一台），只是不落库。不给设置行加版本号、不加迁移（2026-11-30 审查 D-01）。
- **登录名是白名单** `^[A-Za-z_][A-Za-z0-9_.-]*$`（规格 RL-13 勘误后的口径）：ASCII 的字母、数字、下划线、点、连字符，首字符是字母或下划线。它要当 ssh 的参数，拼参数那一层自己不设防，规则层是唯一防线，所以只放行用得着的字符；首字符不能是短横，免得被当成选项。原先连点号也挡在外面，2026-11-30 审查 D-03 之后放开（带点号的登录名很常见）。连续的点按白名单是收的：登录名不是主机名，有没有这种账号由那台服务器说了算。
- **一轮里一台一台串行**，不并行：台数是个位数，串行最简单，也不会同时向同一台发两条命令。
- **验活定时器在重估时如果一轮在跑或者已经在关停，就不动**：轮末那一次重估会补上。
- **可见性的 SQL 整体带一层括号**：按编号读时它要和「编号等于」用 `and` 拼在一起；不加括号 `or` 会把 `and` 拆开，查出来的就不是要读的那一台（2026-11-30 集成测试实弹：甲读乙的组认领的服务器，回的是甲自己那台的 200）。
- **drizzle-kit 生成的约束名**和设计稿上随手写的不完全一样（`group_servers_server_id_servers_id_fk`、`server_settings_server_id_servers_id_fk`）：以迁移文件为准。
- **假执行器的主机名约定**：`unreachable.` 开头连不上、`badkey.` 认不过钥匙、`nohost.` 解析不出、`hang.` 挂起到超时，其余一律通；`script` 表可以先于约定命中。挂起用注入的 `timers` 计时，测试拨表就收。
- **`known_hosts` 里主机密钥变了之后要人到平台所在的机器上手工删那一行**，没有接口。要不要「重新信任这台主机」的管理动作，等有人提出。
- **部署钥匙必须不带口令**（`BatchMode=yes` 下没有人回答 ssh 的提问）。
- **`UserKnownHostsFile` 的值用双引号括起来**（2026-11-30 审查 D-06）：ssh 的这一项按空白分隔、可以给多个文件，数据目录带空白时不括会被当成两个文件；`-o` 的参数和配置文件走同一个解析器，括了算一个。这一条按 ssh_config 手册改的，没有用带空格的数据目录真连过；路径里再带双引号的没法表示，不防。
- **RL-11 的真并发那一半**（两个同名请求只成一个）要在真 Postgres 上验，进程内的库把请求串行化了（同前几片的口径）。

## 实测

留空：读接口和写接口的 p95、验证连接的单次用时、一轮验活的时长，发布前的验收再量（设计 06a「预算」）。

测试规模（2026-11-30 T-0055 合并进 T-0052 的主干之后重数）：集成测试七个文件 76 条（保险 9、登记 13、可见性 7、钥匙与验证连接 10、验活 8、事件 10、真实执行器 19），契约 13 条，单元 9 个文件 219 条（`rules` 110、`executor` 39、`reachability` 18、`registry` 14、`settings` 12、`keepalive` 9、`events` 8、`visibility` 7、`fake-executor` 2）。七个集成文件、契约、单元这次都是逐个文件单跑、照 vitest 自己报的条数写的，本机没有跳过的。和上一版的 69 条、单元 8 个文件 215 条差的全在 T-0052 的合并提交里：真实执行器的集成 12 变 19（执行器多了传文件），单元多了假执行器一个文件（2 条）、连接设置多 2 条（`factsOf`）。

## 不做什么

- 不发布、不绑定工程、不做健康探测和待发布：第二波的 deploy 模块来做，它只调本模块出口的几样。
- 不读部署钥匙的内容、不自己读环境变量、不自己起线程：钥匙的位置和用哪个执行器是应用层的配置；验活的定时器（下一轮的、关停等待用的）都经构造参数 `timers` 登记在模块里、关停时清掉。
- 不读平台所在用户的 ssh 配置和 `known_hosts`：每条命令的参数全部由平台显式给。
- 不并行探、不探命令以外的任何东西：验活一台一条 `true`。
- 不把看不见和不存在的回应分开，不把连接档案给非管理员。
- 不缓存可见性：每个请求都按当下的组员关系算，用户组变了下一个请求就生效。
