# nexus（重写版）

全新重写中的 nexus：前后端完全分离、契约驱动、面向智能体并行开发的 Web 平台内核。

| 项 | 内容 |
|---|---|
| 状态 | 2026-11-26 开工。骨架已能运行：`pnpm dev` 一条命令起全栈。清点分类做完了，等裁决 |
| 先读 | [`docs/charter.md`](docs/charter.md)（任务书）。人读 §0–§2、§8–§10、§12 |
| 给智能体 | [`AGENTS.md`](AGENTS.md)：命令、地图、铁律，一页 |
| 要你决定的事 | [`docs/parity/decisions.md`](docs/parity/decisions.md)：全是选择题，一行一题，不答按默认项走 |
| 旧系统的毛病 | [`docs/parity/backlog.md`](docs/parity/backlog.md)：旧仓不修，每条变成新版的验收项 |

## 跑起来

前提：Node 24.12 以上，pnpm 12。

```sh
pnpm install
pnpm dev
```

终端会打出两个地址：后端的健康探测和页面。端口从 4260 起自动找空闲的，不假设它们空着。Ctrl+C，两个进程一起停。

不开终端也想试：双击 `start.bat`（首次启动自动建管理员、灌一遍演示数据），怎么试见[《试用指引》](docs/试用指引.md)。

开发库是进程内的 Postgres（PGlite），第一次启动自动建表，数据落在 `apps/api/.data/`，不需要先装数据库。设了 `DATABASE_URL` 就连真库。

## 第一次用

库里一个人都没有的时候谁也登录不了。先建第一个管理员，再起服务：

```sh
cd apps/api
printf '%s\n' '<口令>' | node src/scripts/create-user.ts --username <用户名> --admin --password-stdin
```

Windows 的 PowerShell 里，把第二行换成 `'<口令>' | node src/scripts/create-user.ts --username <用户名> --admin --password-stdin`。

- 口令只从标准输入读第一行。不走命令行参数，是因为参数会留在 shell 的历史里；脚本也不写日志。
- 口令里有中文等非 ASCII 字符时要当心：Windows 自带的 PowerShell 5.1 往管道里送的是问号（2026-11-27 实测），账号会带着一个错的口令建成，登录时才发现。这种口令改用 PowerShell 7、Git Bash，或者 cmd 的 `echo <口令> | node …`。
- `--admin` 可选，不带建的是普通账号。用户名只能用字母、数字、下划线、连字符，不分大小写地查重。
- 开发库一次只能被一个进程打开，所以**服务在跑的时候先停掉再建号**。服务刚起、还没打出「数据库就绪」的那几秒也算占着：开库之前先在数据目录里落一把占位锁（`pgdata.lock`，2026-12-03 起），服务和建账号脚本都先拿它。不停的话脚本会拒绝，并说明是谁占着：哪台机器、哪个进程号、那个进程什么时候起的。
- 服务是被强行结束的（不是自己收尾退出），占位锁会留在盘上；下一次开库认得出那个进程已经不在，自己接管，不用手删。报出来的进程号其实已经是别的程序时，照报错里指名的那个文件删掉再试（等两分钟，没人续命的锁也会自己作废）。
- 建成时标准输出一行 `created <用户名>`。没建成时退出码不是 0，原因在标准错误，库里不会多出半行。
- 服务放在反向代理后面时，设 `PUBLIC_ORIGIN`（形如 `https://nexus.example.com`，不带路径）。写请求的 `Origin` 要和它对得上；不设就按请求自己的地址比，本机开发不用设。
- 口令最短长度是 `PASSWORD_MIN_LENGTH`，默认 8 个字符，建号和改密都查它。
- 工程的裸仓库放在 `PROJECTS_ROOT`，不设就是数据目录下的 `projects`。启动时目录不在会建出来；建不出来就起不来，原因写在标准错误里。
- 工程文档（工程文件页上传、新建的文件）放在 `PROJECT_DOCS_ROOT` 下，一个工程一个以编号命名的子目录，不设就是数据目录下的 `project-docs`。和仓库分开，文档不进版本库。启动时目录不在会建出来；建不出来就起不来；设成空的算配错。
- 数据工单（各工程往平台传文件、从平台取工程产出的文件，见下面「给各工程的接入说明」）的暂存盘放在 `DATA_JOBS_ROOT`，不设就是数据目录下的 `data-jobs`（2026-12-03 起）。启动时目录不在会建出来；留空或建不出来就起不来。暂存盘不是事实源——导入的文件工程读走就删，导出的成品自做成起留 24 小时（可以反复取），到点由平台自己清扫；换一块盘就配这一项，配了不看不设时的那个位置。
- 用 `git` 克隆、推送时单次请求的两个上限：`GIT_MAX_BODY_MIB` 是请求体的上限，默认 512；`GIT_TIMEOUT_SECONDS` 是时长上限，默认 600。推送的打包数据超过上限回 413，到时长上限回 5xx。数字是初值，量过之后再调（见下面「从自己电脑克隆与推送」）。
- 登记的服务器要连得上，平台得有部署钥匙：`DEPLOY_KEY_FILE` 是钥匙文件的位置，不设就是没有——登记、查看照常，「验证连接」只回一句「平台没有配部署钥匙」。设了就在启动时查文件在、读得到（Linux 等系统上权限只给运行平台的那一个用户，别人能读的钥匙 ssh 自己也会拒绝，不如启动时说清）；装了钥匙就要求 `PATH` 上找得到 `ssh`。**钥匙必须是不带口令的**：没有人回答 ssh 的提问。平台不读钥匙的内容，只把它交给 ssh；主机密钥记在数据目录下的 `ssh/known_hosts`。
- `SERVERS_EXECUTOR` 是连服务器用哪个执行器，默认 `ssh`。`fake` 是仓里的假执行器，对任何主机都演「连得上」，只给端到端和手工走查用：`NODE_ENV=production` 时设了它，服务起不来。
- **工程要可发布，得自己在仓库根写一份部署声明 `nexus.deploy.json`**（平台不往仓库放工程配置，这是工程写给发布的说明，随提交走）：`start` 是启动命令、`port` 是监听的端口，两样必有；`healthPath` 可省（缺省 `/api/health`）；`build` 可省；迁移三样 `migrations: { dir, list, apply }` 成组、可省。例：`{ "start": "node dist/main.js", "port": 8080, "build": "npm run build", "migrations": { "dir": "migrations", "list": "node dist/migrate.js --pending", "apply": "node dist/migrate.js up" } }`。平台从**要发的那个提交**里读它——一键回退到旧提交，就按旧提交的说明跑。`migrations.dir` 只给平台算预检里的「待执行的迁移」预告（和上一版比，这个目录下新增或改动的文件名）；真正待执行什么、怎么算执行过，由工程的 `list`、`apply` 自己管，平台不替工程记。除这几个键之外多一个键算不合形，发布会被拦（422）。
- **服务器上跑的是用户级的 systemd 服务，零提权**：服务归连接档案里的那个账号，平台不注入任何环境变量。那个账号要有常驻会话服务才起得来——在服务器上以 root 执行 `loginctl enable-linger <账号>`。没有它，发布的「重启」那一步会失败并照实说这一句，线上没动。每个工程在应用根目录（服务器的连接设置里配，比如 `/srv/apps`）下有一个目录：`releases/<发布编号>` 一版一个，`current` 是指过去的符号链接；切换就是一次改名，任何时刻它指的都是一个完整的发布目录。平台只留最近两个发布目录。
- **自动发布不装钩子、没有接口**：某条绑定的自动发布开关打开后，合入成功那一刻和每 60 秒一轮的探测顺带看「待发布」，要发就走和人点「发布」同一条路。同一个提交在同一条绑定上至多自动发一次：发失败了等人点，或者等下一次合入；因部署声明缺失或不合形被拦的，发一条 `deploy.auto.blocked` 之后这个提交不再看。一键回退成功会顺手关掉这条绑定的自动发布（不关的话，默认分支上更新的那个提交立刻又被发回去）。

## 从自己电脑克隆与推送

用自己的 `git` 走 HTTP，凭据是**访问令牌**（不是登录口令，也不是浏览器的会话）：

1. 建一枚令牌：登录后点右上角账号菜单里的「访问令牌」（页面 `/access-tokens`，2026-12-03 T-0075 起），新建一枚、起个名字。**原文只显示这一次**，当场复制存好；丢了就在同一页「吊销」（点两下），再建一枚。不走页面走接口也一样：`POST /api/v1/access-tokens`，请求体 `{ "name": "笔记本" }`，回应里的 `secret` 是原文；吊销是 `DELETE /api/v1/access-tokens/{编号}`。
2. 克隆地址是 `<站点地址>/git/<短名>.git`，工程详情页的「克隆」块里写好了，复制即可。`git` 问用户名和口令时，用户名随便填，口令填令牌原文；存凭据的办法照旧（`credential.helper`）。
3. 看得见这个工程的人就能拉也能推，读和写不分开；看不见的克隆和推送都按不存在回。不做分支保护：直推默认分支、建分支、删分支、强推都不被平台拒绝。
4. 令牌只对 `/git/` 有效，拿它调别的接口是 401。账号被停用、管理员重置口令，令牌全部作废；本人改密不作废。

```sh
git clone http://<站点地址>/git/<短名>.git
# 不进交互的话，令牌放在请求头里也一样
git -c http.extraHeader="Authorization: Bearer <令牌原文>" clone http://<站点地址>/git/<短名>.git
```

放在反向代理后面时，`/git/` 这一段要关掉请求缓冲和响应缓冲、放行 `Authorization` 头，超时和体积不小于上面两个上限——模板见 `infra/nginx/edge.conf.example` 的 `location /git/`。

## 给各工程的接入说明

工程要往平台传文件（**导入**：平台收下文件，排队，再让工程来读）、要从平台取工程产出的文件（**导出**：平台让工程把成品写出来，人来取），走下面这一组接口。这一节的地址、短名、路径全是占位符（`<站点地址>`、`<工程短名>`），换成自己的。接入前先把下面三件部署前提和工程页面、运维的人对一遍。

### 三件部署前提

1. **工程的页面从平台来源下的一个子路径出**（例：`https://<站点地址>/apps/<工程短名>/`）。边缘模板里给每个工程抄一段 `location /<工程子路径>/`，样段在 `infra/nginx/edge.conf.example`。
2. **这个来源下根上的 `/api/` 是平台的。** 工程网页调平台用的 `/api/datajobs…` 写成绝对路径，落在那一段，带上的是平台的登录 cookie（和打开平台页面用的是同一张票）。工程自己的后端接口挂在它自己的子路径下，不能也用根上的 `/api/`。
3. **工程的数据接口端口只在它那台服务器的回环地址上听**（或者对外封死）。平台调工程时带的两个请求头（见下面「平台调工程」）只有同机的反向代理和平台到得了，外面冒充不了。

### 工程调平台：九条接口

都带平台的登录 cookie（`Authorization` 头不认）；写的操作还要过来源校验——所以工程必须挂在平台的同一来源下（前提 1、2）。权限按「这个账号看不看得见这个工程」判：看不见的回 403，没登记的工程短名回 404。

| 接口 | 请求 | 成功时 |
|---|---|---|
| `POST /api/datajobs?app=<工程短名>&filename=<文件名>` | 请求体是文件的原始字节（不是表单） | 200 `{ "ok": true, "job": <工单号>, "size": <字节数> }` |
| `GET /api/datajobs?app=<工程短名>&limit=<条数>` | 两个参数都可省，`limit` 缺省 100 | 200 `{ "jobs": [ … ] }`，新的在前 |
| `POST /api/datajobs/export?app=<工程短名>&filename=<文件名>` | 请求体可以没有；有就是一个 JSON 对象（业务参数，至多 16 KiB；里面的 `out_path`、`filename` 由平台定，带了会被剥掉） | 200 `{ "ok": true, "job": <工单号> }` |
| `GET /api/datajobs/<工单号>/download` | 可以带 `Range` | 200 或 206，文件的字节流 |
| `POST /api/datajobs/chunk/begin?app=<工程短名>&filename=<文件名>&size=<总字节数>` | `size` 可省或是 0（收口时不核） | 200 `{ "ok": true, "sid": "<会话编号>", "offset": 0 }` |
| `GET /api/datajobs/chunk?sid=<会话编号>` | 无 | 200 `{ "ok": true, "size": <已收字节数> }` |
| `POST /api/datajobs/chunk?sid=<会话编号>&offset=<这一片的起点>` | 请求体是这一片的原始字节 | 200 `{ "ok": true, "size": <累计字节数> }` |
| `POST /api/datajobs/chunk/finish?sid=<会话编号>&size=<总字节数>` | `size` 可省（用开会话时申报的） | 200 `{ "ok": true, "job": <工单号>, "size": <字节数> }` |
| `POST /api/datajobs/chunk/abort?sid=<会话编号>` | 无 | 200 `{ "ok": true }` |

清单条目十个键：`id`（工单号，整数）、`ts`、`app`（工程短名）、`filename`、`kind`（`ingest`、`export`）、`size`、`status`（`queued`、`running`、`done`、`failed`、`canceled`）、`progress`（`{ "phase", "done", "total" }`）、`error`、`note`（人话，没有就是空串）。

**`ts` 是平台所在那台机器的本地时间**（`YYYY-MM-DD HH:MM:SS`，不带时区）。要算时间差请拿它和平台自己的钟比，别拿浏览器的时区去解。

**一片多大**：平台对一片的上限缺省 1 MiB；建议客户端一片不超过 768 KB。

**状态码**（客户端按它分支）：

| 状态码 | 什么时候 | 客户端做什么 |
|---|---|---|
| 400 | 收件中断（申报的长度和收到的不一样）；追加时流中断；收口时尺寸不符、会话里没有数据，或者这个文件名在平台的暂存盘上存不下；取件时这条还没有成品 | 重新上传 / 回探后续传补齐 / 等工单完成再取；文件名存不下时放弃会话、换个短一点的名字重新上传 |
| 401 | 没带平台的登录 cookie，或者 cookie 过期了 | 重新登录平台 |
| 403 | 这个账号看不看得见这个工程（看下面「403 先看体里的码」） | 没有权限，不要重试 |
| 404 | 工程短名没登记；会话不存在、已收口、已清扫；取件时工单号不存在，或者导出已完成满 24 小时——过了取走窗，记录和成品在同一轮清扫里一起清掉 | 重开会话 / 核对短名 / 重新导出 |
| 409 | 追加时盘上字节数和 `offset` 不等 | 回探（`GET /api/datajobs/chunk?sid=…`）后从那个数续传 |
| 410 | 取件时记录还在、成品文件已经不在了（少见：暂存盘上的文件被别的办法清掉了） | 重新导出 |
| 413 | 一片超过了上限 | 把片切小 |
| 416 | 取件的 `Range` 越界 | 重新取整个文件 |

**取走窗是 24 小时**：导出完成后 24 小时内可以反复取；过了这个窗口再取，回的是 404（不是 410）——记录和成品一起没了。客户端想在过期后自动重新导出，按 404 和 410 两种都处理。

**文件名**：平台只用文件名的最后一段，去掉首尾空白，不含控制字符；超过 255 个 UTF-8 字节的会截短（一个汉字算 3 字节、一个表情算 4 字节），收件回应里的清单条目里看到的是截短以后的名字。叫 `.nexus` 的文件名会被换成 `upload.bin`，它在 Windows 上的短名 `NEXUS~1` 这一族也一样（见下面）。

**403 先看体里的码**：平台的失败体一律是 `{ "error": { "code": "…", "message": "…", "requestId": "…" } }`。`code` 是 `auth_forbidden` 的是平台说「这个账号看不看得见这个工程」——不要当成网关的节流去退避重试；别的网关的 403 没有 `error.code`，那才按网关的规矩长退避（65 秒、130 秒、260 秒，封顶 300 秒）后重试。

### 平台调工程：两个接口

工程在它的服务器上开两个接口，**只认两个请求头** `X-Nexus-User: nexus-queue`、`X-Nexus-Role: admin`，值对上才做，不带或带错回 401。平台从工程所在那台服务器的回环地址调它：

| 方向 | 请求 | 工程做什么 |
|---|---|---|
| 导入 | `POST /api/ingest`，`Content-Type: application/json`，请求体 `{ "staged_path": "<交接路径>", "filename": "<文件名>" }` | 从 `staged_path` 读文件（平台已经把文件放在那台服务器的这个路径上），不收字节；做完回 200 |
| 导出 | `POST /api/export`，同上两个请求头，请求体 `{ "out_path": "<交接路径>", "filename": "<文件名>", …业务参数 }` | 把成品写到 `out_path`（路径原样用，不加前缀；这个目录平台已经建好），做完回 200 |

两边交接靠「同一个路径，两边都读写得到」：平台把文件放进工程所在服务器的 `<应用根目录>/<工程编号>/data-jobs/<工单编号>/`，交给工程的是那台机器上的路径。这个目录里还有一个平台自己的子目录 `.nexus/`（放平台发给工程的请求体文件），工程只管 `staged_path` 和 `out_path` 指着的文件，不要动它、也不要往里写；上传的文件名不会被叫成 `.nexus`，也不会是它在 Windows 上的短名 `NEXUS~1`（都会被换成 `upload.bin`），所以不会撞。导出时 `out_path` 所在的目录平台已经建好，工程不用自己建。平台只读工程回应的正文前 4 KiB，成功与否只看状态码：200 算成，404 算工程没接这个接口，别的状态码、连不上、30 分钟没回应都算这次没成（原因一句人话写在工单的 `error` 里，工程的原文只在平台日志里）。

**浏览器送来的 `X-Nexus-User`、`X-Nexus-Role` 一律不可信**：边缘模板把工程那一段里外面带来的这两个头盖成空；工程要知道当前登录的是谁，由部署件在工程那一段里填自己的取值。

### 接入检查清单

- [ ] 工程页面能从平台来源下的子路径打开，接口请求用绝对路径 `/api/datajobs…`，登录 cookie 带得上。
- [ ] 整包上传一次小文件：收齐回 200，清单里出现一条 `kind: ingest` 的工单，几秒后变 `done`。
- [ ] 分片走一遍：开会话 → 追加两片 → 探测的字节数等于两片之和 → 收口 → 工单出现。
- [ ] 请求一次导出：工程往 `out_path` 写出文件，工单变 `done` 后 `download` 取得到；带 `Range` 取一段回 206。
- [ ] 换一个看不见这个工程的账号调：403，失败体里 `error.code` 是 `auth_forbidden`。
- [ ] 从别的机器直接打工程的数据接口端口：打不通（前提 3）。

## 放到服务器上

试用启动器（`pnpm dev`、`start.bat`）是给人试的；给团队用是另一种形态，后端代码一行不改（2026-12-02 T-0070）：

```
浏览器 ──https──▶ 边缘 nginx（另一台 Linux 机器，TLS 在这里终结）
                   ├─ /        出页面的静态文件（apps/web/dist，构建好拷过去）
                   └─ /api/    反代到 127.0.0.1:<隧道落点端口> ──反向隧道（ssh -R）──▶ Windows 服务器上的后端（127.0.0.1:<端口>）
```

Windows 服务器上要有：Node 24 LTS（机器级，`C:\Program Files\nodejs\node.exe`）、pnpm 12、Git for Windows；OpenSSH 客户端系统自带。平台以一个**非管理员的普通账户**运行（下称服务账户）；装软件、装依赖、注册任务计划走管理员渠道，服务账户只负责运行。目录约定（下称 home，默认 `C:\nexus2`）：

| 路径 | 放什么 |
|---|---|
| `home\app\` | 代码检出（本仓的 main） |
| `home\server.json` | 这台服务器的配置（**不入仓**） |
| `home\data\` | 后端的数据目录（`DATA_DIR`） |
| `home\projects\` | 工程裸仓库的根（`PROJECTS_ROOT`） |
| `home\data\data-jobs\` | 数据工单的暂存盘（不设 `DATA_JOBS_ROOT` 时在数据目录下；要换盘就从服务账户的环境变量设它） |
| `home\logs\` | 日志：`api.log`（后端）、`serve.log`、`tunnel.log` |
| `home\tunnel\` | 隧道用的钥匙 `id_ed25519` 和 `known_hosts` |
| `home\secrets\` | 部署钥匙（可省）；服务账户的口令文件（`--logon password` 时） |
| `home\tasks\` | 生成的任务计划 XML |

下面的命令是给 cmd 的（管理员那几步要「以管理员身份运行」的终端）；尖括号的都是占位符，真实的地址、账号、口令不进仓。标了**未实测**的地方是照文档和系统的权限模型写的，真机上照着做、报错了先回到那一步。

### 1. 摆目录，给服务账户权限（管理员）

```bat
mkdir C:\nexus2
git clone <仓库地址> C:\nexus2\app
icacls C:\nexus2 /grant "<服务账户>:(OI)(CI)M" /T
```

服务进程以服务账户的身份读写自己的数据目录，不借管理员写盘（任务书实弹条款 7）。管理员在 `C:\` 下建的目录，普通账户默认未必写得进去，所以把 home 整棵树的修改权明确给服务账户。**未实测**：以服务账户跑到哪一步报「拒绝访问」，先回到这一条。

### 2. 装依赖（第一次用管理员；任务计划装好之后服务账户自己装）

第一次，代码刚检出、任务计划还没装（管理员）：

```bat
cd C:\nexus2\app
pnpm install --frozen-lockfile
```

任务计划装好之后，装依赖走任务计划的会话（谁跑都行，见第 7 步的 `deps`）：

```bat
node tools\server-tasks.ts deps --home C:\nexus2
```

为什么不直接 `pnpm install`：pnpm 用目录联接组织依赖，而这台 Windows 上，**SSH 登录的会话里**普通账户读不了自己建的联接（错误 448「不受信任的挂载点」），装到一半就倒；**任务计划那种登录的会话里**同一个账户读得了，管理员账户在哪种会话里都读得了（2026-12-02 真机实测）。不改 `pnpm-workspace.yaml`。

### 3. 写 server.json

`C:\nexus2\server.json`，相对路径按这个文件所在的目录算。只有 `tunnel` 可省（这一台不对外就不写）：

```json
{
  "port": 4260,
  "publicOrigin": "https://<域名>",
  "dataDir": "data",
  "projectsRoot": "projects",
  "logDir": "logs",
  "tunnel": {
    "user": "<服务账号>",
    "host": "<公网门地址>",
    "port": 22,
    "remotePort": 18210,
    "keyFile": "tunnel/id_ed25519",
    "knownHostsFile": "tunnel/known_hosts",
    "forwards": [
      { "listenPort": 12022, "targetHost": "<内网机器>", "targetPort": 22 }
    ]
  }
}
```

| 键 | 必填 | 给后端的 | 说明 |
|---|---|---|---|
| `port` | 是 | `PORT` | 后端只听 `127.0.0.1` 的这个端口，**不回落**到别的端口（隧道和边缘都指死了它；被占了就起失败，等它空出来） |
| `publicOrigin` | 是 | `PUBLIC_ORIGIN` | 浏览器打开的地址，协议加主机（有端口带端口），不带路径 |
| `dataDir` | 是 | `DATA_DIR` | |
| `projectsRoot` | 是 | `PROJECTS_ROOT` | |
| `logDir` | 是 | — | 三个日志文件都放这里 |
| `deployKeyFile` | 可省 | `DEPLOY_KEY_FILE` | 不给就是平台没有部署钥匙（见上面「第一次用」） |
| `databaseUrl` | 可省 | `DATABASE_URL` | 不给用进程内的库。带着库的口令，所以这个文件不入仓 |
| `assistants` | 可省 | `ASSISTANTS` | **首启的种子**（2026-12-02）：数组，每一项的形状见[《试用指引》](docs/试用指引.md)的「换成真的助手」。助手表是空的才灌一次，其中不合格的条目跳过并记一行警告，不挡启动；之后助手在设置页管理、库是唯一来路，这里不再被读。不给就是空清单 |
| `tunnel` | 可省 | — | 六项都要：`user`、`host`、`port`、`remotePort`、`keyFile`、`knownHostsFile`；`forwards` 可省（见下面「经边缘连到另一台内网机器」） |

多一个不认识的键就不起（拼错的 `tunel` 不会悄悄变成「不建隧道」）。校验不过时起不来，标准错误里逐项说清哪里不对，不回显值。后端其余的环境变量（`PASSWORD_MIN_LENGTH`、两项配额、Git 的两个上限 `GIT_MAX_BODY_MIB` 和 `GIT_TIMEOUT_SECONDS`）从服务账户的环境继承。

**安检问模型层**（2026-12-03 起）：`INSPECTION_MODEL_CREDENTIAL` 是平台事后问模型层用的凭据，同样只放进运行平台那个服务账户的环境变量里（做法见下面「助手」一段），`server.json` 不加键；只剩空白的当没配。没配时状态里「配没配」是否，探活不跑、消息也不问模型层，闸和规则层照常工作。模型层的地址、超时、阈值由管理员经安检的配置接口改（设置页的那一栏随后上线），库里只存这几样；凭据的值只在平台进程的内存里，不进库、不进接口、不进事件和日志。平台连模型层不走任何代理设置。

**助手**（2026-12-02 起）：`assistants` 只是第一次启动的种子——助手表空着才灌一次，之后管理员在设置页增改助手，库是唯一来路，这里不再被读。**平台的库里不存任何密钥**：助手要的凭据（比如模型的钥匙）放进运行平台那个服务账号自己的环境变量里，设置页只填环境变量的**名字**（「按名字透传」），拉起时从平台进程自己的环境里取值交给助手；固定值那一栏里出现凭据样式的值会被拒。管理员把助手全删了再重启，种子那一份会回来——要它不回来就把 `assistants` 也去掉。第一种真助手 **Claude Code** 已经接进来（2026-12-02）：服务器上装好 `claude` 命令、把模型网关的两个变量（`ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN`）放进服务账号的环境里，再到设置页登记一条「Claude Code」、可执行文件填 `claude`、按名字透传填这两个名字就能用；说会话只给它只读的三件工具，沙盒会话放开写。Windows 上它经 `cmd.exe` 和 npm 的 `.cmd` 垫片拉起，Linux 上直接拉起。给服务账户设环境变量（**未实测**，照系统的权限模型写）：管理员设成机器级的环境变量（系统属性 → 环境变量 → 「系统变量」，或 `setx /M <名字> "<值>"`），再把后端 `stop` 一次、`start` 一次（第 7 步），新起的后端进程才带着它。

#### 经边缘连到另一台内网机器（`tunnel.forwards`）

平台的服务器登记只认「账号、主机、端口」。有一台内网机器从这台 Windows 上直接连不到、只能经边缘的回环端口到达时，在 `tunnel` 段里加一个 `forwards` 清单：每一条在本机的 `127.0.0.1:<listenPort>` 上开一个口，经边缘转到 `targetHost:targetPort`（边缘那一头看过去的地址）。然后把平台上那台机器的服务器登记指向 `127.0.0.1` 和这个 `listenPort`，就连过去了（2026-12-02 立卡时整条链路真机验证过：本机转发 → 边缘回环端口 → 那台机器的 sshd）。

```json
"forwards": [
  { "listenPort": 12022, "targetHost": "<内网机器在边缘上的回环地址或主机名>", "targetPort": 22 },
  { "listenPort": 13080, "targetHost": "<另一台>", "targetPort": 8080 }
]
```

- 每项三样都要：`listenPort` 是本机监听的端口（1–65535，清单里不能重复——同一个端口只能有一个人听）；`targetHost` 是边缘那一头看过去的主机名或地址，**不能带空白和冒号**（ssh 的 `-L` 参数靠冒号分段）；`targetPort` 是目标的端口。哪一项不对，起不来时点名「`tunnel.forwards` 第几项」哪里不对。
- 只监听本机回环地址，这台 Windows 上的别的机器连不进来；账号、主机、端口、钥匙、指纹文件和反向隧道用同一份，`StrictHostKeyChecking=yes` 那一套也一字不差。
- 每条转发自己一个常驻的 `ssh`，自己的退避重连（和反向隧道一样 5 秒起翻倍、60 秒封顶、跑满 30 秒复位）；一条断了不影响反向隧道和别的转发。`tunnel.log` 里每行前面带「转发 `<listenPort>`：」的就是它的话。
- 不写 `forwards` 就没有本地转发，行为和以前一字不差；写了空数组 `[]` 也一样（一条都不开）。
- **边缘那边要允许这个方向的转发**（2026-12-02 真机实测可用：那一行加了 `permitopen` 之后，本地转发照常建立、别的目标连不出去）：`<服务账号>` 的 `authorized_keys` 要是限制了转发（第 8 步那一行 `restrict,port-forwarding,permitlisten=…`），本地转发还要再加 `permitopen="<targetHost>:<targetPort>"`——每条转发一个，几条就写几个，主机和端口要和 `forwards` 里写的**一字不差**。没加的话 ssh 会连上但转发建不起来：`ExitOnForwardFailure=yes` 让它退出、按退避重连，`tunnel.log` 里那一条转发反复出现「ssh 退出」。要确认是不是这里被拒：拿 `--print` 打出来的那一行，去掉开头的 `-N`、在 `ssh` 后面加 `-v`，手动跑一次，调试输出里会写是哪一条转发没获准。

### 4. 隧道的钥匙和指纹

- `home\tunnel\id_ed25519`：私钥，**不带口令**（没有人回答 ssh 的提问）。公钥放进边缘上 `<服务账号>` 的 `authorized_keys`。
- `home\tunnel\known_hosts`：边缘的主机指纹。取法：`ssh-keyscan -p <端口> <公网门地址> >> C:\nexus2\tunnel\known_hosts`，再 `ssh-keygen -lf C:\nexus2\tunnel\known_hosts` 打出指纹，和边缘上 `/etc/ssh/ssh_host_ed25519_key.pub` 的指纹（同一条 `ssh-keygen -lf` 命令）**当面核对**。隧道开着 `StrictHostKeyChecking=yes`：指纹不在文件里就拒绝连，不「第一次连上就信」。
- 私钥只许服务账户读（管理员终端）。OpenSSH 见到别人也能读的私钥会拒用（`UNPROTECTED PRIVATE KEY FILE`），部署钥匙同理：

  ```bat
  icacls C:\nexus2\tunnel C:\nexus2\secrets /inheritance:r /grant:r "<服务账户>:(OI)(CI)F" "SYSTEM:(OI)(CI)F" "Administrators:(OI)(CI)F" /T
  ```

  没有 `secrets` 目录就把那一段去掉。

  **未实测**：隧道日志或 api.log 里出现上面那句，回到这一条。

### 5. 建第一个管理员（服务停着的时候）

```bat
cd C:\nexus2\app\apps\api
set "DATA_DIR=C:\nexus2\data"
echo <口令>| node src\scripts\create-user.ts --username <用户名> --admin --password-stdin
```

`DATA_DIR` 要和 `server.json` 的 `dataDir` 是同一个地方；连真库的（`databaseUrl`）再 `set "DATABASE_URL=…"`。建号的规矩见上面「第一次用」。任务计划装好后服务是常驻的，库被它占着时建不了号：要建号先 `stop`。

### 6. 装任务计划（管理员）

先给服务账户「作为批处理作业登录」的权利。任务以它的身份、没人登录时运行靠的就是这一条，没有它带口令的任务也登不上（2026-12-02 真机实测）。家庭版没有「本地安全策略」那张管理单元，用 secedit：

```bat
secedit /export /cfg C:\nexus2\tasks\secpol.cfg
powershell -NoProfile -Command "(New-Object System.Security.Principal.NTAccount('<服务账户>')).Translate([System.Security.Principal.SecurityIdentifier]).Value"
```

第二条打出服务账户的 SID（`S-1-5-21-…`）。用记事本打开 `secpol.cfg`（它是 UTF-16，别改了编码），在 `[Privilege Rights]` 下找到 `SeBatchLogonRight = *S-1-5-32-544,…` 这一行，在行尾追加 `,*<刚才的SID>`，保存后导回去：

```bat
secedit /configure /db C:\nexus2\tasks\secedit.sdb /cfg C:\nexus2\tasks\secpol.cfg /areas USER_RIGHTS
```

（2026-12-02 真机实测用的就是这一条：数据库给一个新的空文件路径，系统按整份文件重设这一块权利。它会回一句「完成，但有错误」——只要报的错是认不出某个系统自带的名字，就无碍，权利已经进去了；不放心就再导出一次，看服务账户在不在 `SeBatchLogonRight` 那一行。）

然后放服务账户的口令文件，再注册。登录方式两种：缺省 `s4u`（不存口令）和 `password`（存口令）。**这台 Windows 上普通账户的 s4u 注册一律被拒，用 `password`**（2026-12-02 真机实测，别的版本上 s4u 可能行；被拒时工具会提示）。

```bat
mkdir C:\nexus2\secrets
:: 把服务账户的口令写进 C:\nexus2\secrets\<服务账户>.password，只有这一行；记事本存成 UTF-8
icacls C:\nexus2\secrets /inheritance:r /grant:r "<服务账户>:(OI)(CI)F" "SYSTEM:(OI)(CI)F" "Administrators:(OI)(CI)F" /T
cd C:\nexus2\app
node tools\server-tasks.ts install --home C:\nexus2 --user <服务账户> --logon password
```

口令文件的第一行就是服务账户的口令（`--user` 写 `WIN\acct` 还是 `acct` 都读 `secrets\acct.password`）。工具读它的第一行，经标准输入交给任务计划的接口登记：口令不进命令行参数、日志和输出；口令文件本身只许服务账户和管理员读。第 4 步已经收紧过 `secrets` 的话，中间那条 `icacls` 不用再做。

填好的三个文件在 `C:\nexus2\tasks\`，注册成三条任务：两条常驻的 `nexus2-api`（`node tools\serve.ts --home C:\nexus2`）、`nexus2-tunnel`（`tunnel.ts`），加一条按需的 `nexus2-install`（装依赖，`deps` 叫它才跑，没有触发器、30 分钟上限）。任务用运行 install 的这一个 node，所以要在代码检出里跑。模板在 `infra/windows/`，两条常驻任务每一项的值和为什么：

| 设置 | 值 | 为什么 |
|---|---|---|
| 触发器 | 系统启动时，延迟 30 秒 | 开机没人登录也起；等网络和服务起来 |
| 以谁运行 | 服务账户；登录类型 `Password`（存口令，`--logon password`）或缺省的 `S4U`（不存口令） | 没人登录也起。以口令类型运行的任务，出站的网络照常可用，隧道任务靠这一点（2026-12-02 真机实测） |
| 权限 | 最小权限 | 不提权 |
| 运行时长 | 不限 | 常驻；缺省 72 小时会被掐断 |
| 并行 | 已经在跑就不再起第二份 | `start` 两次不会有两个后端 |
| 失败后 | 每 1 分钟重启，最多 3 次 | 守护脚本自己倒了才轮到它；后端、ssh 倒了由守护脚本按退避拉回 |
| 电池 | 用电池照起、切到电池不停 | 缺省是「用电池不起、切到电池就停」，服务器不该这样 |

**开机自启在真机上验过一次（2026-12-03 00:18，Windows 更新把服务器重启了）**：`nexus2-api` 在开机 43 秒后自己起来了；`nexus2-tunnel`——两条任务计划除启动命令外一字不差——却没有被拉起（任务计划的运行日志普通账户读不到，为什么跳过它查不出），站点的接口 502 了约 40 分钟，直到有人上去手动 `start`。所以从那以后**隧道不再指望那一条任务计划**：后端的守护进程 `serve.ts` 顺手盯着隧道——server.json 有 `tunnel` 段时每 30 秒探一次锁，没人持有就把 `tunnel.ts` 拉起来、等它退出再看；`tunnel.ts` 自己带单实例锁（同一个目录同一时间只跑一个，谁先拿到锁谁跑，另一个立刻以退出码 3 退出），所以任务计划里那一条留着当兜底也不冲突。`status` 探的是同一把锁，报「隧道：在跑」或「隧道：没在跑」。手动 `start`、存口令的登记、停止后不残留，都在真机上过了（2026-12-02）。

### 7. 启停、看状态、看日志

服务账户自己就能跑（SSH 登进去就行，2026-12-02 真机实测）；只有 `stop` 后半段的残留核对要管理员，下面说：

```bat
cd C:\nexus2\app
node tools\server-tasks.ts start  --home C:\nexus2
node tools\server-tasks.ts status --home C:\nexus2
node tools\server-tasks.ts stop   --home C:\nexus2
node tools\server-tasks.ts deps   --home C:\nexus2
```

- `status` 列两条常驻任务的状态和上一次的结果，再探 `http://127.0.0.1:<端口>/api/v1/system/health`；有任务不在或后端不通，退出码不是 0。查状态走任务计划自己的接口，普通账户也查得到（系统的 `Get-ScheduledTask` 要连本机的 CIM 服务，普通账户连不上，会把任务念成「没有安装」——2026-12-02 真机实弹）。
- `deps` 叫 `nexus2-install` 以服务账户的身份跑一遍 `pnpm install --frozen-lockfile`，等它跑完，打出 `logs\install.log` 的末尾；它的退出码就是 pnpm 的。任务叫了却一直不动（连查三次都没开始）就停下来说原因——多半是服务账户改过口令、任务计划里存的还是旧的，要重新 `install`。
- `stop` 是硬停（等同于一次断电）：先叫任务计划结束，等几秒，还剩着后端或 ssh 的进程就按进程树结束。后端启动时会对账，在跑的会话标成「平台重启时停的」。后半段要管理员：它靠查别的进程的命令行找残留，普通账户在这台机器上查不了（2026-12-02 真机实测）；不是管理员时它只做「结束任务」，并明说没有核对残留。
- 看日志（PowerShell）：`Get-Content C:\nexus2\logs\api.log -Wait -Tail 50`。`api.log` 一行一条 JSON；`serve.log` 记每次起后端、每次退出和几秒后再拉；`tunnel.log` 是 ssh 自己的话。`api.log` 过 50MB，在下一次起后端时转成 `api.log.1`（留到 `.3`）。
- 后端自己退了，`serve.ts` 5 秒后拉回，间隔翻倍到 60 秒封顶，跑满 30 秒复位；隧道断了同理。
- 隧道由谁拉起来的都行：`serve.ts` 每 30 秒探一次隧道的单实例锁，没人持有就拉 `tunnel.ts`（它自己退了才按上面那套退避再拉；锁被别的进程占着——比如任务计划那一条先起来了——就只记一行「这里不拉，它退了下一拍再接」，不刷日志）。`tunnel.ts` 的标准错误进 `serve.log`，它自己的话在 `tunnel.log`。
- 手跑看一眼：`node tools\serve.ts --home C:\nexus2`，Ctrl+C 连后端一起停；加 `--print-env` 只打环境变量的名字（带 `*` 的是 server.json 设的）。`node tools\tunnel.ts --home C:\nexus2 --print` 打出将要执行的 ssh 命令（反向隧道一条，`forwards` 里每个本地转发各一条），什么都不连。

### 8. 边缘 nginx

`infra/nginx/edge.conf.example` 换掉尖括号的占位符，放到边缘的 `conf.d` 下，`nginx -t` 过了再 `systemctl reload nginx`。每一行为什么在，注释里写着。边缘上还有两件事：

- `<服务账号>` 的 `authorized_keys` 放上隧道公钥。只许它做这一条转发的话，行首加 `restrict,port-forwarding,permitlisten="127.0.0.1:<隧道落点端口>"`（2026-12-02 真机实测：带着这一串，隧道照常建起来）。`server.json` 里还写了 `forwards`（本地转发）的话，这一行还得再放行，见第 3 步的「经边缘连到另一台内网机器」。
- 隧道只绑在边缘的回环上（`-R 127.0.0.1:…`），sshd 不用为它改 `GatewayPorts`。

### 9. 发页面

在有代码检出的机器上（服务器本身就行）：

```bat
cd C:\nexus2\app
pnpm --filter @nexus/web build
scp -r apps\web\dist <用户>@<公网门地址>:<页面静态目录的上一级>
```

拷过去的是 `dist` 这个目录，边缘上 `root` 指到它。页面按同源调 `/api/`，构建不需要任何地址配置。`scp` 是逐个文件覆盖、不删旧的：传的几秒里新旧混着，旧标签页引用的旧资源也还在，不会 404。

### 10. 更新后端

这一串服务账户自己就能做完（第 2 步说了为什么装依赖要经任务计划）：

```bat
cd C:\nexus2\app
git pull
node tools\server-tasks.ts deps --home C:\nexus2
node tools\server-tasks.ts stop --home C:\nexus2
node tools\server-tasks.ts start --home C:\nexus2
```

拉了代码就再装一次依赖：锁文件没变它什么都不做，变了就装上新的。数据库的迁移在后端启动时自动跑，不用另外操作。**要用管理员的只剩两件**：第一次 `install`，和服务账户改过口令之后重新 `install`（任务计划里存的口令要跟着换）。

## 检查

```sh
pnpm verify      # 提交前跑：格式、lint、依赖方向、类型、单元测试、集成测试、契约一致性、迁移可重放
pnpm gate:l3     # 发布前跑：在真浏览器里走一遍
pnpm gate:perf   # 要记数字时跑：量测不当验收，数字抄进模块卡；等机器空闲再跑
```

| 级别 | 管什么 | 预算 | 冷缓存实测（2026-11-26） |
|---|---|---|---|
| L0 | 格式、lint、依赖方向、编译器版本、请求路径零同步、任务范围 | 10 秒内 | 2 秒 |
| L1 | 类型检查、单元测试 | 40 秒内 | 7.6 秒（装完依赖后的第一次约 15 秒）；2026-11-29 三个业务模块的单元长到三百多条后无缓存约 24 秒；同日第 4 片后类型检查 13 秒、单元 25 秒（预算分别校准到 20 秒、30 秒） |
| L2 | 集成测试、契约一致性、迁移可重放 | 7 分钟内 | 10 到 18 秒；2026-11-27 身份模块接入后约 45 秒，多出来的几乎全是建账号脚本的集成测试在起真进程；同日工程模块接入后又多了七份起真 git 的集成测试，机器平静时它们单独跑约 25 秒；2026-11-29 人员与用户组接入后 167 条约 119 秒；同日第 4 片（起真 git 与假助手进程）后 237 条约 208–250 秒，预算校准到 300 秒；同日第 5 片（队列）后 324 条静机约 336–341 秒，超了预算；T-0039 把两个量测文件挪去 `pnpm gate:perf`、建账号两个文件的用例改并跑，321 条静机约 316–326 秒，预算按实测校准到 420 秒（2026-11-30）；持续集成那台机器更快，同一步 157–199 秒——本机慢在起进程 |
| L3 | 端到端 | 按需 | 14.5 秒；2026-11-29 三片页面接入后 47 条约 48 秒；同日第 4 片会话页接入后 58 条约 105 秒（起真后端与假助手） |

量测不在闸里。量数字的文件住在 `apps/api/src/*.perf.test.ts`（路由的 p95 与一拍的耗时、稳态发消息），用 `pnpm gate:perf` 单独跑，数字抄进各模块的 `module.md`。要更新这些数字、或者改了量测文件的时候才跑，跑之前等机器空闲：它和 L2、L3 排同一把重闸锁，满载的机器上量出来的数字不作数，宽线还会被顶破。

## 目录

| 路径 | 内容 |
|---|---|
| `AGENTS.md` | 代理入口：命令、地图、铁律 |
| `apps/api` | 后端应用：装配模块、中间件、进程生命周期。没有业务 |
| `apps/web` | 前端单页应用：路由与页面装配 |
| `modules/` | 领域模块，业务唯一的住处 |
| `packages/` | 不含业务的可复用件：生成的契约客户端、共享 schema、数据库接入、界面件、工程配置 |
| `tools/` | 质量闸、模块脚手架、开发启动器、服务器起法（`serve.ts`、`tunnel.ts`、`server-tasks.ts`） |
| `infra/` | 边缘 nginx 的配置模板、Windows 任务计划的模板（放到服务器上时用，见上面那一节） |
| `docs/charter.md` | 任务书 |
| `docs/adr/` | 架构决策记录：编号、背景、决定、后果 |
| `docs/changes/` | 变更提案：提案、设计、任务卡 |
| `docs/parity/` | 旧系统的清点、裁决清单、缺陷待办 |
| `docs/strategy/` | 策略文档，持有者自管，不入库 |

## 现在在做什么

先把旧系统的每一条路由清点一遍，再写规格。旧系统是需求的来源，不是产品的定义：换一家单位还要的进内核，只有这家单位才这样的进定制包，没人用的退役。

- 服务端 272 条路由，分六批清点，结论在 [`docs/parity/routes.csv`](docs/parity/routes.csv)。
- 本机端 74 条路由，随本机端退役，逐条记下能力由谁接。
- 判不准的汇总成裁决清单，只拿这一张清单问人。

工作说明与数据格式在 [`docs/parity/SCHEMA.md`](docs/parity/SCHEMA.md)。
