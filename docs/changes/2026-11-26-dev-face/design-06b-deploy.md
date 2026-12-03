# 设计：第 6 片第二波——发布

| 项 | 内容 |
|---|---|
| 日期 | 2026-11-30 |
| 状态 | 定稿（2026-11-30 编排者审毕，文末十道待裁点九道采纳推荐；第 4 题改判——待执行迁移的预告改由平台用 git 从裸仓算、真正的待执行挪到迁移那一步由工程自己的列出命令定，连带第 1 题发起和预检的远端那一段缩成一条连通性命令；规格的勘误由编排者出）。实现照它做，改动走新的变更 |
| 跟着 | [proposal.md](proposal.md)、[规格：发布与服务器](../../spec/release.md)（69 条 + 七道裁决，2026-11-30 定稿，不重裁）、[设计 06a](design-06a-servers.md)（第一波，定稿）、[设计 05](design-05-queue.md)、[ADR 0002](../../adr/0002-模块解剖与契约管线.md)、[ADR 0004](../../adr/0004-视觉语言.md)、[ADR 0006](../../adr/0006-模块之间的三种关系.md)、[ADR 0007](../../adr/0007-新建工程的耗时与预算例外.md) |

行为以规格为准。规格把第 6 片分成两波：**这一份只管第二波**——模块 `deploy`，规格 RL-01 的后十二条路由、RL-22 到 RL-59、十个 `deploy.*` 事件、服务器页里的绑定行与发布入口、进度区和历史、端到端 RL-69 的后半。对第一波只调它出口上的三样，签名一个字不改（「模块边界」）；06a 留给这一波的活——定时器抽成小包、假执行器的扩展、`ConfirmButton` 的回调、`servers_has_bindings` 用真外键再打一次——都在「卡拆分」里。规格没写到、实现要拿主意的地方，本文定下并说为什么。

## 模块边界

**新模块 `deploy`，住在 `modules/deploy/`。** 骨架用 `pnpm new:module deploy --title <一句话>` 起。规格 RL-08、RL-09 定了方向和理由，不重复。

- **对服务器模块：只调出口的三样**（`ServersService.canSee(caller, serverId)`、`ServersService.connectionOf(serverId)`、模块对象上的 `executor`），类型照 06a 抄，本模块只认 `Pick` 出来的形状。**只增不改的两处**（06a「出口」一节授权的加法，裁决第 9 题）：

  | 加什么 | 形状 | 为什么 |
  |---|---|---|
  | 传文件（`Executor` 接口加一个方法） | `upload(target: Connection, localPath: string, remotePath: string, options: RunOptions): Promise<void>` | 取码要把一份包放到服务器上。`run`、`configured`、`ExecutorError` 一字不动 |
  | 一个只读小口、取两样（`ServersService` 加一个方法） | `factsOf(serverId: string): Promise<{ name: string; appRoot: string } \| undefined>` | 发起那一刻要记服务器的名字（`Release.serverName`），远端路径要拼应用根目录。两者都是登记的事实，只读库；不存在回 `undefined` |

  并轮时另调 06a 已经写好的 `recordReachability(serverId, result, traceId?)`（「探测与待发布」；2026-11-30 勘误：T-0055 之后多一个「探的那一份档案」参数，见 06a「出口」一节）。`deploy_bindings.server_id` 对服务器模块出口导出的 `servers` 表建引用约束（`ON DELETE RESTRICT`，RL-19）：删一台有绑定的服务器靠库拒绝，本模块不回头问。
- **对工程模块：** 看不看得见只问 `service.canSee`（G-32，组合根接线，同队列）。要发的提交和部署声明从工程的裸仓读：`git: GitRunner` 和 `repoPathOf(projectId)`（就是 `projectRepoPath(root, id)`）由组合根接进来，**只读**（`log -1` 读最新提交、`show <提交>:<路径>` 读声明、`diff --name-only` 和 `ls-tree` 算迁移的预告、`archive` 导出要发的提交），不改裸仓、不装钩子（RL-54）。`project_id` 对工程表建引用约束（不许删，RL-22）。
- **对会话模块：零 import。** 自动发布靠组合根把「合入成功那一刻」的回调接给本模块的 `service.onMerged(projectId, commit)`。会话模块为此加一样（只增，动的是已验收的第 4 片，所以写清）：`SessionsDeps` 加可省的 `onMerged?: (input: { projectId: string; commit: string }) => void`，在 `mergeSandbox` 的记账事务提交**之后**调用；回调抛错只记日志，合入照样成功。同会话规格 A-55 的口径：合入的成败不看它。不接回调时靠探测的每一轮顺带看 `ahead`（规格「未确定」的推荐；这一波两条路都接，裁决第 8 题）。
- **对事件日志：** 写库和发事件同一个事务（RL-62）。**发事件之前先过形状**，多一个键当场抛（同前几片）——RL-61 靠这道闸。

## 形状

```
浏览器 ──会话 cookie──▶ 访问闸 ──▶ deploy 模块 ──┬──▶ 3 张表 deploy_bindings / deploy_releases / deploy_release_logs
                         │         │             ├──▶ 事件日志（和写入同一个事务）
                         │         │             ├──▶ 执行器（从服务器模块的出口拿）：七步、健康探测、启动对账
                         │         │             ├──▶ 工程的裸仓（git，只读）：最新提交、部署声明、导出包
                         │         │             ├──▶ 探测：一个定时器，60 秒一轮；unref、登记、关停清
                         │         │             └──▶ 在途的发布：每条一个登记在模块里的状态机（不留线程）
                         │         └─▶ servers 出口：canSee / connectionOf / executor（+ 只增的 upload、factsOf、recordReachability）
                         └─▶ projects 出口：canSee；git 执行器与裸仓路径由组合根接进来
合入成功（会话模块的回调，组合根接线）──▶ onMerged(projectId, commit) ──▶ 立刻重算 ahead、查自动发布
平台启动：…→ 队列对账 → 服务器模块看一眼 → 发布对账（每条在途的问一次服务器「当前」指向哪）→ 听端口
平台关停：发布模块清定时器、中止在跑的命令（至多等 2 秒，不改状态）→ 服务器模块 → 队列 → 会话 → 关库
```

| 住在哪 | 放什么 |
|---|---|
| `modules/deploy` | 12 条路由的声明、用例、仓储、3 张表、10 个事件、七步状态机、探测定时器、启动对账、部署声明的规则、远端命令的常量、测试、模块卡 |
| `packages/timers` | 新的基础包：定时器的形状、真实现、假实现（06a 裁决第 3 题留下的活） |
| `modules/servers`、`modules/sessions`、`modules/queue` | 只增：执行器的 `upload`、假执行器记下传的文件；`factsOf`；会话的 `onMerged`；三个模块的定时器 import 改指小包 |
| `apps/api` | 组合根接线（回调、git、裸仓路径、假执行器套假服务器）；启动和关停顺序各加一句；契约来源加一行；`testing/deploy-stage.ts` |
| `apps/web`、`packages/ui-kit`、`packages/api-client`、`packages/contracts` | 服务器页的绑定行、发布与进度、历史、回退；`ConfirmButton` 加三个可省的属性；失败翻译加五个码；端到端。十个事件名都是三段，`eventName` 现有规则放行 |

## 契约

### 十二条路由（规格 RL-01 的表，后十二条）

| 方法与路径 | operationId | 访问级别 | 请求体 / 查询串 | 成功 |
|---|---|---|---|---|
| `GET /api/v1/bindings` | `listBindings` | user | 查询串 `serverId`?、`projectId`? | 200 `{ bindings: Binding[] }` |
| `POST /api/v1/bindings` | `createBinding` | admin | `{ projectId, serverId }` | 201 `{ binding }`；已绑回 200 |
| `PATCH /api/v1/bindings/{bindingId}` | `updateBinding` | admin | `{ autoRelease }` | 200 `{ binding }` |
| `POST /api/v1/bindings/{bindingId}/disable` | `disableBinding` | admin | 无 | 200 `{ binding }` |
| `POST /api/v1/bindings/{bindingId}/enable` | `enableBinding` | admin | 无 | 200 `{ binding }` |
| `DELETE /api/v1/bindings/{bindingId}` | `deleteBinding` | admin | 无 | 200 `{ ok: true }` |
| `GET /api/v1/bindings/{bindingId}/releases/preflight` | `preflightRelease` | user | 查询串 `mode`?（`release` 缺省，或 `rollback`） | 200 `{ preflight: Preflight }` |
| `POST /api/v1/bindings/{bindingId}/releases` | `startRelease` | user | 无 | 202 `{ release }`，状态在跑 |
| `POST /api/v1/bindings/{bindingId}/rollback` | `rollbackBinding` | user | 无 | 202 `{ release }`，触发是回退 |
| `GET /api/v1/releases` | `listReleases` | user | 查询串 `projectId`?、`serverId`?、`status`?、`cursor`? | 200 `{ releases: Release[], nextCursor, hasMore }` |
| `GET /api/v1/releases/{releaseId}` | `getRelease` | user | 无 | 200 `{ release: ReleaseDetail }` |
| `GET /api/v1/releases/{releaseId}/log` | `readReleaseLog` | user | 查询串 `after`?（整数，缺省 0） | 200 `{ lines: [{ seq, at, text }], nextAfter, hasMore }` |

- **访问级别**照前几片：`route("user", …)`、`route("admin", …)`。两条 user 的读（绑定清单、发布记录清单）由用例过滤，按编号的读看不见回 404；预检、发起、回退看不见回 404；五条 admin 非管理员被访问闸拦在处理函数之前（403），处理函数里不再判（RL-34）。
- **形状都是严格对象，键不多不少**（规格「几样形状」）：`Binding` 十五键（规格勘误：原十四个加 `lastHealthyAt`，上一次判成 healthy 的时刻，从没有过是空串——裁决第 7 题）、`Release` 十四键、`ReleaseDetail` 是 `Release` 加 `steps`（七项，每项 `{ name, status, startedAt, finishedAt, reason }`）、`Preflight` 七键、日志行三项。时间的记法照规格：没有的值一律是空串，时间也是（`deployedAt`、`deployedCommit`、`lastReleaseId`、`healthCheckedAt`、`runningVersion`、`finishedAt`，七步里还没轮到的时间同）；`createdById` 没有是 `null`。枚举：`health` 七值、`status` 四值、`trigger` 三值、步骤名 `fetch`、`build`、`migrate`、`switch`、`restart`、`health`、`cleanup`，步骤结局 `pending`、`running`、`passed`、`failed`、`skipped`，原因码七个（RL-35）。生成的契约包是唯一出处。
- **请求体和查询串都是严格对象**（多一个键 400，RL-02）。`{ autoRelease }` 的值必须是布尔；`projectId`、`serverId`、`bindingId`、`releaseId` 必须是编号的形状；`cursor` 必须是编号、`after` 必须是不小于 0 的整数、`status` 必须是四值之一，否则 400。三条读路由的查询串是本仓第一次用 `request.query`（`@hono/zod-openapi` 的标准位置，处理函数读 `c.req.valid("query")`）。
- **`step`**：正在走的那一步；创建那一刻是 `fetch`（第一个还没轮到的），收场时是最后走的那一步。
- **五个失败码**（`codes.ts`）：`deploy_binding_disabled`、`deploy_release_in_flight`、`deploy_server_unreachable`、`deploy_nothing_to_rollback`（都是 409）、`deploy_declaration_invalid`（422）。找不到和看不见是已有的 `not_found`（404），两句话逐字相同；形状不合是 `invalid_request`（400）。
- **旧路径**：RL-03 归这一波的旧路径（`/api/platform/app-deploy`、`/api/platform/deploy-log`、`/api/projects/{name}/release`、`/api/projects/{name}/release-auto`、`/api/projects/{name}/migrations/pending`）一律 404，访问闸对没有声明的路由本来就回 404，模块不写代码。
- **预检的 `mode` 是规格路由表之外多出的一个查询参数**：规格 RL-35 要「一键回退的预检里，要发的提交是上一次发成的那个」，路由表里预检原是「无」参数，没有它页面问不出回退的预检。定成查询串 `mode=rollback`（缺省 `release`），别的键 400。编排者同日采纳，规格路由表补上这一格。
- **清单怎么过滤**（RL-27、RL-58，规格要「只回看得见工程也看得见服务器的」）：绑定和发布记录都是小表，一条 SQL 读出候选行，再对每个不同的工程问一次 `canSeeProject`、对每个不同的服务器问一次 `canSeeServer`，在内存里过滤。不建跨模块的联表，不读别人的表（铁律 7）。按编号读同理，两样都真才回。

## 表

迁移一条：`0010_deploy.sql`（06a 占 `0009`），三张表。每张都要在集成测试里真跑过表才算数（`migrate:check` 只重放 SQL）。

| 表 | 列 | 键与约束 |
|---|---|---|
| `deploy_bindings` | `id`、`project_id`、`server_id`、`enabled`、`auto_release`、`deployed_commit`（空串是没发成过）、`deployed_at`（可空）、`ahead`、`health`（七值，检查约束）、`health_checked_at`（可空）、`last_healthy_at`（可空：上一次判成 healthy 的时刻，接口上的 `lastHealthyAt`）、`running_version`（空串是没有）、`last_release_id`（uuid，可空）、`created_at`、`updated_at` | 主键 `id`。`(project_id, server_id)` 唯一（RL-22）。两个外键都不许删（RL-22、RL-19） |
| 同上，探测和自动发布的账（不进接口） | `unhealthy_rounds`（连续不是 healthy 的轮数，RL-33）、`auto_commit`（最近一次**自动发起**针对的提交，RL-53）、`auto_blocked_commit`（最近一次发 `deploy.auto.blocked` 针对的提交）、`unit_digest`（上次写上服务器的服务单元的散列，「七步」） | 都是 `NOT NULL`，缺省空串或 0 |
| `deploy_releases` | `id`、`project_id`、`server_id`、`server_name`、`binding_id`（可空）、`occupied_binding_id`（可空）、`commit`（四十位十六进制，检查约束）、`trigger`、`status`、`step`、`reason`、`switched_back`、`created_by_id`（可空，不建外键：建过发布的账号照样能删）、`started_at`、`finished_at`（可空）、`steps`（jsonb，七项）、`pending_migrations`（jsonb：发起那一刻平台用 git 算的迁移**预告**，名字的数组，只是预检卡上给人看的；算不出是 JSON 的 `null`） | 主键 `id`。`project_id` 不许删；`server_id` **不建外键**（历史要活得比服务器久，见下）；`binding_id` 随绑定置空；`occupied_binding_id` 不许删。下面的索引 |
| `deploy_release_logs` | `release_id`、`seq`（这条发布内从 1 连续）、`at`、`text` | 联合主键 `(release_id, seq)`。`release_id` 不许删（发布记录本来就不删，RL-59） |

```sql
ALTER TABLE deploy_bindings ADD CONSTRAINT deploy_bindings_project_id_projects_id_fk
  FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT;
ALTER TABLE deploy_bindings ADD CONSTRAINT deploy_bindings_server_id_servers_id_fk
  FOREIGN KEY (server_id) REFERENCES servers (id) ON DELETE RESTRICT;
ALTER TABLE deploy_releases ADD CONSTRAINT deploy_releases_binding_id_deploy_bindings_id_fk
  FOREIGN KEY (binding_id) REFERENCES deploy_bindings (id) ON DELETE SET NULL;
ALTER TABLE deploy_releases ADD CONSTRAINT deploy_releases_occupied_binding_id_deploy_bindings_id_fk
  FOREIGN KEY (occupied_binding_id) REFERENCES deploy_bindings (id) ON DELETE RESTRICT;
CREATE UNIQUE INDEX deploy_bindings_pair_unique ON deploy_bindings (project_id, server_id);
-- 在途互斥（RL-37、RL-23）：「在跑」的行，同一个工程至多一条、同一台服务器至多一条。靠库，不靠先查后写。
CREATE UNIQUE INDEX deploy_releases_one_per_project ON deploy_releases (project_id) WHERE status = 'running';
CREATE UNIQUE INDEX deploy_releases_one_per_server ON deploy_releases (server_id) WHERE status = 'running';
CREATE INDEX deploy_releases_history_idx ON deploy_releases (created_at DESC, id DESC);
CREATE INDEX deploy_releases_binding_idx ON deploy_releases (binding_id, created_at DESC);
```

- **在途互斥是三条约束，不是应用层的检查。** 发起直接插一行 `status = 'running'`：撞上前两条部分唯一索引里的任何一条（`isUniqueViolation`，沿 `cause` 链找 23505）就回 `deploy_release_in_flight`。两个请求同时到，库让恰有一个插得进去——真 Postgres 上也是，不靠进程内的锁（规格「未确定」里多实例那天要的库级锁，这三条已经是）。第三条管移除：在途的发布在 `occupied_binding_id` 上**占着**它那条绑定的位（插入时写上，收场的同一条 `UPDATE` 里置空），`ON DELETE RESTRICT` 让「删一条还有在途发布的绑定」被库拒绝（`isForeignKeyViolation`）→ `deploy_release_in_flight`。不用「先查有没有在途再删」：那句话在两个事务交错时会看走眼，引用约束不会。
- **核对现状再写**（RL-36）：发起的落库是一条 `INSERT INTO deploy_releases … SELECT … WHERE EXISTS (SELECT 1 FROM deploy_bindings WHERE id = $1 AND enabled)`，同一个事务里先 `SELECT … FOR SHARE` 锁住绑定行到事务结束。0 行时分两种：绑定不在回 404，在而不启用回 `deploy_binding_disabled`。停用是行级 `UPDATE`：它排在发起之后就得等发起的事务结束——在途的发布照常跑完（RL-24）；排在之前，发起读到的是「已停用」。
- **七步存在发布记录上的一列**（任务书要结论）：`steps` 是 jsonb 数组，建行时就是七项 `pending`。每一步开始和结束都是同一条 `UPDATE … WHERE id = $1 AND status = 'running' AND step = $2 RETURNING …` 改这一列里的一项，和发布记录的状态变化**同一条语句**——RL-47 的「同一个事务」结构上成立，不用另开一张表写七行、改十四回。七项的基数是固定的，没有「按步骤查发布」的读法，单独一张表换不来任何东西。
- **真变了才写**：自动发布开关是 `UPDATE … WHERE id = $1 AND auto_release IS DISTINCT FROM $2 RETURNING id`，0 行回 200 不发事件（RL-25）。绑定的插入撞 `(project_id, server_id)` 唯一索引就回已有的那条、200（RL-22）；工程或服务器不存在由外键拒绝，翻成 400 `invalid_request`（规格：「不存在的回 400」）。
- **历史比绑定和服务器都活得久**：`binding_id` 的外键设成随绑定置空（RL-23 的验收「绕过接口直接删…历史的 `bindingId` 变空串」打的就是它）。`server_id` 只存编号、不建外键：06a 的 RL-19 验收要的是「把绑定移走后删服务器：200，之前发布历史的 `serverName` 还是原来的名字」——建了「不许删」的外键，有发布历史的服务器就永远删不掉；建「随删置空」又丢了「历史行留着服务器」（规格 RL-23）。工程现在没有删除，`project_id` 的外键照 RL-22 建着不许删。
- **日志的游标和裁剪**：`seq` 在事务里取 `coalesce(max(seq), 0) + 1`（一条发布只有一个写者：它的状态机）；写入之后同一条事务里 `DELETE … WHERE release_id = $1 AND seq <= <新的最大序号> − 500`（RL-48、RL-59）。读是 `WHERE release_id = $1 AND seq > $after ORDER BY seq LIMIT 201`，回 200 行和 `hasMore`。
- **发布记录清单的游标**是末尾那条的编号：`WHERE (created_at, id) < (SELECT created_at, id FROM deploy_releases WHERE id = $cursor) ORDER BY created_at DESC, id DESC LIMIT 51`。游标不是已有的编号回 400。

## 部署声明（规格 RL-26）

**文件名 `nexus.deploy.json`，住在仓库的根目录**，从要发的那个提交里读：`git --git-dir <裸仓> show <提交>:nexus.deploy.json`。带命名空间的前缀是为了不和工程自己的发布配置撞名；JSON 是因为校验只要仓里已有的 zod，不引第二个解析器。文件名是模块常量 `DECLARATION_FILE`。

```json
{
  "build": "npm ci && npm run build",
  "start": "node dist/main.js",
  "port": 8080,
  "healthPath": "/api/health",
  "migrations": { "dir": "migrations", "list": "node dist/migrate.js --pending", "apply": "node dist/migrate.js up" }
}
```

| 字段 | 规则 | 缺省 |
|---|---|---|
| `start` | 必给。1 到 2000 个字符的单行命令，不含控制字符 | — |
| `port` | 必给。1 到 65535 的整数 | — |
| `healthPath` | 以 `/` 开头，只许可见的 ASCII、不含空白和 `#`，至多 512 个字符 | `/api/health` |
| `build` | 同 `start` 的写法 | 没有：构建一步跳过 |
| `migrations` | 对象，`dir`、`list`、`apply` **三样成组**：要么都有，要么没有这个键。`dir` 是迁移目录在仓库里的相对路径：不以 `/` 开头、不含 `.` 或 `..` 段、不含空白和控制字符，至多 512 个字符，**只许平台用 git 读它**（裁决第 4 题）；`list`、`apply` 写法同 `start` | 没有：迁移一步跳过 |

- **严格对象，多一个键就不合形**。不合形的情形和对应的码：提交里没有这个文件（`git show` 因路径不存在报错）→ `declaration_missing`；不是合法的 JSON、不是对象、有表外的键、`start` 或 `port` 缺失或类型不对、命令带控制字符或超长、`healthPath` 不合成式、`migrations` 三样缺一、`dir` 不合成式 → `declaration_invalid`。判定是纯函数 `validateDeclaration(text): { ok: true, value } | { ok: false }`（`declaration.ts`，单元测试表驱动）；「文件在不在」由 git 的成败分开认——`GitError` 的标准错误含 `does not exist` 算缺失，其余（裸仓读不出、超时）按不合形，原因写日志。
- **命令是数据，不拼进 shell 的源码**：声明里的命令都作为 `"$2"` 交给远端的 `sh -c`（下面「远端命令的形状」），永不和平台写的脚本拼成一串。
- **健康响应里自报的版本**读 JSON 顶层键 `version` 的字符串值（RL-31：平台不换算，只逐字比）。
- **`dir` 只给 git 用**：平台拿它算预检里的迁移预告（「预检」），在平台这边读裸仓；服务器上跑的只有 `list` 和 `apply`。`list` 在服务器上输出「一行一个名字」：退出码 0 才算列出；每行去掉首尾空白，空的跳过，至多 500 行，每行 1 到 200 个字符。列不出（非零退出、超时、输出不合这个形状）是迁移那一步失败（「发起与七步」），不是预检的原因。

## 执行器往下加的三样（只增不改）

1. **`upload`**（上面「模块边界」的签名）。真实实现在 `ssh-executor.ts` 里加：**同一条连接上的 `cat > 路径`**——起的还是 `ssh`，选项和 `run` 一字不差（`-F none`、`-i`、`BatchMode`、专用的 `known_hosts`、`--`），命令固定是 `sh -c 'cat > "$1"' nexus-upload <远端路径>`，文件内容经子进程的标准输入流进去（`createReadStream(localPath).pipe(child.stdin)`，不在内存里整份缓冲）。结论和理由：系统的传文件工具是第二个可执行文件，启动时要多校验一样、失败分类多一套（它的报错和 ssh 不是一张表）；`cat` 重定向只有一种失败形态，沿用 `run` 的整张分类表。远端父目录由调用方先用 `run` 建好；传过去全不全由调用方核对（取码一步做散列）。假执行器把每次 `upload` 记进 `uploads: { host, localPath, remotePath, at }[]`。
2. **假执行器的按命令编排和「线上状态」**，住在发布模块的 `testing/fake-server.ts`，从出口出门：`createFakeServerExecutor({ base, root, now })` 回 `{ executor, state, uploads }`。它是**套在服务器模块假执行器外面的一层**：认得出发布模块的命令（按「远端命令的形状」里的脚本常量对），认不出的原样交给 `base`（验活、验证连接照旧走 06a 的假件）。线上状态是一张表，每个主机一行：`{ current: string | null, releases: Map<目录名, 真目录>, running: boolean, enabledAtBoot: boolean, healthStatus: number, version: string, migrations: string[], scripts: Script[] }`，命令改了它就跟着变：切换改 `current`、重启改 `running`、`list` 回 `migrations`、`apply` 把它清空、收尾真删目录。`scripts` 按步骤编排结局（`{ step?: "fetch" | "build" | …, outcome: "ok" | "fail" | "timeout" | "hang" | "unreachable", stderr?, okAfterMs? }`），没命中的走 `ok`。
3. **真目录**：`root` 是一个临时目录；`appRoot` 映射到 `<root><appRoot>`，取码把传到的包用系统的 `tar` 解开落到映射后的发布目录，切换用 `fs.symlink` 加 `fs.rename`（真符号链接）。Windows 开发机上建符号链接要特权，所以「落真目录」的用例在 Linux 的持续集成上跑、Windows 跳过——写法见「端到端」末尾。

**远端命令的形状**（`remote.ts`，全是常量和纯函数，本模块和假执行器共用）：

- 每条命令都是 `["sh", "-c", <常量脚本>, "nexus-deploy", <参数…>]`：`nexus-deploy` 是 `$0`，参数是 `"$1"`、`"$2"`…，执行器再给每个参数按远端 shell 的规则加引号（06a 的 `quoteForRemoteShell`）。脚本里没有一处把参数拼进源码，所以声明里的命令、应用根目录都进不了 shell 的语法位。
- **远端路径只由三样拼成**：应用根目录（06a 已收窄成 `/` 开头、只许字母数字和 `._-/`、不含 `..`）、工程编号、发布编号（都是编号的形状，纯函数 `remotePaths(appRoot, projectId, releaseId)` 先校验再用）：

  ```
  <appRoot>/<projectId>/releases/<releaseId>/           发布目录：建好后不再改
  <appRoot>/<projectId>/releases/<releaseId>.incoming   上传的中转包：解开核对后删
  <appRoot>/<projectId>/current -> releases/<releaseId>  「当前」：相对目标的符号链接
  $HOME/.config/systemd/user/nexus-app-<工程编号前 8 位>.service  服务单元（用户级，裁决第 2 题）；$HOME 在服务器上解析
  ```

- **脚本常量**（`remote.ts`；下表八支，加 `RESTART_SCRIPT`、`HEALTH_SCRIPT` 和启动对账的 `READLINK_SCRIPT`，共十一支。单元测试钉住每一支：`rm -rf` 只出现在收尾和丢弃两支、没有 `sudo`、没有表里没说的写操作）：

  | 常量 | 做什么 | 调用方给的参数 |
  |---|---|---|
  | `MKDIR_SCRIPT` | `mkdir -p` 一个目录 | 目录 |
  | `FETCH_SCRIPT` | 核对中转包的散列、解到发布目录、确认声明文件在、删中转包 | 发布目录、中转包、期望的散列 |
  | `STEP_SCRIPT` | 进一个目录执行一条命令（构建、列出迁移、执行迁移共用）：`cd -- "$1" && exec sh -c "$2"` | 目录、命令 |
  | `SWITCH_SCRIPT` | 切换：`rm -f current.next`（删残留，2026-12-01 审查 06b 之后加）→ `ln -s <目标> current.next` → `mv -T current.next current`——碰「当前」的只有最后那一次改名 | 工程目录、目标 |
  | `DISCARD_SCRIPT` | 切换之前失败时删掉这次的发布目录 | 发布目录 |
  | `UNIT_SCRIPT` | 把一段文本写进用户级的单元目录（已有一模一样的就不动，回 `unchanged`；不同才换、`daemon-reload`、`enable`，回 `written`） | 单元名、单元全文 |
  | `STATUS_SCRIPT` | 探测一轮：对每个绑定问 `systemctl --user is-active`、`is-enabled`，探健康路径，每行回 `序号、活性、自启、状态码、版本` | 每个绑定一组：单元名、端口、健康路径 |
  | `PRUNE_SCRIPT` | 收尾：留「当前」和平台点名的那一个发布目录，`releases/` 下其余的目录（半成品）和剩下的 `.incoming` 都删（2026-12-01 审查 D-03 之后改：原先是「最新的另一个」）。真 shell 跑的用例在集成 `deploy-real-dirs` | 工程目录、要点名的那个的相对目标（没有上一版是空串） |

  `systemctl --user` 的三条命令前面都带 `export XDG_RUNTIME_DIR="/run/user/$(id -u)"`：ssh 的非交互会话里没有这个变量，用户级的 `systemctl` 连不上它自己的总线。重启和等健康是 `RESTART_SCRIPT`、`HEALTH_SCRIPT`，形状同上（「七步」里逐个说）。

## 预检（规格 RL-35）

`preflight(binding, mode)`（`preflight.ts`），不改任何东西。人、自动、回退发起之前都走它（同一条用例，RL-36、RL-53）。

| 次序 | 原因码 | 怎么判 |
|---|---|---|
| 1 | `binding_disabled` | 绑定存在而 `enabled` 是假 |
| 2 | `release_in_flight` | 这个工程或这台服务器上有 `status = 'running'` 的发布记录（一条 `EXISTS`） |
| 3 | `unconfigured` | `executor.configured` 是假（平台没配部署钥匙），或这台的应用根目录是空串 |
| 4 | `declaration_missing` / `declaration_invalid` | 要发的提交里读不到声明、或声明不合形（「部署声明」，含 `dir` 不合成式、迁移三样缺一）。`mode` 是 `rollback` 时读的是**目标提交**的声明 |
| 5 | `nothing_to_rollback` | 只在 `mode` 是 `rollback` 时：这条绑定上没有「上一次发成的提交」（发布记录里最近一条成功且提交不等于当前发成的提交；没有就是没有） |
| 6 | `server_unreachable` | 一条 `true` 连不上或 10 秒内没回应（执行器的 `kind` 是 `unreachable`、`auth_rejected`、`host_unknown`、`host_key_mismatch`、`timed_out`、`unavailable`） |

- **远端只有一条命令：`true`，10 秒超时**（同 06a 的验证连接；裁决第 1、4 题），只看连不连得上；有 `unconfigured` 就不连。待执行的迁移**不在远端问**：预检时新提交的代码还不在服务器上，线上那一版的列出命令不知道新提交带了哪些迁移，列出来的结果在最有用的时候恰好是空的。
- **`pendingMigrations` 是平台这边用 git 算的预告**（只读裸仓；裁决第 4 题）：发成过的绑定，`git --git-dir <裸仓> diff --name-only --diff-filter=AMR <发成的提交> <目标提交> -- <dir>`——两个提交之间迁移目录里新增、改动、改名的文件（`--diff-filter=AMR` 就是只取这三种状态），至多 500 个；第一次发布（没有发成的提交）是目标提交里这个目录下的全部文件：`git --git-dir <裸仓> ls-tree -r --name-only <目标提交> -- <dir>`。声明没有 `dir`、或者 git 读不出，是 `null`。它只是给人看的预告，不决定迁移那一步走不走：真正的「待执行」在迁移那一步由工程自己的 `list` 定（「发起与七步」）。
- 回的七键：`deployable` 是 `reasons` 为空；`commit`、`subject`、`committedAt` 是要发的提交（回退时是目标提交）的三样，从裸仓 `git log -1 --format=%H%n%cI%n%s <提交>` 读；`fromCommit` 是绑定上的 `deployedCommit`；`pendingMigrations` 是名字的数组，算不出是 `null`。
- **发起怎么用它的结果**（RL-36「预检里有任何一个原因时回对应的码，什么都不落」）：`binding_disabled` → `deploy_binding_disabled`；`release_in_flight`、`server_unreachable`、`unconfigured` → `deploy_release_in_flight`、`deploy_server_unreachable`、`deploy_server_unreachable`；两个声明方面的码 → `deploy_declaration_invalid`（422）；`nothing_to_rollback` → `deploy_nothing_to_rollback`。几个原因同时在时按上表的次序回第一个。`unconfigured` 并进 `deploy_server_unreachable` 是规格错误码表的话（「连不上这台服务器，或平台没配部署钥匙」），应用根目录没配是同一类「平台这边没配齐」，`message` 里说清是哪一样。

## 发起与七步（规格 RL-36 到 RL-50）

**三条路走同一条用例** `startRelease({ bindingId, mode, actorId?, traceId? })`（`release.ts`）：人是路由来的（`actorId` 是调用者、带 `traceId`），回退是 `mode: "rollback"`，自动是探测或回调来的（`actorId` 空、不带 `traceId`）。

1. 定要发的提交：`mode` 是 `release` 就是此刻默认分支的最新提交（`git --git-dir <裸仓> log -1 --format=%H%n%cI%n%s main`，只读；工程模块的 `readHead` 不出口，这一条命令本模块自己写）；是 `rollback` 就是上面预检表第 5 行找到的那个提交，再读它的标题和时间。
2. 读那个提交的声明并校验；用 git 算迁移的预告；预检（远端只有一条连通性命令）。有任何原因回码，什么都不落。
3. **一个事务**：`SELECT … FOR SHARE` 锁绑定行 → `INSERT … SELECT … WHERE EXISTS (绑定还在且启用)`，撞部分唯一索引回 `deploy_release_in_flight` → 写上 `occupied_binding_id`、七项 `pending` 的 `steps`、`pending_migrations`（第 2 步算出的预告）→ 发 `deploy.release.started`。自动发布在同一个事务里把绑定上的 `auto_commit` 写成这个提交（「自动发布」）。
4. 事务提交之后才 `runner.start(releaseId)`。**先落库再动手**（A-28）：第 3 步和第 4 步之间平台死了，启动对账接手。

**发布在平台进程里怎么跑**：`runner.ts` 里一个登记表 `Map<releaseId, { flight: Promise<void>, abort: AbortController, deadline?: TimerHandle }>`，每条在途的发布是一个异步的状态机——一串 `await`，步与步之间直接衔接，**不留线程**；定时器只管两样：一次发布的 20 分钟总时限、探测的 60 秒一轮。所有定时器只经构造参数 `timers` 设与清，句柄记在登记表里，真实现 unref。和队列的派发器同一个纪律（Q-45、任务书条款 15）：不占线程、句柄有登记、关停钩子清、状态全在库里。不同服务器、不同工程的发布各自并行（互斥已由库按工程、按服务器挡住，同一台服务器上永远只有一条在跑）。

```
runRelease(release, signal):
  逐步（表驱动，次序是常量 STEPS；表外的次序单元测试拒绝）:
    stopping 是真 → 直接返回，不写任何状态（RL-51）
    记一步开始（一个事务：steps[i] = running、step = 这一步、startedAt）
    outcome = 通过 或 跳过   ← 这一步的函数抛了就是失败
    记一步结束（同一条 UPDATE 改 steps[i] 的结局、finishedAt、原因）
    失败 → 失败处置（下面）→ return
  发成处置 → return
```

每一步的命令形如 `executor.run(连接档案, ["sh", "-c", <脚本>, "nexus-deploy", …参数], { timeoutMs, signal, traceId: releaseId })`。超时归执行器（06a）；执行器拒绝成 `timed_out` 就是这一步超时失败，`aborted` 只在关停和总时限到点时出现。

| 步 | 时限 | 做什么 | 什么时候跳过 | 失败时的一句原因 |
|---|---|---|---|---|
| 取码 `fetch` | 120 秒 | 平台这边：`git --git-dir <裸仓> archive --format=tar --output=<DATA_DIR>/deploy/<releaseId>.tar <commit>`（和会话模块抽检出同一款：tar 是二进制，不走执行器的文本输出），算这份包的 sha256。服务器上：建工程目录和发布目录 → `upload` 到 `.incoming` → `FETCH_SCRIPT`（核对散列、解开、确认 `nexus.deploy.json` 在、删中转包）。最后删平台这边的中转包 | 不跳 | 导不出来、连不上、传不过去、落不全各一句（「要发的提交导不出来」「连不上这台服务器」「传过去的包不完整」）；超时说上限 |
| 构建 `build` | 600 秒 | `STEP_SCRIPT(发布目录, 声明的 build)` | 声明没有 `build` | 「构建没有跑成」「构建超过了时限」 |
| 迁移 `migrate` | 600 秒 | 声明带迁移时，切换之前（先迁移后换码）在**这次的发布目录里**（构建之后）先 `STEP_SCRIPT(发布目录, 声明的 list)`：真正的「待执行」由它定（裁决第 4 题）。列不出（非零退出、超时、输出不是「一行一个名字」）这一步失败、线上没动；列出的是空的，这一步跳过，留痕写「没有待执行的迁移」；不空就 `STEP_SCRIPT(发布目录, 声明的 apply)`，执行了哪几个写进步骤日志。`list` 至多 60 秒，`apply` 拿这一步剩余的时间。待执行的是什么、怎么算执行过，仍由工程的部署命令自己管，平台不替工程记 | 声明没有迁移；或 `list` 列出为空 | 「待执行的迁移列不出来，线上没动」「迁移没有跑成；已经执行了的迁移不倒退」 |
| 切换 `switch` | 30 秒 | `SWITCH_SCRIPT(工程目录, releases/<releaseId>)`：新建一个临时链接，再把它**一次改名**成 `current`。碰 `current` 的只有那一次改名，任何时刻它指向的都是一个完整的发布目录 | 不跳 | 「切换没有成，线上没动」——按切换之前处置（改名要么成要么不成） |
| 重启 `restart` | 120 秒 | 按**这个提交的声明**生成单元全文、算散列；和绑定上的 `unit_digest` 不同才 `UNIT_SCRIPT`（换文件、`daemon-reload`、`enable`），一样不发这条命令（RL-44）；然后 `RESTART_SCRIPT` | 不跳 | 「服务单元写不上」「服务重启没有成」；没有 linger、连不上用户级总线时是「这台服务器上运行平台用的那个账号没有常驻会话（linger），用户级的服务起不来」 |
| 健康检查 `health` | 60 秒 | `HEALTH_SCRIPT(端口, 健康路径)`：**服务器上一条命令**，每 2 秒探一次 `http://127.0.0.1:<端口><健康路径>`，回 200 就退出并打印第几秒和版本，到 58 秒还不回退出非零（裁决第 3 题） | 不跳 | 「健康检查 60 秒内没有回 200」 |
| 收尾 `cleanup` | — | `PRUNE_SCRIPT(工程目录, releases/<上一版的编号>)`：留「当前」和平台点名的那一个——这条绑定最近一条发成的发布，编号在发成的事务**之前**查（不然查到的是这次自己）；其余的发布目录（含被打断那次的半成品）和剩下的中转包都删（2026-12-01 审查 D-03 之后改，原先留「最新的另一个」） | 不跳 | 失败不算发布失败：这一步记失败和原因，状态仍是成功，多余的目录下次发布再清（RL-46） |

- **取码的时限是一条链**：120 秒是这一步的总时限，导出、传、解开各拿「剩余的时间」当 `timeoutMs`。
- **服务单元长什么样**（`unit.ts`，纯函数 `renderUnit({ appRoot, projectId, declaration })`，单元测试钉住全文）：

  ```ini
  [Unit]
  Description=nexus app <工程编号>
  After=network.target

  [Service]
  WorkingDirectory=<appRoot>/<projectId>/current
  ExecStart=<声明的 start 命令>
  Restart=on-failure

  [Install]
  WantedBy=default.target
  ```

  `WorkingDirectory` 指的是 `current` 这个链接，不是某一个发布目录：服务启动那一刻解析到哪个目录，跑的就是哪个目录；之后链接改指（回退）只要重启，不用重写单元。平台不注入任何环境变量（规格「明确不做的」：应用的配置平台不碰）（2026-12-03 补：例外是平台自己的目录——数据根目录的位置经单元里的一行 `Environment=NEXUS_DATA_ROOT` 告诉应用，见[设计 13](design-13-data-map.md)裁决 1）。单元名 `nexus-app-<工程编号前 8 位>.service`，服务器上每个工程恰一个，回退和自动回退都不换名。
- **平台探健康用什么工具**（裁决第 3 题）：`HEALTH_SCRIPT` 自带三级回退——有 `curl` 用 `curl -fsS -m 2`，没有就用 `wget -q -T 2 -O -`，再没有就用 bash 的 `/dev/tcp` 手发一个 HTTP/1.0 请求读状态行。信创环境（麒麟加鲲鹏）缺省未必有 `curl`，bash 一定有。版本从响应体里取 `"version"` 字段的字符串值（一段 `sed`），取不到就是空串——探到 200 而读不出版本是 healthy、`runningVersion` 空串。
- **发成是一个事务**（RL-46）：发布记录置 `succeeded`、记 `finishedAt`；绑定上写 `deployed_commit`、`deployed_at`、`health = healthy`、`health_checked_at`、`last_healthy_at`、`running_version`（健康检查读到的）、`last_release_id`，`occupied_binding_id` 置空；发 `deploy.release.succeeded`（`durationMs` 是 `finishedAt − startedAt`）。发成之前这条绑定已经发过 `deploy.binding.down`（`unhealthy_rounds` 不小于 2）的，同一个事务里再发一条 `deploy.binding.up`、计数清零——修好了却永远等不到那句「恢复」，第 8 片的警报就解不了。**之后才走收尾**。

**失败两种**（`failure.ts`，RL-45）：

| 失败在哪 | 处置 | `switchedBack` | `reason` |
|---|---|---|---|
| 切换之前（取码、构建、迁移）和切换这一步本身 | 线上没动。先在服务器上用 `DISCARD_SCRIPT` 删掉这次的发布目录（尽力而为，删不掉记日志，收尾会再清），再落失败的事务 | 假 | 「<这一步>没有成，线上没动：<那一句>」；迁移失败的带上「已经执行了的迁移不倒退」 |
| 切换之后（重启、健康检查），且这台之前发成过 | **自动回退**：`SWITCH_SCRIPT` 指回上一次的发布目录 → 按上一次那个提交的声明重做单元那一段（散列不同才写）→ `RESTART_SCRIPT` → `HEALTH_SCRIPT`。四样的时限同各自的步 | 回退后健康：真；否则假 | 真：「<这一步>没有成，已切回上一版（<提交前七位>），线上是上一版」。假：**最重的话**「<这一步>没有成，而且没能切回上一版：线上可能不可用，需要人上机」 |
| 切换之后，且这台是第一次发布 | 没有上一版可切，不回退 | 假 | 同上最重的话 |

两种都落失败的事务（发布记录 `failed`、`finishedAt`、`step`、`reason`、`switched_back`；绑定的 `last_release_id`、`occupied_binding_id` 置空；**`deployed_commit` 不动**）并发 `deploy.release.failed`。已经执行了的迁移不倒退。上一次的发布目录从哪来：这条绑定最近一条 `succeeded` 的发布记录的编号；回退之前先在服务器上确认那个目录还在，不在就不切（切过去等于把线上指到一个空目录），按「没能切回」记。

- **切换命令没有带回退出码 0**（审查 06b 的 D-02，2026-12-01；规格 RL-45 勘误）：切换这一步的命令超时、被拒、回非零时，`failure.ts` 先用只读的 `READLINK_SCRIPT` 问一次「当前」指向哪（连接超时那一档、`recoverySignal`），再定处置。指着这次的发布目录 → 当成已切换（`job.switched = true`），走切换之后那一路（自动回退、切回去之后核对健康）；指着别的、或者还没有链接 → 没切，照切换之前处置；问不出来（连不上、超时）→ **不删这次的发布目录**（「当前」可能正指着它），原因「切换的结果没有确认（<为什么没确认>）：线上可能不可用，需要人上机」。服务器做完改名之后连接才断的那一种，原先被当成没切、删掉了「当前」正指着的目录。
- **failureKind**（编排者 2026-12-01 补充裁定）：发布记录多一列 `failure_kind`（迁移 0012）、接口上 `Release` 多一个键 `failureKind`，记「这次发布相对线上是怎么收场的」：`untouched`（切换之前失败、线上没动）、`switched_back`、`not_switched_back`、`unconfirmed`（上面「问不出来」的那一种）；成功的、在跑的、老记录是空串。页面按它说那一句，不再从 `step` 和 `switchedBack` 推——「问不出来」那一种 `step` 停在 switch、`switchedBack` 假，推出来是「线上没动」，正好相反。启动对账落到记录上的几种结局也记（下面）。

- **总时限**（RL-50）：发起时约一只 20 分钟的定时器（经 `timers`，登记在登记表里），到点 `abort()` 那条在跑的命令 → 这一步以 `aborted` 结束 → 状态机看到 `aborted` 而 `stopping` 是假，就是「超过了 20 分钟的总时限」的失败，按 RL-45 处置。收场时清掉这只定时器。
- **一步的留痕和日志行**（RL-47、RL-49）：每步开始一行「<步名>开始」，结束一行「<步名>结束：<结局>，用了 N 秒」；迁移那一步多一行「执行了哪几个迁移」（列出为空时是「没有待执行的迁移」）；健康检查多一行「第几秒通过」。全是平台的句子，命令的原始输出、服务器上的路径一个字不进。原始输出连同发布编号写平台的日志文件（RL-59）：`DATA_DIR/deploy/raw/<工程编号>/<发布编号>.log`，每次发布一个文件；一条发布收场时把同一条绑定的旧文件删到只剩最近 10 次的，模块启动时也清一遍。

**平台关停**（RL-51）：`shutdown()` 先置 `stopping`，探测的定时器和每条在途发布的总时限定时器都清掉，再 `abort()` 每条在跑的命令（执行器收掉进程、拒绝成 `aborted`），至多等 2 秒（等待用的定时器也登记）。**不改任何发布记录的状态**：状态机看到 `stopping` 就直接返回。之后 `start()` 一律拒绝。线上是哪一版，留给启动对账。

**启动对账**（`reconcile.ts`，RL-52；组合根在服务器模块启动之后、听端口之前调 `service.reconcileAtBoot()`）：对每条 `status = 'running'` 的发布记录（按 `started_at` 先后）：

1. 问一次服务器：`READLINK_SCRIPT`（`readlink <工程目录>/current`，一条只读命令，10 秒超时）。执行器没配、连不上、超时 → 连不上。
2. 按结果分三种，各是一个事务，**都发 `deploy.release.interrupted`**（`outcome` 见「事件」），都清 `occupied_binding_id`：

   | 「当前」指向 | 处置 | 状态 |
   |---|---|---|
   | 不是这次的目录（没切换） | 什么都不动，原因写明线上还是上一版、请重新发起；服务器上这次的半截目录记下来，下次发布收尾时清 | `interrupted`，`outcome: not_switched` |
   | 这次的目录（已切换） | 重做单元那一段（散列不同才写）→ `RESTART_SCRIPT` → `HEALTH_SCRIPT`。健康：发布记录置 `succeeded`、绑定照 RL-46 记账（事件只发 `interrupted`）；不健康：按「失败两种」自动回退 | `succeeded` 或 `failed`，`outcome: recovered`、`rolled_back`（回退后健康）或 `rollback_failed`（回退后仍不健康，`switchedBack` 是假——编排者同日给 `outcome` 加的第五个值） |
   | 连不上 | 什么都不动，原因写明连不上、线上是哪一版没有确认 | `interrupted`，`outcome: unreachable` |

不自动重发。**落到记录上的每种处置**（2026-12-01 审查 D-04 与编排者补充裁定）都把死那一刻在走的那一步记成失败、原因「平台重启时这一步没有跑完」、带上结束时刻（记成成功的那条也一样，不然一条已收场的记录里它一直画着「在走」），都给绑定写 `last_release_id`（原先只有失败那两种写，行里那句「上一次发布的结果」到不了「被打断」），都记 `failureKind`：`not_switched` 是 `untouched`、`rolled_back` 是 `switched_back`、`rollback_failed` 是 `not_switched_back`、`unreachable`（含 `prepare` 读不出绑定或档案）是 `unconfirmed`；`recovered` 由发成的事务落账，`failureKind` 是空串。听端口可能被「已切换」那一种拖住（一条至多重启 120 秒加健康 60 秒），在途的发布死在切换之后的本来就只有这几十秒的窗口，值得为「启动时线上是哪一版已经对过账」付这个代价（规格 RL-52 的验收「对账之后才听端口」）。

## 探测与待发布（规格 RL-28 到 RL-33）

**一个对象 `Prober`，一轮是 `runRound()`**（`prober.ts`，接口同 06a 的 `Keepalive`：`runRound`、`sync`、`whenIdle`、`shutdown`、`state`）。节拍 60 秒，每轮**结束**后才约下一轮，第一轮在启动后 60 秒。约不约看一个条件：有启用的绑定（一条 `EXISTS`）；调用点四个——模块启动后、绑定建成/移除/停用/恢复之后、每一轮结束后。没配部署钥匙时照样约：待发布是本地的 git，不该因为平台的配置停在旧值；只是远端那一段不跑（下面）。

一轮三段，顺序固定：

1. **待发布**（RL-32）：有启用绑定的工程各读一次默认分支的最新提交（**每工程至多一次 git**，30 秒超时；读不出只影响这个工程，记日志）。每个工程一个事务：它每条启用的绑定写 `ahead = (最新提交 ≠ deployed_commit)`。不发事件（规格的十个事件里没有它）。
2. **自动发布兜底**（下面「自动发布」）：对开了开关、`ahead` 为真的启用绑定逐条查。
3. **健康**（RL-28）：对每台有「可探的绑定」（启用、发成过）的服务器**至多开一次执行器**：一条 `STATUS_SCRIPT` 带着这台服务器上所有可探绑定的（单元名、端口、健康路径），一次问完。执行器没配就整段不跑，健康停在上一轮的值。

**健康七态怎么判**（`healthOf(line, executorError)`，纯函数，表驱动单元测试；RL-29 的次序）：绑定停用 → `disabled`；没发成过 → `not_deployed`；执行器拒绝且 `kind` 是连不上那一族 → `unreachable`；`kind` 是别的（命令没跑成、起不来）或这一行读不出 → `unknown`；行里活性是「没在跑」且没设自启 → `stopped`；服务不在跑，或健康路径不回 200，或活性、自启、状态码任何一样是「问不出来」→ `unhealthy` 或 `unknown`（问不出来的是 `unknown`，哪怕健康路径回了 200——规格验收点名的那一例）；都好 → `healthy`。自报的版本有就记。

- **一台服务器一个事务**：写每条绑定的 `health`、`health_checked_at`、`running_version`、`unhealthy_rounds`，同事务里发翻转的事件（RL-33、RL-62）。一条绑定出错只影响这一条。
- **翻转才发事件**（RL-33；裁决第 6 题，规格 RL-33 由编排者出勘误）：`unhealthy_rounds` 数连续不是 healthy 的轮数（`disabled`、`not_deployed` 不数）。从 healthy 翻下去的第一轮只计数，第二轮才发 `deploy.binding.down`（之后一直不健康也不重发）；回到 healthy 计数清零，**这次故障已经发过 `down` 的**（计数不小于 2）才发 `deploy.binding.up`，而且第一轮就发、不等第二轮。一轮不健康就恢复的不发 `up`；`disabled`、`not_deployed` 和从没探过的翻到 healthy 也不发——没有 `down` 的 `up` 是一条解不了任何警报的「恢复」。
- **顺带验活**（规格「未确定」的最后一问；裁决第 5 题）：这一轮的状态命令成了，这台就是通的，直接调 06a 的 `recordReachability(serverId, "ok", roundId)`；执行器拒绝成连不上那一族，调 `recordReachability(serverId, "unreachable", roundId)`（2026-11-30 勘误，T-0055 之后：第二个参数是探的这一份连接档案，写成 `recordReachability(serverId, connection, "ok", roundId)`、`recordReachability(serverId, connection, "unreachable", roundId)`；没配连接档案的那台不调——它探不了不是连不上，原先靠服务器模块里「这台有档案」的条件不写，现在等价）；命令本身没跑成（`remote_failed`）算通（连上了）不记。验活和健康是 06a 分开的两层（「探」和「记」），这里只接「记」。服务器模块自己的验活照旧每 180 秒一轮，有可探绑定的服务器因此每三分钟多被连一次，无害，不改 06a 的定时器。
- **读路由不探**：绑定清单上的 `health`、`ahead`、`healthCheckedAt` 都是库里的数（RL-27 的验收「读路由时两个执行器的调用数都是 0」）。
- **RL-30 的「上次正常：X」**：`healthCheckedAt` 是最近一轮的时刻（不论结果），从它推不出上一次 healthy 是什么时候。绑定上落 `last_healthy_at`（每次判成 healthy 时写，发成的那个事务里也写），接口上是第十五个键 `lastHealthyAt`（没有是空串；裁决第 7 题，规格勘误由编排者出，同 06a 给 `Server` 加 `lastReachableAt` 的先例）。

## 自动发布（规格 RL-53、RL-54）

- **得知默认分支前移的两条路**：① 组合根把会话模块的 `onMerged` 接到 `service.onMerged(projectId, commit)`——立刻对这个工程重算一次 `ahead`（一次 git，同第 1 段的写法），再对它的绑定逐条 `autoCheck`；回调是「叫醒」，不等待、抛错只记日志。② 探测的每一轮顺带看 `ahead`（上一节第 2 段）。两条路都进同一个 `autoCheck(binding)`，没有 HTTP 入口、不装钩子（RL-07、RL-54；P-17 的 `hooks` 目录断言在这一波之后仍然成立）。
- **`autoCheck(binding)` 的条件**：启用、`auto_release` 真、`ahead` 真、最新提交 ≠ `auto_commit`（同提交同绑定至多自动发一次）、最新提交 ≠ `auto_blocked_commit`（声明没过的不再看）。满足就 `startRelease({ mode: "release" })`，触发记 `auto`、发起人空、不带 `traceId`。
- **结果怎么记**：发起成了，`auto_commit` 已在那个事务里写成这个提交——这条发布成功或失败，同一个提交都不会再自动发（等人点或等下一次合入）。被预检拦下而没发起的不算发过，分两类：
  - 因 `release_in_flight`、`server_unreachable`、`unconfigured` 拦的：这一轮跳过，什么都不落，下一轮再看（同工程的另一条绑定上在途时就是这一类，在途收场后的下一轮才发起）。
  - 因 `declaration_missing`、`declaration_invalid` 拦的：发 `deploy.auto.blocked`，同提交同绑定至多一次。靠库：一个事务里 `UPDATE deploy_bindings SET auto_blocked_commit = $commit WHERE id = $1 AND auto_blocked_commit IS DISTINCT FROM $commit RETURNING id`，回 1 行才发事件；0 行就是发过了。
- 从没发成过的绑定开了开关：第一轮就算待发布（规格：「没发成过的算不一样」），会自动发第一次（裁决第 10 题，照规格字面）。

## 一键回退（规格 RL-55、RL-56）

路由调 `startRelease({ mode: "rollback", actorId, traceId })`：预检查 `nothing_to_rollback`，要发的提交是上一次发成的那个，七步照走、按**那个提交的声明**跑（单元的散列多半不同，所以会重写单元再重启）。回退的那次发布**成功的事务里**多一样（RL-56）：绑定上 `auto_release` 是真的就置假，并发 `deploy.binding.updated`（`changes.autoRelease` 的 from/to，`cause: "rollback"`，`actorId` 是当初点回退的人——发布记录的 `created_by_id`）；本来就是假的不动、不发。

## 事件

十个事件在 `events.ts`，`source` 都是 `deploy`，payload 全是严格对象。`subject`：六个 `deploy.binding.*` 是绑定编号，四个 `deploy.release.*` 是发布编号。

| 事件 | 谁发 | payload |
|---|---|---|
| `deploy.binding.created` | 绑定建成（路由） | `bindingId`、`projectId`、`serverId`、`actorId` |
| `deploy.binding.updated` | 改开关、停用、恢复（路由）；回退成功关开关 | `bindingId`、`projectId`、`serverId`、`actorId`、`changes`、`cause`（`admin` 或 `rollback`） |
| `deploy.binding.deleted` | 移除绑定（路由） | `bindingId`、`projectId`、`serverId`、`actorId` |
| `deploy.binding.down`、`deploy.binding.up` | 探测的翻转；发成把一条发过 `down` 的绑定变回 healthy 时也发 `up` | `bindingId`、`projectId`、`serverId` |
| `deploy.release.started`、`deploy.release.succeeded` | 发起；发成 | `releaseId`、`projectId`、`serverId`、`commit`、`trigger`，加 `bindingId`（started）或 `durationMs`（succeeded）；`actorId` 只有 `trigger` 是 person、rollback 时带 |
| `deploy.release.failed` | 两种失败 | `releaseId`、`projectId`、`serverId`、`commit`、`trigger`、`step`、`switchedBack`、`actorId`（同上） |
| `deploy.release.interrupted` | 启动对账处置了一条在途的 | `releaseId`、`projectId`、`serverId`、`commit`、`outcome`（`not_switched`、`recovered`、`rolled_back`、`rollback_failed`、`unreachable` 五者之一；第五个是编排者同日加的，规格事件表出勘误） |
| `deploy.auto.blocked` | 自动发布被声明拦下 | `bindingId`、`projectId`、`serverId`、`commit`、`reasons`（原因码的数组，只含两个声明方面的码） |

- **`changes` 的记法**：只列真变了的键。`autoRelease`、`enabled` 各是 `{ from, to }` 两个布尔。停用是 `{ enabled: { from: true, to: false } }`，`cause: "admin"`；回退关开关是 `{ autoRelease: {…} }`，`cause: "rollback"`。
- **`actorId` 和 `traceId`**：路由来的两样都带（`traceId` 等于响应头的请求号）。探测、自动发布、启动对账发的**两样都不带**——不是「带空串」，是缺这个键（同会话模块第 5 片加盖之后的做法）。`deploy.release.started` 由自动发布发时同样缺 `actorId`；但它由人发起时带，所以这个键在形状上是可省的。
- payload 里没有连接档案的值、应用根目录、命令的原始输出、服务器上的路径（RL-61 靠发出前的形状闸）。

## 定时器小包（06a 裁决第 3 题留下的活）

**`packages/timers`（`@nexus/timers`），零依赖。** 出口四样：`interface TimerHandle { readonly id: number }`、`interface Timers { set(callback, delayMs): TimerHandle; clear(handle): void }`、`createRealTimers(): Timers`（每个都 unref，会话模块 `process.ts` 的实现原样搬过来）、`createFakeClockTimers(start?)` → `{ clock: FakeClock, timers: FakeTimers }`（`pendingCount()`，会话和队列两份拷贝合成一份）。`packages/` 不含业务、不许反向依赖模块，这个包正好是「不含业务的可复用件」。

动的文件（一次改掉，之后四个模块都从包里拿）：

| 文件 | 改什么 |
|---|---|
| `packages/timers/{package.json, tsconfig.json, src/index.ts, src/real.ts, src/fake.ts}` + 各包的测试 | 新建 |
| `modules/sessions/{shared.ts, process.ts, supervisor.ts, agent-store.ts, agent-events.ts, service.ts, index.ts}` | 删掉 `TimerHandle`、`Timers` 的定义和 `createRealTimers` 的实现，改 import；出口不再导出这三样 |
| `modules/sessions/testing/timers.ts`、`modules/queue/testing/timers.ts` | 删（两份假定时器的拷贝）；各自的测试改从 `@nexus/timers` 拿 |
| `modules/queue/{dispatcher.ts, shared.ts}`、`modules/servers/**` 里借定时器的文件 | `from "@nexus/sessions"` 改成 `from "@nexus/timers"` |
| `apps/api/src/compose.ts`、`testing/queue-stage.ts`、`testing/sessions.ts`、三个 `sessions-*.integration.test.ts` | 同上。`queue-stage.ts` 里绑着应用时钟的 `queueTimers(clock)` 留不留由实现定（它是应用层的测试件，行为以十三个队列集成文件全绿为准） |
| 各模块的 `package.json` | 加 `@nexus/timers` 依赖，去掉只为定时器才有的 `@nexus/sessions`（队列另有八样要借，去不掉；服务器模块去掉） |

`pnpm-workspace.yaml` 的 `packages/*` 自动收进来，`turbo.json` 不加任务名；锁文件会变。

## 文件怎么分

每个文件 ≤400 行、`service.ts` ≤300 行（铁律 8）。SQL 只在 `repo.ts` 和 `schema.ts`；`schema.ts` 只为了外键 import `@nexus/servers` 和 `@nexus/projects` 出口导出的表定义，不依赖本模块的别的文件。

| 文件 | 放什么 |
|---|---|
| `index.ts` | 唯一出口：装配、12 条路由的绑定、结果翻话、导出契约、错误码、事件、类型、远端脚本的常量（假执行器要对）、`createFakeServerExecutor` |
| `routes.ts`、`schemas.ts` | 12 条路由的声明（纯数据）；五个接口形状、查询串、枚举、上限常量 |
| `codes.ts`、`events.ts` | 5 个失败码；10 个事件与 payload 形状 |
| `service.ts` | 门面，只做分派 |
| `bindings.ts` | 绑定建成、改开关、停用、恢复、移除、两个清单的可见性过滤 |
| `declaration.ts`、`unit.ts` | 读声明（git）、校验（纯函数）；单元全文的生成（纯函数） |
| `remote.ts` | 远端路径、十一支脚本的常量、命令的拼法（纯数据与纯函数） |
| `preflight.ts`、`release.ts` | 预检的七种原因码、迁移的预告（git）；三条路共用的发起、那个事务 |
| `runner.ts`、`steps.ts`、`failure.ts` | 登记表、启动、总时限、关停；七步的骨架和每一步；两种失败的处置与自动回退 |
| `health.ts`、`prober.ts` | 一轮的三段、七态判定（纯函数）、翻转的事件；定时器、互斥、重估、关停 |
| `auto.ts`、`reconcile.ts` | `onMerged`、`autoCheck`、两种拦截的记法；启动对账 |
| `repo.ts`、`schema.ts`、`shared.ts` | 全部 SQL；三张表与外键；依赖的形状、上下文（`emit`）、`Caller`、`DeployTuning` |
| `testing/fake-server.ts` | 套在服务器模块假执行器外面的假服务器（编排、线上状态、真目录） |
| `*.test.ts` | 步骤表、七态判定、声明的校验、单元全文、脚本常量的静态断言、事件的形状、常量缺省值（不碰数据库） |

组合根的接线：`createDeployModule({ db, repo?, eventLog, canSeeProject, canSee: servers.service.canSee, connectionOf: servers.service.connectionOf, factsOf: servers.service.factsOf, recordReachability: servers.service.recordReachability, executor, git, repoPathOf, timers, log, now, tuning? })`。`apps/api` 加 `DeployOptions { executor?, repo?, timers?, tuning? }`（测试缝，同 `QueueOptions`）；`ComposeInput` 加 `deploy?`；`contract-sources.ts` 加 `deployContract`；会话模块的 `onMerged` 接 `(input) => void deploy.service.onMerged(input.projectId, input.commit)`；`main.ts` 的关停顺序把 `deploy.service.shutdown()` 放在最前（在跑的命令可能正连着服务器），启动顺序在 `servers` 启动之后加 `await deploy.service.reconcileAtBoot()` 和 `deploy.service.start()`，都在 `createApp` 之前。假执行器的场合（`SERVERS_EXECUTOR=fake`），组合根给发布模块的是 `createFakeServerExecutor({ base: <服务器模块的假件>, root: <DATA_DIR>/deploy/fake-servers, now })` 的那一个。

## 页面

都在 06a 的 `/servers` 上（`apps/web/src/routes/servers/index.tsx`，06a 定的从上到下：进度区、服务器卡清单、历史）。发布、进度、历史**只放在这一页**（RL-66）。取数都走生成的客户端（RL-64）；页面自己把两个模块的数据拼起来，后端不替页面拼。

| 取数 | 什么时候 | 节拍 |
|---|---|---|
| `GET /api/v1/bindings` | 总在 | 5 秒（RL-68：健康和待发布 5 秒内） |
| `GET /api/v1/projects` | 进页面一次 | 不轮询；绑定行要工程名（`displayNameOf`），按编号对上 |
| `GET /api/v1/releases?status=running` | 总在 | 有在途的 2 秒，没有 5 秒（RL-68：发布的状态 2 秒内） |
| `GET /api/v1/releases/{id}`、`…/log?after=` | 进度区盯着一条时 | 2 秒；收场后停 |
| `GET /api/v1/releases/{id}` | 绑定行的「上一次发布的结果」（`lastReleaseId` 非空才取） | 一次；那一条还在跑就 2 秒 |
| `GET /api/v1/releases?projectId&serverId&status&cursor` | 历史那块 | 一次；点「再读一些」带着游标再取 |

- **绑定行**（`components/servers/binding-row.tsx`，插进 06a 留的 `bindings` 插槽；页面按 `serverId` 把行分给各张卡，卡本身不取数）：RL-65 要的五样——工程名、健康圆点（七种）、待发布徽标、发成的提交前七位（`slice(0, 7)`，悬停给全的）、上一次发布的结果——加「发布」「回退」两个按钮（RL-66）。
  - **健康圆点七种各一个样子**（`lib/deploy.ts` 的 `healthInfo(health)`，纯函数，单元测试表驱动）：颜色、一个 16 像素的线性图标、一句词，三重区分，不靠颜色单独表意（ADR 0004）——healthy 绿点「健康」；unhealthy 红点「不健康」；stopped 中性加方块图标「已停止」；unreachable 红加断线图标「连不上这台服务器」；unknown 黄加问号图标「探测出错」；not_deployed 中性加虚线圈「未发布」；disabled 中性加禁止图标「已停用」。悬停的说明里带时刻（RL-30）：不是 healthy 的那几种显示「上次正常：X」（`lastHealthyAt`，从没健康过就不显示）；unreachable 和 unknown 照实说，不画成「没在跑」，也不拿上一轮的旧值冒充这一轮的结果。
  - **运行的版本和发出去的不一致**：`runningVersion` 非空又不等于 `deployedCommit` 时，行里一句黄色的提示（RL-31，页面逐字比，不换算）。
  - **发布按钮**谁都看得见（RL-34），绑定停用时点不动，行里常显一句「这条绑定已停用，恢复后才能发布」（RL-67、RL-69）。回退按钮在 `deployedCommit` 非空时才有；没有上一次时预检会说 `nothing_to_rollback`，照常显在确认里。
- **两步确认怎么和预检拼在一起**（RL-66、RL-67）：ui-kit 的 `ConfirmButton` 加三个可省的属性（只增）：`onArm?: () => void`（进入确认态那一刻）、`onReset?: () => void`（复原那一刻）、`holdArm?: boolean`（为真时复原的计时不走，翻假的那一刻才起算 3 秒）。点第一下「发布」→ 进入确认态并调预检 → 这一行下面展开一张**预检卡**（`release-confirm.tsx`，常驻，不随按钮复原而收起）：要发的提交（前七位、标题、时间）、这台上的提交、待执行的迁移的预告（`pendingMigrations`：有就列出来；空数组说「这次没有新增迁移脚本」；`null` 说「这次没有可预告的迁移：声明里没有迁移目录，或者读不出来」）、不能发的原因逐条（`reasonInfo(code)` 给每码一句人话）。卡上的「确认发布」就是那只已进入确认态的按钮：预检在取的时候 `holdArm` 是真，**3 秒的复原计时从预检结果显示出来那一刻起算**（预检至多 10 秒，从第一下起算的话内容还没到按钮就复原了）；复原之后卡还在，再点一下「发布」用卡里的内容立刻重新进入确认态；卡里的预检结果放了超过 30 秒（页面常量）就在后台重取、就地更新。第二下才发 `POST`，202 回来把这条设成进度区盯的那条、让绑定清单重取。回退的预检卡多两句：**「会关掉这条绑定的自动发布」「已经执行的迁移不倒退」**（RL-56、RL-67）。回退、移除绑定同理两下；停用、恢复、开关点一下。
- **移除服务器多那一句**（06a 的遗留）：`ServerCard` 的移除按钮给 `onArm`，卡内的结果条在那 3 秒里常显「这台服务器上还有工程绑着时移除会被拒绝：先把工程移出这台」；被拒时 `servers_has_bindings` 的人话也常显在那里（`failure.ts` 加这一句和五个 `deploy_*` 码的人话）。
- **进度区**（`components/deploy/release-progress.tsx`）：盯着的那一条——「<工程> → <服务器>」、触发（人、自动、回退）、七步条（每步一个圆点加词：没轮到、在走、通过、失败、跳过；在走的那一步圆点有轻微的脉动，样式只住在 ui-kit 的 `styles.css`）、`reason`（有字就常显）、日志的最后几行（从 `after = 0` 起每 2 秒接着读，只画末尾几行）。收场后显示结果：成功是一句绿的话加发成的提交，失败是 `reason` 加一句「已切回上一版」或「没有切回」；一直留到人点关闭或另一条被盯上。没有点过发布而有在途的（自动发布），进度区自动盯上清单里最早的那一条。
- **历史**（`components/deploy/release-history.tsx`、`release-detail.tsx`）：三个过滤（工程、服务器、状态，都是 `SelectInput`；工程和服务器只列调用者看得见的），一行是时间、工程、服务器、提交前七位、触发、状态、原因；末尾「再读一些」带着游标。点开一行看七步（名字、结局、开始结束的时刻、原因）和日志（每页 200 行，「再读一些」）。
- 数值不进页面；对话框、清单、提示都用 ui-kit 现有的件；全程不用浏览器原生对话框；每个文件 ≤400 行，`routes/servers/index.tsx` 超了就把「取数和拼装」拆成 `lib/servers-data.ts` 之类的钩子文件。

## 端到端

`apps/web/e2e/deploy.spec.ts` 加 `deploy-kit.ts`（小抄和定位器，同 `queue-kit.ts` 的缘由）：真浏览器、真 cookie、页面自己的源、仓里的假执行器套假服务器。`playwright.config.ts` 给后端进程再加三样环境：`SERVERS_EXECUTOR=fake`、`DEPLOY_KEY_FILE=<本轮数据目录>/deploy-key`（`e2e/run.ts` 起后端之前写那个文件，06a 的做法）、`PROJECTS_ROOT=<本轮数据目录>/projects`（工具件要用系统 git 对裸仓推一个带声明的提交：`deploy-kit.ts` 的 `pushFiles(projectId, files)`，`execFile` 起 git、文件协议，不起任何服务）。

**走查**（规格 RL-69 的后半；一个串行组，每一步接着上一步）：

1. 管理员建工程、把 `nexus.deploy.json` 推进默认分支（工具件）；登记服务器 `deploy@10.0.0.1`、应用根目录 `/srv/apps`、验证连接通；把工程加进这台 → 那一行「未发布」。
2. 点两下发布 → 预检卡里是要发的提交、这台上的提交是空的、迁移那栏写着这次没有可预告的迁移（演示声明不带迁移） → 进度区依次走过七步（跳过的两步画成跳过）→ 收场后那一行绿点、显示发成的提交，历史里多一条。
3. 用队列推进默认分支（入队一条带 `FAKE_COMMIT` 的任务，假助手提交、队列合入）→ 5 秒内出现「待发布」→ 再发一次。
4. 让假服务器在健康检查一步失败：假服务器每次执行命令之前重读一个编排文件 `<DATA_DIR>/deploy/fake-script.json`（工具件在这一步之前改它），内容就是「按步骤编排结局」的那张表；文件不存在就是全 `ok`。只有假服务器读它——生产用的是真执行器，`SERVERS_EXECUTOR` 取 `fake` 在 `NODE_ENV=production` 起不来（06a 裁决 4），所以这不是后门 → 看到「失败，已切回上一版」，发成的提交还是上一次的。
5. 点两下回退 → 确认卡写着会关掉自动发布、迁移不倒退 → 线上换回上一次的提交。
6. 打开自动发布，再用队列推进默认分支 → 两分钟内自己发起来（`trigger` 是自动，不带操作者）。
7. 管理员停用这条绑定 → 「已停用」，发布按钮点不动，原因常显；移除这台服务器 → 第一下时卡里常显「要先移走绑定」，第二下被拒，原因常显。
8. 非管理员登录：看得到这页和自己看得见的服务器，没有登记那些按钮，发布按钮在；另一个看不见这个工程的账号登录，那台服务器卡里没有这一行。

全程 `watchForMistakes`；数据带本轮的时间戳（重试不重置后端数据）。

**符号链接那条在哪个平台上跑**（RL-43 的验收「Linux 的持续集成上跑，Windows 开发机跳过」）：集成测试和端到端同一个写法——

```ts
const canSymlink = await probeSymlink();   // 在临时目录里真建一个符号链接试一次；Windows 上没有特权时 EPERM
describe.skipIf(!canSymlink)("真目录、真符号链接", () => { … });   // vitest
test.skip(!canSymlink, "这台机器建不了符号链接（Windows 开发机没有特权）", async () => { … });   // Playwright
```

不用 `process.platform` 判：Windows 开了开发者模式的机器建得了，也该跑；判的是**做不做得到**。被跳过的用例在名字里写明原因，报告里看得见。

## 验证

规格 RL-22 到 RL-59 每一条的落点（RL-08、RL-09、RL-38、RL-57 并入各处）：

| 规格 | 验什么 | 在哪一层、哪个文件 |
|---|---|---|
| RL-22、RL-25、RL-57 | 绑定后读表逐字段对上；再绑 200 编号相同；不存在的工程或服务器 400；撞唯一索引回已有的；开关改了发事件带 `actorId`、没变不发；在途时停用、改开关照常 | 集成 `deploy-bindings` |
| RL-23、RL-19 | 发起到一半移除 409、收场后移除 200 且历史 `bindingId` 是空串；绕过接口直接删有在途发布的绑定行：库拒绝；**用真外键再打一次 `servers_has_bindings`**（06a 裁决 7 留给这一波的） | 集成 `deploy-bindings`、`servers-registry`（06a 的文件加一条） |
| RL-24 | 停用后 `enabled` 假、`health` 是 disabled、发起 409、假执行器调用数 0；在途的停用后照常成功；恢复后下一轮健康有值；停用恢复各一条事件 | 集成 `deploy-bindings`、`deploy-health` |
| RL-26、RL-55 | 没有声明 → `declaration_missing`；缺 `start` 或 `port`、迁移三样缺一、`dir` 以 `/` 开头或带 `..` → `declaration_invalid`；合法 → 通过；回退时假执行器收到的是旧提交的启动命令；发过两个提交后回退 202、`commit` 是甲、`trigger` 是 rollback；只发过一次 409 | 集成 `deploy-preflight`、`deploy-rollback` |
| RL-27 | 一台服务器上绑了甲看得见和看不见的两个工程：甲的清单一行；两个执行器换成计数桩调用数都是 0 | 集成 `deploy-guards` |
| RL-28 到 RL-33 | 一台服务器三条绑定一轮里调用数加一、只有可探的那条 `healthCheckedAt` 更新；没有可探的时定时器队列空；命令里没有写操作（等于常量脚本）；七态各造一个，含「查活性出错但回 200 是 unknown」；自报版本三种；发成后 `ahead` 假、加一个提交拨一轮真、再发假；读路由 git 调用数 0；两个工程一轮至多两次 git；一轮失败 0 条、第二轮 `down`、第三轮 `up`；一轮失败就恢复的不发 `up`；发成把发过 `down` 的绑定变回 healthy 时同一个事务发 `up`；`lastHealthyAt` 随之更新 | 集成 `deploy-health`（假定时器）、`deploy-release`；单元 `health.test.ts` |
| RL-34、RL-05 | 乙对管理员绑的绑定发起 202；乙登记、绑定、停用、改开关各 403；乙访问看不见的工程和服务器：归这一波的九条路由逐条 404，响应体去掉 `requestId` 后逐字相等 | 集成 `deploy-guards` |
| RL-35 | 七种原因各造一个，`reasons` 恰含那个码；都正常时 `deployable` 真、`commit` 等于最新提交、`pendingMigrations` 等于 git 算出的预告（仓库的迁移目录里给两个提交之间加两个文件，就是那两个）；第一次发布是目录下的全部文件；声明没有 `dir`、git 读不出各是 `null`；默认分支的提交号不变（只读）；假执行器挂起：10 秒内回 `server_unreachable`；远端只收到一条 `true`、没有写操作；库不变 | 集成 `deploy-preflight`（`PROJECTS_ROOT` 指临时目录、真 git） |
| RL-36、RL-62 | 202 是十四个键、读表一条在跑、事件 `traceId` 等于响应头；仓储写入后抛错：记录和事件都没有；七种原因各回对应的码、记录数不变 | 集成 `deploy-release`、`deploy-events` |
| RL-37 | 同工程两条绑定先后发起第二个 409；同台两个工程第二个 409；并发两个只多一条（真 Postgres 上验，记模块卡） | 集成 `deploy-release` |
| RL-38、RL-54 | 队列里有在跑的任务：预检真、发起 202；自动发布发过之后裸仓 `hooks` 目录只有 git 自带的样例 | 集成 `deploy-release`、`deploy-auto` |
| RL-39、RL-47 | 七步次序和结局逐步断言；发成一条七行次序如表；失败一条停在那一步、之后的都没轮到 | 单元 `steps.test.ts`；集成 `deploy-release` |
| RL-40 | 收到的包解开后等于 `git archive` 那个提交的内容；导出报错 → 取码失败、之后六步没轮到；报落不全 → 失败；默认分支的提交号不变 | 集成 `deploy-release` |
| RL-41、RL-42、RL-44 | 真构建命令写的文件之后的步骤看得到；必败的构建 → 失败、`switchedBack` 假、没收到切换；没有构建命令是跳过；声明带迁移时先在**这次的发布目录**里跑 `list`：列出两个 → `apply` 的请求早于切换、步骤日志写了执行了哪两个；`list` 非零、超时、输出不是一行一个名字 → 这一步失败、`reason` 含「列不出来」、线上没动、没收到切换；`list` 列出为空 → 这一步跳过、留痕「没有待执行的迁移」；`apply` 非零 → `reason` 含「不倒退」、没收到切换；声明没有迁移是跳过；第 20 秒回 200 通过；一直不回接着走 RL-45；第一次收到写单元、声明没变不收、变了再收 | 集成 `deploy-release`（注入时钟） |
| RL-43 | 发两次：第二次发到构建时「当前」指向前一次的完整目录；发完指向第二次；前一次的文件一个字节没变；切换收到的命令里碰「当前」的只有一次改名 | 集成 `deploy-release`（跳过写法见「端到端」） |
| RL-45、RL-50 | 构建失败没收到切换和重启、目录被删；健康一直不回而有上一版：依次收到切换、重启、切回、重启，`switchedBack` 真、`deployedCommit` 还是上一版；第一次发布就不健康 → `reason` 含「需要人」；回退后也不回 → 假；每步时限表驱动；构建挂到 600 秒失败线上没动；健康挂到 60 秒走 RL-45；累计过 20 分钟到点即失败 | 集成 `deploy-failures`（假执行器挂起加注入时钟）；单元 `steps.test.ts` |
| RL-46、RL-59 | 发三次后清理只删最早的目录；清理报错状态仍成功、收尾一步失败；仓储写入后抛错三样都回滚；500 行日志再追加仍是 500 行、最早的被挤掉 | 集成 `deploy-release`、`deploy-events`、`deploy-guards` |
| RL-48、RL-58 | 450 行日志分三次取完、序号连续没有重；别人工程的发布 404；120 条记录分三次取完、新的在前、没有重；按状态过滤只剩那一类；乙看不见的不在乙的清单里 | 集成 `deploy-guards`、`deploy-release` |
| RL-49、RL-06、RL-61 | 各步回带路径和内部主机名的输出：日志行、响应、事件里一句都不含；失败场景的平台日志里有带发布编号的原文 | 集成 `deploy-events`、`deploy-guards`；契约 `deploy-contract` |
| RL-51、RL-52 | 卡在构建的桩上关停：定时器队列空、状态还是 running；直写表造三条在途、线上状态三种 → interrupted（含「上一版」）、succeeded（`deployedCommit` 是这次的）、failed 且 `switchedBack` 真；连不上 → interrupted（含「连不上」）；事件三条都是 `interrupted`；对账之后才听端口 | 集成 `deploy-lifecycle` |
| RL-53 | 开了自动发布、默认分支前移 → 60 秒内一条在途、`trigger` 是 auto、`createdById` 空、事件不带 `actorId`；失败后同提交不再有第二条；再推进一个又发；没开的拨十分钟不变；停用的不发；同工程另一条在途时不落记录；声明缺失时一条 `deploy.auto.blocked`、拨十分钟仍只一条 | 集成 `deploy-auto` |
| RL-56 | 开着自动发布时回退成功：`autoRelease` 假、一条 `deploy.binding.updated`（`cause` 是 rollback）、拨十分钟没有新的自动发布；回退前就是关的：事件不多 | 集成 `deploy-rollback` |
| RL-60 到 RL-63 | 十个事件逐场景：类型、`source`、`subject`、键集合、`traceId`；探测、自动、对账发的不带 `traceId`；绑定、发起、一步的留痕、发成的同事务回滚 | 集成 `deploy-events`；单元 `events.test.ts` |
| RL-01、RL-02、RL-04、RL-07 | 十二条操作的 `x-auth` 与表一致、路径参数名都是编号、请求体和响应里没有名字含 `password`/`secret`/`key`/`token` 的字段；缺 `projectId`、`autoRelease` 不是布尔、`bindingId` 不是 UUID 各 400 且库不变；五个码各被断言打到；未登录十二条路由一律 401，带 `X-Forwarded-For: 127.0.0.1`、旧的时间戳和签名两个请求头、旧的钩子令牌请求头也是 401，全程假执行器调用数 0；归这一波的旧路径 404 | 契约 `deploy-contract`；集成 `deploy-guards` |
| RL-64 到 RL-69 | 「端到端」的八步走查；非管理员的卡里没有任何值是连接档案里的用户名或主机名 | 端到端 `deploy.spec.ts`（T-0053）；`pnpm run arch` |

其余几层：

| 验的是什么 | 在哪一层 |
|---|---|
| 步骤表（表外次序拒绝）、时限的缺省值表、七态判定、声明的校验（表驱动：合法、缺字段、多键、命令带控制字符、迁移三样缺一、`dir` 不合成式）、迁移预告的两条 git 命令的形状与输出的解析（至多 500 个、超了截断）、单元全文、十一支脚本常量的静态断言（`rm -rf` 只在收尾和丢弃两支、没有 `sudo`、参数只经 `"$n"`）、远端路径的拼法（编号不合成式就抛）、十个事件名与 payload 形状、`healthInfo` 和 `reasonInfo` 的表、常量的缺省值 | 单元测试，不碰数据库 |
| 真实执行器的 `upload`：可执行文件换成 `node`（06a 的同款办法），命令行逐个参数对、标准输入里流进去的字节等于文件的内容、超时后进程已收 | 集成 `servers-executor`（06a 的文件加一条） |

- 集成测试住在 `apps/api/src/deploy-*.integration.test.ts`，十个文件加一个契约的：`deploy-guards`、`deploy-bindings`、`deploy-preflight`、`deploy-release`、`deploy-failures`、`deploy-health`、`deploy-auto`、`deploy-rollback`、`deploy-events`、`deploy-lifecycle`（日志的翻页与裁剪并进 `deploy-release` 和 `deploy-guards`）。公用件 `apps/api/src/testing/deploy-stage.ts`：现场（账号、服务器、带声明的工程、假执行器套假服务器、假定时器、路由小抄、直读三张表和事件、改假服务器编排的小抄）。
- **测试怎么不踩前几片的坑**：等条件用拨表加 `whenIdle()`；探测的测试直接调 `runRound()`，定时器的行为用假队列验；假执行器的挂起用注入的定时器计时，拨到时限就收；起真进程的用例给显式超时并摊开 warn/error（`dumpWarnings`）。
- 真并发那一半（RL-22 的两个同工程同服务器请求只落一条、RL-37 的并发）要在真 Postgres 上验，进程内的库把请求串行化了——记进模块卡。

## 预算

读接口 p95 ≤ 100 毫秒，写接口 ≤ 200 毫秒（任务书 §10.3）。本片有一处例外（裁决第 1 题，照 ADR 0007 的写法；和 06a 验证连接的例外同一个数）：

| 路由 | 预算 | 理由 |
|---|---|---|
| 绑定清单、发布记录清单、读一条、读日志 | ≤ 100ms | 纯库加几次可见性判定（每个不同的工程、服务器一次只读）。**绝不等远端、不跑 git**（RL-27、RL-32） |
| 建绑定、改开关、停用、恢复、移除 | ≤ 200ms | 纯库，一两句 SQL 加一条事件 |
| 预检 | **p95 ≤ 3 秒，单次上界 10.5 秒**（ADR 0007 式的例外） | 本地判断加几回只读的 git（最新提交、声明、迁移的预告），远端只有**一条连通性命令**（`true`，10 秒超时，同 06a 的验证连接），内网里通常是几百毫秒；10.5 秒是 10 秒超时加收进程的余量。低频（人点发布才调）；同步语义值得保——预检的结果要显示在确认里，改成 202 加轮询要多一条读结果的路由和一个「预检中」的状态，规格没有 |
| 发起、回退 | 落库那一段 ≤ 200ms；整条请求 p95 ≤ 3 秒、单次上界 10.5 秒（同预检的例外） | 规格 RL-36：发起先过一遍预检、有原因回对应的码——所以请求里也有那一条连通性命令。落库是一句 `INSERT … SELECT` 加一条事件 |
| 探测一轮、七步、启动对账（不在请求路径上） | 一轮是「工程数 × 一回 git + 有可探绑定的服务器数 × 一条命令（至多 10 秒）」；一条发布至多 20 分钟；对账见「启动对账」 | 都是后台 |

数字实现时记进 `modules/deploy/module.md` 的「实测」；真机上的数留到发布前的验收，超了回这张记录重裁。

## 卡拆分

两张卡，T-0052 起。前端不必等后端整张卡：T-0052 的路由声明和重生成的客户端一落，T-0053 就能开工。审查卡等这两张之后由编排者定。

| 编号 | 卡 | scope（tasks.json 的字段） | 验收 | 依赖 |
|---|---|---|---|---|
| T-0052 | 实现：发布（后端）。`deploy` 模块骨架、迁移 `0010_deploy.sql`、12 条路由、绑定、预检、七步与自动回退、探测定时器、自动发布、一键回退、启动对账与关停、10 个事件、部署声明的规则、远端命令、假服务器；**只增的三处**：`Executor.upload`（真实实现与假执行器记文件）、`ServersService.factsOf`、会话模块的 `onMerged`；**定时器小包** `packages/timers` 连同会话、队列、服务器三个模块和应用层的 import 一次改掉；组合根接线、契约生成物、测试、`modules/deploy/module.md`、README 两节（服务单元是用户级、要 linger；部署声明怎么写——`dir` 只给平台算预告用，真正的待执行由工程自己的 `list` 在迁移那一步定） | `modules/deploy/**`、`modules/servers/**`、`modules/sessions/**`、`modules/queue/**`、`packages/timers/**`、`apps/api/**`、`packages/api-client/**`、`packages/contracts/**`、`README.md`、`docs/changes/2026-11-26-dev-face/tasks.json` | `pnpm contracts`；`pnpm contracts -- --check`；`pnpm --filter @nexus/deploy test`；`pnpm --filter @nexus/timers test`；`pnpm --filter @nexus/api test:integration`（含第 4、5 片的回归：定时器换包之后原样全绿）；`pnpm --filter @nexus/api migrate:check`；`pnpm run arch`；`pnpm verify` | T-0049 |
| T-0053 | 实现：服务器页的绑定行、发布与进度、历史、回退（前端）。绑定行与七种健康圆点、预检卡与两步确认、进度区、历史与详情、`ConfirmButton` 的三个可省属性、移除服务器多那一句、失败翻译五个码、`deploy.spec.ts` 的八步走查 | `apps/web/**`、`packages/ui-kit/**`、`docs/changes/2026-11-26-dev-face/tasks.json` | 规格 RL-69 的后半在真浏览器里全绿，全程没有浏览器原生弹窗；看不见那个工程的账号看不到那一行；`pnpm --filter @nexus/web test`；`pnpm --filter @nexus/web typecheck`；`pnpm gate:l3` | T-0050、T-0052 |

## 不做什么（照规格「明确不做的」，发布相关的）

零停机（先起第二个实例再切换）、金丝雀、滚动、应用的多实例、定时发布、发布中取消、灰度；批准流（开关上的第三个取值，等有人要）；「全部部署」做成路由；迁移的倒退和迁移前的快照；应用的环境变量和密钥经平台下发；把工程从服务器上彻底下线（删单元、删应用根目录下的东西）；留痕的搜索和导出、跨服务器的总览页；常驻在服务器上的代理（换传输只改服务器模块的执行器）；旧发布任务和留痕的迁移；数据工单的在途检查（第 7 片，原因码留了位置，本模块的枚举先不收）；预览的入口（预览建起来之后加在预检卡上）；平台自己的发布（交付物 D5）。

## 遗留（不阻塞本片，记在案）

- 真并发的那一半（RL-22 两个同工程同服务器的请求只落一条、RL-37 两个同时发起恰有一个 202、RL-23 删绑定撞上发起）要在真 Postgres 上验；进程内的库把请求串行化了。
- **真机验收**（规格「未确定」，发布前和信创环境的冒烟一起做）：用户级单元要 linger、`XDG_RUNTIME_DIR` 的写法、`mv -T`、`sha256sum`、`systemctl --user` 在麒麟加鲲鹏上的行为、三级回退的探健康脚本、真实执行器 `upload` 的吞吐。都不在开发机上验，集成测试全用假件。
- `runningVersion` 只认健康响应 JSON 顶层键 `version`；自报自己版本号的工程，「不一致」形同虚设（规格「未确定」已记）。
- 预检里的迁移预告只是「两个提交之间迁移目录里多了或改了哪些文件」，看不出一次没执行成功的旧迁移；真正的待执行以迁移那一步工程自己的 `list` 为准，预告不决定那一步走不走（裁决第 4 题）。
- 合入回调是一条进程内的接线；第 8 片接上事件投递之后，「合入成功」事件可以是另一条触发路径，回调那时可留可撤。
- 应用根目录没配时预检报 `unconfigured`、发起回 `deploy_server_unreachable`——把一个码的含义扩了半句，规格错误码表的「什么时候」一栏可补。
- 本片十个集成文件加第 4、5 片的回归都挤在 L2 的 420 秒里；超了由编排者再裁分层，不在设计里预留。
- 平台所在机器的 `tar` 不在 `PATH` 上时假服务器的「落真目录」用例起不来（会话模块的抽检出同款依赖）：报环境错，不当回归。
- **第二波审查之后编排者裁定不做或后做的（2026-12-01）**：
  - 对账顺手删掉「不是这次的目录」那种半成品：那是对账第一次动服务器，规格 RL-52 现在写的是「什么都不动」，要改规格才做——不做；半成品由下一次发成后的收尾清（收尾现在连中转包一起清）。
  - 收尾和同工程同台的下一条发布之间有一个不到一秒的窗口（T-0062 实现代理的观察）：发成的事务一提交，在途互斥就放开，下一条若在这一瞬间建了目录，收尾会把它当半成品删掉——那条发布取码失败、线上没动，重发即可。要堵得让收尾跳过刚建的目录，不值得。
  - 健康路径回 302 时 curl 不跟、wget 跟，三级回退的口径不一；真 wget 没试过。
  - 第一波审查点名的「存活」（M07）那一条用例仍缺；D-10 的 B01、B03、B09、B11、B13 已补。
  - 「上一次发成的那条」按发起时刻倒序取第一条：真实环境里同一条绑定的发布被在途互斥串行化，发起时刻不会相同；冻结时钟的测试里会并列，靠随机编号分先后（持续集成 #60 一路红一路绿），用例要把钟拨开（`deploy-steps` 的「发三次」）。要让收尾留哪个目录完全不依赖库里的排序，得改成切换脚本先读出旧目标——没做。
  - `packages/ui-kit` 没有 `test` 脚本：仓里没有组件测试环境，不为它引进；`holdArm` 的计时逻辑要钉就抽成纯函数。
  - `apps/web/e2e/deploy-endings.ts` 397 行、`deploy.spec.ts` 371 行：再往里加走查要新开文件。
  - 量测闸的五个文件原先并跑，会自己把机器打满（T-0059 实弹：CPU 91%、空闲内存掉到 2 GB，读接口的 p95 比单跑高三到八成）——已改成串行（`apps/api/vitest.perf.config.ts` 的 `fileParallelism: false`，2026-12-01）；两张模块卡「实测」节的数是各文件单跑的。
  - 假服务器落真目录时按工程分、不按主机分：同一个工程发到第二台「主机」时 `current` 已在，必败在切换。真机器上各服务器的目录本来就分开，产品没有这个问题；要在测试里演「一个工程发到两台」，得给假服务器的目录键加上主机。

## 编排者裁决（2026-11-30，设计代理的十道待裁点）

每题三样：题面、证据、推荐。编排者同日裁决：**九道采纳推荐，第 4 题改判**（连带第 1 题的远端那一段）；各题末尾「裁决」一行是裁的话。规格的勘误（RL-26、RL-33、RL-35、RL-42、错误码表、事件表的第五个 `outcome`、路由表的 `mode`）由编排者出，本文不重抄。

1. **发起要不要在请求里过完整预检。** 题面：发起路由（`POST …/releases`、`…/rollback`）是只做本地判断、只写库（≤200 毫秒），还是把预检整段跑完再落库——包括那一条至多 15 秒的远端命令。证据：规格 RL-36 写「预检里有任何一个原因时回对应的码，什么都不落」，错误码表把 `deploy_server_unreachable`（连不上）和 `deploy_declaration_invalid`（含「待执行的迁移列不出来」）都挂在**发起**上，验收要「七种原因各回对应的码」；不连远端，这两个码在发起路由上就出不来，连不上要到发布的第一刻才失败、留痕里多一条注定失败的记录。反面是任务书 §10.3 的 200 毫秒和任务书给这张卡的「发起只写库」。推荐：**过完整预检**，照 ADR 0007 的写法记例外——落库那一段单独量 ≤200 毫秒，整条请求 p95 ≤3 秒、单次上界 15.5 秒（低频；同步语义值得保：202 的意思是「对着一台连得上的服务器发起了」）。裁「只写库」时请给规格出勘误：发起路由不再回这两个码。
   裁决：采纳，但远端那一段按第 4 题的新裁法缩成一条连通性命令（`true`，10 秒超时，同 06a 的验证连接）。发起整条 p95 ≤ 3 秒、单次上界 10.5 秒；落库那一段 ≤ 200 毫秒。

2. **服务单元是用户级还是系统级，要哪些提权。** 题面：单元文件放 `/etc/systemd/system`（系统级）还是 `~/.config/systemd/user`（用户级）；重启要不要 `sudo`。证据：系统级要每台服务器先配好 sudoers（写单元、`daemon-reload`、`restart`、`enable` 各一条放行），脚本里得出现 `sudo`，和任务书 §11 条款 7「服务进程以服务用户身份读写自己的配置与数据目录，不借 root 写盘」相抵；用户级零提权，连接档案里的用户就是服务的主人，单元和工作目录都归它。用户级的代价：那个账号要有常驻会话（`loginctl enable-linger`，接装时由机器的管理员做一次，记进 README），ssh 的非交互会话里要自己导出 `XDG_RUNTIME_DIR`（一条 `export`）。规格把这件归设计、和真机验收一起定。推荐：**用户级，零提权**；真机验收不过再回头裁系统级，到时动的只是 `UNIT_SCRIPT` 和三条 `systemctl` 的前缀。
   裁决：采纳——用户级、零提权、要 linger；README 写明；真机验收不过再回头裁系统级。

3. **健康检查怎么等、用什么探。** 题面：切换之后「两秒一次、至多 60 秒」是平台每两秒连一次服务器（至多 30 回 ssh），还是服务器上一条命令自己循环；服务器上探 `http://127.0.0.1:<端口><健康路径>` 用什么工具。证据：每回 ssh 是一次握手加认钥匙，信创环境的机器上更慢，30 回既慢又把认证日志刷满；一条循环命令只连一回，脚本自己每两秒探、到 58 秒退出非零，执行器 60 秒超时兜底——规格「在服务器上探，两秒一次，至多 60 秒」两句都成立。工具：信创环境缺省未必有 `curl`，`wget` 也未必，bash 一定有。推荐：**服务器上一条循环命令**；工具三级回退（`curl`、`wget`、bash 的 `/dev/tcp` 手发请求读状态行）。假执行器按「第几秒回 200」编排（`okAfterMs`，用注入的定时器），规格验收「第 20 秒回 200」照样验。
   裁决：采纳——服务器上一条循环命令，工具三级回退。

4. **预检里列待执行迁移的命令在哪跑。** 题面：预检发生在取码之前，新提交的代码还不在服务器上；列出命令在哪个目录里跑。证据：规格只说「在服务器上跑部署声明里的列出命令」；要跑的又是**目标提交**声明的命令（回退时尤其）。可选：在「当前」指向的发布目录里跑（第一次发布没有「当前」，在一个空目录里跑）；或者预检时先把源码传到临时目录再跑（和取码一样重，15 秒的上限守不住）；或者挪到发布流程里构建之后（规格把「待执行」放在预检和确认里，改了要动 RL-35、RL-66）。推荐：**在「当前」里跑，首发为空目录**；工程的列出命令怎么从线上代码得知新迁移，是工程的事，README 写明。
   裁决：**改判**。理由：预检时新提交的代码还不在服务器上，线上那一版的列出命令不知道新提交带了哪些迁移，列出来的结果在最有用的时候恰好是空的；把「怎么得知新迁移」推给工程，工程也做不到（它手里只有旧代码）。新裁法四条：① 部署声明的 `migrations` 改成 `{ dir, list, apply }` 三样成组（都可没有），`dir` 是迁移目录在仓库里的相对路径，只许平台用 git 读它（「部署声明」）；② 预检的 `pendingMigrations` 由平台这边用 git 算、不连远端（「预检」里的两条命令），声明没有 `dir` 或 git 读不出是 `null`；③ 预检在远端只做一条 `true`（10 秒），「列出命令自己失败算 `declaration_invalid`」从预检里拿掉；④ 真正的「待执行」在迁移那一步定——构建之后、切换之前，在这次的发布目录里先跑 `list`，列不出这一步失败、线上没动，列出为空这一步跳过，不空就 `apply`（至多 600 秒），执行了哪几个写进步骤日志；待执行是什么、怎么算执行过仍由工程的部署命令自己管。规格 RL-26、RL-35、RL-42 和错误码表的勘误由编排者出。

5. **健康探测要不要顺带验活。** 题面：一轮探测对一台服务器只开一次执行器，连没连得上顺手就知道了；记不记到服务器上（06a 的 `recordReachability`）。证据：规格「未确定」让设计定，两个节拍都留；06a 已经把「探」和「记」分了两层等这一波。并轮之后服务器模块自己的验活（180 秒）照样跑，有可探绑定的服务器每三分钟多被连一次；要省掉这一回得改 06a 的 `Keepalive`（加「别人替我探了就跳过」的条件），第一波正在实现。推荐：**顺带记，不改 06a**——多一回连接无害，等为省它去动一个定稿的定时器不值。
   裁决：采纳——顺带记，不改 06a。

6. **`deploy.binding.up` 要不要和 `down` 配对。** 题面：规格说「从别的回到 healthy，第一轮就发」。照字面，一轮不健康之后恢复（没发过 `down`）也发 `up`；`not_deployed` 和 `disabled` 也算「别的」，第一次发成、恢复启用都会各发一条 `up`。证据：事件是给第 8 片做告警的料，没有 `down` 的 `up` 是一条解不了任何警报的「恢复」。推荐：**只在这次故障已经发过 `down` 之后才发 `up`**（第一轮就发，不等第二轮这一点不变；`disabled`、`not_deployed` 和从没探过的翻到 healthy 不发）。这是对规格字面的收窄，裁「照字面」时本模块照字面做，不改别的。
   裁决：采纳——`up` 只在发过 `down` 之后才发；规格 RL-33 出勘误。

7. **「上次正常：X」的时刻从哪来。** 题面：RL-30 要页面显示上次探到健康的时刻，`Binding` 的十四个键里没有它（`healthCheckedAt` 不论结果都更新）。证据：06a 裁决第 6 题给 `Server` 加 `lastReachableAt` 是同一件事的先例。推荐：表里落 `last_healthy_at`，请编排者发规格勘误给 `Binding` 加第十五个键 `lastHealthyAt`（没有是空串）；裁「不加」时页面照实显示「上次探测：X」，那一列照样留着。
   裁决：采纳——`Binding` 加第十五个键 `lastHealthyAt`（规格勘误由编排者出）；页面照「上次正常：X」显示。

8. **合入回调这一波接不接。** 题面：自动发布「得知默认分支前移」的快路要会话模块加一个 `onMerged` 回调（动已验收的第 4 片一处），慢路（探测每 60 秒一轮）这一波一定有。证据：规格「未确定」推荐两条都要；没有快路，「推进默认分支，5 秒内出现待发布」（RL-69）和「得知之后 60 秒内发起」（RL-53）只能靠 60 秒一轮，前者做不到。回调是加法：`SessionsDeps` 上可省的一项，记账事务提交之后调用，抛错只记日志。推荐：**这一波接**；第 8 片事件投递接上之后可以换成订阅事件。
   裁决：采纳——这一波接。

9. **对服务器模块多调一样只读的 `factsOf`。** 题面：任务书说只调出口的三样；可是 `Release.serverName` 要发起那一刻服务器的名字，远端路径要应用根目录，三样里都没有。证据：06a「出口」一节已经授权（「第二波若还要只读小口…只增，不改已有的签名」）；另一条路是发布模块自己读服务器模块的表——违反铁律 7 和 RL-08。推荐：**加 `factsOf(serverId)` 一个方法**（名字和应用根目录一次取回），连同 `upload` 都是只增。
   裁决：采纳——加 `factsOf`，只增。

10. **新绑定开了自动发布，第一轮就发。** 题面：从没发成过的绑定，`ahead` 按「没发成过的算不一样」是真；开了开关，是不是探测的第一轮就自动发起第一次发布。证据：规格 RL-32、RL-53 的字面都成立；开了自动发布的意思是「这台永远跟着默认分支」，第一次也是「跟着」。反面：管理员绑完顺手打开开关，未必想到一分钟内就上线。推荐：**第一轮就发**（照字面）；要拦的话是预检的事——声明没过会发 `deploy.auto.blocked` 让人知道。
    裁决：采纳——第一轮就发，照规格字面。

另两处顺手采纳：预检路由的查询串 `mode=rollback` 补进规格路由表（「契约」）；`deploy.release.interrupted` 的 `outcome` 现在就加第五个值 `rollback_failed`（规格事件表出勘误），启动对账里「已切换、不健康、回退也没成」那一格用它（「发起与七步」）。

## 真机实弹勘误（2026-11-30 晚，试用准备的第一次真发布；T-0060）

第一次往真服务器上发布，取码、切换、重启都过，败在健康检查：服务明明每 2 秒都回 200，平台却判「健康检查没有跑成」。两处都是实现照假服务器写、真执行器下走不通，本机和持续集成全绿：

- **探测的输出次序**（「远端命令的形状」的 `HEALTH_SCRIPT`、`STATUS_SCRIPT`）：探测函数三级回退（curl、wget、bash 的 `/dev/tcp`）一律**正文在前、状态码在最后一行**，读的人取最后一行当状态码、其余当正文。原先注释写「第一行是状态码」，可 curl 的 `-w` 是接在正文后面写的——健康接口一有正文，取到的第一行就是正文。假服务器的健康那一步是演的（不走这段脚本），所以测试里露不出来；现在有集成测试拿真脚本对着本地 HTTP 服务跑（`apps/api/src/deploy-probe.integration.test.ts`）。
- **远端非零退出是结果**（「发起与七步」各步的原因）：`runRemote` 把执行器的 `remote_failed` 翻译成带退出码和原始报错的结果交回调用方，各步照自己的意思说话（「传过去的包不完整」「待执行的迁移列不出来」「没有 linger」「健康检查 N 秒内没有回 200」「旧版本的目录没有清掉」……）。真实执行器对非零退出一律拒绝（执行器契约），而七步里十几处写的是「看返回的退出码」——在真机上一步都没走到过，原因全是兜底的「没有跑成」；启动对账里「`readlink` 非零＝线上不是这一版」那一条也一样。假服务器是带着退出码返回的，集成测试和端到端验的就是现在这条路，行为不变。

## 第二波审查之后的改动（2026-12-01，T-0062；[审查报告](review-06b-deploy.md)的缺陷一节与移交项）

后端的十条，页面的那一半在 T-0063。上文各节已经就地改过的以正文为准，这里是清单：

| 审查 | 改了什么 | 落点 |
|---|---|---|
| D-02 | 切换命令没有带回退出码 0 时先问一次「当前」（`readCurrentTarget`），再分三种处置；问不出来不删这次的目录 | `failure.ts`、`commands.ts`、`sentences.ts`；集成 `deploy-switch-receipt` |
| 编排者补充裁定 | `failureKind`：迁移 `0012_deploy_releases_failure_kind`、接口上 `Release` 的第十五个键、`settleFailure` 与对账各记各的 | `schema.ts`、`schemas.ts`、`repo-releases.ts`、`failure.ts`、`reconcile.ts`、`service.ts` |
| D-03 | 收尾留下哪个目录由平台点名（这条绑定最近一条发成的发布），半成品和中转包一并清 | `remote.ts` 的 `PRUNE_SCRIPT`、`steps.ts`；集成 `deploy-real-dirs`（真 shell）、`deploy-steps` |
| D-04 | 对账把在走的那一步记成没跑完；四种落到记录上的处置都写最近一条发布 | `reconcile.ts`；集成 `deploy-lifecycle` |
| D-05 | 恢复一条绑定：健康回 `unknown`、清 `health_checked_at`；没发成过的回 `not_deployed` | `repo.ts` 的 `setEnabled`；集成 `deploy-bindings` |
| D-06 | 自动发布被拦的事件用预检实际读到的提交（`StartResult.rejected.commit`） | `release.ts`、`auto.ts`；集成 `deploy-auto` |
| D-07 | 记一步失败的平台日志只带脚本名和参数个数，不带远端命令的参数（`loggableError`） | `shared.ts`；单元 `shared.test.ts` |
| D-10 | 补用例：B01 库里那一道（预检的在途那一问换成恒回没有）、B03 原因的次序、B09 一轮里被停用的不记健康、B11 每台服务器只留 10 次原始输出、B13 并入 D-02 的 (b) | 集成 `deploy-release`、`deploy-preflight`、`deploy-health`、`deploy-pages`、`deploy-switch-receipt` |
| 观察 | `SWITCH_SCRIPT` 在 `ln` 之前先删残留的 `current.next`；部署声明的命令去掉空白后必须非空（四样命令共用一条） | `remote.ts`、`declaration.ts` |
| D-11（可选，做了） | 编排文件里的条目 `times` 按内容认「用过几次」；假服务器拆成 `fake-types.ts`（形状）、`fake-effects.ts`（每支脚本做什么）、`fake-server.ts`（执行器、编排），加了结局 `failAfter`（真执行了之后回失败） | `testing/`；集成 `deploy-switch-receipt` |

两处和裁决的字面不完全一样、这里记明：① 原因括号里说的是**为什么没确认**（回读失败的那一句），切换那一步自己为什么失败记在那一步的留痕上；② 「去掉空白后非空」加在四样命令共用的式子上，不只 `start`——构建、迁移的命令只写空白会「什么都没做却算通过」，比 `start` 的更隐蔽。

### 页面那一半（T-0063、T-0064，2026-12-01）

上文「页面」一节里已经就地改过的以正文为准，这里是清单：

| 审查 | 改了什么 | 落点 |
|---|---|---|
| D-09 | 失败的那一句不再只分两句，按收场是哪一种分——「发布失败，线上没动」「发布失败，已切回上一版」「发布失败，没有切回」；结果条、绑定行「上一次发布」、详情里「切回」那一行三处共用 | `apps/web/src/lib/deploy-outcome.ts`；单元 `deploy-outcome.test.ts` |
| 编排者补充裁定 | 收场是哪一种用平台记的 `failureKind`（上面后端那一半的第十五个键），不再从停在哪一步推；多出的第四种 `unconfirmed` 说「发布失败，线上是哪一版没有确认」；老记录（空串）才退回按步骤推。被打断的记录带着字段时，详情里「切回」那一行也照它说 | 同上；`components/deploy/release-detail.tsx`（`SwitchBackRow`、`switchBackKind`） |
| D-04（页面） | 记录本身不在跑、某一步的状态还停在 running 的，画成静态的虚线圈「没跑完」，不脉动（`stepLook`） | `lib/deploy.ts`、`components/deploy/release-steps.tsx` |
| D-08 | 在途清单从「有」变成「没有」时作废历史那一份查询——进度区没经手的收场（自动发布、别的浏览器里发起的、人关了进度区）历史 5 秒内跟上；两条并行、一条先收场时要等最后一条收场或人点刷新 | `lib/deploy-poll.ts`（`inFlightCleared`）、`lib/use-deploy-data.ts`（`invalidateHistory`）、`lib/use-servers-page.ts` |
| K-01 | 进度区自己盯上的那一条收场后结果留着，直到人点关闭或另一条被盯上 | `lib/use-servers-page.ts`（`latched`） |
| 退修件 (c) | 成功之后收尾的结局跟满 90 秒上限还没到：不再自动取，进度区在结果条之外画一行普通文字解释和怎么办（`cleanupTail` 回 `{ keep, capped }`，上限可注入） | `lib/deploy-poll.ts`、`components/deploy/release-progress.tsx` |
| 观察 (b) | 服务器拒绝发起（409、422）而确认卡还开着、正写着不能发的原因：行里不再多一条红提示；卡收起了或别的码照旧常显 | `components/servers/binding-row.tsx` |

端到端在 `apps/web/e2e/deploy-endings.ts`（怎么说收场）、`deploy-settling.ts`（收场那一刻做什么）和 `deploy-timing.ts` 的 `autoFollowedStays`。「收尾超上限」那条用 Playwright 的 `clock.install()` 加 `fastForward` 把浏览器的钟拨过上限来演，产品代码里不留测试口子（`clock.setFixedTime` 不行：它会把全局的 setInterval 换成假的，之前排上的定时器清不掉）。
