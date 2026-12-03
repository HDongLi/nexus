# 设计：安检的配置、状态与自检（第 8 片前半，模块 inspection）

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-03 |
| 状态 | 定稿（2026-12-03 编排者裁决：五题全按推荐；规格三处勘误已落）。文末「待裁点」「编排者裁决」两节留作记录；三处勘误带日期落进了规格（「规格要对齐的三处」） |
| 对应的规格 | [规格：安检的配置与自检](../../spec/inspection.md)，编号前缀 IN（三十七条，裁决已定稿）。顺带动到已验收的第 4 片，都是只增或收紧：会话模块只增两样（IN-37 的用例，加一个回调——裁决 1）、规则层的 `named-secret` 收紧（IN-21） |
| 读者 | 实现代理（T-0095 后端、T-0096 设置页一栏）、审查代理（照「验证」一节逐条验）、编排者 |
| 跟着 | [proposal.md](proposal.md)、[设计 04](design-04-ai-sessions.md)「安检」、[设计 04b](design-04b-assistants.md)（设置页、「退出之前的话」）、[设计 06b](design-06b-deploy.md)（定时器与后台工作、和别的模块接线）、[ADR 0002](../../adr/0002-模块解剖与契约管线.md)、[ADR 0006](../../adr/0006-模块之间的三种关系.md)、[ADR 0004](../../adr/0004-视觉语言.md) |

行为以规格为准。本文记它落在哪些文件、哪张表、哪些契约和事件上；规格没写到、实现要拿主意的地方，这里定下并说为什么。

## 目标与非目标

**目标**：一个新模块 `inspection`，交出规格的三条路由（状态、配置、自检），底下是一张配置表、一个定时探活、一段不占请求路径的模型层后台工作、四个事件；会话模块和队列模块拿到的检查件换成「闸包着规则层」的那一件，`Inspection` 的形状一个字不变（IN-08、IN-22）；设置页多一栏「安检」（IN-32）。这件事有多大：模块约二十个文件、一条迁移、一张表、三条路由、四个事件；会话模块只增两样、收紧一条规则；应用层多一处接线和一个环境变量；页面一个栏加一份端到端。

**非目标**（照规格「明确不做的」）：「只记」的模式；凭据经路由改、进库、进任何响应、事件、日志；模型名作为配置项；拦下之后的人工确认流；按工程、按方向的开关和阈值；审计文件和它的迁移；在请求路径上探或等模型层；规则层的九类模式和检查点的位置（第 4 片的，不动）。

## 术语

规格的术语照用。本文多出几个：

| 词 | 意思 |
|---|---|
| 闸 | 总开关 `enabled`。关了，检查件对一切文本放行（IN-14） |
| 检查件 | 交给会话模块和队列模块的那一个函数（`Inspection`）：闸包着规则层。同步、纯内存判断，不发任何请求 |
| 配置快照 | 模块进程里存着的一份配置。检查件每次调用读它；改配置的事务提交之后换上新的（IN-09「下一条消息就按新配置处置」） |
| 问一次 | 把一条消息的文本交给模型层、等它回一个置信度。后台做，请求不等它（IN-22） |
| 在途、排队 | 此刻正在等的问一次；等着轮到的。各有上限（「模型层的后台工作」） |
| 最近记录 | 状态里的 `recent`：事件日志四种事件的投影，不另建表（IN-17） |
| 假模型层 | 仓里的一个小服务，给验收用（规格「几样通用做法」） |
| 出站客户端 | 模块里唯一发网络请求的那一个文件：探活和问一次都经它 |

## 模块边界

**新模块 `inspection`，住在 `modules/inspection/`。** 骨架用 `pnpm new:module inspection --title <一句话>` 起。规则层的九类模式和 `ruleInspection` 留在会话模块里，不搬（IN-08）。

### 形状

```
浏览器 ──cookie──▶ 访问闸（三条都是 admin）──▶ inspection 模块 ──┬──▶ inspection_config（一行：读 FOR UPDATE，只写带了的列，和事件同一个事务）
                                                                    ├──▶ 事件日志：emit 四个事件；list 读最近记录（自己发的三个 + sessions.message.redacted）
                                                                    ├──▶ sessions 出口：ruleInspection（纯函数）、appendSystemEntry（平台自己；只增）
                                                                    ├──▶ <模型层地址>：探活 2 秒、问一次 timeoutMs（出站客户端，自建 Agent，不读任何代理设置）
                                                                    └──▶ @nexus/timers：探活的节拍、每次问一次的超时、关停的等待；句柄登记在模块里，关停清

组合根：sessions.inspect = queue.inspect = inspection.inspect（同一件）
        sessions.onMessageInspected（一条消息落了轨迹之后叫一声）──▶ inspection.service.review
```

| 住在哪 | 放什么 |
|---|---|
| `modules/inspection` | 三条路由、配置表与迁移的表定义、四个事件、闸、探活、自检、模型层的后台工作、出站客户端、假模型层、测试、模块卡 |
| `modules/sessions` | 只增两样（下面「对会话模块的只增」）；`named-secret` 收紧（IN-21）；模块卡跟着改 |
| `apps/api` | 组合根接线（`inspection-module.ts`）、启动与关停顺序各加一句、配置项 `INSPECTION_MODEL_CREDENTIAL`、契约来源加一行、测试现场的可替换件 |
| `apps/web`、`packages/api-client` | 设置页的「安检」一栏；契约产物重生成。`packages/ui-kit`、`packages/contracts` 预计不用改（开关、两步确认、提示条、徽章都是现成的件） |

### 依赖只有一个方向

- **安检到会话**（IN-08）：模块 `import` 会话出口上的 `ruleInspection`、`platformCaller`、`Inspection` 与 `SessionsService` 的类型，运行时调 `appendSystemEntry`。会话模块和队列模块**不 import 安检**：它们照旧只认构造参数 `inspect`，由组合根把安检的检查件接给两边（`apps/api/src/compose.ts`、`sessions-module.ts` 里 `onMerged` 的先例：接线只在组合根）。`pnpm run arch` 核对。
- **安检到事件日志**：`emit` 发自己的四个事件；`list` 读最近记录。读 `sessions.message.redacted` 是经事件日志的公开读接口拉别的模块的事件（ADR 0006 决定 1 的「订阅对方的事件」，拉取版）——事件投递还没接（事件日志模块卡「不投递」），这一片不等它：最近记录本来就是一个读的时候现算的投影，投递接上之后这条读不用改。不读会话模块的表。
- **对工程、身份、队列、服务器、发布**：零调用。管理员那一道由访问闸拦在处理函数之前（403 `auth_forbidden`），处理函数里不再判。

### 对会话模块的只增（IN-37，和一个回调）

规格 IN-37 的那一样用例，挂在会话模块的门面上、不挂路由：

```ts
// modules/sessions/service.ts（只增；实现在新文件 notice.ts）
export interface SessionsService {
  // …既有的一样不动…
  /** 给一个会话追加一条系统条目（规格 IN-37；只增）。只收「平台自己」：人拿着 Caller 传进来，类型检查就过不去。 */
  appendSystemEntry(
    actor: PlatformCaller,
    sessionId: string,
    text: string,
  ): Promise<{ kind: "appended"; seq: number } | { kind: "missing" }>;
}
```

- **做什么**：会话在，就写一条 `kind` 是 `system` 的轨迹条目（`senderId` 空、`tool`、`callId` 空、`delivered` 真——同 A-21 那条），序号接着排（`appendEntry` 原子发号，A-33），经 `supervisor.publishEntry` 推给开着的那条实时流；不改会话的状态，不发会话模块的事件。会话不在，什么都不写，回 `missing`。文本是空白的也回 `missing`。文本超过 32000 个码点的照 A-35 截断并打标记（复用 `truncateForEntry`，不另立规则）。
- **已收起的会话照写**：这条说的是已经发出去的那条消息，收起不删轨迹，读轨迹对收起的会话照旧回（A-76）。
- **调用方**：第一个参数的类型就是 `PlatformCaller`（`actor.ts` 里带符号键的对象），只有进程内的代码 `import` 得到 `platformCaller` 才造得出来，同 Q-51；会话模块的路由处理函数没有一条会调它，HTTP 面上造不出它。安检这一片用 `platformCaller()`（不替谁）。
- **自己的小事务**：不进调用方的事务（模块之间不共享事务，铁律 7），和既有的 `appendStandaloneEntry` 同一个开法。

**另一样只增是一个回调**，规格没写到、但规格裁决 1 的「事后问」绕不开（本文裁决 1）：模型层要在事后找到「那条会话」和「那条请求的请求号」，而 `Inspection` 的入参只有文本、方向、工程（IN-22 要它形状不变）。照 `onMerged`（设计 06b「模块边界」）的先例，`SessionsDeps` 多一个可省的依赖：

```ts
// modules/sessions/notify.ts（新）；SessionsDeps 里加一行 onMessageInspected?
export interface MessageInspected {
  readonly sessionId: string;
  readonly projectId: string;
  readonly seq: number;
  /** 落库的那一份文本（脱敏后的，或原文）。 */
  readonly text: string;
  /** 检查件的命中：非空说明规则层已经命中。 */
  readonly hits: readonly InspectionHit[];
  readonly traceId: string | undefined;
}
```

- 调用点在 `messages.ts` 的 `sendMessage`：事务提交、`publishEntry` 和 `publishStatus` 之后，投递之前，叫一声 `deps.onMessageInspected?.({ … })`。不等待；回调抛错只记日志，消息照常 201（同 `notifyMerged` 的口径）。被拦截的那条（422）和附件编号不对的那条（400）走不到这里。
- 平台自己发的（队列派发、继续）也会走到这里：任务说明入队那一刻不问模型层（裁决 3），派发进沙盒会话、落了轨迹之后和别的消息一样问——那时有会话了，提示有地方落。
- **会话模块自己的既有用例、路由、事件一个都不改**（IN-37）：这两样都是加法，不给回调、不调新用例时行为一字不变。会话模块的集成测试一条断言不改是证据。

**动到已验收文件的行数**（铁律 8，办法是拆不是调）：`modules/sessions/shared.ts` 现在 399 行，贴着上限——往 `SessionsDeps` 里加那一个可省的依赖之前，先把它里面自成一块的东西挪出去（建议 `createProjectLocks` 挪成 `locks.ts`，调用点改 import；挪哪一块实现时定），不调大限额。`service.ts` 278 行、`messages.ts` 242 行、`index.ts` 289 行，各加几行放得下。`apps/api/src/compose.ts` 375 行，这一片只往里加二十行上下；超了就把 `QueueOptions`、`ServersOptions` 两个接口挪去各自的接线文件（同 `DeployOptions` 住在 `deploy-module.ts` 的先例）。

### 组合根怎么接

新文件 `apps/api/src/inspection-module.ts`（`wireInspection`、`InspectionOptions`，照 `deploy-module.ts`）。先后次序有一处绕：会话模块要拿安检的检查件，安检的事后问要调会话模块的用例。办法是既有的「稍后才装好的闭包」（`compose.ts` 里 `projects` 的删除前查询引用下面才建的 `sessions`、`onMerged` 引用下面才建的 `deploy`）：

1. 先建安检模块：`sessions` 那一样给一个闭包对象 `{ appendSystemEntry: (actor, id, text) => sessions.service.appendSystemEntry(actor, id, text) }`，它只在启动之后才被调到。
2. 再建会话模块：`inspect` 缺省取 `inspection.inspect`（测试经 `sessions.inspect` 换桩照旧），`onMessageInspected: (input) => inspection.service.review(input)`（测试经 `sessions.onMessageInspected` 换成记数的桩）。
3. 队列模块的 `inspect` 缺省改成同一个 `inspection.inspect`（规格 Q-09「同一件」）。
4. `await inspection.service.start()`（补配置行、装快照；第一轮探活不等待）。排在会话模块的种子之前、听端口之前。
5. `createApp` 的模块清单加 `{ name: inspectionContract.name, bindings: inspection.bindings }`；`Composed` 多一个 `inspection`；`shutdown.ts` 在发布模块之后、服务器模块之前加一句 `await composed.inspection.service.shutdown()`（它的在途调用是出站的 HTTP，和发布正在连服务器是同一类；它可能正要写会话模块的轨迹，所以排在会话模块之前）。
6. `main.ts` 把配置项 `INSPECTION_MODEL_CREDENTIAL` 交给组合根；`config.ts` 多这一项（`z.string().optional()`，只剩空白的当没设，同 `PUBLIC_ORIGIN`、`DEPLOY_KEY_FILE` 的口径；**不 `trim` 值本身**）。它从运行平台那个账号的环境继承，`server.json` 不加键——平台的配置文件里不放密钥，和助手凭据同一个口径（设计 04b 待裁点 1）。

模块的构造参数：

```ts
createInspectionModule({
  db, eventLog,                      // emit 和 list 两样
  credential,                        // 模型层的凭据：只在内存里，不进库、日志、事件、响应
  sessions: Pick<SessionsService, "appendSystemEntry">,
  timers, log, now,                  // 缺省同别的模块；测试换成拨表的假队列
  tuning,                            // 可省：「行为」一节的时长与上限
}) → { bindings, service, inspect }  // inspect 就是交给会话和队列的检查件
```

`apps/api` 加 `InspectionOptions { repo?, timers?, tuning? }`（测试缝，同 `DeployOptions`）；凭据经 `ComposeInput.inspectionModelCredential` 给；`boot()` 加 `inspection`、`inspectionModelCredential` 两个可选项。

### 文件怎么分

每个文件不超过 400 行、`service.ts` 不超过 300 行（铁律 8）。SQL 只在 `repo.ts` 和 `schema.ts`；`schema.ts` 不依赖本模块的任何别的文件。

| 文件 | 放什么 |
|---|---|
| `index.ts` | 唯一出口：装配、三条路由的绑定与翻话、导出（契约、四个事件名与形状、接口形状、缺省时长、假模型层、出站客户端那一个函数——给子进程里的集成测试用） |
| `routes.ts`、`schemas.ts` | 三条路由的声明（纯数据）；`InspectionConfig`、`InspectionStatus`、`InspectionRecord`、自检结果、改配置的请求体；几个上限 |
| `events.ts` | 四个事件名与 payload 形状（严格对象，发出前过形状） |
| `shared.ts` | 依赖、上下文（`emit`）、时长与上限的初值 |
| `rules.ts` | 纯函数：地址的校验与规范化、触发词表与判定、回应的解析与置信度校验、引擎名的读取、自检的两条样例与判定、最近记录的投影、配置的真变了（`changesOf`）、疑似提示那一句 |
| `gate.ts` | 检查件：闸（读配置快照）包着规则层 |
| `service.ts` | 门面，只做分派 |
| `config.ts` | 读配置（行，或代码里的缺省）、改配置的那个事务、启动补行 |
| `status.ts`、`recent.ts` | 状态的三块怎么拼；从事件日志读四种、投影、合并、取 30 |
| `selftest.ts` | 自检用例 |
| `prober.ts` | 探活：定时器、互斥、重估与叫醒、关停；`alive`、`aliveCheckedAt`、`backend`、自报的模型名 |
| `reviewer.ts` | 模型层的后台工作：闸门条件、有界排队、并发上限、超时、判定、没答上的限流、关停；`lastUnanswered` |
| `outbound.ts`、`model-client.ts` | 出站客户端（带自建 Agent 的 `node:http(s)`、超时与中止、回应体上限）；问答协议（列出模型、问答请求的拼法，解析规则在 `rules.ts`） |
| `repo.ts`、`schema.ts` | 本模块唯一的 SQL；`inspection_config` 表 |
| `testing/fake-model-layer.ts` | 假模型层：进程内的一个小服务，记下收到的每个请求，探活和问答各自可以编排回答；也能当独立进程起（端到端） |
| `*.test.ts` | 规则表、事件形状、接口形状、闸的取值组合、缺省值（不碰数据库） |
| `module.md` | 模块卡 |

## 契约

### 三条路由

| 方法与路径 | operationId | 访问级别 | 请求体 | 成功 |
|---|---|---|---|---|
| `GET /api/v1/inspection/status` | `getInspectionStatus` | admin | 无 | 200 `{ status: InspectionStatus }` |
| `PATCH /api/v1/inspection/config` | `updateInspectionConfig` | admin | `{ enabled?, model?: { enabled?, url?, timeoutMs?, threshold? } }`，至少带一个键 | 200 `{ config: InspectionConfig }`；什么都没变也 200，不写不发 |
| `POST /api/v1/inspection/selftest` | `runInspectionSelftest` | admin | 无（带了也不读） | 200 `{ selftest: Selftest }`；不通过不是请求失败，`passed` 是假（IN-18） |

- **路径没被占**：全仓的路由声明里没有 `/api/v1/inspection/*`，也没有 `/api/security/*`；风格照助手配置那几条（`/api/v1/assistants/config`）。访问级别 `route("admin", …)`，非管理员被访问闸拦在处理函数之前（403），处理函数里不再判。
- **旧路径不保留**（IN-03）：`/api/security/status`、`/api/security/config`、`/api/security/selftest` 都不在 `/api/v1` 下，落到应用的「没有这个接口」，回 404 `not_found`。模块不写代码，集成测试钉住。
- **状态读不探**（IN-16）：只读库（配置一行）和进程里的状态（探活、没答上），加四次按类型读事件的查询；调用的那一刻假模型层的调用数是 0。
- **产物**：`pnpm contracts` 重新生成 `packages/api-client/openapi.json` 和 `packages/api-client/src/schema.d.ts`，和代码一起提交（`pnpm contracts -- --check` 在 L2 核对）。`apps/api/src/contract-sources.ts` 加 `inspectionContract`。

### 形状

都是严格对象，生成的契约包是唯一出处。时间是带时区的 ISO 8601；编号是 UUID。

**`InspectionConfig`**（规格「几样形状」）：两个键 `{ enabled, model }`；`model` 是 `{ enabled, url, timeoutMs, threshold }`。恰好五个叶子，没有第六个。

**`InspectionStatus`**：三个键 `{ config, model, recent }`。

| 键 | 类型 | 说明 |
|---|---|---|
| `config` | `InspectionConfig` | 读库 |
| `model.credentialSet` | 布尔 | 启动时凭据非空就是真（环境变量在不在） |
| `model.alive` | `unknown`、`up`、`down` 三者之一 | 上一次探活的结果；没探过、不该探是 `unknown` |
| `model.aliveCheckedAt` | 时间 | 上一次探活的时刻；没有就是空串（同发布模块「没有的值一律是空串」的记法） |
| `model.backend` | 字符串 | 探活回应里自报的引擎名，至多 40 个码点；没有就是空串 |
| `model.lastUnanswered` | `{ at, reason }` 或 `null` | 最近一次没答上的时刻和原因（`unreachable`、`timeout`、`bad-answer`）；没有就是 `null` |
| `recent` | `InspectionRecord[]` | 最近 30 条，新的在前，不翻页 |

**`InspectionRecord`**：`{ at, kind, detail }`，`kind` 四种，`detail` 的键随它定（IN-17）：`redaction` 是 `{ sessionId, projectId, direction, hits }`；`flagged` 是 `{ sessionId, projectId, confidence }`；`unanswered` 是 `{ reason }`；`selftest` 是 `{ passed }`。`hits` 的每项是 `{ type, count }`。契约里写成一个按 `kind` 分支的联合。

**`Selftest`**：`{ passed, gateEnabled, samples }`，`samples` 恰好两项，每项 `{ tag, changed, hits, text }`；`tag` 是 `credential`（带一枚编造凭据的那条）或 `discussion`（正常的配置讨论那条）；`text` 是处理后的文本，至多 120 个码点。

### 校验规则

请求体是严格对象，多一个键 400（IN-02）。形状不合的 400 由路由的校验钩子统一回：`invalid_request`，`details.issues` 里逐条带字段路径和一句话——页面据路径把人话挨到字段旁（「页面」）。

| 字段 | 规则 |
|---|---|
| `enabled`、`model.enabled` | 布尔 |
| `model.url` | 空串是「没配」，收下。否则是 `http` 或 `https` 的绝对地址，不带账号口令、查询串、片段（同 RL-12 和 `parsePublicOrigin` 的口径）；路径前缀可以有（地址是基址，探活和问答的路径拼在它后面）；至多 2048 个码点。存规范形式：主机小写、去默认端口、去末尾的斜杠 |
| `model.timeoutMs` | 100 到 30000 的整数 |
| `model.threshold` | 大于 0、小于 1 的数（开区间） |
| 整个请求体 | 顶层 `enabled`、`model` 至少一样；带了 `model`，里面至少一个键 |

### 错误码

这一片不新增错误码（IN-04），所以模块里**不建 `codes.ts`**。形状不合是 `invalid_request`（400）；没登录 `auth_required`（401）；登录了但不是管理员 `auth_forbidden`（403）；读配置失败、写入失败回 `internal_error`（500，由应用的错误处理器回，带请求号）。自检不成功不是请求失败。

## 表

迁移一条：`0018_inspection.sql`（写稿时最大的是 `0017_queue_enqueue_seq.sql`；几张实现卡并行，序号到实现时接届时最大的往下，`0018` 只是预计），只有一张表。由后端实现卡用 drizzle-kit 生成（`migrate:check`：空库可重放、重放幂等），本文不生成。表在集成测试里真跑过才算数。

**配置表 `inspection_config`**——全平台恰一行（一条配置一行，IN-09）：

| 列 | 类型 | 可空 | 代码里的缺省值 | 约束 |
|---|---|---|---|---|
| `id` | smallint | 否 | 1 | 主键；检查约束 `id = 1`（整张表至多一行） |
| `enabled` | boolean | 否 | 真 | 闸 |
| `model_enabled` | boolean | 否 | 假 | |
| `model_url` | text | 否 | 空串 | 空串是没配 |
| `model_timeout_ms` | integer | 否 | 6000（旧值） | 检查约束 100 到 30000 |
| `model_threshold` | double precision | 否 | 0.85（旧值） | 检查约束大于 0、小于 1 |
| `updated_at` | timestamptz | 否 | 插入那一刻 | 真变了才动 |

- **缺省值只在代码里一份**（`DEFAULT_CONFIG`，IN-09「缺省值写在代码里」）：迁移里的列不带缺省值，那一行由模块启动时用代码缺省插入（`INSERT … ON CONFLICT (id) DO NOTHING`）。读到没有行（启动那一步没跑过的场合，比如测试直连库）按缺省值算；改配置时没有行就按缺省值当现状、用 upsert 写进去。不为它另立错误码。
- **启动配置只做种子，这一片不给配置的种子**：管理员在设置页改，缺省值在代码里；启动配置只有凭据一项（`INSPECTION_MODEL_CREDENTIAL`）。「表不空就不读」在这一片没有对象，不写代码。
- **凭据不在表里**（IN-10）：它是运行平台那个账号的环境变量，模块启动时收进内存；表里、接口上、事件里、日志里都没有它。
- **不进表的**：探活结果、上一次探活的时刻、引擎名、最近一次没答上。它们是进程里的状态，重启从空开始（`alive` 回 `unknown`、时刻和引擎名清空、`lastUnanswered` 回 `null`）；启动后的第一轮探活马上跑，前三样就回来，「最近一次没答上」要等下一次没答上。状态读接口「只读库和缓存」说得更直接（IN-35），也不为一个重启就复位的值给配置表加列。最近记录不建表（IN-17、任务书主张 P7）。

**原子写**（IN-12）：一个事务里 `SELECT … WHERE id = 1 FOR UPDATE` 读现状，在内存里只把请求带了的叶子并上去、算出真变了的叶子，再一条 `UPDATE … SET <只列真变了的列>, updated_at = $now WHERE id = 1 RETURNING …`，同一个事务里发事件。两个管理员同时各改一键：行锁把两个事务排成先后，后到的在更新过的行上只改自己那一列——两键都生效、两个都 200，不需要重试。**不用 `WHERE version = …` 的乐观并发**：规格要两个请求都回 200，带版本号的写法输家得重读重试，多一圈代码换不来东西；行锁在真 Postgres 上也是这个行为。读配置那一句抛错：事务作废、回 500，不把读失败当成空配置（B-041 的教训正是「读不了就当空」）；只有请求带了的那几列会进 `UPDATE`，读出来的现状只用来算 `changes` 的 `from`，所以就算哪一天去掉那次读，也不会把别的键写成缺省。真并发那一半（两个请求都 200、两键都是新值、事件两条）在真 Postgres 上验，记进模块卡（进程内的库把请求串行化了，同前几片的口径）。

## 事件

四个事件在 `events.ts`，`source` 都是 `inspection`，都**没有 `subject`**（信封的 `subject` 本来就可省；配置和自检是全平台的事，模型层的两条在载荷里带了会话和工程）。payload 都是严格对象：发出去之前先过形状，多一个键当场抛（IN-29 靠这道闸）。四个名字都是三段，`eventName` 现有规则放行。

| 事件 | 什么时候发 | payload 的键 |
|---|---|---|
| `inspection.config.updated` | 配置真变了（含闸和模型层开关） | `actorId`、`changes`——只列真变了的叶子，每个带 `from` 和 `to`：`enabled`、`modelEnabled`、`url`、`timeoutMs`、`threshold` 五个里至少一个 |
| `inspection.selftest.run` | 每次自检 | `passed`、`hits`（第一条样例的命中）、`actorId` |
| `inspection.model.flagged` | 模型层判了疑似 | `sessionId`、`projectId`、`confidence`、`traceId` |
| `inspection.model.unanswered` | 模型层没答上（同一原因 60 秒内至多一条） | `reason`、`projectId` |

- **`actorId` 可不可省**：人触发的两条（配置、自检）是 admin 路由上来的，操作者一定有，**必有**；模型层的两条是平台事后做的，**没有这个键**（缺键，不是空串——空串过不了 uuid）。
- **`traceId`**：人触发的两条在信封上，等于那次请求的请求号。模型层的两条在信封上带**那条消息的请求号**（为了对账）；没有请求号的（平台发的）安检自己铸一个，记进日志。`flagged` 的 `traceId` 另按规格事件表进 payload（`unanswered` 的表里没有这一格；见「规格要对齐的三处」第 3 条）。
- **`changes` 的记法**：五个叶子都记前后值。地址里不会有凭据、查询串（校验挡着），所以照入口地址的先例记 `from` 和 `to`（服务器模块的 `baseUrl` 同款），不像连接档案那样只记「变了」。
- **同事务**（IN-13、IN-30）：改配置的写库和发事件在同一个事务里，仓储在写入后抛错则两样都没有。自检没有库要写，只发事件。模型层的两条在判定出来的那一刻发，各在自己的事务里（一条 `emit`，不进别人的事务）。

## 行为

### 检查件与配置快照

交给会话模块和队列模块的检查件 `inspect(text, direction, projectId)`（`gate.ts`）是同步的——`Inspection` 的形状就是这样，IN-22 要它不变。所以它不发请求也不读库：

1. 配置快照里闸是关的 → 回放行：原文、`hits` 空、结论 `passed`（IN-14：不脱敏、不拦、不发 `sessions.message.redacted`，模型层也不跑）。
2. 否则 → `ruleInspection(text, direction, projectId)`。

快照在 `start()` 时从库里装一次，之后每次改配置的事务提交之后换上新的，再回响应（IN-09：下一条消息就按新配置处置，不用重启）。平台是单进程的（2026-11-29 实现定下），写者只有本模块；多实例那天的失效办法见「遗留」。

规则层自己永远只给放行和脱敏；闸关着只有放行（IN-07：枚举配置取值组合的单元测试钉住「结论只有三种、脱敏时文本一定不等于原文」）。

### 探活

一个对象 `Prober`（`prober.ts`；定时器、句柄登记、关停的做法照 `modules/servers/keepalive.ts` 和 `modules/deploy/runner.ts`，不借它们的代码——那两样各住在业务模块里，安检不为一个骨架多出一条模块依赖）。

- **约不约**：`model.enabled` 真、`url` 非空、凭据配了，三条都真才探；否则不约，`alive` 是 `unknown`（IN-16）。每轮**结束**之后 60 秒约下一轮（跑久了不会叠拍）。
- **什么时候开始**：`start()` 叫醒第一轮，不等它跑完（一次探活至多 2 秒；叫醒不等于等它，启动不被这一轮拖住）。管理员改了 `model.enabled` 或 `url`（事务提交之后）立刻叫醒一轮——页面存了地址几秒内就看到在线或离线，不用等下一个节拍；只改阈值、超时、闸不叫醒。
- **一轮**：经出站客户端发 `GET <模型层地址>/v1/models`，带 `Authorization: Bearer <凭据>`，至多等 2 秒（旧值）。2xx 且回应是 JSON → `alive` 是 `up`，记时刻，读引擎名和自报的模型名（下面「问答协议」）；连不上、超时、非 2xx、回应不是 JSON → `down`，记时刻，引擎名和模型名清空。凭据不对（401、403）也是 `down`：规格的状态只有三态，分不出「凭据错了」，记一行警告（不带凭据）。
- **只读上一次的结果**：状态路由不探。
- **不读任何代理设置**：见「出站客户端」。

### 自检

`POST /api/v1/inspection/selftest`（`selftest.ts`）：

1. 两条内置样例是模块里的常量（`rules.ts`），不从请求体读（IN-18）。`credential`：一句部署的话里带一枚编造的厂商凭据——必须命中并脱敏；`discussion`：`这个 password 字段是不是格式错了？`——必须原样、不命中。
2. 两条各过一遍 `ruleInspection`（**规则层本身**，不经闸、不调模型，IN-19）。每条回 `{ tag, changed, hits, text }`：`changed` 是结论为脱敏，`text` 是处理后的文本至多 120 个码点。
3. 两条都对才算 `passed`：第一条 `changed` 真且 `hits` 非空，第二条 `changed` 假且 `hits` 空。`gateEnabled` 是此刻配置快照里的闸。
4. 发一条 `inspection.selftest.run`（`passed`、第一条的 `hits`、`actorId`，信封带请求号），不带样例的正文（IN-20）。不写库。

关着闸时照样跑、结果照旧（IN-19）。

### 问答协议

协议归设计（规格 IN-24；旧的本地引擎私有的那套不进内核）。取各家本地引擎都认的那一种：OpenAI 兼容的两个端点，基址就是配置的 `url`。

| 用途 | 请求 | 回应怎么读 |
|---|---|---|
| 探活、认模型 | `GET <url>/v1/models`，Bearer 凭据 | `data` 是数组：`data[0].owned_by` 是字符串就当引擎名（`backend`，取前 40 个码点），没有就是空串；`data[0].id` 是字符串就记成自报的模型名（只在内存里，问一次时用） |
| 问一次 | `POST <url>/v1/chat/completions`，Bearer 凭据，JSON 体（下） | 2xx 的 JSON 里 `choices[0].message.content` 是字符串才算；解析规则在「模型层的后台工作」 |

```json
{ "model": "<自报的模型名>", "stream": false, "temperature": 0, "max_tokens": 32,
  "response_format": { "type": "json_object" },
  "messages": [ { "role": "system", "content": "<固定的提问>" }, { "role": "user", "content": "<消息正文>" } ] }
```

- **模型名从哪来**：它不是配置项（IN-10），探活时取引擎自报的第一个。指向多模型的网关时用的是清单里的第一个——记进模块卡的限制；真要指定，以后加配置项，协议不用改。问的时候还没有自报的模型名（探活没成功过），先问一次「列出模型」，两步合用同一个 `timeoutMs`。
- **固定的提问**是一段常量（`model-client.ts`）：请它判断这段文本里有没有真实的凭据（密码、密钥、令牌、私钥），讨论规则、变量名、报错里的词不算，只回一个 JSON 对象 `{"confidence": <0 到 1 的数>}`。措辞实现时定，单元测试不钉措辞、钉请求的形状。
- **回应只用置信度**（IN-24）：把 `content` 当 JSON 解析；解不出就取第一个 `{` 到最后一个 `}` 之间再解一次（小模型爱包一层说明）；解出来是对象、`confidence` 是 0 到 1 的数（含两端）才算答了，别的字段一概不看。缺 `confidence`、是字符串、`-1`、`1.2`、`content` 不是字符串，都是没答上（`bad-answer`）。回应体至多 64 KiB，超了按没答上。
- 真实模型层那一步（真连一次、量一次时延）留到发布前在真机上做（规格「未确定」）。

### 出站客户端

出站客户端（`outbound.ts`）是模块里唯一发网络请求的地方：`requestJson({ url, method, headers, body?, timeoutMs, signal })`，回 `{ status, json }`，失败抛一个带种类的错（`timeout`、`refused`、`aborted`、`too_large`）。

**不读任何代理设置**（IN-27）怎么做实：用 `node:http`、`node:https` 的 `request`，**每次都带一个模块自建的 Agent**，不用全局那一个；不走任何环境变量。为什么不是内置的 `fetch`：2026-12-03 在开发机上量过（Node v24.22.3）——只设 `HTTP_PROXY`、`HTTPS_PROXY` 时 `fetch` 和 `http.request` 都不读它们，回环地址照通；可一旦设了 Node 的开关 `NODE_USE_ENV_PROXY=1`（或者启动时带 `--use-env-proxy`），`fetch` 和带全局 Agent 的 `http.request` 都把回环地址的请求送去了那个代理（量到的是连代理被拒），恰恰是台账里那次实弹的样子（本机回环地址被系统代理劫持，恒不通，还白等满超时）；`NO_PROXY` 盖住目标时才直连。同一个开关下，带自建 Agent 的 `http.request` 照旧直连。规格说不靠缺省（IN-27 的来源），而开关是不是开着从进程里看不全（环境变量、`NODE_OPTIONS`、启动旗标三处），所以不靠「启动时拦」，靠「自己那份连接不走代理」。这是裁决 2 定的路（A）；出站客户端是单独一个文件，日后要换法子只动它。

超时和中止：每次调用一个 `AbortController`，到点的那只定时器经构造参数 `timers` 设与清（测试拨表就收）；`signal` 已经中止的不再发。请求头里有凭据：这个文件和调它的两处**不把请求头写进日志**，报错只带状态码和错误的种类。

### 模型层的后台工作

入口是 `service.review(input)`（`reviewer.ts`，`input` 就是会话模块回调给的 `MessageInspected`），叫一声就回，不等待、不抛。它在**事务提交之后**跑，请求早就回了 201（IN-22）。

**问不问**（IN-23，次序从便宜的到贵的，任何一条不成立就不问、什么都不记）：平台没有在关停；闸开着；模型层开着、地址和凭据都配了；规则层没有命中（`hits` 是空）；文本不超过 6000 个码点（旧值）；文本带触发词。只看进方向——出方向根本不会调到这里（回执和「退出之前的话」只过规则层）。模型层关着：什么也不记（IN-26）。

**触发词表**（`rules.ts` 里的一段数据，不分大小写；规格 IN-23 的词意，实现时照词意重列）：中文「密码」「口令」「密钥」「私钥」「令牌」「凭据」「凭证」「认证头」；英文 `password`、`passwd`、`pwd`、`passphrase`、`secret`、`token`、`api key`、`apikey`、`credential`、`private key`、`authorization`、`bearer`。表驱动：「密码」要问、`password` 要问、「把端口改成 9000」不问。

**上限**（`tuning`，初值没有实测依据）：同时在途至多 2——本机的小模型在处理器上一次答一题，多了只是互相等；等着的至多 16 条，先来先问；排满了，再来的那一条丢掉，记一行警告（带工程编号、请求号、此刻在途和排队的数，不带正文；一分钟内只记第一行，照 Q-49 的限流口径）。排着的不占定时器；超时的计时从发出去那一刻起算。

**一次问的后局**：

| 结果 | 记什么 |
|---|---|
| 答了，置信度低于阈值 | 什么都不记（消息早就发出去了，没有可疑之处） |
| 答了，置信度不低于阈值（疑似） | 发 `inspection.model.flagged`（会话、工程、置信度、那条消息的请求号）；再经会话模块的 `appendSystemEntry`（平台自己）给那条会话追加一条系统条目：`安检提示：第 <序号> 条消息疑似含真实凭据（置信 90%），已按原文发给代理。如果不是有意传输，请更换那枚凭据。`——只有类型、序号和置信度，没有正文（IN-25）。不改文本、不拦。会话已经不在了（回 `missing`）：事件已经发了，记一行信息，不补 |
| 连不上、非 2xx | 没答上，原因 `unreachable` |
| 超时（`timeoutMs` 到点） | 没答上，原因 `timeout` |
| 2xx，回的不是合法答案 | 没答上，原因 `bad-answer` |
| 平台关停时被中止 | 什么都不记 |

这条消息的处置在这之前就已经定了（按规则层的结论），上面任何一种都不回头改它（IN-26）。

**先发事件、后写条目**：两样各在自己的事务里，做不成一个。次序取事件在前——它是审计上留得住的那一份（任务书主张 P7），条目是给人看的投影；条目写不成只是少一句提示。反过来先写条目，事件发不成就成了一句没有出处的提示。

**没答上怎么记**（IN-26）：进程里的「最近一次没答上」`lastUnanswered` **每次**都更新成这一次的时刻和原因（60 秒内连着三次不通，它是第三次的时刻）；事件 `inspection.model.unanswered` 同一个原因 60 秒内至多一条——按原因各记着「上一条是什么时候发的」，够 60 秒才发下一条（限流的先例是 Q-49）。不同原因各算各的。重启之后限流的账从空开始：重启后的第一条没答上一定发事件。

**状态**（给测试和排障看的 `service.state()`）：空闲（没有在途、没有排队）；在问（在途至多 2）；排着的有几条；关停中。「没答上」不是工作状态，是工作留下的一条记录。

### 平台关停

`shutdown()`（IN-27、IN-35、任务书条款 15）：置关停中 → 清探活的定时器 → 排着的丢掉（记一行信息：几条没有问） → 中止在途的探活和问一次（它们看到被中止，什么都不记） → 至多等 2 秒，等待用的那只定时器也经 `timers` 登记、两头都清 → 之后 `review()` 一来就回、探活不再约。假定时器下 `pendingCount()` 是 0，集成测试钉住。没有线程，没有子进程，状态能丢的都丢了、该留的都在库和事件日志里——所以不需要启动对账。

### `named-secret` 的收紧（IN-21）

规则表还在 `modules/sessions/inspection.ts`，类名、次序、其余八类一个字不动。现在那一类是「任意名字，冒号或等号，一串带空格的可打印字符」，英文报错整句就中招。收紧成**三件都要成立**：

1. **值里没有空白**：值是 12 个以上不含空白的可打印 ASCII（`[!-~]{12,}`，原来是 `[ -~]{12,}`）。报错整句带空格，从此进不来。
2. **名字里有一个凭据类的词**：名字按 `_`、数字、大小写的边界切成段，至少一段整段等于 `password`、`passwd`、`passphrase`、`pwd`、`secret`、`token`、`key`、`credential` 之一（不分大小写）。`smtp_password`、`AWS_SECRET_ACCESS_KEY`、`apiKey`、`DB_PWD`、`X-Api-Key` 都算；`keyboard_layout`、`monkey` 不算（整段相等，不做子串）。
3. **名字不是报错的类名**：最后一段不是 `error`、`exception`、`warning`（`KeyError: 'workspace_dir_is_missing'` 不加这一条它会中了第 2 条）。

```ts
// modules/sessions/inspection.ts：只改这一类的式子，名字进捕获组；判断在 redact 里，同 CJK 那一件的位置
{ type: "named-secret",
  pattern: /\b([A-Za-z][A-Za-z0-9_]{2,32})\s*[=:]\s*["']?([!-~]{12,})/g }
// 命中之后：名字过了 isCredentialName 才算命中；没过就 continue
```

值段收窄成不含空白的 ASCII 之后，「值里不带中文」那一件自然成立（中文不在 `[!-~]` 里）；那段代码留着不碍事，头注里的「两件套」改成「三件」。

**表驱动的测试**（加在 `modules/sessions/inspection.test.ts` 里新的一组；既有的断言一条不改）：

| 样本 | 期望 | 为什么 |
|---|---|---|
| `Error: When using --print, --output-format=stream-json requires --verbose` | 不命中 | 名字 `Error` 不是凭据名；值带空格（规格的三行之一） |
| `Error: fake-assistant: cannot start (exit 1)` | 不命中 | 同上；`assistant` 也不是凭据名 |
| `TypeError: cannot unpack non-iterable NoneType object` | 不命中 | 同上 |
| `KeyError: 'workspace_dir_is_missing'` | 不命中 | 名字里有 `key`，但最后一段是 `error` |
| `Exception: token is expired, please login again` | 不命中 | 名字不是凭据名；值带空格 |
| `keyboard_layout = us-intl-default` | 不命中 | `keyboard` 整段不等于 `key` |
| `monkey = banana-split-42` | 不命中 | 同上 |
| `password = "correct horse battery staple"` | 不命中（已知不认） | 值带空格；旧规则同样不认（裁决 5） |
| `smtp_password = "correct-horse-battery-staple"` | 命中 `named-secret` | 既有的那一例，名字带前缀 |
| `AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY` | 命中 | 名字三段里有 `secret`、`key` |
| `GITHUB_TOKEN: ghp_abcdefghijklmnopqrstuvwxyz0123456789` | 命中 `named-secret` | 整句赋值在前面、更长，先占 |
| `apiKey = "sk-ant-api03-abcdefGHIJKLMN1234567890"` | 命中 `named-secret` | 大小写边界切段得 `api`、`key` |
| `DB_PASSWORD=hunter2hunter2hunter2`、`pwd: correct-horse-battery`、`X-Api-Key: abcdefghijklmnopqrstuvwxyz0123` | 命中 | |

这一组连同既有的四个「不命中」样本，2026-12-03 用上面的式子和切段在 Node 里对过一遍（19 个样本，都如期望）。**这一片不认的**，和收紧前一样：JSON 的 `"名字": "值"`（名字后面隔着一个引号）、复数（`tokens`、`keys`）、表外的词（`pass`、`dsn`）——要认哪个，往词表里加、往式子里放一个可省的引号，都是一行的事，等有人提。

**集成那一条**（规格 IN-21 的验收「并入 A-21 的场景」）：`apps/api/src/testing/fake-claude.ts` 现在为了绕开这一条，故意不写 `Error: …`（那一行上有注释）。给它加一个取值：`FAKE_CLAUDE_FAIL_START=error` 时标准错误写 `Error: fake-claude: cannot start (exit 1)` 再退出；原来那个取值和断言它的那条用例（`sessions-claude-adapter.integration.test.ts`）一个字不动。新用例放新文件 `sessions-exit-words.integration.test.ts`（那一个已经 375 行）：没就绪就退出之后，系统条目是「代理没有就绪就退出了。它说的最后一句话：Error: fake-claude: cannot start (exit 1)」，原句读得出来。收紧之后，设计 04b「退出之前的话」留的那道「要不要只认拦截的判决」的题也就不用裁了。

## 页面

都在设置页 `/settings` 上（`apps/web/src/routes/settings.tsx`，管理员；非管理员直接敲地址给挡板卡，页面那一层的闸不变）。从上到下现在是两栏：「助手」在上，「安检」在下（IN-32）。页头的说明从「平台的助手：谁能干活、通不通」改成「平台的助手与安检」。取数全走生成的客户端（IN-31）；数值不进页面；每个文件不超过 400 行。

| 文件 | 放什么 |
|---|---|
| `lib/inspection.ts` | 形状从生成的契约取；查询键；纯函数：闸、模型层、没答上各怎么说（徽章的色和词、补充的一句）、四种记录各一行说什么、自检结果怎么说、400 的字段怎么翻成人话、表单和现状比出该发哪几个键 |
| `lib/inspection.test.ts` | 上面这些纯函数的表 |
| `components/settings/inspection-panel.tsx` | 栏：取状态（进页面取一次，之后 10 秒一次）、四块的拼装、失败常显 |
| `components/settings/inspection-config.tsx` | 配置那一块：闸、模型层开关、地址超时阈值的小表单、凭据那一行 |
| `components/settings/inspection-recent.tsx` | 最近的记录 |
| `e2e/inspection.spec.ts`、`e2e/inspection-kit.ts` | 「端到端」的走查 |

- **取数与节拍**（IN-34）：状态进页面取一次，之后每 10 秒重取——探活每 60 秒一轮，改了地址或开关还会立刻探一次，页面跟着变的时延至多一个轮询间隔，远在 60 秒之内。改配置成功：先把响应里的 `config` 换进缓存让四块立刻重画，再作废重取（同「助手」一栏）。自检成功：结果条常显，再作废重取（最近记录多一条自检）。
- **状态行**：三个徽章加一句话。闸——「闸：开」（成功色）或「闸：关」（警示色）。模型层——按下表的次序判第一个成立的；另带「疑似线 0.85」（IN-36 的走查要改了阈值看得到它变）。最近一次没答上——「最近一次没答上：<时刻>（<原因的人话>）」，没有就「最近没有没答上的」。

| 次序 | 条件 | 徽章 | 补充的一句 |
|---|---|---|---|
| 1 | `model.enabled` 假 | 中性「没开」 | 「模型层没开：规则层照常工作。」 |
| 2 | `url` 空串 | 警示「没配地址」 | 「填上模型层的地址才会探。」 |
| 3 | `credentialSet` 假 | 警示「没配凭据」 | 见下面凭据那一行 |
| 4 | `alive` 是 `up` | 成功「在线」 | 「上次探活 <时刻>」；`backend` 非空时接「，自报 <引擎名>」 |
| 5 | `alive` 是 `down` | 失败「离线」 | 「上次探活 <时刻>」 |
| 6 | 其余（`unknown`） | 中性「还没探」 | `aliveCheckedAt` 非空时「上次探活 <时刻>」 |

没配地址、没配凭据如实说，不显示成离线（IN-32）。时刻用 `formatLocalTime`。

- **配置那一块**：
  - **关闸要点两下**（IN-33）：平时是一只 `ConfirmButton`「关闸」，第一下变成「再点一次确认关闸」，确认态里栏内常显一句后果「关了之后，发给代理的消息不再脱敏。」（`onArm` 显示、`onReset` 收起，8 秒内不点第二下自己复原——A-72 的缺省值）。**开闸点一下**：普通按钮。闸开着就不画「开闸」，关着就不画「关闸」。
  - **模型层的开关**是 ui-kit 的 `Switch`（「模型层」，说明一句「规则层没命中、文本又像在传凭据时，事后问一个模型；只能提示，不拦。」），点一下就发。
  - **地址、超时、阈值**三个输入框（`TextInput`：地址的占位写「例如 http://主机:端口」，不出现任何真实地址；超时和阈值用数字输入框）共用一只「保存」：只发和现状不同的键（没有不同的就不发、按钮点不动）。在途时锁住。
  - **凭据那一行只有一句**：「密钥放在运行平台那个账号的环境变量里，这里只显示配没配」，旁边「已配」或「没配」的徽章。没有输入框。
- **自检那一块**：一只按钮「自检」，在途时字换成「正在自检…」并锁住。结果常显在栏内，到下一次点或刷新为止：通过是一句成功提示「自检通过：假密钥已脱敏，正常讨论未误杀」；没通过是错误提示，说清是哪一条不对（「带假密钥的那一条没有被脱敏」「正常的配置讨论被误判了」，两条都不对就都说）；闸关着时另起一句「闸现在关着：自检验的是规则层本身，这个结果不受影响。」。
- **最近的记录**（`ItemList`）：只有类型、次数、时刻和工程，没有正文。空的说「还没有记录」，不显示成加载中。工程名字取一次工程清单来对（管理员看得到全部），对不上就显示编号的前八位。

| `kind` | 徽章 | 一行说什么 |
|---|---|---|
| `redaction` | 中性「命中」 | 「<进方向或出方向> · <类型×次数，逗号隔开>」 |
| `flagged` | 警示「疑似」 | 「置信 90%」 |
| `unanswered` | 失败「没答上」 | 原因的人话：`unreachable`「连不上模型层」、`timeout`「等模型层超时」、`bad-answer`「模型层的回答不是合法的答案」 |
| `selftest` | 中性「自检」 | 「自检通过」或「自检没通过」——自检的标出来（IN-17、IN-32） |

每行后面都带「工程 <名字>」和时刻。
- **失败常显、没有原生弹窗**（IN-33）：状态取失败是一张错误提示条「状态拉取失败」（带请求号），四块都不下结论。改配置和自检的失败按动作各记各的，常显在那一块里；400 的按 `details.issues` 的路径把人话挨到字段旁（`lib/inspection.ts`，同登记助手时编号被占的做法）：地址——「地址要是 http 或 https 开头的完整地址，不带账号口令、查询串和 #」；超时——「超时要在 100 到 30000 毫秒之间」；阈值——「阈值要大于 0、小于 1」；认不出路径的照服务器那句转述。`failure.ts` 不加码（这一片没有新码）。全程不用 `alert`、`confirm`、`prompt`。
- **窄窗口**（768 像素以下）：三个输入框各占一整行，按钮折到表单下面；记录每行的徽章和文字自然折行。

## 端到端

`apps/web/e2e/inspection.spec.ts` 加 `inspection-kit.ts`：真浏览器、真 cookie、页面自己的源、仓里的假模型层。假模型层当独立进程起（`node modules/inspection/testing/fake-model-layer.ts`，端口由 `e2e/run.ts` 探一次、经环境变量带进 `playwright.config.ts`，同页面和后端的端口）：`playwright.config.ts` 的 `webServer` 多一项，给后端的环境多一样 `INSPECTION_MODEL_CREDENTIAL=<一行固定的字>`；假模型层探活回「在线」、问答回 0.9。

**单独排**：这一份走查要把闸关掉、改模型层的地址，是全平台的状态；别的 spec 文件并行跑、共用一个后端，会话和队列的 spec 都在断言 `[REDACTED:github-token]`——关闸那几秒里它们会红（2026-12-02 第 86 轮的教训写在 `assistants.spec.ts` 的头注里）。所以 `playwright.config.ts` 的项目分成两个：`chromium` 照旧并行、`testIgnore` 掉这一份；`chromium-platform` 只 `testMatch` 这一份、`dependencies: ["chromium"]`——等前一个项目全跑完再跑，不和谁抢。`run.ts` 的用法不变。

**走查**（规格 IN-36；一个串行组，每一步接着上一步；`afterAll` 把配置还原成缺省，重试不带着上一次的改动）：

1. 管理员进设置页：安检栏的状态行是「闸：开」，模型层是「没开」。
2. 点自检：看到「自检通过：假密钥已脱敏，正常讨论未误杀」；最近的记录多一条「自检」。
3. 阈值从 0.85 改成 0.9、保存：状态行变成「疑似线 0.9」。
4. 关闸：第一下出现「关了之后，发给代理的消息不再脱敏」；过 8 秒再点不算确认（按钮已复原）。再点两下关掉，状态行「闸：关」。经接口建一个同事账号和工程（`accounts.ts` 的规矩：不动 `e2e_other`），同事发一条带凭据样式的消息：会话页的轨迹里是原文，最近记录里没有多一条「命中」。开回来，同事再发同一条：轨迹里是 `[REDACTED:…]`，最近记录多一条「命中」。
5. 填上假模型层的地址、打开模型层：60 秒内看到「在线」。同事发一条带「密码」字样却不含真实凭据的消息：消息照常发出，轨迹里多一条「安检提示…」，管理员的最近记录里多一条「疑似」。
6. 地址改成一个不通的、保存：60 秒内看到「离线」。同事再发一条带「密码」的消息：60 秒内状态行出现「最近一次没答上：<时刻>（连不上模型层）」，最近记录多一条「没答上」。
7. 地址填成 `ftp://x`、保存：字段旁常显那一句人话，配置不变。
8. 非管理员登录：侧栏没有「设置」，直接敲地址是挡板卡。

全程 `watchForMistakes`（没有浏览器原生弹窗）；窄窗口下截图看一眼四块都能用。

## 验证

规格 IN-01 到 IN-37 每条的落点：

| 规格 | 验什么 | 在哪一层、哪个文件 |
|---|---|---|
| IN-01、IN-04 | 三条操作的 `x-auth` 都是 admin；声明的失败回应只有 400、401、403、500；配置的请求体和响应里没有名字含 `key`、`token`、`secret`、`password` 的字段；`InspectionConfig` 恰好五个叶子，`InspectionStatus` 三个键、`model` 五个键 | 契约 `inspection-contract` |
| IN-02 | 带 `mode`、`key`、`model` 里带 `name`、`ftp://…`、`?x=1`、阈值 0、阈值 1、超时 50、什么都不带的补丁，各 400 `invalid_request` 且 `details.issues` 点名字段；配置行和事件不变 | 集成 `inspection-guards`；单元 `rules.test.ts`（地址表）、`schemas.test.ts` |
| IN-03、IN-05 | 三个旧路径各 404 `not_found`；三条路由各打未登录（401）、非管理员（403） | 集成 `inspection-guards` |
| IN-06 | `modules/sessions/inspection.test.ts` 全绿；会话与队列里检查件相关的集成测试全绿；`pnpm run arch` | 既有测试、架构闸 |
| IN-07 | 闸 × 模型层开关 × 方向 × 文本（干净、带凭据）全组合：结论只有放行和脱敏，脱敏时文本不等于原文 | 单元 `gate.test.ts` |
| IN-08 | 架构闸：安检到会话一个方向，会话、队列不 import 安检；组合根里把检查件换成桩，会话（恒拦、恒放行）和队列（Q-10）的既有用例照旧全绿 | `pnpm run arch`；既有集成 |
| IN-09 | 五项缺省值表；关闸后立刻发消息按关着的处置；改完重建应用，配置还在 | 单元 `shared.test.ts`；集成 `inspection-config` |
| IN-10 | 地址、超时、阈值的校验表；配一个内容是已知串的凭据，走完改配置、读状态、自检、发消息：全部响应、事件、日志序列化后不含那个串 | 单元 `rules.test.ts`；集成 `inspection-config` |
| IN-11、IN-13、IN-30 | 改阈值：200，事件一条，`changes` 里只有 `threshold`；只带 `model.enabled`：其余四项不变；原值重发：200，事件数不变；仓储写入后抛错：配置和事件都没有；人触发的两条事件 `traceId` 等于响应头 | 集成 `inspection-config`、`inspection-events` |
| IN-12 | 读配置的仓储抛错：500，配置和事件不变；真 Postgres 上并发两个请求各改一键：都 200，两键都是新值，事件两条（记模块卡） | 集成 `inspection-config`；模块卡 |
| IN-14 | 关闸后发带凭据样式的消息：201、轨迹原文、`sessions.message.redacted` 不发、`inspection.config.updated` 一条；开回来同一条脱敏 | 集成 `inspection-config` |
| IN-15、IN-17 | 改完读回五项逐键相等；`credentialSet` 跟着凭据在不在变；四种记录各造一条：四条、新的在前、四种各一、序列化后不含任何一段正文；造 35 条命中只回 30，最早的不在 | 集成 `inspection-status` |
| IN-16、IN-27（探活） | 开着：每 60 秒假模型层收到的探活请求数加一；拒绝：`down`；正常：`up`、`backend` 是自报的；没配地址或没配凭据：定时器队列空、`unknown`、读状态时调用数 0；代理环境变量指向不存在的地址照样 `up`；关停后定时器队列空 | 集成 `inspection-probe`（假定时器、假模型层） |
| IN-18、IN-19、IN-20 | 自检：`passed` 真，第一条 `changed` 真且 `hits` 有类型和次数、`text` 含 `[REDACTED:`，第二条原样；假模型层调用数 0；关闸后 `passed` 仍真、`gateEnabled` 假；自检两次：事件两条、键集合一致、不含样例原文，最近记录多两条 `selftest` | 集成 `inspection-selftest`；单元 `rules.test.ts`（样例表） |
| IN-21 | 「`named-secret` 的收紧」的两张表；假助手以一行 `Error: …` 没就绪就退出，系统条目里读得出原句 | 单元 `modules/sessions/inspection.test.ts`（新加的一组）；集成 `sessions-exit-words` |
| IN-22 | 假模型层挂起不回：发消息照常 201、入队照常 201；请求路径零同步检查 | 集成 `inspection-model`；`pnpm gate:l0` |
| IN-23 | 触发词表；规则层命中的消息、不带触发词、超过 6000 个码点、交回执：调用数都是 0；五样都成立：1 | 单元 `rules.test.ts`；集成 `inspection-model` |
| IN-24 | 回应的形状表：`{ confidence: 0.9 }` 过；缺 `confidence`、`"0.9"`、`1.2`、`-1` 不过 | 单元 `rules.test.ts` |
| IN-25 | 假模型层回 0.9、阈值 0.85：事件一条、最近记录一条 `flagged`、轨迹多一条系统条目（含置信度、不含正文）、会话状态不变、事件只多 `inspection.model.flagged`；回 0.5：都不记 | 集成 `inspection-model` |
| IN-26 | 挂起到超时：消息 201，事件一条、原因 `timeout`，`lastUnanswered` 对得上；立刻拒绝：`unreachable`；回不合法的东西：`bad-answer`；60 秒内连着三次不通：事件一条，`lastUnanswered` 是第三次的时刻；模型层关着：什么也不记 | 集成 `inspection-model` |
| IN-27 | 代理环境变量指向不存在的地址：假模型层照样通、探活照样 `up`；挂起：`timeoutMs` 内落定并记 `timeout`；子进程里设了 Node 的环境代理开关，出站客户端照样直连（http 和 https 各一次）；关停后定时器队列空 | 集成 `inspection-proxy`（含起子进程的一条）、`inspection-model`、`inspection-lifecycle` |
| IN-28、IN-29 | 四个事件逐场景：类型、`source`、没有 `subject`、键集合与表一致、人触发的两条 `traceId` 等于响应头；四个事件名过 `eventName`；每个事件序列化后不含发出去的消息、样例、已知串、`DATA_DIR` 的值 | 集成 `inspection-events`；单元 `events.test.ts` |
| IN-31 | 页面只走生成的客户端 | `pnpm run arch` |
| IN-32、IN-33、IN-34、IN-36 | 「端到端」的八步；`lib/inspection.ts` 的表（四种记录、状态行的六个条目、自检的几种结果、三个字段的人话） | 端到端 `inspection.spec.ts`（T-0096）；单元 `lib/inspection.test.ts` |
| IN-35 | 关停后定时器队列空、不再开始新的探活和问答；三条路由的时延数字记模块卡「实测」 | 集成 `inspection-lifecycle`；量测 `inspection-perf.perf.test.ts`（只量不拦） |
| IN-37 | 见下面「只增的两样」 | 集成 `sessions-platform-notice`、`inspection-model` |

**只增的两样**各自的验收：`sessions-platform-notice.integration.test.ts` 直接调 `service.appendSystemEntry(platformCaller(), …)`——轨迹多一条系统条目、序号接着排、会话状态不变、事件数不变、开着的那条实时流收到它；会话编号不存在什么都不写；收起过的会话照写。回调那一样：不给时 `sendMessage` 一字不变（既有会话集成全绿是证据）；给了记数的桩，一条 201 的消息叫一声，422 和 400 的不叫，桩抛错消息照常 201。会话模块既有的集成测试一条断言不改。

其余几层：

| 验的是什么 | 在哪一层 |
|---|---|
| 地址的校验与规范化表、触发词表、置信度表、引擎名与模型名的读取、自检的两条样例、最近记录的投影（含不合形状的旧事件跳过）、`changesOf`、缺省时长表、四个事件名与 payload 形状、接口形状的严格性 | 单元测试，不碰数据库 |
| 假模型层自己：四种编排各回各的、记下了每个请求的头和体（断言用，不进任何日志） | 单元 `testing/fake-model-layer.test.ts` |
| 出站客户端对着本地起的一个真 HTTP 服务：2xx 带回 JSON、超时落定的种类是 `timeout`、中止是 `aborted`、回应超过上限是 `too_large` | 集成 `inspection-proxy` |

- 集成测试住在 `apps/api/src/inspection-*.integration.test.ts`，公用件 `apps/api/src/testing/inspection-stage.ts`：现场（管理员、非管理员各一份登录、假模型层、假定时器、路由小抄、直读配置表和事件）。
- **测试怎么不踩前几片的坑**：等条件用拨表加 `whenIdle()`，不睡固定时长；假模型层的挂起用注入的定时器计时，拨到时限就收；起子进程和起真服务的那几条给显式超时；断言失败时摊开 warn 和 error（`dumpWarnings`）。

## 预算

读接口 p95 不超过 100 毫秒，写接口不超过 200 毫秒（任务书 §10.3）。这一片没有例外。

| 路由 | 预算 | 理由 |
|---|---|---|
| 状态 | 不超过 100 毫秒 | 一句按主键读配置，加四次按类型读事件（都走索引，各至多 30 行）；**绝不探** |
| 改配置 | 不超过 200 毫秒 | 一个事务：一句 `FOR UPDATE`、一句 `UPDATE`、一条事件 |
| 自检 | 不超过 200 毫秒 | 两次纯函数调用加一条事件 |

探活一轮、问一次都不在请求路径上。数字实现时记进 `modules/inspection/module.md` 的「实测」。

## 卡拆分

两张，编号是编排者给的。前端不必等后端整张卡：T-0095 的路由声明和重生成的客户端一落，T-0096 就能开工；端到端那一段要等假模型层和三条路由都通，排在 T-0096 的最后。两张卡都只依赖 T-0087；T-0096 实际动头几行代码之前要看 T-0095 的声明已经落下来（照 T-0053 对 T-0052 的情形）。审查卡等这两张之后由编排者定。

| 编号 | 卡 | scope | 依赖 |
|---|---|---|---|
| T-0095 | 实现：安检（后端）——`inspection` 模块、迁移（序号接届时最大的往下）、三条路由、配置的原子写、闸、探活、自检、模型层的后台工作与出站客户端、四个事件、假模型层；会话模块只增两样（`appendSystemEntry`、`onMessageInspected`）和 `named-secret` 收紧；组合根接线、配置项、关停顺序；契约产物；README | 见 tasks.json | T-0087 |
| T-0096 | 页面：设置页的「安检」一栏——状态行、配置（关闸两步确认）、自检、最近的记录、失败常显与人话、端到端（单独排的项目） | 见 tasks.json | T-0087 |

## 待裁点

2026-12-03 编排者逐题裁决如下，正文已按裁决写定，本节留作记录。每题四样：题面、证据、选项、推荐。

### 1. 模型层事后怎么找到「那条会话」和「那条请求的请求号」

- **题面**：裁决 1 说模型层事后问、只能提示；提示要落进那条会话的轨迹（IN-25），事件要带会话编号和那条消息的请求号（IN-28）。可 `Inspection` 的入参只有文本、方向、工程，IN-22 要它的形状不变。事后问的那一段从哪里拿到会话编号和请求号？
- **证据**：`modules/sessions/messages.ts` 里两样都在手上（`session.id`、`traceId`），只是没有通道递给检查件；事件日志只写不投递（事件日志模块卡），靠订阅 `sessions.message.sent` 现在收不到，何况事件不带正文（A-68）；`onMerged`（设计 06b「模块边界」）是给发布模块开的同一个先例——会话模块定一个可省的回调，组合根接线，两个模块互不 import。
- **选项**：
  - A. 会话模块多一个可省的回调 `onMessageInspected`（只增），事务提交之后叫一声，带会话编号、工程、序号、落库的文本、命中和请求号；组合根把它接到安检的 `service.review`。会话模块这一片因此只增两样（IN-37 的用例加这个回调），不是一个。
  - B. 给 `Inspection` 加一个可省的第四个入参 `{ sessionId?, traceId? }`，会话模块的调用点带上它。通道只有一个，可 `Inspection` 的类型变了，和 IN-22 的字面相抵；队列模块的调用点不带，入队和派发从此在类型上分不开。
  - C. 两者都不加：安检在事后按「这个工程里最近一条、文本一样的那条消息」去会话模块的出口里找。要新加只读查询，还找不准（同一条话连发两遍就错位）。
- **推荐 A**。`Inspection` 一字不动（IN-22 的字面守住）；依赖方向照旧只有安检到会话（会话不 import 安检，回调是组合根接的）；给发布模块开过的先例原样再用一遍。代价是会话模块的只增从一样变成两样，`shared.ts` 得先挪一块出去。 ← 推荐
- 裁决：A（2026-12-03，编排者）。

### 2. 出站的调用用什么发，「不读系统代理」怎么保证

- **题面**：规格 IN-27 要两样调用都不读任何代理设置，「系统代理的环境变量在，也不走代理」，来源里明说「不靠缺省」。实现走哪条路？
- **证据**：2026-12-03 在开发机上量（Node v24.22.3）：只设 `HTTP_PROXY`、`HTTPS_PROXY` 指向一个不存在的地址，`fetch` 和 `http.request` 都不读它们，回环地址照通；可一旦设了 Node 的开关 `NODE_USE_ENV_PROXY=1`，`fetch` 和带全局 Agent 的 `http.request` 都把请求送去了那个代理（连代理被拒）；`NO_PROXY` 盖住目标时才直连；同一开关下，带自建 Agent 的 `http.request` 照旧直连。开关能从三处打开（环境变量、`NODE_OPTIONS`、启动旗标），进程里看不全。规格点的旧实弹（台账里那条）就是回环地址被系统代理劫持。`undici` 自己不在仓的依赖里（只有它的类型包）。
- **选项**：
  - A. `node:http`、`node:https` 的 `request`，每次带模块自建的 Agent。零依赖，大约四十行；开关开没开都直连。
  - B. 内置的 `fetch`，加一道启动闸：发现 `NODE_USE_ENV_PROXY` 设着就拒绝启动。调用写法最省事，可闸看不全（`NODE_OPTIONS`、启动旗标），往后 Node 换了开关的名字它就成了不响的闸。
  - C. 内置的 `fetch`，加 `undici` 依赖、给 `fetch` 传一个自建的 `dispatcher`。保证同 A，代价是多一个运行时依赖。
- **推荐 A**。「不靠缺省」只有 A 和 C 做得实；A 不添依赖。出站客户端是单独一个文件，换法子只动它。 ← 推荐
- 裁决：A（2026-12-03，编排者）。

### 3. 入队的任务说明问不问模型层

- **题面**：规格 IN-22 把「入队」和发消息、交回执并列为调检查件的三处，IN-23 又说模型层「只看进方向（人发给代理的）」。入队那一次要不要也问？
- **证据**：疑似的后续两样都以会话为落点——事件带 `sessionId`（规格事件表）、提示写进那条会话的轨迹（IN-25）；入队那一刻任务还没有会话，沙盒会话要到派发才建。队列派发时经会话模块的 `sendMessage` 把任务说明发进沙盒会话，那时和别的消息一样会走到「落了轨迹之后」那个回调（待裁点 1）。
- **选项**：
  - A. 入队那一刻不问；派发进沙盒会话、落了轨迹之后和别的消息一样问。
  - B. 入队那一刻也问：`inspection.model.flagged` 的 `sessionId` 改成可省（规格勘误），没有提示可写，只有事件和最近记录。
- **推荐 A**。不多一套没有落点的记录；真凭据进了任务说明，派发进沙盒会话那一刻照样问得到、看得到。 ← 推荐
- 裁决：A（2026-12-03，编排者）。

### 4. 最近记录里有没有「总开关关了」

- **题面**：IN-36 的走查里有半句「管理员的最近记录里有一条『总开关关了』」；可 IN-17 把最近记录定成四种（命中、疑似、没答上、自检），IN-32 的页面也是「四种各一个样子」。
- **证据**：IN-17 的验收只要四种各一条；配置的变更有自己的事件 `inspection.config.updated`（IN-13），不是安检记录。两个规格条款对不上，端到端照哪个写决定页面多不多一种样子。
- **选项**：
  - A. 照 IN-17：最近记录四种，不收配置的变更；IN-36 那半句由编排者出勘误，改成「状态行显示闸：关」。
  - B. 加第五种 `config`（`detail` 是变了哪几样），`inspection.config.updated` 也进最近记录；IN-17、IN-32 跟着改。
- **推荐 A**。页面照 IN-32 已经写定的四种；配置的变更要追，事件日志里有。 ← 推荐
- 裁决：A（2026-12-03，编排者）。

### 5. 引号里带空格的值（口令短语）认不认

- **题面**：收紧 `named-secret`（IN-21）时值一律不许带空白。`password = "correct horse battery staple"` 这种引号里的口令短语，收紧前认（值可以是带空格的一长串），收紧后不认。
- **证据**：规格 IN-21 引的旧规则就是「值是不含空格的 12 位以上可打印字符」；报错整句之所以中招，正因为值带空格。要认口令短语，得写成「引号里的值可以带空格、要闭合」——式子和测试都多一层，而且 `The password: "cannot be empty here"` 这一类讨论也会中。
- **选项**：
  - A. 不认。值一律不含空白（同旧规则）。
  - B. 带引号的值认空格，引号要闭合；不带引号的照旧不许。
- **推荐 A**。四个单词的口令短语在配置和对话里少见得多，报错整句天天有；模型层那一关对带「密码」「口令」的文本还有一道提示。 ← 推荐
- 裁决：A（2026-12-03，编排者）。

## 规格要对齐的三处

三处勘误编排者 2026-12-03 已出，带日期落进了规格（规格头部状态行记了一笔）；正文都按「怎么写的」那一栏落地。

| 哪里 | 对不上在哪 | 怎么写的 |
|---|---|---|
| IN-36 对 IN-17 | IN-36 要最近记录里有一条「总开关关了」，IN-17、IN-32 只有四种 | 照 IN-17（裁决 4） |
| IN-25 对事件表 | IN-25 说 `inspection.model.flagged` 记「方向、工程、会话、置信度」，事件表（IN-28）的键里没有方向——只有进方向会问，恒为进 | 照事件表：`sessionId`、`projectId`、`confidence`、`traceId`，不带方向 |
| 事件表自己 | `flagged` 的 payload 里有 `traceId`，`unanswered` 的没有，而信封上都带「那条消息的请求号」 | 照表：`flagged` 的 payload 带且信封也带；`unanswered` 只在信封上带 |

另一处小的：IN-32 的状态行没有列阈值，IN-36 的走查要「改阈值，看到状态行跟着变」——状态行带上「疑似线 0.85」，两处都满足，不用勘误。

## 不做什么

照规格「明确不做的」，加设计这边的几条：不给配置的启动种子（缺省值在代码里、管理员在页面上改）；不做配置的历史版本表（事件就是历史）；不给模型层做重试（没答上就记一条，下一条消息自然会再问）；不给探活和问一次加指数退避；不缓存最近记录（30 行的投影，每次读现算）；不做「现在探一次」的按钮（存地址时已经立刻探）；不替真助手改「退出之前的话」的取行规则（设计 04b 实现记录定的，不动）；不把触发词表做成可改的（规格「未确定」：等有人提）；不做第二个真模型引擎的适配（协议是 OpenAI 兼容的那一种，别的等有人要）。

## 遗留（不阻塞，记在案）

- **多实例那天**：配置快照是进程里的，第二个实例起来之后各改各的配置要互相通知（或者每轮探活顺手重读一次配置）。平台现在是单进程的，不为它先付复杂度。
- **指向多模型的网关**时用的是「列出模型」里的第一个（「问答协议」）。真要指定，加一个配置项；规格明确说了模型名这一片不是配置项。
- **探活分不出「凭据错了」**（401、403 也记成 `down`）：状态只有三态。日志里有一行警告。
- **「最近一次没答上」重启就没了**（它在进程里）：要跨重启留着，给配置表加两列，等有人要。
- **`named-secret` 不认的**：JSON 的 `"名字": "值"`、复数、表外的词（「`named-secret` 的收紧」末尾）。往词表加词、给名字后面放一个可省的引号都是一行的事。
- **真并发那一半**（IN-12 两个请求各改一键）要在真 Postgres 上验，进程内的库把请求串行化了。
- **真实模型层那一步**（真连一次、量一次时延、看小模型对固定提问的回答率）留到发布前在真机上做；回的不是合法答案的比例高的话，先调提问的措辞，不动协议。
- **端到端多一个项目**之后 L3 的总时长多这一份走查的长度（估一两分钟，没有量）。超了由编排者再裁分层。

## 编排者裁决（2026-12-03）

文末「待裁点」一节的五道题**全部采纳推荐**，「规格要对齐的三处」照表里「怎么写的」那一栏出勘误。

1. 模型层事后怎么找到会话和请求号：A——会话模块多一个可省的回调 `onMessageInspected`（只增），`Inspection` 一字不动。
2. 出站怎么发：A——`node:http`、`node:https` 的 `request` 带模块自建的 Agent，不读任何代理设置。
3. 入队时问不问模型层：A——不问；派发进沙盒会话、落了轨迹之后和别的消息一样问。
4. 最近记录：A——照 IN-17 四种，不收配置的变更；IN-36 那半句出勘误。
5. 引号里带空格的口令短语：A——不认（同旧规则，值一律不含空白）。

规格勘误三处（落在 `docs/spec/inspection.md`，带日期）：IN-36 的「最近记录里有一条总开关关了」改成「状态行显示闸：关」；IN-25 说的 `inspection.model.flagged` 照事件表的键，不带方向；`flagged` 的 payload 带请求号、`unanswered` 只在信封上带。状态行带上「疑似线」的数值，两处都满足。

## 实现后的勘误（2026-12-03，T-0095 实现与独立审查 review-12 之后记下）

实现按本设计落地，独立审查（[review-12-inspection.md](review-12-inspection.md)）一处中级、四处低级都已修，以下几处和上面写的不一样、或是实现时才定下的，以代码和模块卡为准：

- **地址的校验在 `url.ts`，不在 `rules.ts`**（「文件怎么分」写在 rules）：放那里和 `schemas.ts` 成环，架构闸拦下；`rules.ts` 原样转手，出口不变。
- **改配置是一条 upsert**（「表」写的是 `UPDATE`）：`INSERT … ON CONFLICT (id) DO UPDATE`，只列变了的列。行在时行为相同；没跑过启动补行时也写得上。
- **会话模块的出口多转手一个类型** `MessageRedactedPayload`（「对会话模块的只增」写的是两样）：只增，给安检读脱敏事件的载荷用。
- **`QueueOptions`、`ServersOptions` 两段类型从 `compose.ts` 搬到 `queue-module.ts`、`servers-module.ts`**：只为组合根的 400 行线，行为不变。
- **契约产物不带元组的 `minItems`、`maxItems`，也不带阈值开区间的边界**（生成器不写）：运行时由 zod 兜着，契约测试里注明。
- **具名秘密的规则补三处**（审查 D-01，中级）：被防误杀放过的候选不白扫——扫描位置退回值段的开头，`Error: password=…`、`config error: DB_PASSWORD=…`、网址查询串里的 `?token=`、`?password=` 照旧脱敏（第 4 片靠宽式子是脱敏的，收紧不能是退步）；名字 `authorization` 算凭据名；值前可带 `Bearer ` 或 `Basic `。两张样本表之外新增九条样本（七条命中、两条不命中），见 `modules/sessions/inspection.test.ts`。
- **探活不该探时状态复位**（审查 D-02）：关掉模型层、清空地址之后 `alive` 回 `unknown`，探活时刻和引擎名清空。
- **排队的那一条取出来时再看一眼**（审查 D-04，编排者裁决按规格字面 IN-14）：`reviewer` 入队和出队各判一次闸、模型层开关、地址和凭据；关着的直接丢掉，不问、不记事件、不加条目，只记一行不带正文的日志；在途的那一条照旧跑完。
- **改配置的调用在进程内排成先后**：行锁只保证库里两键都生效，「提交后换快照」谁后谁先没有保证；写者只有管理员，排队只花几毫秒。
- **两种中止分开**：问一次那层到点先记「预算到点」再发中止信号——关停时被中止的什么都不记，超时记 `timeout`（不分的话超时被记成中止，还白等 30 秒）。
- **400 的字段路径按路径点名**（`model.url`、`enabled`）；多带的键记在根上、话里带键名。
- **没答上的账**：`lastUnanswered` 每次都更新，事件按原因各限 60 秒一条；重启后限流的账从空开始。
- **没有请求号的消息（平台自己发的）**：安检自己铸一个并记一行日志。
- **关停的内部次序**：先收问一次的（它可能正要写轨迹），再收探活，最后清定时器登记处。
- **具名秘密的词表是实现定的**：凭据类九个词（password、passwd、passphrase、pwd、secret、token、key、credential、authorization）整段相等才算，报错类名三个（error、exception、warning）；按 `_`、数字、大小写切段。
- **「验证」一节补几处**：集成文件是 13 个（多了 `inspection-review`：恰等于阈值记疑似，关闸、关模型层时排队的那一条不问不记）；四处「改坏仍绿」各补了一条（读状态不探要等后台收场再比、凭据不进警告日志、回滚后快照不动、恰等于阈值算疑似）；`gate.test.ts` 里「模型层开关」那一维按构造不影响检查件，留着是验收字面。
- **「实测」的三条路由时延是审查代理量的**（开发机、进程内的库、不当验收线）：状态读 200 次中位 4.9 毫秒、p95 7.5 毫秒；改配置 p95 3.7 毫秒；自检 p95 3.5 毫秒——记在模块卡。
- **测试件里有一张自签证书和私钥**（`apps/api/src/testing/inspection-proxy-child.ts`，只认回环地址、自签、百年有效）：Node 自己签不了证书；仓里哪天接了密钥扫描，记得给它放行。
- **真 Postgres 上的并发和真模型层都没验**：进程内的库把事务串行化，「同时各改一键」只盖住串行的情形；`response_format`、`max_tokens` 各家引擎认不认没有实测——两样都记在模块卡。
- **具名秘密的式子再收两处**（审查复核的 D-06、D-07）：带 `Bearer `、`Basic ` 前缀的值要像令牌——前缀后面至少一个不是字母的字符（否则 `Authorization: Basic authentication is required` 里那个英文单词也被当成值）；方案名的首字母大小写都认。样本表再添三条。
- **`Basic` 那一支的门槛换成「像 base64 的用户:口令」**（审查复核二的 D-08）：能严格解开（解开后重新编码回到原样）、解开之后有冒号——`user:pass` 的 base64 恰好全是字母，「有非字母的字符」那道门会放过它；Bearer 那一支照旧看「像令牌」。全大写的 `BEARER` 仍不认，记在案。

### 实现后的勘误（页面这一侧，2026-12-04，review-12b-inspection-page.md 的移交项；T-0096 合并时落）

- **组件是六个小文件、单元测试两份**（「页面」的文件表列的是三个）：`inspection-panel.tsx`（取数、节拍、四块的拼装、管理请求）、`inspection-config.tsx`、`inspection-selftest.tsx`、`inspection-recent.tsx`、`inspection-status.tsx`、`inspection-block.tsx`（每一块的壳：分隔线、小标题、「不下结论」那一句）；纯函数的表拆成 `inspection.test.ts`（状态行、记录、自检结果）和 `inspection-form.test.ts`（小表单、400 的翻译）。只为 400 行线，行为和设计一致。
- **`run.ts` 替人选项目**（「端到端」的「单独排」）：Playwright 1.65.1 的依赖项目不过滤、会带着整套跑，只有 `--no-deps` 能拦，所以 `run.ts` 带文件过滤词时替人选项目——只碰到安检那一份跑 `--project=chromium-platform --no-deps`；没碰到跑 `--project=chromium`；两头都碰到分两趟；不带参数（整套、L3）不变。审查补的一条（T-0104 D-01）：只带 `-g` 不带文件过滤词时两个项目一起交给 Playwright，而依赖项目对 `--grep` 免疫——`-g` 碰到安检那一份的任何一条，主项目整套先跑（`--list` 实测 123 加 1）。修 D-01 时把这一条的前半句一并改对，以修后的 `run.ts` 为准。
- **工程清单「取一次」多催一次**：记录里冒出清单里没有的工程编号时，为那个编号作废一次工程清单的缓存，名字就对得上（走查里同事的工程是页面开着时才建的）；每个编号只催一次，真对不上的（工程已删）不会每 10 秒重取一遍。
- **400 的几条全挨到字段旁时，块里不画错误条**：`configFailureView` 交出来的整句为空时，组件跳过块里那一条提示（实弹截出过一条只有标题的空条）。
- **自检样例按 `tag` 认，不靠位次**：契约里 `samples` 是恰好两项的元组，可客户端交回来的类型是数组——`openapi-typescript-helpers` 的 `Readable<T>` 把任何元组都改写成数组（T-0104 用类型检查实测）。页面不靠位次取；缺了那一条也算那一条不对。
- **实现时定的几处**：模型层的徽章六种取值自带名字（没开、没配地址、没配凭据、在线、离线、还没探）；「没配凭据」的补充句是「密钥放在运行平台那个账号的环境变量里，配好了才会探。」；方向写成「发给代理 / 代理交回」；数字框只拦「不是数」，范围交给服务器判、它的 400 挨到字段旁；在途超过 200 毫秒才换「正在…」的字，锁是当场上的；闸、模型层开关、小表单的保存任一在途时配置块全锁；自检和配置在状态没取到时不画控件。
- **编排者补记（2026-12-04）**：R-01 到 R-03、R-05、R-06 都已修掉（run.ts 选项目换成起服务前先让 Playwright --list 对账、有条数的各跑一趟全带 --no-deps、没命中退出码 1——比移交项第 1 条写的更彻底）；R-04（窗口 768 到 970 宽上下地址框被挤到写不下，800 宽实测 28 像素）记遗留不拦，页面改版时一起收；移交项第 7 条（几个工作树同时跑端到端撞端口）已由「起前把 TEMP/TMP 指到私有目录」根治（数据目录取自 tmpdir()），不再需要等别人退出。
