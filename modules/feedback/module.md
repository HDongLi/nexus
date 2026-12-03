# 模块卡：意见池（feedback）

| 项 | 内容 |
|---|---|
| 名字 | `@nexus/feedback` |
| 一句话 | 意见池：提交、点赞、追加留言、分拣的四个动作、接受进队列、任务收场的写回 |
| 2026-12-03 | 随第 8 片前半（T-0093）建立。以 [规格](../../docs/spec/feedback.md) 44 条为准，落在哪见 [设计 11](../../docs/changes/2026-11-26-dev-face/design-11-feedback.md)。表是 `0018_feedback`，十条路由、八个事件、三张表 |
| 2026-12-03 | 随 T-0093 的审查修复（独立审查的 D-01 到 D-04、D-06，观察 a、b 由编排者定）：分拣侧五条路由的 `liked` 回调用者自己赞没赞（`list` 多收一个调用者）；追加留言一次请求只查一次限频、什么都没写的把那一格还回去；六个文字字段带空字符回 400（`textProblem`）；没有意见指着的任务当场取消、启动对账兜底（新文件 `orphans.ts`，对队列多用两样：一个只读、一个取消；表、路由、事件、契约都不变）；日志里的写库错不带参数（装在应用的日志器上：`apps/api/src/http/log-serializers.ts`，全平台的 `log.error({ err })` 一处管到） |
| 2026-12-03 | 随 T-0103（独立审查复核二的观察三）：改意见的事务「提交成了、回执丢了」（真库上连接恰好在提交之后、回话之前断掉）不算没成——catch 里先重读一眼意见，已是已进队列且指着这条任务就不取消、照 200 往下走；真回滚了才照旧取消再抛。用例用包一层的库句柄来造（`testing/feedback-stubs.ts` 的 `dbThatLosesReceiptOnce`） |

## 职责

管「用户对工程提意见、平台的人分拣、做完给答复」这一整段：按工程提交问题、想法、咨询；点赞；提交人追加留言（追问中、完结、已驳回的回到待分拣）；每人自己的意见和处理时间线；管理员看意见池、做四个动作（接受进队列、驳回、追问、内部备注）；接受时在队列里入一条任务，任务收场后把结果写回意见（完结，或回到待分拣）。

状态机是一张纯数据的表（`state.ts`）：五个状态、三种人（分拣人就是管理员、提交人、平台）、十二行转移，表外一律拒绝；路由和用例共用这一份。限频记在进程内存里：同一账号 60 秒内的第二条提交或留言回 429，提交和留言共用一个窗口。

对工程模块零 import：看不看得见、工程短名两样由组合根接进来（`canSeeProject`、`slugOf`）。对队列模块只 import 出口的类型（入队用例、只读的事实查询，和清没有意见指着的任务用的两样），实例由组合根给；队列不 import 意见，收场的回调由组合根接——两个方向都不成环。和身份模块零运行时调用（提交人、分拣人只记账号编号）。写库和发事件同一个事务。环境变量零新增。

不管：工程本身和谁看得见（工程规格 G-32）；任务进队列之后的排队、派发、合入、收场（队列规格）；用户那一侧的页面（生产面的提案，这里只留四条 user 路由）；分拣页（T-0094）；跨面同步；自动分拣；事件投递；多实例共享的限频。

## 公开接口

- `createFeedbackModule(deps)` → `{ bindings, service }`：交给应用挂载的东西。`deps`：`db`、`eventLog`、`canSeeProject`、`slugOf`、`queue`（队列出口上的 `enqueueInternal`、`taskFactsOf`、`queuedOfSource`、`cancelQueued` 四样的 `Pick`）、`log`、`now`、可选的 `repo`、`likesRepo`、`rateWindowMs`（测试换桩）。
- 用例（`service.`）：

  | 用例 | 做什么 |
  |---|---|
  | `create(caller, { projectId, type, text }, traceId?)` | 提交：看不看得见 → 正文（去首尾空白后 1 到 2000 个码点）→ 限频 → 一个事务。回 `ok`、`not_found`、`invalid`、`rate_limited` |
  | `listMine(caller)` | 我的意见：只回自己的，新的在前，时间线里没有内部备注 |
  | `setLike(caller, id, liked)` | 点赞设成真或假：赞表和赞数同一个事务里改；重放结果不变；不发事件、不改更新时间 |
  | `reply(caller, id, text, traceId?)` | 追加留言：是本人 → 正文 → 状态 → 限频（一次请求只查一次；到头来什么都没写的把那一格还回去）。追问中、完结、已驳回回到待分拣（重开，任务编号和合并提交都清）；已进队列回 `item_queued` |
  | `list(caller, filter)` / `counts()` | 意见池（三个筛选，时间线全有，`liked` 是调用者自己赞没赞，`counts` 数的是全池）、计数（待分拣、追问中）。只读库，不问队列 |
  | `accept(caller, id, text?, traceId?)` | 接受进队列：先入队（`enqueueInternal`，来源 `feedback`、判重键 `feedback:<编号>`、优先级 normal、触发人是管理员）→ 后改意见 → 写完看一眼。改意见那一步没成（写库抛错回 500、输给了别人回 409），刚入的那条任务当场取消。回 `ok`（带任务编号和检查件的命中）、`not_found`（意见不在，或工程已删除——句子不同）、`not_pending`、`invalid`、`blocked`、`internal_error` |
  | `reject` / `question(caller, id, text, traceId?)` | 驳回、追问：只对待分拣的；理由、问题必给；置状态、插一条答复、发事件 |
  | `note(caller, id, text, traceId?)` | 内部备注：任何状态；只插一条 `internal`，不改状态、不改更新时间 |
  | `onTaskSettled(facts)` | 任务收场的处置（唯一的入口，三个来路共用）：完成置完结、记合并提交、通知；失败或已取消回到待分拣、清任务编号、通知。只认意见此刻指着这条任务的、已进队列的（核对现状再写，幂等） |
  | `reconcileAtBoot()` | 启动对账，两步：每条已进队列且指着任务的意见问一次事实（已收场的补上，在途的不动，找不到的回到待分拣，`cause: missing`）；然后把没有意见指着的排队任务取消掉（原因「对账：没有意见指着这条任务」；在途的不动，人重试过的不动）。回补上了几条意见 |

- 路由（声明在 `routes.ts`，纯数据）：

  | 方法与路径 | 访问级别 | 作用 |
  |---|---|---|
  | `POST /api/v1/feedback` | user | 提交：201 `{ item }` |
  | `GET /api/v1/feedback/mine` | user | 我的意见：200 `{ items }` |
  | `PUT /api/v1/feedback/{feedbackId}/like` | user | 点赞：200 `{ likeCount, liked }` |
  | `POST /api/v1/feedback/{feedbackId}/replies` | user | 追加留言：201 `{ item }`；已进队列 409 `feedback_item_queued` |
  | `GET /api/v1/feedback` | admin | 意见池：200 `{ items, counts }`，查询串 `projectId`?、`status`?、`type`? |
  | `GET /api/v1/feedback/counts` | admin | 计数：200 `{ pending, questioned }` |
  | `POST /api/v1/feedback/{feedbackId}/accept` | admin | 接受进队列：200 `{ item, task: { id }, inspection? }`；体可省 |
  | `POST /api/v1/feedback/{feedbackId}/reject` | admin | 驳回：200 `{ item }` |
  | `POST /api/v1/feedback/{feedbackId}/question` | admin | 追问：200 `{ item }` |
  | `POST /api/v1/feedback/{feedbackId}/note` | admin | 内部备注：200 `{ item }` |

- 失败码四个（`codes.ts`）：`feedback_not_pending`、`feedback_item_queued`（409）、`feedback_rate_limited`（429，`details.retryAfterSeconds`）、`feedback_text_blocked`（422，`details.hits`）。找不到和看不见是已有的 `not_found`，形状不合是 `invalid_request`（用例回的带 `details.field`）。旧的七条路径不在 `/api/v1/` 下，不写代码，访问闸本来就回 404。

- 出口另导出：`toFeedback` / `toPublicFeedback`（两套接口形状的翻法）、`createFeedbackService`、`createFeedbackRepo`、`createFeedbackLikesRepo`、`feedbackContract`、`feedbackErrorCodes`、八个事件常量与 `payloadSchemas`、状态机的 `decide` 与 `TRANSITIONS`、`MESSAGES`（三句 404）、判重键的写法与读法 `dedupeKeyOf` / `itemIdOfDedupeKey`、各类型。另给集成测试直调的 `createFeedbackContext` / `resolveFeedbackDeps`（验发事件之前那道形状闸本身；产品代码只经 `createFeedbackModule` 走）。

## 事件

都走事件日志，`source` 是 `feedback`，`subject` 是意见编号。由人触发的六个带 `actorId`（操作者）和该请求的 `traceId`（等于响应头的请求号）；平台写的两个（`completed`、`returned`）两样都不带——不是空串，是不出现这个键。发事件和写库在同一个事务里；发出去之前先过 `events.ts` 里的形状（严格对象），多一个键当场抛——没有一个事件带正文一类的字段，订阅事件的规则引擎拿不到意见的正文（规格 FB-33、FB-36）。

| 事件 | 什么时候发 | payload |
|---|---|---|
| `feedback.item.created` | 提交 | `itemId`、`projectId`、`type`、`actorId` |
| `feedback.item.accepted` | 接受进队列 | `itemId`、`projectId`、`taskId`、`actorId` |
| `feedback.item.rejected` | 驳回 | `itemId`、`projectId`、`actorId` |
| `feedback.item.questioned` | 追问 | `itemId`、`projectId`、`actorId` |
| `feedback.item.replied` | 提交人追加留言（重开和不重开的都发） | `itemId`、`projectId`、`reopened`、`actorId` |
| `feedback.item.completed` | 任务完成，意见置完结（平台写） | `itemId`、`projectId`、`taskId`、`mergeCommit`（空串或四十位小写十六进制） |
| `feedback.item.returned` | 任务失败或已取消，意见回到待分拣；对账时找不到任务也是它（平台写） | `itemId`、`projectId`、`taskId`、`cause`（`failed`、`canceled`、`missing`） |
| `feedback.item.noted` | 内部备注 | `itemId`、`actorId` |

点赞不发事件；状态没变的写不发事件（待分拣下的留言发的是 `replied`，那是时间线变了）。订阅：无（事件投递接上之后另议）。

## 拥有的表

| 表 | 存什么 |
|---|---|
| `feedback_items` | 意见行：工程编号、提交人、类型、正文、状态、此刻指着的任务、完结那次合入的提交、赞数、创建与更新时间。**不建指向工程表的外键**（意见比工程活得久，题 7），也不建指向账号表的外键 |
| `feedback_posts` | 时间线：属于哪条、库发的序号 `seq`、四种 `kind`、作者（平台写的通知是空）、正文、时刻。`item_id` 引用意见表，级联（同一模块内的从属关系） |
| `feedback_likes` | 点赞：`(item_id, user_id)` 联合主键——一个人在一条意见上至多一个。`user_id` 不建外键（账号删了赞留着） |

约束与索引：检查约束——`type` 三值、`status` 五值、`merge_commit` 要么空要么四十位小写十六进制、`like_count` 不小于 0、`kind` 四值；索引——`(created_by_id, created_at desc, id desc)` 给「我的意见」，`(created_at desc, id desc)` 给意见池，`(status)` 给计数、按状态筛、对账，`(item_id, seq)` 给时间线。

迁移：`apps/api/drizzle/0018_feedback.sql`（drizzle-kit 生成，`--name feedback`，`migrate:check` 过）。

## 文件

| 文件 | 放什么 |
|---|---|
| `index.ts` | 唯一出口：装配、十条路由的绑定、结果翻成 HTTP、记录翻成接口形状、导出 |
| `routes.ts` | 十条路由的声明，纯数据 |
| `schemas.ts` | `Feedback`、`Post` 的两套形状（用户侧没有 `internal`）、五个请求体、查询串、枚举、上限常量、码点的数法、用例里的文本规矩（长度、空字符）、判重键的写法与读法 |
| `codes.ts`、`events.ts` | 四个失败码；八个事件与 payload 形状（严格对象，发出前过形状） |
| `state.ts` | 状态机：十二行转移表、「谁能做」、表外一律拒（纯函数，单元测试表驱动） |
| `rate-limit.ts` | 进程内的限频（账号 → 上一次落库的时刻），窗口和时钟都是构造进来的；到头来什么都没写的可以收回（`giveBack`） |
| `sentences.ts` | 平台写的几句句子（接受的答复、完成的通知、没做成的通知） |
| `shared.ts` | 依赖与上下文的形状（`emit`、限频）、`Caller`、用例的几种回话、三句 404、初值 |
| `service.ts` | 门面，只做分派 |
| `items.ts` | 提交、我的意见、意见池清单、计数、一批意见各自的时间线 |
| `likes.ts`、`replies.ts` | 点赞的两个方向；追加留言与重开 |
| `triage.ts` | 接受进队列（入队、改意见、写完看一眼；输给了别人就取消刚入的那条任务）、驳回、追问、内部备注 |
| `orphans.ts` | 没有意见指着的任务：当场取消、启动对账的第二步、写进任务的两句原因 |
| `settlement.ts` | `onTaskSettled`、同一个处置（完成 / 回到待分拣）、写完看一眼、启动对账 |
| `repo.ts`、`repo-likes.ts`、`schema.ts` | 意见与时间线的 SQL；点赞的 SQL；三张表 |
| `*.test.ts` | 状态机（十二行、120 个组合的枚举）、事件形状、文本规则与两套形状、限频窗口、句子、路由声明——不碰数据库 |

集成测试住在 `apps/api/src/feedback-*.integration.test.ts`：`guards`（旧路径、401、403、404、400、四个码）、`submit`（限频、落下什么、我的意见、留言与重开、写库失败时日志不带正文）、`likes`、`triage`（接受、四个动作、状态闸、两步）、`pool`（清单与计数、分拣侧的 `liked`）、`settle`（看一眼、完成、没做成、收场的那一拍等处置落定）、`reconcile`（只认此刻指着的任务、启动对账、对账没做完不返回）、`events`（八个事件、同事务回滚、发事件前的形状闸）、`orphan`（没有意见指着的任务：请求里交错、启动对账；改意见的事务提交成了回执丢了不算没成）、`text-rules`（空字符 400、留言的限频排在状态闸之后、竞争重试不重复计），加契约的 `feedback-contract.test.ts` 和队列那一侧的 `queue-on-settled.integration.test.ts`。应用层的 `app-guards.test.ts` 另有一条「写库的错进日志不带参数」。公用件在 `apps/api/src/testing/feedback-stage.ts`（现场、路由小抄）、`feedback-tables.ts`（直读三张表和事件表）、`feedback-stubs.ts`（写入后抛错的仓储、计数的桩、第一回核对现状必输的仓储、写时间线必被库拒收的仓储）、`feedback-settle.ts`（派发和收场的小抄）。

## 规格没写到、实现时定下的

- **状态闸先于文本**：驳回、追问先回 409 `feedback_not_pending`，再看理由空不空（400）；接受是「工程在不在 → 状态 → 文本」。规格没写这个次序，取「先说最要紧的」。
- **限频只在检查都过了之后查**：被 400、404、409 拒掉的尝试不占窗口；查的时候当场记下时刻（同步的查与记），两个并发请求只有一个过得去；写库失败那一次占了，至多多等 60 秒。追加留言查过之后到头来什么都没写的（输了一次状态竞争、重读后状态不许了，回 409），把刚记的那一格还回去（`giveBack`，凭查的那一次交回的时刻认）。
- **追加留言一次请求只查一次限频**（2026-12-03 审查 D-02）：查在「核对现状再写」的循环之前。原先写在循环里：输给几毫秒里追问或驳回它的分拣人之后，重来的那一轮离刚记下的时刻只隔几毫秒，限频把自己拒了（429，留言没存）。
- **追加留言的「核对现状再写」至多两轮**：待分拣下的留言只锁行不改（`SET id = id`，不改更新时间）；重开的那一条 `UPDATE … WHERE status = 读到的状态`，回 0 行就重读一次——变成已进队列回 409 `item_queued`，别的按新状态再来一轮；两轮都对不上按最后一次读到的状态回 409。
- **接受时两条固有的缝**（都是「先入队、后改意见」的代价，规格 FB-24 接受了它的镜像）。改意见那一步怎么没成，意见都不指着刚入的那条任务，所以都在同一个请求里**当场取消**它（2026-12-03 审查的观察 a 加复核，编排者定；原先留在队列里，会被派发、代理交 done 照合入）：
  - 改意见那一步写库抛错（回 500）：原因「意见那边没有记下这次接受，这次接受作废」。取消是尽力的（取消也失败只记日志），错误照旧抛出去。**例外**（2026-12-03 T-0103，审查复核二的观察三）：事务报了错也可能是「提交成了、回执丢了」——catch 里先重读一眼，意见已是已进队列且指着这条任务就是写成了，不取消，当成功往下走（看一眼任务、回 200）；重读自己失败或对不上才按真回滚处理。进程内的库到不了这一种（提交和回话是同一次调用），用例用包一层的库句柄来造。
  - 改意见时输给了几毫秒里驳回或追问它的分拣人（回 409）：原因「意见已经被别人处理，这次接受作废」。取消不成、出了错都只记日志。
  - 事件 `queue.task.canceled` 的操作者是入队的人。分拣人再点一次接受，已取消的那条不算在途、判重不命中，另起一条任务（规格 FB-24 原先写的「判重键命中、回同一条任务」只在不取消时成立）。
  - 进程死在两步之间的那一种由启动对账兜底（观察 b）：来源是意见、还在排队、判重键指着的那条意见却不指着它的任务，取消，原因「对账：没有意见指着这条任务」。只在启动对账里做（听端口之前没有进行中的接受，一条排队任务没有意见指着就一定是断了来路的）；在途的不动（已经在做的活不替人叫停），入队时没记触发人的不动（队列的取消事件要带操作者），**人在队列页重试过的（尝试次数大于 1）不动**——那是人刚做的重试，不是断了来路的（复核留的，编排者定）。
  - 取消只经队列出口的 `cancelQueued`，意见模块不读、不写队列表。
- **文本带空字符（U+0000）回 400**（2026-12-03 审查 D-03）：库的文本收不了空字符，原先到写库那一步才炸成 500。`textProblem` 多一条规矩，六个文字字段（提交正文、留言、接受的任务文本、驳回理由、追问、内部备注）都管到，排在限频之前所以不占窗口。队列的入队路由有同样的缺口，是跨模块的既有问题，这张卡不动。
- **分拣侧五条路由的 `liked` 是调用者自己赞没赞**（审查 D-01）：清单和四个动作原先按「没有调用者」取视图，管理员赞过也回假。
- **写库的错进日志不带参数**（审查 D-04）：drizzle 的查询错把整句 SQL 和全部参数拼在 message 上、`query` 与 `params` 又是它自己的属性、堆栈第一行还重复一遍 message。改在日志器上而不在各个记日志的地方：应用的日志器对 `err` 这个键多一条序列化（`apps/api/src/http/log-serializers.ts`，`main.ts` 和测试的 `memoryLog` 同一份），查询错只留类型、哪张表、错误码、约束名和调用帧——本模块三处接错的日志（接受之后看一眼、启动对账、取消孤儿任务）、应用错误处理那一处、别的模块的 `{ err }` 一处管到；别的错照 pino 的缺省走。模块自己不 import 日志库（设计 11「模块边界」），所以不在模块里做。
- **接受之后的看一眼和随后的处置出了错只记日志**，响应照旧 200：接受本身已经成了，漏掉的留给通知和对账。
- **入队用例回 `invalid`**（任务文本已经校验过，出现即接线错误）：记错误日志、回 500，意见不变。
- **短名取不到时答复里写「（工程已删除）」**：接受前刚问过工程在不在，这一步只是防御。
- **真并发那一半**（规格 FB-12：同一人并发两次 `liked` 真，赞数是 1）靠点赞表的联合主键——`INSERT … ON CONFLICT DO NOTHING` 回 0 行就不加；进程内的库把请求串行化了，验不出，要在真 Postgres 上验（A-10 的同一条口径）。同理，「接受撞上驳回」在进程内的库上用入队用例的桩把两个请求交错着演了出来（`feedback-orphan`），真并发同样要在真库上验。
- **平台写的通知里，失败那一句带队列写的原因**（`reason` 是平台写的常量或常量拼的，不带路径）；完成的通知只在有合并提交时带提交号的前七位。
- **两个应用的派发器共用一个假定时器队列的测试现场**（`testing/feedback-settle.ts`）：派发和收场的那一拍必须跑在换了回调的那个应用的派发器上，所以小抄都收一个 `app`。

## 不做什么

- 不做用户那一侧的页面（提交表单、我的意见、点赞、留言）和分拣页；不自动分拣、不按类型自动接受；不分派给人、不打标签、不做满意度、附件、搜索、翻页。
- 不删意见和时间线，提交人没有「撤回」；不做跨面的导出与写回，没有按来源地址放行的入口。
- 不读队列表、不写队列表：入队只调队列出口的 `enqueueInternal`，收场只收组合根接进来的回调（队列的 `onSettled`）和自己问的只读事实（`taskFactsOf`、`queuedOfSource`）；没有意见指着的排队任务只经队列出口的 `cancelQueued` 取消（请求里当场、启动对账兜底），不替人叫停在途的。
- 不自己读环境变量、不起定时器、不起线程：平台关停时无事可做（`shutdown.ts` 不改）；回调丢过一次的靠下次启动对账补上，不做定时的对账。
- 不投递事件（事件日志现在只写不投）；不做多实例共享的限频。
