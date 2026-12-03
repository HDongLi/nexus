# 设计：意见（第 8 片前半）——意见池、分拣的四个动作、接受进队列、任务收场的写回

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-03 |
| 状态 | 定稿（2026-12-03 编排者裁决：八道待裁点全部按推荐，逐条见文末「编排者裁决」；规格的勘误已落——FB-09、FB-13、FB-14、FB-27、FB-28 与事件表，要求本身不变）。实现照它做，改动走新的变更。实现卡 T-0093（后端）、T-0094（分拣页）已登记 |
| 对应的规格 | [docs/spec/feedback.md](../../spec/feedback.md)（44 条，FB-01 到 FB-44，2026-12-03 定稿；七道裁决全部采纳推荐，不重裁。本文定稿同批出带日期的勘误——FB-09、FB-13、FB-14、FB-27、FB-28 与事件表——写在各条里） |
| 跟着 | [proposal.md](proposal.md)、[设计 05](design-05-queue.md)（入队的两扇门、判重）、[设计 06b](design-06b-deploy.md)（组合根回调 `onMerged` 的先例、启动对账）、[设计 04b](design-04b-assistants.md)（「需要管理员」挡板卡的先例）、[ADR 0002](../../adr/0002-模块解剖与契约管线.md)、[ADR 0004](../../adr/0004-视觉语言.md)、[ADR 0006](../../adr/0006-模块之间的三种关系.md) |
| 读者 | 实现代理（T-0093 后端、T-0094 分拣页）、审查代理 |

行为以规格为准。规格没写到、实现要拿主意的地方，本文定下并说为什么。文里地址、路径都是占位符。

## 目标与非目标

**目标**：把规格翻译成前后端可以照着并行的一份东西——十条路由的契约、三张表和迁移、八个事件、状态机的每次转移、和队列的一头一尾怎么接（接受时入队、收场时写回）、管理员的分拣页、每条 FB 要求落在哪个测试里。

**非目标**（规格「明确不做的」照抄不展开）：用户那一侧的页面（生产面的提案，这里只留四条 user 路由）；跨面的导出与写回；自动分拣；分派给人、标签、满意度、附件、搜索、翻页；意见的删除与撤回；事件投递（现在只写不投）；多实例下共享的限频。

## 术语

规格的术语照用。本文多三个词：

| 词 | 意思 |
|---|---|
| 任务 | 队列规格里的队列任务。一条意见至多指着一条 |
| 收场 | 任务到了完成、失败、已取消三种状态之一（队列的 `done`、`failed`、`canceled`）。转等人、回到在跑、重试都不算收场 |
| 事实 | 队列出口的只读查询 `taskFactsOf` 回的那几样：任务编号、工程、状态、合并提交、原因、来源、判重键。收场的回调带的也是这一份 |

## 模块边界

**新模块 `feedback`，住在 `modules/feedback/`**，骨架用 `pnpm new:module feedback --title <一句话>` 起。规格 FB-06、FB-07 定了方向和理由，不重复。

```
浏览器 ──会话 cookie──▶ 访问闸 ──▶ feedback 模块 ──┬──▶ feedback_items / feedback_posts / feedback_likes ＋ 事件（同一个事务）
                                                  ├──▶ 工程模块的只读出口：canSee（看不看得见）、slugOf（答复里的工程名，裁决 5）
                                                  └──▶ 队列模块的出口：enqueueInternal（接受时）、taskFactsOf（写完看一眼、启动对账）
队列任务收场 ──收场的事务提交之后──▶ queue 的 onSettled ──组合根接线──▶ feedback.service.onTaskSettled（意见自己的事务）
平台启动：… → 队列对账 → 意见对账（每条已进队列的意见问一次它指着的任务）→ 叫醒队列的第一拍 → … → 听端口
平台关停：意见模块没有定时器、没有进程，无事可做
```

依赖只有一个方向：`apps/api → feedback → queue → sessions → projects`，feedback 另依赖 `event-log`、`http-kit`、`contracts`、`db`。队列不 import 意见（回调是组合根接的），所以无环。

| 对方 | 方向 | 用什么 | 只增还是已有 |
|---|---|---|---|
| 工程模块 | 意见 → 工程（运行时经组合根给函数，不 import） | `service.canSee(caller, projectId)`：提交、点赞看不看得见（FB-05、FB-12）；接受时工程还在不在（见「接受进队列」） | **已有，零改动** |
| 工程模块 | 同上 | `service.slugOf(projectId)`：接受的答复里写工程短名（裁决 5：经组合根多接这一个已有的只读查询） | 已有，零改动 |
| 身份模块 | 无运行时调用 | 调用者形状同工程模块的 `Caller`；提交人、分拣人都只记账号编号 | — |
| 队列模块 | 意见 → 队列（import 出口的类型，实例经组合根给） | `service.enqueueInternal(input)`（FB-23）；`service.taskFactsOf(taskId)`（FB-25、FB-29，**新，只读**） | 一已有，一新增 |
| 队列模块 | 队列 → 组合根 → 意见 | `QueueDeps.onSettled?`（FB-29，题 2 的裁决，**新，可省**）；五处收场在事务提交之后调 | 新增（只增） |
| 事件日志 | 意见 → 事件日志 | `emit(input, tx)` | 已有 |

**队列模块出口只增的两样**（动的是已验收的第 5 片，所以写清）：

1. **`QueueDeps.onSettled`**：可省的依赖项，不接时队列的行为一字不变。

   ```ts
   export interface QueueTaskFacts {            // 事实：taskFactsOf 回的、onSettled 带的都是这一份
     taskId: string; projectId: string;
     status: TaskStatus;                        // 六种状态；收场的回调只会带后三种
     mergeCommit: string;                       // 没有是空串
     reason: string;                            // 队列写的一句人话，没有是空串
     source: string; dedupeKey: string;         // 判重键没有是空串
   }
   onSettled?: (facts: QueueTaskFacts & { status: "done" | "failed" | "canceled" }) => void | Promise<void>;
   ```

   题面列的是任务编号、工程编号、结局、合并提交、来源、判重键六样；多带一样 `reason`（FB-28 的通知要说明「因为什么没做成」，队列的原因就是那句人话，都是平台写的常量或常量拼的，不带路径）。
2. **`QueueService.taskFactsOf(taskId)`**：`repo.findById` 上包一层（**不新增 SQL**），回事实或 `undefined`；只读库、不判可见性、不调会话模块（同 `projectDeletionCheck` 的口径）。出口另导出 `toTaskFacts(row)`。

**回调在哪调、怎么调**：上下文上加一个 `notifySettled(task)`（同会话模块 `notifyMerged` 的位置），`QueueDeps.onSettled` 没接就直接返回；接了就调，**同步抛和异步拒绝都只记一行错误日志（带任务编号）**，收场本身不受影响。五处收场各加一行，都在 `await db.transaction(...)` 返回之后——那时事务已经提交，回调里读表读得到收场后的状态：

| 位置 | 收场 | 加在哪 |
|---|---|---|
| `settle.ts` 的 `closeDone` | 完成（合入、没有改动） | 事务返回行；`row` 不是 `undefined` 才调 |
| `settle.ts` 的 `finishByPersonMerge` | 完成（人在会话页合入） | 同上 |
| `settle.ts` 的 `onReportedFailure` | 失败（代理报失败） | 同上 |
| `dispatch.ts` 的 `recordFailure` | 失败（连续没有派成） | 满 `dispatchFailuresMax` 的那一支，事务之后 |
| `actions.ts` 的 `cancelOnce` | 已取消 | 事务之后、回 `ok` 之前 |

不算收场的不调：转等人、回到在跑、派发、重试、启动对账。**队列等这个回调落定**（返回类型是 `void | Promise<void>`，上下文里 `await`），这一点和 `onMerged` 的「不等待」不同，理由见待裁点 2。

**组合根怎么接**：接线和可替换件放新文件 `apps/api/src/feedback-module.ts`（`wireFeedback`，先例 `deploy-module.ts`），`compose.ts` 只加十来行：

```ts
let feedback: FeedbackModule | undefined;   // 意见模块在队列之后才建；回调经闭包取（同 deploy 给 onMerged 的接法）
const queue = createQueueModule({ /* 原样 */, onSettled: (facts) => {
  if (feedback === undefined) throw new Error("意见模块还没装好");   // 接线错误：只记日志，启动对账兜底
  return feedback.service.onTaskSettled(facts);
} });
feedback = wireFeedback({ db: input.db, log: input.log, ...clock, ...(input.feedback === undefined ? {} : { feedback: input.feedback }) },
  { queue, projects, eventLog });
await queue.service.reconcileAtBoot();
await feedback.service.reconcileAtBoot();   // 意见对账排在队列对账之后、叫醒第一拍之前
queue.service.wake();
```

听端口之前不会有任务收场（第一拍在 `wake()` 之后才起、请求在 `createApp` 之后才有人打），所以闭包取到的一定是装好的模块；取不到就是接线错了，抛出去、被队列记进日志，那条意见留给启动对账。`Composed` 加 `feedback`；`createApp` 的模块表加 `{ name: "feedback", bindings: feedback.bindings }`；`contract-sources.ts` 加 `feedbackContract`；`shutdown.ts` 不改。`apps/api/package.json` 加 `@nexus/feedback`，`modules/feedback/package.json` 加 `@nexus/queue`（只为 `Pick<QueueService, …>` 的类型）。

**文件拆分计划**（单文件 ≤400 行、`service.ts` ≤300 行，铁律 8；SQL 只在 `repo.ts`、`repo-likes.ts`、`schema.ts`，仓储文件名架构闸只认 `repo` 或 `repo-<一段小写字母数字>`）：

| 文件 | 一句话职责 |
|---|---|
| `modules/feedback/index.ts` | 唯一出口：装配、十条路由的绑定、结果翻成 HTTP、记录翻成接口形状（`toFeedback`）、导出契约与类型 |
| `routes.ts` | 十条路由的声明（纯数据）与 `feedbackContract` |
| `schemas.ts` | `Feedback`、`Post` 的两套形状（用户侧没有 `internal`）、五个请求体、查询串、枚举、上限常量、码点的数法 |
| `codes.ts`、`events.ts` | 四个失败码；八个事件与 payload 形状（严格对象，发出前过形状） |
| `state.ts` | 状态机：十二行转移表、「谁能做」、表外一律拒（纯函数，单元测试表驱动） |
| `rate-limit.ts` | 进程内的限频（账号 → 上一次落库的时刻），窗口和时钟都是构造进来的 |
| `sentences.ts` | 平台写的几句通知、接受的答复（纯函数：给事实，回句子） |
| `shared.ts` | 依赖与上下文的形状（`emit`）、`Caller`、时长的缺省值、日志的形状 |
| `service.ts` | 门面，只做分派 |
| `items.ts` | 提交、我的意见、意见池清单、计数 |
| `likes.ts`、`replies.ts` | 点赞的两个方向；追加留言与重开 |
| `triage.ts` | 接受进队列（入队、改意见、写完看一眼）、驳回、追问、内部备注 |
| `settlement.ts` | `onTaskSettled`、同一个处置（完成 / 回到待分拣）、启动对账 |
| `repo.ts`、`repo-likes.ts`、`schema.ts` | 意见与时间线的 SQL；点赞的 SQL；三张表 |
| `module.md`、`*.test.ts` | 模块卡；状态机、事件形状、文本规则、限频、句子的单元测试 |
| `modules/queue/shared.ts`、`service.ts`、`settle.ts`、`dispatch.ts`、`actions.ts`、`index.ts`、`module.md` | 上面那两样只增：类型与 `notifySettled`；`taskFactsOf`；五处调用；导出；模块卡加两行 |
| `apps/api/src/feedback-module.ts`、`compose.ts`、`contract-sources.ts` | 接线与测试缝 `FeedbackOptions`；十来行；一行 |
| `apps/api/src/testing/kit.ts`、`testing/feedback-stage.ts` | `boot` 加 `feedback` 一项；现场（账号、工程、路由小抄、直读三张表和事件、写入后抛错的仓储、计数的事实桩） |
| `apps/api/src/feedback-*.integration.test.ts`、`feedback-contract.test.ts`、`queue-on-settled.integration.test.ts` | 「验证」一节的落点 |

## 契约

### 十条路由（规格 FB-01 的表）

声明在 `modules/feedback/routes.ts`，归在 `feedback` 标签下。路径已对着现有七个模块的声明核过，`/api/v1/feedback` 下没有被占的。

| 方法与路径 | operationId | 访问级别 | 请求 | 成功 | 失败（状态码·码） |
|---|---|---|---|---|---|
| `POST /api/v1/feedback` | `createFeedback` | user | 体 `{ projectId, type, text }` | 201 `{ item }` | 400 `invalid_request`；404 `not_found`；429 `feedback_rate_limited` |
| `GET /api/v1/feedback/mine` | `listMyFeedback` | user | 无 | 200 `{ items }`，只有自己的 | — |
| `PUT /api/v1/feedback/{feedbackId}/like` | `setFeedbackLike` | user | 体 `{ liked }` | 200 `{ likeCount, liked }` | 400；404 |
| `POST /api/v1/feedback/{feedbackId}/replies` | `replyToFeedback` | user | 体 `{ text }` | 201 `{ item }` | 400；404；409 `feedback_item_queued`；429 `feedback_rate_limited` |
| `GET /api/v1/feedback` | `listFeedback` | admin | 查询串 `projectId`?、`status`?、`type`? | 200 `{ items, counts: { pending, questioned } }` | 400 |
| `GET /api/v1/feedback/counts` | `getFeedbackCounts` | admin | 无 | 200 `{ pending, questioned }` | — |
| `POST /api/v1/feedback/{feedbackId}/accept` | `acceptFeedback` | admin | 体可省 `{ text? }` | 200 `{ item, task: { id }, inspection? }` | 400；404；409 `feedback_not_pending`；422 `feedback_text_blocked` |
| `POST /api/v1/feedback/{feedbackId}/reject` | `rejectFeedback` | admin | 体 `{ text }` | 200 `{ item }` | 400；404；409 `feedback_not_pending` |
| `POST /api/v1/feedback/{feedbackId}/question` | `questionFeedback` | admin | 体 `{ text }` | 200 `{ item }` | 400；404；409 `feedback_not_pending` |
| `POST /api/v1/feedback/{feedbackId}/note` | `addFeedbackNote` | admin | 体 `{ text }` | 200 `{ item }` | 400；404 |

- 十条都另声明 401 `auth_required`、500；写请求另声明 403（来源校验，同前几片的写法）；非管理员打 admin 的六条，被访问闸拦在处理函数之前，回 403 `auth_forbidden`，处理函数里不再判（FB-01）。
- **`Feedback` 十三个键**、**`Post` 五个键**（规格「几样形状」），都是严格对象。时间 `z.iso.datetime()`；`taskId`、`mergeCommit` 没有是空串；通知的 `createdById` 是 `null`。枚举：`type` 是 `bug`、`idea`、`question`；`status` 是 `pending`、`questioned`、`queued`、`done`、`rejected`；`kind` 是 `user`、`answer`、`notice`、`internal`。
- **两套形状**（FB-15）：用户侧的两条读路由（`mine`、`replies`）回的 `posts[].kind` 只有前三个取值；分拣侧的 `list` 和四个动作回全有。契约里是两个 schema：`postSchema`（四个取值）、`publicPostSchema`（三个），`feedbackSchema` 与 `publicFeedbackSchema` 只差 `posts` 一项。
- **请求体都是严格对象**（FB-02：多一个键——`status`、`taskId`、`likes`、`createdById`——一律 400）。`accept` 的体可以整个不带；带了只认 `text`（字符串）。`liked` 必须是布尔。路径里的 `feedbackId`、`projectId` 都是编号的形状。
- **形状与业务规则分两层**：JSON 合不合法、键多不多、类型枚举、是不是布尔，由路由的形状挡成 400；长度（去掉首尾空白后 1 到 2000 个码点）和「看不看得见」「是不是本人」在用例里查，**次序照规格写的**（FB-09、FB-13；形状不合的先由路由回 400，规格同批补了半句——裁决 8）。用例回的 400 带 `details.field`（点名字不合的那一栏，身份模块的先例）。
- **清单的查询串**是严格对象：三个都可省，给了就要对形状（编号、枚举），别的键 400。`counts` 数的是全池，不随筛选变（FB-31）。
- **点赞**：`{ likeCount }` 是不小于 0 的整数，`liked` 就是请求里的值（落下去之后它就是事实）。
- **接受**：`task` 只有一个键 `id`；`inspection` 只在任务文本被脱敏时带（`{ hits: [{ type, count }] }`，同队列入队那条的形状，编排者 2026-11-29 的改判）。`item` 是**写完看一眼之后**的那一条（FB-25：任务已经收场的，返回的意见已是回到待分拣的样子）。

### 失败码

| 码 | 状态码 | 什么时候 | 附加 |
|---|---|---|---|
| `feedback_not_pending` | 409 | 对一条不是「待分拣」的意见接受、驳回、追问（FB-17） | — |
| `feedback_item_queued` | 409 | 提交人在「已进队列」的意见下追加留言（FB-14）；`message` 说明有新情况请另提一条 | — |
| `feedback_rate_limited` | 429 | 同一账号 60 秒内的第二条提交或留言（FB-09）；提交与留言共用一个窗口 | `details.retryAfterSeconds`（向上取整的秒数，同登录锁定那一码的记法） |
| `feedback_text_blocked` | 422 | 接受时任务文本被检查件拦下（FB-18、Q-10） | `details.hits` |
| `not_found` | 404 | 编号不存在；看不见那个工程（提交、点赞）；留言的不是提交人。**接受时意见在而工程已经不在**也是它（见「接受进队列」第 2 步） | 前几种在同一条路由上是同一句话（看不见和不存在分不出）；最后一种句子不同 |
| `invalid_request` | 400 | 形状不合；长度不合 | 用例回的带 `details.field` |
| `auth_required`、`auth_forbidden` | 401、403 | 没登录；登录了但不是管理员 | 访问闸 |

新码四个，住在 `modules/feedback/codes.ts`，命名照队列、发布的 `<模块>_<情形>`。`message` 是给人看的，文案不固定；「看不见」和「不存在」在同一条路由上逐字相同（FB-05：去掉 `requestId` 后相等）。旧的七条路径（`/api/feedback/list`、`/api/feedback/{fid}/triage`、`/api/my/feedback`、`/api/my/feedback/{fid}/like`、`/api/my/feedback/{fid}/reply`、`/api/feedback/export`、`/api/feedback/update`）模块不写代码：它们不在 `/api/v1/` 下，访问闸对没有声明的路由本来就回 404（FB-03、FB-08）。

### 契约生成怎么接

- 十条加进 `routes.ts` 的 `feedbackContract`；`apps/api/src/contract-sources.ts` 加一行。`pnpm contracts` 重生成 `packages/api-client/openapi.json` 和 `packages/api-client/src/schema.d.ts`，和代码一起提交；`app.test.ts` 里「写进契约包的那份文档和代码里的一致」「每个操作都标了访问级别」两条会盯着重生成；`pnpm contracts -- --check` 核对没漏。
- 生成的文档里 user 的四条 `x-auth` 是 user、admin 的六条是 admin，`security` 都是 `cookieSession`（`buildOpenApiDocument` 给非 public 的操作自动加）——FB-01 的契约测试靠它。
- 页面只用生成的客户端（`api.GET("/api/v1/feedback", …)`），不手写路径（FB-39、铁律 2）。契约冻结（T-0093 的路由声明和重生成的客户端一落）之后 T-0094 就能开工。

## 表

迁移一条：`0018_feedback.sql`（写这篇时现有迁移到 `0017`；并行的卡若先占了这个号，编号顺延，由编排者定）。由后端实现卡在 `modules/feedback/schema.ts` 写好表定义之后跑 `pnpm --filter @nexus/api db:generate --name feedback` 生成，连同快照和日志；**集成测试里真跑过表才算数**（`migrate:check` 只重放 SQL）。

| 表 | 列（类型、可空、缺省） | 约束与索引 |
|---|---|---|
| `feedback_items` | `id` uuid 主键；`project_id` uuid 非空；`created_by_id` uuid 非空；`type` text 非空；`text` text 非空；`status` text 非空；`task_id` uuid 可空；`merge_commit` text 可空；`like_count` integer 非空缺省 0；`created_at`、`updated_at` 带时区的时间非空 | 检查约束：`type` 三值、`status` 五值、`merge_commit` 要么空要么四十位小写十六进制（同发布记录的提交号）、`like_count` 不小于 0。**不建指向工程表的外键**（题 7：意见比工程活得久）、不建指向账号表的外键（提交人只记编号，建过意见的账号照样能删，同队列、会话的记法）。索引：`(created_by_id, created_at desc, id desc)` 给「我的意见」；`(created_at desc, id desc)` 给意见池；`(status)` 给计数、按状态筛、对账（已进队列的本来就少，不另建按任务的索引） |
| `feedback_posts` | `id` uuid 主键；`item_id` uuid 非空；`seq` bigserial；`kind` text 非空；`created_by_id` uuid 可空（平台写的通知是空）；`text` text 非空；`at` 带时区的时间非空 | 检查约束：`kind` 四值。`item_id` 引用 `feedback_items.id`，`ON DELETE CASCADE`（同一模块内的从属关系；意见本来不删，只是为了完整）。索引 `(item_id, seq)`：时间线按它排，旧的在前 |
| `feedback_likes` | `item_id` uuid 非空；`user_id` uuid 非空；`created_at` 带时区的时间非空 | 联合主键 `(item_id, user_id)`（FB-12：一个人在一条意见上至多一个）。`item_id` 同样引用意见表、级联。`user_id` 不建外键（账号删了，赞留着；名单不出接口，孤儿的一行和已删账号的赞分不出，也无害） |

SQL 要点：

```sql
CREATE TABLE feedback_items (id uuid PRIMARY KEY, project_id uuid NOT NULL, created_by_id uuid NOT NULL,
  type text NOT NULL, text text NOT NULL, status text NOT NULL, task_id uuid, merge_commit text,
  like_count integer NOT NULL DEFAULT 0, created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL);
CREATE TABLE feedback_posts (id uuid PRIMARY KEY, item_id uuid NOT NULL REFERENCES feedback_items(id) ON DELETE CASCADE,
  seq bigserial, kind text NOT NULL, created_by_id uuid, text text NOT NULL, at timestamptz NOT NULL);
CREATE TABLE feedback_likes (item_id uuid NOT NULL REFERENCES feedback_items(id) ON DELETE CASCADE,
  user_id uuid NOT NULL, created_at timestamptz NOT NULL, PRIMARY KEY (item_id, user_id));
```

- **时间线用库发的 `seq` 排序**，不按 `at`：注入的时钟不动时同一条意见下的几条 `at` 相同，按时间排不出先后（队列第 5 片审查 D-07 的同一个坑）。`at` 照记，给人看。
- **赞数记在意见行上**（`like_count`），和点赞表在同一个事务里改：赞表是意见模块的，写者只有它一个；真并发那一半（同一人并发两次 `liked` 真，赞数是 1）靠主键：`INSERT … ON CONFLICT DO NOTHING` 回 0 行就不加，记进模块卡（FB-12 的验收；进程内的库把请求串行化了，验不出）。
- **正文只存一处**（FB-10）：提交不往时间线里写留言。
- **状态只有一句 `UPDATE … WHERE id = $1 AND status = $2`（核对现状再写）**，同队列的 `transition`：输了竞争回 0 行，调用方重读一次再定。

## 事件

八个，`source` 都是 `feedback`，`subject` 是意见编号，payload 全是严格对象——**发出去之前先过形状，多一个键当场抛**（FB-36、Q-54 同一道闸：正文、留言、答复、内部备注、服务器路径一个字进不去）。由人触发的六个带 `actorId`（操作者的账号编号）和该请求的 `traceId`（等于响应头的请求号）；平台写的两个**两样都不带**（不是空串，是不出现这个键）。

| 事件 | 什么时候发 | payload 的键 |
|---|---|---|
| `feedback.item.created` | 提交（和插行同一个事务） | `itemId`、`projectId`、`type`、`actorId` |
| `feedback.item.accepted` | 接受进队列 | `itemId`、`projectId`、`taskId`、`actorId` |
| `feedback.item.rejected` | 驳回 | `itemId`、`projectId`、`actorId` |
| `feedback.item.questioned` | 追问 | `itemId`、`projectId`、`actorId` |
| `feedback.item.replied` | 提交人追加留言（重开和不重开的都发） | `itemId`、`projectId`、`reopened`、`actorId` |
| `feedback.item.completed` | 任务完成，意见置完结 | `itemId`、`projectId`、`taskId`、`mergeCommit` |
| `feedback.item.returned` | 任务失败或已取消，意见回到待分拣 | `itemId`、`projectId`、`taskId`、`cause`（`failed`、`canceled`、`missing`；`missing` 只在对账里出现，规格同批出勘误——裁决 3） |
| `feedback.item.noted` | 内部备注 | `itemId`、`actorId`（照规格的表，不带工程） |

- 八个名字都是三段，`eventName` 现有规则放行。
- 点赞不发事件（FB-12、FB-38）；状态没变的写不发事件（待分拣下的留言发的是 `replied`，那是时间线变了，规格明说照发）。
- 没有一个事件带正文一类的字段：FB-33 的「订阅事件的规则引擎拿不到意见的正文」靠形状闸保住。

## 行为

### 状态机（规格 FB-16、FB-17 的转移表）

三种人：**分拣人**（这一片里就是管理员，由路由的访问级别保证）、**提交人**（`caller.id` 等于意见的 `created_by_id`）、**平台**（只有收场的处置和对账，没有 HTTP 入口）。八个动作：接受、驳回、追问、追加留言、任务完成、任务没做成、内部备注、点赞。表外的组合一律拒绝。

| # | 现在 | 谁 | 做什么 | 之后 | 时间线多什么 | 提交人看得见什么 | 事件 |
|---|---|---|---|---|---|---|---|
| 1 | （没有） | 提交人 | 提交 | 待分拣 | 什么都不多 | 自己的原文 | `created` |
| 2 | 待分拣 | 分拣人 | 接受进队列 | 已进队列 | 一条答复 | 「已接受，进了哪个工程的队列」 | `accepted` |
| 3 | 待分拣 | 分拣人 | 驳回 | 已驳回 | 一条答复 | 驳回的理由 | `rejected` |
| 4 | 待分拣 | 分拣人 | 追问 | 追问中 | 一条答复 | 要他补充的问题 | `questioned` |
| 5 | 待分拣 | 提交人 | 追加留言 | 待分拣 | 一条留言 | 留言 | `replied`（`reopened` 假） |
| 6 | 追问中 | 提交人 | 追加留言 | 待分拣（重开） | 一条留言 | 留言 | `replied`（`reopened` 真） |
| 7 | 完结 | 提交人 | 追加留言 | 待分拣（重开） | 一条留言 | 留言 | `replied`（`reopened` 真） |
| 8 | 已驳回 | 提交人 | 追加留言 | 待分拣（重开） | 一条留言 | 留言 | `replied`（`reopened` 真） |
| 9 | 已进队列 | 平台 | 它指着的任务完成 | 完结 | 一条通知 | 任务完成了、合入了什么 | `completed` |
| 10 | 已进队列 | 平台 | 它指着的任务失败或已取消 | 待分拣 | 一条通知 | 这次没做成，会有人再看 | `returned` |
| 11 | 任何状态 | 分拣人 | 内部备注 | 不变 | 一条内部备注 | 什么都看不到 | `noted` |
| 12 | 任何状态 | 登录的人 | 点赞或取消 | 不变 | 什么都不多 | 赞数变不变 | 不发 |

表外里要回码的只有两种：对不是待分拣的意见接受、驳回、追问 → 409 `feedback_not_pending`；对已进队列的意见追加留言 → 409 `feedback_item_queued`。其余的（平台替人分拣、分拣人替提交人留言、分拣人「标完结」、从已进队列撤回）没有入口，到不了用例。`state.ts` 是一张纯数据的表加一个 `decide(status, actor, action)`，路由和用例共用一份；单元测试把十二行逐行断言允许，再枚举「五个状态 × 八个动作 × 三种人」里表外的全部组合断言拒绝（FB-17 的验收）。

**更新时间**：提交时和创建时间相同；每次状态变了改成现在（接受、驳回、追问、重开、完成、回到待分拣）；内部备注、点赞、待分拣下的留言不改它（FB-21 说了备注不改，另两样同理：状态没变）。

### 提交（FB-09、FB-10）

用例 `create(caller, { projectId, type, text }, traceId)`，过了形状之后依次：

1. **看不看得见**：`canSeeProject(caller, projectId)`，假就 404（不存在的工程也是假——工程模块的判定里「不存在算看不见」），句子「没有这个工程」，和点赞那条同一句。
2. **正文**：去掉首尾空白后 1 到 2000 个码点，不过 400（`details.field` 是 `text`）。存去掉首尾空白后的值（不截、不改，同队列的记法）。
3. **限频**：见「限频」。
4. 一个事务：插行（编号 UUID、状态待分拣、`task_id` 和 `merge_commit` 空、赞数 0、两个时间都是现在）＋ 发 `feedback.item.created`。回 201 和这条意见（`posts` 是空数组）。

### 读：我的意见、意见池、计数（FB-11、FB-31、FB-32）

- **我的意见**：`WHERE created_by_id = 调用者`，按创建时间新的在前；时间线一条 SQL 批量取（`kind <> 'internal'` 在 SQL 里就滤掉，不取回来再滤）；`liked` 是调用者自己赞没赞。只读库。
- **意见池**：管理员；三个筛选各自可省、同时给就同时满足；按创建时间新的在前；时间线全有（含内部备注）；`counts` 是另一句 `GROUP BY status`，数的是全池。**只读库，不去问队列**（读清单时 `taskFactsOf` 的桩调用数必须是 0）。清单不翻页（规格的初值）。
- **计数**：`{ pending, questioned }` 两个数，追问中数的是「在等提交人回话」的（FB-32）。
- 三处读都不判工程在不在：工程删了，意见照旧在池里、在提交人的「我的意见」里，仍挂着当时的工程编号（题 7）。名字由页面另问（FB-39）。

### 点赞（FB-12、FB-38）

用例 `setLike(caller, feedbackId, liked)`：意见不在，或调用者看不见它指着的工程（`canSeeProject`；管理员看得见全部在役的工程），都是 404、同一句话。然后一个事务：`liked` 真——`INSERT … ON CONFLICT DO NOTHING`，插进去一行才 `UPDATE … SET like_count = like_count + 1`；`liked` 假——删一行，删到了才减一。回 `{ likeCount（改完的值）, liked（请求里的值） }`。不改更新时间、不进时间线、不发事件；重放同一个请求结果不变。点赞的两种情形（设成已是的样子什么都不发生）是单元测试里的一张两状态的小表。

### 追加留言与重开（FB-13、FB-14）

用例 `reply(caller, feedbackId, text, traceId)`，过了形状之后依次：**是本人**（不是，或编号不存在，404 同一句）→ **正文** 1 到 2000 个码点（400）→ **状态**：已进队列就 409 `feedback_item_queued`（时间线不变、不发事件）→ **限频** → 一个事务。

事务里先「核对现状再写」：`UPDATE … SET status = 'pending', updated_at = 现在, task_id = NULL, merge_commit = NULL WHERE id = $1 AND status = $读到的状态 RETURNING id`；读到的状态本来就是待分拣时只锁行不改（`SET id = id`），几毫秒里被别人改成已进队列的回 0 行，重读一次回 409。然后插一条 `user`、发 `replied`（`reopened` 是真当且仅当读到的状态是追问中、完结、已驳回）。**重开时清掉任务编号和合并提交**：意见回到了起跑线，「此刻指着的任务」没有了，合并提交也不再是「完结那次的」（裁决 7；规格 FB-14 同批补了半句）。

### 接受进队列（FB-18、FB-23、FB-24、FB-25）

用例 `accept(caller, feedbackId, text, traceId)`：

1. 读意见，不在就 404。
2. **工程还在不在**：`canSeeProject(caller, item.projectId)`——管理员看得见全部在役的工程，假就是工程删了：404，句子说「这条意见的工程已经删除，接受不了：可以驳回，或先放着」（题 7：待分拣的只能驳回或放着）。入队不建指向工程的外键，不先问这一句就会给一个删掉的工程入一条派不出去的任务。
3. **状态闸**：不是待分拣就 409 `feedback_not_pending`。
4. **任务文本**：请求里的 `text` 去掉首尾空白后非空就用它（1 到 2000 个码点，不过 400），空或没给就用意见的正文。
5. **先入队**：`queue.enqueueInternal({ projectId, text, priority: "normal", source: "feedback", dedupeKey: "feedback:<意见编号>", createdById: caller.id })`——入参恰好是 FB-23 的六样。回四种：`created`（带检查件的命中）、`existing`（判重命中，回已有的那条，FB-24 的第二次点击）、`blocked`（检查件拦下 → 422 `feedback_text_blocked`，`details.hits`；意见不变、任务数不变）、`invalid`（入参不合——文本已经校验过，出现即接线错误：记错误日志、回 500 `internal_error`）。
6. **后改意见**：意见模块自己的事务——`UPDATE … SET status = 'queued', task_id = 任务编号, updated_at = 现在 WHERE id = $1 AND status = 'pending' RETURNING *`，插一条答复，发 `feedback.item.accepted`。回 0 行（几毫秒里别人改了它）就重读：已是已进队列且指着同一个任务（两个管理员同时点，判重让两个人拿到同一条任务）→ 当成功往下走；别的情况 → 409 `feedback_not_pending`。后一种情况刚入的那条任务留在队列里（`source` 是 `feedback`，队列页上看得到、人可以取消）；意见模块不调队列的取消（FB-22 只许两句调用关系），记一行警告。这是「先入队、后改意见」固有的一条缝，FB-24 已经接受了它的镜像（任务在、意见没改，再点一次就好）。
7. **写完看一眼**（FB-25）：事务提交之后 `taskFactsOf(任务编号)`；已经收场的（排队中就被人取消了之类）不等通知，当场走「任务收场的处置」。找不到（不该发生）什么都不做，等通知。这一眼或随后的处置出了错只记日志、响应照旧 200——接受本身已经成了，漏掉的留给通知和对账。
8. 重读意见，回 200 `{ item, task: { id }, inspection? }`；`inspection` 只在 `created` 且有命中时带。

第 6 步的事务没成（写库失败、进程死在两步之间）：意见仍待分拣、任务已在队列里；分拣人再点一次接受，判重键命中，回同一条任务，意见这才置已进队列，任务数仍是一（FB-24）。

**接受时写给提交人的答复**（`answer`，作者记点接受的管理员）：「已接受，已进入工程 <短名> 的队列（任务 <任务编号前八位>）。做完后会在这里通知。」短名来自工程模块的只读出口 `slugOf`（裁决 5：经组合根多接这一个已有的只读查询，工程模块零改动）。

### 驳回、追问、内部备注（FB-19、FB-20、FB-21）

| 用例 | 状态闸 | 文本 | 事务里做什么 |
|---|---|---|---|
| `reject(caller, id, text, traceId)` | 不是待分拣 → 409 | 必给，1 到 2000 个码点（不给 400，意见不变）——**不能静默拒绝** | 置已驳回、更新时间；插一条 `answer`（原文）；发 `rejected` |
| `question(caller, id, text, traceId)` | 不是待分拣 → 409 | 必给，同上 | 置追问中、更新时间；插一条 `answer`；发 `questioned` |
| `note(caller, id, text, traceId)` | 没有闸（任何状态） | 必给，同上 | 只插一条 `internal`；不改状态、不改更新时间；发 `noted` |

驳回和追问是 `UPDATE … WHERE id = $1 AND status = 'pending'`，回 0 行重读一次回 409；备注不碰意见行。追问中的意见没有分拣动作（内部备注除外），要等提交人回了话、意见回到待分拣（FB-20）。

### 任务收场的处置（FB-26、FB-27、FB-28、FB-29、FB-30）

**入口只有一个用例 `onTaskSettled(facts)`**，三个来路都走它：队列的回调（`onSettled`）、接受之后的那一眼（FB-25）、启动对账。它做的是同一件事：

```
onTaskSettled(facts):
  facts.status 还在途（排队、在跑、等人）→ 什么都不做
  一个事务：
    UPDATE feedback_items SET … WHERE id = (SELECT id FROM feedback_items WHERE status = 'queued' AND task_id = $taskId)
      AND status = 'queued' AND task_id = $taskId RETURNING *
    0 行 → 提交（什么都没改）                 ← 意见此刻指着的不是这条任务：不动、不发事件（FB-27）
    done      → status 完结、merge_commit、更新时间；插一条 notice；发 completed
    failed    → status 待分拣、task_id 清空、更新时间；插一条 notice；发 returned（cause failed）
    canceled  → 同上，cause canceled
```

- **「核对现状再写」让它幂等**：回调先到、那一眼后到，或者反过来，第二次都是 0 行。**只认意见此刻指着的任务**（FB-27）：意见已回到待分拣（任务编号清了）、或者后来接受了另一条，旧任务重试后完成的通知对不上，就不动它。
- **通知的句子**（规格把确切文案归设计；都是平台写的，`created_by_id` 是空，提交人看得见；不带服务器路径——队列的原因是常量或常量拼的）：

  | 情形 | 句子 |
  |---|---|
  | 完成，有合并提交 | 「你报的意见已处理：队列任务完成，改动已合入（提交 <前七位>）。」 |
  | 完成，合并提交是空（代理只交 `done`、分支上没有改动） | 「你报的意见已处理：队列任务完成，这次没有需要合入的改动。」 |
  | 失败 | 「你报的意见这次没有做成：队列任务 <前八位> 失败（<队列写的原因>）。意见已回到待分拣，会有人再看。」 |
  | 已取消 | 「你报的意见这次没有做成：队列任务 <前八位> 被取消。意见已回到待分拣，会有人再看。」 |
  | 队列里找不到这条任务（只在对账里，`cause` 是 `missing`——裁决 3） | 「你报的意见在队列里的那条任务找不到了（不该发生）。意见已回到待分拣，会有人再看。」 |

  例句照规格 FB-26 的；提交号取前七位、任务编号取前八位是给人认的短法（同队列页、工程页的记法）。Q-24 的三种完成（合入、没有改动、人合入）都算完成。
- **回到待分拣的意见重新进计数**（FB-32）：状态变了，计数自然跟上。
- **时限**（FB-30）：回调在收场的事务提交之后当场跑，意见的变化和收场在同一个请求或同一拍里落定——「10 秒内」结构上成立，测试里收场的那一拍跑完就断言。

**重试旧任务怎么认**（FB-27、裁决 4）：意见回到待分拣时任务编号清了，旧任务在队列页被人重试（Q-42）、后来完成，通知带的是旧任务的编号，意见此刻指着的不是它（空，或另一条），不动。要让意见重新指回那条在途的旧任务，路是分拣页的接受：判重键固定是 `feedback:<编号>`，旧任务在途时接受会命中它（Q-12），意见指回它（FB-24 的同一条路）。**注意**：队列的判重只认在途的任务，所以「意见指着新任务、旧任务被重试」按路由走不到——旧任务重试时新任务还在途，同一个判重键撞唯一索引，队列回 409 `queue_not_retryable`（`actions.ts` 的 `retry`）。FB-27 的验收照「验证」一节写的办法验，规格 FB-27 的验收同批改成这个写法（裁决 4）。

### 启动对账（FB-29）

`reconcileAtBoot()`：对每条已进队列且指着任务的意见（按更新时间先后）问一次 `taskFactsOf`：

| 事实 | 处置 |
|---|---|
| 已完成 / 已失败 / 已取消 | 走 `onTaskSettled`（和通知同一个事务的做法，补上那条时间线和事件） |
| 还在途（排队、在跑、等人） | 不动 |
| 找不到（不该发生） | 回到待分拣、清掉任务编号，通知写明「找不到了」；发 `returned`（`cause` 是 `missing`——裁决 3） |

一条出错只影响这一条（记错误日志、往下走），不挡启动；没补上的留到下次启动。**对账在听端口之前做完**：排在队列对账之后、叫醒第一拍之前（第一拍里就可能收场任务、触发回调，先对完账再放它跑），在 `createApp` 之前 await（同发布模块 RL-52 的做法）。回调丢过一次（抛错只记日志）的，靠它补上。

**事件投递接上之后的替换路径**（一句）：意见模块改成订阅 `queue.task.done`、`queue.task.failed`、`queue.task.canceled`（payload 已有任务编号、工程、合并提交、结局；缺一句原因——要么通知不带原因，要么事件加键），那时删掉队列的 `onSettled` 和接受之后的那一眼，启动对账留着（或改成订阅方的对账）；`onSettled` 是可省的依赖项，删它不动队列的别处。

### 限频（FB-09）

- **记在进程内存**，一个 `Map<账号编号, 上一次落库的时刻>`；窗口 60 秒是模块常量（规格的初值，没有实测依据），构造参数可换，时钟用注入的 `now()`。提交和追加留言共用这一个窗口。
- **什么时候记**：前面的检查（404、400、409）都过了才查限频，查的时候当场记下时刻（同步的查与记，两个并发请求只有一个过得去），然后才写库。被 400、404、409 拒掉的尝试不占窗口（限频不是审计：打错一个字不该被锁一分钟）；写库失败（500）那一次占了，至多多等 60 秒。
- **多实例那天另议是有意的**：每个进程各记各的，两个实例之间挡不住第二条。规格写明了是这个初值，不在这一片里做成共享的。
- 请求路径上没有阻塞调用：限频是一次内存读写，用例里只有库的异步调用和调队列的入队用例（它自己也只写库）；`pnpm gate:l0` 的「请求路径零同步」一步会核。

## 页面

**分拣页 `/feedback`**（文件路由 `apps/web/src/routes/feedback.tsx`），侧栏「平台」组的一项，只有管理员打得开：导航项 `{ to: "/feedback", label: "意见", icon: Inbox, exact: true, adminOnly: true }`，放在「系统状态」之后、「设置」之前（设置留在组尾）。非管理员侧栏里没有这一项，直接敲地址给「需要管理员」的挡板卡（`AdminRequired`，同设置页）：闸在页面这一层，取数的组件只给管理员挂载，管理请求一条都不发。页头「意见分拣」。

**徽章落在新壳的侧栏项上**（裁决 1）：旧的「顶栏」在新壳里没有对应物——ADR 0004 的布局是一条固定宽度的侧栏加一条内容列，没有顶栏；`AppShell` 里也没有。徽章跟着导航项走，管理员在每一页都看得到，这才是旧顶栏那个钮的本意。

| 取数 | 什么时候 | 节拍 |
|---|---|---|
| `GET /api/v1/feedback/counts` | 管理员登录后，侧栏项挂载时起（`components/feedback/nav-badge.tsx`，只在 `isAdmin` 时挂载） | **60 秒**（FB-42 的初值）；回到标签页时库缺省的重取照旧 |
| `GET /api/v1/feedback?projectId&status&type` | 在分拣页上；筛选一变就换查询键 | 60 秒；每次取到顺手把 `counts` 写进计数那条查询的缓存（页面上不再各取各的） |
| `GET /api/v1/projects`、`GET /api/v1/users` | 进页面各一次 | 不轮询：清单要显示的工程名、提交人名由页面另问（FB-39）。用户清单取 `/users`（管理员，含已停用的账号）而不是同事名录（只列启用的）：意见的提交人可能早就停用了 |
| 四个动作的响应 | 做完一个动作 | 立刻用响应里那条重画（同队列页 `writeTask` 的做法），并作废计数那条查询——徽章跟着变 |

徽章的画法：两个数都是零就不画；待分拣大于零画琥珀色的「待分拣 N」；只有追问中不为零时画中性的「追问中 M」。侧栏宽 240 像素，两个标签并排放不下，所以徽章只显示要紧的那一个，悬停的说明里给全；页面上两个数并排。

**页面三块**（FB-40，从上到下；`PageBody wide`）：

1. **计数**：一行两个带词的数——「待分拣 N」「追问中 M」（`StatusBadge`，琥珀、中性）。
2. **筛选与清单**：三个 `SelectInput`（工程、状态、类型，各带一个「全部」），「清除筛选」；清单是可展开的行（`ItemList` + `itemRowClass`，行是一个按钮，`aria-expanded`）。一行显示：提交人（显示名，空则用户名；账号已删除显示编号前八位加「已删除」）、类型、状态、赞数、工程名（清单里没有的工程是「（工程已删除）」）、正文的开头（截断）、时间。次序就是接口给的次序（新的在前），页面不排。
3. **点开一条**：正文全文；完整的时间线（旧的在前，每条带类型的词——留言、答复、通知、内部备注——谁写的、`formatLocalTime` 的时间）；**内部备注用醒目的底色标出并写着「仅分拣面可见」**（琥珀色的底，只用有名字的色类，同 `StatusBadge` 的 `warn` 那一档）；已进队列的显示「队列任务 <前八位>」和一个「去队列页」的链接（`/projects/$projectId/queue`；队列页没有按任务定位的入口，过去之后人按编号前八位找），旁边一句「要撤回，去队列页取消那个任务；取消后这条意见会回到待分拣」（规格「未确定」里留给设计的这一条：给，FB-40 写了给）；底下是动作区。

**四个动作的交互**（FB-40、FB-41）：

| 动作 | 哪些状态有 | 怎么点 | 文本框 | 确认态常显的那一句 |
|---|---|---|---|---|
| 接受进队列 | 待分拣 | **两下**（`ConfirmButton`） | 预填意见的正文，可改写；留空就用原文（框下写着）；页面按码点数先挡超长 | 「会在工程 <名> 的队列里入一条任务」 |
| 驳回 | 待分拣 | **两下** | 必填的理由；去掉首尾空白后是空的、或超长，按钮点不动（服务器仍把关） | 「提交人会看到理由，不能收回」 |
| 追问 | 待分拣 | 一下 | 必填的问题 | — |
| 内部备注 | 任何状态 | 一下 | 必填 | — |

- 8 秒内不点第二下就复原（`ConfirmButton` 的缺省，A-72）；第一下变成「再点一次确认」，那一句用 `onArm` 常显在这一条底下、`onReset` 收掉。
- 追问中的意见只有内部备注，底下一句「在等提交人回话；回了话会回到待分拣」。完结、已驳回的只有内部备注。待分拣而工程已删除的：接受点不动，一句「工程已删除，接受不了：可以驳回，或先放着」。
- 在途时按钮锁住、字换成「正在处理…」；**任何失败常显在那条意见底下**（`Notice tone="error"`，标题和句子来自 `explainFailure`，带请求号的带请求号），409 的同时作废清单（别人刚改了它）。
- 接受成功：那一行换成响应里的意见，底下一句「已入队：任务 <前八位>」和去队列页的链接；响应带 `inspection` 时多说一句「任务说明里有 N 处被脱敏后保存」（`redactedCount`，同入队框）。
- 全程不用浏览器原生弹窗；数值不进页面（颜色、字号只用有名字的类）；768 像素以下行里折成一列、动作区占满宽度。

**失败翻译**（`apps/web/src/lib/failure.ts` 加四个码；这个文件现在 341 行，加完 370 行上下，不超 400）：

| 码 | 标题 | 正文 |
|---|---|---|
| `feedback_not_pending` | 这条意见不在待分拣 | 服务器给了话就照它那句（`saidByServer`，同队列那四个码）；没给是「它可能已经被别人处理过，或者提交人刚留了言。刷新后再看。」 |
| `feedback_item_queued` | 意见已经在队列里 | 「这条意见已经进了队列，不能再追加留言。有新情况请另提一条。」 |
| `feedback_rate_limited` | 提得太快了 | `请 ${waitingTime(retryAfterSeconds)}再试。`＋「提交和追加留言共用同一个间隔。」（秒数照服务器给的，页面不写死 60） |
| `feedback_text_blocked` | 任务说明被拦下了 | 「内容里有像凭据的东西，没有入队，哪里都没有留下。改写后再试。」；`details.hits` 的类型和次数列在旁边（同入队框） |

**空态如实说**：清单取到了是空的——「意见池是空的：还没有人提过意见。」；筛选后没有——「没有符合筛选的意见。」＋「清除筛选」；取失败——常显「意见清单拉取失败」和原因，不显示成「还没有」；还没取到才是「正在取……」。徽章取失败不画（不冒充零），下次轮询再试。

**用户那一侧的页面不做**：四条 user 路由（提交、我的意见、点赞、追加留言）就是留给生产面提案的接口，行为以规格的用户侧各条为准；这一片里它们只被集成测试和端到端直接打。

**页面的文件**（每个 ≤400 行；取数与纯逻辑放 `lib`，页面文件只做装配，同队列页的拆法）：

| 文件 | 一句话职责 |
|---|---|
| `apps/web/src/routes/feedback.tsx` | 路由与管理员的闸（挡板卡）、页面骨架（计数、筛选、清单） |
| `apps/web/src/lib/feedback.ts` | 形状全部来自生成的契约；纯函数：状态、类型、时间线类型的词与色，筛选到查询串，码点数的校验，确认态的那几句，徽章的文案；取数的钩子（60 秒轮询、动作、把响应写回缓存） |
| `apps/web/src/components/feedback/feedback-pool.tsx` | 清单：行的展开与收起、空态、筛选条 |
| `apps/web/src/components/feedback/feedback-row.tsx` | 一条意见：收起的一行与点开后的正文、时间线、队列任务的链接、动作区 |
| `apps/web/src/components/feedback/feedback-actions.tsx` | 四个动作的表单与两步确认、在途与失败常显 |
| `apps/web/src/components/feedback/timeline.tsx` | 时间线（内部备注的醒目底色） |
| `apps/web/src/components/feedback/nav-badge.tsx` | 侧栏项上的徽章（计数那条查询的唯一取数处） |
| `apps/web/src/components/app-sidebar.tsx` | 导航项加一项、项里留徽章的位置（`NavItem` 多一个可省的 `badge`） |
| `apps/web/src/lib/failure.ts`、`lib/feedback.test.ts` | 四个码的翻译；纯函数的单元测试 |
| `apps/web/e2e/feedback.spec.ts`、`feedback-kit.ts` | 走查；定位器与接口小抄（`routeTree.gen.ts` 随新路由文件重新生成、一起提交） |

## 验证

规格 FB-01 到 FB-44 每条的落点。涉及队列的验收用队列规格的测试件（`testing/queue-stage.ts` 的现场与假定时器、`testing/queue-dispatch.ts` 的派出去一条、任务模式的假助手）：假助手按任务说明里的暗号办事，所以**接受时给的文本要带 `FAKE_COMMIT` 或 `FAKE_FAILED`**（改写的任务措辞里带上即可，规则层的检查件不拦它们）。

| 规格 | 验什么 | 在哪一层、哪个文件 |
|---|---|---|
| FB-01 | 十条操作的 `x-auth` 与表一致；路径参数名是 `feedbackId`；`/api/v1/feedback` 下没有第十一条操作 | 契约 `feedback-contract` |
| FB-02 | 缺 `text`、`type` 是 `urgent`、`projectId` 不是 UUID、带 `status`、`liked` 不是布尔、查询串带别的键 各 400；意见数、任务数、事件数不变 | 集成 `feedback-guards` |
| FB-03、FB-08 | 七个旧路径读和写各 404；十条未登录一律 401（带 `X-Forwarded-For` 为回环地址也一样）；带旧的时间戳和签名两个请求头打两条旧机器接口是 404；全程入队用例的调用数是 0 | 集成 `feedback-guards` |
| FB-04 | 四个码每个至少被一条断言打到 | 集成（各文件打到；`feedback-guards` 里汇总断言一遍） |
| FB-05 | 乙对甲看得见、乙看不见的工程提交：201 / 404，404 的正文去掉 `requestId` 后与不存在的编号逐字相等，不含工程名；六条按编号的路由对不存在的编号 404；乙对甲的意见留言、点赞：404 | 集成 `feedback-guards` |
| FB-06、FB-07、FB-22、FB-33 | `pnpm run arch` 通过（意见模块只 import 队列的 `index.ts`；队列不 import 意见） | `pnpm run arch` |
| FB-09 | 单元表驱动：2000 个码点通过、2001 个不通过、全空白不通过、类型词表外不通过；集成：看得见的工程 201、看不见的 404、同一账号连提两条第二条 429（带 `retryAfterSeconds`）、提交后拨 59 秒留言 429、拨到 60 秒再提 201 | 单元 `schemas.test.ts`；集成 `feedback-submit` |
| FB-10 | 提交后读表逐字段对上（两个时间相等、任务与提交为空、赞数 0），`posts` 是空数组，时间线表里没有和正文相同的行；事件一条，`traceId` 等于响应头 | 集成 `feedback-submit`、`feedback-events` |
| FB-11、FB-15 | 甲提两条、乙提一条：各人的清单只有自己的、新的在前；给甲的一条记一条含已知串的内部备注后，`mine`、`replies` 的响应序列化后不含那个串、事件表也不含、分拣清单含；用户侧两条路由的响应形状里 `kind` 没有 `internal` | 集成 `feedback-submit`；契约 `feedback-contract` |
| FB-12、FB-38 | 四种组合各验赞数（真／假 × 已赞／没赞）；同一个请求连发两次赞数只变一次、事件数不变；看不见的人点 404；响应里没有赞的名单；读表核对赞数等于点赞表的行数；同一人并发两次 `liked` 真——真 Postgres 上验，记模块卡 | 单元 `state.test.ts`（两状态的表）；集成 `feedback-likes` |
| FB-13、FB-14 | 追加后时间线多一条 `user`；空正文、2001 个码点各 400；不是提交人 404；表驱动四态各留一条言：待分拣不变，完结、已驳回、追问中回到待分拣且各一条 `reopened` 真的事件、完结的重开后任务编号和合并提交是空；已进队列 409，时间线和事件数不变 | 集成 `feedback-submit` |
| FB-16、FB-17 | 状态词表；十二行逐行允许；「五个状态 × 八个动作 × 三种人」表外全拒；集成：对追问中的接受 409、对完结的追问 409，意见数、任务数、事件数不变 | 单元 `state.test.ts`；集成 `feedback-triage` |
| FB-18、FB-23 | 带改写文本接受：200，`item.status` 已进队列、`taskId` 等于 `task.id`，时间线多一条 `answer`（含工程短名和任务前八位），队列里多一条任务、正文是改写后的；读任务表六个字段逐个对上（`source` 是 `feedback`、优先级 `normal`、判重键 `feedback:<编号>`、触发人是管理员）；不带文本任务正文等于意见正文；只给空白也是；恒拦的检查件 422（带 `details.hits`），意见仍待分拣、任务数不变；脱敏的桩响应带 `inspection.hits`；接受已删除工程的意见 404、入队用例调用数 0 | 集成 `feedback-triage` |
| FB-19、FB-20、FB-21 | 带理由驳回 200、状态已驳回、答复是理由、事件一条；不带理由 400 意见不变；追问 200 追问中，接着驳回 409，提交人留言后待分拣、这时驳回 200；对完结的意见记备注：状态和更新时间不变，时间线多一条 `internal`，事件 `noted` 的键恰是 `itemId`、`actorId` | 集成 `feedback-triage` |
| FB-24 | 意见模块的仓储在写入后抛错：回滚后意见仍待分拣、事件不多、队列里有一条任务；再接受一次 200、`taskId` 是刚才那条、任务数仍是一；并入 FB-18 的恒拦桩 | 集成 `feedback-triage` |
| FB-25 | 事实桩回「已取消」：接受返回的意见已是待分拣、`taskId` 空、时间线里有那条通知、事件 `returned` 一条；真实路径下在途的任务接受后意见是已进队列 | 集成 `feedback-settle` |
| FB-26、FB-30 | 假助手提交并交 `done`，跑一拍到完成：意见完结、`mergeCommit` 是那条合并提交、时间线多一条 `notice` 且含提交号前七位、事件 `completed` 一条（不带 `traceId`、不带 `actorId`）；只交 `done` 不提交：完结、`mergeCommit` 空、通知说没有改动；人在会话页合入同样完结；收场的那一拍跑完意见已变（注入时钟，再拨 10 秒不变） | 集成 `feedback-settle` |
| FB-27 | 直接调 `onTaskSettled` 带一个旧任务的编号、意见指着另一条（或已回到待分拣）：意见不动、事件不多；可达的变体——旧任务在新任务收场之后被重试并完成，意见（指着新任务的那条，或已完结的）不动；回到待分拣后旧任务被重试、再点接受：判重键命中旧任务，意见指回它，任务数不加 | 集成 `feedback-settle` |
| FB-28 | 假助手交 `failed`：回到待分拣、`taskId` 空、时间线多一条 `notice`（含「会有人再看」）、事件 `returned` 一条且 `cause` 是 `failed`；在跑的任务被取消：同上，`cause` 是 `canceled`；计数回到待分拣 | 集成 `feedback-settle` |
| FB-29 | 直写表造三条已进队列的意见，任务分别是完成、失败、在跑；同一个库再 `boot` 一次：`boot()` 返回时前两条已按 FB-26、FB-28 补上，第三条不动（对账在 `composeApp` 里 await，排在 `createApp` 之前）；任务找不到的回到待分拣且通知写明；把队列的回调换成抛错的桩：任务照常收场、意见没动，再 `boot` 一次（不换桩）后补上 | 集成 `feedback-settle`（对账部分） |
| FB-31、FB-32 | 造十条跨两个工程、五种状态：按工程筛只剩那个工程的，按状态、按类型各筛一次，三个同时给；计数不随筛选变；读清单、计数、我的意见时事实桩的调用数是 0；各造两条待分拣、追问中、已进队列，计数是 2 和 2 | 集成 `feedback-triage`（清单与计数） |
| FB-33、FB-34 | 八个事件的 payload 形状里没有正文一类的字段（规格写的是契约测试；事件不在接口文档里，落成对 `payloadSchemas` 的单元测试）；未登录、非管理员打接受 401、403，任务数不变；十条路由里没有 `delete` | 单元 `events.test.ts`；集成 `feedback-guards`；契约 `feedback-contract` |
| FB-35、FB-36 | 八个事件逐场景断言类型、`source`、`subject`、键集合与表一致，六个由人触发的 `traceId` 等于响应头、`actorId` 是操作者，两个平台写的两样都不带；八个名字过 `eventName`；每个事件序列化后不含提交、留言、答复、内部备注的任何一段正文 | 集成 `feedback-events`；单元 `events.test.ts` |
| FB-37 | 仓储在写入后抛错：提交、留言、接受、驳回、追问、备注、任务完成各回滚一次，意见表、时间线表、事件表都没有新行 | 集成 `feedback-events` |
| FB-39、FB-40、FB-41、FB-42、FB-44 | 「端到端」的走查；`pnpm run arch` | 端到端 `apps/web/e2e/feedback.spec.ts`（T-0094）；单元 `apps/web/src/lib/feedback.test.ts`（标签表、筛选串、码点数、徽章文案） |
| FB-43 | —（这一片没有这一页；四条 user 路由在端到端里直接打） | — |

队列那一侧的只增（规格 FB-29 的「回调抛错只记日志，不影响收场」）：

| 验什么 | 在哪 |
|---|---|
| 五种收场（假助手提交并交 `done`、人在会话页合入、代理报失败、连续没有派成、取消）各调用一次 `onSettled`，带的七样逐个对上；**调用发生在事务提交之后**（回调里读表，状态已是收场后的）；不算收场的（转等人、回到在跑、派发、重试、启动对账）不调 | 集成 `queue-on-settled` |
| 回调同步抛、异步拒绝：任务照常收场、事件照发，日志有带任务编号的那一行；没接回调时什么都不发生 | 集成 `queue-on-settled` |
| `taskFactsOf`：六种状态各回一次，七样与表一致；不存在的回 `undefined`；不调会话模块 | 集成 `queue-on-settled` |
| 既有十三个队列集成文件、契约测试一条断言不改（意见模块接进组合根之后，每次收场多一次意见表的查询，结果是没有对得上的行） | `pnpm --filter @nexus/api test:integration` |

其余几层：

| 验的是什么 | 在哪一层 |
|---|---|
| 状态机十二行与表外的全枚举、点赞的两状态表、文本规则（2000／2001／全空白／首尾空白／四字节字符算一个）、限频（同一时刻第二条拒、拨 59 秒拒、拨 60 秒放、被 400 拒的不占窗口）、五句通知（前七位、前八位、没有改动）、两个响应形状的键集合、四个码的常量 | 单元测试，表驱动，不碰数据库 |

- 集成测试住在 `apps/api/src/feedback-*.integration.test.ts`，六个文件加一个契约的：`feedback-guards`、`feedback-submit`、`feedback-likes`、`feedback-triage`、`feedback-settle`、`feedback-events`。公用件 `apps/api/src/testing/feedback-stage.ts`：甲、乙、管理员三个账号加甲建的一个工程（甲是创建者，看得见；乙不在任何组，看不见）、路由小抄、直读三张表和事件表、写入后抛错的仓储、计数的事实桩与入队用例的桩。`boot` 加 `feedback?: ComposeInput["feedback"]`，`QueueOptions` 加 `onSettled?`（换成记数的、抛错的桩，同 `SessionsOptions.onMerged`）。
- **测试怎么不踩前几片的坑**：等任务收场用 `dispatchTask`、`untilThat` 和假定时器的 `fire()`，不睡固定时长；拨表用注入的时钟；起真进程的用例给显式超时并摊开 warn/error（`dumpWarnings`）。
- 真并发那一半（FB-12）要在真 Postgres 上验——记进模块卡。
- L2 的集成预算（420 秒）多六个文件，其中 `feedback-settle` 起真 git 和假助手；超了由编排者再裁分层，不在设计里预留。

### 端到端（规格 FB-44，T-0094）

`apps/web/e2e/feedback.spec.ts` 加 `feedback-kit.ts`（小抄和定位器）：真浏览器、真 cookie、页面自己的源、仓里的假助手（任务模式已开）。用户那一侧的四条路由在用例里直接打接口（`page.request` 或另开一个登录了的 `BrowserContext`）。数据带本轮的时间戳：另起一个账号（照用户组那个用例的做法经 `POST /api/v1/users` 建，不用 `e2e_other`——它必须什么都看不见）、**由这个账号新建工程**（创建者看得见自己的工程，不用配用户组）。

走查（一个串行组，每一步接着上一步）：

1. 那个账号经接口提交一条意见。
2. 管理员打开 `/feedback`：60 秒内徽章出现「待分拣 1」，清单里有它；计数是待分拣 1。
3. 管理员追问一句：清单里它是「追问中」。
4. 那个账号经接口回一句话（真等：离提交满 60 秒之后才发，裁决 6）：60 秒内它回到「待分拣」，徽章跟上。
5. 管理员把正文改写成任务措辞（带 `FAKE_COMMIT`）、点两下接受：它是「已进队列」，带队列任务编号；队列页里多一条任务。
6. 等队列的两拍（派发、收尾，真时间至多 90 秒）：它是「完结」，时间线里有一条带提交号前七位的通知。
7. 那个账号读自己的意见：看得到那句追问、自己的留言和那条通知，看不到管理员中途（第 3 步之后）记的内部备注。
8. 那个账号再提一条（离上一次留言满 60 秒之后）；管理员点两下驳回并写理由：它是「已驳回」；那个账号对它留言（又满 60 秒之后）：它回到「待分拣」。
9. 非管理员登录：侧栏没有「意见」，直接敲地址是挡板卡。
10. 另两条：清单拉取失败如实说；窄窗口下能用。

全程 `watchForMistakes`：没有脚本异常，没有浏览器原生弹窗。意见删不掉，数据留在本轮的库里（每轮从空库起，`e2e/run.ts` 已经这么做）。两段限频的等待是真等（各 61 秒上下，这一条走查约 3 分钟）：窗口是进程内存里的常量，端到端起的是真后端，不为它另开配置项（裁决 6）。

## 卡拆分

两张实现卡，T-0093、T-0094，已经登记，都只依赖本卡。前端不必等后端整张卡：T-0093 的路由声明和重生成的客户端一落，T-0094 就能开工。审查卡等这两张之后由编排者定。

| 编号 | 卡 | scope（tasks.json 的字段） | 依赖 |
|---|---|---|---|
| T-0093 | 实现：意见（后端）。`feedback` 模块骨架、迁移、十条路由、三张表、状态机、八个事件、限频、接受时调入队用例、收场的处置与启动对账；队列模块出口只增两样（`onSettled`、`taskFactsOf`）与五处调用；组合根接线与测试缝；契约产物重生成；测试与两张模块卡 | `modules/feedback/**`、`modules/queue/**`、`apps/api/**`、`packages/api-client/**`、`docs/spec/feedback.md`、`docs/spec/queue.md`、本设计、`tasks.json` | T-0086 |
| T-0094 | 页面：意见分拣。`/feedback`、侧栏一项带徽章、计数、筛选清单、时间线、四个动作、失败翻译四个码、端到端 | `apps/web/**`、`packages/ui-kit/**`、本设计、`tasks.json` | T-0086（走通要等 T-0093 的十条路由和重生成的客户端） |

两张的范围不相交：后端那张不碰 `apps/web`，页面那张不碰 `apps/api`、`modules`、`packages/api-client`（契约产物只由后端那张重生成）。

## 待裁点

每题四样：题面、证据、选项、推荐。2026-12-03 编排者逐题裁决如下，八题全部采纳推荐；正文已按裁决写定，本节留作记录。

### 1. 徽章落在哪

- **题面**：规格 FB-40 到 FB-42、FB-44 说的「顶栏徽章」，在新壳里放在哪。
- **证据**：旧页的徽章在顶栏的「意见池」钮上（规格 R049 的来源）；新壳按 ADR 0004 是「一条固定宽度的侧栏加一条限宽居中的内容列」，`AppShell` 里没有顶栏，每页只有自己的 `PageHeader`。旧的徽章只在打开对话框、点刷新、做完动作时取数，页面刚打开根本不取（规格 FB-42 的来源）。
- **选项**：
  - a. 侧栏的导航项上带徽章（管理员可见，每一页都有），60 秒一刷；分拣页的页头另显示两个带词的数。
  - b. 只在分拣页的页头显示两个数，别的页面没有提示。
  - c. 给外壳加一条顶栏。
- **推荐 a**。b 最省，但管理员在别的页面上得不到提示，旧顶栏那个钮的本意正是「走到哪都看得见」；c 要改 ADR 0004 的布局，为一个小徽章不值。a 的代价是管理员每分钟多一个很小的请求（标签页在后台时库缺省不轮询）。 ← 推荐
- 裁决：a（2026-12-03，编排者）。

### 2. 队列等不等这个回调

- **题面**：`onSettled` 是「叫一声就走」（同 `onMerged`），还是等意见那一头写完再往下走。
- **证据**：`onMerged` 不等待，是因为它那一头要做的事长（重算待发布要跑 git、可能发起一次发布）；意见这一头是两句 SQL 加一条事件。等它落定换来两样：FB-30「收场之后 10 秒内意见跟着变」在测试里是确定的（收场的那一拍或那个请求返回时已经变了，不用轮询等）；关停时在跑的那一拍被等完，不会留下一个还在写的回调。
- **选项**：a. 等（类型 `void | Promise<void>`，队列 `await`，两种错都只记日志）；b. 不等（类型 `void`，意见那一头自己接住 Promise 的拒绝）。
- **推荐 a**。「事务提交之后调、抛错只记日志、不影响收场」三条两种做法都成立，差的只是等不等。 ← 推荐
- 裁决：a（2026-12-03，编排者）。

### 3. 对账时队列里找不到那条任务，`returned` 的 `cause` 写什么

- **题面**：FB-29 要「队列里找不到这条任务（不该发生）的回到待分拣并写明」，但 FB-28 和事件表把 `returned` 的 `cause` 定成 `failed` 或 `canceled` 两个值。
- **证据**：任务的行平台从不删（工程删了行也留着），所以这条路按现状走不到；规格仍要求处置。三种处置里只有它没有对应的 `cause`。
- **选项**：a. `cause` 加第三个值 `missing`（规格事件表和 FB-28 出勘误）；b. 借用 `canceled`、靠通知的句子区分；c. 这一种不发事件。
- **推荐 a**。b 让订阅方读到一句假话；c 让「回到待分拣」这次状态变化没有事件可回放，违背 FB-37 的精神。一个枚举值的事。 ← 推荐
- 裁决：a（2026-12-03，编排者）。

### 4. FB-27 的验收场景按路由走不到

- **题面**：FB-27 的验收是「意见回到待分拣后重新接受（新任务），让旧任务重试并完成：意见仍是已进队列、指着新任务」。照队列现状，这一幕造不出来。
- **证据**：判重键固定是 `feedback:<编号>`，队列的判重只认在途的任务，重试是「失败 → 排队」的一次更新：新任务还在途时重试旧任务，同一个键撞部分唯一索引，队列自己回 409 `queue_not_retryable`（`modules/queue/actions.ts` 的 `retry`，第 5 片实现时定下的）。旧任务只会在新任务也收场之后才重试得了。
- **选项**：
  - a. 状态机的那一句（「通知的任务编号和意见此刻指着的对不上就不动」）用直接调 `onTaskSettled` 验，另验两条走得通的路：旧任务在新任务收场之后重试并完成（意见不动）；回到待分拣后旧任务被重试、再点接受（判重键命中，意见指回它）。规格出勘误。
  - b. 为了造出这一幕，在测试里直写队列表把旧任务改回在途。
- **推荐 a**。b 测的是一条产品里不存在的路。 ← 推荐
- 裁决：a（2026-12-03，编排者）。

### 5. 接受时写给提交人的答复要不要带工程名

- **题面**：规格转移表第 2 行说提交人看得到「已接受，进了哪个工程的队列」。工程名是工程模块的字段，意见模块手里只有编号。
- **证据**：FB-07 写的是「和工程模块只问看不看得见」。工程模块的出口已经有一个只读的 `slugOf(projectId)`（会话模块给合并提交的说明带工程短名用的，A-50），接它不改工程模块一行。不带名字的话句子只能写「已进入这个工程的队列」，提交人在时间线上看到的是一句不含工程名的话。
- **选项**：a. 经组合根再接一个只读出口 `slugOf`，答复写「已进入工程 <短名> 的队列（任务 <前八位>）」；b. 只问 `canSee`，答复不带工程名（FB-07 的字面最严）。
- **推荐 a**。多问的是一个已有的只读查询，零改动；换来规格要的那句话。裁 b 时组合根少接一样、句子换一个，别的不动。 ← 推荐
- 裁决：a（2026-12-03，编排者）。

### 6. 端到端里限频的 60 秒怎么过

- **题面**：FB-44 的走查里同一个账号要提交两次、留言两次，每两次之间隔着 60 秒的限频窗口。
- **证据**：窗口是进程内存里的常量，端到端起的是真后端，没有注入口；发布页的走查为了「两分钟内自己发起来」已经真等过两分钟。给端到端开一个配置项，等于为测试留一个生产没人会调的旋钮（调小就是放松限频）。
- **选项**：
  - a. 真等：照规格用同一个账号，两段等待各 61 秒（等待和「60 秒内徽章跟上」的那几步错开），这一条走查约 3 分钟。
  - b. 加配置项 `FEEDBACK_RATE_SECONDS`（缺省 60，README 登记、启动时校验），端到端把它拨到 1。
- **推荐 a**。多出来的两分钟只在发布前的那一道闸里，文件并跑时墙钟由最长的那一条定。 ← 推荐
- 裁决：a（2026-12-03，编排者）。

### 7. 重开时任务编号和合并提交清不清

- **题面**：完结的意见被提交人的留言重开、回到待分拣，行上的任务编号和合并提交留不留。FB-14 没说；FB-28 对「回到待分拣」明说了清掉任务编号。
- **证据**：接口上 `taskId` 是「意见此刻指着的队列任务」、`mergeCommit` 是「完结那次的合入」——回到待分拣的意见两条都不再成立。留着不出错（处置按状态核对，待分拣的不会被旧任务的通知动到），但接口会报一个待分拣的意见「指着一条任务」。
- **选项**：a. 重开时两个都清（规格 FB-14 补半句）；b. 留着，下一次接受时才被覆盖。
- **推荐 a**。 ← 推荐
- 裁决：a（2026-12-03，编排者）。

### 8. 提交的校验次序：形状先于可见性

- **题面**：FB-09 写「依次查：工程看得见；类型；正文；限频」，FB-13 写「是本人；正文；限频」。本仓的惯例是请求体的形状（含枚举、布尔）由路由先挡成 400，用例看不到不合形状的请求。
- **选项**：
  - a. 形状由路由挡（JSON、键、类型枚举、布尔），**之后的次序照规格**：看得见 → 正文长度 → 限频；留言是本人 → 正文 → 状态 → 限频。唯一差的一步：看不见的工程上类型给错，回 400 而不是 404。
  - b. 严格照规格：路由的形状里类型只认字符串，枚举和长度都挪到用例里、排在可见性之后。
- **证据**：400 不依赖工程在不在，先回它不泄露任何东西；规格的验收里没有「看不见的工程＋形状不合」这样的组合。b 的代价是类型在接口文档里不再是枚举，将来生产面的页面从契约里拿不到三个取值，还要在两处写同一条规则。
- **推荐 a**，规格 FB-09、FB-13 的次序各补半句「形状不合的先由路由回 400」。 ← 推荐
- 裁决：a（2026-12-03，编排者）。

## 不做什么（照规格「明确不做的」）

自动分拣、按类型自动接受、模型预处理后自动接受；分派给人、负责人、团队；自由标签、优先级刻度；满意度打分；自动合并、相似度去重、搜索、导出、翻页；实时聊天、邮件、推送；附件；匿名提交、看别人的意见、替别人留言、撤回或删除自己的意见；按赞数排序；跨机的导出与写回；旧意见库的迁移；用户那一侧的页面；多实例共享的限频；事件投递；按任务定位的队列页入口（队列页现在没有，这一片不加）。

## 遗留（不阻塞本片，记在案）

- **回调失败到下一次重启之间**，那条意见停在已进队列：规格 FB-29 的保证是「回调＋启动对账」，没有要定时的对账。日志里有带任务编号的那一行可查。
- **接受和驳回同时发生**（两个管理员、几毫秒内）：驳回赢了，接受那一头刚入的任务留在队列里（见「接受进队列」第 6 步）。队列页上可以取消；要不要让意见模块调队列的取消，等有人提出。
- **意见回到待分拣后分拣人在队列页重试了旧任务**：意见不会自己跟回去（FB-27 的字面），要在分拣页再点一次接受才指回它；分拣页上看不出「它的旧任务正在重试」（读清单不去问队列，FB-31）。
- **真并发的那一半**（FB-12）要在真 Postgres 上验；进程内的库把请求串行化了。
- **清单不翻页**：意见池长到几百条时再议（规格的初值）。
- **徽章的 60 秒、收场后的 10 秒**都没有实测依据；上线后看。
- **队列页按任务定位的入口**：分拣页的「去队列页」只能到工程那一页，人按编号前八位找。
- `failure.ts` 加完四个码在 370 行上下；再往里加走查要新开文件。

## 编排者裁决（2026-12-03）

文末八道待裁点**全部采纳推荐**，正文按裁决写定；规格的勘误（FB-09、FB-13、FB-14、FB-27、FB-28 与事件表）同批写进 [docs/spec/feedback.md](../../spec/feedback.md)，要求本身不变。

1. 徽章：a——侧栏导航项上带徽章，60 秒一刷；分拣页的页头另显示两个带词的数。
2. `onSettled`：a——队列等它（`void | Promise<void>`），两种错都只记日志。
3. 对账时找不到任务：a——`returned` 的 `cause` 加第三个值 `missing`（规格事件表和 FB-28 出勘误）。
4. FB-27 的验收：a——按队列现状造不出来的那一幕改成按路由走得通的写法（规格 FB-27 出勘误）。
5. 答复带工程名：a——经组合根多接一个已有的只读查询。
6. 端到端的限频：a——真等 60 秒。
7. 重开：a——任务编号和合并提交都清（规格 FB-14 补半句）。
8. 校验次序：a——形状不合的先由路由回 400（规格 FB-09、FB-13 各补半句）。

## 实现后的勘误（2026-12-03，T-0093 实现与独立审查 review-11 之后记下）

后端按本设计落地，独立审查（[review-11-feedback.md](review-11-feedback.md)）零处中级、六处低级都已修，另按编排者裁决加了两条孤儿任务的处置。以下几处和上面写的不一样、或是实现时才定下的，以代码和两张模块卡为准：

- **集成测试是十个文件，不是「验证」写的六个**：`feedback-settle` 拆成 `settle`（收场的处置）和 `reconcile`（对账），`feedback-triage` 拆出 `pool`（清单与计数），审查之后再加 `feedback-text-rules`（文字字段与限频的规矩）、`feedback-orphan`（孤儿任务两条）；队列那一侧另有 `queue-on-settled`。公用件拆成 `feedback-stage.ts`、`feedback-tables.ts`、`feedback-stubs.ts`、`feedback-settle.ts`——都只因 400 行线。
- **点赞的两状态表在集成 `feedback-likes` 里**，不在「验证」写的单元 `state.test.ts`（层级不同，覆盖是有的）。
- **feedback 直接依赖 `@nexus/sessions`**（`codepoints`、`InspectionHit`），「模块边界」的依赖那一行没列；`inspection` 的形状照队列的 `{ hits }`。
- **对队列多用两样（只增）**：只读的 `queuedOfSource(来源)` 和取消用的 `cancelQueued(任务编号, 原因)`（操作者记入队的人）——加上本文写的 `onSettled`、`taskFactsOf` 一共四样，以 `modules/queue/module.md` 为准。
- **「接受进队列」多了收尾、启动对账多了第二步**（审查的观察 a、b，编排者裁决）：入队成功、回头改意见却发现它已被别人处理（撞了驳回或追问）时，当场取消刚入的那条任务，原因「意见已经被别人处理，这次接受作废」，意见不变仍回 409；启动对账时，来源是意见、还在排队、判重键指着的那条意见却不指着它的任务——取消，原因「对账：没有意见指着这条任务」；在途的不动，入队时没记触发人的不动（取消事件按规格要带操作者）。「遗留」里承认的这条路因此收窄成「在途的孤儿任务」。
- **限频的 `take` 多交回时刻、多一个 `giveBack`**（审查 D-02）：留言的限频挪到「核对现状再写」的循环之前，一次请求只查一次；到头来什么都没写的（输了一次竞争、重读后回 409 或 404）把那一格还回去。
- **分拣侧的 `liked` 按调用者自己赞没赞取**（审查 D-01）：`list` 用例多收一个调用者；清单和四个分拣动作都传管理员的编号。
- **文字字段多一条规矩**（审查 D-03）：含 U+0000 不过，回 400，排在限频之前所以不占窗口；六个文字字段都管到。队列入队路由的同病是存量，不在本片。
- **应用日志器多一份序列化**（审查 D-04，全平台的改动，不在本设计范围）：`apps/api/src/http/log-serializers.ts` 给 `err` 键多一条——drizzle 的查询错只留类型、哪张表、SQLSTATE、约束名和调用帧，`message`、`query`、`params` 都不进日志（堆栈第一行带 message，也去掉了）；别的错照 pino 的缺省。
- **测试缝与出口**：`FeedbackOptions.enqueueInternal`；`testing/queue-stage.ts` 多一个 `onSettled`；模块出口多导出 `createFeedbackContext`、`resolveFeedbackDeps`（给集成测试直调）和 `dedupeKeyOf`、`itemIdOfDedupeKey`。
- **驳回、追问的次序是状态闸先于文本**（409 先于 400）；接受照「工程在不在 → 状态 → 文本」。
- **入队用例回 `invalid` 时**：记 error 日志、处理函数抛出去由应用回 500（任务文本先校验过，按读码到不了）。
- **404 的句子字面和「提交」一节不同**（行为合规格）：提交「没有这个工程」，点赞和留言「没有这条意见」——同一条路由上看不见和不存在分不出，规格要的是这个。
- **复核后的两条补充**（2026-12-03，编排者裁决）：改意见那一步没成时不只是 409 才取消——写库失败（500）也在同一个请求里尽力取消刚入的任务（取消也失败只记日志），所以「再点一次接受」是另起一条任务、任务数加一（规格 FB-24 出了带日期的勘误）；启动对账的第二步不碰人工重试过的任务（队列页重试过的 `attempt` 大于 1——撤销的会是人刚做的重试），`queuedOfSource` 回的事实因此多带一样 `attempt`。日志序列化只管最外层的 `err`（查询错若被包在另一个错的 `cause` 里，参数仍会进日志；仓里现在没有这种代码）。
- **复核二的观察三已做掉**（2026-12-03，T-0103）：改意见的事务「提交成了、回执丢了」（真库上连接恰好在提交之后、回话之前断掉）不算没成——catch 里先重读一眼意见，已是已进队列且指着这条任务就是不取消、当写成了往下走（看一眼任务、回 200）；真回滚了才照旧取消再抛（回 500）。「接受进队列」第 6 步的收尾因此是三条：回 0 行重读对不上→409 加取消；事务报错而意见没写成→500 加取消；事务报错而意见已写成→200。进程内的库到不了这一种，用例用包一层的库句柄来造（`dbThatLosesReceiptOnce`）。
- **复核二的观察四记一句，不做**（2026-12-03，T-0106 复核时补）：入队那一步的事务也可能「提交成了、回执丢了」——`enqueueInternal` 在 `accept` 的 try 之外，没有人当场取消：接受回 500，任务已在队列里、意见仍待分拣，入队的那一声叫醒也没叫（`wake()` 排在入队返回之后）。之后的走向：分拣人再点一次接受，判重键命中那条在途的任务、意见指过去、任务数不加（规格 FB-24 原先写的那条路，在这一种上仍成立）；没点的话，队列里本来就有活时下一拍就被派发、做完照合入（同观察 a），队列空着时要等别的入队或操作叫醒派发器，或者下一次启动被对账清扫（只清扫那时还在排队的）。要堵得给队列出口再加一样「按判重键取消在途的那条」（观察二当初建议的形状）；触发条件比观察二窄得多，不做。
- **T-0106 窄复核的另两条（2026-12-03，编排者）**：重读自己失败按「没写成」处置，妥当，不改（没证据不回 200；不取消会把孤儿被派发、做完合入那条更坏的路放回来）——重读失败时现在不单独记日志，排障时只有应用错误那一行带着原来的错，有人踩到再补；观察五（新用例钉不住「指着这条任务」那半个判据）低、补不补都行，先记着。

### 实现后的勘误（页面这一侧，2026-12-04，review-11b-feedback-page.md 的移交项；T-0094 合并时落）

- **钩子单独一个文件**（铁律 8）：`apps/web/src/lib/use-feedback.ts` 放取数与四个动作，`lib/feedback.ts` 只放纯函数（两份 271 + 299 行）；四个失败码的测试在 `lib/failure-feedback.test.ts`（`failure.test.ts` 贴着 400 行线）。文件表里 `lib/feedback.ts` 一行拆成两行，`lib/feedback.test.ts` 一行补一句。
- **确认态那句和失败卡放在时间线下面、动作区正上方**（2026-12-03 截图实弹）：记录一长，放在时间线上头就滚出了视界，人点了底下的按钮却看不到那一句后果。那句按「编号:动作」各记各的，由 `onArm` 常显，`onReset` 只收它自己那一句：哪一颗 8 秒内没点第二下、以及接受或驳回发出去的时候，收它自己那一句（追问、备注不收别颗的，复核 R-01）；行收起、离开清单（动作区卸载）或意见的状态换了的时候，这一条的几句一并收掉（审查 D-01 的修法）。
- **「已入队：任务 <前八位>」只在意见仍是已进队列时显示**：任务收场后这一句不再成立（时间线里有那条通知）；任务当场就收场的（FB-25）不说已入队。
- **多出来两样**：完结且合入过的行下显示「合并提交」（`shortCommit`，前八位，同队列页、会话页的沙盒面板；时间线里的通知是服务器写的前七位——位数不一致是平台既有的）；页头一个「刷新」，重取清单、计数、工程清单、账号清单四条。工程清单、账号清单取失败时，清单上方各有一张常显的报错卡，行里暂写「（工程名取不到）」「（提交人名取不到）」（审查 D-02 的修法）。
- **端到端**：第 3 条里「队列页里多一条任务」拆成两看——接受后立刻问队列的接口（核对正文是改写后的、在途），队列页挪到任务收场之后再看，绕开 T-0107（接受后立刻读工程详情偶发 500）；T-0107 修掉后把「接受后立刻打开队列页、页面里多一条在途任务」加回去。另加第 8 条（把接受接口的回执换成一记 422），真后端给不出 422，同队列页入队被拦的走查。审查之后又补三条，正文在 `e2e/feedback-fixes.ts`、由 `feedback.spec.ts` 末尾登记进同一个串行组（两颗两步确认各管各的那一句；名字取失败的两张卡与刷新重取；做完立刻用响应重画），单跑每一条都自己建现场；提交人的浏览器上下文在 `test.afterAll` 里关。
- **实现时才定的几处**：已驳回用红色标记；动作区四个框同时可见（宽屏两列、窄屏一列）；确认态的钮写着「再点一次接受 / 再点一次驳回」；必填的框空着只锁不标红、超长才挨着框说；时间线的标题「处理记录（旧的在前）」、每条带谁写的；接受撞 404 同时作废工程清单；顶部两个数只订阅计数那条查询的缓存（徽章没挂着时由清单补位）；窄窗口（768 像素以下）里收起的那一行，时间单独占一行、不拼在截断的副标题末尾（审查 D-04 的修法）。
- **编排者对移交项 6、7 的裁决（2026-12-04）**：走查建的工程不删（每轮端到端有自己的数据目录和库，按设计留在本轮，观察 a 的另一半就此定下）；观察（b）（c）（d）各记一句——（d）「合并提交」八位与服务器通知七位的位数不一致是平台既有的，先不统一，有人提再说。
