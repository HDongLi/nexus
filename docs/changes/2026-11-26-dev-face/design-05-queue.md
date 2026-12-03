# 设计：第 5 片——任务队列

| 项 | 内容 |
|---|---|
| 日期 | 2026-11-29 |
| 状态 | 定稿（2026-11-29 编排者审毕；十个待裁点九个照默认采纳，第 4 个改判：脱敏命中进成功体、不另开响应头，理由见「编排者裁决」）。实现照它做，改动走新的变更 |
| 跟着 | [proposal.md](proposal.md)、[规格：任务队列](../../spec/queue.md)（60 条 + 八道裁决，2026-11-29 定稿，不重裁）、[设计 04](design-04-ai-sessions.md)、[审查 04](review-04-ai-sessions.md)、[ADR 0002](../../adr/0002-模块解剖与契约管线.md)、[ADR 0004](../../adr/0004-视觉语言.md)、[ADR 0006](../../adr/0006-模块之间的三种关系.md)、[ADR 0007](../../adr/0007-新建工程的耗时与预算例外.md) |

行为以规格为准。这里记它落在哪些文件、哪张表、哪些契约上，派发器长什么样。规格没写到、实现要拿主意的地方，本文定下并说为什么。

## 模块边界

**新模块 `queue`，住在 `modules/queue/`**（2026-11-29 定；独立的四条理由在规格 Q-50，不重复）。骨架用 `pnpm new:module queue --title <一句话>` 起。

- **对会话模块：ADR 0006 的第一种——调用出口，queue → sessions 单向。** 运行时只调会话出口上的七样（下表）。队列表对会话模块的 `sandboxes` 表建引用约束（`ON DELETE RESTRICT`，不级联）。队列不读会话模块的表，会话模块不 import 队列的任何文件；`pnpm run arch` 的两条规则钉着。派发器不直接碰任何进程：停会话、合入、废弃、发话全是调会话模块的用例，由那边的锁和规矩管。
- **对工程模块：** 只问 `service.canSee`（看不看得见，Q-05、Q-52），组合根接线，同会话模块的接法。不建指向工程表的外键：会话模块没建，工程现在也没有删除。
- **对身份模块：零运行时调用。** 调用者形状同工程、会话模块的 `Caller`。创建人只存编号，不建外键（建过任务的账号照样能删，同规格 A-10 的理由）。
- **对事件日志：** 写库和发事件同一个事务（Q-55）。

**队列调会话模块的七样**，都以「平台自己」这个没有账号的调用方走。精确清单在下面「会话模块要加的几样」，同文抄进 [`modules/sessions/module.md`](../../../modules/sessions/module.md) 的 2026-11-29 补记。

| 会话模块出口 | 队列拿它做什么 |
|---|---|
| `createSandbox(platformCaller(入队的人), projectId, { task }, undefined)` | 派发第一步（Q-17、Q-19） |
| `sendMessage(…, { text }, undefined)` | 派发第二步、继续（Q-17、Q-41） |
| `stopSession(…)` | 取消在跑或等人的任务（Q-39） |
| `mergeSandbox(…)` | done 回执之后（Q-24、Q-27） |
| `discardSandbox(…, { force: false }, undefined)` | 收场处置、死工位回收（Q-35 到 Q-38）。永不带强制：会话模块的强制闸就是「有没有东西可看」的判据 |
| `listSandboxes(platformCaller(), projectId)` | 只在两处用：转等人时按「分支上有没有改动」分开写原因（Q-28）；配额满时数在役的和自己的（Q-20）。它跑 git，是动手的例外 |
| `sandboxSnapshot(sandboxId)`、`sessionReceipts(sessionId, after, limit)` | 新加的两条只读查询（Q-51）。一拍的其余步骤只靠它们 |

**安全约束（规格 Q-51，编排者 2026-11-29 加）**：没有账号的调用方是会话出口上一个带 `unique symbol` 键的对象类型，只有进程内的代码 import 得到那个符号才造得出来；请求体是 JSON，符号进不来。会话模块的路由处理函数只从 `requireUser(c)` 组调用方，没有任何一条路由会造出它。集成测试照规格 Q-51 的那条打：带 `X-Forwarded-For: 127.0.0.1`、乱填 `Authorization`，七条路由一律 401。

### 会话模块要加的几样（只增不改，2026-11-29 设计定下）

动的对象是已验收的第 4 片，所以逐条写清签名和「已有调用方为什么不受影响」。行数现状：`index.ts` 378 行、`repo.ts` 394 行，都贴着 400 的上限，见「遗留」第 2 条。

| # | 加什么（对着现在的代码） | 只增不改的理由 |
|---|---|---|
| 1 | **没有账号的调用方**（`shared.ts`）：`export const PLATFORM = Symbol("nexus.sessions.platform")`；`export interface PlatformCaller { readonly [PLATFORM]: true; readonly behalfOf?: string \| undefined }`；`export type Actor = Caller \| PlatformCaller`；`export function platformCaller(behalfOf?: string): PlatformCaller`；`export function isPlatform(actor: Actor): actor is PlatformCaller` | `Caller` 一字不动。`behalfOf` 是「替谁做的」：平台替人入的队带上入队的人 |
| 2 | **六个用例认它**：`createSandbox`、`sendMessage`、`stopSession`、`mergeSandbox`、`discardSandbox`、`listSandboxes` 的第一个参数从 `caller: Caller` 放宽成 `actor: Actor`。是平台时跳过 `canSeeProject`（规格裁决 5：平台自己没有可见性可判） | 参数类型只放宽：现在传 `Caller` 的调用照样过类型检查，行为不变 |
| 3 | **记法**：`createSandbox` 以平台建时，沙盒行和沙盒会话行的 `createdById` 都是 `null`，拉起的 `cause` 是 `queue`（Q-19）；`sendMessage` 以平台发时，条目的 `senderId` 是 `behalfOf`，没有就是 `null`（Q-17），拉起的 `cause` 也是 `queue`（现在写死 `"message"`）；`stopSession` 以平台调时，带 `behalfOf` 的按人停（原因 `person`），不带的按平台收（原因 `platform`）；`mergeSandbox`、`discardSandbox` 以平台调时停会话的原因是 `platform` | 每一处都挂在 `isPlatform(actor)` 后面，人调的分支一行不动 |
| 4 | **七个事件的 `actorId` 放宽成可省**（`events.ts`）：`sessionCreatedPayload`、`sessionStartedPayload`、`messageSentPayload`、`sandboxCreatedPayload`、`sandboxMergedPayload`、`sandboxConflictedPayload`、`sandboxDiscardedPayload` 的 `actorId: id` 改 `id.optional()`；`sessionStartedPayload.cause` 的枚举加 `"queue"`。发事件的地方「没有操作者就不带这个键」（现在 `insertSessionInTx` 写的是 `row.createdById ?? ""`，空串过不了 uuid，要改成缺键） | 人触发的路径永远带 `actorId`，发出去的事件一个字节不变。只有平台触发的事件才缺这个键。`stopped`、`message.redacted` 两件本来就是可省的，不动 |
| 5 | **拉起链的类型**：`launchPreparedSession`、`Supervisor.launch`、`launchInner`、`AgentHandle` 的 `cause` 类型加 `"queue"`，`actorId` 从 `string` 放宽成 `string \| undefined`；`agent-events.ts` 就绪时发的 `started` 事件缺键不带 | 只放宽。四个现有调用点（建沙盒、启动、发消息、冲突派单）都还传字符串 |
| 6 | **两条只读查询**（`service.ts` 上加两个方法，`repo.ts` 里加对应的读；只读库，不跑 git，不挂路由）：`sandboxSnapshot(sandboxId: string): Promise<SandboxSnapshot \| undefined>`；`sessionReceipts(sessionId: string, after: number, limit: number): Promise<ReceiptRow[]>`。`SandboxSnapshot` 的形状见下 | 纯新增的方法，现有方法不动。`receiptsAfter` 加一个可选的 `sessionId` 过滤（现在的 `filters` 多一个键，不传就是原行为） |
| 7 | **`sandboxes` 加一列 `merged_by_id`**（可空 uuid；`schema.ts` 加一行，迁移一条）：合入记账的事务里写合入的人，平台合的是 `null`。清单接口的 `Sandbox` 十五键不变 | 列可空、接口不变。没有它，队列发不出 `queue.task.done` 里「人合的带合入的人」（Q-24 的事件表） |
| 8 | **出口加表定义**：`index.ts` 加 `export { sandboxes } from "./schema.ts"`，再加第 1、6 条的类型与函数 | ADR 0006 决定 1：队列的外键引用的是出口导出的表定义，不伸进 `schema.ts`。工程模块导出 `projectGroups` 是先例 |
| 9 | **假助手加一个开关**（`testing/fake-assistant.ts`）：`FAKE_TASK_MODE=1` 时，消息里带暗号才照办、不带照旧回声：`FAKE_COMMIT` 在工作目录里写一个文件并提交一次；`FAKE_BLOCKED` 交 `blocked` 回执（再带 `FAKE_ASK` 加一个 ask）；`FAKE_FAILED` 交 `failed` 回执；都没有就交 `done`。回执照平台的说明交：POST 到它环境里 `NEXUS_API_BASE` 的 `/api/v1/receipts`，带 `NEXUS_SESSION_CREDENTIAL` | 缺省关着，第 4 片的集成测试和端到端用的环境里没有这个变量，行为逐字不变。开关走环境变量是规格「未确定」的口径；逐条任务的差别走暗号，是因为端到端全程只有一个助手配置 |

第 6 条的形状：

```ts
export interface SandboxSnapshot {
  sandbox: SandboxRow;              // 记账列原样，含 mergedById
  session: {
    status: "stopped" | "starting" | "running";
    working: boolean;
    lastSeq: number;
    lastExitReason: ExitReason | null;
    lastHumanEntry: { seq: number; at: Date; senderId: string } | null; // 最后一条真人发的消息
    lastAgentEntrySeq: number;                                            // 最后一条代理条目的序号，没有是 0
  } | undefined;
  lastReceiptSeq: number;           // 这个会话最大的回执序号，没有是 0
}
```

为什么是这几样，而不是让队列自己读：队列判「停了没」「在不在处理」「人回没回话」「有没有新回执」全靠它。代理报开始处理那一刻库里没有留痕（`working` 是布尔），所以用「其后有没有代理的条目」当开工的证据。

## 形状

```
浏览器 ──会话 cookie──▶ 访问闸 ──▶ queue 模块 ──┬──▶ 1 张表 queue_tasks
                         │         │            ├──▶ 事件日志（和写入同一个事务）
                         │         │            └──▶ sessions 出口（七样，单向）──▶ 6 张表 / git / 代理进程
                         │         └─▶ 派发器：一个定时器。有活每 10 秒一拍，跑完再约；unref、登记、关停清
                         └─▶ projects 出口：canSee
入队、重试、继续、带沙盒的取消 ──▶ 叫醒一拍
平台启动：会话对账 → 队列对账（在跑的置等人）→ 立刻跑一拍 → 听端口
平台关停：队列清定时器、等在跑的那一拍（≤10 秒）→ 会话收代理进程 → 关库
```

| 住在哪 | 放什么 |
|---|---|
| `modules/queue` | 7 条路由的声明、用例、仓储、1 张表、8 个事件、派发器、平台说明文本、测试 |
| `modules/sessions` | 上面九样（只增） |
| `apps/api` | 组合根接线（`canSee`、会话模块的 `service`、同一个检查件、定时器）；启动顺序里加队列对账；关停顺序里队列排在会话前；契约来源加一行 |
| `apps/web` | 队列页 `/projects/{projectId}/queue`；会话页的沙盒面板加入口、认一个可省的 `session` 查询参数；失败翻译加六个码 |
| `packages/contracts` | 8 个事件名全是三段，`eventName` 现有规则放行 |

## 契约

### 七条路由（规格 Q-01 的表）

| 方法与路径 | operationId | 访问级别 | 请求体 | 成功 |
|---|---|---|---|---|
| `GET /api/v1/projects/{projectId}/queue/tasks` | `listQueueTasks` | user | 无 | 200 `{ tasks: Task[] }` |
| `POST /api/v1/projects/{projectId}/queue/tasks` | `enqueueTask` | user | `{ text, priority?, dedupeKey? }` | 201 `{ task, inspection? }`；判重命中 200 |
| `GET /api/v1/projects/{projectId}/queue/tasks/{taskId}` | `getTask` | user | 无 | 200 `{ task }` |
| `POST …/queue/tasks/{taskId}/cancel` | `cancelTask` | user | 无 | 200 `{ task }` |
| `POST …/queue/tasks/{taskId}/pin` | `pinTask` | user | 无 | 200 `{ task }` |
| `POST …/queue/tasks/{taskId}/resume` | `resumeTask` | user | 无 | 200 `{ task }` |
| `POST …/queue/tasks/{taskId}/retry` | `retryTask` | user | 无 | 200 `{ task }` |

- 入队的请求体是严格对象（多一个键 400，Q-02）：`text` 去掉首尾空白后 1 到 20000 个码点；`priority` 是 low、normal、high 之一，不给是 normal；`dedupeKey` 1 到 128 个码点。码点的数法、上限的常量照会话模块 `schemas.ts` 的写法。
- **脱敏的命中怎么告诉页面**：成功体是 `{ task, inspection? }`，`inspection` 只在脱敏时带，形状同会话模块发消息那条（`{ hits: [{ type, count }] }`，Q-09）。编排者 2026-11-29 改判：设计稿原想放响应头 `x-nexus-inspection`，但会话模块的同一类信息就在成功体里（`{ entry, session, inspection }`），一个平台两种读法页面要写两套；对齐既有做法，规格路由表那一行同步改。拦截走 422 `queue_text_blocked`，`details.hits` 同会话模块发消息的那条。
- `Task` 十七键是严格对象（2026-11-30 T-0043 起，原十六键），生成的契约包是唯一出处。接口上的记法同会话模块：账号编号没有是 `null`（`Session`、`Sandbox` 的 `createdById` 就是可空的 uuid）；字符串没有是空串；时间没有是 `null`。2026-11-30（T-0043，第 5 片审查 D-03）加第十七个键 `waitingReceiptSeq`：触发等人的那份回执的序号，数或 `null`（因别的原因等人的、回到在跑的是 `null`）。
- 清单的次序就是真实处境（Q-16）：没收场的全部在前（排队的按派发次序，其后在跑的，再其后等人的），其后最近 50 条已收场的、新的在前。排序是一个纯函数，见「表」。
- 看不见和不存在回同一句话、同一个 404（Q-05）；任务不属于路径里的工程也是 404。六个失败码在 `codes.ts`：`queue_text_blocked`（422）、`queue_task_closed`、`queue_not_queued`、`queue_not_waiting`、`queue_not_retryable`、`queue_sandbox_gone`（都是 409）。

| 动作 | 状态不对时回 |
|---|---|
| 取消 | 已收场：`queue_task_closed` |
| 置顶 | 不在排队：已收场 `queue_task_closed`，在跑或等人 `queue_not_queued` |
| 继续 | 不在等人：已收场 `queue_task_closed`，排队或在跑 `queue_not_waiting`；沙盒已被废弃 `queue_sandbox_gone` |
| 重试 | 不是失败也不是已取消：`queue_not_retryable`（已完成的也是它——`queue_task_closed` 那一码的说明只管取消、置顶、继续） |

### 旧路由的归宿

| 旧路由 | 去向 |
|---|---|
| R104 清单 | 进内核：`GET …/queue/tasks`。整份读文件改成读库，不翻页 |
| R105 入队 | 进内核：`POST …/queue/tasks`。安检保留；来源和优先级不再由请求自报（Q-02、Q-10、Q-11） |
| R106 人工操作 | 拆成四个有名字的动作：取消、置顶、继续、重试。手改状态和人工收尾不做 |
| R107 全工程聚合 | 退役：给本机端心跳用的，本机端不进新版（规格「明确不做的」） |

四个旧路径一律 404：访问闸对没有声明的路由本来就回 404，模块不写代码（同设计 04）。

## 表

迁移一条：`queue_tasks`。编号见「编排者裁决」第 1 条——加盖和队列本体拆两张卡时，加盖卡先占 `0006_sandboxes_merged_by.sql`，队列表是 `0007_queue.sql`；并成一张卡时队列表就是 `0006_queue.sql`。

**接口上的十六个键对应的列**：`id`、`project_id`、`text`、`priority`、`pinned_at`、`status`、`reason`、`created_by_id`、`source`、`dedupe_key`、`attempt`、`sandbox_id`、`merge_commit`、`created_at`、`dispatched_at`、`finished_at`（2026-11-30 T-0043 起十七个：另有 `waiting_receipt_seq`，见下面「转等人时记两样」那一条；迁移 `0008_queue_waiting_receipt_seq.sql`）。

**派发器的账（不进接口）**：

| 列 | 干什么用 |
|---|---|
| `enqueue_seq` | 入队次序：库在插入那一刻发的号，全表连续递增，只用来分「同一毫秒里」的先后（2026-12-03 T-0044 加，审查 D-07；迁移 `0017_queue_enqueue_seq.sql`） |
| `dispatch_started_at` | 任务说明发出去的时刻。非空而状态还是排队，就是「派发在途」：占着这个工程的在跑位，也是 60 秒就绪窗的起点 |
| `dispatch_failures` | 连续没派成的次数，满了 3 次置失败（Q-21） |
| `idle_since` | 不在处理中的起算时刻（Q-28）。代理报开始处理库里没有留痕，队列自己记：派发完成时置成派发时刻，看到在处理就清空，看到从在处理变不在处理就置成现在 |
| `receipt_seq` | 回执游标：最后处理到哪个序号（Q-33）。发任务说明之前先记下那时的最大序号 |
| `conflict_rounds`、`merge_failures` | 冲突第几轮（Q-27）、合入连续失败几次（Q-24） |
| `waiting_seq` | 转等人那一刻会话的 `lastSeq`，之后才有真人条目才算「有人回了话」 |
| `dispose_sandbox_id`、`disposed_at` | 收场后待处置的沙盒、处置完的时刻。和 `sandbox_id` 分开：重试会清掉后者，前者要留到处置完 |

**约束与索引**：

```sql
-- 判重（Q-12）：同一工程里没收场的任务中，键相同的就是同一件活
CREATE UNIQUE INDEX queue_tasks_dedupe_unique
  ON queue_tasks (project_id, dedupe_key)
  WHERE dedupe_key IS NOT NULL AND status IN ('queued', 'running', 'waiting');
-- 引用约束（Q-51、ADR 0006 决定 1）：引用的是会话出口导出的表定义；不许删，不级联
ALTER TABLE queue_tasks ADD CONSTRAINT queue_tasks_sandbox_id_fk
  FOREIGN KEY (sandbox_id) REFERENCES sandboxes (id) ON DELETE RESTRICT;
-- 同一条约束也给 dispose_sandbox_id
CREATE INDEX queue_tasks_project_status_idx ON queue_tasks (project_id, status);
```

- **判重**（Q-12）：直接插；撞上唯一索引就沿着 `cause` 链认出来（`isUniqueViolation`），回已有的那条、200。应用层不先查，完整性交给库（ADR 0006 决定 4）。不带键的不判重：索引条件里有 `dedupe_key IS NOT NULL`。
- **核对现状再写**（Q-13）：仓储只有一个改状态的入口 `transition(ex, id, from, patch)`，SQL 是 `UPDATE queue_tasks SET … WHERE id = $1 AND status = $2 RETURNING id`。返回空数组就是输了竞争，调用方重读一次再定：HTTP 的动作回 409，派发器跳过这一拍。表外迁移一律拒绝，靠一张纯函数的迁移表（Q-13 的表）在用例层先挡一道，单元测试表驱动。
- **一个写者**（Q-44）：队列表只有队列模块写；HTTP 的动作和派发器都走上面这一个入口。别的模块要入队，调队列出口的入队用例，不写这张表。
- **已收场的不改**（Q-14）：重试是唯一的出口（失败、已取消 → 排队），也走 `transition`。
- **在途任务的排序是一个纯函数** `compareForDispatch(a, b)`（`order.ts`）：置顶的在前、后置顶的先；其次优先级；再次入队早的先。清单和派发器用同一个函数，页面上看到的次序就是派发的次序。SQL 只管取行：在途的全部、已收场的最近 50 条（`ORDER BY finished_at DESC LIMIT 50`）。
  - 2026-12-03 实现记录（T-0044，审查 D-07）：「入队早的先」原先在入队时刻相同时按编号定先后，编号是随机的 UUID，同一毫秒里连着入队的几条次序就不等于入队的先后。加一列库发的入队次序 `enqueue_seq`，只在入队时刻相同时比它；不同毫秒的次序不变。编号不改成 UUID v7：任务沙盒的名字取编号的前 12 位，v7 的前 48 位是时间戳，同一时段建的任务会撞名（A-46）。
- 创建人、来源、状态是平台的账：请求体里出现就 400，请求头、来源地址都不放行任何入队（Q-10）。

## 派发器

**一个对象，`tick()` 是「跑一拍」。** 它不是线程，是一个按需醒来的定时器（规格「写者唯一」一节、Q-45）。住在 `dispatcher.ts`，组合根构造模块时建，`createQueueModule` 把它交出来。

```ts
export interface Dispatcher {
  /** 跑一拍；和在跑的那一拍互斥。测试直接调，不等定时器醒。 */
  runTick(): Promise<void>;
  /** 叫醒：没在跑就立刻跑一拍；在跑就记一笔，跑完只补一拍。 */
  wake(): void;
  /** 没有在跑的一拍时兑现；测试用它等一拍跑完，不睡固定时长。 */
  whenIdle(): Promise<void>;
  /** 关停：清定时器，不再开新的；在跑的那一拍最多等 shutdownWaitMs。不改任何任务的状态。 */
  shutdown(): Promise<void>;
  state(): { scheduled: boolean; running: boolean; wakePending: boolean };
}
```

**不叠拍**（Q-22）：一个 `running` 标志加一个「叫醒」标志。

```ts
let running = false, wakePending = false, stopping = false;
let timer: TimerHandle | undefined;          // 登记着的定时器句柄
let inFlight: Promise<void> | undefined;     // 在跑的那一拍（关停等它）
let busy = false;                            // 库里还有没有没处置完的活

function schedule(): void {
  if (stopping || !busy || timer !== undefined) return;
  timer = timers.set(() => { timer = undefined; void beat(); }, TICK_MS);
}
function beat(): Promise<void> {
  if (running) { wakePending = true; return inFlight!; }        // 在跑：只记一笔
  running = true;
  inFlight = (async () => {
    try {
      do {
        wakePending = false;
        try { await runOneTick(); }
        catch (err) { log.error({ err }, "这一拍没有跑完"); }   // 派发器不因为异常停摆
        busy = await hasOpenWork();   // 一拍最后一个读数：还有活才约下一拍（Q-45）
      } while (wakePending && !stopping);                        // 在跑时被叫醒：只补一拍
    } finally { running = false; inFlight = undefined; }
    schedule();
  })();
  return inFlight;
}
```

- **登记、unref、关停清**：定时器只经构造参数 `timers`（和会话模块同形状的 `Timers`）设与清，真实现每个都 unref（会话模块 `createRealTimers` 的先例）。关停钩子先置 `stopping`、清掉句柄，再等 `inFlight`，封顶 `SHUTDOWN_WAIT_MS`（等待用的定时器也登记）。
- **叫醒的四个入口**（Q-45 加一处）：入队、重试、继续，加上「取消了一条带沙盒的任务」——它的沙盒要下一拍处置，没有未收场的任务时不会有定时器，不叫醒就没人收。
- **一拍里步骤的次序**（Q-46 的「只读库」是它的前提）：

```
runOneTick():
  tickId = 随机编号（进这一拍的每条日志）
  projects = 有在途任务或待处置沙盒的工程          // 只读，一条 SQL
  逐工程（顺序）:
    try projectBeat(project)  catch  log.error({ project, tickId, err })   // 工程级隔离
projectBeat(project):
  ⓪ 处置：每条待处置的任务 → dispose(task)          // 动手：废弃，不带强制
  ① 收尾：每条在跑或等人的任务（按入队先后）→ settle(task)
  ② 处置再来一遍（① 里刚收场的，同一拍就收，不等下一拍）
  ③ 派发：这个工程有在跑的或派发在途的不派；否则取排在最前的那条 → dispatch(task)
```

- **异常隔离与日志限流**（Q-49）：`settle`、`dispatch`、`dispose` 各自包一层，一条任务抛错只跳过它这一拍，日志带 `taskId` 和 `tickId`。限流按「任务编号 + 错误的首行」记次数：前 3 次每次都记，之后每 10 次记一次，行里带着累计次数；这条任务下一拍成功了就清掉它的计数。
- **一拍只读库怎么保证**（Q-46）：`runOneTick` 里能碰 git 和进程的只有四样调用——`createSandbox`、`mergeSandbox`、`discardSandbox`、`listSandboxes`——各自只在 `dispatch`、`settle` 的合入分支、`dispose`、转等人里出现。判「停了没」「在不在处理」只读 `sandboxSnapshot`，不探进程。验收照规格：空队列跑一拍、有在跑没回执的任务跑一拍，git 执行器和进程启动器的调用数都是 0。
- **平台的启动与关停**：组合根在会话模块的 `reconcileAtBoot()` 之后调 `queue.service.reconcileAtBoot()`（Q-48：库里在跑的逐条置等人，原因「平台重启时这个任务正在做」，发 `queue.task.waiting`，`cause` 是 `restart`；排队的不动），然后 `wake()`。置等人时 `waiting_seq` 记会话此刻的 `lastSeq`（每条读一次快照），重启前的旧对话不会被当成「有人回了话」。关停时队列排在会话模块前：在跑的那一拍可能正在调会话模块合入，先等它收手，再收代理进程。

## 派发

**派发是跨拍的两段，不是一拍里等完。** 为什么：规格的状态机（Q-13）没有「在跑 → 排队」，而「代理 60 秒内没就绪」要任务回到排队（Q-21），所以置在跑只能在就绪之后；一拍又不能为一个工程等 60 秒。

| 步 | 做什么 | 不成的时候 |
|---|---|---|
| 备名 | 任务名 `task-<任务编号的前 12 位十六进制>-<尝试次数>`，最长 21 个字符，合会话模块的 `^[A-Za-z0-9_-]{1,40}$` | — |
| 建沙盒（这一步还没有沙盒的话） | `createSandbox(platformCaller(createdById), projectId, { task })`，助手用配置里的第一个（没人替平台点将，同「没点名就用第一个」） | `assistant_unavailable`：原因「要用的助手现在用不了」，启动器一次没调；`quota_exceeded`：先把待处置的收一遍（⓪ 已做），再试一次，仍满就留在排队、原因写配额（不算失败，Q-20）；`existing` 而不是自己的：沙盒名撞了，按一步失败记；抛错：「沙盒没有建起来」，底层原因进日志 |
| 先记账 | 一个事务：`sandbox_id`、`dispatch_started_at = 现在`、`receipt_seq =` 发话前快照里的最大回执序号 | — |
| 发话 | `sendMessage(platformCaller(createdById), projectId, 会话编号, { text: 平台的说明 + 空行 + 任务说明 })` | 检查件拦了：「任务说明没有过安检」；发完再读一次快照，会话没在册：「任务说明没有投进去」 |
| 拍内等就绪 | 每 200 毫秒读一次快照，至多 5 秒（真时间，同会话模块 `awaitExit` 的写法） | 就绪：完成；停了：「代理没有起来」；还在拉起：留在排队，原因「等代理就绪」 |
| 之后各拍 | 只读快照 | 就绪：完成；停了且退出原因是启动超时：「代理 60 秒内没有就绪」；停了的别的原因：「代理没有起来」；过了 60 秒再加 5 秒还在拉起：同启动超时 |

- **完成**是一个事务：排队 → 在跑，记 `dispatchedAt`，原因清空，`idle_since = 现在`，`dispatch_failures` 清零，发 `queue.task.dispatched`。
- **不成**是一个事务：状态还是排队（照样 `transition`，防的是这一拍里被人取消了），原因写明哪一步、第几次，`dispatch_failures` 加一；满 3 次置失败，原因「连续 3 次没有派成：<那一步>」，发 `queue.task.failed`，`cause` 是 `dispatch`。不满 3 次不发事件：规格的八个事件里没有「这一拍没派成」。
- **重试用上一次的沙盒**（Q-21）：不成时 `sandbox_id` 留着，下一拍从「先记账」起重走，不再建；沙盒已经用不了了的例外（读不出来、被人废弃或合入），原因写「沙盒不在了」，连它一起清、下一拍重新建（2026-11-30 T-0041）。人工的重试（Q-42）才清掉它、换新沙盒：任务名带尝试次数，新沙盒不会撞上留在场上的旧沙盒（在役不重名，A-46）。旧沙盒在收场那时按 Q-35 处置过：零提交又干净的已经废弃，有东西的留给人。
- **先记账后动手**：崩在建沙盒和记账之间，留下的是一个零提交的沙盒，人在会话页两下就能废弃；崩在记账和发话之间，下一拍按「会话停了」记一次没派成，再发一遍话。次序反过来才会把同一份任务说明发两遍。
- **在途标记只在话确实发出去之后才留着**（2026-11-30 T-0041，审查 D-01、D-02）：`dispatch_started_at` 非空，当且仅当「说明已发出、还在等就绪」。发话不成、之后各拍读到停了或超时，都是记一次没派成并**清掉**在途标记，下一拍对同一个沙盒从「先记账」起重走一遍（再记账、再发话、拍内等就绪）；「连续 3 次没有派成」数的是真尝试，不是三拍看到同一个失败。原先发话不成只记失败、不清标记，下一拍读到会话在跑就置了在跑，代理手里却没有任务说明。重走时会话还卡在启动中（过了就绪窗那种）先强停再发，免得新说明排在一个起不来的进程后面；代价是上一份没来得及处理的说明留在轨迹里，任务说明会出现两遍。
- **取消抢在记账之前**（T-0041，审查 D-06）：记账对不上现状时，建出来的沙盒记到任务的待处置上（`dispose_sandbox_id`），下一拍收掉，不再是没人认领的孤儿。进程崩在建沙盒和记账之间留下的零提交沙盒仍然没有人指着，收不到（规格 Q-37），不为这一处的毫秒级窗口加认领机制。
- **一个工程同时只跑一条**（Q-15、Q-31）：在跑位由「在跑的」或「派发在途的」占着；等人的不占。
- **发给代理的话由两段拼成**（Q-17、Q-18）。平台的说明是 `prompts.ts` 里的一段常量，对每条任务都一样：

> 你在任务沙盒里：当前目录是这次任务的工作树，改动提交到当前分支。不推送，不变基，不动默认分支。
> 做完、受阻、失败都要交回执：向环境变量 NEXUS_API_BASE 指向的地址 POST /api/v1/receipts，请求头 Authorization: Bearer <环境变量 NEXUS_SESSION_CREDENTIAL 的值>，正文是 JSON：status（done、blocked、failed 之一）、report（200 字以内的结论）、asks（受阻时要人裁决的事，每项 title、不少于两个选项的 options、key）、text（可选，全文）。受阻时把要人裁决的事写进 asks。

说明里没有凭据的值、没有服务器路径，单元测试钉住；集成测试读轨迹里那一条，对着会话凭据的真值和两个配置项的值再钉一次。

## 完成检测与收尾

完成检测只认回执（Q-23）。时间只用来发现「它停了」。下表是「看到什么 → 做什么 → 任务变什么」，自上往下，一行处理完这一条任务这一拍就停：

| 看到什么 | 先决 | 做什么（调会话模块的什么） | 任务变成 | 事件 |
|---|---|---|---|---|
| 沙盒已被合入（`mergedAt` 非空） | 在跑或等人 | 什么都不调：会话模块合入时已经收回（A-54） | 完成，记 `mergeCommit`，原因「沙盒由人合入」 | `done` / `merged_by_person`，`actorId` 是合入的人 |
| 沙盒已被废弃（`discardedAt` 非空） | 在跑或等人 | 什么都不调 | 等人，`stopped`，原因「沙盒已经被废弃，活没有做完」 | `waiting` / `stopped` |
| 新回执 `done` | 会话在处理中 | 等它停下，游标不动 | 不变 | — |
| 新回执 `done` | 会话不在处理 | `mergeSandbox` 回 `ok` | 完成，记 `mergeCommit`，原因「已合入默认分支」 | `done` / `merged`，`receiptSeq` |
| | | 回 `nothing_to_merge` | 完成，原因「代理报告做完，分支上没有改动」；沙盒待处置 | `done` / `no_changes`，`receiptSeq` |
| | | 回 `conflict`（会话模块已经派了解冲突的指令，A-52） | 还在跑，原因「合入撞上冲突（第 n 轮），已让代理解冲突」，轮数加一，游标过这份回执 | 满 5 轮才转等人 `conflict`，原因「冲突 5 轮未解」，发 `waiting` |
| | | 回 `busy` | 下一拍再看，游标不动 | — |
| | | 回 `merge_failed` | 还在跑，原因「合入失败（第 n 次），下一拍重试」，失败数加一，游标不动 | 满 3 次才转等人 `stalled`，原因「合入连续失败 3 次」，发 `waiting` |
| 新回执 `blocked`（Q-25） | 这份回执之后没有人回过话 | 不合入、不废弃，游标过这份回执 | 等人，`blocked`，原因「代理要人裁决」 | `waiting` / `blocked`，`receiptSeq` |
| 新回执 `blocked` | 回执之后已经有人回过话、其后有代理的条目 | 不进等人，游标定在那句回话之后 | 直接回到在跑 | 先 `waiting` / `blocked`，紧接着 `resumed` / `message` |
| 新回执 `failed`（Q-26） | — | 什么都不调，沙盒待处置 | 失败，原因「代理报告失败」 | `failed` / `reported`，`receiptSeq` |
| 没有新回执，会话已经停了（Q-29） | 在跑 | 什么都不调 | 等人：自己退出 `exited`，原因「代理自己退出了，活没有做完」；被人停或被平台收 `stopped`，原因含「被停」；平台重启 `restart`（Q-30，启动对账也走这一行） | `waiting` |
| 没有新回执，空闲满 15 分钟 | 在跑，会话不在处理 | `listSandboxes` 看一眼（这一拍唯一的 git） | 等人 `stalled`：没有改动是「空闲 15 分钟没有交回执，分支上没有改动」；有提交或有未提交改动是「代理停下后没有交回执，分支上有改动」 | `waiting` / `stalled` |
| 等人的任务（Q-32） | 会话里有一条真人条目晚于 `waiting_seq`，其后有代理的条目 | 什么都不调 | 回到在跑，原因清空，游标定在那句回话之后，接着按上面的行处理新回执 | `resumed` / `message`，`actorId` 是回话的人 |

- **读回执**（Q-51 的第二条查询）：`sessionReceipts(会话编号, task.receipt_seq, 50)`，按序号升序逐份处理。一份回执把任务收走（完成、失败）就停；转等人也停。
- **转等人时记两样**：`waiting_seq` 是会话此刻的 `lastSeq`（快照里有），事件里的 `receiptSeq` 是触发它的那份回执。2026-11-30 起记第三样（T-0043，审查 D-03）：任务行上的 `waiting_receipt_seq`，因受阻回执进等人时是那份回执的序号，因别的原因进等人是空；回到在跑（人点继续、会话里回话）和人工重试清空。它不是回执游标 `receipt_seq`（最后处理到哪个序号）。
- **只认之后的回执**（Q-33）：任务行上存游标 `receipt_seq`。三种回到在跑的路各定各的起点：派发完成用的是发话之前记下的最大序号；人点继续，同样在发话之前读一次；人在会话里回了话，从旧游标往后把回执读出来，游标定在「不晚于那句回话」的最后一份。所以代理在就绪那一瞬就交的 `done` 不会被漏掉，重启前交的 `done` 也不会再触发合入。
- **回到在跑就重新数**（2026-11-29 设计定下）：继续或回话让任务回到在跑时，冲突轮数、合入失败数清零。5 轮、3 次数的是「这一回」，人看过一眼之后重新来。
- **收场时沙盒怎么处置**（Q-35、Q-36、Q-38）：收场（完成、失败、已取消）的事务里把沙盒编号记到 `dispose_sandbox_id`，下一拍或同一拍的 ② 处置。处置就是一次不带强制的 `discardSandbox`：它先查强制闸，有东西就直接回、什么都不动，过了闸才强杀会话、杀完再数一遍（2026-11-30 T-0042 改的次序：被拦下的废弃不留副作用，原先写的是「先强杀会话再查强制闸」）。回 `ok` 是零提交又干净，废弃了；回 `unmerged` 是有东西，留给人，记处置完毕、任务上留着 `sandbox_id`；会话正在处理（有人在用它）的这一拍跳过，下一拍再来；抛错也留到下一拍。合入成功的不用队列动手（会话模块已收回），直接记处置完毕。
- **死工位**（Q-37）：按上面的做法，死工位就是「待处置而没处置成的」。认领凭据只有一条：队列自己的任务记录指着谁。人建的、在跑或等人的任务的沙盒，任务记录没有指着它们的待处置项，永远不会被碰，哪怕名字以 `task-` 开头。

## 人工操作

四个动作都是「读一行 → 按它的状态挑动作 → `transition` → 0 行就重读一次，按新状态回 409」。写库和发事件在同一个事务里；调会话模块的用例在事务之外。

| 动作 | 做什么 |
|---|---|
| 取消（Q-39） | 排队中的：直接置已取消。在跑或等人的：先读一次快照拿会话编号，`stopSession(platformCaller(操作者))`（立即回，收尾在会话模块的后台），再置已取消，沙盒记为待处置，叫醒一拍 |
| 置顶（Q-40） | 只对排队的：`pinnedAt = 现在`。再置顶就是再更新一次，它排到其它置顶任务前面 |
| 继续（Q-41） | 只对等人的：先读快照，沙盒已废弃回 `queue_sandbox_gone`；记下最大回执序号；`sendMessage(platformCaller(操作者))`，话是「上次中断了，先看当前分支上已有的进度再接着做。」加任务说明；然后置回在跑，游标是刚才记的那个，`idle_since = 现在`，轮数清零，发 `resumed`，叫醒一拍。发话之后会话没起来也不拦：下一拍按「会话停了」转回等人，原因写明代理没有起来 |
| 重试（Q-42） | 只对失败或已取消的：回到排队，`attempt` 加一，清 `sandbox_id`、原因、`dispatchedAt`、`finishedAt` 和派发器的账；`dispose_sandbox_id` 不动。说明、优先级、判重键、置顶时刻不变。发 `queue.task.enqueued`（`attempt` 大于 1、带 `actorId`），叫醒一拍 |

看得见工程的人都能做（Q-43、裁决 7）。事件记操作者。

## 入队的两扇门

- **路由**（Q-10）：`enqueue(caller, projectId, { text, priority?, dedupeKey? }, traceId)`。来源 `api`，触发人是调用者，优先级不给是 normal。
- **平台内**：`enqueueInternal({ projectId, text, priority, source, dedupeKey?, createdById? })`，队列出口上的用例。优先级必须给（Q-11）；来源是模块名（小写字母、数字、短横线，不许自称 `api`）；触发人有人就给。
- **两扇门都做同样三件事**（2026-11-29 设计定下）：过检查件（方向是进；拦截就什么都不落，内部那扇回 `blocked`）、去首尾空白后按码点数长度、判重。内部那扇也过检查件，是因为事件摘要、意见分拣出来的文字也是人贴进去的；不过的话要到派发时才被会话模块拦下，白占三次派发。
- **判重和写入一个事务**（Q-12）：插入撞唯一索引就回已有的。并发那一半要在真 Postgres 上验（规格「未确定」）。

## 事件

八个事件在 `events.ts`，`source` 都是 `queue`，payload 全是严格对象：发出去之前先过形状，多一个键当场抛（Q-54 靠这道闸，同会话模块）。payload 的键照规格 Q-53 的表，不重复。由人触发的带 `actorId` 和该请求的 `traceId`；派发器发的两样都不带。

| 事件 | 谁发 | `actorId` | `traceId` |
|---|---|---|---|
| `queue.task.enqueued` | 两扇门；重试也发 | 人入的带；平台自己入的不带 | 路由来的带 |
| `queue.task.dispatched` | 派发器 | 无 | 无 |
| `queue.task.pinned` | 置顶 | 操作者 | 带 |
| `queue.task.waiting` | 派发器、启动对账 | 无 | 无 |
| `queue.task.resumed` | 继续（`cause: resume`）；会话里回话（`cause: message`，由派发器发现） | 点继续的人；回话的人 | 继续带；回话不带 |
| `queue.task.done` | 派发器 | 人合的带合入的人 | 无 |
| `queue.task.failed` | 派发器 | 无 | 无 |
| `queue.task.canceled` | 取消 | 操作者 | 带 |

队列调会话模块的用例时，会话模块照常发它的 `sessions.*` 事件（不带 `traceId`；操作者照上面第 3、4 条记）。时间线上两套并存。

## 文件怎么分

每个文件 ≤400 行、`service.ts` ≤300 行（铁律 8）。SQL 只在 `repo.ts` 和 `schema.ts`；`schema.ts` 只为了外键 import `@nexus/sessions`（出口导出的 `sandboxes`），不依赖本模块的别的文件。

| 文件 | 放什么 |
|---|---|
| `index.ts` | 唯一出口：装配、7 条路由的绑定、结果翻话、导出契约、错误码、事件、类型 |
| `routes.ts` | 7 条路由的声明，纯数据 |
| `schemas.ts` | 请求与回应的形状、上限的常量、码点的数法（同会话模块的写法） |
| `codes.ts`、`events.ts` | 6 个失败码；8 个事件与 payload 形状 |
| `service.ts` | 门面：两扇门的入队、清单、读单条、四个动作、对账、`tick`、关停。只做分派 |
| `enqueue.ts`、`actions.ts` | 入队；取消、置顶、继续、重试 |
| `dispatcher.ts` | 定时器、互斥、叫醒、关停、日志限流、一拍的骨架（工程级隔离） |
| `dispatch.ts`、`settle.ts`、`dispose.ts` | 派发两段；收尾状态机；收场的沙盒处置 |
| `order.ts`、`transitions.ts` | 派发次序的比较函数；状态迁移表（纯函数，单元测试表驱动） |
| `prompts.ts` | 平台的说明、继续的说明（常量文本） |
| `repo.ts`、`schema.ts` | 全部 SQL；表定义与外键 |
| `shared.ts` | 依赖的形状、上下文（`emit`）、时长类常量、任务名的生成 |

组合根的接线：`createQueueModule({ db, eventLog, canSeeProject, sessions: sessions.service, inspect: <和会话模块同一件>, timers, log, now })`。队列只认 `SessionsService` 上它用到的那七个方法的类型（`Pick`）。

## 配置

**环境变量零新增**。沙盒配额是会话模块的配置；队列从 `createSandbox` 的结果里读「配额满了」，自己不认那个数。时长和上限都是模块常量，都能从构造参数替换（照设计 04 的分法：测试拨表、换桩）。

| 量 | 初值 | 用在哪 |
|---|---|---|
| 一拍 | 10 秒 | 定时器间隔（Q-34、Q-45） |
| 空闲 | 15 分钟 | 转等人（Q-28） |
| 冲突轮数 | 5 轮 | 转等人（Q-27） |
| 派发不成 | 3 次 | 置失败（Q-21） |
| 合入失败 | 3 次 | 转等人（Q-24） |
| 关停等一拍 | 10 秒 | 关停（Q-47） |
| 就绪窗 | 60 秒，另加 5 秒余量 | 判「没就绪」（Q-21）。60 秒同会话模块的启动超时；余量是等监管器把退出落库 |
| 拍内等就绪 | 至多 5 秒，每 200 毫秒读一次 | 派发的第一拍。新初值：没有它，入队到在跑要等到下一拍，Q-34 的 10 秒就贴线 |
| 任务说明 | 20000 个码点；判重键 128 个码点 | 入队（Q-08、Q-12） |
| 已收场的清单 | 50 条；回执每批 50 份 | 清单、收尾 |
| 页面轮询 | 5 秒 | 页面常量（Q-59） |

## 页面

| 路由 | 谁能看 | 内容 |
|---|---|---|
| `/projects/{projectId}/queue` | 看得见该工程的人（看不见 404，同后端口径） | 标题「任务队列」带工程名；三块从上到下：在途的任务、入队框、最近收场的 |

- **文件路由**：TanStack 的文件路由落在 `apps/web/src/routes/projects/` 下。`$projectId.tsx` 是工程详情，队列页要逃出它的嵌套（否则详情页得开一个 Outlet）：文件名用逃出嵌套的写法，`$projectId_.queue.tsx`（参数名后面跟一个下划线；2026-11-30 订正，原稿写成 `$projectId_.$projectId.queue.tsx` 多了一级，按那个名字落不到这个路径），路径是 `/projects/$projectId/queue`。以生成的 `routeTree.gen.ts` 为准。
- **在途的任务**（Q-57、Q-58）：次序同清单，后端已经排好。每行是状态徽章、说明（长的折叠，点开看全文）、优先级、入队和派发的时间、`reason`（有字就常显）、操作。排队：置顶、取消，点一下。在跑：取消，点两下。等人：继续，点一下；分支上有提交（沙盒清单里 `ahead > 0`）给「合入」，点两下，调会话模块的合入路由；没有提交只给「继续」；取消点两下。最近收场的：失败和已取消的给「重试」，点一下。
- **等人且要裁决的**：那一行下面列出那份回执的 `report` 和 `asks`，旁边「去会话里回话」。页面不解析 `reason`（文案不固定）。2026-11-30 改（T-0043，审查 D-03）：列哪一份由后端定——任务行上记着触发等人的回执序号（`waitingReceiptSeq`），页面按序号只取那一份；序号是空的（因别的原因等人）不列裁决那一块。原先的做法是取这个沙盒最新的一份 `blocked` 回执，任务因受阻进过一次等人、回到在跑、又因为别的原因再进等人时，行上还列着旧回执。
- **失败常显**（Q-57）：任何一处请求失败，原因显示在卡内或那一行下面，常显；拉取失败如实说拉取失败，不显示成「还没有」。
- **三处取数，都走生成的客户端**（Q-56）：任务清单；有带沙盒的在途任务时再取沙盒清单。都 5 秒轮询。2026-11-30 起（T-0043，审查 D-04）回执不再整份取：每条「等人且带着回执序号」的任务 `GET /api/v1/receipts?projectId=…&after=<序号−1>` 取一页、在里面找序号相等的那一条，取到一次就留着（一份回执不会变），没取到照 5 秒一轮再试。原先每 5 秒把整个工程的回执翻完再按 `sandboxId` 挑，1300 份时每轮 6 到 7 个串行请求。
- **入队框**：说明、优先级（缺省 normal）、判重键（折叠起来，可省）。成功就把带回的那条直接画出来（Q-59），脱敏过的话在框下面常显命中的类型和次数；被安检拦下（422）也在框下面常显原因和命中的类型、次数，说明留在框里让人改——拦下的那一条服务器什么都不留，没有脱敏版可画（2026-11-30 订正：原稿写「正文画脱敏版」）；别的失败卡内常显。
- **入口**：会话页沙盒面板的标题行加一个「任务队列」的链接；队列页给回会话页的链接。「去会话里回话」到 `/sessions/{projectId}?session={会话编号}`——会话页认一个可省的 `session` 查询参数预选会话（前端只增）。
- **数值不进页面**（ADR 0004）；两步确认用 ui-kit 的 `ConfirmButton`；失败常显用 `Notice`；全程不用浏览器原生的对话框。
- 失败翻译（`apps/web/src/lib/failure.ts`）加六个码的人话。

## 验证

| 验的是什么 | 在哪一层 |
|---|---|
| 状态迁移表（表外一律拒绝）、派发次序的比较函数、任务名的生成、两段文本的规则、优先级的档、八个事件名与 payload 形状、平台的说明不含凭据的值和路径且含「不推送」、日志限流、各常量的缺省值 | 单元测试，表驱动，不碰数据库 |
| 7 条操作的 `x-auth` 都是 user、路径参数名都是编号、入队的请求体没有 `source`/`status`/`createdById`、四个动作没有请求体的 `status`、`Task` 恰好十六键（2026-11-30 T-0043 起十七键） | 契约测试，读接口文档 |
| Q-03 四个旧路径 404；Q-05 七条路由看不见逐字 404；Q-02 各种形状不合 400 且计数桩全零；Q-06 响应不出路径、失败日志带请求号；Q-51 引用约束拒删、任何请求头都造不出无账号调用 | 集成测试 |
| 入队：逐字段、判重（一个 201 一个 200、取消后再入是新的、不带键不判重）、两扇门的来源和优先级、安检三态、回滚 | 集成测试 |
| 派发：只跑一条、派哪一条、发给代理的两段话、发送人、默认分支不动、创建人为空、任务名前缀、配额满的原因、不成的四种原因（用不了、没建起来、没投进去、没就绪）与三次置失败、重试沿用沙盒、不叠拍、定时器的四条（Q-45）、关停（Q-47）、启动对账（Q-48）、异常隔离（Q-49）、只读库（Q-46） | 集成测试，假助手 + 桩 + 直接调 `tick()` |
| 收尾：Q-23 到 Q-33 逐条的场景，含回执到达、合入的四种结果、冲突 5 轮、合入失败 3 次、空闲 15 分钟的两种原因、进程不在了的两种、继续、只认之后的回执 | 集成测试，注入时钟，回执由假助手交 |
| 工位：Q-35 到 Q-38 的三种收场、不强弃、死工位的回收与四个对照组、会话在处理的不收 | 集成测试，`PROJECTS_ROOT` 指临时目录、真 git、失败桩 |
| 事件：八个事件逐场景断言类型、`source`、`subject`、键集合、`traceId`；不含正文、路径、凭据；六个场景的同事务回滚（Q-55） | 集成测试 |
| 预算：五个写路由和两个读路由的 p95，记模块卡实测 | 集成测试里量 |
| Q-60 的整段走查，全程无原生弹窗。规格里「取消后没有建沙盒」按可观测的口径验：取消之后工程里没有在役的沙盒（用例在任务跑起来之后取消，队列下一拍废弃它） | 端到端（T-0036） |

**测试怎么不踩审查 D-02 的坑**（2026-11-29 设计定下）：

- 起真进程的用例都给显式超时；断言失败时把应用的 warn 和 error 日志摊开进断言的话（kit 已有 `dumpWarnings`）。
- 等条件用 `until` 或 `dispatcher.whenIdle()`，不睡固定时长。拨表只用在时限类的要求上（空闲 15 分钟、就绪窗、一拍 10 秒），拨完手动 `runTick()` 再等它兑现。
- 派发器的测试直接调 `tick()`。定时器的行为另用假定时器验（队列的 `testing/` 里放一份同 `createFakeClockTimers` 的小件），断言挂着的定时器个数。
- 回执到达由假助手触发：集成测试的应用不起监听，`apps/api/src/testing/` 加一个回环桥（`node:http` 起在回环的空闲端口上，把请求转给 `app.request()`），`apiBase` 指过去。只需要回执存在、不验「代理自己交」的用例，仍可用抄来的凭据直接打回执路由。
- 派发拍内的「等就绪」走真时间，构造参数在测试里调成很小。

## 预算

写接口 p95 ≤ 200 毫秒（任务书 §10.3），本片**不需要 ADR 0007 的例外**：七条路由都是纯库。

| 路由 | 预算 | 理由 |
|---|---|---|
| 清单、读单条、入队、取消、置顶、继续、重试 | ≤ 200ms | 纯库。取消在跑的：停会话的用例立即回，收尾在会话模块的后台。继续：发话的用例至多踢一下进程（沙盒会话不抽检出）。沙盒的处置不在请求里，归下一拍 |
| 一拍（只读） | < 100ms | 每个在跑的任务两三条 SQL。空队列一条 |
| 动手的拍 | 另算：派发 ≤ 建沙盒 500ms + 拍内等就绪 5 秒；收尾的合入 ≤ 2 秒；处置 ≤ 废弃 2 秒（强杀至多 5 秒）；转等人那一眼 git ≤ 每个在役沙盒 3 回 | 不在请求路径上，上界照会话模块的实测和预算。工程顺序过，上界是各工程之和 |

数字实现时记进 `modules/queue/module.md` 的「实测」。

## 卡拆分

四张卡，T-0034 起。后端拆两步：**先给会话模块加盖，再做队列本体**。理由：加盖动的是已验收的第 4 片（事件形状、六个用例的签名），该有自己的改动面和一轮第 4 片 234 条集成测试的回归；队列本体再对着一个审过的出口写。并成一张，审的人要同时看两片。

| 编号 | 卡 | scope（tasks.json 的字段） | 验收 | 依赖 |
|---|---|---|---|---|
| T-0034 | 实现：会话模块为队列加盖（后端）。「会话模块要加的几样」九条、迁移 `0006_sandboxes_merged_by.sql`、假助手的任务模式；回归第 4 片 | `modules/sessions/**`、`apps/api/drizzle/**`、`apps/api/src/testing/**` | `pnpm --filter @nexus/sessions test`；`pnpm --filter @nexus/api test:integration`；`pnpm contracts -- --check`（契约不变）；`pnpm --filter @nexus/api migrate:check` | T-0033 |
| T-0035 | 实现：队列本体（后端）。`queue` 模块骨架、迁移 `0007_queue.sql`、7 条路由、派发器、收尾、入队的两扇门、8 个事件、组合根接线、`modules/queue/module.md` | `modules/queue/**`、`apps/api/**`、`packages/api-client/**`、`packages/contracts/**`、`pnpm-workspace.yaml`、`turbo.json` | `pnpm contracts`；`pnpm contracts -- --check`；`pnpm --filter @nexus/queue test`；`pnpm --filter @nexus/api test:integration`；`pnpm verify` | T-0034 |
| T-0036 | 实现：队列页（前端）。`/projects/{projectId}/queue`、沙盒面板的入口、会话页的 `session` 参数、失败翻译、Q-60 的端到端 | `apps/web/**`、`packages/ui-kit/**` | `pnpm --filter @nexus/web test`；`pnpm --filter @nexus/web typecheck`；`pnpm gate:l3` | T-0035 |
| T-0037 | 审查：第 5 片。独立对着规格 60 条复验，产出 `review-05-queue.md` | `docs/changes/2026-11-26-dev-face/review-05-queue.md` | 审查报告里每道论断有验证；复跑复测的数与实现卡的差值有解释 | T-0036 |

前端不必等后端整张卡：T-0035 的路由声明和重生成的客户端一落，T-0036 就能开工（提案「契约写定的那一刻起并行」）。任务书 §10.3 不用补例外。

## 不做什么（照规格「明确不做的」）

手改任意状态和人工收尾；跨工程的队列总览与计数；平台广播群发；意见分拣和完工后写回意见池；生产机信箱；事件规则；职能会话与职权书；并行派发、抢占、定时任务、依赖与子任务；入队后改说明、改优先级、撤置顶；任务说明带附件；给智能体的专用凭据和 MCP 入口；自动催单、产出质量的判断；合入前的评审、合入后的发布；新建工程的脚手架首单；旧队列文件的迁移；清单翻页、搜索、导出；操作系统级的隔离；多实例。

## 遗留（不阻塞本片，记在案）

- 真并发的那一半（Q-12、Q-13）要在真 Postgres 上验；进程内的库把请求串行化了（同第 4 片审查 D-06 的口径）。`migrate:check` 只重放 SQL、不比对 `schema.ts` 与 SQL 的漂移，所以每条迁移都要在集成测试里真跑过表才算数。
- **两份文件贴着行数上限**：会话模块的 `repo.ts` 394 行，加盖要加四五个读（约 50 行）；`index.ts` 378 行，出口要加十来行。`index.ts` 超了就把核心路由的绑定拆成 `bind-core.ts`（`bind-sandboxes.ts` 的先例）。`repo.ts` 超了有两条路，见「编排者裁决」第 6 条。
- **应用层的强退比队列的关停短**：`apps/api/src/main.ts` 的 `SHUTDOWN_GRACE_MS` 是 8 秒，队列关停等一拍是 10 秒，会话模块关停自己的封顶是 21 秒。进程层面 8 秒就强退，后两段的封顶在真进程里到不了。见「编排者裁决」第 5 条。
- 回执到达靠 10 秒一拍的轮询。嫌慢或嫌吵时，让组合根把会话模块「回执落库」那一刻的回调接给队列当闹钟（规格「未确定」里的那条），两个模块仍互不 import。
- 派发在途的任务，接口上显示的是「排队」，`reason` 是「等代理就绪」。真助手启动慢过一个拍内上限时，这个状态会持续一两拍。
- 合入目标是 `main`；第 6 片引入开发分支时跟着改。
- `reason` 是给人看的，页面不解析它。「要裁决的事」靠回执的状态认，不靠原因的字样。
- 七个 `sessions.*` 事件的 `actorId` 从此可省。第 8 片第一个订阅事件的模块要认缺键。
- 真实域名下的端到端留到发布前。

## 编排者裁决（2026-11-29，设计代理的十个待裁点）

十个待裁点各带默认建议。编排者 2026-11-29 裁决：**九个照默认采纳，第 4 个改判**。下文每条的「定稿」即本文口径。

1. **后端拆两张卡，迁移号跟着变**——**采纳默认**。加盖卡占 `0006_sandboxes_merged_by.sql`，队列表是 `0007_queue.sql`。理由同设计代理：加盖动的是已验收的第 4 片，该有自己的改动面和一轮第 4 片集成测试的回归。
2. **合入连续失败 3 次转等人，事件的 `cause`**——**采纳默认** `stalled`，`reason` 写明「合入连续失败 3 次」。
3. **`Task.createdById` 没有时回什么**——**采纳默认** `null`，同 `Session`、`Sandbox` 的记法。
4. **脱敏的命中放哪**——**改判：进成功体，不另开响应头**。设计代理默认放响应头 `x-nexus-inspection`，理由是不用改规格路由表。编排者核过会话模块：发消息的成功体就是 `{ entry, session, inspection }`（`routes-core.ts` 第 165 行），同一类信息在同一平台用两种通道，页面要写两套读法、契约里也多一种非标准的传法。对齐既有做法：入队的成功体是 `{ task, inspection? }`，规格路由表那一行同步改（已在规格里改）。
5. **`main.ts` 的强退定时器**——**采纳默认**：8 秒调到 30 秒，盖住队列的 10 秒和会话模块的 21 秒封顶，落在 T-0035。
6. **会话模块 `repo.ts` 超过 400 行怎么办**——**采纳默认**：先写紧；不够就把架构闸的字面放宽到 `repo-*.ts`，把沙盒面拆出去。编排者核过行数：`repo.ts` 394、`index.ts` 378，设计代理报的数准。
7. **Q-21 末句和 Q-42 的验收字面有出入**——**采纳默认**（人工重试换新沙盒）。读法是对的：Q-21 末句「用的还是那个沙盒」说的是**派发不成后的自动重试**沿用，不是人工重试；规格那句话有歧义，编排者在规格 Q-21 里补了一句。
8. **拍内等就绪的上限 5 秒**——**采纳**，新初值记模块卡「实测」。
9. **队列多调会话模块一样（`listSandboxes`）**——**采纳**。规格 Q-51 写五样，本文六样，多的这样新增的是对既有用例放宽调用方，不是新增会跑 git 的查询。
10. **三处规格没写、本文定的**——**采纳**：平台内那扇入队的门也过检查件；取消带沙盒的任务时叫醒一拍；`blocked` 回执到达前人已回话、代理已开工的不进等人。规格里对应三条各补半句。
