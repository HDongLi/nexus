# 设计：第 6 片第一波——服务器登记

| 项 | 内容 |
|---|---|
| 日期 | 2026-11-30 |
| 状态 | 定稿（2026-11-30 编排者审毕；文末九道待裁点全部采纳推荐；规格随之出三处勘误——`Server` 加第十个键 `lastReachableAt`、RL-14 的钥匙只校验不读、RL-21 没配钥匙不约验活）。实现照它做，改动走新的变更 |
| 跟着 | [proposal.md](proposal.md)、[规格：发布与服务器](../../spec/release.md)（69 条 + 七道裁决，2026-11-30 定稿，不重裁）、[设计 03](design-03-people.md)、[设计 05](design-05-queue.md)、[ADR 0002](../../adr/0002-模块解剖与契约管线.md)、[ADR 0004](../../adr/0004-视觉语言.md)、[ADR 0006](../../adr/0006-模块之间的三种关系.md)、[ADR 0007](../../adr/0007-新建工程的耗时与预算例外.md) |

行为以规格为准。规格把第 6 片分成两个模块、两波实现：**这一份只管第一波**——模块 `servers`，规格 RL-01 的前十条路由、RL-02 到 RL-21、六个 `servers.*` 事件、服务器卡的管理部分。第二波（模块 `deploy`，`design-06b-deploy.md`）只调本文「出口」一节的三样，所以执行器的接缝在这里一次定形。规格没写到、实现要拿主意的地方，本文定下并说为什么。

## 模块边界

**新模块 `servers`，住在 `modules/servers/`。** 骨架用 `pnpm new:module servers --title <一句话>` 起。为什么是两个模块、依赖只有一个方向（`deploy` → `servers`），规格 RL-08 说过了，不重复。

- **对身份模块：表定义上的引用约束，加运行时一个公开查询。** `group_servers.group_id` 引用身份模块出口导出的 `identityGroups`（`ON DELETE CASCADE`：删组时行随约束没，没有本模块的代码参与，也不发事件——RL-16、RL-63）。运行时只问 `groupExists`（「组在不在」，组合根接线，同工程模块的先例）。身份模块对本模块一无所知。`server_settings` 不引用账号表：连接档案里的用户名是那台服务器上的登录名，不是本平台的账号。
- **对事件日志：** 写库和发事件同一个事务（RL-62）。**对工程、对发布：零关系。** 不 import、不读表、不建外键。第二波的 `bindings` 表对本模块出口导出的 `servers` 表建引用约束（`ON DELETE RESTRICT`，RL-19），迁移 `0010` 归它。删一台有绑定的服务器靠库拒绝，本模块只把拒绝翻译成 `servers_has_bindings`，不回头问发布模块（0006 决定 4）。
- **一处只为工具形状的依赖：** 定时器的形状（`Timers`、`createRealTimers`）从 `@nexus/sessions` 的出口借，队列模块已经这么借。它是「调用对方出口」的合法关系，但两个模块没有业务往来——见裁决第 3 题。

### 出口（第二波只调这三样）

`createServersModule(deps)` 回 `{ bindings, service, keepalive, executor }`。第二波只认 `ServersService` 上两个方法的类型，加模块对象上的一个属性：

```ts
/** 调用者，同工程、会话、队列模块的 Caller：组编号由访问闸在认证时放进请求上下文，处理函数组装。 */
export type Caller = Pick<CurrentUser, "id" | "isAdmin"> & { groupIds: string[] };

export interface Connection { user: string; host: string; port: number }

export interface ServersService {
  /** 看不看得见一台服务器（规格 RL-15）。异步，只读库；不存在也算看不见。库抛了就往上抛，不吞。 */
  canSee(caller: Caller, serverId: string): Promise<boolean>;
  /** 连接档案（规格 RL-13）。异步，只读库；没配、或服务器不存在回 undefined——这不是错。 */
  connectionOf(serverId: string): Promise<Connection | undefined>;
  // …本模块自己的用例，见「用例」
}
// 第三样是模块对象上的属性（一个无状态的实例，验活、验证连接、发布的七步共用）：const executor: Executor = serversModule.executor;
```

- 两样都是异步（读库）。抛的只有库的错；「没配」「不存在」回 `undefined` 或 `false`。
- `service` 上另有一样第二波**可能**多 `Pick` 的：`recordReachability(serverId, result, traceId?)`——把一次探测结果记到服务器上、按翻转发事件（2026-11-30 勘误，T-0055 修审查 D-01 之后：签名是 `recordReachability(serverId, probed, result, traceId?)`，第二个参数是**探的那一份连接档案**，结局回 `flipped | unchanged | gone | profile_changed | contended` 而不是布尔——带条件的更新要求三个连接列都等于探的那一份，探在途时档案换了就不记，旧主机的结果不会记到新档案上）（「验活」一节）。第二波若把健康探测和验活并成一轮，用它记那一轮顺带得到的通断；不并就不碰。它现在就在，**不加也不改**上面三样。第二波若还要只读小口（比如发起那一刻服务器的名字，`Release.serverName` 要用），照第 4 片给工程模块加三样的先例在 06b 里加：只增，不改已有的签名。

### 执行器的接缝

接口住在 `executor.ts`。本模块和第二波都只认这个形状，不认 `child_process`：

```ts
export interface Executor {
  /** 平台配好了连服务器要的东西没有（部署钥匙）。假执行器恒真。 */
  readonly configured: boolean;
  /**
   * 在一台服务器上跑一条命令。命令不改服务器上的什么，由调用方保证（验活用的是常量 true）。
   * timeoutMs 内必定落定：成功，或拒绝成 kind 是 timed_out 的 ExecutorError；超时起的进程要收掉，不留。
   * 失败一律拒绝成 ExecutorError（kind 见下），不带别的错误类型。给了 signal：被中止时收掉进程、拒绝成 kind 是 aborted。
   */
  run(target: Connection, command: readonly string[], options: RunOptions): Promise<CommandResult>;
}
export interface RunOptions { timeoutMs: number; signal?: AbortSignal; traceId?: string | undefined }
export interface CommandResult { stdout: string; stderr: string; exitCode: number }   // 原始输出：只进日志，不回接口
/** 平台自己认出来的几种结局（不是 ssh 的原话）。 */
export type ExecutorKind = "ok" | "unreachable" | "auth_rejected" | "host_unknown" | "host_key_mismatch" | "timed_out" | "aborted" | "remote_failed" | "unavailable";

export class ExecutorError extends Error {
  readonly kind: Exclude<ExecutorKind, "ok">;
  readonly exitCode: number | null;   // 没能起进程、或者被超时结束的，是 null
  readonly stderr: string;             // 原始报错：只进日志（规格 RL-06）
  readonly command: readonly string[];
}
```

- **`command` 是参数数组，不是一条串。** ssh 会把主机名之后的参数用空格连起来交给远端的 shell，不加引号的话带空格的参数到那边就散了。真实实现把每个参数按远端 POSIX shell 的规则加引号再拼（`quoteForRemoteShell`，纯函数，单元测试表驱动）。第一波只跑常量 `true`，这条规则是为第二波的七步一次定下的。
- **超时归执行器。** `run` 的契约就是「`timeoutMs` 内落定、不留进程」。验活和验证连接给 10000；第二波每一步各给各的（RL-50 的时长表是它的构造参数）。
- **第二波往下加的三样，都只增不改**：传文件是接口加一个方法 `upload(target, localPath, remotePath, options): Promise<void>`（真实实现另起一个进程，用系统自带的传文件工具或同一条连接上的 `cat > 路径`；假执行器把传的每个文件也记下来；`run` 不动）；按命令编排结果全在假执行器里；可预置的线上状态是假执行器内部的一张表（「当前」指向哪次发布、服务在不在跑、健康路径回不回 200），命令改了它就跟着变。后两样接口不动。
- **注入**：执行器是构造参数 `deps.executor`，组合根接线（真件或假件）。本模块内部（验证连接、验活）只认接口，单元测试换成桩。真实实现的文件 `ssh-executor.ts` 由 `apps/api/src/compose.ts` 从出口取（同 `createGitRunner` 的先例），用例文件不 import 它。

**真实实现 `createSshExecutor(options)`**：起系统的 `ssh` 可执行文件，不引 Node 的 SSH 库。运维知识都在系统工具里，持续集成和开发机上不用多一个原生依赖；第二波的传文件也用系统工具，一个依赖都不加（编排者的倾向，本文同意）。每条命令是一回 `execFile`，参数全部由平台显式给：

| 参数 | 值 | 为什么 |
|---|---|---|
| `-F none` | 不读任何 ssh 配置文件 | 同 git 执行器「不读服务器用户的配置」：行为只取决于库里的连接档案和一项配置，排障时不用猜平台所在机器上某个用户的配置文件。见裁决第 2 题 |
| `-i <钥匙文件>`、`IdentitiesOnly=yes` | 配置项 `DEPLOY_KEY_FILE` | 只用这一把，不许 ssh 去摸运行平台那个用户自己的钥匙 |
| `BatchMode=yes` | | 不许停下来问口令、问要不要继续。钥匙必须是不带口令的 |
| `StrictHostKeyChecking=accept-new`、`UserKnownHostsFile=<DATA_DIR>/ssh/known_hosts` | 平台自己的文件，起先是空的 | 第一次连把那台主机的主机密钥记下，之后主机密钥变了就拒绝；不读、不写运行平台那个用户的 `known_hosts`。见裁决第 1 题 |
| `-p <端口>`、`-l <用户>`、`--`、`<主机>`、加引号后的命令 | 连接档案 | `--` 之后才给主机名；再加上规则层限定主机名首字符必须是字母或数字（「契约」一节），以短横开头的值进不了 ssh 的选项位 |

- 不另给别的选项：没有配置文件就没有转发、本地命令、别的钥匙这些设置；带命令的 ssh 本来不要终端；连不上或连上后挂死，都由下面这道超时收。
- **超时怎么收**：`execFile` 的 `timeout` 就是 `options.timeoutMs`，`killSignal` 用 `SIGKILL`、`windowsHide: true`（git 执行器的同款写法）。超时之后 Node 先结束子进程、等输出管道关掉才回调，走到分类那一步时进程已经不在了。给了 `signal` 就同时监听它。调用方只看到 `ExecutorError{ kind: "timed_out" }` 或 `aborted`。
- **怎么认出是哪一种不通**（`classifyFailure(exitCode, stderr, timedOut)`，纯函数）：ssh 自己出错一律退出码 255，三种情形只能从标准错误认。自上往下，第一条对上的算数：

| 先看什么 | 标准错误里有 | `kind` | 回给人的一句（`reason`） |
|---|---|---|---|
| 超时 | — | `timed_out` | 10 秒内没有回应 |
| 退出码 0 | — | `ok` | — |
| 255 | `Could not resolve hostname` | `host_unknown` | 解析不出这台服务器的主机名，检查连接档案里的主机 |
| 255 | `Host key verification failed` | `host_key_mismatch` | 这台服务器的主机身份和平台记录的对不上：机器可能重装过，也可能有人在中间。确认无误后删掉平台记录里它的那一行再试 |
| 255 | `Permission denied`、`No more authentication methods`、`Load key`、`UNPROTECTED PRIVATE KEY` | `auth_rejected` | 平台认不过钥匙，登录不上这台服务器 |
| 255 | `Connection refused`、`Connection timed out`、`Connection reset`、`No route to host`、`Network is unreachable`、`Connection closed`、`connect to host`，以及都对不上的其余情形 | `unreachable` | 连不上这台服务器 |
| 其它非零 | — | `remote_failed` | 命令在这台服务器上没有跑成 |
| 起不来（找不到 ssh 可执行文件） | — | `unavailable` | 不回 200：路由回 500，日志点名 ssh 可执行文件；验活只记日志、不改这台的状态 |

- OpenSSH 的这些话是英文的固定串，不随系统语言变。2026-11-30 在开发机上试过：`-F none`、`--`、`accept-new` 都被认，解析不出和被拒绝回的就是上表那两句，退出码 255。规格 RL-20 点名的是三句（连不上、认不过钥匙、主机解析不出）；主机密钥变了和超时是真实实现里一定会遇到的另外两种，各给一句人话，不硬并进「连不上」——排障的人一眼分得清该去找谁。
- **原始报错只进日志**：标准输出、标准错误连同请求号（路由来的）或这一轮的编号（定时器来的）写日志，不回接口、不进事件（RL-06、RL-61）。
- **开发机上没有 `ssh` 可执行文件**：配置项给了钥匙时，启动先在 `PATH` 上找得到 `ssh`（纯文件系统查找，Windows 认 `PATHEXT`，同助手可用性的做法）才往下走，找不到就起不来，原因点名 `DEPLOY_KEY_FILE` 和 ssh 两样——配置的错在启动时说，不留到第一个请求（`config.ts` 的既有规矩）。没给钥匙时不要求 ssh：验证连接回 409 `servers_unconfigured`，用不着它。**第一波没有任何测试需要装着 ssh**：真实执行器的集成测试把可执行文件换成 `node`（git 执行器验「一直挂起」的同款办法），见「验证」。真机验收留到发布前（规格「未确定」）。

**假执行器 `createFakeExecutor(options)`**（`testing/fake-executor.ts`，回 `{ executor, calls, script }`）。它从出口出门：组合根在端到端里要拿得到它，而应用层不许伸进模块的内部文件。

- `calls`：收到的每一条 `{ host, command, at }`（`at` 取注入的时钟）。测试数调用数、看命令长什么样（第二波断言「没有写操作」「恰是一条改名」靠它）。
- `script`：一张表，每项「匹配加结局」。匹配是 `{ host?, commandIncludes? }`；结局是 `ok`、`fail`（退出码 1，带一段可编排的标准错误原文）、`auth_rejected`、`host_unknown`、`host_key_mismatch`、`unreachable`、`timeout`（立刻按超时拒绝）、`hang`（不落定，直到 `timeoutMs` 到——用注入的 `timers` 计时，测试拨表就收）。没命中脚本的走主机名约定。
- **主机名约定**（端到端靠它演「通」和「连不上」：登记时填什么主机名，就演哪一种，不用另开接口）：主机以 `unreachable.` 开头是连不上，`badkey.` 是认不过钥匙，`nohost.` 是解析不出，`hang.` 是挂起；其余一律通，标准输出回一行固定的记号。

## 形状

```
浏览器 ──会话 cookie──▶ 访问闸 ──▶ servers 模块 ──┬──▶ 3 张表 servers / server_settings / group_servers
                         │         │              ├──▶ 事件日志（和写入同一个事务）
                         │         │              ├──▶ 执行器（构造参数）：真件起系统 ssh ──▶ 各台服务器
                         │         │              └──▶ 验活：一个定时器。有可探的才约，每轮结束后 180 秒；unref、登记、关停清
                         │         └─▶ 身份模块出口：groupExists（只读）
                         └─▶（第二波）deploy 模块 ──▶ servers 出口的三样：canSee / connectionOf / executor
平台启动：…→ 队列对账 → 服务器模块看一眼「有没有可探的」，有就约第一轮 → 听端口
平台关停：服务器模块清定时器、中止在跑的那一轮（至多等 2 秒）→ 队列 → 会话 → 关库
```

| 住在哪 | 放什么 |
|---|---|
| `modules/servers` | 10 条路由的声明、用例、仓储、3 张表、6 个事件、验活定时器、执行器的接口与分类、真实实现、假执行器、测试、模块卡 |
| `apps/api` | 配置加 `DEPLOY_KEY_FILE`、`SERVERS_EXECUTOR`；组合根接线；契约来源加一行；启动和关停顺序各加一句；`testing/servers-stage.ts` |
| `apps/web`、`packages/api-client`、`packages/contracts` | 服务器页 `/servers`；侧栏「开发」组加一项；用户组页加「可见的服务器」；失败翻译加三个码；端到端。契约产物重生成；六个事件名都是三段，`eventName` 现有规则放行 |

## 契约

### 十条路由（规格 RL-01 的表，前十条）

| 方法与路径 | operationId | 访问级别 | 请求体 | 成功 |
|---|---|---|---|---|
| `GET /api/v1/servers` | `listServers` | user | 无 | 200 `{ servers: Server[] }`，按名字升序 |
| `POST /api/v1/servers` | `createServer` | admin | `{ name, baseUrl?, avatar?, note? }` | 201 `{ server }` |
| `GET /api/v1/servers/{serverId}` | `getServer` | user | 无 | 200 `{ server }` |
| `PATCH /api/v1/servers/{serverId}` | `updateServer` | admin | `{ name?, baseUrl?, avatar?, note? }`，至少带一个 | 200 `{ server }` |
| `DELETE /api/v1/servers/{serverId}` | `deleteServer` | admin | 无 | 200 `{ ok: true }` |
| `GET /api/v1/servers/{serverId}/settings` | `getServerSettings` | admin | 无 | 200 `{ settings }` |
| `PUT /api/v1/servers/{serverId}/settings` | `setServerSettings` | admin | `{ connection, appRoot }` | 200 `{ settings }` |
| `POST /api/v1/servers/{serverId}/verify` | `verifyServer` | admin | 无 | 200 `{ ok: true, latencyMs }` 或 `{ ok: false, reason }` |
| `GET /api/v1/groups/{groupId}/servers` | `getGroupServers` | admin | 无 | 200 `{ serverIds }` |
| `PUT /api/v1/groups/{groupId}/servers` | `setGroupServers` | admin | `{ serverIds }` | 200 `{ serverIds }` |

- **访问级别的记法**照前几片：`route("user", …)`、`route("admin", …)`，没有默认值（铁律 1）。两条 user（清单、按编号读）看不见的由用例回 404；其余八条 admin，非管理员被访问闸拦在处理函数之前（403 `auth_forbidden`），处理函数里不再判一次。
- **`Server` 十键、`ServerSettings` 两键、`connection` 三键**都是严格对象，生成的契约包是唯一出处。时间的记法照规格的形状：没有是空串（`reachabilityCheckedAt`、`baseUrl` 为空就是 `""`）。`latencyMs` 是不小于 0 的整数。验证连接的成功体是二选一的严格对象（`ok` 真时恰有 `latencyMs`，假时恰有 `reason`），比规格表里的「可省」更严：页面不必防「两个都有」或「两个都没有」。第十个键是 `lastReachableAt`：上一次验活通的时刻，从没通过就是空串（规格已出勘误）。
- **请求体都是严格对象**（多一个键 400，RL-02）。连接档案恰好 `{ user, host, port }`：带 `password`、`key`、`keyFile` 一律 400，这是 RL-02 点名的验收。`PUT settings` 的两个键都必须带（整体替换，RL-17）：清掉档案给 `connection: null`，清掉应用根目录给 `appRoot: ""`。
- **规则（`rules.ts`，纯函数，路由声明和用例共用一份）**：

| 字段 | 规则 | 存法 |
|---|---|---|
| `name` | 去掉首尾空白后 1 到 64 个码点，不含控制字符（RL-11） | 去掉首尾空白后的值，大小写按原样（同显示名、组名的先例）。查重靠 `lower(name)` 上的唯一索引 |
| `baseUrl` | `http` 或 `https` 的绝对地址，不带路径、查询串、片段、账号和口令（RL-12，同 I-38）；空串是没有 | 规范形式（小写的主机名、去掉默认端口、去掉末尾斜杠）。规则照抄 `apps/api/src/config.ts` 的 `parsePublicOrigin`：模块不能 import 应用层 |
| `avatar`、`note` | 头像字：去掉首尾空白后 0 到 2 个码点，不含空白和控制字符（照 P-28）。备注：至多 2000 个码点，除换行和制表外不含控制字符。空串都是没有 | 头像字存去掉首尾空白后的值；备注按原样 |
| `connection.user` | 1 到 64 个字符，只许字母、数字、下划线、连字符，首字符是字母或下划线 | 按原样。规格只说「不含空白和 `@`」；收紧成白名单，是因为它要当 ssh 的参数，以短横开头的值会被 ssh 当成选项 |
| `connection.host` | 主机名（点分的小节，每节字母数字和连字符、不以连字符开头结尾，至多 253 个字符；IPv4 天然合这个式子），或带方括号的 IPv6；不含空白、斜杠和 `@`（RL-13） | 按原样。首字符不许是短横，理由同上 |
| `connection.port` | 1 到 65535 的整数 | 整数 |
| `appRoot` | 服务器上的绝对路径：以 `/` 开头，只许字母、数字、点、下划线、连字符、斜杠，不含 `..`，至多 1024 个字符；空串是没配 | 去掉末尾斜杠。规格没给规则；第二波要把它拼进远端的命令，先收窄 |
| `serverIds` | 编号的数组，没有重复（重复算形状不合，同 G-02） | — |

- **三个失败码**（`codes.ts`）：`servers_name_taken`、`servers_has_bindings`、`servers_unconfigured`，都是 409。找不到和看不见是已有的 `not_found`（404），两句话逐字相同；形状不合是 `invalid_request`（400）。
- **`/groups/{groupId}/servers` 挂在哪（规格「未确定」的第一条）：挂服务器模块的路由注册表，路径就用规格的 `/api/v1/groups/{groupId}/servers`。** 三条理由：关系表 `group_servers` 是服务器模块的，路由跟着表走——工程模块的 `/groups/{groupId}/projects` 是同一个先例（设计 03）；路径跟着用户组走，和它在页面上的位置对得上（用户组页，挨着「可见的工程」）；换成 `/servers/visibility/{groupId}` 多出一段只为人读的路径，换不来任何东西。契约里标 `tags: ["servers"]`。
- **旧路径**：RL-03 的十个旧路径一律 404。访问闸对没有声明的路由本来就回 404，模块不写代码（同设计 04、05）。

## 表

迁移一条：`0009_servers.sql`（现有迁移到 `0008`），三张表。每张都要在集成测试里真跑过表才算数（`migrate:check` 只重放 SQL、不比对 `schema.ts`）。

| 表 | 列 | 键与约束 |
|---|---|---|
| `servers` | `id`、`name`、`base_url`、`avatar`、`note`、`reachability`（ok、unreachable、unknown）、`reachability_checked_at`（可空）、`last_reachable_at`（可空）、`created_at`、`updated_at` | 主键 `id`。唯一索引 `servers_name_lower_idx` 在 `lower(name)` 上——名字不分大小写全平台唯一靠库，应用层不先查后写（RL-11、RL-18）。`reachability` 上加检查约束（只许那三个值）；建出来是 unknown |
| `server_settings` | `server_id`（主键）、`conn_user`、`conn_host`、`conn_port`（整数）、`app_root`（空串是没配） | `server_id` 引用 `servers.id`，`ON DELETE CASCADE`。一台至多一行，第一次 `PUT settings` 才插（没配就是没有行）。**这张表只有两条管理路由和执行器路径读**，清单和详情的查询不碰它 |
| `group_servers` | `server_id`、`group_id` | 联合主键。`server_id` 引用 `servers`（`ON DELETE CASCADE`：删服务器时认领关系随约束没，RL-19）；`group_id` 引用身份模块出口导出的 `identityGroups`（`ON DELETE CASCADE`：删组时行随约束没，RL-16）。`group_id` 上另有索引，按组读和整体替换用 |

```sql
CREATE UNIQUE INDEX servers_name_lower_idx ON servers USING btree (lower(name));
CREATE INDEX group_servers_group_id_idx ON group_servers USING btree (group_id);
ALTER TABLE server_settings ADD CONSTRAINT server_settings_server_id_servers_id_fk
  FOREIGN KEY (server_id) REFERENCES servers (id) ON DELETE cascade;
ALTER TABLE group_servers ADD CONSTRAINT group_servers_group_id_identity_groups_id_fk
  FOREIGN KEY (group_id) REFERENCES identity_groups (id) ON DELETE cascade;   -- group_servers.server_id 同款，指向 servers
```

- **连接档案和应用根目录分一张表**（任务书要结论）：理由是上一表里那一句。RL-06 的验收要的是「非管理员读清单和详情，没有任何键的值是档案里的用户名或主机名」——并进 `servers` 的话，清单查询读出来的每一行都带着这两样，靠映射函数记得剥来保，一次手滑就漏；分开之后是结构上读不到。代价是管理路由和执行器路径多一次读，换一道闸。**不进接口的列**：`servers` 上没有不进接口的列（`last_reachable_at` 就是接口上的 `lastReachableAt`）；`server_settings` 整张表不出现在 `Server` 上，只在 `ServerSettings` 里、只在两条管理路由上。
- **哪些随删、哪些不许删**：本模块自己的表里，指向 `servers` 的两处引用约束都随服务器删——规格 RL-19 的验收「认领关系随约束删掉」要求 `group_servers` 这样，`server_settings` 没有单独留下的理由；指向用户组的那一处随组删（RL-16）。「不许删」的是第二波 `bindings` 对 `servers` 的引用（RL-19 的另一半），本模块只翻译库的拒绝。
- **清单按名字升序**：`ORDER BY lower(name), id`。按 `name` 排会把 `Zed` 排到 `alpha` 前面；不分大小写的唯一约束配不分大小写的排序，两个只差大小写的名字不可能并存，次序总是确定的。
- **「真变了才写」靠比较并交换**：改名、改档案、记验活都是 `UPDATE … WHERE id = $1 AND <列> IS DISTINCT FROM <新值> RETURNING id`，回 0 行就是没变——不更新更新时间、不发事件（RL-17、RL-63）。`updated_at` 跟同一条语句走。

## 看不看得见（规格 RL-15）

判定交出一个范围，仓储把它下推成 SQL；清单和按编号读共用同一个 `scopeCondition`（工程模块 `repo.ts` 的同款做法，范围的形状跟着仓储走）。范围是 `VisibilityScope = { kind: "all" } | { kind: "claimed"; groupIds: string[] }`；缺省的 `callerScope` 把管理员交成 `all`，其余交成 `claimed` 加他所在的组编号。

```sql
-- scope 是 all：不加条件。否则（$1 是调用者所在的组编号）：
NOT EXISTS (SELECT 1 FROM group_servers gs WHERE gs.server_id = servers.id)          -- 没被任何组认领
OR EXISTS (SELECT 1 FROM group_servers gs                                            -- 或我所在的某个组认领了它
           WHERE gs.server_id = servers.id AND gs.group_id = ANY($1))
```

- 认领制（规格已裁决题 7）：没被任何组认领的服务器人人看得见；被认领的只有那个组的成员和管理员看得见。调用者不在任何组时 `ANY` 里是空数组，第二个条件自然是假，不用分支。
- 范围由构造参数 `deps.canSee`（调用者到范围）交出，缺省 `callerScope`；测试换成恒假、恒真。`list(caller)` 用它过滤清单，`get(caller, id)` 和 `canSee(caller, id)` 用它查一条。**发布模块对服务器的可见性只问 `canSee`**（RL-08 的验收「把『看不看得见』换成恒假的桩」打的就是这个构造参数）。
- 用户组变了，下一个请求就生效：每个请求都重新认证，`groupIds` 是认证那一刻取的（规格 G-34 的同一条接法）。

## 用例

| 用例（`service.`） | 做什么 |
|---|---|
| `list(caller)`、`get(caller, id)` | 清单按名字升序；读单条。只读库。看不见和不存在都回 `undefined`，处理函数回同一句 404 |
| `create(caller, input, traceId?)` | 校验过的值直接插；撞唯一索引（沿 `cause` 链认 `isUniqueViolation`）回 `name_taken`；落行和 `servers.server.created` 一个事务。**登记不连那台机器**（RL-10） |
| `update(caller, id, input, traceId?)` | 没带的键保持原值；四样里一样都没变回 `ok`，什么都不写；变了就比较并交换、更新 `updatedAt`、发 `servers.server.updated`，一个事务。改名撞唯一索引回 `name_taken`。按编号改，绑定、认领、历史都还指得上（RL-17） |
| `remove(caller, id, traceId?)` | 直接删；`group_servers` 的行随约束删掉，**不发** `servers.visibility.changed`；库因引用约束拒绝（第二波的 `bindings` 建起来之后）就翻成 `has_bindings`（`isForeignKeyViolation`）；删行和 `servers.server.deleted` 一个事务（RL-19） |
| `getSettings(id)`、`setSettings(actorId, id, input, traceId?)` | 读是没有行回 `{ connection: null, appRoot: "" }`。写先问服务器在不在（不在回 `not_found`）；和原来一样回 `ok`，不写不发；变了就插或更新那一行、顺手更新 `servers.updated_at`、发 `servers.server.updated`（`changes` 里只出现真变了的 `connection`、`appRoot`），一个事务。**档案变了（含清掉）就把验活复位成 unknown**：没配档案的不探、停在 unknown（RL-21），换了一台主机之后旧的通断也不再是这台的；复位不是探测的结果，不发事件。写完叫验活重估（下一节） |
| `verify(actorId, id, traceId?)` | 不在回 `not_found`；没配档案或 `executor.configured` 是假回 `unconfigured`；否则 `executor.run(档案, ["true"], { timeoutMs: 10000, traceId })`，用注入的单调时钟（缺省 `performance.now`）量 `latencyMs`；通记 ok，不通记 unreachable，按翻转发事件。回 `{ ok: true, latencyMs }` 或 `{ ok: false, reason }`。命令失败不出这个用例：结果就是「不通」（RL-20） |
| `listGroupServers(groupId)`、`setGroupServers(actorId, groupId, serverIds, traceId?)` | 同工程模块的两条：先问组在不在（404）、编号都存在（不在 400，整份不生效）、集合一样不写不发（回原来的次序）、变了删再插并发 `servers.visibility.changed`（RL-16） |
| `recordReachability(id, probed, result, traceId?)`（2026-11-30 勘误：加 probed，结局不再是布尔，见「出口」一节） | 记一次探测结果：一个事务里写 `reachability`、`reachability_checked_at`（通时另写 `last_reachable_at`）。从 ok 变成别的发 `servers.server.unreachable`，从 unreachable 变成 ok 发 `servers.server.reachable`；unknown 变成有值不发——「翻转」说的是通和连不上之间（RL-60）。写入的条件里带一句「这台现在有档案」，轮到它时档案刚被清掉的那一次不记 |
| `startKeepalive()`、`shutdown()` | 启动后看一眼要不要约；关停 |

- **没有整表回写**（RL-18）：没有请求体含 `servers` 数组的路由，没有版本号，每台是行级写入。重名由唯一约束保证，撞上一律 409 `servers_name_taken`；同一台把自己从 `prod-a` 改成 `Prod-A` 不撞自己（旧系统会，规格 RL-18 的来源）。
- **写用例的行读取在事务里**（身份模块审查 D-01 之后的口径）：事件的 `changes.from` 以事务里读到的那次为准。

## 验活（规格 RL-21）

**一个对象 `Keepalive`，一轮是 `runRound()`。** 不是线程，是一个定时器（同队列的派发器）。住在 `keepalive.ts`，`createServersModule` 把它交出来。

```ts
export interface Keepalive {
  /** 跑一轮：逐台探，一台出错只影响这一台。和在跑的那一轮互斥。测试直接调。 */
  runRound(): Promise<void>;
  /** 重估「要不要约定时器」：该约而没约就约，不该约而约着就清；已经约着的不动节拍。一轮在跑时什么都不做，轮末那一次补上。 */
  sync(): Promise<void>;
  /** 没有在跑的一轮时兑现。关停：清定时器、中止在跑的那一轮、至多等 shutdownWaitMs，不改任何服务器的状态。 */
  whenIdle(): Promise<void>;
  shutdown(): Promise<void>;
  state(): { scheduled: boolean; running: boolean };
}
```

- **约不约**：`sync()` 看两个条件——`executor.configured`，和「有没有配了档案的服务器」（一条 `EXISTS`）。两者都真而没有定时器才约；有一个假而约着就清。调用点四个：模块启动后、`setSettings` 之后、`remove` 之后、每一轮结束后。已经约着的定时器不因 `sync()` 重新计时——不然管理员连着改两台档案，下一轮就被一直往后推。
- **没配部署钥匙时不约**（比规格的字面多一个条件，见裁决第 9 题）：没有钥匙，探了只会把每一台都记成连不上、发一串事件，说的是平台的配置状态，不是服务器的状态。
- **节拍**：间隔 180 秒（`tuning.keepaliveMs`），每轮**结束**后才约下一轮，一轮不会叠着自己。启动后的第一轮也在 180 秒之后，不抢启动（那时候页面正挤着取数）。
- **一轮逐台串行**（任务书要结论）：读出配了档案的服务器（按编号排，次序稳定）→ 逐台探 → 每台包一层 `try/catch`，抛错只记日志（带 `serverId` 和这一轮的随机编号 `roundId`），下一台照常。**串行的理由**：台数是个位数，每台至多 10 秒，一轮的上界是「台数乘 10 秒」，远小于节拍；并行要多一个要调的并发上限，日志和假执行器的调用次序也会变得不确定。第二波的健康探测若发现台数多到串行超过节拍的一半，再引入有限并行——改的只是 `runRound` 里怎么调度「探一台」，接口不动。
- **怎么写才好并**（任务书要说明；并不并归第二波定）：一轮分两层——「探」（起执行器、跑命令、分类）和「记」（`recordReachability`）。验活的「探」只跑一条 `true`；第二波的健康探测要对同一台跑一条更长的命令（问服务在不在跑、探健康路径）。并轮的做法是那一轮对每台只起一次执行器、跑健康探测的命令，命令成了这一台就是通的，直接拿同一个结果调 `recordReachability`。两层现在就分开，第二波并轮时不用拆。
- **登记、unref、关停清**：定时器只经构造参数 `timers` 设与清，句柄记在模块里；真实现每个都 unref。关停先置 `stopping`、清句柄，再中止在跑那一轮的 `AbortController`（执行器收掉进程、回 `aborted`），至多等 2 秒（等待用的定时器也登记）。应用层的强退是 30 秒（`main.ts`）；服务器模块排在队列和会话之前，最多占 2 秒。**读路由只读库**：清单、详情、设置三条从不碰执行器（RL-21 的验收「读清单时假执行器的调用数是 0」）。

## 事件

六个事件在 `events.ts`，`source` 都是 `servers`，payload 全是严格对象：发出去之前先过形状，多一个键当场抛（同前几片，RL-61 靠这道闸）。由人触发的带 `actorId` 和该请求的 `traceId`；验活定时器发的两样都不带；验证连接顺带造成的翻转带 `traceId`、不带 `actorId`（规格的事件表里这两件只有 `serverId`）。

| 事件 | 谁发 | subject | payload |
|---|---|---|---|
| `servers.server.created` | 登记 | 服务器编号 | `serverId`、`name`、`actorId` |
| `servers.server.updated` | 改、设置变了 | 服务器编号 | `serverId`、`actorId`、`changes` |
| `servers.server.deleted` | 删除 | 服务器编号 | `serverId`、`name`、`actorId` |
| `servers.server.unreachable`、`servers.server.reachable` | 验活从通变成连不上；从连不上变成通 | 服务器编号 | `serverId` |
| `servers.visibility.changed` | 整体替换认领 | 组编号 | `groupId`、`actorId`、`changes`（`serverIds` 的 from 和 to，全量，不记差集） |

- **`changes` 的记法**：只列真变了的键，至少一处（形状上保证）。`name`、`baseUrl`、`avatar`、`note` 各是 `{ from, to }` 两个串。`connection` 只记键名和「变了」：`{ changed: true }`，不记值（规格「事件」一节）；`appRoot` 同样只记 `{ changed: true }`——RL-61 说事件的 payload 不应出现应用根目录，带值的 `{ from, to }` 就把它泄出去了。同一次设置里两样都变了，两样都在 `changes` 里，一条事件。
- **删服务器不发 `servers.visibility.changed`**：认领关系是随约束删掉的，没有本模块的代码参与（RL-63）。
- 六个名字都是三段，`eventName` 现有规则放行。

## 文件怎么分

每个文件 ≤400 行、`service.ts` ≤300 行（铁律 8）。SQL 只在 `repo.ts` 和 `schema.ts`；`schema.ts` 只为了外键 import `@nexus/identity`（出口导出的 `identityGroups`），不依赖本模块的别的文件。

| 文件 | 放什么 |
|---|---|
| `index.ts` | 唯一出口：装配、10 条路由的绑定、结果翻话、导出契约、错误码、事件、类型、三张表的定义（第二波的外键引用 `servers`）、`createSshExecutor`、`createFakeExecutor` |
| `routes.ts`、`schemas.ts` | 10 条路由的声明（纯数据）；`Server`、`ServerSettings`、`Connection`、请求体和响应的形状、上限常量、码点的数法 |
| `rules.ts` | 名字、入口地址、头像字、备注、连接档案、应用根目录的规则（纯函数） |
| `codes.ts`、`events.ts` | 3 个失败码；6 个事件与 payload 形状 |
| `service.ts` | 门面，只做分派 |
| `registry.ts`、`settings.ts`、`visibility.ts` | 登记、改、删、清单、读单条；设置的读和整体替换；一个组看得见的服务器（同工程模块的 `group-visibility.ts`） |
| `reachability.ts`、`keepalive.ts` | 验证连接、探一台、记一次结果；定时器、互斥、重估、关停 |
| `executor.ts`、`ssh-executor.ts` | 接口、`ExecutorError`、`classifyFailure`、`quoteForRemoteShell`；真实实现 |
| `repo.ts`、`schema.ts`、`shared.ts` | 全部 SQL；三张表与外键；依赖的形状、上下文（`emit`）、`Caller`、可见性范围、时长类常量 |
| `testing/fake-executor.ts` | 假执行器 |

组合根的接线：`createServersModule({ db, repo?, eventLog, groupExists, executor, timers, log, now, tuning? })`。`apps/api` 加 `ServersOptions { executor?, repo?, timers?, tuning? }`（测试缝，同 `QueueOptions`）；`ComposeInput` 加 `deployKeyFile?`、`serversExecutor?`；`contract-sources.ts` 加 `serversContract`；`main.ts` 的关停顺序把 `servers.service.shutdown()` 放在最前。

## 配置

`apps/api/src/config.ts` 加两项，照「环境变量是配置的唯一来源」的既有规矩：

- `DEPLOY_KEY_FILE`：部署钥匙文件的位置（规格 RL-14），缺省没有。给了就在启动时校验：文件在、平台读得到；POSIX 上权限只给运行平台的那一个用户（别人能读的钥匙 ssh 自己也会拒绝，不如启动时说清）。**内容不读进 Node 进程**：钥匙交给 ssh（`-i`），平台只认位置（裁决第 5 题）。
- `SERVERS_EXECUTOR`：缺省 `ssh`（真实实现）；`fake` 是仓里的假执行器，只给端到端和手工走查用。`NODE_ENV=production` 时取 `fake` 起不来（裁决第 4 题）。

- **专用 `known_hosts`**：`<DATA_DIR>/ssh/known_hosts`，由数据目录派生，不另设配置项；配了钥匙时启动建出目录。主机密钥变了、确认无误之后要更新它，是在平台所在的机器上手工删那一行——记进模块卡。
- **钥匙必须是不带口令的**（`BatchMode=yes` 下没有人回答 ssh 的提问）：记进模块卡和 README 的配置一节。
- **钥匙的内容不进库、不进接口、不进事件、不进日志**（RL-14）。怎么钉：集成测试配一个内容是已知串的文件（一行记号，不是真钥匙），走完登记、读、改、设置、验证连接、删，把**全部响应正文、事件表里 `source = 'servers'` 的行、内存日志的每一行**序列化后断言不含那个串。真实实现里平台从头到尾不读这个文件（只有一次「在不在、读不读得到」的检查），所以这条断言不只在假执行器上成立。
- 时长和上限是模块常量，都能从构造参数 `tuning` 替换（测试拨表、换桩）：验活一轮 180 秒（RL-21，沿用旧值）；一条命令的超时 10 秒（RL-20）；关停等在跑的那一轮 2 秒；名字 64 个码点、头像字 2 个、备注 2000 个、应用根目录 1024 个字符（RL-11、RL-13；后三个没有实测依据）；页面轮询 5 秒（验活三分钟才可能变一次，取 5 秒是为第二波的健康和待发布）。

## 页面

| 路由 | 谁能看 | 内容 |
|---|---|---|
| `/servers` | 所有登录的人 | 标题「服务器」，管理员在页头有「登记服务器」；从上到下：进度区（第二波）、服务器卡清单、历史（第二波） |

- **文件路由**：`apps/web/src/routes/servers/index.tsx`。侧栏「开发」组在「会话」之后加一项 `{ to: "/servers", label: "服务器" }`。以生成的 `routeTree.gen.ts` 为准。
- **取数都走生成的客户端**（RL-64）：服务器清单 `GET /api/v1/servers`，5 秒轮询；管理员编辑时另取那台的设置（一次）。数值不进页面（ADR 0004）；对话框用 `Dialog`，两步确认用 `ConfirmButton`，失败常显用 `Notice`，清单用 `ItemList`；全程不用浏览器原生对话框。
- **服务器卡**（`components/servers/server-card.tsx`），从上到下四块。给第二波留的位子现在就定好：

  | 块 | 第一波 | 第二波往里加什么 |
  |---|---|---|
  | 头：头像字、名字、验活徽章、「打开生产面」 | 头像字空就回落成名字的第一个字。验活三样：通（绿点，「连得上」）；连不上（红点，「连不上 · 上次连得上 X」，从没连得上过就不带后半句；这个时刻是 `lastReachableAt`）；没探过或没配置（灰点，「还没验证过」；管理员的卡里取了设置，说得出「没配置」）。「打开生产面」有 `baseUrl` 才有：新标签页，`rel="noopener noreferrer"`，不带任何票 | 不动 |
  | 绑定行（`bindings` 插槽） | 空的：卡的属性里有一个 `bindings?: ReactNode`，第一波不传 | 每条绑定一行：工程名、健康圆点（七种各一个样子，悬停有说明）、待发布徽标、发成的提交的前七位、上一次发布的结果、「发布」按钮 |
  | 管理员的动作行 | 编辑、验证连接、移除（`ConfirmButton`，第一下变成「再点一次确认」，`confirmTitle` 说明「移除后这台服务器从清单里消失，用户组的认领关系一并删掉」） | 加：把工程加进这台或移出、停用与恢复、自动发布开关。移除的说明到时补「要先移走绑定」 |
  | 结果条 | 验证连接（按钮点一下，它什么都不改；在途时锁住、字换成「正在验证…」，至多 10 秒）的结果常显在卡内：通是一句成功提示（带用了多少毫秒），不通是 `reason` 那句；同时让清单重取，徽章跟着变。别的请求失败也在这里 | 加：移除被拒（`servers_has_bindings`）的原因 |

  组件的属性：`ServerCard({ server, admin, settings?, bindings? })`。`admin` 是假就只画头和绑定行，也不发那几条请求（管理员的取数住在 `admin` 为真才挂载的那一层）。**卡本身不取数**，取数在页面：第二波把绑定行的数据从发布模块的路由取来、从上面插进去，卡不用改。
- **登记和编辑表单**（`components/servers/server-dialog.tsx`）：一个对话框两个模式。字段：名字（必填）、入口地址、头像字、备注；**连接档案和应用根目录也在这个表单里**（用户、主机、端口三个输入框，应用根目录一个，编个「连接」的小标题）。登记时先 `POST`，填了档案或应用根目录再 `PUT settings`——两步都是页面发的，后端不替页面拼；第二步失败了对话框不关、常显那句话，并说明「服务器已登记，连接设置没存上」，再点保存只重发设置那一步（不重复登记）；编辑时 `PATCH`（四样里有变才发）加 `PUT settings`（总是整体替换）。409 `servers_name_taken` 的那句挪到名字那一栏挨着说（同建号的做法）；别的失败在对话框里常显。成功后关对话框、更新清单缓存（`setQueryData`，同组详情页）。
- **「用户组看得见的服务器」在哪编辑：用户组页的组编辑表单里**（任务书要结论）：在「可见的工程」下面加一块「可见的服务器」，同一套加选清单（`PickRow`，点一下加入或移出，页面把替换后的全集提交给 `PUT /api/v1/groups/{groupId}/servers`）。服务器页不放：认领是组的事，和「可见的工程」是同一类操作，挨着放只学一次；那也是旧路由 R074 的原位。`routes/groups/$groupId.tsx` 已经 370 行，加不进去——两块面板抽成一个通用的 `components/groups/visibility-panel.tsx`（属性：标题、图标、候选项、已选编号、提交函数），组详情页两处用它，行数反而降。
- **非管理员**：打得开 `/servers`（这页本来就人人能开，不用 `AdminRequired`），看得见自己看得见的卡，没有管理员的按钮。失败翻译（`apps/web/src/lib/failure.ts`）加三个码的人话。

## 端到端

`apps/web/e2e/servers.spec.ts`：真浏览器、真 cookie、页面自己的源、仓里的假执行器。

- **假执行器怎么接进端到端**：`playwright.config.ts` 给后端进程的环境加 `SERVERS_EXECUTOR=fake` 和 `DEPLOY_KEY_FILE=<本轮数据目录>/deploy-key`；`e2e/run.ts` 起后端之前往数据目录写那个文件（一行固定的记号，不是钥匙）。走的是和生产一样的配置路径，没有为端到端开后门。
- **走查**（规格 RL-69 的前半里归第一波的部分）：
  1. 管理员登记「演示服务器」：入口地址 `https://app.example.com`，连接档案 `deploy@10.0.0.1`、端口 22 → 卡出现，「还没验证过」。
  2. 点「验证连接」→ 卡内「连得上」，徽章变绿。
  3. 登记「坏钥匙」：连接档案 `deploy@badkey.example.com` → 验证连接 → 卡内常显的一句含「钥匙」，徽章是「连不上」。
  4. 用户组页：建一个组，拉一个新建的同事进去，把「演示服务器」认领给它。那个同事登录：清单里两台都在（本组认领的看得见，规格 RL-15），没有管理员的按钮；另一个不在任何组的账号登录：清单里只有没人认领的「坏钥匙」，按编号读「演示服务器」是 404；管理员的清单里两台都在。（2026-11-30 订正：原稿写成组里的同事看不见本组认领的那台，和规格 RL-15 相反；T-0050 实现实弹后照规格改。）
  5. 管理员移除「坏钥匙」：第一下按钮变成「再点一次确认」，卡还在；第二下卡消失。
- 全程 `watchForMistakes`：没有脚本异常，没有浏览器原生弹窗。另起的账号、组、服务器都带本轮的时间戳（规格文件并跑、共用一个后端；重试不重置后端数据）。

## 验证

规格 RL-01 到 RL-21 每一条的落点（RL-08、RL-09 并入各处）：

| 规格 | 验什么 | 在哪一层、哪个文件 |
|---|---|---|
| RL-01 | 十条操作的 `x-auth` 与表一致，路径参数名是 `serverId`、`groupId` | 契约测试 `apps/api/src/servers-contract.test.ts` |
| RL-02、RL-03、RL-04、RL-07 | 缺 `name`、`port` 不是 1 到 65535 的整数、`connection` 带 `password`/`key`/`keyFile`、`serverId` 不是 UUID 各 400，服务器数和事件数不变、假执行器调用数 0；十个旧路径读和写各 404；三个码各被断言打到（`servers_has_bindings` 见裁决第 7 题）；未登录打十条路由一律 401，带 `X-Forwarded-For: 127.0.0.1`、旧的时间戳和签名两个请求头、旧的钩子令牌请求头也是 401，全程假执行器调用数 0 | 集成 `servers-guards`、`servers-registry`、`servers-reachability`；契约 `servers-contract`；单元 `registry.test.ts` |
| RL-05、RL-06 | 乙按编号读看不见的服务器：404，响应体去掉 `requestId` 后与不存在的编号逐字相等，清单里不出现；每个场景的响应正文不含 `DATA_DIR` 的值、钥匙文件的位置、假执行器编排的那句标准错误原文；`connection`、`appRoot` 只出现在 admin 的操作里；非管理员的清单和详情里没有任何值等于档案里的用户名或主机名；失败场景的日志里有同一请求号的报错行 | 集成 `servers-guards`、`servers-visibility`；契约 `servers-contract` |
| RL-08、RL-09 | `pnpm run arch` 通过；「组在不在」换成恒假的桩，两条组的路由 404；`canSee` 换成恒假的桩，按编号读一律 404；写库和发事件同事务（RL-62 的场景） | 架构闸；集成 `servers-visibility`、`servers-guards`、`servers-events` |
| RL-10 到 RL-13 | 名字、入口地址、连接档案的规则表驱动；登记逐字段对上、`reachability` 是 unknown、假执行器调用数 0；建 `prod-a` 后再建 `Prod-A` 得 409；设置后读回三个字段逐个对上 | 单元 `rules.test.ts`；集成 `servers-registry` |
| RL-14 | 配置项的缺省与校验；不配钥匙：登记 201、验证连接 409 `servers_unconfigured`；已知串不出现 | 单元 `apps/api/src/config.test.ts`；集成 `servers-reachability`、`servers-events` |
| RL-15、RL-16 | 甲、乙、丙（不在任何组）、管理员四个人的清单；甲按编号读乙组认领的得 404；不存在的编号 400、换序不写不发、换成子集读表只剩它、删组后行随约束没且不发事件 | 集成 `servers-visibility` |
| RL-17 到 RL-19 | 改备注发了事件、更新时间变了；原值重发什么都不变；设置原样重放事件数不变；接口文档里没有请求体含 `servers` 数组的路由；没有绑定时删 200、认领关系随约束没、不发 `visibility.changed`；引用约束的拒绝翻成 `servers_has_bindings`（裁决第 7 题） | 集成 `servers-registry`；契约 `servers-contract`；单元 `registry.test.ts` |
| RL-20 | 假执行器回成功：200、`latencyMs` 非负整数、读表是 ok；回认不过钥匙：`ok` 假、`reason` 含「钥匙」、不含标准错误原文、读表是 unreachable；没钥匙 409；没档案 409；挂起：拨到 10 秒回超时那句 | 集成 `servers-reachability` |
| RL-21 | 没有配了档案的服务器：定时器队列空（没配钥匙也空，裁决第 9 题）；配一台：每 180 秒一轮，调用数每轮加一，读表随假执行器变；两台里一台抛错另一台照常；关停后队列空；读清单调用数 0 | 集成 `servers-reachability`（假定时器）；单元 `keepalive.test.ts` |
| RL-60 到 RL-63 | 六个事件逐场景：类型、`source`、`subject`、键集合、`traceId` 等于响应头的请求号；不含档案的三个值、应用根目录、钥匙串、报错原文；登记、改、设置、认领、记验活五个场景的同事务回滚（仓储在写入后抛错）；没变的写不发 | 集成 `servers-events`；单元 `events.test.ts` |

其余几层：

| 验的是什么 | 在哪一层 |
|---|---|
| 规则的表驱动（名字、入口地址、头像字、备注、连接档案、应用根目录）；`classifyFailure` 的表（上面那张表每一行各一例，加「认不出的归连不上」）；远端加引号（带空格、带单引号、带 `$` 的参数）；六个事件名过 `eventName`、payload 形状（`changes.connection` 只许是 `{ changed: true }`）；验活的重估（没有可探的不约、有了才约、约着的不重新计时、一轮在跑时不动作、关停清空）；各常量的缺省值；`has_bindings` 的翻译（裁决第 7 题） | 单元测试，表驱动，不碰数据库 |
| 真实执行器：可执行文件换成 `node`——回一句仿 ssh 标准错误的话、退出码 255，按表分类；`-e "setTimeout(() => {}, 60000)"` 加 300 毫秒的超时：按超时拒绝、超时回调带着进程号（进程已收）；起出来的命令行逐个参数对（`-F none`、`BatchMode=yes`、`--` 之后才是主机名） | 集成测试 `apps/api/src/servers-executor.integration.test.ts`，不需要装着 ssh |

- 集成测试住在 `apps/api/src/servers-*.integration.test.ts`，五个文件加一个执行器的（预算的 p95 归量测 `*.perf.test.ts`，走查归端到端 T-0050）：`servers-guards`（RL-02、03、05、06、07）、`servers-registry`（RL-10、11、13、17、18、19 加设置）、`servers-visibility`（RL-15、16 和两根桩）、`servers-reachability`（RL-14、20、21）、`servers-events`（RL-60 到 RL-63）、`servers-executor`。公用件 `apps/api/src/testing/servers-stage.ts`：现场（三个账号加管理员、假执行器、假定时器、路由小抄、直读三张表和事件）。L2 给集成的预算是 420 秒（2026-11-30 起），不再多切文件。
- **测试怎么不踩前几片的坑**：等条件用拨表加 `whenIdle()`，不睡固定时长；验活的测试直接调 `runRound()`，定时器的行为用假队列验（断言挂着的个数）；起真进程的用例给显式超时，并把应用的 warn 和 error 摊进断言（`dumpWarnings`）。
- 真并发的那一半（RL-11 的两个同名请求只成一个）要在真 Postgres 上验，进程内的库把请求串行化了——记进模块卡（同前几片的口径）。

## 预算

读接口 p95 ≤ 100 毫秒，写接口 ≤ 200 毫秒（任务书 §10.3）。

| 路由 | 预算 | 理由 |
|---|---|---|
| 清单、按编号读 | ≤ 100ms | 纯库：一张表加一个 `EXISTS` 子查询。**绝不等远端**——清单上的验活是库里的旧数，读路由不探（RL-21） |
| 登记、改、删、设置的读和写、认领的读和写 | ≤ 200ms | 纯库，一两句 SQL 加一条事件。登记不连那台机器（RL-10）。写完的重估是一条 `EXISTS` |
| 验证连接 | **p95 ≤ 3 秒，单次上界 10.5 秒**（ADR 0007 式的例外，裁决第 8 题） | 等远端：一回 ssh（握手、认钥匙、跑一条 `true`）。内网里通常是几百毫秒，连不上的要等到 10 秒超时。低频（登记时、排障时才点）；同步语义值得保——点一下就看到结果，改成 202 加轮询要多一个「验证中」状态和一条读结果的路由，规格没有。10.5 秒是 10 秒超时加收进程的余量 |
| 验活一轮（不在请求路径上） | 台数乘至多 10 秒 | 串行；台数是个位数 |

数字留到发布前量，记进 `modules/servers/module.md` 的「实测」；真机上的数同一次验（2026-11-30 订正，审查移交项 11：原写「实现时记」，模块卡按「发布前的验收再量」留空是对的）。

## 卡拆分

两张卡，T-0049 起。前端不必等后端整张卡：T-0049 的路由声明和重生成的客户端一落，T-0050 就能开工。审查卡等第二波之后由编排者定。

| 编号 | 卡 | scope（tasks.json 的字段） | 验收 | 依赖 |
|---|---|---|---|---|
| T-0049 | 实现：服务器登记（后端）。`servers` 模块骨架、迁移 `0009_servers.sql`、10 条路由、可见性、设置、验证连接、验活定时器、6 个事件、执行器的接口与真实实现、假执行器、组合根接线、配置两项、`modules/servers/module.md`、README 的配置一节 | `modules/servers/**`、`apps/api/**`、`packages/api-client/**`、`packages/contracts/**`、`pnpm-workspace.yaml`、`turbo.json`、`README.md`、`docs/changes/2026-11-26-dev-face/tasks.json` | `pnpm contracts`；`pnpm contracts -- --check`；`pnpm --filter @nexus/servers test`；`pnpm --filter @nexus/api test:integration`；`pnpm --filter @nexus/api migrate:check`；`pnpm verify` | T-0048 |
| T-0050 | 实现：服务器页与组页的可见服务器（前端）。`/servers`、侧栏一项、服务器卡、登记和编辑对话框、验证连接的结果、两步确认、用户组页的「可见的服务器」、失败翻译三个码、端到端 | `apps/web/**`、`packages/ui-kit/**`、`docs/changes/2026-11-26-dev-face/tasks.json` | `pnpm --filter @nexus/web test`；`pnpm --filter @nexus/web typecheck`；`pnpm gate:l3` | T-0049 |

## 不做什么（照规格「明确不做的」，第一波相关的）

服务器记录上的角色、备用入口地址、验活开关、远端目录布局、包镜像；签管理票，「打开生产面」带票；经 ssh 读对端钥匙的配对；整表回写和版本号；服务器记录的创建人（`Server` 里没有，不擅自加）；验证连接之外的手动探测口，验活的手动开关；清单翻页、搜索；每台服务器各配一把钥匙（平台一把）；传文件、按命令编排线上状态、服务单元（第二波）；旧登记表的迁移；常驻在服务器上的代理（换传输时只改 `ssh-executor.ts`）；入口地址通不通的探测（验活探的是连接档案那条路）。

## 遗留（不阻塞本片，记在案）

- 真并发（两个同名请求、两个请求各改一台）要在真 Postgres 上验；进程内的库串行。
- `known_hosts` 里主机密钥变了之后要人手工删那一行，没有接口。要不要「重新信任这台主机」的管理动作，等有人提出。
- 入口地址的规则在应用层（`config.ts`）和本模块（`rules.ts`）各有一份，模块不能 import 应用层。两份互相指着（注释）；第三份出现时抽进基础包。
- 真实执行器在真机上的耗时，留到发布前的真机验收（规格「未确定」）；主机密钥变了的原因（重装还是有人在中间）平台判断不了，只能拒绝并说清。
- 第二波要「移除服务器」的确认常显「要先移走绑定」那句话时，可能要给 ui-kit 的 `ConfirmButton` 加一个「进入确认态」的回调，卡里据此显示一句；归 06b 定，这一波不动 ui-kit。
- 定时器的形状借自会话模块的出口（裁决第 3 题）：第二波再借时抽成 `packages/` 下的一个小包，一次改三个模块的 import。
- 以下四条是 2026-11-30 第一波独立审查（`review-06a-servers.md`）记下的，这一波不改：
  - 登记的 `update` 是「读—合并—写四列」，同一台的两个并发改在毫秒窗口里会互相覆盖；整体替换一个组的认领时「原来那份」在事务外读，事件里的 `from` 可能不准（D-04、D-05，读码所见，进程内的库把事务串行化、打不出来）。第二波动这两处时改成只写请求带的键、读的那句加锁、两处读挪进事务；真 Postgres 上补一条并发用例。
  - 同一张卡上，上一次动作的失败提示会被下一次动作清掉（D-10）。第二波动管理员卡时改成提示带上是哪个动作的、只顶掉同一个动作的旧提示。
  - 管理员进页面时每台多发一次设置读取（清单 1 次加每台 1 次）：台数个位数到几十，接受。第二波别为绑定行再加一轮——绑定清单一次取全、页面按服务器分组；过五十台再议给 `Server` 加「有没有配档案」。
  - 页面没法提前知道平台配没配部署钥匙，验证连接点了才回 409：不给 `Server` 加键。第二波的预检遇到同一个码时一并定页面怎么说。

## 编排者裁决（2026-11-30，设计代理的九道待裁点）

每题三样：题面、证据、推荐。编排者同日裁决，**九道全部采纳推荐**；各题末尾「裁决」一行是裁的话。第 5、6、9 题的推荐比规格的字面多或少一点，规格已随之出勘误（RL-14、`Server` 的第十个键、RL-21）。

1. **主机密钥怎么对。** 题面：`StrictHostKeyChecking` 取 `accept-new`（第一次连把主机密钥记下，之后变了就拒绝），还是 `yes`（必须先有人把主机密钥写进平台的 `known_hosts`，否则一律拒绝）。证据：平台的 `known_hosts` 起先是空的。取 `yes` 的话，每登记一台都得有人先到平台所在的机器上取一回主机密钥写进去，而十条路由里没有「读主机密钥」的位置，验证连接只能回一句「主机密钥没记录」，管理员下一步没有入口。`accept-new` 的暴露面只有「第一次连那一回」；连接档案是管理员填的，连的是登记的机器，平台是单进程的内部工具（规格「未确定」）。`no` 不考虑：变更时只警告，在 `BatchMode` 下等于拒，语义含糊。推荐：`accept-new`。主机密钥变了单独认出来、单独一句话（「执行器的接缝」那张表的第四行）。
   裁决：采纳——`accept-new`，专用 `known_hosts`；主机密钥变了单独一句话。

2. **读不读平台所在机器的 ssh 配置。** 题面：`-F none` 完全不读，还是让 ssh 照常读运行平台那个用户的 ssh 配置文件。证据：读了可以靠配置文件做跳板机（`ProxyJump`）、按主机换算法这类事，不用改代码。代价是平台的行为多了一个来路：排障时要到那台机器上查某个用户的配置文件，配置里的通配主机段还能改写平台没有显式给的选项。git 执行器的先例是不读服务器用户的配置（规格 P-18，起因是提交者身份里带出了机器内部的域名）。推荐：不读（`-F none`）。真要跳板机时另开一项配置（比如平台自己的 ssh 配置文件的位置），到那时再定。
   裁决：采纳——`-F none`，不读平台用户的 ssh 配置。

3. **定时器的形状从哪来。** 题面：`Timers`、`createRealTimers` 从 `@nexus/sessions` 的出口借（队列模块的先例），本模块自带一份，还是抽成一个基础包。证据：队列已经这么借了一回（`modules/queue/dispatcher.ts` 第一行、`shared.ts`），假定时器在仓里已经有三份拷贝（会话的 `testing/`、队列的 `testing/`、`apps/api/src/testing/queue-stage.ts`）。第二波的发布模块还要再借一回（探测、自动发布的定时器）。本模块自带是又一份约 30 行的拷贝；抽成包要动会话、队列两个已验收模块的 import，超出本片的范围。推荐：这一波照先例借，`servers` 到 `sessions` 只为这一样；记进遗留：第二波再借时抽成 `packages/` 下的一个小包，一次改三个模块的 import。
   裁决：采纳——这一波照先例借；第二波的设计把它列进待办：抽成小包，连同会话、队列两处 import 一次改掉。

4. **端到端怎么启用假执行器。** 题面：设一个产品里的开关 `SERVERS_EXECUTOR=fake`，还是不设产品开关、只留组合根的测试缝。证据：端到端起的是真的 `node src/main.ts`（`playwright.config.ts` 的 `webServer`），够不着组合根的参数。假助手的先例是让一项正当的配置（`ASSISTANTS`）指向仓里的假件；执行器没有这样的「位置」配置可指。开关留在生产配置里的风险：有人在生产设了 `fake`，验证连接和第二波的发布全部对着假的跑，而页面上一片绿。推荐：设 `SERVERS_EXECUTOR`，缺省 `ssh`；`NODE_ENV=production` 时取 `fake` 起不来（配置校验在启动时做）；README 写明它只给端到端和手工走查。
   裁决：采纳——`SERVERS_EXECUTOR`，production 取 `fake` 起不来。

5. **钥匙要不要读进平台的内存。** 题面：规格 RL-14 写「启动时读到」。是启动时把钥匙文件的内容读进内存，还是只校验文件在、读得到，内容始终只由 ssh 读。证据：编排者的倾向是起系统的 ssh，钥匙由 ssh 用 `-i` 自己读。平台若读进内存，就得经环境变量或临时文件再递给 ssh：前者让钥匙出现在子进程的环境里，后者要建、删一个权限正确的临时文件——两条都比「不读」多一个泄漏面。不读的话，RL-14 的「不进库、不进接口、不进事件、不进日志」是结构上成立的，不靠自觉。推荐：只校验，不读；「启动时读到」理解成「配置项在启动时读到」。编排者若认为规格的字面必须守住，需要的是一次规格勘误，不是改实现。
   裁决：采纳——只校验不读；规格 RL-14 已出勘误。

6. **「连不上，带上次成功的时刻」的数从哪来。** 题面：规格 RL-65 要服务器卡显示「连不上，带上次成功的时刻」，可 `Server` 的九个键里只有 `reachabilityCheckedAt`（最近一次验活的时刻，不论通不通），没有「上一次通是什么时候」。加第十个键 `lastReachableAt`（规格勘误），还是页面退一步显示「上次探测 X」。证据：九个键推不出「上次成功」。表里加一列 `last_reachable_at` 是一行的事；接口上多一个键要动规格里三处「九个键」和契约测试。退一步显示的话，一台连着三天连不上的和一台刚刚开始连不上的，在页面上长得一样——RL-30 对健康圆点特意要求「上次正常：X 分钟前」，是同一条道理。推荐：加第十个键 `lastReachableAt`（没有是空串），请编排者发一次规格勘误。裁「不加」时页面照「上次探测」显示；那一列照样落库（不发到接口上），第二波要时不用再迁移。
   裁决：采纳——加第十个键 `lastReachableAt`；规格已出勘误。

7. **`servers_has_bindings` 第一波怎么验。** 题面：这一码是「库的引用约束拒绝，系统只翻译」，可引用约束（`bindings` 表）要到第二波才建。第一波留一句没法断言的翻译，还是现在就验它。证据：规格 RL-04 要八个码每个至少被一条断言打到（整片的验收）。身份模块的 `identity_user_has_projects` 当时有真外键可打；本模块的仓储是接口，可以换成「删的时候抛一个带 SQLSTATE 23001 的错」的桩。推荐：翻译现在就写；第一波用仓储桩在单元测试里打一次（`registry.test.ts`），第二波建了 `bindings` 表之后在集成测试里用真外键再打一次——06b 的验证表里记一行。
   裁决：采纳——第一波用仓储桩在单元测试里打一次，第二波用真外键再打。

8. **验证连接的预算例外。** 题面：读 100、写 200 毫秒之外，验证连接要等远端至多 10 秒。数值定多少。证据：ADR 0007 的三条理由这里都成立——低频（管理员登记时或排障时才点），同步语义值得保，上界硬（10 秒超时加收进程）。内网上一回 ssh 的握手加认钥匙通常是几百毫秒；开发机上没有实测，第一波不起真 ssh。推荐：p95 ≤ 3 秒、单次上界 10.5 秒，第 6 片收口时写进任务书 §10.3 的补记；真机数字发布前量，超了回这张记录重裁。
   裁决：采纳——p95 ≤ 3 秒、单次上界 10.5 秒；收口时写进任务书 §10.3。

9. **没配部署钥匙时验活约不约。** 题面：规格 RL-21 说「有配了连接档案的服务器才约」。没配钥匙时也照约（探了全记成连不上），还是再加一个条件「配了钥匙才约」。证据：规格 RL-14 说没配钥匙时验证连接回 409 `servers_unconfigured`——同一个原因，定时器那边却把每台服务器记成 unreachable，并发一串 `servers.server.unreachable`。那是平台自己的配置状态，不是服务器的状态；第 8 片接上告警之后就是一波假告警。推荐：加这个条件（`sync()` 里多看一样）；请编排者在规格 RL-21 那句话里补半句。
   裁决：采纳——没配钥匙不约；规格 RL-21 已补半句。
