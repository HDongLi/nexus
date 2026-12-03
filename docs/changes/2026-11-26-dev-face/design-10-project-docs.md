# 设计：工程文档——分片上传家族、文件管理、路径墙、工程下的「文档」页（第 7 片，模块 project-docs）

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-03 |
| 状态 | 定稿（2026-12-03 编排者裁决：文末九道待裁点全部采纳推荐；「规格要对齐的地方」八行照写，八处带日期的勘误已落进规格）。实现照它做，改动走新的变更 |
| 对应的规格 | [规格：工程文档](../../spec/project-docs.md)（五十六条，PD-01 到 PD-56，十八条路由，2026-12-03 定稿；本文定稿时落进去八处带日期的勘误，见「规格要对齐的地方」） |
| 读者 | 后端实现代理（T-0091）、页面实现代理（T-0092）、审查代理（照「验证」一节逐条验）、编排者 |
| 跟着 | [proposal.md](proposal.md)、[设计 09](design-09-data-jobs.md)（分片会话、清扫、大体积流式、取走是直链；两个模块只是做法像，零 import、不共用表）、[设计 06b](design-06b-deploy.md)（定时器、后台工作、和别的模块接线、符号链接用例怎么跳过）、[设计 07](design-07-git-access.md)（一个模块带页面；请求体流式与上限；Windows 上不拆请求体的流）、[设计 08](design-08-project-deletion.md)（记录比工程活得久）、[ADR 0002](../../adr/0002-模块解剖与契约管线.md)、[ADR 0006](../../adr/0006-模块之间的三种关系.md)、[ADR 0004](../../adr/0004-视觉语言.md)、[ADR 0007](../../adr/0007-新建工程的耗时与预算例外.md) |

行为以规格为准。规格把这一片定成**新模块**，目录 `modules/project-docs`，包名 `@nexus/project-docs`，契约的标签也是 `project-docs`。规格「事件」一节原把 `source` 写成驼峰的 `projectDocs` 并留了活口「设计若换了模块名跟着改」：契约包的 `moduleName` 只认小写字母、数字、连字符，驼峰过不了形状闸，所以**模块名、`source`、事件名的头一段都是 `project-docs`**（同数据工单 DJ-75 的勘误；规格已带日期勘误，见文末）。规格没写到、实现要拿主意的地方，本文定下并说为什么。文里的位置一律是占位符（`<文档根>`）。

## 目标与非目标

**目标**：照规格把这一片落成可以并行实现的两张卡——十八条路由的契约、一张表一条迁移、三个事件、分片上传的会话状态机（按偏移流式落盘、一条记录一次只收一片）、清扫、路径墙（三个纯函数加符号链接解析）、只给一条路由的位置、对工程模块的只读出口、工程下的「文档」页和它的端到端。

**非目标**（规格「明确不做的」之外，本设计再加四条）：不做下载的断点（`Range`）——规格「未确定」留给有人拖到一半断了再提；不做盘上「没有记录的半截文件」的清扫——规格定了半截留着给人重传时选（PD-39、PD-40），清它就是替人做决定；不做文档目录在两类文件系统之间搬家时的名字归一（「浏览与搜索」一节说清差别）；不给工程模块的删除加「有文档」的挡板（PD-47：这一片不在删除里做任何事）。

## 术语

规格术语表里的词照用。本文新用五个：

| 词 | 意思 |
|---|---|
| 工程目录 | `<文档根>/<工程编号>/`：一个工程的文档根。规格里的「文档根」指的就是它；「文档根」在本文里有时也说成「根」，相对路径从这里起算 |
| 总目录 | 配置项 `PROJECT_DOCS_ROOT` 给的那个目录：所有工程的文档目录都直接放在它下面 |
| 在传的那一片 | 一条上传记录同一时刻只接受一片（PD-19）：进程内每条记录一条互斥链，拿到链的那一片 |
| 活动时刻 | 上传记录上的一列 `last_active_at`：开传、追加、收口尝试都写它；清扫按它判「没动静」（PD-39）。接口上的 `UploadRecord` 没有它 |
| 路径墙 | 三道：相对路径的规则（PD-07）、名字的规则（PD-08）、解析后仍在工程目录之内（符号链接解析后再比） |

## 模块边界

```
浏览器 ──会话 cookie──▶ 访问闸 ──▶ /api/v1/projects/{projectId}/docs/…（十八条）──▶ project-docs 模块 ──┬──▶ project_docs_uploads + 事件（同事务）
                                                                                                   ├──▶ <文档根>/<工程编号>/…（文件系统：唯一的写者）
                                                                                                   ├──▶ 清扫：一个定时器，60 分钟一轮；unref、登记、关停清（不留线程）
                                                                                                   └──▶ projects 出口：canSee（只读）
平台启动：…→ 发布对账 → （数据工单对账）→ 工程文档清扫一轮并约下一轮 → 听端口
平台关停：Git 端点 → 发布 → 工程文档（清定时器，等在跑的那一轮至多 2 秒）→ （数据工单）→ 服务器 → 队列 → 会话 → 关库
```

- **依赖只有一个方向**：`project-docs` 依赖 `projects` 的出口和基础包；`projects` 对它零 import。对身份模块零运行时调用（「现在是谁」由访问闸放进上下文）；对会话、队列、发布、服务器模块零 import；对数据工单模块零 import（PD-47、DJ-76：两边只是做法像，各管各的表）。`pnpm run arch` 要过。
- **对工程模块**：看不看得见只问 `service.canSee(caller, projectId)`（G-32，组合根接线，同队列、发布、数据工单）。十八条路由每条先问它，看不见一律 404 `not_found`，和编号不存在回得逐字一样（PD-03）。上传记录按它所属的工程判，不按创建人判（PD-42）。
- **对事件日志**：写库和发事件同一个事务（PD-45）；发出去之前先过 `events.ts` 的形状，多一个键当场抛（PD-44 靠这道闸）。
- **对工程删除**：不接任何钩子、不加挡板。工程删掉之后上传记录的行和文档目录都原地留着；第 8 片事件投递接上之后订阅 `projects.project.deleted` 自己清（PD-47，规格的编排者裁决第 2 题）。上传记录表的 `project_id` **不建外键**（裁决 1；规格 PD-47 那两句相抵，已出勘误）。
- **写者唯一**（规格「模块边界」）：上传记录和工程目录只有它写。文档目录不在任何仓库、任何检出里（PD-06、PD-10）：十八条路由不碰 git、不碰裸仓。

| 对谁 | 要什么 | 形状 | 只增还是有改 |
|---|---|---|---|
| 工程模块 `projects` | 看不看得见 | 现成的 `service.canSee(caller, projectId): Promise<boolean>` | 不动 |
| `@nexus/timers` | 清扫的定时器 | 现成的 `Timers`（`set`、`clear`）、`createRealTimers`（每个都 unref）、测试用的 `createFakeClockTimers` | 不动 |
| `@nexus/event-log` | 发事件 | 现成的 `emit(input, tx?)` | 不动 |
| 应用层 `apps/api` | 接线、配置、启动与关停顺序、契约来源、测试缝 | 下面「组合根怎么接」 | 有改 |

组合根的接线放在 `apps/api/src/project-docs-module.ts`（`deploy-module.ts` 的先例；`compose.ts` 现在 375 行，只往里加十来行）：

```ts
createProjectDocsModule({
  db, eventLog,
  canSeeProject: (caller, projectId) => projects.service.canSee(caller, projectId),
  root, timers, log, now,   // 测试缝（repo、tuning、canSeeProject、files）换了就写在这儿
});
```

- `ComposeInput` 加 `projectDocsRoot: string`（配置项 `PROJECT_DOCS_ROOT`；`main.ts` 传进来，`testing/kit.ts` 缺省指到本进程的临时目录）和 `projectDocs?: ProjectDocsOptions`（测试缝：`repo`、`timers`、`tuning`、`canSeeProject`、`files`，下面「验证」）；`Composed` 加 `projectDocs`。
- 模块在发布模块之后建；启动序列在发布模块 `start()` 之后加两句：`await projectDocs.service.sweeper.sweepNow()`、`projectDocs.service.sweeper.start()`（在数据工单对账之后也行，谁先谁后没有依赖）。`shutdown.ts` 在发布模块之后加一句 `await composed.projectDocs.service.shutdown()`：只清定时器、等在跑的那一轮（至多 2 秒），不改任何记录的状态。
- 清扫的定时器**自带一个**，不借服务器模块的 `createKeepalive`：为一个 60 分钟的定时器让工程文档依赖服务器模块，读起来像两件事没分家（设计 09 待裁点 2 同一个理由，编排者采纳了）。形状照它：`sweepNow()`、`whenIdle()`、`shutdown()`、`state()`，一轮不叠着自己，每轮结束才约下一轮，关停先清定时器。

### 文件怎么分

每个文件 ≤400 行、`service.ts` ≤300 行（铁律 8）。SQL 只在 `repo.ts`（架构闸只认 `repo` 或 `repo-<一段小写字母数字>`）和 `schema.ts`；`schema.ts` 不依赖本模块别的文件。`routes.ts`、`upload-routes.ts` 只依赖 `http-kit`、`zod` 和本模块的纯数据文件（铁律 5）。

| 文件 | 一句话职责 |
|---|---|
| `modules/project-docs/index.ts` | 唯一出口：装配、汇总绑定、导出契约、码、事件、表、调参的缺省 |
| `routes.ts`、`upload-routes.ts`、`schemas.ts` | 十三条浏览与管理的声明、五条上传的声明（纯数据）；`Entry` 七键、`UploadRecord` 十键、请求体、查询串 |
| `bindings.ts`、`upload-bindings.ts` | 十八条路由的处理函数（解析入参、调用用例、结果翻话）；`index.ts` 只汇（`admin-bindings.ts` 的先例） |
| `codes.ts`、`events.ts`、`sentences.ts` | 七个失败码；三个事件与 payload 形状；一句句人话、文件系统报错到码的归族（纯函数） |
| `rules.ts`、`mime.ts`、`http-files.ts` | 路径墙的三个纯函数（PD-07、PD-08、PD-09）；按文件名猜类型的小表；`Content-Disposition` 两种文件名的拼法（纯函数） |
| `shared.ts` | 依赖的形状、上下文（`emit`、`report`）、`Caller`、`ProjectDocsTuning` 与缺省、`Files`（文件系统那一层的接口） |
| `schema.ts`、`repo.ts` | 上传记录表；它的 SQL |
| `service.ts` | 门面，只做分派 |
| `fs-ops.ts` | 文件系统那一层：解析到工程目录之内（符号链接解析后再比）、按不撞名的名字建、整棵复制、数一数再删、清空目录；全部异步 |
| `browse.ts`、`create.ts` | 列目录、子文件夹、搜索；新建目录、新建空文件 |
| `change.ts`、`text.ts` | 改名、复制、移动、删除；读文本、写文本 |
| `download.ts` | 下载：先 `stat` 定长度，再一块一块回 |
| `begin.ts`、`append.ts`、`settle.ts` | 探测、开传（新记录、续传、冲突）；追加一片和一条记录的互斥链；收口、放弃 |
| `sweeper.ts` | 两条清扫规则和它的定时器 |
| `*.test.ts` | 三个规则（表驱动）、类型表、`Content-Disposition`、事件名与形状、调参缺省值、句子（都不碰数据库） |

| `apps/api`、别的模块 | 改什么 |
|---|---|
| `apps/api/src/project-docs-module.ts`（新）、`compose.ts`、`main.ts`、`shutdown.ts`、`config.ts`、`project-docs-root.ts`（新，照 `projects-root.ts`） | 接线与测试缝；启动和关停顺序各加一两句；配置项 `PROJECT_DOCS_ROOT` 与缺省；启动时建总目录 |
| `apps/api/src/contract-sources.ts` | 加一行 `projectDocsContract` |
| `apps/api/src/testing/project-docs-stage.ts`、`project-docs-*.integration.test.ts`、`project-docs-contract.test.ts`、`config.test.ts`、`edge-nginx.test.ts` | 集成现场、八个集成文件、契约测试、配置缺省值的一条、边缘模板数值的一条 |
| `apps/api/drizzle/*_project_docs.sql` 加 `meta/` | 迁移一条（序号由 T-0091 生成时接在届时最大的后面，不写死） |
| `README.md` | 「第一次用」的配置清单加一项 |
| `apps/web`、`packages/ui-kit` | 「文档」页、上传队列、失败翻译、工程详情的入口、端到端（T-0092） |

## 契约

十八条都在 `/api/v1/projects/{projectId}/docs` 下（Grep 过全部路由声明：`docs` 这个段没人用；数据工单设计占的是 `data-jobs`）。访问级别都是 user。字段名 ASCII。下文 `{…}` 省略前缀。

### 十八条路由（规格「路由与总则」的表）

| # | 方法与路径 | operationId | 请求 | 成功 | 声明的失败 |
|---|---|---|---|---|---|
| 1 | `GET {…}/entries` | `listDocEntries` | 查询串 `path`?（省略或空串是文档根） | 200 `{ entries: Entry[], truncated }` | 400、401、404、500 |
| 2 | `GET {…}/tree` | `listDocFolders` | 查询串 `path`?（同上） | 200 `{ entries: Entry[] }`，只含子文件夹 | 400、401、404、500 |
| 3 | `POST {…}/directories` | `createDocDirectory` | `{ path }`（要建的文件夹自己的相对路径） | 201 `{ entry }` | 400、401、403、404、409、500 |
| 4 | `POST {…}/files` | `createDocFile` | `{ path }` | 201 `{ entry }`，0 字节，撞名自动「 (N)」 | 400、401、403、404、500 |
| 5 | `PATCH {…}/entries` | `renameDocEntry` | `{ path, name }` | 200 `{ entry }`，改名后的 | 400、401、403、404、500 |
| 6 | `POST {…}/entries/copy` | `copyDocEntry` | `{ path, destination? }` | 201 `{ entry }`，新位置上的 | 400、401、403、404、500 |
| 7 | `POST {…}/entries/move` | `moveDocEntry` | `{ path, destination? }` | 200 `{ entry }`，新位置上的 | 400、401、403、404、500 |
| 8 | `DELETE {…}/entries` | `deleteDocEntry` | 查询串 `path`（必给） | 200 `{ removed: "directory" \| "file", files, bytes }` | 400、401、403、404、500 |
| 9 | `GET {…}/download` | `downloadDocFile` | 查询串 `path`（必给） | 200，文件的字节流（头见「下载」） | 400、401、404、500 |
| 10 | `GET {…}/content` | `readDocContent` | 查询串 `path`（必给） | 200 `{ path, content }` | 400、401、404、413、422、500 |
| 11 | `PUT {…}/content` | `writeDocContent` | `{ path, content }` | 200 `{ entry }` | 400、401、403、404、413、500 |
| 12 | `GET {…}/search` | `searchDocEntries` | 查询串 `q`（必给，可以是空串） | 200 `{ entries: Entry[], truncated }` | 400、401、404、500 |
| 13 | `GET {…}/location` | `readDocLocation` | 无 | 200 `{ location }`：工程目录在服务器上的位置 | 400、401、404、500 |
| 14 | `GET {…}/uploads` | `probeDocUpload` | 查询串 `path`（必给） | 200 `{ size }`：盘上字节数，没有文件是 0 | 400、401、404、500 |
| 15 | `POST {…}/uploads` | `beginDocUpload` | `{ path, size, overwrite? }` | 201 `{ upload: UploadRecord, offset }`（新建）；200 续传或冲突（下面） | 400、401、403、404、500 |
| 16 | `POST {…}/uploads/{uploadId}/chunks` | `appendDocUploadChunk` | 查询串 `offset`（必给，非负整数）、`replace`?（只认 `1`）；请求体 `application/octet-stream`，这一片的原始字节 | 200 `{ size }`：盘上字节数 | 400、401、403、404、409、413、500 |
| 17 | `POST {…}/uploads/{uploadId}/finish` | `finishDocUpload` | `{ size? }` | 200 `{ upload, entry }` | 400、401、403、404、409、500 |
| 18 | `POST {…}/uploads/{uploadId}/fail` | `failDocUpload` | `{ error? }`（至多 200 个码点） | 200 `{ upload }` | 400、401、403、404、500 |

- **`Entry` 恰好七个键**（规格「几样形状」）：`path`（相对路径）、`name`（最后一段）、`kind`（`directory`、`file`）、`size`（字节数，整数，文件夹是 0）、`modifiedAt`（带时区的 ISO 8601）、`mimeType`（按文件名猜，猜不出是 `application/octet-stream`；文件夹是空串）、`hasChildren`（布尔，只对文件夹有意义）。
- **`UploadRecord` 恰好十个键**：`id`、`projectId`、`path`、`declaredBytes`、`receivedBytes`（非负整数）、`status`（`uploading`、`done`、`failed`、`canceled`）、`reason`（没有是空串）、`createdById`、`createdAt`、`finishedAt`（**没有是 `null`**，同队列的 `Task` 和数据工单的 `DataJob`；规格那段写的「空」读作 null）。
- **请求体和查询串都是严格对象**（多一个键 400 `invalid_request`）。`projectId`、`uploadId` 必须是编号的形状；`size`、`offset` 必须是非负的安全整数，`overwrite` 是布尔，`content` 是字符串。`path`、`destination`、`name` 只在形状层查「是字符串、至多 4096 个码点」；PD-07、PD-08 的规则由用例判，回的是 `project_docs_path_invalid`（PD-02 点名要这个码）。校验的次序：形状（框架，400 `invalid_request`）→ 可见性（404）→ 路径墙（400 `project_docs_path_invalid`）→ 文件系统。
- **续传与冲突的 200** 是按 `conflict` 分支的两形状：冲突是规格写的 `{ upload: null, conflict: true, size }`；续传是 `{ upload: UploadRecord, conflict: false, size, offset }`——没有新建记录所以不是 201，`offset` 和 `size` 都是盘上字节数。
- **`destination` 可省**：省略就是文档根（裁决 8——规格说「空串只在列文档根时合法」，可复制、移动到根总得有个写法）；给了就是目标文件夹的相对路径，不合 PD-07 回 400。
- **第十六条的请求体是整片的原始字节**（`application/octet-stream`），不走表单。理由三条：规格写的就是「请求体是这一片的原始字节」；没有 multipart 的界和头，`Content-Length` 就是这一片的字节数，快门看得准；浏览器拿 `File.slice()` 切出的片段直接当请求体发，浏览器自己从盘上流着读，整片不进页面的内存。声明写成裸 JSON Schema（`type: string`、`format: binary`），不用 zod 形状——同附件上传的理由：zod 形状会让框架挂上读整份请求体的校验中间件。请求体检查那一道只看声明了 JSON 的路由，这条不经过；生成的客户端里这个请求体的类型是字符串，页面传片段时要转一次类型并用客户端的 `bodySerializer` 原样交出去（「页面」）。
- **七个失败码在 `codes.ts`**，起名照 `http-kit` 那套 `<模块>_<事>`（下划线，同 `queue_not_retryable`、`projects_slug_taken`）：

  | 码 | 状态 | 什么时候 |
  |---|---|---|
  | `project_docs_path_invalid` | 400 | 相对路径不合 PD-07、名字不合 PD-08；路径上该是文件夹的那一段是文件；要开传、要读、要下载、要探测的路径上是文件夹；把文件夹移进它自己的子树（PD-31）；删除时路径是空的（PD-32） |
  | `project_docs_conflict` | 409 | 新建目录时已有同名的（PD-27）；「 (N)」从 1 试到 999 都占着（PD-09） |
  | `project_docs_offset_mismatch` | 409 | 追加时 `offset` 和盘上字节数不等；`message` 带盘上字节数（PD-16） |
  | `project_docs_size_mismatch` | 409 | 收口时盘上字节数和申报长度不等；记录同时置失败（PD-20） |
  | `project_docs_too_large` | 413 | 一片超过上限（PD-18）；读或写的文本超过上限（PD-34、PD-35）。`message` 带上限的字节数 |
  | `project_docs_not_text` | 422 | 读文本时这个文件解不成 UTF-8（PD-34） |
  | `project_docs_not_found` | 404 | 追加、收口、放弃一条不存在、或者**已经不是上传中**的记录（裁决 2）；收口时盘上没有这个文件（PD-20） |

  找不到（路径合规则但盘上没有，含工程目录还没建出来时的列目录）是已有的 `not_found`（404）；看不见和编号不存在也是它，三句话可以不同、码相同；形状不合是 `invalid_request`（400）；没登录 `auth_required`（401）；写方法带了别的来源的 `Origin` 是 `csrf_origin_mismatch`（403，来源校验）；没接住的异常是 `internal_error`（500）。`message` 文案不固定，但**每一句都是平台写的常量句**（「位置不外漏」）。
- **旧路径不保留**：归这一片的旧路径（`/api/projects/{name}/docs/…` 一族）打到 404——访问闸对没有声明的路由本来就回 404，模块不写代码。
- **OpenAPI 产物**：`pnpm contracts` 重生成 `packages/api-client/openapi.json` 和 `packages/api-client/src/schema.d.ts`，和代码一起提交（T-0091）。`app.test.ts` 里「文档和代码一致」那条会盯着重生成。
- **契约测试怎么钉住**（`apps/api/src/project-docs-contract.test.ts`，只读生成的文档）：十八条操作的 `x-auth` 都是 user、`security` 都是 cookie、路径参数名是 `projectId`、`uploadId`；标签 `project-docs` 下恰是十八条；`Entry` 七键、`UploadRecord` 十键逐键对类型；十七条（除第十三条）的请求体和全部回应里没有名字含 `root`、`dir`、`absolute` 的字段，也没有 `location`；第十三条的回应里有 `location`（PD-04）；每条声明的状态码和上表一致；第十六条的请求体媒体类型是 `application/octet-stream`；第十五条 200 的形状里 `conflict` 是真和假两个分支。

## 表

迁移一条（名字 `<序号>_project_docs.sql`，序号由 T-0091 生成时接在届时最大的后面；现在是 `0017`，几张实现卡并行时各自顺延），由 `drizzle-kit generate --name project_docs` 从 `schema.ts` 生成，连同快照和日志。集成测试里真跑过表才算数（`migrate:check` 只重放 SQL）。

| 表 | 列 | 键与约束 |
|---|---|---|
| `project_docs_uploads` | `id`（uuid）、`seq`（bigserial）、`project_id`（uuid）、`path`（text）、`declared_bytes`（bigint）、`received_bytes`（bigint，缺省 0）、`status`（text）、`reason`（text，缺省空串）、`created_by_id`（uuid）、`created_at`、`last_active_at`、`finished_at`（可空）；时间都带时区 | 主键 `id`。检查约束：`status` 四值。**一条路径同一时刻至多一条上传中的记录**：部分唯一索引 `(project_id, path) WHERE status = 'uploading'`（PD-15）。索引 `(project_id, path, seq)`（「这个路径最新的一条」，PD-14）、`(last_active_at) WHERE status = 'uploading'`（清扫）、`(finished_at) WHERE status <> 'uploading'`（清扫）。**没有外键**（下面） |

```sql
CREATE TABLE project_docs_uploads (
  id uuid PRIMARY KEY, seq bigserial NOT NULL, project_id uuid NOT NULL, path text NOT NULL,
  declared_bytes bigint NOT NULL, received_bytes bigint NOT NULL DEFAULT 0,
  status text NOT NULL, reason text NOT NULL DEFAULT '', created_by_id uuid NOT NULL,
  created_at timestamp with time zone NOT NULL, last_active_at timestamp with time zone NOT NULL,
  finished_at timestamp with time zone,
  CONSTRAINT project_docs_uploads_status_check
    CHECK (status IN ('uploading', 'done', 'failed', 'canceled')));
CREATE UNIQUE INDEX project_docs_uploads_one_open_per_path
  ON project_docs_uploads (project_id, path) WHERE status = 'uploading';
```

- **`project_id` 只存编号、不建外键**（裁决 1）。规格 PD-47 原写「上传记录表的工程编号引用工程表（不许删）」，同一句的后半又写「工程删掉之后，上传记录和文档目录都先留着」，验收要「删一个传过文件的工程：上传记录的行数不变」（勘误已落进规格：只存编号、不建外键，列照旧）。「不许删」的外键让库在删工程那一步拒绝（工程模块把这种拒绝翻成 409 `projects_delete_blocked`，`modules/projects/remove.ts`）：传过文件的工程就永远删不掉，验收走不到。设计 08 裁决 1 对发布记录是同一个三选二（工程要删、记录要留、外键要留只能取二），裁的是「去掉外键、列照旧」；数据工单 DJ-76 的勘误同此。
- **`seq` 管「最新的一条」**：`created_at` 只记到毫秒，同一毫秒里先后开的两条靠它分先后（队列的 `enqueue_seq` 是先例，迁移 0017 就是为补这个号加的）。接口上没有它。
- **`last_active_at` 也不进接口**：活动时刻是清扫用的，`UploadRecord` 的十个键是规格定的。
- **`created_by_id` 不建外键**：建过上传的账号照样能删（会话规格 A-10 的同一条理由）。上传都是登录的人开的，所以它非空。
- **没有「盘上位置」列**：文件的位置由工程编号和 `path` 算出来，表里不存绝对路径（PD-04、PD-44）。
- 仓储 `createProjectDocsRepo()` 回一个 `ProjectDocsRepo`：`insert`、`findById`、`latestOnPath`（按 `seq` 倒序取一条）、`cancelUploadingOnPath`、`touch`（活动时刻、已收字节）、`settle`（带状态条件的 `UPDATE`，回改到的那一行或没有）、`failIdle`、`deleteSettledBefore`。测试缝 `ProjectDocsOptions.repo`：换成写入之后故意抛错的，验事件跟着回滚（PD-45）。

## 事件

三个事件在 `events.ts`，`source` 是 **`project-docs`**（规格的勘误，见上），`subject` 是工程编号，payload 全是严格对象，发出之前先过形状。

| 事件 | 谁发 | 什么时候 | payload |
|---|---|---|---|
| `project-docs.file.uploaded` | 收口（请求） | 记录置完成的同一个事务 | `projectId`、`uploadId`、`path`、`size`、`actorId` |
| `project-docs.entry.deleted` | 删除（请求） | 盘上删完之后的事务 | `projectId`、`path`、`kind`（`directory`、`file`）、`files`、`bytes`、`actorId` |
| `project-docs.entry.changed` | 新建目录或文件、改名、复制、移动、写文本（请求） | 盘上改完之后的事务 | `projectId`、`path`（新位置）、`action`（`created`、`renamed`、`copied`、`moved`、`edited`）、`actorId` |

- 三个名字都是三段，`eventName` 现有规则放行。`actorId` 必有（都由人触发），`traceId` 是该请求的请求号（等于响应头 `x-request-id`）。
- 读、搜索、下载、探测、开传、追加、放弃、清扫**不发事件**（PD-43；放弃和清扫只改记录）。清扫发的没有请求号可带——它根本不发。
- payload 里没有服务器上的位置、没有文件内容（PD-44）：`path` 是相对路径，事件里不带旧路径（规格的键表没列，就不加）。
- **盘上的改动在事务之前**（删除、改名、复制、移动、写文本）：这些操作在库里只有事件这一样写入，文件系统改不成也就没有事件；事件写不进去（事务回滚）时盘上的改动不回滚，只回 500、记错误日志。收口是反过来：盘上的字节早已落定，事务里只有记录和事件（PD-45 的验收「仓储在写入后抛错」对五种场合都成立）。

## 行为

### 文档根与路径墙

**文档根**（PD-06）：`<文档根>/<工程编号>/`。总目录是配置项（「配置」），启动时建出来（同 `PROJECTS_ROOT` 的做法：建不出来就起不来）；工程目录**第一次有人往里写时**才建（追加一片、新建目录或文件、复制、移动、写文本都会 `mkdir` 递归建到目标为止；列目录、搜索、探测、给出位置都不建）。新建工程后它不存在，传一个文件后恰好多出 `<编号>` 一个目录。

**三个纯函数**（`rules.ts`，表驱动的单元测试，样本收齐规格「验收」列）：

| 函数 | 规则 | 通过的样本 | 不通过的样本 |
|---|---|---|---|
| `normalizeRelativePath(raw)` → `{ ok: true, path }` 或 `{ ok: false }` | 反斜杠当 `/`；去掉**尾部**的 `/`；按 `/` 切开后没有空段、没有 `.`、没有 `..`；不以 `/` 开头（裁决 7） | `资料包/子/a.pdf`、`x\y.zip`、`资料包/` | `../escape.zip`、`a/../../b`、空串（只有列目录、子文件夹两处把它读作根）、`a//b`、`.`、`/a`、`a/./b` |
| `normalizeName(raw)` → `{ ok: true, name }` 或 `{ ok: false }` | 去掉首尾空白后：不是空、不是 `.`、不是 `..`、不含 `/` 和反斜杠、不含控制字符（Unicode 的 Cc 类）、1 到 255 个码点。存下去的是去掉首尾空白之后的值 | `归档`、`a b.txt`、` x.txt `（存成 `x.txt`）、`.env`、255 个字符 | `.`、`..`、空串、`a/b`、`a\b`、含换行的名字、256 个字符 |
| `uniqueNameCandidates(name)` → 一串候选 | 主名加「 (N)」再接原来的扩展名，N 从 1 到 999。扩展名是最后一个 `.` 之后的段，且那个 `.` 不是第一个字符（`.env` 没有扩展名，候选是 `.env (1)`）；加完超过 255 个码点的候选不列 | `报.pdf` 占着：`报 (1).pdf` 起；`说明`：`说明 (1)` 起 | 候选用尽（999 个都占着）：调用方回 409 `project_docs_conflict`，不再往上找 |

- **撞名的判定不看清单、直接试**：新建文件、改名、复制、移动要找不撞名的名字时，不先 `stat` 再写，而是拿候选名字直接做那一步文件系统操作（新建文件用独占创建，新建目录用 `mkdir`，复制用 `cp` 加「目标已存在就报错」），报「已存在」就试下一个候选，到 999 为止（PD-09、PD-28 到 PD-31）。两个请求同时挑中同一个候选时，文件系统让恰有一个成（同「完整性交给库」的口径，这里是交给文件系统）。改名和移动的末一步是 `rename`：POSIX 上它会悄悄盖掉同名目标，所以改名、移动先 `lstat` 目标、不在才 `rename`（窗口极小，记进「遗留」）。
- **大小写按平台自己文件系统的语义，不做归一**：「这个名字有没有被占着」只问文件系统——Windows 和 macOS 上 `说明.txt` 和 `说明.TXT` 是同一个名字（第二个得到「 (1)」），Linux 的 ext4 上是两个名字（两个都在）。同一份数据从 Linux 搬到 Windows 时，只差大小写的两个名字会撞，那是搬家的事（规格「明确不做的」：旧目录怎么搬进来归客户线迁移）。列目录的排序和搜索的匹配**显式不分大小写**（下面两处），和文件系统无关。
- **解析之后仍在工程目录之内（符号链接解析后再比）**（`fs-ops.ts`，PD-07 的最后一条）：
  1. 纯函数那一步出来的段里没有 `.`、`..`，所以拼出来的候选路径不可能靠字面越出工程目录；能越出的只有**符号链接**（文档目录里的链接只可能是能在服务器上建文件的人放的，上传建不出链接）。
  2. 读的操作（列目录、子文件夹、下载、读文本、写文本、探测、删除、改名、复制的源、移动的源）：`realpath(候选路径)`——链接跟着解到底；解出来不在（`ENOENT`）回 404。然后 `path.relative(realpath(工程目录), 解出来的路径)`：是空串或一段不含 `..` 的相对路径才算在内；以 `..` 开头、或者是一个绝对路径（Windows 上跨盘）就回 400 `project_docs_path_invalid`。工程目录本身不存在时读操作一律 404。
  3. 写的操作（追加一片、新建目录或文件、复制和移动的目标文件夹）：一段一段往下走——每一段 `lstat`：不存在，剩下的段 `mkdir` 递归建出来，建完再 `realpath` 一次；是链接，`realpath` 解到底；是文件而不是最后一段，400。最后同样用 `path.relative` 比。这样 `mkdir -p` 不会顺着一条链接把目录建到工程目录外面去。
  4. **Windows 和 Linux 上各怎么做**：都是 Node 的 `fs.realpath`（异步）加 `path.relative`，代码只有一份。Windows 上 `realpath` 走系统调用解析符号链接和目录联接（junction），回来的是规范大小写的绝对路径；`path.relative` 在 Windows 上不分大小写地比，在 POSIX 上分——恰好是各自文件系统的语义。不缓存 `realpath` 的结果（一次系统调用，便宜；缓存了链接换了就错）。
  5. **集成测试要不要特权**：Windows 上建文件符号链接要开发者模式或管理员（没有就 `EPERM`），建**目录联接**不要特权；Linux 上都不要。所以「指向外面的链接，访问它回 400」用目录联接在 Windows 上也跑；「经文件符号链接读到外面」的几条照设计 06b 的写法：先在临时目录里真建一次链接试水，建不了就 `describe.skipIf`，在名字里写明原因。不用 `process.platform` 判——Windows 开了开发者模式的机器建得了，也该跑。持续集成是 Linux，每条都跑。

### 分片上传

字节直接落在这个路径的最终位置上，不经过别的暂存；断点就是盘上已经落下的那一段（规格「上传」一节的引言）。

#### 状态机

| 从 | 到 | 谁触发 | 同一事务里 | 事件 |
|---|---|---|---|---|
| （没有） | 上传中 `uploading` | 开传（盘上没有字节，或带了覆盖旗）：**先**把同一路径上还在上传中的记录置已取消 | 取消旧的、插新的（路径、申报长度、创建人、活动时刻） | 无 |
| 失败、上传中 | 上传中 | 开传（续传：同尺寸，记录是上传中，或是失败且盘上小于申报） | 记活动时刻；原是失败的改回上传中、清原因；申报长度不动 | 无 |
| 上传中 | 上传中 | 追加一片成功 | 记活动时刻、已收字节 | 无 |
| 上传中 | 完成 `done` | 收口，盘上字节数等于申报长度 | 改状态、已收字节记成盘上大小、收场时刻；发事件 | `file.uploaded` |
| 上传中 | 失败 `failed` | 收口，长度不等（原因带盘上和申报两个数）；放弃（原因取调用者给的，没给写「客户端放弃」）；清扫：12 小时没动静（原因「长时间没有动静」） | 改状态、原因、收场时刻；盘上一个字节不动 | 无 |
| 上传中 | 已取消 `canceled` | 同一路径开了新的上传（原因「被新上传取代」） | 改状态、原因、收场时刻 | 无 |
| 完成、失败、已取消 | （删行） | 清扫：收场满 24 小时 | 删行；盘上不动 | 无 |

每次改状态都是**一条带条件的 `UPDATE … WHERE id = $1 AND status = 'uploading'`**（核对现状再写，Q-13 的同一条）：回 0 行就是「别人刚改了」，调用方照「这条上传已经结束」回 404 `project_docs_not_found`（收口、放弃、追加都一样，裁决 2）——放弃打到一条已完成的记录时尤其不能把它改成失败。

#### 五个动作

| 动作 | 做什么 |
|---|---|
| 探测（PD-12） | 照路径墙读的规则解析之后 `stat` 盘上这个路径：是文件回字节数；不存在回 0；是文件夹回 400 `project_docs_path_invalid`（页面的「保留两者」靠它找空名，文件夹占着的名字也算占着）。什么都不建，不碰库 |
| 开传（PD-13、PD-14、PD-15） | 看得见 → 404。路径墙；路径上是文件夹 → 400 `project_docs_path_invalid`。盘上字节数是 0，或者带了覆盖旗：一个事务里取消同路径上传中的旧记录、插一行，回 201 和 `offset` 0（盘上的旧文件此刻**不动**，到第一片才截）。否则取这个路径最新的一条记录：申报长度等于这次、且它是上传中，或者它是失败且盘上字节小于申报——续传：记活动时刻、原是失败的改回上传中，回 200 和它的编号、`offset` 等于盘上字节数。其余情形（盘上是一个完整的旧文件、别的来源放的文件、记录已完成、记录已清扫、尺寸不同）回 200 冲突：不开记录、盘上不动。撞上「一条路径一条上传中」的唯一索引就整段重来一次（第二次的取消那一句看得见对方已提交的行） |
| 追加一片（PD-16、PD-17、PD-18、PD-19） | 见下面「一片怎么落盘」 |
| 收口（PD-20） | 排在这条记录的互斥链上。记录不存在或不是上传中 → 404 `project_docs_not_found`。盘上没有这个文件 → 404 同一个码。要比的长度取请求给的，没给用开传申报的；不等于盘上字节数：置失败（原因「盘上 N 字节，申报 M 字节」）、回 409 `project_docs_size_mismatch`，盘上留着。对上了：置完成、已收字节记成盘上大小，同一个事务发 `project-docs.file.uploaded`，回记录和条目 |
| 放弃（PD-21） | 记录不存在或不是上传中 → 404。置失败，原因取调用者给的（没给写「客户端放弃」），盘上的字节留着，回这条记录 |

- **一条记录一次只收一片**（PD-19）：进程内每条记录一条互斥链（`Map<记录编号, Promise>`，数据工单分片会话的同一个做法）。追加、收口、放弃都排在链上；探测只 `stat`，不排。两片同偏移同时到，后到的一片等前一片落定，再看到盘上字节数已经变了，回 409。
- **记录找得到、但 `projectId` 对不上**（记录属于别的工程）：404 `project_docs_not_found`，不说它属于谁。
- **上传中的文件不锁、不藏**（PD-23）：列目录、下载看得到它，下载到的是 `stat` 那一刻盘上的那一段。

#### 一片怎么落盘（PD-16 到 PD-19）

请求体是整片的原始字节（「契约」）。处理函数的次序：

```
1 可见性   看不见 → 404；记录不在、不是上传中、不属于这个工程 → 404 project_docs_not_found
2 路径墙   记录里的相对路径按写的规则解析到工程目录之内（父目录不在就一并建出来）
3 快门     Content-Length 头就超过一片的上限 → 413，一个字节都不读（同附件上传、Git 端点的快门）
4 互斥     排进这条记录的链；拿到才看盘
5 核对     打开文件：带 replace=1 且 offset 是 0 → 截断重写，不看盘上有多少；否则盘上字节数等于 offset 才写
           （offset 是 0 而盘上是 0 字节或没有文件，就是新建），不等于 → 409，message 带盘上字节数
6 落盘     请求体的流读到一块（至多 64 KiB）就从 offset 起按位置写一块，背压靠写句柄的 Promise；
           内存里只有当前这一块和两个数。整片不读进内存
7 超限     没带 Content-Length、或者它说谎、数到超过上限：停止读（不拆请求体的流），把文件截回 offset，
           回 413——请求收场后盘上一个字节都不多；带 Content-Length 的（浏览器发的都是）走不到这一步：
           长度是连接的框架定的，带了的请求体就恰好那么长，超不出第 3 步已经放行的数
8 收尾     流正常结束：回盘上字节数，记活动时刻和已收字节（一条带状态条件的 UPDATE；回 0 行是别的请求
           刚取消了它，盘上落了的字节归那条新上传处置）。流中途断了（客户端走了）：落了多少算多少，同样
           记已收，回 400（没人收这个回应）
```

- **按偏移写**：`fs.open` 拿到句柄，`handle.write(块, 0, 长度, 位置)`；位置从 `offset` 起一块一块往后数。Windows 上 Node 打开文件缺省带着共享读写，下载流正读着也不挡写（PD-23 的那个窗口）。
- **超限为什么是「截回」而不是「一个字节不落」**（规格 PD-18 的字面）：规格同一段又定「字节直接落在最终位置上，不经过别的暂存」，流着写就得先落后截。验收看的是结果：「探测仍是原值」。浏览器发请求都带 `Content-Length`，第 3 步就拦住了，第 7 步只给不带长度或说谎的调用方。
- **不拆请求体的流、不带 `Connection: close`**（设计 07 的四条实弹）：拆了等于销毁连接，413 送不到客户端；剩下的字节留给 node-server 发完响应后的有界排空。
- **父目录不在就一并建出来**（PD-16）：路径墙写的那一段一段往下走。一段该是文件夹的地方是文件 → 400 `project_docs_path_invalid`。
- **空文件**：页面照常发一片 0 字节的（`offset` 是 0），把文件建出来，再收口；服务端对 0 字节的请求体照第 5、6 步走（第 6 步一块都不读）。
- 一片的内存：一个在途请求一块（至多 64 KiB），一个页面同一时刻只传一个文件；几个页面同时传就是几块。**进程里的库不会看到半片**：已收字节只在一片落定之后记。

### 撞名的两类处置

| 场合 | 处置 | 规格 |
|---|---|---|
| 新建目录，已有同名（文件或文件夹） | 409 `project_docs_conflict`，原目录不动；页面挨着输入框说「已经有同名的了」 | PD-27（规格的编排者裁决第 4 题） |
| 新建文件、改名、复制、移动，目标已有同名 | 自动「 (N)」（上面 `uniqueNameCandidates`），回应里给出实际用上的名字；页面拿回应里的名字重画那一行 | PD-09、PD-28 到 PD-31 |
| 上传，盘上已有字节 | 不是错：200 冲突，交给人选（覆盖、保留两者、跳过） | PD-14、PD-24、PD-52 |
| 移动的目标文件夹就是源所在的文件夹 | 200 回源条目，盘上不动、不发事件（「没变就不动」，同 P-31）；再往上找「 (N)」没有意义 | 设计定（规格没写） |

### 清扫（PD-39、PD-40，`sweeper.ts`）

一个对象，一轮是 `sweepNow()`；每轮结束才约下一轮（60 分钟），启动时跑一轮。定时器只经构造参数 `timers` 设与清，句柄记在模块里，真实现 unref；关停先清定时器、等在跑的那一轮至多 2 秒。不在任何请求的路上。

| 清什么 | 判据 | 做什么 |
|---|---|---|
| 没动静的上传 | `status = 'uploading'` 且活动时刻距今满 12 小时（用记下的时刻，不看盘） | 一条 `UPDATE … WHERE status = 'uploading' AND last_active_at <= $1`：置失败，原因「长时间没有动静」，收场时刻；盘上的半截留着 |
| 收场的记录 | `status IN ('done', 'failed', 'canceled')` 且收场时刻距今满 24 小时 | 一条 `DELETE`；盘上不动 |

- 两条都是带条件的一句 SQL，不先查后写；一轮里一句一句跑，谁也不等谁。
- 清扫不发事件（规格的三个事件里没有它）。清扫出错只记错误日志，下一轮照跑。
- 记录删了之后同一路径上的半截文件按 PD-14 算「别的来源」：再开传回冲突交人选（PD-40）。

### 浏览、搜索、读写文本、下载

| 用例 | 规则 |
|---|---|
| 列目录（PD-25） | 读直接子项：文件夹在前、其后文件，各组按**小写后的码点**排，相同再按原名（不分大小写是显式的，和文件系统无关；不用随系统区域变的 `localeCompare`）。至多 `entryLimit`（缺省 5000）个，多了 `truncated` 真、回最前面的。文件夹的 `hasChildren` 只对回出来的那几个读一次它的子项。目录不存在（含工程目录还没建）404；路径上是文件 400 `project_docs_path_invalid`。只读盘，不建任何东西 |
| 子文件夹（PD-26） | 同上，只回是文件夹的子项；每一层是一次独立的读，页面不靠缓存里的祖先 |
| 新建目录（PD-27） | 名字过 `normalizeName`；父目录不存在 404；已有同名（文件或文件夹都算）409 `project_docs_conflict`；建成回条目，`hasChildren` 假 |
| 新建空文件（PD-28） | 名字过规则；已有同名按候选找一个不撞名的；独占创建一个 0 字节的文件 |
| 改名（PD-29） | 只改最后一段，位置不变；文件和文件夹都行。新名字过规则；同目录已有同名按候选找。先 `lstat` 目标、不在才 `rename`。文件夹改名后里面的东西自然还在 |
| 复制（PD-30） | 源不动；目标文件夹里多出一份：文件复制内容，文件夹整棵复制（`fs.cp`，递归、目标已存在就报错）。目标里已有同名按候选找。目标文件夹不存在：一并建出来（裁决 3，同移动） |
| 移动（PD-31） | 一次 `rename`（同一个文件系统，没有拷贝窗口）；目标文件夹不存在就一并建出来；已有同名按候选找。把文件夹移进它自己的子树：400 `project_docs_path_invalid`（解析之后目标在源之下）。移走后源位置上因此变空的文件夹一路 `rmdir` 到工程目录为止，工程目录不删；哪一级 `rmdir` 报「不空」（别的上传刚建了东西）就停 |
| 删除（PD-32） | 物理删除。先走一遍数清有几个文件、多少字节（`lstat`，不跟着链接走），再 `rm`（递归；链接本身删掉、不碰它指向的）；回种类、件数、字节。之后变空的上级文件夹一路清到工程目录为止。不存在 404；空路径 400 |
| 下载（PD-33） | `stat` 定长度，`createReadStream(path, { end: 长度 − 1, highWaterMark: 64 KiB })` 接成网页的流一块一块回，不整份进内存；`stat` 之后文件还在长（PD-23）也只回 `stat` 那一刻的那一段，`Content-Length` 和正文对得上。头：`Content-Type`（按文件名猜）、`Content-Length`、`Content-Disposition: attachment; filename="<ASCII 兜底>"; filename*=UTF-8''<百分号编码>`（RFC 5987）。**现在不做 `Range`**：不回 `Accept-Ranges`，带了 `Range` 也回 200 整份。路径是文件夹 400；不存在 404 |
| 读文本（PD-34） | 先 `stat`：超过 `textMaxBytes`（缺省 1 MiB）回 413，一个字节都不读；再读进内存，`TextDecoder("utf-8", { fatal: true })` 解，解不开回 422 `project_docs_not_text`。换行原样（`\r\n` 不改）；BOM 保留（裁决 4）。文件夹 400 |
| 写文本（PD-35） | 只对已存在的文件：不存在 404，文件夹 400。正文的 UTF-8 字节数超过上限回 413、文件不动；否则整体覆盖（UTF-8 写） |
| 搜索（PD-36） | 从工程目录起深度优先走一遍，每一层按列目录的次序读，名字（小写后）含这个词（小写后）的条目收进结果，收到第 `searchLimit` 加 1 个就停；回的结果再按列目录的规则排、至多 `searchLimit`（缺省 200）个，多了 `truncated` 真。只搜文件名，不搜正文，不跟着链接走。空词回空；工程目录还没建回空 |
| 给出位置（PD-04） | 回 `join(总目录, 工程编号)` 的绝对路径（总目录是启动时 `resolve` 过的），工程目录建没建出来都回。只有看得见这个工程的人 |

**MIME 类型**（`mime.ts`）：一张几十项的小表（文档、图片、压缩包、音视频、几种代码和配置的扩展名），按文件名的扩展名（小写）查，查不出 `application/octet-stream`；文件夹是空串。不引入依赖。

**人话句子**（`sentences.ts`，纯函数）：每个码一句，常量或只带数字、相对路径的最后一段。文件系统的报错（`ENOENT`、`EEXIST`、`ENOTDIR`、`EACCES`、`ENAMETOOLONG`……）归族：找不到 → 404 `not_found`；已存在 → 409 `project_docs_conflict`；那一段是另一种东西 → 400 `project_docs_path_invalid`；其余 → 500 `internal_error`，原文连同请求号写日志。**`err.message` 永不进回应**——Node 的文件系统报错原文里带着绝对路径。

### 权限（PD-03、PD-41、PD-42、PD-05）

十八条路由问同一个判据 `canSeeProject(caller, projectId)`；管理员全量（判据自己认）。看不见一律 404 `not_found`，一句话「没有这个工程」，和编号不存在逐字相同；按编号找上传记录时再问一次它属于的工程。读和写不分家。不按来源地址放行任何请求（PD-05）：访问闸不认地址，本模块不加任何按来源的判断；回环地址、`X-Forwarded-For` 写什么都是 401 或照常。

### 位置不外漏：检查表（PD-04、PD-44）

只有第十三条的成功体里出现工程目录在服务器上的位置。位置可能从哪些出口漏出去：

| 出口 | 怎么防 | 测试 |
|---|---|---|
| 成功体 | `Entry.path` 是相对路径；没有别的字段装位置 | 契约：十七条的请求体和回应里没有名字含 `root`、`dir`、`absolute` 的字段；`location` 只在第十三条 |
| 失败体的 `message` | 每一句都是常量或只带数字、名字；文件系统报错原文不进 `message`（`sentences.ts` 是唯一出处） | 集成：每个失败场景的正文不含 `<文档根>` 的值；把文件系统那一层换成在改名时报一句带路径的错的桩：`message` 是人话，日志里有同一请求号的报错行 |
| 失败体的 `details.reason` | 应用层对框架 4xx 的翻译会带 `err.message`：模块不抛带路径的 `HTTPException`，fs 报错不往外抛到那一层 | 集成：同上一条 |
| 事件 | payload 严格形状，只有编号、相对路径、数字、动作 | 集成：每个事件序列化后不含 `<文档根>` 的值、不含写进文件的文本 |
| 日志 | **允许出现**（排障要它）：带请求号、带工程编号；请求日志只记 URL 的路径，不记查询串 | — |
| `UploadRecord.reason` | 平台写的常量句，或调用者自己在放弃时给的话（至多 200 个码点）——是调用者本来就知道的东西 | 集成：平台写的那几句逐字对表 |
| 下载的响应头 | `Content-Disposition` 里只有相对路径的最后一段 | 集成：头里不含 `<文档根>` 的值 |
| 413、400 的快门文案 | 常量加数字 | 集成 |
| 500 | 应用层固定文案「服务器内部错误…」，堆栈只进日志 | 集成 |
| 页面 | 只画相对路径；位置只从第十三条来，只画在标题旁那一处；失败翻译不拼接底层信息 | 端到端：正文里 `<文档根>` 的值只出现在那一处 |
| 接口文档 | 路径模板里只有 `{projectId}` 这类参数 | 契约 |

## 页面（T-0092）

**落点**：工程下一页，`apps/web/src/routes/projects/$projectId_.docs.tsx`，路由 `/projects/$projectId/docs`（文件名的下划线是逃出工程详情的嵌套，同 `$projectId_.queue.tsx`）。入口放在工程详情页抬头右侧的动作位（一个「文档」的次要按钮；数据页的入口也在那一位，两片各加各的）；本页抬头带「回工程详情」——它是这一页的关闭钮，页内没有对话框开着时按 Esc 也回工程详情（规格 PD-49 的「关闭」在这一独立页面上指这两样；页内的对话框自带关闭钮，见下表）。进页面那一次先问一句工程详情：看不见的工程是 404 那张卡（同队列页）；工程目录还没建出来时列目录回 404，页面按「还没有文档」的空态处理。

取数都走生成的客户端（PD-48）。地址字面量只有一处：下载是直链（「下载」）。

```
┌ 工程名 · 文档            [文档目录的位置 ⧉]  给代理说文档在这里时填它      回工程详情 ┐
├──────────────────────────────────────────────────────────────────────────────┤
│  投放区（整块面板都是）：把文件或文件夹拖到这里，或者从电脑上选                      │
│  ┌ 上传清单（投放区下面）──────────────────────────────────────────────────┐  │
│  │ ▸ 资料包/a.pdf      已传 40% · 8 MiB / 20 MiB                          │  │
│  │ ▸ 报.pdf            已存在  [覆盖] [保留两者] [跳过]                     │  │
│  │ ▸ 3 行待选         [全部覆盖] [全部保留两者] [全部跳过]                   │  │
│  └────────────────────────────────────────────────────────────────────────┘  │
├──────────────────┬───────────────────────────────────────────────────────────┤
│ 文件夹的树        │ 路径：文档根 › 资料包 › 2026        [🔍 按文件名搜索]  ＋文件夹 ＋文件 │
│ ▾ 📁 资料包       │ 名称            大小      修改时间      操作                     │
│   ▸ 📁 2026      │ 📁 备份                                   改名 复制 移动 删除 下载 │
│ ▸ 📁 归档         │ 📄 报.pdf       1.2 MiB   …            改名 复制 移动 删除 下载 │
│                  │ 📄 说明.txt     0 B       …            改名 复制 移动 删除 下载 编辑 │
└──────────────────┴───────────────────────────────────────────────────────────┘
```

| 元素 | 内容 |
|---|---|
| 位置 | 标题旁：`InlineCode` 显示 `location`，`CopyButton`，一句「给代理说文档在这里时填它」（PD-04、PD-49）。取失败如实说「位置取不到」，不留空 |
| 投放区（PD-50） | **整个面板都是**：面板的根元素挂拖放的四个事件（进入、离开、悬停、松开）。松开时只看一样：拖来的数据里有没有系统文件（`dataTransfer.types` 含 `Files`）——有就收集上传；没有而带本页自己的标记类型，是面板内部的拖动，交给左边的树处理（移动）。拖进来就开始传，不用再点「开始」（PD-51）。落在哪：当前打开的目录（条目区显示的那一层），拖到左边的某个文件夹身上就落在它里面（裁决 9） |
| 从电脑上选（裁决 6；规格 PD-49 的要素清单已加这一项） | 投放区里一个不起眼的入口「或者从电脑上选」，背后是两个隐藏的文件输入框：选文件的一个（不带目录属性，文件落在当前目录），选文件夹的一个（带 `webkitdirectory`，按 `webkitRelativePath` 当相对路径）。和拖进来的走同一个收集函数 |
| 上传清单（PD-49、PD-51、PD-52、PD-53） | 投放区下面，一行一个文件：相对路径、进度（已确认的百分比和「已传 x / 共 y」，`formatSize`）、状态。状态：排队、上传中、等选择、已存在（跳过）、完成、失败（原因常显）。重名的行给三个按钮；待选的多于一行时清单顶上多一行「全部覆盖、全部保留两者、全部跳过」。失败不消失 |
| 树（PD-26、PD-54） | 左边只有文件夹。进页面读根一层；展开一个文件夹才读它的子文件夹（一次独立的读，不靠缓存里的祖先）。点文件夹的名字进到它；新建文件夹之后，把回应里的条目写进这一层的缓存：树和条目区立刻出现它，不用刷新 |
| 条目区（PD-25） | 当前目录的直接子项，文件夹在前；每行：名字、大小、修改时间（`formatLocalTime`）、动作。`truncated` 真时顶上一句「只显示前 5000 项」。路径面包屑：文档根 › …，每一级都点得回去 |
| 搜索框（PD-36） | 输入后停 300 毫秒再问；有词时条目区换成结果清单（文件和文件夹，点文件夹进到它），「清除搜索」回到目录视图；`truncated` 真时说「只显示前 200 条」 |
| 新建（PD-53） | 「新建文件夹」「新建文件」各点一下：条目区顶上出一行输入框，回车提交、Esc 取消；撞名 409 挨着输入框常显 |
| 改名、移动、新建（PD-53） | 点一下。改名是行内输入（名字预填，只改最后一段）；移动开「移到…」的对话框（一棵可选的文件夹树，含文档根），确认点一下 |
| 复制（PD-30） | 同一个对话框换个标题「复制到…」 |
| 下载 | **直链**：`<a href>` 指向第九条下载路由，浏览器自己导航过去，文件名由 `Content-Disposition` 给（中文名留得住）。地址字面量收在 `lib/project-docs.ts` 的一处，用生成的 `paths` 类型钉住（字面量改成不是契约里的键就编译不过）——和设计 09「取走是直链」同一个做法 |
| 删除（PD-32、PD-53） | ui-kit 的 `ConfirmButton`（缺省 8 秒复原）：第一下换成确认的字样并常显一句后果——文件写「删除这个文件（N 字节）」（`Entry.size`），文件夹写「删除这个文件夹和里面的全部内容，不能恢复」，不带件数和字节数（这两个数只有删完的回应里才有）；第二下才发；删完用回应里的两个数说一句「已删除文件夹：N 个文件，M 字节」（裁决 5）；失败常显在那一行 |
| 看和改文本（PD-34、PD-35） | 名字点得动的文件开一个 `Dialog`：`TextArea` 里是正文，「保存」点一下（整体覆盖）。哪些文件给「编辑」：`mimeType` 以 `text/` 起头，或是几种明确的文本类型（json、xml、yaml、csv、md……，`lib/project-docs.ts` 的一张小表）；服务器仍是权威，422 就在对话框里说「这个文件不是 UTF-8 的文本，在这里打不开」。保存后条目区那一行的大小和时间跟着变 |
| 对话框（PD-49） | ui-kit 的 `Dialog`：关闭钮在对话框里面、点得到，Esc 也能关（页内没有对话框开着时，Esc 归页面：回工程详情） |
| 失败（PD-53） | 任何请求失败，原因常显在那一行或那一块下面（`Notice`），带请求号；不用浏览器原生弹窗 |
| 空态 | 工程目录还没建：「这个工程还没有文档。把文件或文件夹拖进来。」；空的文件夹：「这个文件夹是空的。」；搜索没有：「没有名字带「词」的文件或文件夹。」；上传清单空时不画 |

- **上传怎么做**（`lib/project-docs-upload.ts`，纯逻辑加注入的客户端和定时器，表驱动的单元测试）：拖进来或选到的文件先按相对路径排成队列；**一个页面同一时刻只传一个文件**。每个文件：开传 →（201、续传）从 `offset` 起按 8 MiB 切片，逐片追加 → 收口；（200 冲突）这一行停在「等选择」，盘上不动。单片失败（网络、5xx）重试四次，间隔 1.5 秒、3 秒、4.5 秒、6 秒；409 回探（探测那条路由）后续传；404（这条上传已经结束）重新开传；四次都败了走放弃，原因写最后一句错（PD-21、PD-51）。
- **三个选择**（PD-52）：覆盖 = 带覆盖旗重新开传，第一片带 `replace=1`、`offset` 0，传完盘上是纯的新内容。保留两者 = 按 PD-09 的样子在页面上算候选名（`lib/project-docs-names.ts`，和 `rules.ts` 同一条规则的另一份实现，`apps/web` 不能 import 模块），逐个探测（串行、不并发），探测回 0 就是空名，改用它从头传，原文件不动；999 个都占着这一行留在待选。跳过 = 标「已存在，跳过」，不传。「全部…」那一行对每个待选的行做同一件事，保留两者时逐行探。
- **进度**（PD-55）：按已确认的字节算，每片确认一次那一行就跟着变；在传的那一片给一个活动指示。片内不画字节级的进度：生成的客户端是 `fetch`，没有上传进度事件，要它得绕开客户端走 XHR，不值。一个文件收口之后立刻作废条目区那一层和树的查询，2 秒内出现它（或大小更新）；第一片落定也作废一次（PD-23 的「列得出来」）。改名、移动、删除、新建之后同样作废（PD-54、PD-55）。不做轮询：别的页面的改动等下一次进入或操作时跟上来。
- **失败翻译**：`apps/web/src/lib/failure.ts` 现在 341 行，这一片加七句、数据页加六句、意见页加四句，都往里加就过了 400 行。本片的七句放 `lib/project-docs-failure.ts`（一张 `码 → 标题和那一句` 的表，`projectDocsFailure(failure)` 认不得回 `undefined`），`failure.ts` 的 `explainFailure` 开头加一句「先问它」（两行，同 `delete-blocked.ts`、`failure-details.ts` 的拆法）：

  | 码 | 标题 | 那一句 |
  |---|---|---|
  | `project_docs_path_invalid` | 路径不对 | 服务器给的话（「名字里不能有换行」「不能把文件夹移进它自己里面」……）；没给就说「换一个名字或位置再试。」 |
  | `project_docs_conflict` | 已经有同名的了 | 「换个名字，或者打开原来那个。」 |
  | `project_docs_offset_mismatch` | （不显示） | 上传队列内部处理：回探后续传 |
  | `project_docs_size_mismatch` | （不显示） | 上传队列内部处理：重新开传、补传、再收口 |
  | `project_docs_too_large` | 太大了 | 服务器给的话（带着上限）；没给就说「这个文件超过上限了。」 |
  | `project_docs_not_text` | 不是文本文件 | 「这个文件不是 UTF-8 的文本，在这里打不开。可以下载后用别的工具看。」 |
  | `project_docs_not_found` | 这次上传已经结束 | 「服务器上没有这次上传了（可能过了太久）。重新拖一次，会从断点接着传。」 |

- **传一片**：生成的客户端里第十六条的请求体类型是字符串（裸 Schema 的 `type: string`）。页面把 `File.slice()` 的片段转一次类型交给它，并用 `bodySerializer` 把片段原样交出去（不走 JSON）。浏览器自己从盘上流着读这个片段。
- **文件怎么分**（每个 ≤400 行）：路由文件只做门和布局；`components/project-docs/` 下 `drop-panel.tsx`（投放区和拖放的四件事）、`folder-tree.tsx`、`entry-table.tsx`（一行和行内改名）、`upload-list.tsx`（一行上传、三个选择、全部那一行）、`target-dialog.tsx`（移动、复制共用的选目标文件夹）、`text-dialog.tsx`、`location-bar.tsx`；`lib/project-docs.ts`（取数、查询键、直链地址、哪些类型算文本）、`lib/project-docs-upload.ts`（队列、切片、重试、回探、三个选择）、`lib/project-docs-names.ts`、`lib/project-docs-failure.ts`，各带单元测试。工程详情页的入口是 `$projectId.tsx` 抬头多一个链接（那个文件现在 340 行）。数值不进页面；768 像素以下树收进一个开关按钮，表格折成一列。

## 端到端（T-0092，PD-56）

`apps/web/e2e/project-docs.spec.ts` 加 `project-docs-kit.ts`（小抄：往本轮的文档根里直接放文件、在浏览器里造文件和合成拖放、读下载下来的文件）。真浏览器、真 cookie、页面自己的源。`playwright.config.ts` 给后端进程加一样环境 `PROJECT_DOCS_ROOT: join(dataDir, "project-docs")`（和 `PROJECTS_ROOT` 同一个写法：缺省本来就在数据目录下，写明是为了小抄有据可依）。

**自动化造不出来的两样，怎么走**：

- **合成的拖放事件带不了目录项**：`page.dispatchEvent("drop", { dataTransfer })` 里的 `DataTransfer` 只放得进文件。所以「拖一个三层深的文件夹」经投放区里「从电脑上选」那个入口走（`setInputFiles` 支持带 `webkitdirectory` 的输入框传一个目录）——它和拖放走同一个收集函数；单个文件的拖放用合成的事件真走一遍（裁决 6）。
- **下载的文件名**：`page.waitForEvent("download")`，`suggestedFilename()` 对中文名。

走查（规格 PD-56，一个串行组，每一步接着上一步；数据带本轮时间戳）：

1. 甲登录，打开自己工程的详情 →「文档」：小抄事先往文档根里放的两个文件看得到；标题旁的位置显示得出来，复制按钮在（把 `navigator.clipboard.writeText` 换成记值的桩，验交出去的值）。
2. 新建一个文件夹：左边的树和右边立刻出现它；进去；面包屑点「文档根」回到根。
3. 新建一个文件、改它的名、点开改它的内容、关掉再点开读回改后的。
4. 「从电脑上选」一个三层深的文件夹（小抄在临时目录里造）：上传清单逐个出现进度；传完之后每一层都在同样的相对路径上（列目录核对）。
5. 合成拖放一个和已有文件同名、内容不同的文件：那一行出现三个选择，没点之前原文件一个字节没变（下载核对）；点保留两者：多出一个「 (1)」的文件，原文件不动；再拖一次点覆盖：下载下来是纯的新内容；再拖一次点跳过：什么都没传。
6. 拖一个 20 MiB 的文件，第二片的请求用 `page.route` 扣住不发，关掉页面；重新打开再拖它：之后的片请求里没有 `offset=0`，从 8 MiB 接着；传完下载下来和原文件逐字节相同。
7. 删除一个文件夹：点一下出现确认的字样，8 秒内不点就复原；点第二下才删，上层空了的文件夹一并没了。
8. 下载一个中文名的文件：保存下来的名字是对的。
9. 搜索一个词：名字带它的文件和文件夹都在；清除搜索回到目录。
10. 打开会话页和服务器页：工程最新提交没变，没有新的发布。
11. 抬头的「回工程详情」回得到工程详情；再进来，页内没有对话框开着时按 Esc 也回工程详情；再进来，对话框里的关闭钮点得到，Esc 也能关。
12. 另一个看不见这个工程的账号登录，直接敲地址：404 那张卡。

全程 `watchForMistakes`（没有脚本异常，没有浏览器原生弹窗）；第 6 步的文件在浏览器里用脚本造（不落盘）；账号、工程带本轮时间戳，`afterAll` 清掉。

## 配置

`apps/api/src/config.ts` 加一项，照「环境变量是配置的唯一来源」的既有规矩，启动时校验：

- `PROJECT_DOCS_ROOT`：工程文档的总目录（规格 PD-06）。不给就是 `<DATA_DIR>/project-docs`（`defaultProjectDocsRoot(dataDir)`，同 `PROJECTS_ROOT` 的做法）；留空算配错、起不来（同一个理由：抄模板忘了填不该把几个 G 的文件悄悄放进别处）。`main.ts` 在连库之前 `ensureProjectDocsRoot`（新文件 `project-docs-root.ts`，照 `projects-root.ts`），建不出来就启动失败、原因写到标准错误。

上限和时长是模块的构造参数 `ProjectDocsTuning`（`shared.ts`），缺省是规格「未确定」里的初值，单元测试钉住缺省值表：

| 项 | 缺省 | 管什么 |
|---|---|---|
| `chunkMaxBytes` | 16 MiB | 一片的上限（PD-18） |
| `textMaxBytes` | 1 MiB | 读、写文本的上限（PD-34、PD-35） |
| `entryLimit` | 5000 | 列目录至多回几项（PD-38） |
| `searchLimit` | 200 | 搜索至多回几条（PD-36） |
| `uploadIdleMs` | 12 小时 | 上传中的记录多久没动静算过期（PD-39） |
| `recordTtlMs` | 24 小时 | 收场的记录留多久（PD-40） |
| `sweepIntervalMs` | 60 分钟 | 清扫多久一轮（PD-39） |
| `shutdownWaitMs` | 2 秒 | 关停时等在跑的那一轮多久 |

名字的 255 个码点、「 (N)」的 999 是规格写死的规则，住在 `rules.ts`，不当调参。

**边缘模板不用改**：`/api/` 那一段的 `client_max_body_size 24m` 盖得住缺省的一片（16 MiB）。`edge-nginx.test.ts` 加一条：这个数不低于 `chunkMaxBytes` 的缺省值——调大上限的人会红一次，想起来改模板。README「第一次用」的配置清单加一行。

## 验证

规格 PD-01 到 PD-56 每一条的落点。集成测试把总目录指到临时目录、用真的文件系统；定时器和时钟用假的（`createFakeClockTimers`）；现场 `apps/api/src/testing/project-docs-stage.ts`：甲、乙同组、丙不在组、管理员各带登录，一个工程（甲建的、乙看得见），十八条路由的小抄，直读上传记录表和事件表，原始 HTTP 的小抄（真监听的服务，`app.request()` 造不出「发一半就断开」和慢发，同 `git-streaming`）。测试缝 `ProjectDocsOptions`：`repo`（写入之后故意抛错）、`timers`、`tuning`（上限设小）、`canSeeProject`（恒假）、`files`（把文件系统那一层换成在某个操作上报错的桩）。

| 规格 | 验什么 | 在哪一层、哪个文件 |
|---|---|---|
| PD-01 | 十八条操作的 `x-auth` 都是 user、路径参数名如上、标签下恰是十八条 | 契约 `project-docs-contract` |
| PD-02 | 表驱动：PD-07 的每一种非法相对路径；缺 `path`、`uploadId` 不是 UUID、`offset` 不是整数、`overwrite` 不是布尔、多一个键各回 400；上传记录数、事件数、总目录的清单都不变 | 单元 `rules.test.ts`；集成 `project-docs-guards` |
| PD-03、PD-41、PD-42 | 乙对甲的工程十八条逐条打都成；丙逐条打都是 404，去掉 `requestId` 后与访问不存在的编号逐字相等；可见性判定换成恒假的桩：非管理员十八条全是 404 | 集成 `project-docs-guards` |
| PD-04 | 契约那两条；每个场景的响应正文（含下载的头）都不含 `<文档根>` 的值；`files` 桩在改名时报一句带路径的错：`message` 是人话、日志里有同一请求号的行；给出位置：同组的乙 200、丙 404 | 契约 `project-docs-contract`；集成 `project-docs-guards`、`project-docs-events` |
| PD-05 | 未登录打十八条一律 401，来源写回环地址、带 `X-Forwarded-For: 127.0.0.1` 也是 401 | 集成 `project-docs-guards` |
| PD-06 | 新建工程后总目录下没有它的目录；探测、列目录、给出位置之后仍没有；传一片后恰多出 `<编号>` 一个目录 | 集成 `project-docs-uploads` |
| PD-07、PD-08、PD-09 | 三张表（上面「三个纯函数」，样本收齐）；` x.txt ` 新建后盘上是 `x.txt`；`.env` 的候选 | 单元 `rules.test.ts` |
| PD-07（符号链接） | 工程目录里放一个指向外面的目录联接（Windows 也跑）和文件符号链接（建不了的跳过）：列它、下载它、读它都是 400，盘上外面的东西一个字节没动 | 集成 `project-docs-real-dirs` |
| PD-10、PD-37 | 十八条各打一次：git 执行器的调用数是 0；上传、新建、改名、删除各做一遍后裸仓默认分支的提交号不变；队列、发布模块的事件数不变 | 集成 `project-docs-isolation` |
| PD-11、PD-12 | 开传后读表一行，列逐个对上；没传过的路径回 0、总目录没多出东西；传一半的回盘上字节数；路径上是文件夹 400 | 集成 `project-docs-uploads` |
| PD-13、PD-14、PD-15 | 开传 201、`offset` 0、读表一条上传中；旧的那条成了已取消、原因含「取代」；五种各造一个（同尺寸上传中续传、同尺寸失败且盘上小于申报续传、完整的旧文件冲突、记录已完成冲突、记录已清扫冲突）；并发两次开传同一路径：上传中的恰一条 | 集成 `project-docs-uploads` |
| PD-16、PD-17 | `abc`、`def` 拼成 `abcdef` 回 6；再从 0 写 409；三层深的路径目录一并建出来；盘上 19 字节、覆盖上传 5 字节：盘上恰是新内容的 5 字节；`offset` 7 带 `replace=1`、盘上 3 字节：409 | 集成 `project-docs-uploads` |
| PD-18、PD-19 | 上限设 1 KiB：带 `Content-Length: 1025` 的 413、盘上一个字节不多、探测仍是原值；不带长度的 1025 字节（真监听慢发）：413、文件截回原长；8 字节成功；并发两片同偏移各 1 KiB：一个 200 一个 409、盘上恰多 1024 字节、内容不交错；发一半断开：落了多少记多少 | 集成 `project-docs-uploads`（原始 HTTP） |
| PD-20、PD-21 | 申报 10 传 5 收口：409、记录失败、原因带两个数、盘上仍 5 字节；按 PD-14 再开传（编号相同）、补 5、再收口：200 完成；没落过片就收口 404；放弃后失败、原因如给的字、盘上文件还在；没给原因写「客户端放弃」 | 集成 `project-docs-uploads` |
| PD-22、PD-24、PD-48 到 PD-56 | 「端到端」的十二步走查；`pnpm run arch` 通过 | 端到端 `project-docs.spec.ts`（T-0092） |
| PD-23 | 传一半时列目录：条目在、`size` 等于已收；下载：字节数相同 | 集成 `project-docs-uploads` |
| PD-25 | 放 `b.txt`、`A/`、`a.pdf`、`B/c.txt`：列根回 `A`、`B`、`a.pdf`、`b.txt`，`hasChildren` 各是真假；Linux 上另放 `a.txt` 与 `A.txt` 两个都在、先后按原名（`A.txt` 在前），Windows 上第二个得到「 (1)」；列不存在的 404；列 `a.pdf` 400 | 集成 `project-docs-entries`（大小写那条按平台分开断言） |
| PD-26 | 三层深的目录逐层读子文件夹，每层回的那几个对上；直接读第三层 200 | 集成 `project-docs-entries` |
| PD-27 到 PD-32 | 新建后列得出、再建同名 409 原目录还在、父目录不存在 404；新建文件 0 字节、再建一个得「 (1)」；改名只改最后一段、改成已有名字得「 (1)」、文件夹改名后里面的还在；复制文件两处内容相同、复制文件夹三层都在、目标已有同名得「 (1)」；移动后源没了、三层目录建出来、移进自己的子树 400、源侧空目录一路清到根而根还在、目标已有同名得「 (1)」；删除回种类、件数、字节，兄弟在则上级不清，整棵删掉，删根下最后一个文件后根还在，不存在 404，空路径 400 | 集成 `project-docs-entries` |
| PD-33 | 中文名的文件：`filename` 和 `filename*` 都在、解出来是原名；字节数与盘上相同；写了 3 MiB：客户端在文件读完前收到第一块，`gate:l0` 的零同步检查过；带 `Range` 回 200 整份；文件夹 400；不存在 404 | 集成 `project-docs-content`（原始 HTTP） |
| PD-34、PD-35 | 上限设 1 KiB：1 KiB 的文本回正文、`\r\n` 原样；2 KiB 的 413；0 到 255 全字节的 422；带 BOM 的读回带 BOM、写回盘上仍是 BOM 开头；文件夹 400。写 `v2` 后读回 `v2`；不存在的 404；超上限 413 且内容不变 | 集成 `project-docs-content` |
| PD-36 | 放 `孤.txt`、`孤儿/`、`别的.txt`：搜「孤」回前两个；`q=` 空；205 个名字带同一个词的文件：200 条、`truncated` 真；大写小写都搜得到 | 集成 `project-docs-content` |
| PD-38 | 上限设 3、放 4 个文件：回 3 个、`truncated` 真 | 集成 `project-docs-content` |
| PD-39、PD-40 | 注入时钟：开传后拨 13 小时、拨一轮：记录失败、原因含「没有动静」、盘上字节还在，按 PD-14 再开传同尺寸续传；拨 12 小时少一秒不清；完成的记录 23 小时后还在、25 小时后拨一轮没了，再开传同尺寸冲突；没有任何请求时拨一轮照跑；关停后清扫的定时器不挂、在跑的那一轮 2 秒内收 | 集成 `project-docs-sweep` |
| PD-43、PD-44、PD-45 | 逐场景断言三个事件的类型、`source`、`subject`、键集合、`traceId` 等于响应头；读、搜索、下载、探测、开传、追加、放弃各一次事件数不变；事件序列化后不含 `<文档根>` 的值、写进文件的文本；仓储在写入后抛错：收口、删除、改名各回滚一次，事件表没有新行；三个事件名过 `eventName` | 集成 `project-docs-events`；单元 `events.test.ts` |
| PD-46、PD-47 | `pnpm run arch` 通过；模块卡照模板填实；删一个传过文件的工程（P-39 的办法）：上传记录的行数不变、文档目录还在；删后它的十八条路由对管理员也 404 | `pnpm run arch`；集成 `project-docs-isolation` |

其余几层：

| 验的是什么 | 在哪一层 |
|---|---|
| 三个规则（表驱动）、候选名字的生成、类型表、`Content-Disposition` 两种文件名的拼法（中文名、带引号的、只剩扩展名的）、句子和文件系统报错的归族、三个事件名与 payload 形状、调参的缺省值表、`PROJECT_DOCS_ROOT` 的缺省与校验、边缘模板 `/api/` 段的数值 | 单元测试，不碰数据库（`modules/project-docs/*.test.ts`、`apps/api/src/config.test.ts`、`edge-nginx.test.ts`） |
| 迁移空库可重放、重放幂等；绕过接口直写一条同路径的上传中记录，被「一条路径一条上传中」的索引拒绝 | `pnpm --filter @nexus/api migrate:check`；集成 `project-docs-uploads` |
| 关停：一条挂在清扫上的应用关停后进程 10 秒内退出、定时器队列空、没有遗留线程（铁律 15） | 集成 `project-docs-sweep`、`shutdown.integration.test.ts` 加一句 |

- L2 的集成预算是 420 秒：这一片多八个文件，都在临时目录上做文件操作，估计多二三十秒；超了由编排者再裁分层，不在设计里预留。

## 预算

读接口（列目录、子文件夹、读文本、给出位置、探测、开传）p95 ≤ 100 毫秒（任务书 §10.3）：一两句 SQL 加几次 `stat`。搜索是走一遍目录树，大树时会过线——封顶 201 个命中就停，数字实现时在集成测试里量，记进模块卡。写接口（新建、改名、移动、收口、放弃）≤ 200 毫秒：文件系统的一次改名加一个事件。

**追加一片、下载、整棵复制和删除是传输，不是接口**，照 ADR 0007 的写法记例外（收口时写进任务书 §10.3）：一片至多 16 MiB，上界是它的传输时间；整棵复制和删除是一次同步请求，几个 G 时要等，数字留到发布前量，记进 `modules/project-docs/module.md` 的「实测」。平台的内存在这些路上只有一块（至多 64 KiB）——量一次 64 MiB 的下载和上传期间进程的内存增量当证据（`project-docs.perf.test.ts`，机器空闲时单跑）。

## 卡拆分

两张实现卡，T-0091（后端）、T-0092（页面），已经登记。前端不必等后端整张卡：T-0091 的路由声明和重生成的客户端一落，T-0092 就能开工。**两张的范围不相交**：契约产物、本文、规格、`tasks.json` 归后端那张（规格的八处勘误已由 T-0085 定稿时带日期落进去；实现中再出的勘误归后端那张）；页面那一侧实现时定下的、和本文不一样的地方写进 T-0092 的回执，由编排者落笔到本文（「实现后的勘误（页面这一侧）」）。审查卡等这两张之后由编排者定。

| 编号 | 卡 | scope | 依赖 |
|---|---|---|---|
| T-0091 | 实现：工程文档（后端） | `modules/project-docs/**`、`apps/api/**`（含迁移目录）、`packages/api-client/**`、`README.md`、规格、本文、`tasks.json` | T-0085 |
| T-0092 | 页面：工程文档 | `apps/web/**`、`packages/ui-kit/**` | T-0085（走通要等 T-0091 的十八条路由和重生成的客户端） |

## 待裁点（2026-12-03，设计代理提给编排者）

每题三样：题面、证据、选项、推荐。2026-12-03 编排者逐题裁决如下，正文已按裁决写定，本节留作记录。

1. **上传记录表的工程编号建不建「不许删」的外键。** 题面：规格 PD-47 一句写「上传记录表的工程编号引用工程表（不许删）」，同一句又写「工程删掉之后，上传记录和文档目录都先留着」，验收要「删一个传过文件的工程：上传记录的行数不变」。证据：「不许删」的外键让库在删工程那一步拒绝，工程模块把它翻成 409 `projects_delete_blocked`（`modules/projects/remove.ts`）——传过文件的工程永远删不掉，验收走不到；设计 08 裁决 1 对发布记录是同一个三选二，裁的是去掉外键、列照旧（迁移 0014）；数据工单 DJ-76 的勘误同此；设计 08 之后别的模块里指向工程表的外键只剩 `deploy_bindings` 一处，还是「随工程删」的。选项：a. 不建外键，列照旧，行比工程活得久，等第 8 片订阅删除事件再清；b. 建「不许删」的外键，工程删除多一句「有上传记录就挡」——规格 PD-47 的后半句和验收都要改；c. 建「随工程删」的外键——行数会变，验收也要改，而且磁盘上的目录还是孤儿。← 推荐 a。
   裁决：a（2026-12-03，编排者）。
2. **追加、收口、放弃打到一条已经不是上传中的记录，回什么。** 题面：规格的错误码表只说「不存在的上传记录」回 404 `project_docs_not_found`；一条已被取代、已失败、已完成的记录存在，但不是开着的上传。证据：PD-20 的验收「传了 5 就收口：409，记录是失败；补齐再收口：200」要求页面在收口被拒之后还接得上——按 PD-14 重新开传（续传）就接得上，不必允许往失败了的记录里追加；数据工单的分片会话对「已收口、已清扫」一律 404 一句文案（DJ-14）；页面要分得清「回探续传」（409）和「重新开传」（这一种）。选项：a. 404 `project_docs_not_found`，一句「这次上传已经结束，重新开传」，页面照 404 重新开传（续传多半还是同一条记录）；b. 新增一个 409 的码（比如 `project_docs_upload_closed`）。← 推荐 a：不加码，页面已有「404 就重新开传」这一支。
   裁决：a（2026-12-03，编排者）。
3. **复制的目标文件夹不存在时怎么办。** 题面：规格 PD-31 给移动定了「目标目录不存在就一并建出来」，PD-30 对复制没说。证据：旧版粘贴命令里复制和移动是同一段搬移代码（规格 PD-30 的来源），人眼里「粘到这里」是同一个动作；复制要建一串目录是替人做的事，但不建就得回 404，和移动差一口气。选项：a. 同移动：一并建出来；b. 回 404 `not_found`，页面只让选已有的文件夹（页面本来也只列已有的）。← 推荐 a：两条路由同一个规矩，页面不用分。
   裁决：a（2026-12-03，编排者）。
4. **读写的文本要不要管 BOM。** 题面：规格只说「以 UTF-8 解码」「以 UTF-8 写」，没说文件头的 BOM（`EF BB BF`）。证据：`TextDecoder` 缺省把 BOM 吞掉，读进页面的正文没有它，写回盘上也就没有了——人只改了一个字，文件头却变了；带 BOM 的 CSV 多半是表格软件导出的，去掉 BOM 之后它再打开会认错编码。二进制的判法规格定了（解不开 UTF-8 就是），0 到 255 全字节的样本解不开；只含 0 到 127 的字节的文件解得开，按规格它就是文本，不加「含 NUL 就算二进制」的启发式。选项：a. 保留 BOM：解码时不吞（`ignoreBOM: true`，它作为第一个字符留在正文里，页面上看不见），写回时原样；b. 吞掉：读时去掉、写时不补；c. 读时去掉、写回时按原文件有没有 BOM 补上（要接口多一样）。← 推荐 a：一行选项，字节原样 round-trip，接口不加键。
   裁决：a（2026-12-03，编排者）。
5. **删除文件夹前的确认框里，「几个文件、多少字节」从哪来。** 题面：PD-32 说回应里的件数和字节数「页面确认框里显示的就是这两个数」，PD-53 要第一下之后说清删的是文件还是文件夹、几个文件、多少字节——可文件夹的这两个数只有删完之后的回应里才有，十八条路由里没有一条事前数。证据：`Entry` 的七键是规格定的（文件夹的 `size` 是 0），加一条数一数的路由是第十九条。选项：a. 文件：确认句写「删除这个文件（N 字节）」（`Entry.size` 有）；文件夹：确认句写「删除这个文件夹和里面的全部内容，不能恢复」，删完用回应里的两个数说一句结果；b. 请规格加一条路由（或给 `Entry` 加键）事前数；c. 页面自己逐层读目录数（几百个文件夹就是几百次请求）。← 推荐 a。
   裁决：a（2026-12-03，编排者）。
6. **要不要给页面加「从电脑上选」的入口。** 题面：规格只定了拖放（PD-50、PD-51）。证据：浏览器自动化造不出带目录项的拖放事件（合成的 `DataTransfer` 只放得进文件），PD-56「拖一个三层深的文件夹」这一步没有它就只能不验或者验假；拖不动的人（键盘、触控板、远程桌面）也需要它；它和拖放走同一个收集函数，不多一套逻辑。代价是投放区多一行字，规格 PD-49 的要素清单要加一项。选项：a. 加，投放区里一个不起眼的「或者从电脑上选」（两个隐藏的文件输入框：选文件的、选文件夹的）；b. 不加，端到端里「拖文件夹」这一步跳过并在报告里写明原因。← 推荐 a。
   裁决：a（2026-12-03，编排者）。
7. **相对路径以 `/` 开头算不算合法。** 题面：PD-07 的规则写「去掉首尾的 `/`」，同条的验收样本把 `/a` 列在不通过里，术语表又说相对路径「不以 `/` 开头」。证据：规则字面和验收样本相抵，两头只能跟一头；验收是审查代理照着验的。选项：a. 只去尾部的 `/`，以 `/` 开头回 400（跟验收样本和术语表；规则那句出一句勘误）；b. 首尾都去（跟规则字面；验收样本改）。← 推荐 a。
   裁决：a（2026-12-03，编排者）。
8. **复制、移动到文档根怎么写目标。** 题面：PD-07 说「空串只在列文档根时合法」，而复制、移动的目标可以是文档根。证据：`destination` 给空串会被拒，给 `/` 归一之后也是空串。选项：a. `destination` 可省，省略就是文档根，给了必须是非空的合法相对路径；b. 破例让 `destination` 收空串。← 推荐 a：PD-07 一句不用改。
   裁决：a（2026-12-03，编排者）。
9. **拖进来的文件落在哪一层。** 题面：PD-50 定了拖到面板任何位置都开始上传，PD-56 的走查有「拖到条目区」，没说落在哪一层。证据：旧版的面板是一套现成的文件管理器（规格「旧系统的做法」第三节），它落在当时打开的目录；页面上有树、条目区、顶栏三处可放，不定一层就得猜；拖到左边的某个文件夹身上落进它里面，是文件管理器的通例。选项：a. 落在当前打开的目录，拖到树上的某个文件夹身上就落在它里面；b. 一律落在文档根，想归类自己再移动。← 推荐 a。
   裁决：a（2026-12-03，编排者）。

## 规格要对齐的地方（2026-12-03，随本稿出；编排者同日已裁，八行照写，带日期的勘误已落进规格）

| 规格 | 哪里对不上 | 本稿怎么写 |
|---|---|---|
| 「事件」一节的引言、「模块边界」的候选名一段 | 模块名和 `source` 写成驼峰的 `projectDocs`：契约包的 `moduleName`、`eventName` 只认小写字母、数字、连字符，驼峰过不了形状闸 | 模块名、`source`、事件名头一段都是 `project-docs`（规格留了「设计若换了模块名跟着改」） |
| PD-47 | 「引用工程表（不许删）」和「删一个传过文件的工程后行数不变」相抵（裁决 1） | 不建外键，列照旧 |
| PD-53 与 PD-32 | 确认框要显示文件夹的件数和字节数，这两个数只有删完才有（裁决 5） | 文件夹的确认句不带数，删完说结果 |
| PD-49、PD-56 | 「工程文件页是独立路由」和「对话框里的关闭钮、Esc 也能关」并存：独立页面上没有对话框 | 页面抬头「回工程详情」就是关闭钮；Esc 同样回工程详情（页面里没有对话框开着时）；页内的对话框（看文本、移动、复制）是 ui-kit 的 `Dialog`，自带这两样 |
| PD-20 路由表的 `{ size }` | 正文说「给了长度且不等于」，表里没打问号 | `size` 可省，没给用开传申报的 |
| PD-07 | 「去掉首尾的 `/`」和验收样本 `/a` 不通过相抵（裁决 7） | 只去尾部的 |
| PD-18 | 「一个字节都不落盘」和「字节直接落在最终位置上、不经过暂存」在流着写时相抵 | 读作「请求收场后盘上一个字节都不多」：带长度的一开始就拦，不带的超限截回 |
| PD-56 | 「拖一个三层深的文件夹」浏览器自动化造不出（裁决 6） | 经同一个收集函数的文件选择框走 |

## 不做什么（照规格「明确不做的」）

某个文件管理器前端的线协议；整体表单上传；解压缩包、替人把文档整理进工程的数据目录；回收站、版本历史、文件锁、分享链接、缩略图、在线预览（文本之外）、压缩解压、权限管理；只读资格、按文件夹授权；按正文搜索；上传前的安检审批；文档进版本库；旧工作树里 `docs/` 的搬迁；旧的清单、删除、移动三条路径。本设计再加：下载的 `Range`；盘上没有记录的半截文件的清扫；跨文件系统搬家时的名字归一；大文件夹复制、删除的异步化和进度；Windows 保留名（`CON`、`NUL` 一类）的拦截（文件系统自己会拒，归族成人话）；多实例平台上的「一条记录一片」（互斥链在进程内；平台是一个进程）。

## 遗留（不阻塞本片，记在案）

- **改名、移动的末一步是先 `lstat` 再 `rename`**：POSIX 上 `rename` 会盖掉同名目标，那个「看一眼」和「改名」之间有极小的窗口；两个请求同时把东西改成同一个「 (N)」名字，后者会盖掉前者。实际是同一个人在同一个目录里连点两下，概率可忽略。真要堵死得换 `renameat2` 的不覆盖标志，Node 没有它。
- **几个 G 的文件夹复制、删除是一次同步请求**：要等到做完才回，客户端走了它照做完；边缘的读写超时是一小时。量出问题再把这两样做成后台任务。
- **盘上的半截文件永远不自动清**（规格定的）：同一路径重传时交人选；没人重传就一直占着盘。第 8 片订阅工程删除事件时会连目录一起清，那之前它们也是孤儿。
- **Node 的 `requestTimeout` 缺省 300 秒**（`listen.ts` 没设）：一片 8 MiB 在低于约 220 kbps 的上行下发不完（408）。真机验收时在慢网下量一次；要放宽在 `listen.ts` 设 `server.requestTimeout`。
- **双开页签传同一个文件**：两个写者，靠偏移核对互斥（409 回探），结果仍是一份完整的文件；规格「旧系统的做法」里的残余，没有挡。
- **`compose.ts` 两片都接完会贴着 400 行**（现在 375，本片加十来行，数据工单加十来行）：真超了把启动序列里「对账、清扫」那几句挪进一个 `boot-sequence.ts`。
- **搜索走整棵目录树**：大树时过 100 毫秒的读线；封顶之后只保证「至多 201 个命中就停」，不保证时限。量出是问题再议（索引、分页、按目录搜）。
- **真实域名下的端到端**、经边缘的一次几 G 的上传和下载，留到发布前。

## 编排者裁决（2026-12-03）

文末九道待裁点**全部采纳推荐**，「规格要对齐的地方」八行**照写**（模块名 `project-docs`、PD-47 不建外键、PD-53 与 PD-32、PD-49 与 PD-56、PD-20 的 `size` 可省、PD-07、PD-18、PD-56）。

1. 上传记录的工程编号：a——不建外键，列照旧，行比工程活得久；等第 8 片订阅删除事件再清。
2. 打到不是上传中的记录：a——404 `project_docs_not_found`，一句「这次上传已经结束，重新开传」，不加码。
3. 复制的目标文件夹不存在：a——同移动，一并建出来。
4. 文本的 BOM：a——保留（解码不吞、写回原样），接口不加键。
5. 删除文件夹的确认：a——文件写「删除这个文件（N 字节）」；文件夹的确认句不带数，删完用回应里的两个数说结果。
6. 「从电脑上选」：a——加（两个隐藏的文件输入框，和拖放走同一个收集函数）；规格 PD-49 的要素清单加一项。
7. 以 `/` 开头：a——只去尾部的 `/`，以 `/` 开头回 400（PD-07 的规则那句出勘误）。
8. 复制、移动到文档根：a——`destination` 可省，省略就是文档根。
9. 拖进来的落点：a——落在当前打开的目录；拖到树上某个文件夹身上就落在它里面。

另：「Node 的 `requestTimeout` 缺省 300 秒」这一条留在「遗留」，不在本片改；真机验收时量一次，慢上行传不完一片再定要不要调。

## 实现后的勘误（2026-12-03，T-0091 实现时记下）

后端按本设计落地，以下几处和上面写的不一样、或是实现时才定下的，以代码和模块卡为准：

- **测试缝多一个 `eventLog`**（`ProjectDocsOptions.eventLog`）：PD-45 要「删除、改名各回滚一次」，这两个场合库里只有事件一样写入、仓储不参与，只能从事件日志这一头验。
- **文件拆得比「文件怎么分」细**（400 行线）：另加 `reply.ts`（失败结局翻成回应、文件系统报错归族，原文只进日志）、`routes-contract.ts`（十八条的契约）、`announce.ts`（盘上改完之后记事件）。
- **验证一节写的「一个集成文件」实际是 11 个**（uploads、chunks、entries、manage、content、guards、events、transactions、sweep、isolation、real-dirs）；公用件分 `project-docs-stage.ts`（现场）、`project-docs-data.ts`（直读表、直写盘、两个抛错桩）、`project-docs-routes.ts`（十八条逐条打、原始 HTTP 追加一片），关停那条另起一个子进程脚本 `project-docs-exit.ts`。
- **`offset` 在契约里是必给的数字串**（`^\d+$`），不用 `z.coerce.number()`——它会让这个参数可省、可为空，空串还会变成 0。
- **开传续传的回应多带 `size`**，和 `offset` 同值（续传的那一方不用再探测一次）。
- **下载不接 `Range`**，带了也回 200 整份（规格说断点以后再提）。
- **新建文件时上级文件夹必须在**（404），和新建目录一样；复制、移动的目标文件夹不在才一并建出来。
- **只差大小写的改名**：不分大小写的文件系统上当成同一个文件，不落「 (N)」；改成原名不动盘、不发事件。
- **把文件夹复制进自己的子树也回 400**（「撞名的两类处置」只对移动写了）。
- **读的时候找不到就看上一级**：上一级解析到工程目录之外，这条路径也回 400（集成测试打出来的：探测 `外链/新.bin` 原先回 0 字节）。
- **列目录只解析被列的那个文件夹**：子项按名字列，经它访问才过路径墙；搜索不跟任何链接。
- **名字太长、或文件系统报 `EINVAL`**：归 400 `project_docs_path_invalid`，不归 500。
- **放弃时给了空白理由按没给处理**；收口时路径成了文件夹回 400。
- **「12 小时没动静」按「活动时刻不晚于现在减 12 小时」判**：整 12 小时那一轮就清。
- **追加之后仓储抛错**：回 500，但盘上和记录里都是那一片的字节；调用方探测后从那里接着写。
- **清扫的关停等到 2 秒就放手**：那一轮还挂着时 `running` 仍是真，之后跑完也不再约。

### 独立审查之后补的（2026-12-03，review-10-project-docs.md）

可合并（零处中级、七处低级），七条和两条编排者裁决都已修，以下四处和上面写的不一样，以代码和模块卡为准：

- **一片进来的八步次序变了**：长度与状态的快门挪到路径墙之前，核对先用读的解析做——被拒的那一片（带长度就超的 413、偏移不符的 409、不带长度写到一半超限的 413）什么都不建；流着写才超限的那一片，把这一次请求建出来的文件和目录收走（解析时记下建了哪些，别人先建好的空文件夹不收）。规格 PD-06、PD-18 出了带日期的勘误。
- **路径墙多两样**：PD-07 任一段含控制字符就不通过（九条读的路由回 400，不再走到文件系统那一层回 500）；PD-08 多拒文件系统的保留字符（冒号、小于号、大于号、双引号、竖线、问号、星号，各平台一律拒），并且管到复制、移动的 `destination`（整条过 PD-07、最后一段过 PD-08）。
- **写的解析从 `realpath` 过的工程目录起步**（读的解析原先就是）：总目录自己经过目录联接时，移到它自己所在的文件夹不再被改名成「 (N)」；清空目录的终点也先 `realpath`。`hasChildFolder` 接住 `stat` 不到的链接（ENOENT、ENOTDIR、ELOOP），断链不算子文件夹。
- **`ensureProjectDocsRoot` 回绝对路径**（`path.resolve`），给出位置那条因此回绝对路径；`main.ts` 接它的返回值。`PROJECTS_ROOT` 没一起改（不在本卡范围），`loadConfig({})` 时它仍是相对路径——记在遗留。
- 集成文件是 13 个（多了 `project-docs-wall`、`project-docs-safeguards`）；`fs-ops.ts` 把不碰文件系统的 `withUniqueName` 搬成 `unique.ts`。

### 复核之后（2026-12-03，编排者裁决；review-10-project-docs.md 的 N-1、N-2）

- **N-1（低，不挡合并）：不带长度、流着写才超限的那一片在收目录时，可能收走别的请求刚解析完、还没落文件的空文件夹**（同一个新文件夹、同一瞬间）。后果：正当的那一片得 404 / 400 / 500（Windows 上 `realpath` 报的 `EBADF` 不在归族表里，所以有 500），盘上留一个空的工程目录；同一片重发是 200，不丢数据。先后随机的 204 轮里约一成撞上。
  裁决：不回退成「只收文件、不收目录」——那是上一轮「被拒不建目录」的修法，回退等于推翻裁决、还要再审一轮。触发要同时满足「客户端不带 `Content-Length`」和「同一瞬间有人往同一个新文件夹落东西」；页面上传用浏览器自带的长度，走不到这一步。**T-0092 的上传必须带长度**（`fetch` 放文件本体即可，不许不带长度地流着发）。要把这条缝彻底堵上，得给「解析 → 建目录 → 落文件」按目标目录加一把进程内的锁，有实例踩到再开卡。
- **N-2（观察）：保留字符只查路径的最后一段**。`a:b/c`、`x<y/z` 这类墙放行：Windows 上到文件系统那一层才拒，回 404 而不是 400，盘上没多东西；Linux、macOS 上建得出来是按常识推的，没跑。先记着，没有实例踩到不开卡。
- 复核更正第一遍的数字：集成用例各批加起来是 73 条，不是 72 条。
- 变基并入主干时（2026-12-03）：迁移在主干上重生成为 `0020_project_docs.sql`（和实现时的 `0018` 逐字相同）；`compose.ts` 过了 400 行，类型那一半拆到 `compose-types.ts`（原处转出，引用方不改）；测试夹具 `kit.ts` 里 `boot()` 的入参拆到 `testing/boot-options.ts`。

### 实现后的勘误（页面这一侧，2026-12-04，review-10b-project-docs-page.md 的移交项与复核补；T-0092 合并时落）

可粘贴的原文在报告移交项第 2 条（十九条）与「2026-12-04 复核补」（六条：改动成功三处一起作废、搜索时点新建先退出搜索、正在找空名字的那一会儿、文件不往树里接、两行先后确认各说各的、每片带长度有两条用例直接看着），全部照录，此处不重复。审查补记三条也照录：预期内的失败不带请求号（只有 5xx 和连不上才带）；上传清单有标题、等选择的行写「已存在（盘上 N）」；树上的展开钮只在 hasChildren 为真或正展开着时画。
- **编排者裁决（2026-12-04）**：「全部保留两者」连点两下会有两个探测同时在途——和 PD-52「不并发」的字面差一步，按复核的建议不改（两个只读小请求、数据无差别），记一笔；等着第二下的那一行换了文件夹再回来、按钮复原后果句还在——可做可不做，先记着。规格 PD-34、PD-35、PD-49、PD-51 的带日期勘误已随本合并落进规格。

### 遗留补三条（2026-12-04，review-10b 的观察 a、b、c）

- **（a，转后端那一半与真机验收）**服务器在浏览器还在发一片的请求体时回绝这一片（偏移不符的 409），经开发服务器的代理浏览器看到的是连接被中止——页面收不到 409、当成网络错误重试四次后放弃。「409 回探」对 8 MiB 的片在这套端到端拓扑下走不到；真实部署上验收时要走一次，不行就得后端把回绝挪到读完请求体之后（或代理层调大缓冲）。
- **（b）**条目区没有分页也没有虚拟滚动，5000 行一次画完，本机开发构建高负载时要 57 秒；真有那么多东西的文件夹再议「分批显示」。
- **（c）**文本对话框有未保存的改动时，点遮罩、按 Esc、点叉、点「关闭」都直接丢掉，没有一句提示；和别的对话框一个做法，要防的话只防遮罩那一下。
