# 模块卡：工程（projects）

| 项 | 内容 |
|---|---|
| 名字 | `@nexus/projects` |
| 一句话 | 工程记录、平台替人建并管理的裸仓库、谁看得见哪个工程、显示名和头像字 |
| 2026-11-27 | 随开发面重置第 2 片建立。行为以 [规格](../../docs/spec/projects.md) 为准，落在哪见 [设计 02](../../docs/changes/2026-11-26-dev-face/design-02-projects.md) |
| 2026-11-28 | 随第 3 片加盖：关系表 `project_groups`、建工程自动挂组、一个组的可见工程两条路由、可见性接上用户组。以 [人员规格](../../docs/spec/people.md) G-31 到 G-35 为准，落在哪见 [设计 03](../../docs/changes/2026-11-26-dev-face/design-03-people.md) |
| 2026-11-29 | 随第 4 片加盖（T-0028）：出口加三样只读小口——`projectRepoPath(root, 编号)`（裸仓库的目录规则，原本只在 `repository.ts` 内部用，会话模块要用工程的裸仓，规则只写一处）、`service.canSee(调用者, 编号)`（`Promise<boolean>`，只读库不跑 git——现有的 `service.get` 会为 `head` 跑一次 git，当不得总览和轨迹的「一个子进程都不许起」（规格 A-09））、`service.slugOf(编号)`（短名，合入提交的说明用，规格 A-50）。方向仍是 sessions → projects 单向，ADR 0006 的第一种关系：运行时只调这三个出口，工程模块对会话一无所知。见 [设计 04](../../docs/changes/2026-11-26-dev-face/design-04-ai-sessions.md) |
| 2026-12-02 | 随 T-0078 加盖：第五条路由 `DELETE /api/v1/projects/{projectId}`、用例 `service.remove`（在 `remove.ts`）、第三个工程事件 `projects.project.deleted`、第四个失败码 `projects_delete_blocked`；删除前要问的三句查询的形状 `ProjectDeletionChecks`（组合根把会话、发布、队列的只读查询接进来）、删仓库目录那一步的构造参数 `erase`（先改名再删）。以规格 P-39 到 P-49 为准，落在哪见 [设计 08](../../docs/changes/2026-11-26-dev-face/design-08-project-deletion.md) |
| 2026-12-02 | 随克隆与推送加盖（T-0074）：Git 端点 `/git/<短名>.git/…`（把 HTTP 翻译成 `git http-backend` 的 CGI，流式、带两个上限、到上限就收进程）、推送事件 `projects.git.pushed`、失败码 `projects_git_body_too_large`。以 [克隆与推送规格](../../docs/spec/git-access.md) GA-01 到 GA-22 为准，落在哪见 [设计 07](../../docs/changes/2026-11-26-dev-face/design-07-git-access.md)。认凭据的闸在应用层（`apps/api/src/http/git-token-verifier.ts`），调的是身份模块的访问令牌 |
| 2026-12-03 | 随 T-0089（数据工单）只增一样只读小口：`service.bySlug(短名)` 回 `{ id }` 或 undefined——数据工单的兼容面拿 `app`（工程短名）换工程编号。只读库、不判可见性（可见性照旧由调用方问 `canSee`，规格 G-32 的判据同源） |

## 职责

回答「有哪些工程、这个工程是什么」，以及「用自己的 `git` 克隆和推送」。路由和它们底下的东西都在这里：记录、裸仓库、事件、可见性的范围、用户组关系表（2026-12-02 起还有删除）；Git 的四条端点和它们底下的处理函数。

和身份模块只有一个方向、两样东西（规格 G-31）：`projects.created_by_id` 用引用约束指向身份模块出口导出的 `identityUsers`（`ON DELETE RESTRICT`，建过工程的账号删不掉）；`project_groups.group_id` 指向 `identityGroups`（`ON DELETE CASCADE`，删组时关系随外键没，不经过本模块的代码）。运行时只调身份模块一个公开查询「组在不在」（组合根接线进构造参数）；身份模块对本模块一无所知。

删除是本模块自己的事（谁能删、什么时候不删、事务、磁盘）；会话、发布、队列只被各问一句只读查询（规格 P-40），形状由本模块定（`ProjectDeletionChecks`），组合根接线——那三个模块都已经依赖本模块的出口，反过来 import 就成环。指向本模块表的外键有三处：`project_groups.project_id` 随工程删（CASCADE）、`deploy_bindings.project_id` 随工程删（2026-12-02 起，迁移 0014）、发布记录的工程编号不建外键（历史比工程活得久）。

不管：服务器端的工作树和 AI 会话怎么用仓库（第 4 片）；用户组本身的建、改名、换成员、删（身份模块的）；预览、端口、发布（第 6 片及以后）；访问令牌本身（身份模块的）；边缘那一层把 `/git/` 转进来的 nginx 配置（`infra/nginx/edge.conf.example`）；删工程时替人结束会话、废弃沙盒、删发布历史（规格 P-47）。


## 公开接口

- `createProjectsModule(deps)` → `{ bindings, service, git }`：交给应用挂载的东西。`git` 是 Git 端点（见下面「Git 端点」）。
- 用例：

  | 用例 | 做什么 |
  |---|---|
  | `service.list(调用者)` | 看得见的工程，新的在前。只读库，不跑 git，不碰仓库目录 |
  | `service.create(调用者, { slug, displayName?, avatar? }, traceId?)` | 新建：先查短名、建仓库，再开事务写记录、挂组、发事件——一次提交 |
  | `service.get(调用者, 编号)` | 一条看得见的记录加 `head`；看不见和不存在都回 `undefined` |
  | `service.update(调用者, 编号, { displayName?, avatar? }, traceId?)` | 改显示名和头像字：先看不看得见、能不能改、有没有变 |
  | `service.remove(调用者, 编号, traceId?)` | 删除（2026-12-02，规格 P-39 到 P-44）：看不看得见、能不能删、有没有挡着的（三句只读查询并行问），然后一个事务删记录、发事件，提交之后才先改名再删仓库目录；回 `ok`、`not_found`、`forbidden`、`blocked`（带 `reasons`） |
  | `service.listGroupProjects(组编号)` | 一个组看得见的工程编号。组不在回 `not_found` |
  | `service.setGroupProjects(操作者编号, 组编号, 工程编号[], traceId?)` | 整体替换一个组看得见的工程 |
  | `repo.visibleBySlug(库, 短名, 范围)` | 一条 SQL：按短名找记录，套可见性范围的条件（同 `visibleById`）。看不见和不存在都回 `undefined`；短名不合规则的不来查库 |
  | `git.handle(c)` | Git 端点的处理函数：形状 → 可见性 → 上限快门 → 起进程 → 灌请求体 → 读 CGI 头 → 流式回 → 收场（设计 07「处理函数的次序」）。调用者和令牌编号从请求上下文拿（应用层的 Git 闸放进去的） |
  | `git.shutdown()` | 平台关停：中止在途的全部请求（都是本机的子进程），至多等 2 秒 |
  | `recordPush(上下文, 工程, 调用者, 令牌编号, 开头的字节, 请求号)` | 解析推送的命令表、读裸仓库的引用定落定情况、发事件；只在推送成功收场后调 |

- 调用者（`Caller`）是 `{ id, isAdmin, groupIds }`：组编号由访问闸在认证时放进请求上下文（身份模块的认证结果里，规格 G-34），处理函数组装给模块。模块不调身份模块取组。
- 依赖全部由创建函数传进来：数据库、仓储、事件日志、仓库根目录、git 执行器、可见性判定、`groupExists`、`deletionChecks`（删除前的三句）、`erase`（删仓库目录，缺省真实现）。Git 端点另三样：`backend`（起 `git http-backend` 的执行器，缺省 `createGitBackend()`）、`timers`（时长上限的那只定时器，缺省真件）、`gitLimits`（两个上限，缺省 `DEFAULT_GIT_LIMITS`：512 MiB、600 秒）。`now` 拨表，`git` 换桩，`canSee` 换范围，`groupExists` 换恒真恒假的桩，`repo` 换成写入后抛错的，`deletionChecks` 换成恒回「没有」或会抛错的桩，`erase` 换成记调用或失败的桩，`backend` 换成起 node 桩的，测试靠这几样。
- `createGitRunner(options)`：缺省的 git 执行器。可执行文件、前置参数、每条命令的超时（缺省 30 秒）、追加的环境变量都可以换。
- `createGitBackend(options)`：缺省的 `git http-backend` 执行器（`GitBackend`）。可执行文件、前置参数、追加的环境变量可以换；交出来的进程有三根管道的流、`exited` 和连树收的 `kill()`。
- `callerScope`：缺省的可见性范围——管理员全部；否则「创建者是我」或「我的任何一个组看得见」。
- `eraseRepository`：缺省的删仓库目录那一步（`<编号>.git` 先改名成 `<编号>.git.deleted-<毫秒>` 再删；目录不在不算错；失败回 `ok: false` 带败在哪一步）；`renameRepository` 只做改名那一步，测试看得到改名后的名字。
- `projectsErrorCodes`：工程这件事的五个失败码（第四个 `projects_delete_blocked`，删除用；第五个 `projects_git_body_too_large`，Git 端点用）；`DELETE_BLOCKERS` 是挡着的五种情形（次序照规格 P-41）。
- 路由（声明在 `routes.ts`，只依赖 `@nexus/http-kit`、`zod` 和三个纯数据的文件）：

  | 方法与路径 | 访问级别 | 作用 |
  |---|---|---|
  | `GET /api/v1/projects` | user | 清单。只回看得见的，新的在前 |
  | `POST /api/v1/projects` | user | 新建。登录了就能建，不看是不是管理员；建完组里的人立刻看得见 |
  | `GET /api/v1/projects/{projectId}` | user | 详情。记录加默认分支最新一次提交 |
  | `PATCH /api/v1/projects/{projectId}` | user | 改显示名和头像字。只有创建者和管理员（G-35：不放宽到组员） |
  | `DELETE /api/v1/projects/{projectId}` | user | 删除（2026-12-02）。只有创建者和管理员；有挡着的情形回 409 `projects_delete_blocked`，`details.reasons` 列出是哪几种 |
  | `GET /api/v1/groups/{groupId}/projects` | admin | 一个组看得见的工程。组不存在回 404 |
  | `PUT /api/v1/groups/{groupId}/projects` | admin | 整体替换。组不在回 404，工程编号不在回 400 |

  组的路由跟着用户组的路径走，但关系表和判断都是这个模块的（人员规格 G-31）。

## 文件

| 文件 | 放什么 |
|---|---|
| `index.ts` | 唯一出口：把路由声明绑到用例上 |
| `routes.ts` | 七条路由的声明，纯数据 |
| `service.ts` | 清单、详情、改；全部用例的门面 |
| `create.ts` | 新建（建仓、写记录、挂组、发事件，一次提交） |
| `remove.ts` | 删除（2026-12-02）：七步的次序；五个数到 `reasons` 的纯函数 |
| `group-visibility.ts` | 一个组的可见工程：读、整体替换 |
| `shared.ts` | 依赖和结果的形状、上下文（发事件先过形状、失败写日志、扔掉仓库、删仓库目录）、可见性判定、`ProjectDeletionChecks` |
| `repo.ts`、`schema.ts` | 这个模块唯一写 SQL 的地方，和 `projects`、`project_groups` 两张表；可见性范围的下推也在 repo |
| `git.ts` | git 执行器：异步子进程、超时、不读服务器用户的配置。`gitConfigFile()` 是那个空的全局配置文件，Git 端点也经它隔离 |
| `git-request.ts`、`cgi.ts`、`pkt-line.ts` | Git 端点的三个纯函数文件：请求形状的匹配；CGI 环境变量的拼法和 CGI 头的解析；推送请求开头命令表的解析 |
| `git-backend.ts` | `GitBackend` 的接口和真实实现：起 `git http-backend`、交出三根管道、连树收 |
| `git-endpoint.ts`、`git-stream.ts` | 处理函数、在途登记表、关停；一块一块搬请求体和标准输出的几个帮手 |
| `push-report.ts` | 推送落定情况与事件（`projects.git.pushed`） |
| `repository.ts` | 怎么建裸仓库、怎么读最新提交、怎么扔掉、怎么删（先改名再删） |
| `initial-files.ts` | 初始提交的三个文件，默认分支名 |
| `slug.ts`、`names.ts` | 短名的规则；显示名和头像字的规则 |
| `events.ts`、`codes.ts` | 四个工程事件（加一个组的事件）和它们 payload 的形状；五个失败码、挡着的五种情形和那句人话 |
| `testing/` | 单元测试用的内存替身和装配 |

## 建仓

一次新建走六步（设计 02），任何一步失败都回到什么都没发生过（规格 P-20）：

1. 校验请求体（路由那一层）。
2. 先查一遍短名。占了直接回 409，不跑 git。这一步只是省事，真正的保证是库里的唯一约束。
3. 生成编号。在 `PROJECTS_ROOT/.tmp/<编号>/` 里 `git init -b main`、写三个文件、`git add`、`git commit`。
4. `git clone --bare` 到 `PROJECTS_ROOT/<编号>.git`，删掉落脚目录（`.tmp` 空了也删）。
5. 开事务写记录、发 `projects.project.created`、给创建者所属的每个组挂上这条工程并各发一条 `projects.visibility.changed`（`cause: "project_created"`）——一次提交（规格 G-34）。撞上唯一约束就删掉刚建的裸仓库、回 409；别的原因同样删掉、回 500，组也不动。
6. 中途任何一步 git 失败或超时：删掉两个目录，回 500 `projects_creation_failed`，底层原因连同请求号写进日志。

目录名取编号不取短名：短名以后可能随删除功能被重用，崩溃留下的半截目录也不该占住一个短名（规格 P-19）。

跑 git 的规矩（规格 P-18、P-22）：走异步子进程，每条命令带超时，超时就结束那个进程；系统配置关掉（`GIT_CONFIG_NOSYSTEM=1`），全局配置换成一个空文件（`GIT_CONFIG_GLOBAL`），不许停下来问（`GIT_TERMINAL_PROMPT=0`）；分支名、作者、提交者都显式给。作者和提交者是常量 `nexus <nexus@localhost>`。

## 删除

一次删除走七步（设计 08「用例的次序」，规格 P-39 到 P-44，2026-12-02）：

1. 校验路径参数（路由那一层）：不是编号的形状回 400，后面都不走。
2. 看不看得见：和详情、改同一条查询；看不见和不存在回同一个 404（规格 P-11）。
3. 能不能删：只有创建者和管理员，否则 403 `projects_forbidden`（先 404 后 403，旁人探不出「存在但看不见」的工程）。
4. 有没有挡着的：三句只读查询**并行**问（`Promise.all`）——会话与沙盒一句、发布一句、队列一句——任何一句抛错就往上抛（问不出来不能说「不挡」）。五个数翻成 `reasons` 是一个纯函数，次序固定：`session_running`、`sandbox_active`、`task_open`、`binding_enabled`、`release_in_flight`；非空就回 409 `projects_delete_blocked`，`details.reasons` 带全部原因，这时什么都没动。
5. 事务：一条 `DELETE … RETURNING`，可见性关系和停用的发布绑定由 `ON DELETE CASCADE` 在同一条语句里跟着走；同一个事务里发 `projects.project.deleted`。回 0 行是被别人删了，回 404。库拒绝引用约束（沿 `cause` 链认 23001、23503）翻成 409、`reasons` 恰是 `release_in_flight`——检查之后、事务之前有人发起了发布的那种窄情形；别的原因往上抛。
6. 提交之后才动磁盘：`<编号>.git` 先改名成 `<编号>.git.deleted-<毫秒>`（毫秒取自注入的时钟），再整个删掉。目录不在（`ENOENT`）不算错；别的失败只记一条错误日志（工程编号、请求号、败在改名还是删除、底层原因），不重试、不回滚、不再抛。这一步是构造参数 `erase`，测试换桩。
7. 回 200 `{ ok: true }`：接口等改名和删除都落定才回。

三句查询的形状住在本模块（`ProjectDeletionChecks`），组合根把会话、发布、队列的只读查询接进来：那三个模块都已经依赖本模块的出口，反过来 import 就成环。

## Git 端点

四条端点（克隆与推送规格 GA-02、GA-03）：`GET /git/<短名>.git/info/refs?service=git-upload-pack|git-receive-pack` 和 `POST /git/<短名>.git/git-upload-pack|git-receive-pack`。别的路径都是 404，仓库里的文件一个都取不到。`/git` 整段挂在应用层：先过 Git 闸（只认 `Authorization` 里的访问令牌，Basic 或 Bearer；凭据不对 401，带 `WWW-Authenticate: Basic`），再交给 `git.handle`。

Git 那一侧交给 Git 自带的 `git http-backend`：平台只做 HTTP 和 CGI 之间的翻译，自己不解析打包数据（协议第 2 版的要求原样交给它，GA-04）。处理函数的次序（设计 07）：

1. **形状**：不是四条之一，404。
2. **可见性**：`repo.visibleBySlug`；看不见和不存在同一句 404（GA-13，先查凭据后查可见性，所以不存在的和看不见的没有区别）。看得见就能拉也能推，读和写不分开（GA-12）；不做分支保护（GA-14）。
3. **上限快门**：`Content-Length` 声明就超过请求体上限的，一个字节都不读、不起进程，回 413。
4. **起进程**：`backend.start(["http-backend"], { env: cgiEnv(…) })`。`GIT_PROJECT_ROOT` 指仓库根目录，`PATH_TRANSLATED` 是裸仓库目录加正斜杠的后缀，`PATH_INFO` 是 `/<编号>.git/<后缀>`；`REMOTE_USER` 是账号编号（没有它 receive-pack 拒绝服务）；请求头里有的才给 `CONTENT_TYPE`、`CONTENT_LENGTH`、`HTTP_CONTENT_ENCODING`、`HTTP_GIT_PROTOCOL`。隔离的三样（空的全局配置等）和建仓的执行器同款。
5. **灌请求体**：请求体的流一块一块写进它的标准输入，背压靠写返回的 Promise；内存里只留字节数和推送请求的开头（64 KiB）。GET 起来就 `end()`——不给 `CONTENT_LENGTH` 时它读到标准输入结束为止，不 end 它就一直等。没有声明长度的边灌边数，到上限就停（GA-16）。
6. **读 CGI 头**：和第 5 步同时走，不假设头在请求体之前还是之后到。头之后的输出由 `git-stream.ts` 的 `follow` 一直读进一条流。
7. **流式回**：读到一块回一块，不给 `Content-Length`，带 `Cache-Control: no-cache`。
8. **收场**：推送且退出码 0，等响应传完之后记推送事件；其余什么都不记。

两个上限是构造参数（应用从配置 `GIT_MAX_BODY_MIB`、`GIT_TIMEOUT_SECONDS` 换算，GA-19）。四种收场——超限、超时、客户端断开、平台自己出错——走同一个 `AbortController`（GA-18）：结束进程（Windows 上 `taskkill /PID … /T /F` 连树收，POSIX 上另成进程组整组收）、停止读请求体、让响应流出错。超时：响应没开始的回 500「Git 这边没有在时限内结束」，已经在传的把流置错、连接以断开收场（GA-17）。Git 那一侧失败（头不是 2xx、没写头就退、被中止）：500，原因连同请求号和标准错误的尾巴（末尾 64 KiB，一直读，不然管道满了子进程就卡住）只进日志，响应里没有服务器上的路径和 Git 的原文（GA-20）。客户端中途断开回一个空的 499，没有正文可回。

## 事件

都走事件日志，`source` 是 `projects`，工程事件的 `subject` 是工程编号，`projects.visibility.changed` 的 `subject` 是组编号，请求里发的带 `traceId`（等于该请求的请求号）。`actorId` 是操作者的账号编号。要写库的事件和写入在同一个事务里。发出去之前先过 `events.ts` 里的形状。

| 事件 | 什么时候发 | subject | payload |
|---|---|---|---|
| `projects.project.created` | 工程建成 | 工程编号 | `projectId`、`slug`、`actorId` |
| `projects.project.updated` | 显示名或头像字真的变了（没变不发） | 工程编号 | `projectId`、`slug`、`actorId`、`changes` |
| `projects.project.deleted` | 工程删掉了（2026-12-02 加，规格 P-44）：和删记录在同一个事务里 | 工程编号 | `projectId`、`slug`、`actorId`（和「建成」同样三个键；短名删后可能被重用，编号和短名都记） |
| `projects.visibility.changed` | 一个组看得见的工程真的变了：管理员整体替换（`cause: "admin"`）或建工程自动挂上（`cause: "project_created"`），每个组一条（人员规格 G-34、G-36） | 组编号 | `groupId`、`actorId`、`changes`（`projectIds` 的 from/to，全量）、`cause` |
| `projects.git.pushed` | 一次推送正常完成：`git-receive-pack` 那次请求回 2xx、退出码 0，响应传完之后发（克隆与推送规格 GA-21）。拉取、克隆和没完成的推送不发（GA-22） | 工程编号 | `projectId`、`slug`、`actorId`（令牌所属账号）、`tokenId`、`applied?`、`rejected?`（目标引用各一条 `{ ref, before, after }`，两个键同有同无） |

删组时关系表的行随外键没了，不发这条事件（人员规格 G-39）：没有本模块的代码参与。删工程同理：停用的发布绑定随外键没了，不发 `deploy.binding.deleted`（发布模块的代码没参与）。

`projects.git.pushed` 不进事务：推送已经落进裸仓库，事件写不进去也撤不回，只记错误日志（带请求号）。目标引用从请求体开头的命令表读（pkt-line，至多 1000 条）；读不出命令表、或者推送后读不了引用清单，就两个键都不带，记一条警告。

订阅：无（第 8 片接上事件投递之后，会话模块可以订 `projects.project.deleted` 清自己那些行，设计 08 待裁点 4）。

## 拥有的表

| 表 | 存什么 |
|---|---|
| `projects` | 工程记录。`slug` 上有唯一约束；`created_by_id` 非空，引用 `identity_users.id`，`ON DELETE RESTRICT` |
| `project_groups` | 「哪个组看得见哪些工程」的关系（规格 G-31）。联合主键；`project_id` 引用 `projects`、`group_id` 引用 `identity_groups`，都是 `ON DELETE CASCADE`；`group_id` 上另有索引，按组读可见工程用 |

别处指向 `projects` 的外键（2026-12-02 随删除对齐，迁移 0014 归发布模块）：发布模块的 `deploy_bindings.project_id` 随工程删（`CASCADE`：停用的绑定跟着走，启用中的在删除前就被挡了）；发布记录的工程编号不建外键（历史比工程活得久，规格 RL-59 的勘误）。会话、轨迹、回执、沙盒、队列任务的工程编号只存编号、不建外键（会话规格 A-10 的理由），工程删了它们的行原地不动。

## 规格没写到、实现时定下的

- **显示名和头像字存的是去掉首尾空白之后的值。** 规格只说「去掉首尾空白后」要合规则。一串空白就是「没有显示名」，留着空白页面会显示一片空；「没变就不动」比的也是存下来的值。
- **初始提交的说明是 `Initial commit`。** 规格没定文案。用 ASCII：说明经命令行参数传给 git，中文在 Windows 上有被转成问号的风险。
- **详情里的提交时间换算成 UTC。** git 报的是提交者本地的偏移；接口上别的时间都是 UTC，页面不必为它另写一条格式化。
- **`.gitignore` 的具体条目。** 操作系统杂物列了 `.DS_Store`、`Thumbs.db`、`Desktop.ini`；口令文件 `.env`、`.env.*`，放行 `.env.example`；日志 `*.log`。
- **认「违反唯一约束」要沿着 `cause` 往下找。** drizzle 把查询错误包成它自己的 `DrizzleQueryError`，数据库的错误码在 `cause` 上。只看最外层的话，并发同短名时输家会被当成建仓失败回 500（2026-11-27 集成测试实弹）。
- **可见性交出「范围」，仓储照它过滤。** 第 2 片的判定是同步谓词、清单整表读出后逐条问；数据进了库（关系表在第 3 片落下），判定改成 `callerScope`：从调用者交出一个范围（管理员全部；否则创建者或组员），清单在 SQL 里过滤，详情和改用同一个范围查一条（设计 03「工程模块这一侧」，2026-11-28 落地）。范围的形状（`VisibilityScope`）住在 `repo.ts`——它是要下推到 SQL 的东西，跟着仓储走；判定函数在 `shared.ts`。
- **自动挂组的每个组各发一条 `projects.visibility.changed`。** 事件的 subject 是组编号，一个组一条，from/to 全量记（人员规格 G-36；2026-11-28 实现定下）。组很多时事件行数跟着多：七个人的单位，组是个位数，够用。
- **建工程时挂组的行撞上已删的组：整个建仓失败。** 上下文里的组编号是认证那一刻取的；到事务提交那一刻组刚被删的话，`project_groups` 的外键拒绝，整笔回滚、仓库删掉、回 500——照「回到什么都没发生过」办（规格 P-20、G-34 的「工程没建成时一个组都不动」）。模块不为此调身份模块（G-31 只允许一个公开查询，用在这里会多 N 次往返；2026-11-28 实现定下）。
- **「组在不在」的查询是构造参数。** 缺省接线是身份模块的 `service.groupExists`；测试换恒真恒假的桩（规格 G-31 的验收）。查的是身份模块自己的表，本模块不读它。
- **清单是先在库里过滤，不再逐条过谓词。** 判定的形状是「调用者 → 范围」，下推到 SQL（2026-11-28 随第 3 片改）。
- **空的 `PROJECTS_ROOT` 算配错、起不来。** 一个空的路径配置多半是从模板抄下来忘了填；按「没给」处理会把仓库悄悄放进数据目录。
- **启动时先建仓库根目录、再连库。** 目录都建不出来，就不必再去动数据目录；报错时点名是 `PROJECTS_ROOT` 配的（Node 只报路径上出问题的那一段）。
- **超时用 SIGKILL 结束子进程。** 挂住的 git 未必会自己收尾。
- **空的 git 全局配置文件放在操作系统的临时目录里**（`<临时目录>/nexus-git-*/gitconfig`），一个进程建一份、第一次跑命令时才建，几个执行器共用。进程退出不清：它只有名字，几个字节。不按执行器建：集成测试每装配一次应用就多一个目录，跑一遍套件会在临时目录里留下一百多个（2026-11-28 清点实弹）。
- **回滚时裸仓库删不掉，记一条警告。** 那就剩下了「有仓库没记录」（规格 P-06），不吞掉。Windows 上杀毒软件可能正开着新文件，删的时候稍等重试几次。
- **模块要记日志，但自己不依赖日志库。** 应用把日志器传进来，模块只认「一行一个对象、一句话」的最小形状。
- **删除的几处（2026-12-02 实现时定下，规格 P-39 到 P-47、设计 08）**：
  - **三句查询是必需的构造参数**（`deletionChecks`）：不给就是没法删——问不出来不能说「不挡」。发布模块在组合根里比工程模块后建，接线写成闭包；真到调用时它还没装好，那一句宁可抛错（500）也不回「没有」。
  - **409 的那句人话由 `reasons` 拼**（`deleteBlockedMessage`）：照表的次序逐种用「；」连，末尾一句「先处理这些再删」；`task_open` 的那句是「有队列任务还没收场」（设计 08 只写了四句，第五句是实现补的）。页面照 `details.reasons` 说，不靠拆句子。
  - **库拒绝引用约束时只认得出一种情形**：改完两处约束之后，删除这条路上还会被拒绝的只剩「在途的发布占着一条停用的绑定」，所以翻成 `release_in_flight`。约束再改，这里的翻译要跟着改（设计 08 第 5 步的提醒）。
  - **删仓库目录那一步做成构造参数 `erase`**，缺省 `eraseRepository`（先改名再删，`renameRepository` 单独导出只为验改名后的名字）；目录不在不算错。`remove` 的那几次文件系统级重试沿用（Windows 上杀毒软件开着新文件），这不属于裁决说的「不重试」。
  - **接口等改名和删除都落定才回 200**。删除那一步的耗时没有另量：仓库刚建成时对象多半已经打成包，几十毫秒的事；仓库很大、机器很慢时会超写接口的预算，超得多再把删除挪到回应之后（设计 08 第 7 步）。
  - **`visibleById`、三句计数都不进删除的事务**：检查和事务之间那一点窗口由库把关（上面那条翻译），会话那边没有约束可依，后果有界（设计 08「遗留」第一条）。
  - **真并发那一半没有自动化护栏**：两个删除同时到只成一个 200、删除撞上同短名新建——进程内的库把请求串行化了，和 A-10 同一条口径，等真 Postgres 那天再补。
- **Git 端点（2026-12-02，T-0074；规格 GA-01 到 GA-22 和设计 07 之外定下的几处）：**
  - **CGI 变量给了三个：`GIT_PROJECT_ROOT`、`PATH_INFO`、`PATH_TRANSLATED` 都给。** 设计写的是前两个加 `PATH_TRANSLATED` 二选一；开发机上只给 `GIT_PROJECT_ROOT` 不给 `PATH_INFO` 时 http-backend 直接报致命错，三个都给最稳。后缀一律正斜杠（反斜杠的它回「Request not supported」）。
  - **标准输出从头到尾有人读。** Windows 上管道一满，子进程写标准输出就卡住，也就不再读标准输入，请求体灌不进去，两头互相等（桩回显 6 块 64 KiB 就卡死）。所以读 CGI 头之前就开始读，头之后的输出一直读进一条流（`git-stream.ts` 的 `follow`），响应开始后再从那条流一块一块取。真的 http-backend 读完请求体才写正文，攒不到东西。
  - **中止时不拆请求体的流。** 拆它（`cancel`）会把连接直接销毁，平台要回的 413、500 一个字节都送不到（客户端报 ECONNABORTED）。剩下的字节不再读，留给 node-server 发完响应后的有界排空。
  - **平台自己回的失败回应不带 `Connection: close`**（设计写了带）。Node 的服务端一带上它，响应刚写完就销毁连接；请求体还剩没读的字节时 Windows 上这一关是复位不是关闭，客户端收不到 413（试了四回，四回都是 ECONNRESET）。不带，客户端收得到，排空之后连接照常。
  - **客户端中途断开回一个空的 499**（nginx 的惯例），日志里看得出不是平台的错。
  - **一条命令都没有的 `git-receive-pack` 请求不记推送事件。** git 推大包之前会先发一个只有 flush 的请求探路，receive-pack 读到 flush 正常退出；它不是推送。
  - **起进程是异步的、`exited` 认 `exit` 不认 `close`。** 隔离用的空配置文件第一次用时才建，请求路径上不许同步调用；孙进程握着管道时 `close` 永远不来。Windows 上 `taskkill /F` 结束的进程退出码是 1，不是 null，判断「是不是我们结束的」只看 `killed`。

## 实测

2026-11-27，开发机（Windows 11、8 核、Node 24.22.3、git 2.52），进程内的库，真的 git。集成测试连建 10 个工程，量从发请求到收到 201 的时间（毫秒）。机器平静时（CPU 占用一成多）的一轮：

| | 首个请求 | 最小 | 中位数 | p95 | 最大 |
|---|---|---|---|---|---|
| 其余 9 个 | 338（单列，不计入） | 265 | 303 | 323 | 323 |

同一台机器上另有别的测试在并行跑时（CPU 占满）量到过：首个 443，中位数 477，p95 640。首个请求含执行器头一回跑命令时建那个空的 git 配置文件的开销，所以单列。

2026-11-28 交付前又量了一轮，开跑前 CPU 占用两成、跑完四成（只在头尾各量了一次，中间没量）：首个 375，最小 346，中位数 401，p95 465。和上面平静那轮比，中位数多了约三成——两轮之间没有改过建仓的代码，差的是机器当时的状态。所以量级这样看：这台机器上中位数 300 到 400 毫秒，p95 320 到 470 毫秒，机器被占满时更高。

一次新建要起四回 git（init、add、commit、clone），时间基本都花在起进程上。写接口的预算是 p95 不超过 200 毫秒（任务书 §10.3）：平静时超了六成，机器忙时超了三倍。要压下去只有两条路：少起进程（比如不 clone，直接在裸仓库里提交），或者把建仓改成后台做、接口先回 202。两条都改契约或语义，留给决策记录。

第 3 片没有重测建仓的耗时：建仓路径没动，事务里多了「每组两三次小查询加一条事件」（七个人的单位，组是个位数）。

Git 端点是传输不是接口，不设 p95，照 ADR 0007 记例外：单次上界是时长上限加收进程的余量（缺省 600 秒加 5 秒）。数字留到发布前量（设计 07「验证」：`git-access.perf.test.ts`，机器空闲时单跑）；两个上限也没有量过，上线后拿 `projects.git.pushed` 和请求日志量一次再调缺省值（GA-19）。

## 不做什么

- 不建工作树、不放钩子、不放工程的配置文件、不占端口、不派脚手架任务：那是这家单位的样子（规格「明确不做的」）。
- 不提供归档（软删除）、回收站、批量删除、分页、搜索、改短名、上传图标、迁移仓库地址。删除 2026-12-02 起做了（规格 P-39 到 P-49），删的时候不替人结束会话、不废弃沙盒、不删服务器上已经发出去的发布目录、不删会话的记录和轨迹、不删发布历史（P-40、P-47）。
- 不建配额。Git 请求的两个上限（体积、时长）是全局的，不按工程、不按人（克隆与推送规格 GA-19、「未确定」）。
- 不做 SSH 传输、不做分支保护、不自己解析打包数据、不装钩子、不为直推默认分支和沙盒合入加协调（克隆与推送规格「明确不做的」、设计 07）。仓库从外面怎么克隆已定：HTTP 加访问令牌（GA-01）。
- 不清扫崩溃留下的、或者删除时没删掉的仓库目录：目录名取编号，它不占短名；要不要清扫没有定。
- 不管「谁能改」之外的组语义：组的建、改名、换成员、删在身份模块；把组接进「谁能改」不放宽（G-35 已定）。
- 不自己读环境变量、不自己起线程。配置由应用读。
