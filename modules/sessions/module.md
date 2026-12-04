# 模块卡：AI 会话核心：会话与轨迹、代理进程、附件、回执、沙盒与合入（sessions）

| 项 | 内容 |
|---|---|
| 名字 | `@nexus/sessions` |
| 一句话 | AI 会话核心：会话与轨迹、代理进程、附件、回执、沙盒与合入 |
| 2026-11-28 | 由模块模板生成。下面每一节都要填实，填不出来的那一节就是还没想清楚的地方 |
| 2026-11-29 | 随开发面重置第 4 片（T-0028）填实：三种会话（主会话、聊天位）的一生、NDJSON 代理进程的监管、发消息与轨迹、附件、完工回执、凭据、安检检查点、启动对账与关停钩子。以 [规格](../../docs/spec/ai-sessions.md) 为准，落在哪见 [设计 04](../../docs/changes/2026-11-26-dev-face/design-04-ai-sessions.md) |
| 2026-11-29 | 随 T-0029 填实：任务沙盒的建（配额、幂等、续挂）、清单（状态现算九态）、合入协议七步（临时树备料 + update-ref CAS 落锤 + 记账失败反向拨回）、冲突派单、废弃（强杀 + 强制闸）、清残对账。沙盒四条路由、`0005` 迁移、`sessions.sandbox.*` 四事件 |
| 2026-11-29 | 随第 5 片加盖（T-0033 设计定下，T-0034 落地）：出口加没有账号的调用方（`platformCaller`、`isPlatform`，住在 `actor.ts`）、两条只读查询（`sandboxSnapshot`、`sessionReceipts`，住在 `snapshot.ts`）、`sandboxes` 的表定义和一列 `merged_by_id`（迁移 `0006`）；六个用例的调用方放宽成 `Actor`，七个事件的 `actorId` 放宽成可省、`started` 的 `cause` 加 `queue`；假助手加任务模式；沙盒面的 SQL 拆到 `repo-sandboxes.ts`。全部只增不改，逐条见文末「第 5 片为队列加的几样」。见 [设计 05](../../docs/changes/2026-11-26-dev-face/design-05-queue.md) |
| 2026-11-30 | 随 T-0042 改两处（第 5 片审查 [D-05、移交项 3](../../docs/changes/2026-11-26-dev-face/review-05-queue.md)）：废弃的次序改成「先判闸、再强杀、杀完再数一遍」，被强制闸拦下的废弃不留副作用（队列那头的后果一并记着）；假助手的 `FAKE_COMMIT` 没东西可提交时退一步交空提交。逐条见「规格没写到、实现时定下的」和文末第 9 条 |
| 2026-11-30 | 第二波（T-0052）只增一处：`SessionsDeps` 多一个可省的 `onMerged`（合入的记账事务提交之后调用，带工程编号和合并提交；组合根把它接给发布模块的自动发布，回调抛错只记日志）；定时器的形状与真实现挪进基础包 `@nexus/timers`，自带的 `testing/timers.ts` 删了 |
| 2026-12-01 | 随 T-0065 加一样：会话可以从清单里**收起**（规格 A-75 到 A-78，产品负责人试用反馈「新建的聊天位、沙盒删不掉」）——第十八条路由 `DELETE …/sessions/{sessionId}`、`sessions` 加一列 `archived_at`（迁移 `0013`，聊天位不重名的索引只管没收起的）、第十一个事件 `sessions.session.archived`；废弃沙盒时连带收起它的会话（A-57 勘误），启动对账补账。只收起、不删记录。停止从 `lifecycle.ts` 搬到 `stop.ts`（只因为行数）。定下的几处见「规格没写到、实现时定下的」里收起那一条，落点见 [设计 04「收起会话」](../../docs/changes/2026-11-26-dev-face/design-04-ai-sessions.md) |
| 2026-12-02 | 随 T-0067 加：**助手存库与管理**（规格 A-07 勘误，[设计 04b](../../docs/changes/2026-11-26-dev-face/design-04b-assistants.md)）——第七张表 `assistants`（主键是短名，迁移 `0015`）、助手管理五条路由（三键清单不变）、规则表 `assistant-rules.ts`、启动配置 `ASSISTANTS` 退成种子、`AssistantConfig` 十三个键、环境变量按名字透传、两个错误码、三个事件、试一下（通用线协议这条路）。清单从此从库读，库是唯一来路。两节见下「助手」「种子」 |
| 2026-12-02 | 随 T-0068 加：**Claude Code 适配器**（设计 04b「适配器：Claude Code」）和适配器的接缝——`adapters.ts` 登记（通用线协议原样搬成 `ndjson`）、`adapter-claude.ts`、拉起那一段拆到 `launch.ts`、线协议加三样（`tool_call` 的摘要、`notice`、`resume_failed`）、续不上换标识重起一次、停止先打断、没就绪就退出时记「最后一句话」、试一下接上 `claude-code`、Windows 上 `.cmd` 垫片经 `cmd.exe /d /c`。两节见下「Claude Code 适配器」「Windows 上的拉起」 |
| 2026-12-02 | 随 T-0078（删除工程，工程规格 P-40）只增一样：`service.projectDeletionCheck(工程编号)`——一句只读查询「这个工程有几个没结束的会话、几个在役的沙盒」，组合根接给工程模块；不跑 git、不起子进程、不挂路由、不判可见性。会话的记录、轨迹、附件的记录、回执、沙盒的记录不随工程删（裁决没让删；第 8 片事件投递接上之后由本模块订阅 `projects.project.deleted` 自己清，待定）。见 [设计 08](../../docs/changes/2026-11-26-dev-face/design-08-project-deletion.md) |
| 2026-12-03 | 随第 8 片安检（T-0095）只增三样：用例 `appendSystemEntry`（给一个会话追加一条系统条目，只收平台自己）、可省的回调 `onMessageInspected`（一条消息落了轨迹之后叫一声）、出口多一个类型 `MessageRedactedPayload`；另按规格 IN-21 收紧命名秘密（报错不是凭据）。**会话模块和队列模块不 import 安检**：检查件照旧是构造参数，由组合根把安检模块的检查件（闸包着规则层）接进来。工程级互斥锁原样搬到 `locks.ts`，只因为行数。既有用例一条断言没改。见 [设计 12](../../docs/changes/2026-11-26-dev-face/design-12-inspection.md)，逐条在文末「第 8 片为安检加的几样」 |
| 2026-12-03 | 随 T-0108 改一处：停一个还没就绪的会话时，代理迟到的 `ready` 不再把状态写回在跑——已请退出（`exitReason` 已置）的句柄上 `applyAgentEvent` 的 `ready`、`turn_start` 不再执行，和「已收尾」对这两种事件一个口径；`turn_end` 和轨迹条目照旧。用例 `apps/api/src/sessions-late-ready.integration.test.ts`（脚本桩拉起器）。见「进程的一生」的「停」、「规格没写到、实现时定下的」；勘误在设计 04 文末 |
| 2026-12-04 | 随 T-0097（数据地图后端）只增两样，见 [设计 13](../../docs/changes/2026-11-26-dev-face/design-13-data-map.md)：读回执那一处对**已删工程放行管理员**（规格 A-83——过滤和 `hasMore` 的探测改问同一个谓词，契约不变；用例 `apps/api/src/sessions-receipts-deleted-project.integration.test.ts`）；假助手的任务模式多两个暗号 `FAKE_PLATFORM`（回执受众是 platform）、`FAKE_TEXT`（回执带一段固定的全文），不带时行为一字不变 |
| 2026-12-04 | 随 T-0107 改一处：清任务分支不用 `branch -D`，换成 `update-ref -d refs/heads/<分支>`（命令只在 `sandbox-state.ts` 的 `deleteBranchArgs` 一处拼；合入收场、废弃、建沙盒的事务失败退场三处共用）——`branch -D` 删分支之外还改写裸仓的 config，改写那一瞬恰好起步的 `git log`（工程详情的 readHead）读不了 config、退 128、页面 500（接受意见后立刻打开队列页偶发撞上）。`update-ref -d` 只删引用，不碰 config；规格 P-25、P-26 和本模块 A-54、A-57、A-58 的字面都不破。用例 `apps/api/src/sessions-sandbox-branch-cleanup.integration.test.ts`（命令账，三条路各钉）。见「规格没写到、实现时定下的」里「清任务分支」那一条；勘误在设计 04 文末 |

## 职责

管「人跟代理的一问一答」：会话（主会话每工程一个、聊天位按名字一个）的一生——建、启动、停、打断、重置；每个会话一个代理子进程的拉起、监管、收尾；对话轨迹的落库与读；附件的流式上传与到期清扫；代理交回来的完工回执。聊天位可以从清单里**收起**（2026-12-01）：记录和轨迹留着，废弃沙盒时连带收起它的会话，启动时把漏掉的补上。凭据（32 字节、库只存散列）在这里铸、随进程结束作废；出进两方向的安检检查点在这里调用（检查件本身是构造参数，第 8 片换模型层时换构造参数）。任务沙盒也在这里：按任务名开一棵 `.sandboxes/` 下的工作树和它自己的会话（代理站在树里干活），合入协议把任务分支并回默认分支（临时树备料、CAS 落锤、失败反向拨回），废弃先判强制闸、再强杀、杀完再数一遍才摘树（被拦下的废弃什么都不动），废弃之后名字可以再用、它的会话收起。

对工程模块的依赖只有三个只读出口（组合根接线）：`projectRepoPath`（裸仓库在哪）、`canSeeProject`（调用者看不看得见）、`slugOf`（短名）。代理进程是平台的孩子：请求触发、有登记可查、关停钩子逐个收掉；唯一常驻的是附件清扫的一个 `unref` 定时器。git 全走工程模块出口的 `createGitRunner`（异步带超时、不读用户配置、身份显式给）。工程模块要反过来问本模块的那一句（删除前有没有挡着的会话或沙盒，2026-12-02）不走 import：形状由工程模块定（`ProjectDeletionChecks.sessions`），组合根把 `service.projectDeletionCheck` 接过去——方向仍是 sessions → projects 单向。

不管：检查件用什么模型（构造参数）；回执的收件箱页面与已读位置（第 8 片）；Claude Code 之外的真助手（一种一个文件，以后进来，各配一份录好的输出样本一致性测试；Claude Code 的适配器 2026-12-02 T-0068 进来了）。

## 公开接口

- `createSessionsModule(deps)` → `{ bindings, service }`：交给应用挂载的东西。
- 用例（`service.`）：

  | 用例 | 做什么 |
  |---|---|
  | `listAssistants()` | 库里有哪些助手、在不在 PATH 上（60 秒缓存，核不起子进程）。2026-12-02 T-0067 起从库读 |
  | `listAssistantConfigs` | 管理员的清单：十三键，按创建时间升序（T-0067） |
  | `createAssistant` / `updateAssistant` / `deleteAssistant` | 登记、改（真变了才写）、删（还有没收起的会话在用 409）；落行与发事件同一个事务（T-0067） |
  | `probeAssistant` | 试一下：拉起、等就绪、发一句、等本轮结束；上界 30 秒；不写库、不发事件（T-0067） |
  | `seedAssistantsAtBoot` | 启动时灌种子：表空才灌、坏的跳过、不抛错（T-0067） |
  | `overview(caller)` | 每个看得见的工程一条：在役的主会话、聊天位数、在役沙盒数、冲突记录数 |
  | `listSessions/createSession/getSession` | 会话的清单、建（主会话并发只成一个、聊天位撞名 409）、一条 |
  | `startSession` | 启动：幂等；抽检出、铸凭据、踢进程；重置为真时先收掉旧进程、换上下文标识 |
  | `stopSession/interruptSession` | 停（立即回 200，收尾在后台）、打断本轮（进程留着） |
  | `archiveSession` | 收起一个聊天位（2026-12-01 T-0065，规格 A-75 到 A-77）：在跑的先走停止那一段，同一个事务里写收起时刻、发事件；已经收起的回原样；主会话、沙盒会话 409 |
  | `sendMessage/readTranscript` | 发消息（先落轨迹再投递；不在跑的自动拉起）、读轨迹三种取法（只读库） |
  | `saveAttachment/cleanupAttachments` | 流式收附件（边读边拒）、清过期的 |
  | `createReceipt/listReceipts` | 交回执（凭据验归属）、读回执（游标 + 可见性） |
  | `createSandbox/listSandboxes` | 建沙盒（配额前置查、幂等回 200、续挂）、清单（状态现算九态） |
  | `mergeSandbox/discardSandbox` | 合入协议七步（冲突派单、CAS 落锤、反向拨回）、废弃（先判闸、再强杀、杀完再数、幂等；被拦下的什么都不动） |
  | `sandboxSnapshot/sessionReceipts` | 两条只读查询（2026-11-29 第 5 片加盖，规格 Q-51）：一个沙盒和它会话的当前状态（记账行加状态、工作态、最后一条人话、最后一条代理条目的序号、最大回执序号）；一个会话某个序号之后的回执。只读库、不跑 git、不判可见性、不挂路由 |
  | `projectDeletionCheck` | 一条只读查询（2026-12-02 T-0078，工程规格 P-40）：一个工程没结束的会话（starting 或 running，哪一种会话都算）有几个、在役的沙盒（没合入没废弃，A-45）有几个。组合根接给工程模块，删除前问一句；只读库、不跑 git、不判可见性、不挂路由 |
  | `subscribeStream` | SSE：先补 `after` 之后的，再订阅新的 |
  | `reconcileAtBoot` | 启动对账：starting/running 一律置 stopped（platform_restart）+ 系统条目 + 删凭据 + 未送达说明；把「沙盒已废弃、会话还没收起」的补记成收起、不发事件（A-78，2026-12-01）；沙盒半边跑 `worktree prune`、删空目录、端掉 `.merge` 残留 |
  | `shutdown` | 关停钩子：清定时器、逐个请退（10 秒宽限、强杀）、等全部落定 |

- **调用方的两种**（2026-11-29 第 5 片加盖）：人（`Caller`）走路由；平台自己（`PlatformCaller`）没有账号，由队列模块用出口上的 `platformCaller(behalfOf?)` 造出来直接调用例。带符号键的对象类型，只有进程内的代码 import 得到那个符号才造得出来——请求体是 JSON，符号进不来；本模块的路由处理函数没有任何一条会造它（规格 Q-51 编排者加的安全约束，旧系统「回环地址当管理员」的口子 B-013 不让它换个样子回来）。`createSandbox`、`sendMessage`、`stopSession`、`mergeSandbox`、`discardSandbox`、`listSandboxes` 六个用例的第一个参数都是 `Actor`（人或平台）：平台时不判可见性（规格裁决 5），记法见文末第 3 条。`behalfOf` 是「替谁做的」。

- 路由（声明在 `routes-core.ts`、`routes-assistants.ts`、`routes-receipts.ts`，纯数据）：

  | 方法与路径 | 访问级别 | 作用 |
  |---|---|---|
  | `GET /api/v1/assistants` | user | 助手清单（三键，不变） |
  | `GET /api/v1/assistants/config` | admin | 助手的配置清单（十三键，按创建时间升序；2026-12-02 T-0067） |
  | `POST /api/v1/assistants` | admin | 登记助手（编号可省；编号被占用 409 `sessions_assistant_taken`；T-0067） |
  | `PATCH /api/v1/assistants/{assistantId}` | admin | 改助手（至少带一个键；真变了才写；T-0067） |
  | `DELETE /api/v1/assistants/{assistantId}` | admin | 移除助手（在用 409 `sessions_assistant_in_use`；T-0067） |
  | `POST /api/v1/assistants/{assistantId}/probe` | admin | 试一下（200 加 `ok` 真假；上界 30 秒；T-0067） |
  | `GET /api/v1/overview` | user | 每个工程的会话一条 |
  | `GET /api/v1/projects/{projectId}/sessions` | user | 清单 |
  | `POST /api/v1/projects/{projectId}/sessions` | user | 建（kind 是 main 或 chat） |
  | `GET /api/v1/projects/{projectId}/sessions/{sessionId}` | user | 一条 |
  | `POST /api/v1/projects/{projectId}/sessions/{sessionId}/start` | user | 启动/重置 |
  | `POST /api/v1/projects/{projectId}/sessions/{sessionId}/stop` | user | 停 |
  | `DELETE /api/v1/projects/{projectId}/sessions/{sessionId}` | user | 收起（2026-12-01，规格 A-75 到 A-77）：只从清单里收起，记录和轨迹留着；主会话、沙盒会话 409 |
  | `POST /api/v1/projects/{projectId}/sessions/{sessionId}/interrupt` | user | 打断 |
  | `POST /api/v1/projects/{projectId}/sessions/{sessionId}/messages` | user | 发消息 |
  | `GET /api/v1/projects/{projectId}/sessions/{sessionId}/transcript` | user | 读轨迹 |
  | `POST /api/v1/projects/{projectId}/attachments` | user | 传附件（multipart） |
  | `GET /api/v1/projects/{projectId}/sessions/{sessionId}/stream` | user | SSE 流 |
  | `POST /api/v1/projects/{projectId}/sandboxes` | user | 建沙盒（同名在役的回 200 已有的） |
  | `GET /api/v1/projects/{projectId}/sandboxes` | user | 清单 + 配额 |
  | `POST /api/v1/projects/{projectId}/sandboxes/{sandboxId}/merge` | user | 合入（冲突 409 带派单结果） |
  | `POST /api/v1/projects/{projectId}/sandboxes/{sandboxId}/discard` | user | 废弃（`force` 旁路强制闸） |
  | `POST /api/v1/receipts` | public | 交回执：访问闸放行，处理函数自己验 `Authorization: Bearer` 会话凭据 |
  | `GET /api/v1/receipts` | user | 读回执 |

## 文件

| 文件 | 放什么 |
|---|---|
| `index.ts` | 唯一出口：装配、路由绑定、导出；沙盒四条、收起一条、助手管理五条的绑定住在各自的文件里，装配共用同一份。出口的转手清单 2026-12-02 挪到 `exports.ts`（只因为行数：index.ts 423 行），index.ts 用 `export *` 原样再转出去 |
| `exports.ts` | 出口的转手清单（2026-12-02 T-0067 从 index.ts 挪出）：不导出 `createSessionsModule`，装配仍在 index.ts |
| `routes-core.ts`、`routes-assistants.ts`、`routes-sandbox.ts`、`routes-receipts.ts`、`routes-contract.ts` | 路由声明，纯数据（二十四条：规格表的十八条加 SSE 流，加助手管理五条——设计 04b） |
| `bind-sandboxes.ts` | 沙盒四条路由的绑定（结果翻话；拆出来是铁律 8 的行数上限） |
| `bind-archive.ts` | 收起那条路由的绑定（2026-12-01 T-0065；拆出来同上） |
| `bind-assistants.ts` | 助手管理五条的绑定（2026-12-02 T-0067；拆出来同上） |
| `assistant-store.ts` | 助手的登记、改、删、清单（设计 04b「用例」；真变了才写、设默认先清后立、在用拦删） |
| `assistant-rules.ts` | 助手的规则表（设计 04b「规则」）：纯函数，路由声明、用例、种子三方共用；固定值的环境变量过安检规则层 |
| `assistant-probe.ts` | 试一下：走适配器拼命令行（工具全关）、拉起、握手、发一句、等本轮结束；上界 30 秒；两种适配器同一条路（claude-code 2026-12-02 T-0068 接上） |
| `assistant-seed.ts` | 启动种子：表空才灌、逐条过规则、坏的跳过不抛错、第一条合格的设成默认 |
| `archive.ts` | 收起（规格 A-75 到 A-77，2026-12-01 T-0065）：第十八条路由的用例，和事务里「写收起时刻、发事件」那一段（废弃沙盒的记账事务也调它） |
| `stop.ts` | 停止（A-17）：读会话与「会话已在手上」两段，收起与停止路由共用后一段。2026-12-01 从 `lifecycle.ts` 原样搬出，只因为行数上限，行为没变 |
| `actor.ts` | 调用方的两种（2026-11-29 第 5 片加盖）：没有账号的调用方（符号键、`behalfOf`）、`isPlatform`、可见性判定（平台不判）、事件与拉起链上的操作者怎么记、停会话的三种请法。不住在 shared.ts 只因为那边贴着行数上限 |
| `service.ts` | 全部用例的门面 + 清扫定时器 + 关停 + 工程级互斥锁的装配；2026-12-03 多一个只收平台自己的用例 `appendSystemEntry`（实现在 `notice.ts`） |
| `lifecycle.ts` | 会话的一生：建、启动、打断、重置；自动拉起与冲突派单走同一条路（停止 2026-12-01 起在 `stop.ts`） |
| `supervisor.ts` | 进程监管器：登记、就绪前队列、收尾序列、停（先打断再请退）、关停。拉起那一段 2026-12-02 T-0068 拆到 `launch.ts`，只因为铁律 8 的行数上限 |
| `launch.ts` | 拉起那一段（2026-12-02 T-0068 从 supervisor.ts 拆出）：铸凭据、先 `prepare` 再调拉起器、写握手、一行输出交给适配器的解析器、续接在标准输入还是在命令行、续不上（`resume_failed`）换标识重起一次；`tapProcess` 是监管器和试一下共用的「标准输出按行交、标准错误留环形缓冲」 |
| `adapters.ts` | 适配器的登记处（设计 04b「适配器的接缝」）：助手表上 `adapter` 列的每一种在这一个；通用线协议原样搬成 `ndjson` 适配器（`parseAgentLine`、`formatCommand` 一个字不变） |
| `adapter-claude.ts` | Claude Code 的适配器（设计 04b「适配器：Claude Code」）：按会话种类拼命令行、握手与打断的控制请求、把它的流式输出翻成平台的事件（映射表逐行照设计） |
| `agent-store.ts` | 条目落库（人的、代理的、系统的）与投递（命令由进程的适配器在投的那一刻翻成行） |
| `reconcile.ts` | 启动对账的会话半边（A-65、A-66）与收起补账（A-78，2026-12-01）；沙盒半边在 `sandboxes.ts` |
| `messages.ts` | 发消息（安检、落轨迹、投递）与读轨迹；2026-12-03 起落了轨迹、推了流之后叫一声 `onMessageInspected`（`notify.ts`） |
| `attachments.ts` | 流式 multipart、过期清扫 |
| `receipts.ts` | 回执入口、凭据校验、带游标的读 |
| `snapshot.ts` | 队列要的两条只读查询（2026-11-29 第 5 片加盖）：沙盒快照的拼装、按会话读回执 |
| `overview.ts`（加一段） | 工程模块删除前要的那一句只读查询 `projectDeletionCheck`（2026-12-02）：两句计数并行问；SQL 在 `repo-sandboxes.ts`（`countSessionsInStatuses`，住在沙盒面只因为 `repo.ts` 贴着行数上限） |
| `sandboxes.ts` | 建沙盒、废弃、清残对账（A-44…A-46、A-56…A-59） |
| `sandbox-state.ts` | 沙盒的现场观察与状态现算九态（A-47、A-48；纯函数表驱动可测）；清任务分支的那条命令 `deleteBranchArgs`（2026-12-04 T-0107，紧挨 `sandboxBranch`，三处清理共用） |
| `merge.ts` | 合入协议七步、冲突派单指令、临时树（A-49…A-55） |
| `inspection.ts` | 九类凭据的规则与单遍跨度消解；2026-12-03 按规格 IN-21 收紧命名秘密（见「安检」一节） |
| `adapter.ts` | 线协议本身：进来的事件（2026-12-02 T-0068 加 `notice`、`resume_failed`、`tool_call` 的摘要）、出去的命令、通用线协议的解析（`parseAgentLine`、`formatCommand`、`LineBuffer`）、适配器的接口 `Adapter`（设计里叫 AssistantAdapter，那个名字 T-0067 给了助手表上的编号） |
| `process.ts` | 缺省拉起器（Windows 上 `.cmd`、`.bat` 经 `cmd.exe /d /c`，强杀走 `taskkill /T /F`）、可执行文件经 PATH 和 PATHEXT 的解析（可用性和拉起共用）、子进程环境白名单。缺省定时器 2026-11-30 原样搬去了基础包 `@nexus/timers` |
| `workspace.ts` | 说会话的检出：`git archive` 成 tar、`tar -x` 解包 |
| `overview.ts` | 助手可用性、清单、总览、单条 |
| `views.ts`、`schemas.ts`、`codes.ts`、`events.ts` | 视图（含 `AssistantConfig` 十三键的映射）、请求/回应形状、失败码、事件 payload 形状 |
| `shared.ts` | 依赖与结果的形状（2026-12-03 多一个可省的 `onMessageInspected`）、上下文（`emit`、独立系统条目）、目录规则；工程级互斥锁 2026-12-03 原样搬到 `locks.ts` |
| `locks.ts` | 工程级的合入/废弃互斥锁（2026-12-03 T-0095 从 shared.ts 原样搬出，只因为行数上限；行为没变） |
| `notify.ts` | 「落轨迹之后的那一声」：`MessageInspected` 的形状和叫回调的那一句（叶子文件，抛错只记日志） |
| `notice.ts` | 给一个会话追加一条系统条目（2026-12-03 T-0095，规格 IN-37）：`appendSystemEntry` 的实现 |
| `repo.ts`、`repo-sandboxes.ts`、`repo-assistants.ts`、`schema.ts` | 这个模块唯一写 SQL 的地方；七张表。会话五张表的读写在 `repo.ts`，沙盒面的九个读写 2026-11-29 挪到 `repo-sandboxes.ts`（第 5 片加盖：`repo.ts` 394 行贴线，队列的三条只读读加不进去），助手表 2026-12-02 住在 `repo-assistants.ts`；接口上仍是一个 `SessionsRepo`（继承另两个），架构闸的字面放宽到 `repo-*.ts`（设计 05「编排者裁决」第 6 条） |
| `testing/fake-assistant.ts` | 假助手（规格 A-27）：行为用环境变量拨，`node` 直接跑；`FAKE_TASK_MODE=1` 开任务模式（2026-11-29 第 5 片加盖：带暗号才照办、照平台的说明交回执）；`FAKE_REPORT_ENV_NAME=<变量名>` 就绪后只报这一个环境变量在不在（2026-12-02，给「试一下」验按名字透传） |
| `*.test.ts` | 规则层、适配器（通用线协议的样本 `adapter.test.ts`；Claude Code 的样本 `adapter-claude.test.ts`、命令行与零件 `adapter-claude-command.test.ts`，2026-12-02 T-0068）、事件名、请求形状、状态现算九态、助手规则表的单元测试 |

## 事件

都走事件日志，`source` 是 `sessions`，subject 是会话编号（沙盒四件的 subject 是沙盒编号，助手三件的 subject 是助手的短名），请求里发的带 `traceId`（等于该请求的请求号；对账与关停发的不带）。要写库的事件和写入在同一个事务里。发出去之前先过 `events.ts` 里的形状，多一个键当场抛——A-68（事件不带正文、路径、凭据）靠这道闸保住。

**七个事件的 `actorId` 自 2026-11-29（第 5 片加盖）起可省**：队列模块以平台自己的身份调本模块的用例，平台自己做的事没有操作者，事件里就不带这个键（缺键，不是空串——空串过不了 uuid）；平台替人做的带上那个人。人触发的路径永远带，已有事件的键集合一个字节不变。`stopped`、`message.redacted` 两件本来就可省；`receipt.recorded` 没有这个键。`session.archived`（2026-12-01 加的第十一个）的 `actorId` 自出生起就可省：队列以平台自己的身份废弃沙盒时连带收起，没有操作者。`started` 的 `cause` 多一个 `queue`（队列带起的）。第 8 片第一个订阅事件的模块要认缺键。

| 事件 | 什么时候发 | payload |
|---|---|---|
| `sessions.session.created` | 会话建成（沙盒会话与沙盒行同一个事务） | `sessionId`、`projectId`、`kind`、`name`、`actorId`（平台自己建的不带） |
| `sessions.session.started` | 代理报就绪、状态翻 running | `sessionId`、`projectId`、`kind`、`actorId`（平台自己带起的不带）、`cause`（person、message、sandbox_conflict、queue） |
| `sessions.session.stopped` | 进程收尾（人停、平台关停、重启对账、启动超时、自己退出） | `sessionId`、`projectId`、`reason`、`exitCode`、`actorId`（人带起的才带：人停、平台替人停、人合入收回、人废弃） |
| `sessions.session.archived` | 收起会话（2026-12-01 T-0065，规格 A-75）：人收的（与写入同事务）；废弃沙盒时连带收的（在废弃的记账事务里，`actorId` 是点废弃的人）。启动补账（A-78）的不发 | `sessionId`、`projectId`、`kind`、`name`、`actorId`（平台自己废弃的不带） |
| `sessions.message.sent` | 用户消息落轨迹（与写入同事务） | `sessionId`、`seq`、`actorId`（发送人；平台自己发的不带）、`attachmentCount`、`redacted` |
| `sessions.message.redacted` | 进方向脱敏（与写入同事务） | `sessionId`、`projectId`、`direction`、`hits`、`actorId` |
| `sessions.sandbox.created` | 沙盒建成（与沙盒行、沙盒会话同一事务） | `sandboxId`、`projectId`、`task`、`branch`、`baseCommit`、`actorId`（平台自己建的不带） |
| `sessions.sandbox.merged` | 落锤记账的事务里 | `sandboxId`、`projectId`、`task`、`mergeCommit`、`commits`、`actorId`（平台合的不带） |
| `sessions.sandbox.conflicted` | 冲突记账的事务里（派单在前，结果进 `resolveDispatched`） | `sandboxId`、`projectId`、`task`、`commits`、`actorId`（平台合的不带）、`resolveDispatched` |
| `sessions.sandbox.discarded` | 废弃记账的事务里（git 摘树在前） | `sandboxId`、`projectId`、`task`、`unmergedCommits`（以强杀之后那一遍清点为准，2026-11-30）、`forced`、`actorId`（平台废弃的不带） |
| `sessions.receipt.recorded` | 回执落库（与写入同事务） | `receiptSeq`、`sessionId`、`projectId`、`sandboxId`、`audience`、`status`、`asksCount`、`emitsCount` |
| `sessions.assistant.created` | 助手登记（2026-12-02 T-0067，设计 04b「事件」）。种子灌进去的不发 | `assistantId`（短名）、`name`、`adapter`、`actorId`（管理员，必有） |
| `sessions.assistant.updated` | 改了、设了默认（真变了才发） | `assistantId`、`actorId`、`changes`：`name`、`isDefault` 记 `{ from, to }`；`command`、`env`、`envNames`、`model`、`effort`、`resume`、`adapter` 只记 `{ changed: true }`（命令里可能带路径、环境变量里可能带值，A-68） |
| `sessions.assistant.deleted` | 助手移除 | `assistantId`、`name`、`actorId` |

订阅：无（SSE 流是模块内的订阅，不是事件日志的）。

## 拥有的表

| 表 | 存什么 |
|---|---|
| `sessions` | 会话行：状态、工作态、助手、上下文标识、退出三列、收起时刻 `archived_at`（2026-12-01 迁移 `0013`，只写一次）。部分唯一索引保「主会话每工程一个」「聊天位名字每工程一个」——后者的条件是 `kind = 'chat' and archived_at is null`：收起之后名字可以再用（A-76） |
| `session_entries` | 轨迹。联合主键 `(session_id, seq)`，序号在会话内从 1 连续；`delivered` 记用户消息投出去没有（对账找「没送达的」全靠它） |
| `session_credentials` | 会话凭据的 SHA-256，散列上唯一。随进程结束（含重启对账）删行 |
| `session_attachments` | 附件的编号、基本名、大小、kind、存盘扩展名；过期清扫按 `created_at` |
| `receipts` | 完工回执。`seq` 是 bigserial 全平台连续递增，就是读接口的游标 |
| `sandboxes` | 任务沙盒：任务名、分支、基线与合并提交、合入的人（`merged_by_id`，2026-11-29 迁移 `0006`：人合的是本人，平台合的是空）、三个时间戳（合入/废弃/撞冲突）。部分唯一索引 `(project_id, task) WHERE discarded_at IS NULL`：在役不重名、废弃后名字可再用。`ahead`、`behind`、`dirty`、`state` 不存库（A-48 现算） |
| `assistants` | 助手配置（2026-12-02 T-0067 迁移 `0015`，设计 04b「表」）：主键是**短名**（不是 UUID：会话行上的 `assistant` 列、路由路径、试用指引都按它认），`adapter` 上有检查约束只许 `ndjson`、`claude-code`；`command`、`env`、`env_names` 是 jsonb；`created_by_id` 只存编号不建外键。「至多一个默认」不建库级约束（设默认是事务里先清后立）。不存任何密钥：`env` 的值过安检规则层，凭据样式的进不来；按名字透传的只存名字 |

迁移：`apps/api/drizzle/0004_sessions.sql`、`0005_sandboxes.sql`、`0006_sandboxes_merged_by.sql`、`0013_sessions_archived_at.sql`、`0015_assistants.sql`（drizzle-kit 生成，`--name` 按卡命名，`migrate:check` 过）。`sandboxes` 的表定义从出口导出（ADR 0006 决定 1：队列的外键引用它，不伸进 `schema.ts`）。

## 进程的一生（怎么监管）

- **拉起**：铸凭据（32 字节 base64url，库只存散列）→ 抽说会话的检出（`git archive` + `tar -x`，里面没有 `.git`）→ 登记 → 踢进程 → 状态 starting。就绪前收下的消息排队，`ready` 一到按序投、逐条置 delivered。60 秒没就绪：强杀、stopped/`start_timeout`、系统条目一条。
- **投递**：在跑的立即投；就绪前的排队；不在跑的先拉起（拉不起来不影响 201，轨迹跟一条「没送达」）。
- **退出**：stdout/stderr 的 close/exit 就是发现（没有轮询探活）。收尾序列：系统条目（超时、中断的轮）→ 置 stopped 记退出三列 → 删凭据 → 发 stopped 事件 → 收工作目录 → 出册。顺序钉死：工作目录的收回排在出册与「落定」之前，紧跟着的重启要先抽新检出（2026-11-29 实弹：停止后的立即重启撞上这把删，tar 在被删的目录里解包，spawn ENOENT）。
- **停**：路由立即回 200，宽限强杀序列在后台走完（10 秒商量不动就 `taskkill /T /F` 强杀整棵树）。请退之后代理的事件里 `ready`、`turn_start` 两种不再执行（2026-12-03 T-0108，见「规格没写到、实现时定下的」）。
- **关停**：应用的进程生命周期钩子调 `service.shutdown()`：逐个请退、等全部落定（封顶宽限×2+1 秒，坏桩不吊死关停）。
- **启动对账**：库里 starting/running 一律置 stopped/`platform_restart`、系统条目、删光凭据、`delivered=false` 的各补一条「未送达」（不自动重投）；对话一条不少。再发消息自动续上（A-23 同一条路）。之后把「沙盒已废弃、会话还没收起」的补记成收起，不发事件（A-78，2026-12-01）。

## 助手（2026-12-02 T-0067，设计 04b）

**库是唯一来路**（规格 A-07 勘误）。清单从 `assistants` 表读；启动配置 `ASSISTANTS` 退成首启的种子（见下「种子」）。管理员在设置页增改、存库（页面归 T-0069）。

- **谁能用、谁能看**：所有登录的人看得到三键清单（`GET /assistants`，恰好三个键不变），建会话、启动会话时谁都可能点名任何一个助手（不分用户组）；只有管理员看得到配置、能增改删和试（五条 admin 路由，访问闸拦在处理函数之前）。
- **解出助手的次序**：启动请求点名的 > 会话行上记的 > 默认的那条（`is_default`）。一条默认都没有时退回创建时间最早的一条。
- **规则**（`assistant-rules.ts`，纯函数；路由声明、用例、种子三方共用）：编号 `^[A-Za-z0-9_-]{1,40}$`；名字去首尾空白 1 到 64 个码点；`adapter` 二选一（省略按 `ndjson`）；命令 1 到 64 个参数、每个 1 到 4096 字符，**每个参数是单行、没有控制字符**（U+0000 到 U+001F、U+007F——命令要经 `cmd.exe` 走，换行会截断）；`claude-code` 的命令恰好一项（旗标平台自己拼）；固定值的环境变量至多 64 项、名字 `^[A-Z_][A-Z0-9_]*$`、不以 `NEXUS_` 开头（平台给的三样不许盖）、值不含控制字符、**值过安检规则层（九类凭据模式）——命中回 400**，话是「这里不存密钥：把它放进运行平台那个账号的环境变量，名字填到『按名字透传』」；按名字透传至多 32 个、不重复、同式子；模型可省或空串、不含空白、至多 120 字符；用力程度五档之一或空串；`resume` 缺省真，`claude-code` 明写 false 是 400。**这个适配器用不上的键带了就 400**：`ndjson` 带 `model`、`effort`（空串不算带了——换适配器之后清掉原来的值要给空串）。
- **平台不存任何密钥**（设计 04b 待裁点 1）：按名字透传的变量，拉起时从平台进程自己的环境里取值（`buildAgentEnv`），取不到的记一行警告（只有名字）后跳过。值不进库、不进接口、不进事件、不进日志——集成测试配一个已知串走完登记、读、改、试一下、删，全部响应正文、事件表、内存日志都不含那个串（`sessions-assistants.integration.test.ts`）。
- **真变了才写**：改助手照服务器模块的做法，比较并交换（`UPDATE … WHERE 列 IS DISTINCT FROM 新值 … RETURNING`），没变回 200、不写、不发事件；`updated_at` 跟同一条语句走。`envNames` 存的时候排序（次序不讲究）。
- **默认**：新建时 `isDefault` 省略为假；**表里一条默认都没有时，第一条新建的自动是默认**。设某一条为默认是一条事务里先清后立；并发两个请求的输家重读后回 200。取消默认（`isDefault: false`）之后表里可以一条默认都没有——这时「没点名」退回创建时间最早的那条。
- **删除的闸**：还有没收起的会话在用它（`sessions.assistant` 等于它、且 `archived_at` 为空）回 409 `sessions_assistant_in_use`。不建外键（已有的会话行里 `assistant` 可以是空串）。
- **编号被占用** 409 `sessions_assistant_taken`（撞主键，应用层不先查后写）。新建时编号省了平台铸一个（`a-` 加十二位十六进制）。
- **试一下**（`assistant-probe.ts`，设计 04b 待裁点 10）：`POST /assistants/{id}/probe`，管理员专用，同步。照和生产一样的路走：拼环境（`buildAgentEnv`，不铸凭据、不给会话编号）、拉起器、等就绪、发一句「只回复一个字：好」、等本轮结束——但不写库、不发事件、不登记进监管器。通了回 `{ ok: true, latencyMs, reply }`（回话至多留 200 个码点）；不通回 `{ ok: false, reason }`，三句人话：「30 秒内没有就绪：找不到命令，或者起不来」「等模型的回话超时」「这种助手还没接进来，试一下」。`reason` 里不带服务器路径和底层报错原文，原文连同请求号写日志。**单次上界 30 秒**（ADR 0007 式的预算例外：低频、同步语义值得保），到点 `forceKill` 收进程；`SessionsDeps.probeTimeoutMs` 可拨。T-0068（2026-12-02）起走适配器：两种适配器同一条路，`claude-code` 的握手在它自己的适配器里；这一轮报了「代理报错」的（没登录、连不上接口）回第四句人话「代理连不上模型：…」，「这种助手还没接进来，试不了」只留给助手表上写着没登记的适配器那一种兜底；命令行由适配器拼（Claude Code 工具全关、不带续接），要看标准错误的适配器不通时它标准错误的末尾也进日志。
- **拉起器接住 `error` 事件**（`process.ts`，2026-12-02）：`spawn` 拉不起来（可执行文件不在）回的是异步的 `error`、没有 `exit`，原先是未捕获异常、后端整个挂掉。现在按「进程退出了、退出码 null」处理，`LaunchedProcess.onExit` 的回调多一个可选的底层原因。这是设计 04b 待裁点 13 的第 ① 处，T-0067 为了「试一下指向不存在命令的助手」先落了它；第 ② 处（Windows 的 `.cmd` 垫片经 `cmd.exe /d /c`）T-0068 落了，见下「Windows 上的拉起」；拉不起来的那一次，监管器把底层原因连同会话编号记一行警告。

## 种子（2026-12-02 T-0067，设计 04b「和启动配置的关系」、待裁点 9）

- **启动配置 `ASSISTANTS` 退成初始种子**：平台启动时（组合根，排在迁移之后、对账之前）助手表是空的、配置非空，就灌一次；之后库是唯一来路，配置不再被读。产品负责人的话是「不要靠环境变量」：种子灌完环境变量就退场，界面上每一条都能改能删，没有「只读的幽灵条目」。
- **灌法**（`assistant-seed.ts`）：逐条过「助手」一节的规则，**一条一个事务**（坏的那一条不许连累别的——Postgres 里一条语句失败整个事务就废了，2026-12-02 集成测试实弹）；不合格的跳过并记一行警告（带编号和原因；命令、环境变量的值不进日志），其余照灌，**不抛错**。同一份配置里编号重复的第二条按不合格跳过。**第一条合格的设成默认**；创建人是空；种子灌进去的**不发事件**（没有操作者，启动时也没有请求号）。
- **表不空**：配置不读，记一行信息「助手表已有记录，忽略启动配置里的助手种子」——只在真有种子要忽略时才记。
- **`config.ts` 只查「是合法的 JSON 数组」**：不是就当空、不抛（`loadConfig` 不再有「不合法就抛」的断言）。要给人看的那句警告由 `main.ts` 记（`assistantsSeedProblem`）。
- **代价只有一条边**：管理员把助手**全删了**再重启，环境变量里那份会回来。一个助手都没有的平台本来开不了会话，删到空是罕见状态；要它不回来就把环境变量也去掉。
- **三处用法怎么跟**：试用启动器（`tools/trial-mode.ts`）不用改——每次新的数据目录第一次启动都灌一遍，用户自己设的那份赢；端到端（`playwright.config.ts`）不用改——每轮新数据目录；集成测试（`boot({ assistants })`）语义是「换成这一份」：测试现场先清后灌（`apps/api/src/testing/kit.ts`：给了清单就先 `delete from assistants`，产品代码不动）。
- **种子的形状沿用旧的**：`{ id, name, command, resume?, env? }`，没有 `adapter` 的按 `ndjson`；多写的键忽略。

## Claude Code 适配器（2026-12-02 T-0068，设计 04b「适配器的接缝」「适配器：Claude Code」）

一种助手一个适配器，登记在 `adapters.ts`，助手表上的 `adapter` 列挑一个。通用线协议原样搬成 `ndjson` 适配器（假助手和测试里的线协议一个字不变）；Claude Code 的在 `adapter-claude.ts`。接口 `Adapter`（`adapter.ts`；设计里叫 AssistantAdapter，那个名字 T-0067 给了助手表上的编号、页面在用）：`id`、`resumeAtLaunch`、`prepare`（拉起之前拼命令行）、`handshake`（拉起后先写的几行）、`formatCommand`（平台的命令翻成一行）、`interruptLine`、`createParser`（一个进程一个、带状态）、`wantsStderr`；实现时多了一样 `interruptBeforeStop`（见下「停止」）。

- **命令行由平台按会话种类拼，不进管理员的配置**（`claude-code` 的命令恰好一项，就是可执行文件）：共用的旗标 `-p --input-format stream-json --output-format stream-json --verbose --permission-prompts none --setting-sources "" --strict-mcp-config`；说会话加 `--tools "Read,Glob,Grep"`（只读三件），沙盒换成 `--permission-mode bypassPermissions`，试一下 `--tools ""` 且不带续接、可选项里只带模型；`[--model M] [--effort E]` 留空就不带；首次启动 `--session-id <上下文标识>`，有轨迹 `--resume <上下文标识>`。平台的上下文标识就是它的会话编号，一一对应，不另存（设计 04b 待裁点 3）。
- **一个常驻进程、流式输入输出**：拉起后先写 `control_request initialize`，它的 `control_response`（`request_id` 带平台的前缀 `nexus-init-`）就是就绪；每轮消息到达后它交一行 `system/init`，翻成开始处理（不等第一条消息时一行都没有，所以不能当就绪）；`result` 翻成本轮结束。一行输出可以翻几个事件（一个 `assistant` 行一个内容块；`user` 行里每个 `tool_result` 块一件）。映射表逐行照设计：思考块、正文块原文照存（A-34）；工具调用开始带平台派生的一行摘要（至多 200 个码点：读写改给工作目录下的相对路径、Bash 给命令首行、别的给入参的 JSON——待裁点 12）；工具结果字符串原样、块数组取 text 块拼起来；被拒的那行不单独翻，本轮结果里 `permission_denials` 非空时本轮结束处记一条「有 N 个动作因权限被拒」；`is_error` 的 result 另记「代理报错：…」（取 `errors` 第一项或 `result` 首行，至多 200 个码点；`terminal_reason` 是 `aborted_streaming` 的是被打断，不记）；`api_retry` 记「模型接口在重试（第 N 次：类别）」；几千行 `thinking_tokens`、`status`、不认识的类型一律忽略，不认识的进日志且同一种只记一次。合成的 `user` 文本行一律不翻；**合成的 `assistant` 行（接口出错的那句，`is_api_error_message`）也不翻**——同一句话随 result 进「代理报错」，实现时定的。
- **保险**：解析器自己记着在一轮里没有；工作态为假时收到属于一轮的输出行，先翻一个开始处理。
- **续接、重置、续不上**（规格 A-19、A-20）：重置换的新标识走首次启动那条（`--session-id`）。续不上（它回 `No conversation found with session ID` 那一行 result，翻成 `resume_failed`）：监管器记一条系统条目「接不上原来的对话，从这里重新开始。」、换新标识、沿用同一个检出（旧进程一条消息都没处理过）重起一次，**只一次**（重起的进程带着 `retriedResume`）。旧进程按内部重试收场：状态不翻 stopped、不发 stopped 事件、不收检出、凭据删掉重铸——对外面看这是一次启动。
- **打断**：写 `control_request interrupt`（编号前缀 `nexus-interrupt-`），回应不理，紧跟的合成 `user` 文本行丢掉，被打断的 `result` 只翻本轮结束；进程留着（A-18 的本义）。
- **停止先打断再请退**（设计 04b「停止」）：声明了 `interruptBeforeStop` 的适配器（今天只有 Claude Code）在请退之前先写打断，至多等 300 毫秒让它把这一轮收掉（实测打断 6 毫秒回、结果行 9 毫秒到），再走现有的请退、宽限、强杀；轨迹里照实记一条「会话被停掉，它正在处理的那一轮被打断了，没有做完。」。关停（A-64）不打断——「平台重启、本轮中断」那条系统条目靠进程带着工作态退出来记；通用线协议的停止序列一个字节不变。
- **退出之前的话**（设计 04b）：`wantsStderr` 的适配器，标准错误末尾至多 2 KB 留在环形缓冲里；没就绪就退出（`exited`、`start_timeout`）时全文连同会话编号进日志，另记一条系统条目「代理没有就绪就退出了。它说的最后一句话：…」——取最后一个非空行（设计说第一行；它平常只有一行，多行时致命的那句在末尾）至多 200 个码点，先过检查件（出方向），判了拦截就不记、判了脱敏记脱敏版，再去掉 `PROJECTS_ROOT`、`DATA_DIR` 两个值。就绪之后退出的不记。**一处要人看**：规则层的 `named-secret` 是「名字: 一串 ASCII」的宽式子，`Error: When using --print, …` 这类最常见的英文报错整句会被脱敏成 `[REDACTED:named-secret]`（2026-12-02 实弹：假件的一行 `Error: fake-claude: cannot start (…)` 就被脱了）——全文在日志里，轨迹里那一句话对这种行没有用；要不要这一条只认「拦截」的判决，留给审查裁决。
- **环境**（A-26）：白名单不变；Windows 上多带 `USERPROFILE`（它的配置目录按它找，和 POSIX 的 `HOME` 对称；设计 04b 建议时未实测，本卡真件实弹带着它跑通）。模型网关的两个变量经助手的 `envNames` 按名字透传，值不经过平台任何出口。
- **试一下**：同一个适配器、`kind: "probe"`，工具全关、不带续接；这一轮报了「代理报错」回「代理连不上模型：…」，不把报错当回话。
- **它自己的会话记录**落在运行平台那个账号的配置目录下，平台不读、不写、不删（A-27）；保留期是它自己的事（设计 04b「遗留」）。

假件在 `apps/api/src/testing/fake-claude.ts`（照实测的线协议说话、不起模型；规则要 `claude-code` 的命令恰好一项，测试现场给它包一层 `.cmd` 或 shebang 脚本当可执行文件）；真件实弹在 `sessions-claude-real.integration.test.ts`（设了 `NEXUS_TEST_CLAUDE=1` 才跑；2026-12-03 凌晨跑通，数在文末「实测」）。「打断之后多久本轮结束」只有代理自己报的 turn_end 看得到（打断路由会抢先把库里那一位翻假），量法是盯会话的实时流（`testing/claude.ts` 的 `idleStatusStream`），`sessions-claude-settle.integration.test.ts` 用假件走通它。

## Windows 上的拉起（2026-12-02 T-0068，设计 04b 待裁点 13 的第 ② 处）

Windows 上 npm 装的命令行工具是一组垫片（`claude`、`claude.cmd`、`claude.ps1`），PATH 上没有 `.exe`；`spawn` 不带 shell 拉不起它（bare 名字回异步的 ENOENT，`.cmd` 同步抛 EINVAL）。`process.ts` 两步：

1. **拉起前把 bare 名字经 PATH 和 PATHEXT 解析成全路径**（`resolveLaunchCommand`，异步的纯文件系统检查，和「助手能不能用」共用同一个解析 `resolveExecutable`；带路径分隔符的按字面，别的平台原样交给 spawn）。解析不出来也原样——拉起器按「进程拉不起来」处理，原因进日志。
2. **解析出来是 `.cmd` 或 `.bat` 的，经 `cmd.exe /d /c` 拉起**（`/d`：不跑 AutoRun，它会往标准输出吐东西、搅坏线协议）。参数由拉起器自己按 C 运行时的规则加引号，整行外再包一对引号交给 cmd 的 `/s` 规则剥（`windowsVerbatimArguments`）；带 cmd 元字符（`& < > ( ) @ ^ | % !`）的参数也加引号。实测记录 L 的那几个样本（空串、空格、双引号、`& < >`、`%`、`^ ( )`）经这条原样到达（`sessions-launcher.integration.test.ts`）。请退时整棵树一起收（直系是 cmd.exe，只杀它垫片拉起的真进程就成了孤儿、还占着工作目录）。

两个没做的边：`claude.ps1` 那个垫片（设计 04b「不做什么」）；参数里的换行经 cmd 会截断——管理员的命令规则层就禁控制字符，平台自己生成的参数一律单行。Linux 上 npm 装的 `claude` 是带 shebang 的脚本，直接拉得起（未在本机实测，同设计）。

## 安检（A-30…A-32、A-60）

两条路各一次：发消息进方向（先于写轨迹）、交回执出方向（先于落库，逐个文本字段）。三态：放行（原样进）、脱敏（命中处换 `[REDACTED:类型]`，只有脱敏版进轨迹、事件、投递、回应——原文哪里都不留）、拦截（422，什么都不落）。规则九类：anthropic/openai 的钥匙、AWS、GitHub、Slack、Google、JWT、私钥块、命名秘密；防误报一对：`sk-proj-` 的长钥匙不误伤普通词、命名秘密只认显式的 `名字: 值` 形状。

**命名秘密的收紧**（2026-12-03 T-0095，规格 IN-21、设计 12「named-secret 的收紧」）：值是 12 个以上**不含空白**的可打印 ASCII；名字里要有凭据类的词（按 `_`、数字、大小写的边界切段，至少一段整段等于 password、passwd、passphrase、pwd、secret、token、key、credential 之一——keyboard、monkey 不算）；名字的最后一段不是报错的类名（error、exception、warning——`KeyError: '…'` 不加这一条会中前一条）。英文报错整句（`Error: something went wrong in module X`）从此不命中，代理没就绪就退出时留在系统条目里的原句读得出来。值里带中文的照旧不算。

**收紧带来的一处漏网，同日补上**（审查 [review-12](../../docs/changes/2026-11-26-dev-face/review-12-inspection.md) 的 D-01，编排者修）：被上面两件放过的候选原先整段跳过，同一行里跟在「非凭据名:」后面的 `password=…`、网址查询串里的 `?token=…` 就不再被扫到（第 4 片靠宽式子这些都脱敏，收紧不能是退步）。修法：放过一个候选时把扫描位置退回值段的开头；名字 `authorization` 也算凭据名，值前可带 `Bearer `、`Basic `（不透明令牌和基本认证的值带一个空格的前缀，值段不许空白时单独认不出来；前缀不进值）。样本进了 `inspection.test.ts`。

**检查件是构造参数**：第 4 片起是规则层本身；第 8 片（2026-12-03）起组合根把安检模块的检查件（闸包着规则层）接给本模块和队列模块，本模块不 import 安检。规则层没有命中的消息，落了轨迹之后本模块叫一声 `onMessageInspected`（可省的回调），模型层的事后问在安检模块——本模块只管在事务提交之后把会话编号、工程、序号、落库的文本、命中和请求号交出去。

## 规格没写到、实现时定下的

- **助手的解出次序**：启动请求点名的 > 会话行上记的 > 默认的那条（2026-12-02 T-0067 起，原先是「配置里的第一个」；种子的第一条是默认，首启的语义不变）。一条默认都没有时退回创建时间最早的一条。启动时点了名就记住（写会话行）；「按工程存会话配置」没有（规格「明确不做的」）。
- **建会话就验助手的编号，可用性到启动那天再核**：选错号码当场 400 说不合；在不在 PATH 上是启动的事，核不起子进程（A-07 的启动器调用数是 0）。
- **聊天位配额数 starting + running**，沙盒配额按在役数（没合入、没废弃）：已合入的不占位（A-45）。
- **回执的 `sandboxId` 对主会话和聊天位是 null**：从凭据的会话行推出来，请求自报的一律 400（A-60）。
- **读回执的可见性逐条问 `canSeeProject`，管理员全量**；`hasMore` 的探测往下多扫几批，封顶 25 批（`PROBE_BATCH_LIMIT`）——回执量小，够用；旧系统「回最后 200 条、游标按全量算」的形状不进新版。2026-12-04 起（T-0097，规格 A-83）过滤和探测两处改问同一个谓词 `receiptVisible`：管理员一律看得见（**不问工程在不在**——工程删掉之后回执还在库里，管理员的清单里那一行照旧有，页面照 `projectId` 写「工程已删除」），非管理员照旧逐条问（删掉的工程他的清单里没有）。契约不变。
- **读轨迹的探针切片**：`limit+1` 多取一条探 `hasMore`；`after` 模式掐头、`before`/`latest` 模式去最旧那条探针，回的都是窗口内的（2026-11-29 实弹：不切片会把探针条目也回给页面）。
- **NDJSON 的 `resume` 命令**：有历史（`lastSeq > 0`）且助手没声明 `resume: false` 才发，带的是会话的上下文标识；声明不支持的记一条系统条目（A-20）。标识只在重置时换新（A-19：标识不换就接回去了）。
- **说会话的检出 = `git archive` 直接写 tar 文件 + `tar -x` 解包**，不走执行器的 stdout（tar 是二进制流，文本输出会解坏）；tar 一律用相对目标目录的路径——GNU tar 把 `C:\...` 当「主机:路径」的远程文件（2026-11-29 实弹："Cannot connect to C:"）。检出不跑分支比较、不收改动：代理改了什么平台一概不收（A-15）。
- **附件路由的请求体是裸 JSON Schema，不是 zod**：`@hono/zod-openapi` 对 zod 表单会挂主动的校验中间件，整读请求体才验——A-40「边读边拒」就被它破了；裸 schema 跳过这道中间件，流式的自己边读边验。
- **发消息不自动建会话**：A-23 的自动拉起是对「已存在的会话」；没有主会话的工程发消息回 404，建会话是页面的事。
- **附件投给代理的命令带结构化字段**（path、name、id；2026-11-29 随审查 D-01 修订，原「正文加路径行」会经任何回显正文的助手把路径带回轨迹），条目里只有编号、名字、大小（A-42）；路径进代理的 stdin 的独立字段，不进正文、不进轨迹。
- **回执入口 public 但验证不靠访问闸**：处理函数自己验 Bearer；凭据开不了别的门（user 级路由照样 401）。
- **凭据只存散列、行随进程结束删**：重启对账也删（A-25 在重启后成立）；查无此散列就是 401。
- **子进程的环境是逐键白名单**：操作系统的八样（Windows 上 2026-12-02 T-0068 起多一样 `USERPROFILE`，见「Claude Code 适配器」的「环境」）+ 平台三样（`NEXUS_SESSION_CREDENTIAL/ID/API_BASE`）+ 助手自己声明的 `env` + 按名字透传的 `envNames`（2026-12-02 T-0067：从平台进程自己的环境里取值，取不到的记警告后跳过）；以 `NEXUS_` 开头的名字规则层拒、拉起时再拒一次；`process.env` 不整包传（A-26 的验收钉死）。
- **`NEXUS_API_BASE` 的缺省是 `PUBLIC_ORIGIN`，没配则 `http://127.0.0.1:<PORT>`**：回执要往哪打的近似，部署上公网时必须配 `PUBLIC_ORIGIN`。
- **附件清扫每 6 小时一轮**（启动先跑一遍 + `unref` 定时器），保 14 天，到期连库行带文件一起清；被拒的上传不落文件（A-40）。
- **SSE 每 15 秒发一拍心跳**，带 `x-accel-buffering: no`；订阅先于重放（补发 `after` 之后的），按条目序号去重。
- **安检的命中消解是单遍跨度收集**：规则按次序找跨度、重叠取先/取长，不在脱敏结果上再跑一遍规则——`[REDACTED:...]` 的产物会撞上别的规则（2026-11-29 实弹后重写）。
- **停止路由先落库再等进程**：回应里的会话就是 stopped，退出码等真的死了再补（A-01 的表）。
- **请退之后，代理迟到的「起头」事件不再动会话行**（2026-12-03 T-0108）：句柄的 `exitReason` 已置（人停、平台关停、启动超时）之后，`applyAgentEvent` 的 `ready` 和 `turn_start` 两个分支不执行，和「已收尾」对这两种事件一个口径。原先进程在被请退之前写进管道的 `ready` 晚一步才读到时，会把状态从 stopped 写回 running、多发一条 started、把就绪前排队的消息投给一个正在死的进程，聊天位配额要到进程退出被处理才让出来（持续集成实弹：配额用例「停一个再开」得到 409）。只挡这两种：它们是仅有的会把会话行写离 stopped 的事件；`turn_end` 不挡（只把工作态翻假，和收场写的同一个方向），轨迹条目照记（A-17：轨迹都留着）。用例 `sessions-late-ready.integration.test.ts`（脚本桩拉起器，「停止已回 200、进程还没退出」的窗口由用例定长短）。
- **沙盒目录的规则只写在 shared.ts**（`sandboxWorktreeDir`/`mergeTempDir`）：`.sandboxes/<工程编号>/<任务名>/`、`.merge/<沙盒编号>/`；说会话的 `.workspaces/` 归 T-0028。
- **沙盒会话的进程只有 cwd、没有 workspaceDir**：任务工作树是合入与废弃的账（A-54、A-57），进程退出不许摘它——监管器的 `launch` 收两个参数，`workspaceDir`（退出就收）与 `cwd`（只当工作目录）。
- **沙盒的整个备料（幂等查、配额、git、事务）在工程锁里**：锁是进程内按工程排队（`createProjectLocks`），建沙盒也吃锁——同任务并发的第二个只会看到已有的回 200；踢进程在锁外。合入与废弃吃同一把锁（设计 04 第 1 步）；多实例那天的第二道保险是落锤的 update-ref CAS。
- **在役的定义**：没合入、没废弃。配额（A-45）和总览的在役数数的是同一批，一个 SQL 两个名字；已合入未废弃的还占着名字（A-46 的 409），但不再占配额。
- **建沙盒的幂等回 200 不重踢进程**：A-46 只要「回已有的 + 目录不在就挂回去」；续挂是尽力而为，挂不上记警告——清单会显成 missing，合入废弃照样从裸仓走。
- **建沙盒的事务失败，盘上的枝叶跟着退场**（worktree remove + update-ref -d；2026-12-04 起是 update-ref -d，原先是 branch -D，见下面「清任务分支」那一条）：要么成、要么没发生；并发同任务的输家撞部分唯一索引，认出来转 200 回已有的。
- **清任务分支用 `update-ref -d refs/heads/<分支>`，不用 `branch -D`**（2026-12-04 T-0107）。设计 04「沙盒与合入」第 7 步的收回序列和「废弃」一节写的是 `branch -D`，这里偏离它；A-54、A-57、A-58 的字面（收回树和分支）不破——分支照样删掉，只是换了一条不碰别的东西的命令。为什么：`branch -D` 删分支之外还清 `branch.<名字>.*` 配置段，哪怕 config 里根本没有这一段也走「写 config.lock → 改名盖掉」，也就是改写裸仓的 config——平台次序里唯一动 config 的就是它。改写的那一瞬，恰好起步的 `git log`（工程详情的 readHead，`modules/projects/repository.ts`）读不了 config、退 128，规格 P-26 照旧回 500，队列页整页停在「服务器内部错误」（接受意见后立刻打开队列页偶发撞上，T-0107）。取证在 [review-11b](../../docs/changes/2026-11-26-dev-face/review-11b-feedback-page.md)「范围外的发现」：git 层约 8000 次并发读里抓到 1 次、带 git 的原话，时点在收尾的清理段；逐步 `stat` 定到 `branch -D`。`update-ref -d` 只删引用：分支照样删得掉（reflog 跟着删，打包引用也删得掉；分支不在时退 0，和原先「尽力而为」一个口径——本机 git 2.52 实测），config 一个字节不动；工作树登记没清掉时也删得掉——`branch -D` 那时拒删，2026-11-29「prune 在 rm 之前跑、分支漏删」的补丁从此只是次序上的习惯（次序没动，失败面按序号钉次序的用例一条断言没改）。命令只在一处拼（`sandbox-state.ts` 的 `deleteBranchArgs`），合入收场（`merge.ts` 的 `reclaim`）、废弃与建沙盒的事务失败退场（`sandboxes.ts` 的 `cleanupBranchAndWorktree`）都从那里拿。工程模块的 readHead 不动、不加重试（编排者裁决）：平台里还有别的写 config 的路（人手动、别的工具），那一条留给真有人踩到再议。用例 `apps/api/src/sessions-sandbox-branch-cleanup.integration.test.ts`：三条路各抄一遍命令账——整趟没有 `branch`、恰有一条 `update-ref -d`、排在摘树之后、裸仓 `refs/heads` 里只剩默认分支；改坏（任一处换回 `branch -D`）对应用例打红。
- **清单的 missing 按目录在不在盘上判**（fs access，A-48 第一判），不跑 `git worktree list`：比设计的「至多 4 次 git + 一次工作树清单」更省（实现是每沙盒至多 3 条：领先、落后、脏树；已合入的不再数提交）。残登记由启动对账的 `worktree prune` 清（A-59）。
- **已合入的清单不再数 ahead/behind**（分支已删，数了必失败）：字段留空，状态 merged；脏树照样数（status 一条）——merged 判在 dirty 之前，带 dirty 标记（A-54）。
- **合入的冲突判据是 `ls-files --unmerged` 非空**，不猜 merge 的退出码：退出码各版本有出入，未解路径是白纸黑字。
- **合入收回时 status 数不出来按脏算**：宁可多留一棵树等人废弃，不可吞掉别人的工作（A-54 的脏树不摘不删）。
- **冲突派单不走安检**：指令是模块里的一段常量，没有凭据；拦了它冲突就永远解不了。指令以 user 条目落轨迹（senderId 空）、不另发 `message.sent`（沙盒的 conflicted 事件已记 `resolveDispatched`）。
- **冲突先派单后记账**：事件的 `resolveDispatched` 要写派单结果，只能先派。派单的拉起与发消息自动拉起走同一条 `launchPreparedSession`（cause=sandbox_conflict）。
- **废弃的强制闸从裸仓数提交**（rev-list 不需要工作树）：目录已不在时规矩不变（A-58 钉死的旧洞）；status 数不出来按有改动算。清点是 `sandboxes.ts` 的 `countUnmerged`，强杀前后各跑一遍、同一个函数。
- **废弃的 git 在事务前**（设计 04 的次序）：摘了的树无法复活；事务失败就是树没了、记录还在——清单显 missing，可以再废弃一次（幂等）收场。
- **废弃先判闸、再强杀、杀完再数一遍**（2026-11-30 改，T-0042，第 5 片审查 D-05）。设计 04「废弃」一节写的是先强杀再查闸，这里偏离它；规格 A-57（先结束会话再摘树）、A-58（有东西必须带强制）的字面都不破，裁决 3 要防的「代理往正在被摘的目录里写」也不破：
  - **被拦下的废弃不留副作用**。没点强制时先清点：有未合入提交或未提交改动就直接回 `unmerged`——会话进程、沙盒、树、分支、记录、事件一样都没动。审查的现场是人点了「废弃」被拦下、并没打算强制，代理却已经被杀，在跑的任务下一拍转等人。用例从启动器那侧（退出回调没触发）和库里（快照的会话是 running）两头钉着：`sessions-sandbox-discard-gate.integration.test.ts`。
  - 点了强制或清点干净才强杀：当场强杀、`DISCARD_KILL_MS` 5 秒封顶，仍在摘树之前。点了强制的跳过第一遍清点（它的结果不被用）。
  - **强杀之后以那一遍清点为准**：`sandbox.discarded` 的 `unmergedCommits` 用它；没点强制、而代理恰好在强杀前那一瞬间提交了或改了东西，这时不摘树、不删分支，照旧回 `unmerged`（数是这一遍的）——会话已经停了，东西都在，人看一眼再决定要不要强制。
  - 代价：闸干净的那一路多两回 git（强杀前的 `rev-list` 和 `status`），量在「实测」里；点了强制的那一路调用数不变。
  - **队列那头的后果**（队列模块一行没改，这里申报）：队列收场处置沙盒从不带强制（规格 Q-36，`modules/queue/dispose.ts`）——「有东西的留给人」的那些从此**不再被停掉会话**，以前会被杀；队列照旧记处置完毕、任务上留着沙盒编号。零提交又干净的那一路不变（清点干净 → 强杀 → 摘树）。`modules/queue/dispose.ts` 的头注和设计 05「收场时沙盒怎么处置」一句里的「它先强杀会话再查强制闸」从此不准，归队列那边改。
- **合入的收回段收不干净不算失败**：请求 200 已落，工作树摘不掉、分支删不掉只进日志；脏树是唯一正常的不摘不删分支。
- **沙盒会话的启动闸**（A-54）：已合入或废弃的，`start` 回 409 `sessions_sandbox_closed`（重置也救不回来）；发消息自动拉起同样拉不起，消息按「没送达」记轨迹。
- **沙盒会话可以像普通会话一样发消息**（A-23 同一条路）：cwd 是任务工作树——代理干活就在树里，提交由它自己 `git`（不推送）。
- **收起（2026-12-01 T-0065，规格 A-75 到 A-78）实现时定下的几处**：
  - 「已收起」的判断在各入口读行那一步、排在别的判断之前：启动的重置与幂等、发消息的安检与附件、打断的进程都不去问。按编号读、读轨迹、读回执、SSE 流不设闸，照旧回。`stop` 也不设闸——已收起、本来就没在跑的照 A-17 回 200、什么都不做（规格只点了启动、发消息、打断三条回 409）。
  - 总览的在跑聊天位数与聊天位配额是同一个读（`countChatsInStatuses`），都只数没收起的；收起的会话都停着，配额的数不受影响。
  - 收起只跟着**成功的**废弃走：被强制闸拦下的废弃（闸前、强杀后两种）不连带收起，会话还在清单里，人看一眼再决定。已合入没废弃的沙盒会话也不收（A-77 的「在役」含这一种）。
  - 收起那条路由和启动、发消息对同一个会话的并发没有加会话级互斥（本模块「停止对启动」并发的既有口径，工程锁只管合入、废弃、建沙盒）。两个请求恰好交错时，后果是一个已收起的会话上有个在跑的进程，下次启动对账收掉；要堵的两处小改记在设计 04「收起会话」一节，等审查裁决，没有先做。
  - 收起不另收检出、不广播 SSE 状态：在跑的走停止那一条路，说会话的检出由收尾序列收回；本来就没在跑的没有检出。平台日志记一行（事件是给别的模块看的，日志只给人排障）。
- **沙盒面的 SQL 住在 `repo-sandboxes.ts`**（2026-11-29 第 5 片加盖改）：T-0029 时架构闸只认 repo.ts/schema.ts 的字面，沙盒面并回了 `repo.ts`；加盖要加队列的三条只读读，`repo.ts` 394 行放不下，按设计 05「编排者裁决」第 6 条把闸的字面放宽到 `repo-*.ts`，沙盒面原样挪出去。`packages/config/dependency-cruiser.mjs` 里点到仓储的三条规则（SQL 只在仓储和表定义、表定义不依赖本模块内部、`routes.ts` 不直接碰仓储）共用一个式子 `repo|repo-<面>`，新文件名不会在哪一条的姊妹规则里开出洞；写成并列而不是分组，是因为检查器自带的正则安全检查不接受「量词套量词」。接口上仍是一个 `SessionsRepo`（`repo.ts` 的接口继承 `SandboxRepo`），测试里从真仓储展开的假仓储不用改。
- **平台调用方的记法落在哪**（2026-11-29 第 5 片加盖；规则本身在 `actor.ts` 的文档里，这里是实现时拿的主意）：
  - 建沙盒以平台调用方建时，`createdById` 一律是空（带不带 `behalfOf` 都是，规格 Q-19）；事件与拉起链上的操作者才是 `behalfOf`。两者不是同一个，所以 `insertSessionInTx` 多一个可选的操作者参数，缺省是创建人——人调的路径不变。
  - 发消息以平台调用方发时，条目的 `senderId` 和 `message.sent`、`message.redacted` 两个事件的 `actorId` 都是 `behalfOf`，没有就是空与缺键；拉起的操作者同样是 `behalfOf`。
  - 快照的读法：`lastHumanEntry` 是 kind 为 `user` 且 `senderId` 非空的最后一条（冲突派单的指令也是 user 条目，但不是人发的）；`lastAgentEntrySeq` 只数 assistant、thinking、tool_call、tool_result（系统条目不算代理的）；`lastReceiptSeq` 取这个会话最大的回执序号。`receipts` 表没有按会话的索引（回执量小，先不加）。
  - 假助手任务模式的几处定法：六个暗号任一出现才算任务指令（2026-12-04 T-0097 起多了 `FAKE_PLATFORM`、`FAKE_TEXT` 两个，见本节文末那条），都不出现照旧回声；`FAKE_BLOCKED` 优先于 `FAKE_FAILED`；`FAKE_COMMIT` 可以和别的同带（先提交，再交那份回执——规格 Q-26「提交一次并交 failed」的形状）；`FAKE_ASK` 单独出现交一份不带 ask 的 done；提交时 git 报没东西可提交（文件同名同内容：计数每个进程从 1 起，上一次的提交已经合入默认分支）就退一步用 `--allow-empty` 交一个空提交、仍交 `done`，回执照旧（2026-11-30，T-0042，第 5 片审查移交项 3；空提交永远不撞 add/add 冲突——「内容加标记」会让同一个基线上两个沙盒的第二次合入撞冲突；那句话在 git 的 stdout 上，所以 `git()` 把 stdout 带进失败里）；别的提交失败才交 `failed`，report 是固定的话，git 的报错只写 stderr（报错常带工作树的路径，不进轨迹）；回执在 `turn_end` 之后交（平台的「不在处理中」判在合入之前，Q-23）；`audience` 不给，落 user。
  - 假助手的两个新暗号（2026-12-04 T-0097，给规格 A-81、A-82、A-90 的走查用，设计 13）：`FAKE_PLATFORM` 让那份回执的 `audience` 是 `platform`（不给暗号时照旧是 user）；`FAKE_TEXT` 让回执带一段固定的全文 `text`（一段不带路径、不带凭据的固定话）。两个都算暗号（单独出现也交一份 done）；不带它们时这两个键不出现，回执的形状和以前一字不差——第 5 片的既有用例一条没改就是证据。用例在 `apps/api/src/testing/sessions-fake-task-mode.integration.test.ts` 文末。
- **模块自己的错误码**：`sessions_message_blocked`（进与出共用）、`sessions_bad_credential` 等，全表在 `codes.ts`。
- **A-10 的并发半边没有自动化护栏**（2026-11-29，审查 D-06）：主会话恰一的库级唯一索引在进程内的库上打不出红——把 `0004_sessions.sql` 里 `sessions_project_main_unique` 的 UNIQUE 拆掉，「并发取主会话只多一条」仍绿（进程内库把两个请求串行化了，应用层预检盖住串行情形），`migrate:check` 也不红（它只重放 SQL，不比对 schema.ts 与 SQL 的漂移）。真并发交错的那半边照规格「未确定」挂账，等真多进程/真 PG 那天再补护栏。
- **A-38 的「1 秒」只有人肉证据**（2026-11-29，审查 D-07）：e2e 断言的是出现（`toHaveCount`）不是时刻差，集成 perf 量的是服务器段（稳态发消息 p95 23ms），页面渲染段没有量——走查亲手量到整段 853ms，量级无碍，但「发送→自己的话出现→回话出现 ≤1 秒」这条时限目前没有自动断言钉着。

## 实测

2026-11-29，开发机（Windows 11、8 核、Node 24、进程内的库），集成测试实弹量稳态发消息（会话已在跑、走立即投递那条路；假助手回声）。机器平静时（CPU 一成上下）连发 30 条，从发请求到收到 201：**min 12 / 中位 16 / p95 23 / max 23 毫秒**（当时叫 `sessions-perf.integration.test.ts`，`PERF` 行；2026-11-30 T-0039 起改名 `sessions-perf.perf.test.ts`，归 `pnpm gate:perf`，不再进集成套件）。写接口的预算 p95 ≤ 200 毫秒（任务书 §10.3）：余量充足。「不在跑要拉起」的冷态另算——那条路有 git archive + tar 两回子进程，是启动的成本，不是发消息的成本。

同一台机器上、全套集成测试并行在跑时（CPU 四成五）又量到过：min 13 / 中位 19 / p95 27 / max 28 毫秒——比平静那轮高三成上下，看量级：这台机器上稳态发消息的中位 15 到 20 毫秒、p95 23 到 27 毫秒。

2026-11-30 复量（第 5 片收口，`pnpm gate:perf`，同一台机器、CPU 三成）：min 14 / 中位 19 / p95 22 / max 22 毫秒，和上面同一量级。

集成测试（38 个文件、234 个用例，进程内库 + 真假助手 + 桩；T-0028 时是 34/206，T-0029 增沙盒四文件 28 用例）全绿；规格 A-01…A-66 在本片范围内的验收逐条落了用例，A-67/A-68/A-69 的事件表与同事务回滚在 `sessions-reboot.integration.test.ts` 逐场景对表。沙盒三景（A-69 的建沙盒、合入、废弃回滚）已随 T-0029 落在 `sessions-sandboxes.integration.test.ts`。

T-0034 加盖后（2026-11-29，同一台开发机）：api 集成测试 42 个文件 253 条 = 既有 237 条（39 个文件，其中会话模块 15 个文件 70 条）+ 新加 16 条（3 个文件，住在 `apps/api/src/testing/`：平台调用方的记法与安全约束 5 条、合入废弃清单与两条只读查询 4 条、假助手任务模式 7 条）。既有的 237 条一个断言没改、逐条绿。**全套只跑了一轮**（起跑前 CPU 二成三、空闲内存 4.7 GB、重闸锁空着，243 秒）：252 绿 1 红——红的是新加的「发消息」用例自己的时敏缝隙，不是实现的问题：它只等到 running 就停会话，满载下停止抢在回声前面，第二句的序号成了 2（审查 D-02 的同族）。按 D-02 的教训改成等条件，顺带把新用例里所有「等到状态就断言事件」的地方都改成等事件本身（就绪是先置 running 再发 started，收尾是先删凭据再发 stopped，各有一个窗口）；改后三个新文件单独重跑 16/16（26 秒）。全套的最终绿以编排者过 L2 闸的那一轮为准。单元测试 8 个文件 79 条（加 `actor`、`snapshot` 两个文件和 `events` 的三条，共 13 条）全绿。新加用例单条 1.7 到 6 秒：每条建一个真 git 工程、拉起真进程，任务模式的还多一次提交和一回回执。

T-0029 沙盒预算实测（2026-11-29，同一台开发机单独跑 `sessions-sandbox-discard.integration.test.ts`、机器平静时逐次取样，`PERF` 行直写 stdout）：

- **建沙盒** 8 次：270–317 毫秒，**p95 317** / 中位 288——预算 p95 ≤ 500 毫秒，过。成本大头是 `git worktree add` 那一回子进程。
- **废弃** 8 次：189–206 毫秒，**p95 206** / 中位 198——预算 ≤ 2 秒，过。
- **合入** 5 次：536–581 毫秒，**p95 581** / 中位 555——预算 ≤ 2 秒，过。成本大头是临时树 `worktree add --detach` + `merge --no-ff` 两回子进程。
- 同日全套集成并行在跑时（perf 测试自报 CPU 99%）又量到过：建 646–859 / 废弃 434–735 / 合入 1559–2322 毫秒——合入在满载下会贴预算线，看量级结论不变：子进程回数是成本主体，机器闲时余量 3 倍以上。

T-0042 改了废弃的次序之后（2026-11-30，同一台开发机单独跑 `sessions-sandbox-discard.integration.test.ts`，跑前负载探针 max=14、空闲 6.9 GB）：**废弃** 8 次 247–287 毫秒，**p95 287** / 中位 256——比上面 T-0029 的 189–206 多 50 到 80 毫秒，就是闸干净的那一路在强杀前多出的两回 git（`rev-list`、`status`）；预算 ≤ 2 秒，余量仍在 6 倍以上。同一轮建沙盒 244–258 毫秒、合入 514–564 毫秒，和上次同量级。

T-0065 收起（2026-12-01，同一台开发机，集成测试按 `--no-file-parallelism` 分四批跑，机器平静的一轮四批加起来约 5 分 15 秒）：

- 会话集成 **17 个文件 88 条**全绿：`sessions-archive.integration.test.ts` 是新加的 8 条（A-75 四条、A-76 三条、A-77 一条）；废弃两个文件里加了一条（不带强制的连带收起），并给五个已有的用例加了断言（带强制废弃之后是收起的；被闸拦下的三种情形都不收）；重启加一条（A-78）；守卫的 404 清单多一条路由。
- 动到夹具的另五个文件各绿：`testing/` 下平台调用方两文件 9 条（平台废弃时收起事件不带 `actorId`），队列的 dispose 6、dispatch 9、waiting 8（队列模块一行没改：它读的是快照的子形状，里面没有 `archivedAt`）。
- 单元：本模块 8 个文件 **82 条**（加 3 条：事件名与收起事件的形状、`Session` 十四个键与 `archivedAt` 的取值）；`apps/api` 单元 14 个文件 138 条（加 `sessions-archive-contract.test.ts` 3 条：DELETE 的声明、`archivedAt` 的形状、带会话的回应同形）。
- 顺带打出的 PERF 行（`sessions-sandbox-discard.integration.test.ts` 自带的那一条）：机器平静的那一轮**废弃 8 次 244–272 毫秒**、建沙盒 235–271、合入 490–554，和上面 T-0042 的 247–287 同量级——连带收起只是废弃记账事务里的一句 UPDATE 加一个事件，没有多出子进程。同一台机器负载高的那一轮打出过废弃 502–1203、合入 892–1418，看量级是机器不平静，不进这里的口径（量数字归 `pnpm gate:perf`）。

## 不做什么

- 不做合入审批与历史改写：看得见工程的人就能合入（规格裁决 3），机械上冲突整体撤回、默认分支不动，事件记操作人。
- 不做队列派发与自动合入：解完冲突后人再点一次合入（A-53）。
- 不做沙盒的 OS 级隔离（B-017 另立片）：这一片靠环境白名单、会话凭据、不按地址放行三样收紧。
- 不做回执的收件箱页面、已读位置、分流（第 8 片）；这里只做数据面：入库加带游标的读。
- 不做检查件的模型层：事后问模型层在安检模块（第 8 片，2026-12-03 T-0095）；本模块只带规则层，落了轨迹之后叫一声可省的回调。
- 不做 Claude Code 之外的真助手：今天两种适配器（通用线协议、Claude Code），别的一种一个文件进来，各配录好的输出样本一致性测试；Agent SDK 不引、MCP 回执工具不做、逐字流不开（设计 04b「不做什么」）。
- 不存任何密钥（设计 04b 待裁点 1）：固定值的环境变量里凭据样式的值 400；按名字透传的只存名字。
- 不做助手的可见性按用户组分（规格「明确不做的」）、每工程每会话选模型、令牌统计、助手的版本表（设计 04b「不做什么」）。
- 不做会话记录的删除、导出、搜索（2026-12-01 起可以从清单里**收起**，记录和轨迹留着；真删记录、「查看已收起的会话」、恢复收起都不做）；轨迹不设总量上限（条目本身有 32000 码点的截断）。
- 不给代理进程设全局并发上限（规格「未确定」明说没有）：并发只受两条配额管（聊天位 3、沙盒 2，都可在配置换）。
- 不读助手的私有文件来续上下文：续接只传上下文标识（A-19、A-20）。
- 不自己读环境变量、不自己起线程；定时器全部登记在监管器里、关停时逐个清掉。

## 第 5 片为队列加的几样（2026-11-29 设计定下，T-0034 当日落地，只增不改）

队列模块（第 5 片，规格 Q-51、裁决 5）以「平台自己」这个没有账号的调用方调本模块的用例和只读查询。下面九样是为它加的。每一样都是只增不改：已有的调用方、已有的事件、已有接口的形状一个字节不变——第 4 片的 237 条集成测试一条断言没改、逐条绿是证据（`apps/api/src/testing/sessions-platform-*.integration.test.ts`、`sessions-fake-task-mode.integration.test.ts` 是新加的 16 条）。设计与理由在 [设计 05](../../docs/changes/2026-11-26-dev-face/design-05-queue.md)「模块边界」。

1. **没有账号的调用方**（`actor.ts`，新增；设计稿写的是 `shared.ts`，那边 389 行贴着上限放不下，照铁律 8 拆了文件）：
   - `export const PLATFORM = Symbol("nexus.sessions.platform")`（不登记到全局：别的模块、另一份模块实例都造不出同一把钥匙）
   - `export interface PlatformCaller { readonly [PLATFORM]: true; readonly behalfOf?: string | undefined }`
   - `export type Actor = Caller | PlatformCaller`
   - `export function platformCaller(behalfOf?: string): PlatformCaller`
   - `export function isPlatform(actor: Actor): actor is PlatformCaller`
   - `Caller` 一字不动。路由处理函数照旧只从 `requireUser(c)` 组调用方，没有任何一条路由会造它（编排者 2026-11-29 加的安全约束，集成测试对着七条路由打：未登录一律 401，带 `X-Forwarded-For: 127.0.0.1`、乱填 `Authorization` 也 401）。`behalfOf` 是「替谁做的」。
2. **六个用例认它**：`createSandbox`、`sendMessage`、`stopSession`、`mergeSandbox`、`discardSandbox`、`listSandboxes` 的第一个参数从 `caller: Caller` 放宽成 `actor: Actor`；是平台时跳过 `canSeeProject`（规格裁决 5）。参数类型只放宽，传 `Caller` 的调用不变。（规格点的是五样；`listSandboxes` 是设计 05 加的——队列转等人时要看一眼沙盒有没有改动。）
3. **平台调用方的记法**（都挂在 `isPlatform(actor)` 后面，人调的分支不动；「操作者」是事件与拉起链上记的人，人调时就是本人）：
   - `createSandbox`：沙盒行与沙盒会话行的 `createdById` 都是 `null`（带不带 `behalfOf` 都是，Q-19）；拉起的 `cause` 是 `queue`。替人建的，`sandbox.created`、`session.created`、`started` 三个事件的 `actorId` 是那个人；平台自己建的不带。
   - `sendMessage`：条目的 `senderId` 是 `behalfOf`，没有就是 `null`（Q-17）；`message.sent`、`message.redacted` 的 `actorId` 跟着它，没有就缺键；拉起的 `cause` 也是 `queue`（人发的是 `message`）。
   - `stopSession`：带 `behalfOf` 的按人停（原因 `person`、`stopped` 事件带那个人），不带的按平台收（原因 `platform`、不带 `actorId`）。
   - `mergeSandbox`、`discardSandbox`：停会话的原因是 `platform`，事件不带 `actorId`，冲突派单不带操作者。
4. **七个事件的 `actorId` 放宽成可省**（`events.ts`）：`sessionCreatedPayload`、`sessionStartedPayload`、`messageSentPayload`、`sandboxCreatedPayload`、`sandboxMergedPayload`、`sandboxConflictedPayload`、`sandboxDiscardedPayload` 的 `actorId` 从 `id` 改成 `id.optional()`；`sessionStartedPayload.cause` 的枚举加 `"queue"`。发事件的地方「没有操作者就不带这个键」——`insertSessionInTx` 原先写的 `row.createdById ?? ""` 改成缺键（空串过不了 uuid），并多一个可选的操作者参数。`stopped`、`message.redacted` 两件本来就可省，不动。
5. **拉起链的类型**：`launchPreparedSession`、`Supervisor.launch`、`launchInner`、`AgentHandle` 的 `cause` 类型是 `LaunchCause`（`shared.ts`，四个值含 `"queue"`），`actorId` 从 `string` 放宽成 `string | undefined`；`agent-events.ts` 就绪时发的 `started` 缺键不带。四个现有调用点（建沙盒、启动、发消息、冲突派单）都还传字符串。
6. **两条只读查询**（`snapshot.ts` 拼装，`service.ts` 上两个方法，`repo.ts` 加三个读；只读库、不跑 git、不挂路由）：
   - `sandboxSnapshot(sandboxId: string): Promise<SandboxSnapshot | undefined>`
   - `sessionReceipts(sessionId: string, after: number, limit: number): Promise<ReceiptRow[]>`
   - `SandboxSnapshot` 的形状：`{ sandbox: SandboxRow; session: { status, working, lastSeq, lastExitReason, lastHumanEntry: { seq, at, senderId } | null, lastAgentEntrySeq: number } | undefined; lastReceiptSeq: number }`。`sandbox` 是记账列原样，含 `mergedById`。
   - `receiptsAfter` 的 `filters` 加一个可选的 `sessionId`，不传就是原行为。
7. **`sandboxes` 加一列 `merged_by_id`**（可空 uuid；`schema.ts` 一行，迁移 `apps/api/drizzle/0006_sandboxes_merged_by.sql`）：合入记账的事务里写合入的人，人合的是本人，平台合的是 `null`。清单接口的 `Sandbox` 十五键不变。
8. **出口加表定义**（`index.ts`）：`export { sandboxes } from "./schema.ts"`，队列的外键引用它（ADR 0006 决定 1）；再导出第 1、6 条的类型与函数（`PLATFORM`、`platformCaller`、`isPlatform`、`Actor`、`PlatformCaller`、`LaunchCause`、`SandboxSnapshot`、`sandboxSnapshot`、`sessionReceipts`）。
9. **假助手的任务模式**（`testing/fake-assistant.ts`）：`FAKE_TASK_MODE=1` 时，消息里带暗号才照办、不带照旧回声——`FAKE_COMMIT` 在工作目录里写一个文件并提交一次（身份显式给、不签名；2026-11-30 T-0042：git 没东西可提交时退一步交一个空提交，仍交 `done`——同一个工程里第二条提交任务从此能完成并合入，分支只比默认分支多一个空提交）；`FAKE_BLOCKED` 交 `blocked` 回执（再带 `FAKE_ASK` 加一个 ask）；`FAKE_FAILED` 交 `failed` 回执；都不是 blocked 也不是 failed 就交 `done`。回执照平台的说明交：POST 到它环境里 `NEXUS_API_BASE` 的 `/api/v1/receipts`，带 `NEXUS_SESSION_CREDENTIAL`，在一轮结束（`turn_end`）之后。缺省关着，第 4 片的测试行为逐字不变。几个暗号的组合与优先级见上面「规格没写到、实现时定下的」。集成测试里代理真交回执靠一座回环桥（`apps/api/src/testing/queue.ts`：`node:http` 起在回环的系统分配端口上，转给 `app.request()`）。

行数的处置（设计 05「遗留」第 2 条）：`index.ts` 加了八行到 386，没超，没有拆 `bind-core.ts`；`repo.ts` 拆出沙盒面（见「文件」表）；`shared.ts` 398、`supervisor.ts` 400、`lifecycle.ts` 399、`merge.ts` 399 都贴着 400 的上限，下一张动它们的卡要先想拆哪里。

T-0065（2026-12-01）就是那下一张：`lifecycle.ts` 把停止搬出去成 `stop.ts`（388），`sandboxes.ts` 391，`index.ts` 393（沙盒四条与收起一条的绑定共用一份装配件，收起那条在 `bind-archive.ts`）。`shared.ts` 399、`supervisor.ts` 399、`merge.ts` 400 没动，还是贴着线；`apps/api` 里 `sessions-reboot.integration.test.ts` 正好 400，契约测试的增量拆到了 `sessions-archive-contract.test.ts`。再往后的卡动这几张，要先想拆哪里。

T-0067（2026-12-02）动的是：`index.ts` 的出口转手清单整体挪到 `exports.ts`（index.ts 加了助手那一段后 423 行；现在 index.ts 289、`export *` 原样转出去，装配仍在 index.ts），`service.ts` 的助手六个方法挪成 `assistant-store.ts` 里的 `AssistantService` 工厂（service.ts 贴着 300 的上限，现在 265），`supervisor.ts` 的 `launchInner` 只多了一行 `warn`（399），`shared.ts` 400（`AssistantConfig` 挪到 `views.ts`、`deps.assistants` 换成 `seedAssistants`、`findAssistant` 认默认）。新文件里最长的 `assistant-store.ts` 270。`apps/api` 里助手管理的集成测试拆成四个文件（管理的一生 363、事件 381、试一下与透传 207、种子 179），公用件在 `testing/assistants.ts`。再往后的卡（T-0068 的适配器要动 `supervisor.ts` 的拉起那一段、`shared.ts` 的 `AssistantAdapter` 接缝）要先想拆哪里——设计 04b 已经点了 `launch.ts`。

T-0068（2026-12-02）照它拆了：`supervisor.ts` 的 `launchInner` 整段挪成 `launch.ts`（`createAgentLauncher`，续不上重起也住在那边；supervisor.ts 现在 312 行），`DeliveryItem` 从「排好的一行」改成「平台的命令」（`shared.ts` 399、`merge.ts` 400 不变行数；写成哪一行由进程的适配器在投的那一刻翻）。新文件 `launch.ts` 296、`adapter-claude.ts` 388、`process.ts` 239、`adapter.ts` 210、`assistant-probe.ts` 204、`agent-store.ts` 177（`LaunchInput` 的形状挪到这里：句柄要存着它，放回 launch.ts 会和本文件成环）、`adapters.ts` 49。`shared.ts` 里没放 `Adapter` 接口（贴着上限），接口住在 `adapter.ts`、登记在 `adapters.ts`。单元测试两个文件（样本 279、命令行与零件 227；格式化后一个文件 500 行，拆开）。`apps/api` 里新的集成测试四个文件（拉起器 317、假的 Claude Code 的日常 374、续接与试一下 305、打断收场的量法 87）加真件实弹一个（362），公用件在 `testing/claude.ts`（180；打请求、等条件、盯实时流也在那边，几个文件共用），假的 Claude Code 拆成入口 `fake-claude.ts`（208）和它交的每一行 `fake-claude-lines.ts`（220）。

T-0067 实测（2026-12-02，同一台开发机，集成测试按 `--no-file-parallelism` 跑）：

- 助手管理四个文件 **28 条**全绿：管理的一生 12 条（访问级别 401/403、请求体严格、规则表 13 种 400、凭据样式的值 400、适配器用不上的键 400、新建/清单/改/删、两个新错误码、默认助手先清后立、在用拦删与收起后可删）；事件 8 条（三个事件逐场景对表、`changes` 不带值、试一下与种子不发、同事务四处回滚、没变的写不发）；试一下与透传 5 条（假助手通、不存在命令不通、不就绪到点收进程、claude-code 的人话、已知串不泄漏）；种子 3 条（空表灌、表不空不读、库是唯一来路）。
- **试一下的耗时**：假助手（node 直接跑 .ts、只回声）通的一次 `latencyMs` 在 1 到 2 秒之间（起一个 node 进程的成本；设计 04b 写的「本机 1.5 到 12 秒」是走模型的真助手）；不就绪的那条按现场拨的 5 秒上界到点收进程。
- 既有集成测试：会话模块 **20 个文件 105 条**逐条绿（含 `sessions-reboot` 8 次换清单重起应用、`testing/` 下平台调用方三文件）。**两处要改，同一个根因**：在同一个库里再起第二个应用、清单和第一个应用的不同——库是唯一来路之后两个应用看的是同一份表，测试现场「给了清单就先清后灌」会把第一个应用的助手清掉，之后第一个应用的默认就错了。设计 04b「既有集成测试不用改就绿」没算到这种并存。① `sessions-sandbox-merge.integration.test.ts` 的「前置三查」（第二个应用清单是 `SLOW_ASSISTANTS`）：改成 `[...TEST_ASSISTANTS, ...SLOW_ASSISTANTS]` 并给忙的那个沙盒点名 `slow`（会话建沙盒能点名）。② `queue-settle.integration.test.ts` 的「交 done 的同时会话还在长回合里」（第二个应用清单只有 `long`）：队列建沙盒**不点名**、只用默认那条，所以改成 `[LONG_ASSISTANT, ...taskAssistants()]`——long 排前面当默认，停掉之后 `finally` 里把默认换回 `task`。两处都单跑稳定复现（不是负载假红）。
- 单元：本模块 9 个文件 **101 条**（加 `assistant-rules.test.ts` 17 条、`events.test.ts` 加 3 条、`index.test.ts` 的假仓储多一个 `listAll`）；`apps/api` 单元 15 个文件 150 条（加 `sessions-assistants-contract.test.ts` 12 条：六条的访问级别与 operationId、`AssistantConfig` 十三个键、`Assistant` 三个键、请求体严格、试一下的两种回应、operationId 全局唯一；`config.test.ts` 的「不合法就抛」两条改成「不抛、当空」）。

T-0068 实测（2026-12-02 到 03 凌晨，同一台开发机，Windows 11、Node v24.22.3、真的 Claude Code 2.1.318 走本机的模型网关；集成测试分批跑，`testing/` 下三个文件加 `--no-file-parallelism`）：

- **单元**：本模块 11 个文件 **132 条**（加 Claude Code 适配器 31 条：录好的样本 16 条——握手、init、思考与正文、两种工具结果、被拒、打断、认证不通、续接找不到、几千行噪音、不认识的行、不是 JSON 的行、保险、重试、子代理；命令行表驱动 6 条加可选项 3 条（模型与用力程度、试一下、只取可执行文件一项）；反方向 3 条；摘要的零件 2 条；登记处 1 条）；队列模块 8 个文件 **67 条**（加三句话那一条）；`apps/api` 里会话与队列的契约测试 4 个文件 34 条。契约产物重生成后没有变化（路由声明没动）。
- **拉起器**（`sessions-launcher.integration.test.ts`，3 条）：可执行文件不存在 → 会话 `exited`、退出码 null、后端照常回请求，底层原因（ENOENT）连同会话编号只在日志里；Windows 上 `.cmd` 经 `cmd.exe /d /c` 拉起，实测记录 L 的样本（空串、空格、双引号、`& < >`、`%`、`^ ( )`、文件名带空格的 `.cmd`）逐字到达；bare 名字经 PATH 和 PATHEXT 解析成 `…\bare-talk.CMD`（PATHEXT 写的是大写），会话用它当助手：就绪、参数到达、停得掉。
- **假的 Claude Code**（`sessions-claude-adapter.integration.test.ts` 7 条、`sessions-claude-resume.integration.test.ts` 4 条、`sessions-claude-settle.integration.test.ts` 1 条）：握手回的就是就绪、命令行逐个参数对上（`--tools Read,Glob,Grep`、`--model`、`--effort`、`--session-id <上下文标识>`）；工具调用的两种结果落条目、摘要是相对路径和命令首行、300 行 `thinking_tokens` 一条不落；被拒说「有 1 个动作因权限被拒」；认证不通只记「代理报错」；打断后进程留着、再发照常、没有再拉起；停止先打断（假件的事件账里有 `interrupt`）再请退；没就绪就退出记「最后一句话」、全文进日志、退出码 1；停了再启动 `--resume`、重置 `--session-id` 新标识；续不上换标识重起一次：两次拉起、一条说明、不多发 stopped、started 多一条；沙盒会话 `--permission-mode bypassPermissions`、不带 `--tools`；试一下通（回「好」）、起不来、连不上模型三句人话。打断收场的量法（盯会话实时流上「工作态为假」的 status：发消息一条、打断路由一条，第三条是代理报了本轮结束之后监管器发的）先在假件身上走通，真件才用。
- **既有的集成测试**（一条断言没改）：会话模块 24 个既有文件 133 条，131 条绿，**2 条红、都是这张卡必然带来的**——① `sessions-receipts` 里 A-26 那条：Windows 的白名单多了 `USERPROFILE`；② `sessions-assistants-probe` 里「claude-code 的助手：这条路等 T-0068 的适配器」那条占位断言：接上之后装了 Claude Code 的机器上它真会去拉起 `claude`，回的是「等模型的回话超时」。队列模块 13 个文件 84 条、碰会话的另外 4 个文件（删除工程的两条、部署队列、自动发布）17 条逐条绿；假助手的任务模式行为不变。
- **真件实弹**（`sessions-claude-real.integration.test.ts`，设 `NEXUS_TEST_CLAUDE=1`；经平台自己的拉起器，`claude` 解析成 npm 的 `.cmd` 垫片再经 `cmd.exe /d /c`；命令行就是「命令行」一节那三条，助手没配模型和用力程度所以不带那两个旗标；网关的两个变量按名字透传，测试不读不印）。**跑了两次**（2026-12-03 凌晨）：
  - 第二次全绿（3 条，64.6 秒）：第一次启动到就绪 3611 毫秒（启动请求本身 788 毫秒），之后三次启动 2952、3263、3555 毫秒；一句回话 3030 毫秒说完（527 毫秒开始动）答「蓝鲸」；长回合里打断，44 毫秒收场（盯到代理报的 turn_end），进程留着、再问一句 1699 毫秒答「蓝鲸」；停到落定 578 毫秒、退出码 1；`--resume` 续接后 1749 毫秒答「蓝鲸」；重置到就绪 8401 毫秒、之后 2308 毫秒答「没说过」；说会话写不了文件（它如实说只有 Glob、Grep、Read）；沙盒从建到就绪 3175 毫秒，写文件那一轮 4146 毫秒答「写好了」。init 挑进日志的几样：说会话 `permissionMode: "default"`、`tools: ["Glob","Grep","Read"]`，沙盒 `permissionMode: "bypassPermissions"`；工作目录的路径不在日志里。
  - 第一次 1 条红：头一回启动到就绪 **17280 毫秒**，「不超过 5 秒」那条红（另两条绿）。之后单独量握手（同一个拉起器、不带网关变量、不起模型，12 次）：initialize 的回应 2.5 到 3.2 秒，刚杀掉同目录的另一个实例再起也是 3 秒上下——那 17 秒是这台机器头一回拉起它的一次性的慢，没有复现，原因没有查实（按现象猜是冷的缓存或当时机器忙）。设计实测记录 F 量到的握手是 0.5 秒。
  - 所以测试里「就绪不超过 5 秒」卡在从第二次起的每一次启动上，头一次只按平台自己的 60 秒启动上界卡、数照记（打一行 `REAL 第一次启动：…`）；重置那一次 8.4 秒是单次观察，没查原因。两次真件各留下几段它自己的会话记录在这个账号的配置目录下（A-27：平台不读不写不删），测试没有去清。

## 第 8 片为安检加的几样（2026-12-03 T-0095，只增）

安检模块（第 8 片，规格 IN-22、IN-25、IN-37，[设计 12](../../docs/changes/2026-11-26-dev-face/design-12-inspection.md)「对会话模块的只增」）要三样东西：给判了疑似的会话补一句提示、在一条消息落了轨迹之后知道有这条消息、把 `sessions.message.redacted` 投影成安检页「最近的记录」里的一种。下面每一样都是只增：`Inspection`（检查件的形状）一字不动，会话模块和队列模块都不 import 安检模块，已有的用例、事件、路由一个字节不变——既有集成测试一条断言没改是证据（数字见本节末）。

1. **用例 `appendSystemEntry(actor, sessionId, text)`**（`notice.ts`，挂在 `service.ts` 的门面上，不挂路由）：第一个参数只收「平台自己」（`PlatformCaller`，同 Q-51；人拿着 `Caller` 传进来类型检查就过不去，HTTP 面上造不出它）。做什么：会话在，就写一条 kind 是 system 的轨迹条目（`senderId` 空、`delivered` 真——同 A-21 那条），序号接着排，经 `publishEntry` 推给开着的那条实时流；不改会话的状态，不发本模块的事件（提示自己的事件是安检模块的）。会话不在、文本是空白的回 `missing`，什么都不写；已收起的会话照写（收起不删轨迹）；超过 32000 个码点照 A-35 截断并打标记。自己的小事务，不进调用方的事务。用例在 `sessions-platform-notice.integration.test.ts`（4 条）。
2. **可省的回调 `SessionsDeps.onMessageInspected`**（`notify.ts` 是叶子文件：`MessageInspected` 的形状和叫的那一句）：照 `onMerged`（T-0052）的先例。调用点在 `sendMessage`：事务提交、推流之后，投递之前，叫一声、不等待；带会话编号、工程、序号、落库的那一份文本（脱敏后的，或原文）、检查件的命中、那条消息的请求号。回调抛错只记日志，消息照常 201。被拦下的（422）和附件编号不对的（400）走不到这里；平台自己发的（队列派发、继续）也走到这里——入队那一刻不问模型层（裁决 3），落了轨迹之后和别的消息一样问。不给回调时 `sendMessage` 一字不变。用例在 `sessions-inspected-callback.integration.test.ts`（3 条）。
3. **出口多一个类型 `MessageRedactedPayload`**（`events.ts` 的形状本来就在，只是没转手）：安检模块读本模块的事件时要按形状收窄一次，形状只有一份。
4. **命名秘密按规格 IN-21 收紧**（`inspection.ts`，规则在「安检」一节）：这是本片唯一一处既有行为的改动——收紧前 `Error: something went wrong in module X` 这样的整句会被当成「名字: 值」脱敏。设计 12 的 19 条样例逐条对上（`inspection.test.ts` 加一张 15 行的表和名字切段的一条，共 16 条）；第 4 片 A-30 的用例一条没改。
5. **假 Claude Code 多一档**（`apps/api/src/testing/fake-claude.ts`）：`FAKE_CLAUDE_FAIL_START=error` 时往标准错误写一行 `Error: fake-claude: cannot start (exit 1)` 再退 1——给「没就绪就退出时系统条目里的原句读得出来」那条用例用（`sessions-exit-words.integration.test.ts`，1 条）；原来的 `=1` 那一档没动。

行数的处置：`shared.ts` 加了回调那一段会超 400，把工程级互斥锁原样搬到 `locks.ts`（31；`sandboxes.ts`、`merge.ts` 改从那里拿，出口不变），现在 `shared.ts` 382、`service.ts` 290、`messages.ts` 253、`notice.ts` 48、`notify.ts` 44。`apps/api` 里 `compose.ts` 把 `QueueOptions`、`ServersOptions` 两段类型原样搬到 `queue-module.ts`、`servers-module.ts`，安检的接线在 `inspection-module.ts`（`compose.ts` 现在 380 行）；公用件 `testing/sessions.ts` 399、`testing/inspection-stage.ts` 是安检集成测试的现场。

T-0095 实测（2026-12-03，同一台开发机，Windows 11、Node v24.22.3、进程内的库；集成测试按 `--no-file-parallelism` 分批跑）：

- 单元：本模块 11 个文件 **148 条**（`inspection.test.ts` 17 → 33：15 行的报错样本表加名字切段 1 条）。
- 新加的集成 3 个文件 **8 条**全绿（落点见上面第 1、2、5 条）。
- 既有集成，一条断言没改：会话家族 26 个既有文件加 `testing/` 下 3 个，共 **29 个文件 148 条绿**（另 3 条跳过：真件实弹那组，不设环境变量不跑；分两批 118 秒、398 秒）；队列 13 个文件 **86 条**（421 秒）；动到组合根接线和关停次序的另外 7 个文件（`shutdown`、`boot`、`deploy-queue`、`deploy-auto`、删除工程三个）**36 条**（97 秒）。

审查 review-12（同日）：D-01 由编排者修（见「安检」一节），`inspection.test.ts` 再加 11 条（漏网形状的样本、脱敏后的样子），本模块单元 11 个文件 **159 条**。

T-0108 实测（2026-12-03，同一台开发机、Windows 11、Node v24.22.3、进程内的库；机器上同时有别的代理在跑测试，处理器负载的读数在 45 到 100 之间跳，每次跑之前看一眼、高于 90 就等）：

- 单元：本模块 11 个文件 **164 条**绿。
- 新加的集成 `sessions-late-ready.integration.test.ts` **2 条**：修之前两条都红（窗口里状态五次读全是 running、多一条 started、第二个聊天位 409；就绪之后停、`turn_start` 迟到把工作态翻真），修后绿；去掉两处新判断再跑红、复原绿。
- 配额那一条（`sessions-autostart`，`-t 409` 只选中它、另 3 条跳过）单条连跑 **10 次全绿**，每次 11.5 到 19.6 秒。
- 既有集成一条断言没改，串行一批 **12 个文件 57 条绿**（330.78 秒）：`sessions-autostart`、`sessions-late-ready`、`sessions-stop-reset`、`sessions-archive`、`sessions-lifecycle`、`sessions-guards`、`sessions-launcher`、`sessions-claude-adapter`、`sessions-claude-resume`、`sessions-reboot`、`sessions-receipts`、`testing/sessions-platform-caller`。真件实弹那组（`sessions-claude-real`）不设环境变量不跑，没跑。
- `@nexus/sessions`、`@nexus/api` 类型检查 0 错误；`pnpm gate:l0` 六步绿（范围一步：声明 5 条路径、改动 4 个文件、越界 0 个）。

