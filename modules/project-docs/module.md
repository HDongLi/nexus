# 模块卡：工程文档：分片上传、文件管理、路径墙、清扫（project-docs）

| 项 | 内容 |
|---|---|
| 名字 | `@nexus/project-docs` |
| 一句话 | 工程文档：分片上传、文件管理、路径墙、清扫 |
| 2026-12-03 | 由模块模板生成。下面每一节都要填实，填不出来的那一节就是还没想清楚的地方 |
| 2026-12-03 | 随开发面重置第 7 片（T-0091）填实：十八条路由、一张上传记录表、分片上传的状态机、路径墙、撞名的两类处置、清扫、三个事件、给出位置的那一条路由。以[规格](../../docs/spec/project-docs.md) PD-01 到 PD-56 里归后端的部分为准，落在哪见[设计 10](../../docs/changes/2026-11-26-dev-face/design-10-project-docs.md)。页面归 T-0092 |
| 2026-12-03 | 独立审查（T-0101，[报告](../../docs/changes/2026-11-26-dev-face/review-10-project-docs.md)）七处低级加两条观察修掉：路径墙补查控制字符和文件系统的保留字符（PD-07、PD-08 各落一条带日期的勘误）、复制和移动的目标也过名字的规则、被拒的那一片不建目录、写的解析从解析到底的工程目录起步、断了的链接不算子文件夹、总目录启动时 resolve 成绝对路径、三处要紧的逻辑各有用例够得着（下面「规格没写到」的最后七条） |

## 职责

管「人在工程的文档目录里放的东西」。每个工程在文档根（配置项 `PROJECT_DOCS_ROOT`）下有一个以编号命名的目录，和工程的裸仓库分开：这里放的什么都到不了版本库（规格 PD-10）。看得见这个工程的人就能读也能写（规格 PD-41）；看不看得见只问工程模块的一个判定，本模块对工程模块零 import，接线在组合根（规格 PD-42、PD-47）。

十八条路由：浏览与管理十三条（列目录、只列子文件夹、新建目录、新建文件、改名、复制、移动、删除、下载、读文本、写文本、按文件名搜索、给出位置），上传五条（探测、开传、追加一片、收口、放弃）。上传是「分片、回探、收口」的做法：浏览器一片一片往服务器上追加，断了从盘上已有的字节数接着传；平台记一张上传记录表管状态，不把一片读进内存（规格 PD-11、PD-16 到 PD-23）。

三道路径墙：相对路径的规则、名字的规则、解析之后仍在工程目录之内（规格 PD-07 到 PD-09）。服务器上文档目录在哪儿只从「给出位置」那一条路由出，其余十七条的回应、事件、错误的话里都不出现（规格 PD-04）。

清扫是一个定时器，不是线程：每轮结束后 60 分钟约下一轮，启动时跑一轮。两条规则都是带条件的一句 SQL，清扫不发事件（规格 PD-39、PD-40）。

不管：工程仓库本身（工程规格）；平台和各工程之间的数据工单（数据工单规格，两边只是做法像，不共用表、零 import）；会话里的代理怎么找到这个目录（代理看不到它，人在工程文件页读到位置后写进给代理的话，PD-04）；工程删掉之后清上传记录和文档目录（这一片不做，等事件投递接上后订阅工程的删除事件，PD-47）；旧目录怎么搬进来。

## 公开接口

- `createProjectDocsModule(deps)` → `{ bindings, service }`：交给应用挂载的东西。`deps`：`db`、`eventLog`、`canSeeProject`、`root`（文档根）；可选 `repo`、`files`（文件系统那一层，缺省是真的 fs）、`timers`（缺省 `createRealTimers`，每个都 unref）、`log`、`now`、`tuning`（测试换桩、拨小）。
- 用例（`service.`）：

  | 用例 | 做什么 |
  |---|---|
  | `list(caller, projectId, path?)`、`folders(caller, projectId, path?)` | 一个文件夹的条目（文件夹在前，至多 `entryLimit` 项，多了 `truncated`）；只列子文件夹。工程目录还没建出来回「没有」 |
  | `createDirectory(caller, projectId, path, traceId?)` | 新建目录。上级必须在；已有同名回 `conflict`（409） |
  | `createFile(caller, projectId, path, traceId?)` | 新建 0 字节的文件，撞名自动得「 (N)」 |
  | `rename(caller, projectId, path, name, traceId?)` | 改名，仍在原来的文件夹里；撞名得「 (N)」 |
  | `copy(caller, projectId, path, destination?, traceId?)`、`move(…)` | 复制、移动到目标文件夹（省略就是文档根，不在就建出来）；撞名得「 (N)」。移动之后源位置上空出来的文件夹一路清到工程目录 |
  | `remove(caller, projectId, path, traceId?)` | 删除，回件数和字节数；空出来的上级一并清 |
  | `download(caller, projectId, path)` | 打开一个文件流式交出去，带头（类型、字节数、文件名两种写法） |
  | `readText(caller, projectId, path)`、`writeText(caller, projectId, path, content, traceId?)` | 读、写 UTF-8 文本，至多 `textMaxBytes` 字节；不是文本回 `not_text`（422）；写只改已有的文件 |
  | `search(caller, projectId, query)` | 按文件名搜，不分大小写，至多 `searchLimit` 条 |
  | `location(caller, projectId)` | 工程目录在服务器上的位置，只给看得见的人 |
  | `probe(caller, projectId, path)` | 盘上这个路径已有多少字节；是文件夹回「路径不对」 |
  | `begin(caller, projectId, { path, size, overwrite? })` | 开传：新建、续传、冲突三种结局 |
  | `append(caller, projectId, uploadId, { offset, replace?, body, contentLength? })` | 追加一片：按偏移流式落盘 |
  | `finish(caller, projectId, uploadId, size?, traceId?)`、`fail(caller, projectId, uploadId, error?)` | 收口、放弃 |
  | `sweeper` | `sweepNow()`、`start()`、`whenIdle()`、`shutdown()`、`state()` |
  | `shutdown()` | 清清扫的定时器、等在跑的那一轮至多 `shutdownWaitMs` |

  失败的结局是 `Failure`（`shared.ts`），`reply.ts` 把它翻成码、状态码和一句话。

- 路由（声明在 `routes.ts`、`upload-routes.ts`，操作名就是用例；都在 `/api/v1/projects/{projectId}/docs` 下，访问级别都是 user）：

  | 方法与路径 | operationId | 成功 |
  |---|---|---|
  | `GET …/entries` | `listDocEntries` | 200 `{ entries, truncated }` |
  | `GET …/tree` | `listDocFolders` | 200 `{ entries }`，只含子文件夹 |
  | `POST …/directories` | `createDocDirectory` | 201 `{ entry }` |
  | `POST …/files` | `createDocFile` | 201 `{ entry }` |
  | `PATCH …/entries` | `renameDocEntry` | 200 `{ entry }` |
  | `POST …/entries/copy` | `copyDocEntry` | 201 `{ entry }` |
  | `POST …/entries/move` | `moveDocEntry` | 200 `{ entry }` |
  | `DELETE …/entries` | `deleteDocEntry` | 200 `{ removed, files, bytes }` |
  | `GET …/download` | `downloadDocFile` | 200，字节流 |
  | `GET …/content` | `readDocContent` | 200 `{ path, content }` |
  | `PUT …/content` | `writeDocContent` | 200 `{ entry }` |
  | `GET …/search` | `searchDocEntries` | 200 `{ entries, truncated }` |
  | `GET …/location` | `readDocLocation` | 200 `{ location }` |
  | `GET …/uploads` | `probeDocUpload` | 200 `{ size }` |
  | `POST …/uploads` | `beginDocUpload` | 201 `{ upload, offset }`；200 续传 `{ upload, conflict: false, size, offset }` 或冲突 `{ upload: null, conflict: true, size }` |
  | `POST …/uploads/{uploadId}/chunks` | `appendDocUploadChunk` | 200 `{ size }`；请求体是 `application/octet-stream` |
  | `POST …/uploads/{uploadId}/finish` | `finishDocUpload` | 200 `{ upload, entry }` |
  | `POST …/uploads/{uploadId}/fail` | `failDocUpload` | 200 `{ upload }` |

  七个自己的失败码（`codes.ts`，都带 `project_docs_` 前缀）：`path_invalid` 400、`conflict` 409、`offset_mismatch` 409、`size_mismatch` 409、`too_large` 413、`not_text` 422、`not_found` 404。工程看不见或不存在的 404 用通用的 `not_found`。

- 也从出口出门的（别的模块和应用只准 import `index.ts`）：契约 `projectDocsContract`、`projectDocsErrorCodes`；表 `projectDocsUploads` 和仓储 `createProjectDocsRepo`；`toUploadRecord`；`DEFAULT_TUNING`；三个事件名与 payload 的形状；`createNodeFiles`（文件系统那一层的真实现）和 `Files` 接口；路径墙的纯函数 `normalizeRelativePath`、`uniqueNameCandidates`；`mimeTypeOf`、`contentDisposition`。

## 文件

| 文件 | 放什么 |
|---|---|
| `index.ts` | 唯一出口：装配、汇总导出 |
| `routes.ts`、`upload-routes.ts` | 十八条路由的声明，纯数据；`routes-contract.ts` 把它们收成一份契约 |
| `schemas.ts` | 条目、上传记录、各路由请求与回应的形状 |
| `bindings.ts`、`upload-bindings.ts` | 十八条路由的处理函数：取参数、调用例、翻话 |
| `reply.ts` | 失败结局翻成回应；用例抛出来的错归族（找不到 404、已存在 409、那一段是另一种东西或名字太长 400，其余 500 并把原文连同请求号写日志） |
| `service.ts` | 门面，只做分派 |
| `shared.ts` | 依赖与上下文的形状、`Failure`、可见性、读的定位（`locate`）、条目的拼法；`announce.ts` 盘上改完之后记事件 |
| `rules.ts`、`mime.ts`、`http-files.ts` | 路径墙的三个纯函数；按文件名猜类型的小表；`Content-Disposition` 的拼法 |
| `fs-ops.ts` | 文件系统那一层的真实现：读的解析（整条 `realpath`）、写的解析（一段一段往下走，从解析到底的工程目录起步）、新建、改名、复制、删除、清空目录、按位置写、流式读 |
| `unique.ts` | 按不撞名的名字落一样东西：原名先试，占着就试下一个候选（规格 PD-09）；不碰文件系统，审查后 `fs-ops.ts` 到了 400 行的线，搬出来的 |
| `browse.ts`、`create.ts`、`change.ts`、`text.ts`、`download.ts` | 浏览、搜索；新建；改名、复制、移动、删除；读写文本；下载 |
| `begin.ts`、`append.ts`、`settle.ts` | 开传、探测；追加一片和每条记录的互斥；收口、放弃 |
| `sweeper.ts` | 清扫的定时器、互斥、关停；一轮的两句 |
| `events.ts`、`codes.ts`、`sentences.ts` | 三个事件与 payload 形状（严格对象，发出前过形状）；七个失败码；给人看的句子 |
| `repo.ts`、`schema.ts` | 这个模块唯一写 SQL 的地方；上传记录表 |
| `*.test.ts` | 路径墙三函数的表、类型小表、文件名两种写法、事件的形状、句子的归族（不碰数据库） |

集成测试住在 `apps/api/src/project-docs-*.integration.test.ts`（十三个文件，见「实测」），公用件三份：`apps/api/src/testing/project-docs-stage.ts`（现场：甲、乙同组，丙不在组里，管理员各带登录；临时文档根和仓库根；由应用的时钟驱动的假定时器；十八条路由的地址）、`project-docs-data.ts`（直读上传记录表和事件表、往文档根里直接放文件、写入之后故意抛错的两个桩）、`project-docs-routes.ts`（十八条路由逐条打的小抄、原始 HTTP 追加一片和只发请求头）。`project-docs-exit.ts` 是关停那条起的一个子进程脚本，不是测试。

## 上传怎么走

**开传**（路由来的）：看得见 → 路径墙 → 路径上是文件夹回 400。盘上字节数是 0，或者带了覆盖旗：一个事务里把同路径上传中的旧记录置已取消、插一行，回 201、`offset` 0，盘上的旧文件此刻不动（到第一片带 `replace` 才截）。否则看这个路径最新的一条记录：申报长度和这次一样，且它上传中，或者它失败且盘上字节小于申报——续传，回 200、它的编号、`offset` 等于盘上字节数。其余情形回 200 冲突，不开记录、盘上不动。撞上「一条路径至多一条上传中」的唯一索引就整段重来一次（规格 PD-13 到 PD-15）。

**追加一片**（2026-12-03 独立审查的观察（a）之后次序改了：快门挪到路径墙之前）：先看申报的长度（`Content-Length`），超了 413、一个字节不读，此刻还没碰文件系统；再排到这条记录的互斥链上（一条记录一次只收一片）；拿到才用**读的解析**看一眼盘上这个位置——路径上是文件夹 400，盘上的长度不等于 `offset` 回 409（这两样都不建任何东西）；再用写的解析把父目录建出来（这一次建出来的目录记着），打开文件，`replace` 且 `offset` 是 0 才截断；然后一块一块（至多 64 KiB）读请求体、按位置写，累计过了上限就截回这一片开头的长度、回 413——这一片自己建的文件删掉、这一次请求建出来的目录自下而上收走，盘上回到请求之前的样子（别人先建好的空文件夹不在名单里）。请求体没发完（连接断了）按实际落盘的字节记活动时刻，记录仍是上传中，目录和半截文件留着给续传（规格 PD-16 到 PD-19、PD-22、PD-06）。

**收口**：排在互斥链上；记录不是上传中回 404；盘上没有这个文件回 404；要比的长度取请求给的，没给用申报的。对不上：置失败，原因带两个数，回 409，盘上留着。对上了：置完成、已收字节记成盘上大小，同一个事务里发 `project-docs.file.uploaded`（规格 PD-20、PD-45）。**放弃**：置失败，原因是调用方给的一句（至多 200 个码点），没给写「客户端放弃」；盘上的字节留着（规格 PD-21）。

**父目录不在就一并建出来**（规格 PD-16、PD-06）：写的解析一段一段往下走，每一段 `lstat`：不存在，剩下的段 `mkdir` 递归建出来；是链接，`realpath` 解到底再比；是文件而不是最后一段，400。这样不会顺着一条指向外面的链接把目录建到工程目录外面去。写的一切从**解析到底的工程目录**起步，不和读的解析回来的真实路径混着比（总目录自己经过目录联接或符号链接时两种写法不一样）。工程目录第一次有人往里写时才建；列目录、搜索、探测、给出位置都不建，被拒的那一片也不建。

## 清扫与关停

**一轮**（定时器来的）：两句带条件的 SQL——上传中、活动时刻不晚于「现在减 12 小时」的置失败（盘上的半截留着）；收场时刻不晚于「现在减 24 小时」的记录删行（盘上的文件不动）。清扫不发事件；改到了行记一条警告，出错记错误日志，下一轮照跑（规格 PD-39、PD-40）。

**定时器**：每轮结束后才约下一轮（60 分钟），一轮不叠着自己；启动序列先跑一轮再 `start()`，排在发布模块之后、听端口之前。定时器只经构造参数 `timers` 设与清，句柄记在模块里；真实现每个都 unref。

**关停**：先清定时器，再等在跑的那一轮，至多 `shutdownWaitMs`（2 秒）——等待用的那只定时器也登记在同一个队列上，到点和那一轮跑完两头都把它清掉。等到时限就放手：那一轮还挂着时关停照样兑现，`state()` 里 `running` 仍是真，直到它真的跑完；关停之后那一轮跑完也不再约下一轮。不改任何记录的状态。

## 事件

- 发出三个，`source` 都是 `project-docs`，`subject` 都是工程编号，`traceId` 是该请求的请求号：

  | 事件 | 什么时候 | 同一个事务里 | payload |
  |---|---|---|---|
  | `project-docs.file.uploaded` | 收口成了 | 记录置完成 | `projectId`、`uploadId`、`path`、`size`、`actorId` |
  | `project-docs.entry.deleted` | 删除 | 盘上删完之后的事务（库里只有这一样写入） | `projectId`、`path`、`kind`、`files`、`bytes`、`actorId` |
  | `project-docs.entry.changed` | 新建目录或文件、改名、复制、移动、写文本 | 盘上改完之后的事务 | `projectId`、`path`（新位置）、`action`、`actorId` |

  盘上的改动在事务之前（删除、改名、复制、移动、写文本）：事件写不进去时盘上的不回滚，只回 500、记错误日志。读、搜索、下载、探测、开传、追加、放弃、清扫都不发事件。发出之前先过 `events.ts` 的形状（严格对象），多一个键当场抛。
- 订阅：无。工程删掉之后清上传记录和文档目录要订阅 `projects.project.deleted`，等第 8 片的事件投递接上再加（规格 PD-47）。

## 拥有的表

`project_docs_uploads`（迁移 `0018_project_docs.sql`）：一条上传一行。`id`、`seq`（同一毫秒里分先后）、`project_id`（只存编号，**不建外键**——带「不许删」的外键会让传过文件的工程永远删不掉，设计 10 裁决 1）、`path`（归一之后的相对路径）、`declared_bytes`、`received_bytes`、`status`（上传中、完成、失败、已取消，库上有检查约束）、`reason`、`created_by_id`（不建外键）、`created_at`、`last_active_at`（清扫按它判）、`finished_at`。

索引三条：部分唯一索引 `(project_id, path) WHERE status = 'uploading'`——一条路径同一时刻至多一条上传中，靠库不靠先查后写；「这个路径最新的一条」走 `(project_id, path, seq)`；清扫的两句各走一条部分索引。表里没有「盘上位置」列：位置由工程编号和 `path` 算出来（规格 PD-04）。

## 规格没写到、实现时定下的

- **名字太长归 400**：`ENAMETOOLONG` 和 `EINVAL` 是名字的问题不是服务器的错，回 `project_docs_path_invalid`；设计的归族表里没有这两种，照「其余 500」会让人以为平台坏了（255 个码点的中文名在按字节数算的文件系统上放不下）。
- **读的解析在找不到时看上一级**：候选路径 `realpath` 报「找不到」时接着解析它的上一级，上一级在工程目录之外这条路径也算外面。不然一个还不存在的名字躲在指向外面的链接之下会被当成工程里一个空位置（2026-12-03 集成测试实弹：探测 `外链/新.bin` 回了 0 字节，该回 400）。
- **列目录只解析被列的那个文件夹**：子项按它自己的名字列出来，种类和大小是跟着链接看到的；经它访问才过路径墙。搜索不跟进任何链接（`FsChild.link`）。指向工程目录里面另一个文件夹的链接，经它读写都成。
- **`offset` 在契约里是数字串**：查询串用 `z.coerce.number()` 会让它在契约里成了可省、可为空，空串还成了 0；改成「一串数字」再转整数（规格 PD-02：不是整数 400 `invalid_request`）。
- **只差大小写的改名**（`a.txt` → `A.TXT`）：不分大小写的文件系统上它就是同一个文件，不当成撞名、不落「 (N)」；分大小写的文件系统上就是另一个名字。按平台文件系统的语义，不做归一（设计 10 同一条）。改成和原来一样的名字：什么都不动、不发事件。
- **把文件夹复制进它自己的子树也回 400**：设计只对移动写了这一条（规格 PD-31），复制不拦的话会顺着子树无限拷下去；裁决 6 说复制同移动。
- **新建文件时上级文件夹必须在**（404），和新建目录一样；复制、移动的目标文件夹不在才一并建出来（规格 PD-31 写的是移动的目标目录）。
- **开传续传的回应多带 `size`**：和 `offset` 同一个值（盘上字节数），三种结局里 `size` 的意思一致，页面不必分支去取。
- **放弃时给了空白的理由按没给处理**，写「客户端放弃」。
- **收口时那个路径成了文件夹**：400 `project_docs_path_invalid`；盘上没有这个文件：404 `project_docs_not_found`（设计 10 裁决 2 的同一个码）。
- **「12 小时没动静」的边界是「活动时刻不晚于现在减 12 小时」**：整 12 小时那一轮就清。
- **追加之后仓储抛错**（`touch` 是事务外的一句）：回 500，可盘上和记录里都是那一片的字节——调用方探测一下就从那里接着写，同偏移重来是 409，不会写花。开传、收口的写入在事务里，抛错整段回滚。
- **下载不接 `Range`**：带了也回 200 整份，头里没有 `Accept-Ranges`（规格 PD-33 没要求分段）。
- **测试缝比设计多一个 `eventLog`**：删除、改名这些场合在库里只有事件一样写入、仓储不参与，规格 PD-45 的「事件写不进去就回滚、只回 500」只能从事件日志这一头下手（`apps/api/src/project-docs-module.ts` 的 `ProjectDocsOptions.eventLog`）。
- **文件比设计列的多**：单文件不超 400 行的闸把用例按浏览、新建、管理、文本、下载、上传的开传、追加、收口拆开，翻话和记事件各一个文件；审查修完 `fs-ops.ts` 也到了线，不碰文件系统的「按不撞名的名字落一样东西」搬成 `unique.ts`。
- **带 `Content-Length` 的 413 不读请求体**：读都不读，正文由 HTTP 那一层收尾时排空（它有上限），不掐请求体的流——掐了连接就断了，客户端收不到那句 413。

下面七条是 2026-12-03 独立审查之后修的（七处低级加两条观察）：

- **路径墙补查控制字符和保留字符**（2026-12-03 独立审查 D-01 和观察（b）；规格 PD-07、PD-08 各落一条带日期的勘误）：相对路径任一段含控制字符（Unicode 的 Cc 类）回 400——原先只有名字的规则拦，读的路径带着 NUL 走到文件系统那一层、回 500 还记一条报错日志；名字另拒文件系统的保留字符（冒号、小于号、大于号、双引号、竖线、问号、星号），各平台一律拒——Windows 11 上带冒号的名字会建出备用数据流并留下一个 0 字节的文件，其余六个建不出来时话不对。直接放在盘上的这类名字读得出、删得掉（读的路径只过 PD-07）。
- **复制、移动的 `destination` 整条过 PD-07、最后一段过 PD-08**（审查 D-05）：目标文件夹不存在时是替人建出来的，也是新建目录；原先只过 PD-07，同一个名字两个入口一个收一个拒。省略（文档根）的写法不变。
- **被拒的那一片不建目录、不建文件**（审查的观察（a）；规格 PD-06 的勘误）：快门排在路径墙之前；核对用读的解析先做；流着写才发现超限的，把这一次请求建出来的目录和文件收走。设计 10「一片怎么落盘」的八步里快门原是第 3 步、路径墙第 2 步，现在对调。
- **写的解析从解析到底的工程目录起步，清空目录的终点也解析到底**（审查 D-03）：总目录自己经过目录联接或符号链接时，拼出来的路径和读的解析回来的真实路径比不上——「移到它自己所在的文件夹」被当成撞名、文件改名成「 (N)」，变空的上级一级都不清。设计写「总目录是启动时 resolve 过的」，`path.resolve` 不解链接，得用 `realpath`。
- **断了的链接不算子文件夹**（审查 D-04）：列目录、目录树、搜索算 `hasChildren` 时，子项里的链接 `stat` 不到（ENOENT、ENOTDIR、ELOOP）就当它不是文件夹；原先整个请求回 404，一条断链让整个工程的文件页打不开。
- **总目录启动时 resolve 成绝对路径**（审查 D-06）：`ensureProjectDocsRoot` 回绝对路径，`main.ts` 交出去的是它；配成相对路径时「给出位置」原先回的是相对路径，人抄给代理就找不到。
- **三处要紧的逻辑各有用例够得着**（审查 D-02）：互斥（慢的一片写到一半另一片接着它的偏移进来）、快门（只发请求头不发正文，413 不等请求体）、收场那句自带的 `status` 条件（仓储的桩在 `findById` 读到行之后仿清扫把记录置失败）。三处改坏各红一次、复原后哈希不变。

## 实测

2026-12-03，Windows 11 开发机（开了能建文件符号链接的权限，所以「经文件符号链接」那组没有跳过）。持续集成是 Linux，两组都跑。

- 模块单元测试 5 个文件 27 条：`rules` 12（三个纯函数的表，含控制字符和保留字符的样本）、`events` 2、`http-files` 5、`mime` 3、`shared` 5。
- `apps/api` 单元测试：契约测试 `project-docs-contract` 11 条（十八条的访问级别、路径参数、状态码，十七条的请求体和回应里没有名字含 `root`、`dir`、`absolute` 的字段，追加一片的请求体类型）；`project-docs-root` 3 条（含相对路径 resolve 成绝对路径）；`config` 多 2 条、`edge-nginx` 多 1 条（`/api/` 段的请求体上限不低于一片的上限的缺省值）。这五个文件连同 `app` 共 53 条绿。
- 集成测试 13 个文件 80 条，`shutdown.integration` 多 1 条：

  | 文件 | 条数 | 验什么 |
  |---|---|---|
  | `project-docs-uploads` | 14 | 工程目录第一次写时才建；记录的列；探测；开传的五种情形；部分唯一索引；追加、覆盖的第一片、空文件；收口、放弃、传一半时列目录和下载 |
  | `project-docs-chunks` | 6 | 原始 HTTP：带长度就超 413 一个字节不多、不带长度的超限截回、恰好到上限、并发两片同偏移一成一拒、慢写的读到一半另一片同偏移、发一半断开后接着传 |
  | `project-docs-entries`、`project-docs-manage` | 5、7 | 列目录、子文件夹、新建；改名、复制、移动、删除和撞名的两类处置；复制、移动的目标也过名字的规则 |
  | `project-docs-content` | 8 | 下载的头和第一块的时刻、读写文本的上限与 BOM、搜索、条目上限 |
  | `project-docs-guards` | 8 | 形状不合；看不见和不存在去掉请求号逐字相等；未登录 401（回环来源、`X-Forwarded-For` 也是） |
  | `project-docs-events` | 8 | 三个事件逐场景对表、`traceId` 等于回应头、不发事件的场合、事件里没有位置和正文；十七条回应和下载的头里没有文档根、文件系统报带路径的错时的回应和日志 |
  | `project-docs-transactions` | 5 | 收口、开传回滚；追加之后抛错的样子；事件写不进去时改名、写文本、删除只回 500；收场那句自带的 status 条件 |
  | `project-docs-sweep` | 6 | 12 小时、24 小时两条规则和边界；60 分钟一轮；卡住的一轮 2 秒内放手；子进程 10 秒内退出 |
  | `project-docs-isolation` | 2 | git 执行器 0 次、裸仓不变、别的事件数不变；删工程后记录和目录都还在 |
  | `project-docs-real-dirs` | 6 | 指向外面的目录联接经它访问都是 400；指向里面的经它读写都成；文件符号链接两组；断了的链接不算子文件夹；总目录经过目录联接时和普通的根一致 |
  | `project-docs-wall` | 2 | 带 NUL 的路径九条路由都 400、不留报错日志；七个保留字符六个入口都 400 |
  | `project-docs-safeguards` | 3 | 慢的一片写到一半另一片接着进来要等它落定；只发请求头不发正文 413 不等请求体；被拒的那一片不建目录不建文件 |

- 没量的：16 MiB 一片、并发多少条上传同时跑的吞吐——规格「未确定」里的初值，等有了页面和真用法再量。
- Windows 上的两个事实：目录联接建它不要特权，所以「指向外面的链接」那条两条平台都跑；`rename` 在 Windows 上盖不掉已存在的目标（ 设计 10 的「遗留」同一条），改名、移动先 `lstat` 目标、不在才 `rename`。

## 不做什么

- 不碰工程仓库：不跑 git、不写 `.gitignore`、不往工作树映射文档目录，上传、新建、改写、删除都不引发合入、发布（规格 PD-10、PD-37）。
- 不管版本：文档目录没有历史、没有回收站，删了就是删了。
- 不在删除工程时清上传记录和文档目录（规格 PD-47，等事件投递接上）；上传记录表对工程、账号都不建外键。
- 不做断点续传的跨工程、跨用户归属：记录的创建人只是记一笔，看得见工程的人都能接着传。
- 不收超过一片上限的单个请求体（413），不做整文件的上限；不做病毒检查、不解压、不读内容做索引（搜索只按文件名）。
- 不给会话里的代理任何入口：没有免登录的机器入口（规格 PD-05），位置只从一条路由出（规格 PD-04）。
- 不搬旧目录、不做和生产数据对齐（规格「明确不做的」）。
