# 设计：助手在界面上管理 + 第一个真助手（Claude Code）的适配

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-01 |
| 状态 | 定稿（2026-12-01 编排者裁决：十三道待裁点全部采纳推荐，逐条见待裁点之后的「裁决记录」。对产品负责人可见的两条：**平台的库里不存任何密钥**——凭据放在运行平台那个服务器账号的环境变量里，或由那个账号自己登录一次；**沙盒里的助手以平台服务账号的身份在服务器上执行命令，这个口径保持**——接了真助手之后它是真能，说会话则只给只读的三件工具。规格同批勘误：A-07、A-06 的范围、A-20 续不上时。实现卡 T-0067、T-0068、T-0069 已登记，排在产品负责人试用之后） |
| 跟着 | [proposal.md](proposal.md)、[规格：AI 会话与沙盒](../../spec/ai-sessions.md)（A-07 的勘误随本文出）、[设计 04](design-04-ai-sessions.md)、[设计 05](design-05-queue.md)、[设计 06a](design-06a-servers.md)、[ADR 0004](../../adr/0004-视觉语言.md)、[ADR 0007](../../adr/0007-新建工程的耗时与预算例外.md) |

本文管两件事：① 管理员在设置页增改助手、存库，启动时读的那份环境变量退成初始种子；② 第一个真助手——命令行工具 `claude`（Claude Code）——怎么接进来。两件都落在会话模块 `modules/sessions` 里，不新开模块。行为以规格为准，改动只有 A-07 一条勘误（带日期，已写进规格）。

**事实的来路。** 涉及 Claude Code 的说法分三等，正文里逐条标明：（实测）是 2026-12-01 在开发机上对本机装的 Claude Code 2.1.318 跑出来的，命令和输出的原貌见文末「实测记录」；（文档）是同日用 `curl` 读到的官方文档四页（无界面模式、命令行参考、设置、认证）；两样都没有的写「未实测」。本机是 Windows，生产是 Linux：只在 Windows 上量到的都单独点名。Agent SDK 是一个库，和本仓要接的命令行工具是两条路，只在待裁点 2 里比较。

## 待裁点

每题四样：题面、证据、选项、推荐。

### 1. 凭据放哪

- **题面**：Claude Code 连模型要凭据。平台存不存它？
- **证据**：
  - （文档）它自带完整的凭据管理，七级优先级：云厂商变量 → `ANTHROPIC_AUTH_TOKEN`（走网关的 Bearer）→ `ANTHROPIC_API_KEY` → `apiKeyHelper` 脚本 → `CLAUDE_CODE_OAUTH_TOKEN`（`claude setup-token` 生成的一年期令牌）→ 联合身份 → `/login` 的订阅登录。登录存在它自己配置目录下的 `.credentials.json`（Linux 权限 0600）。
  - （实测）本机走的是环境变量：子进程环境里去掉 `ANTHROPIC_AUTH_TOKEN`，它回「Not logged in · Please run /login」、退出码 1（实测记录 H）。
  - 规格 A-26（代理的环境里只应有助手需要的）；发布规格 RL-14 和设计 06a 裁决第 5 题（部署钥匙只校验、不读进内存）。
  - （文档）`--bare` 不读登录凭据，只认 `ANTHROPIC_API_KEY` 和 `apiKeyHelper`。
- **选项**：
  - A. 平台不存任何密钥。两条来路并存：运行平台的那个服务器账号自己登录一次（凭据在它自己的配置目录里，平台不读、不碰）；或者设置里只填环境变量的**名字**（如 `ANTHROPIC_AUTH_TOKEN`、`ANTHROPIC_BASE_URL`），拉起时从平台进程自己的环境里按名字取值放进代理的环境。值不进库、不进接口、不进事件、不进日志。
  - B. 管理员在设置页粘贴密钥，平台加密存库、拉起时注入。
- **推荐 A**。理由：和部署钥匙同一个口径；平台不多出一个密钥库要管（加密密钥、备份、日志脱敏都是账）；它自己的凭据管理比我们写得全。代价是管理员要知道「密钥放在运行平台那个账号的环境变量里」，设置页用一句话说明。B 省的那一步不值得平台变成密钥库。
- **怎么钉**：助手配置里固定值的环境变量过一遍安检规则层（九类凭据模式，A-30 那套），命中回 400 并提示改用按名字透传；按名字透传的值不出现在任何响应、事件、日志里（集成测试配一个已知串，照 RL-14 的钉法）。

### 2. 适配器的形态

- **题面**：平台怎么把 Claude Code 的输出翻成平台认的事件——平台进程内翻译；把 Agent SDK 当依赖；另起一个适配进程。
- **证据**：
  - （实测）命令行自带完整的无界面接口：流式输入输出（一行一个 JSON）、控制消息（握手约 0.5 秒、打断 6 毫秒）、按编号续接、权限和工具的参数（实测记录 C、D、F）。平台现有的监管器正好是「一行一行读标准输出、往标准输入写一行一条」的形状（`adapter.ts` 的 `LineBuffer`、`parseAgentLine`）。
  - 平台的拉起器只认 `command`、`env`、`cwd` 三样；续接和权限要在拉起**之前**定下来，所以进程内翻译只需要在调拉起器之前多调一次适配器。
  - Agent SDK（`@anthropic-ai/claude-agent-sdk`）是一个库，自己拉起 `claude` 进程并解析流。它和平台已有的监管器重叠：就绪超时、停止序列、Windows 整树强杀都已按规格实现并测过。SDK 的文档页这次没读到，它的行为**未实测**。
  - 另起适配进程 = 每个会话两个进程，多一层标准输入输出的转发，Windows 上整树强杀要穿透两层。
- **选项**：进程内翻译 / 引 Agent SDK / 另起适配进程。
- **推荐进程内翻译**。要的接口命令行全给了，改动面小而局部（一个新文件，监管器里一处钩子）。SDK 留作将来的备选（真要用它的权限回调、结构化输出时另开待裁点）。

### 3. 续接与重置

- **题面**：它的会话编号怎么和平台的续接编号对应；「重置会话」怎么办。
- **证据**：
  - （实测）`--session-id <uuid>` 给新会话指定编号；第二次带同一个编号不带 `--resume`，回 `Error: Session ID … is already in use.`、退出码 1。`--resume <编号>` 在新进程里接得上，换一个工作目录也接得上。续接一个不存在的编号：退出码 1，标准错误一行 `No conversation found with session ID: …`，标准输出只有一行出错的结果（实测记录 G）。
  - 平台已经有 `sessions.context_id`：建会话时铸的 UUID，重置时换新（A-19）。正合 `--session-id`「必须是合法 UUID」的要求。
  - （文档）它的会话记录按工作目录归档在服务账号的配置目录下，按它自己的保留期清理；传 `--resume` 编号时它在本机所有项目里找，不限当前目录。
- **推荐**：
  - 平台的上下文标识**就是**它的会话编号，一一对应，不另存。首次启动（会话还没有轨迹）：`--session-id <上下文标识>`；有轨迹的启动：`--resume <上下文标识>`。
  - 重置：平台已经换新的标识，新标识走「首次启动」那条，是一段全新的对话。旧记录留在它自己的存储里，平台不读也不删（A-27：平台不读助手的私有文件）。
  - 续接会失败（它的保留期把记录清了、换过服务器账号）：适配器认出那一行结果，监管器记一条系统条目「接不上原来的对话，从这里重新开始」、换新的上下文标识、重起一次（只重试一次）。这是 A-20「说明代理看不到之前的对话」的同一个位置。
  - 不用 `--no-session-persistence`（用了就不能续接）；不用 `-c` / `--continue`（它按工作目录找最近一次，不是按编号）。
- **规格跟着改半句**：A-20 加「续不上时同样记一条说明，从空的上下文起」。已随裁决同批出（2026-12-01）。

### 4. 打断

- **题面**：平台「打断本轮」时对它做什么——有没有温和的办法，还是只能结束进程再续接。
- **证据**：（实测）流式输入模式下往标准输入写一条控制请求 `{"type":"control_request","request_id":"…","request":{"subtype":"interrupt"}}`：6 毫秒回 `control_response`，本轮立刻收场（结果是 `error_during_execution`、`terminal_reason` 是 `aborted_streaming`），**进程留着**，下一轮照常，模型知道上一轮被打断（实测记录 F）。（文档）Agent SDK 的 `interrupt()` 就是这件事。
- **推荐**：发这条控制请求，进程留着——A-18 的本义。夹在中间的那行合成文本 `[Request interrupted by user]` 适配器丢掉（平台自己记「这一轮被打断了」）。「结束进程来达成」只留给不支持打断的助手（现有的兜底不动）。

### 5. 工具权限按会话种类分，并且绝不停下来等人

- **题面**：说会话不该能改文件、沙盒带全套工具——用它的哪些参数实现；无界面模式下怎么保证它不会卡在那里等人点确认。
- **证据**：
  - （实测）打印模式没有终端。`acceptEdits` 下让它跑一条要批准的命令：37 毫秒自动拒绝（`system/permission_denied`，理由「This command requires approval」），本轮照常收场，**没有卡住**。显式带 `--permission-prompts none`：同样 41 毫秒拒绝，并且告诉模型「本会话没有审批入口……之后需要审批的都会这样被拒」（实测记录 H）。
  - （实测）只靠拒绝不够干净：`dontAsk` 下 Write 被拒后，模型照着拒绝信息去找别的工具，接着试了 Bash。把工具整个拿掉才干净：`--tools "Read,Glob,Grep"` 时工具表恰好三件，写文件的事模型直接说做不了，没有任何拒绝事件（实测记录 K）。
  - （实测）沙盒：`--permission-mode bypassPermissions` 在打印模式下不需要另加旗标就能用，跑命令、写文件都放行（实测记录 J）。（文档）`--dangerously-skip-permissions` 与它等价。
  - （实测）不带 `--setting-sources ""`、`--strict-mcp-config` 时，运行平台那个账号自己的设置会带进来：带进了 `defaultMode: bypassPermissions`、5 个用户级的 MCP 服务器（其中一个是能操作桌面电脑的）、用户级的技能和插件（实测记录 C 的 `init` 行）。（文档）不带 `--bare` 时，工程自己的 `.claude/settings.json` 钩子和 `.mcp.json` 也会跑，且没有信任对话框。
- **推荐**：
  - 说会话（主会话、聊天位）：`--tools "Read,Glob,Grep"` 加 `--permission-prompts none`——只读三件，写不了。
  - 沙盒会话：`--permission-mode bypassPermissions` 加 `--permission-prompts none`，工具用它缺省的全套。
  - 两种都带 `--setting-sources ""`、`--strict-mcp-config`：平台拼的命令行是它唯一的配置来路，服务器账号自己的、工程仓库里的设置、钩子、MCP 服务器一概不加载。
  - 「绝不停下来等人」由三层保住：打印模式没有终端；没有审批方时自动拒绝（实测）；显式 `--permission-prompts none` 把「拒绝」变成对整段会话都成立的明文规则（实测）。
  - 这些旗标由适配器按会话种类拼，**不进管理员的配置**：它们实现的是平台自己的规矩（A-15），管理员改坏了没有好处。
  - 不用 `--bare`：它不读登录凭据，和待裁点 1 的「账号自己登录一次」冲突；上面两个旗标已经达到同样的隔离（实测）。

### 6. 沙盒里的助手以平台的服务账号身份跑

- **题面**：沙盒带全套工具，等于它能以运行平台那个账号的身份在服务器上执行任意命令。旧系统就是这个口径，保持吗，边界在哪。
- **证据**：规格裁决 1、8 和待办 B-017——这一片接受没有操作系统级的隔离，只收紧三样（环境白名单、会话凭据、不按来源地址放行）。（实测）`bypassPermissions` 下它真的执行了命令、写了文件；说会话的检出里没有 `.git`（A-15）。假助手只会跑 git，真助手让「能执行任意命令」从约定变成真能。
- **推荐保持口径**，边界写成三句，原样记进模块卡和试用指引：
  1. 沙盒会话能在服务器上以平台的服务账号执行任意命令，没有操作系统级的隔离（B-017 另立片）。
  2. 看得见工程的人就能建沙盒（A-44），所以看得见工程的人就能让服务账号执行任意命令。这是规格已经接受的，**不新增**风险面，只是从今天起是真的。
  3. 平台自己的三样收紧不变：平台的环境变量默认不给它（A-26；管理员登记助手时按名字透传的除外）；会话凭据只够交回执（A-25）；不按来源地址放行（A-25）。
  说会话因为只给只读工具，比旧口径更严：旧聊天位靠工具黑名单禁写、Bash 不设防，现在连 Bash 都没有。

### 7. 真助手怎么交回执

- **题面**：任务队列靠回执收尾。假助手是程序里直接发请求的；真助手是一个自己决定动作的代理——靠说明里写清楚的契约加平台给的凭据，还是给平台做一个它认得的工具。
- **证据**：
  - 现状：`POST /api/v1/receipts` 加会话凭据（A-60 到 A-63）已实现、有测试。队列派发时发给代理的那段话里已经写着契约（`modules/queue/prompts.ts`：地址、请求头、正文的键）。假助手的任务模式就是这么交的。
  - 规格记着的旧系统教训：回执契约嵌在正文里靠正则抠，145 条回执全部没有结构化，发的一方从来不知道。新版改成按形状校验，交错了有 400 和原因。
  - 队列的完成检测（设计 05「完成检测与收尾」）：没有新回执、空闲满 15 分钟，任务转等人，原因写着「代理停下后没有交回执」。忘了交有人兜着。
  - （实测）MCP 这条路可行：`--mcp-config` 加 `--strict-mcp-config` 挂一个平台自己的 MCP 服务器（一个约 70 行、零依赖的 Node 脚本）：服务器状态 `connected`；工具名 `mcp__nexus__submit_receipt`；调用带着结构化的入参和 `_meta.claudecode/toolUseId`；工具结果的 `content` 是块数组。代价：MCP 工具是延迟加载的，模型先调一次 `ToolSearch` 才看得到它（实测多一个来回，约 16 秒，含模型思考）；每个沙盒会话多一个进程；带 `--mcp-config` 起步时最多等 30 秒连服务器（实测记录 M）。
- **选项**：
  - A. 说明里的契约加会话凭据：它用手里的工具（Bash 加 curl）发请求到现有的路由。平台零新代码，和假助手同一个契约，4xx 的原因它看得到、能改了重交。弱点：靠散文指令；忘了交要等队列 15 分钟后转等人。
  - B. 平台做一个 MCP 工具：入参带类型（枚举、必填、长度），模型在工具表里看得到，调用即校验。弱点：多一个进程、一段 MCP 协议实现、每个会话一份配置、多一个来回。
- **推荐第一步做 A**。A 让第一个真助手端到端跑起来而且不添活动部件；回执路由的形状校验已经堵住「发的一方不知道」那个洞——这和当年「抠不出来只标 unstructured」不是一回事。剩下唯一的洞是「根本没交」，队列的等人状态本来就兜着。B 记为已实测可行的升级，形状都在「实测记录」里；要不要上，等真机跑过任务、真出现「活干完没交」或「形状反复不对」再说。
- **顺手的一处**：队列那段说明（`modules/queue/prompts.ts`）补三句给真助手用的话——「用你手里的工具直接发这个请求；回 201 才算交上，回了 4xx 就按返回里的原因改了再交一次；不要在答复里贴凭据的值」。假助手不受影响（它只认暗号）。

### 8. 模型和用力程度是不是每个助手一项设置

- **题面**：模型、「用力程度」放在哪一级配。
- **证据**：（实测）`--model <别名或全名>`、`--effort <level>`，档位是 `low`、`medium`、`high`、`xhigh`、`max`（本机帮助原文；（文档）另列 `ultracode`，可用档位随模型）。规格「明确不做的」里有按工程选模型、令牌统计。不给 `--model` 时用它自己的缺省（它的设置或 `ANTHROPIC_MODEL` 环境变量）。
- **推荐是——每个助手两项可省的设置**，留空就是用它的缺省。不做每工程、每会话的模型选择。校验只管形状（长度、不含空白和控制字符），不维护模型名单：名字随版本变，名单一定过期。

### 9. 环境变量那份退成什么：种子

- **题面**：`ASSISTANTS` 环境变量退成种子（首次启动灌进库，之后库是唯一来路）还是兜底（表空时才在内存里用它）。
- **证据**：
  - 现在三处在用它：试用启动器（用户没设就补内置的演示助手，`tools/trial-mode.ts`）；端到端（`playwright.config.ts` 每一轮起一个新数据目录）；十来个集成测试文件经组合根的测试缝传入假助手的配置。
  - 试用指引现在教的是「改环境变量换成真的助手」。
- **推荐种子**：平台启动时，助手表是空的、环境变量非空，就灌一次；之后库是唯一来路，环境变量不再被读。理由：
  - 产品负责人的话是「不要靠环境变量」。种子灌完环境变量就退场，界面上每一条都能改能删，没有「只读的幽灵条目」；兜底则是两个来路并存，永远要解释「哪条能改」。
  - 试用启动器、端到端、集成测试都是「新数据目录 + 环境变量」的用法，种子原样接住：每次新库都灌一遍。少数在同一个库里换清单重起应用的集成测试，由测试现场改成「给了清单就先清后灌」（见「卡拆分」）。
  - 代价只有一条边：管理员把助手**全删了**再重启，环境变量里那份会回来。一个助手都没有的平台本来开不了会话，删到空是罕见状态，记进模块卡；要它不回来就把环境变量也去掉。
- **坏配置不许把平台启动挡住**：种子逐条过校验，不合格的那一条跳过并记一行警告，其余照灌，启动不失败。这改了设计 04 的「不合法起不来」——那时环境变量是唯一来路，错了会话开不了；现在它只是首启的方便，不该拖垮整个平台。`config.ts` 只查「是合法的 JSON 数组」，不是就记警告当空。

### 10. 「试一下」要不要做，同步还是异步

- **题面**：设置页上要不要一个「试一下」按钮；要的话，点了等结果（同步）还是先回再轮询。
- **证据**：现在的「能不能用」只查可执行文件在不在 PATH 上。实测里它为真的情况下照样起不来（Windows 的 npm 垫片，待裁点 13）、起得来但连不上模型（去掉令牌那次）。管理员换上真助手时第一个撞到的就是这两样，没有「试一下」就只有「409 助手不能用」和一行系统条目。（实测）关掉全部工具后一句「只回复一个字：好」在本机 1.5 到 12 秒回来（单次样本，走网关）。
- **推荐做，同步**：`POST /api/v1/assistants/{id}/probe`，管理员专用，照验证服务器的样子回 `{ ok: true, latencyMs, reply }` 或 `{ ok: false, reason }`。上界 30 秒（硬超时，到点收进程），是 ADR 0007 式的预算例外：低频、同步语义值得保（点一下就看到通不通和原因）。异步要多一张探测记录表和一条轮询的路由，换不来什么。探测走和生产一样的路（适配器拼命令行、握手、发一句、等本轮结束），工具全关，不铸凭据。

### 11. 会话上记不记「用的是哪个助手的哪一版配置」

- **题面**：助手的配置可以被改。会话上要不要记下「这次启动用的是第几版」。
- **证据**：会话行上已经记的是助手的编号（`sessions.assistant`）。改配置只影响下一次启动，正在跑的进程不受影响。续接靠上下文标识，不靠配置版本。
- **推荐不记版本**。没有任何行为依赖它：排障真要用，拉起时往日志写一行完整的命令行和环境变量名（没有值）。版本表、修订号是为一个还不存在的需求付的复杂度。

### 12. 真助手会说出服务器上的路径；附件怎么交给它

- **题面**：A-06 要求响应里不出现服务器路径，A-42 要求附件的路径只进代理的输入、不进轨迹。假助手配合，真助手不保证：它的答复、工具结果里会出现工作目录的绝对路径。
- **证据**：（实测）它的工具调用带绝对路径（`"file_path":"C:\\…\\sample.txt"`），工具结果里也是（实测记录 B）。（规格）A-34 要求代理交出的文本一字不差。
- **选项**：让适配器把代理输出里的路径改写成相对路径（破 A-34）；或者认下这条缺口。
- **推荐认下，并且把范围说清**：A-06 管的是**平台自己产生**的消息（错误、系统条目、事件）；代理自己的话一个字不改（A-34）。两处从源头少出绝对路径：平台写的工具调用摘要，工作目录下的路径写成相对的（那是平台派生的摘要，不是代理的话）；附件给它的路径放在工作目录下时也写成相对的。剩下的（它自己说的、工具结果里的）如实进轨迹。**这条需要一次规格勘误**（A-06 加半句范围），已随裁决同批出（2026-12-01）。

### 13. Windows 上 npm 垫片的拉起

- **题面**：Windows 上 npm 装的 `claude` 是三个垫片文件（`claude`、`claude.cmd`、`claude.ps1`），没有 `claude.exe` 在 PATH 上。平台现有的拉起器拉不起它，而且拉不起的时候是未捕获异常。
- **证据**：（实测，Node v24.22.3）`spawn("claude")` 不带 shell，回的是异步的 `error` 事件（`ENOENT`）；拉起器没有挂 `error` 监听，照原样起就是**未捕获异常**，会话停在 starting 直到 60 秒超时，或者整个后端进程挂掉。`spawn("claude.cmd")` 不带 shell，同步抛 `EINVAL`。带 `shell: true` 能起（有一条弃用警告）；`cmd.exe /c claude …` 能起。经 `cmd.exe /c` 加垫片这一路，参数数组原样到达——空串、空格、双引号、`&`、`<`、`>`、`%` 都在；**换行会被截断**（实测记录 L）。垫片实际执行的是 npm 包里自带的 `claude.exe`。
- **推荐**：拉起器补两处——① 挂 `error` 监听，按进程退出处理（原因 `exited`，底层原因进日志）；② Windows 上，可执行文件经 PATH 和 PATHEXT 解析出来是 `.cmd` 或 `.bat` 的，经 `cmd.exe /d /c` 拉起，其余照旧直接拉。平台自己生成的参数一律单行（管理员的命令本来就禁控制字符）。Linux 上 npm 装的 `claude` 是带 shebang 的脚本，直接拉得起（未在本机实测）。

## 裁决记录（2026-12-01，编排者）

十三道待裁点全部采纳推荐。逐条一句话，只记裁决之外要补的东西：

| 待裁点 | 裁决 | 补充 |
|---|---|---|
| 1 凭据放哪 | A：平台不存任何密钥 | 「运行平台的那个账号自己登录一次」这条路本机没法测，T-0068 的真件实弹要钉 |
| 2 适配器的形态 | 进程内翻译 | Agent SDK 不引 |
| 3 续接与重置 | 上下文标识就是它的会话编号；续不上换标识重起一次 | 规格 A-20 的勘误已出（同批） |
| 4 打断 | 发控制请求，进程留着 | — |
| 5 工具权限 | 说会话只读三件；沙盒 `bypassPermissions`；旗标由适配器拼，不进管理员的配置 | — |
| 6 沙盒的服务账号 | 口径保持，三句边界 | 第三句的措辞改准：按名字透传的除外 |
| 7 回执 | 第一步走「派发说明 + 会话凭据」；MCP 工具记为升级 | 队列那段说明补的三句归 T-0068 |
| 8 模型和用力程度 | 每个助手两项可省的设置 | — |
| 9 种子 | 环境变量退成种子，坏的不挡启动 | — |
| 10 试一下 | 做，同步，上界 30 秒 | 落地时在任务书 §10.3 记一条例外 |
| 11 配置版本 | 不记 | — |
| 12 服务器路径 | 认下，A-06 的范围收成「平台自己产生的消息」 | 规格 A-06 的勘误已出（同批） |
| 13 Windows 垫片 | 拉起器补两处 | 这是今天就存在的缺陷（拉不起时是未捕获异常，会把后端带崩；现在触发不了），随 T-0068 修，不单开 |

产品负责人如果对第 1、6 两条有不同想法，实现卡开工前说一声即可——三张卡都排在试用之后。

## 模块边界

全部在会话模块里。理由：助手的清单、可用性、拉起本来就在这里（A-07、设计 04「配置」「进程」），事件 `source` 也是 `sessions`；另开一个模块只会把「会话用哪个助手、怎么拉起」撕成两半。

- **对工程模块、身份模块**：和设计 04 一样，没有新的调用。管理路由是 `admin` 级，由访问闸拦在处理函数之前。
- **对事件日志**：写库和发事件同一个事务（A-69）。
- **对队列模块**：零改动。队列那段发给代理的说明（`modules/queue/prompts.ts`）补三句（待裁点 7），是队列自己的文件，归适配器那张卡的范围。

## 和启动配置的关系

照待裁点 9 的种子。启动顺序里多一步，排在迁移之后、对账之前：

1. 迁移跑完 → 读助手表的行数。
2. 表空、`ASSISTANTS` 非空：逐条过「契约」一节的规则，合格的插进去（创建人是空），第一条合格的设成默认；不合格的记一行警告（带编号和原因）后跳过。**不抛错。**
3. 表不空：环境变量不读。记一行信息「助手表已有 N 条，忽略启动配置」。

三处用法怎么跟：

| 谁现在用 `ASSISTANTS` | 跟不跟得上 |
|---|---|
| 试用启动器（`tools/trial-mode.ts`） | 不用改。每次新的数据目录第一次启动都灌一遍；用户自己设的那份赢 |
| 端到端（`playwright.config.ts`） | 不用改。每轮新数据目录 |
| 集成测试（`boot({ assistants })`） | 语义是「换成这一份」：测试现场先清后灌（`apps/api/src/testing/kit.ts`，产品代码不动）。同一个库里换清单重起应用的用例靠它 |
| `config.ts` | 只查「合法的 JSON 数组」，不是就警告当空；`config.test.ts` 里「不合法就抛」的断言跟着改 |
| 试用指引「换成真的助手」一节 | 改成在设置页登记（归适配器那张卡） |

## 形状

```
管理员 ──/settings──▶ 访问闸（admin）──▶ sessions 模块 ──▶ assistants 表（助手配置，唯一来路）
所有登录的人 ──GET /api/v1/assistants──▶ 三键清单（编号、名字、此刻能不能用）
平台启动 ──迁移──▶ 助手表空且 ASSISTANTS 非空 ──▶ 灌一次种子（坏的跳过并记警告，不挡启动）

启动会话：
  sessions.assistant ──▶ assistants 那一行 ──▶ 适配器.prepare（按会话种类拼命令行和环境）
        ──▶ 拉起器（spawn；Windows 的 .cmd 垫片经 cmd.exe /d /c）──▶ claude 进程（每会话一个）
  平台 ──stdin──▶ {"type":"user",…}、control_request（initialize / interrupt）   一行一条
  claude ──stdout──▶ 逐行 JSON ──▶ 适配器翻译 ──▶ 条目、状态（监管器不变）
  claude ──▶ POST /api/v1/receipts（Bearer 会话凭据；说明写在派发的那段话里）
```

| 住在哪 | 放什么 |
|---|---|
| `modules/sessions` | 助手表、六条管理路由、规则、种子、适配器的接口与登记、Claude Code 适配器、三个事件、两个错误码、测试、模块卡 |
| `apps/api` | `config.ts` 的 `ASSISTANTS` 放宽成「合法的 JSON 数组」；启动顺序加种子；契约来源不变（路由还在会话模块的契约里） |
| `apps/web`、`packages/api-client`、`packages/contracts` | 设置页 `/settings` 的「助手」一栏；侧栏「平台」组加一项；失败翻译加两个码。契约产物重生成 |
| `README.md`、`docs/试用指引.md` | 配置一节改写：`ASSISTANTS` 是种子；怎么登记 Claude Code；凭据放哪 |

## 表

迁移一条，编号以实现时现有迁移的下一位为准（写这篇时到 `0012`，收起会话那张卡占 `0013`，预计 `0014`）。要在集成测试里真跑过才算数。

| 表 | 列 | 键与约束 |
|---|---|---|
| `assistants` | `id`、`name`、`adapter`、`command`（jsonb，参数数组）、`env`（jsonb，对象）、`env_names`（jsonb，名字数组）、`model`（可空）、`effort`（可空）、`resume`、`is_default`、`created_by_id`（可空）、`created_at`、`updated_at` | 主键 `id`（短名，不是 UUID：会话行上的 `assistant` 列、路由路径、试用指引里的「演示助手」都按它认）。`adapter` 上加检查约束，只许 `ndjson`、`claude-code`。「至多一个默认」不建库级约束：设默认是一条事务里的「先清后立」，并发两个请求的输家重读后回 200 |

- **编号为什么不是 UUID**：别处的编号都是 UUID，这里破例。`Assistant.id` 在契约里本来就是字符串，环境变量那份、集成测试、端到端、试用指引都用 `fake` 这样的短名认它；换成 UUID，种子每次灌出不同的编号，这些全断。
- **不建指向账号表的外键**（同会话、沙盒：建过东西的账号照样能删）。
- **会话行不加列**：用的是哪个助手已经记着（`sessions.assistant`）；不记版本（待裁点 11）。
- **助手表的 SQL 另起 `repo-assistants.ts`**：`repo.ts` 已经贴着 400 行的上限；架构闸认 `repo-*.ts`（模块卡「规格没写到」里有记）。
- **「真变了才写」**：改助手照服务器模块的做法，比较并交换，没变回 200、不写、不发事件；`updated_at` 跟同一条语句走。
- **删除的闸**：还有没收起的会话在用它（`sessions.assistant` 等于它、且 `archived_at` 为空）就回 409 `sessions_assistant_in_use`。不建外键：已有的会话行里 `assistant` 可以是空串，外键会让迁移过不去。

## 契约

### 六条路由

| 方法与路径 | operationId | 访问级别 | 请求体 | 成功 |
|---|---|---|---|---|
| `GET /api/v1/assistants` | `listAssistants` | user | 无 | 200 `{ assistants: Assistant[] }`——**三个键，不变** |
| `GET /api/v1/assistants/config` | `listAssistantConfigs` | admin | 无 | 200 `{ assistants: AssistantConfig[] }`，按创建时间升序 |
| `POST /api/v1/assistants` | `createAssistant` | admin | `{ id?, name, adapter, command, env?, envNames?, model?, effort?, resume?, isDefault? }` | 201 `{ assistant: AssistantConfig }`；编号被占用 409 `sessions_assistant_taken` |
| `PATCH /api/v1/assistants/{assistantId}` | `updateAssistant` | admin | 上面那些可改的键，至少带一个 | 200 `{ assistant }`；什么都没变也 200，不写不发 |
| `DELETE /api/v1/assistants/{assistantId}` | `deleteAssistant` | admin | 无 | 200 `{ ok: true }`；还有没收起的会话在用 409 `sessions_assistant_in_use` |
| `POST /api/v1/assistants/{assistantId}/probe` | `probeAssistant` | admin | 无 | 200 `{ ok: true, latencyMs, reply }` 或 `{ ok: false, reason }` |

- **谁能用、谁能看**：所有登录的人看得到三键清单，建会话、启动会话时谁都可能点名任何一个助手（和今天一样，不分用户组）；只有管理员看得到配置、能增改删和试。
- **访问级别的记法**照前几片：`route("user", …)`、`route("admin", …)`。管理路由被访问闸拦在处理函数之前（403 `auth_forbidden`），处理函数里不再判一次。
- **路径里的 `assistantId` 是短名**，不是 UUID（表一节说了为什么）。
- **失败的理由怎么回**：探测失败不走错误码（同验证服务器）：200 加 `ok: false` 加一句人话——「30 秒内没有就绪：找不到命令，或者起不来」「代理连不上模型：…」「等模型的回话超时」。`reason` 里不带服务器路径、不带底层报错原文（A-06）；原文连同请求号写日志。

### 形状

`Assistant`（三键，所有人）不变：`{ id, name, available }`。

`AssistantConfig`（十三键，管理员）是严格对象，生成的契约包是唯一出处：

| 键 | 类型 | 说明 |
|---|---|---|
| `id` | 字符串 | 编号 |
| `name` | 字符串 | 显示名 |
| `adapter` | `ndjson` 或 `claude-code` | 通用线协议（假助手和任何照线协议说话的脚本），或 Claude Code |
| `command` | 字符串数组 | 可执行文件加固定参数 |
| `env` | 对象（字符串到字符串） | 固定值的环境变量 |
| `envNames` | 字符串数组 | 按名字从平台自己的环境里透传的变量名 |
| `model` | 字符串或空串 | 留空用它的缺省；只对 `claude-code` 有意义 |
| `effort` | 字符串或空串 | 同上 |
| `resume` | 布尔 | 支不支持续接；`claude-code` 恒为真 |
| `isDefault` | 布尔 | 没点名时用它；至多一个 |
| `available` | 布尔 | 此刻能不能用（可执行文件在不在 PATH 上，60 秒缓存，核不起子进程——不变） |
| `createdAt`、`updatedAt` | 时间 | |

- 请求体都是严格对象（多一个键 400）。`PATCH` 里带到的键整体替换（`command`、`env`、`envNames` 可以用空数组和空对象清掉）；没带的保持原值。
- **新建时编号可省**，省了平台铸一个（`a-` 加十二位十六进制）。种子灌进来的用环境变量里的编号。
- **默认**：新建时 `isDefault` 省略为假；表里一条默认都没有时，第一条新建的自动是默认。设某一条为默认是一条事务里先清后立。
- **这个适配器用不上的键带了就 400**：`ndjson` 带 `model`、`effort`；`claude-code` 带 `resume: false`。明说比悄悄忽略好排障。

### 规则（`assistant-rules.ts`，纯函数，路由声明和用例共用）

控制字符指 U+0000 到 U+001F 和 U+007F，下面每个字符串字段都不许含。

| 字段 | 规则 |
|---|---|
| `id` | `^[A-Za-z0-9_-]{1,40}$`（同任务名的式子） |
| `name` | 去掉首尾空白后 1 到 64 个码点 |
| `adapter` | `ndjson`、`claude-code` 二选一 |
| `command` | 1 到 64 个参数，每个 1 到 4096 个字符；第一个是可执行文件。**`claude-code` 恰好一项**（旗标平台自己拼，免得两边给的互相顶掉） |
| `env` | 至多 64 项。名字 `^[A-Z_][A-Z0-9_]*$`，不许以 `NEXUS_` 开头（平台给的三样不许盖）；值不含控制字符。**值过安检规则层**：命中九类凭据模式回 400，话是「这里不存密钥：把它放进运行平台那个账号的环境变量，名字填到『按名字透传』」 |
| `envNames` | 至多 32 个名字，同上式子，不重复，不许以 `NEXUS_` 开头 |
| `model` | 可省；1 到 120 个字符，不含空白 |
| `effort` | 可省；`low`、`medium`、`high`、`xhigh`、`max` 之一（本机 2.1.318 帮助的原文；版本变了这张表跟着改） |
| `resume` | 可省，缺省真 |

### 错误码

两个新的，都是 409：`sessions_assistant_taken`（新建时编号已被占用）、`sessions_assistant_in_use`（删除时还有没收起的会话在用它）。找不到是已有的 `not_found`（404），形状不合是 `invalid_request`（400）。原有的 `sessions_assistant_unavailable`（409）不动。

## 适配器的接缝

现在的 `adapter.ts` 是通用线协议的解析，一种写法管所有助手。真助手进来后一种一个文件，登记在 `adapters.ts`，助手表上的 `adapter` 列挑一个：

```ts
/** 一种助手和平台之间的翻译（规格 A-27）。每个适配器一个文件，登记在 adapters.ts。 */
export interface AssistantAdapter {
  readonly id: "ndjson" | "claude-code";
  /** 续接是在拉起时决定的（写进命令行）：这种适配器不再收标准输入上的 resume 命令。 */
  readonly resumeAtLaunch: boolean;
  /** 拉起之前：把助手配置、会话种类、要不要续接翻成命令行。环境另由 buildAgentEnv 拼。 */
  prepare(input: {
    assistant: AssistantConfig;
    kind: "main" | "chat" | "sandbox" | "probe";
    resume: string | undefined;
  }): { command: readonly string[] };
  /** 拉起之后先写进标准输入的几行（握手）；没有就空数组。 */
  handshake(): readonly string[];
  /** 平台的命令翻成要写进去的一行；这个适配器不认的回 undefined。 */
  formatCommand(command: PlatformCommand): string | undefined;
  /** 打断：要写进去的那一行。不支持的回 undefined（监管器照旧结束进程）。 */
  interruptLine(): string | undefined;
  /** 一行输出翻成零个或多个事件。带状态：一个进程一个解析器。 */
  createParser(): (line: string) => AgentEvent[];
  /** 要不要看它的标准错误（只留着排障用，见「退出之前的话」）。 */
  readonly wantsStderr: boolean;
}
```

- **监管器改五处**，都在拉起那一段：调 `prepare` 再调拉起器；拉起后先写 `handshake`；一行输出交给解析器，回几个事件就落几件；`resumeAtLaunch` 为真的不发标准输入上的 `resume`；打断和停止走适配器给的那一行。`supervisor.ts` 贴着 400 行的上限，拉起那一段先拆到 `launch.ts`（模块卡「行数的处置」早点了名）。
- **线协议加三样**（只增）：`tool_call` 可带 `text`（适配器派生的一行摘要，给页面看是读了哪个文件、跑了哪条命令；假助手不发，行为不变）；新事件 `notice`（一条平台写的系统条目：接口在重试、这一轮出了错、有动作被拒）；新事件 `resume_failed`（待裁点 3 的重起）。
- **通用的 `ndjson` 适配器**：今天 `adapter.ts` 里的东西原样搬过去，假助手和测试里的线协议一个字不变。
- **拉起器补两处**（待裁点 13）：挂 `error` 监听；Windows 上 `.cmd`、`.bat` 经 `cmd.exe /d /c`。
- **环境**（A-26）不变的是白名单；多一样来路：`envNames` 里的名字从平台进程自己的环境里取值，取不到的记一行警告后跳过（值不进日志）。

## 适配器：Claude Code

### 命令行

管理员配的 `command` 只有可执行文件一项，其余平台拼。`<可执行文件>` 在 Linux 上通常是 `claude`。

| 会话种类 | 拼出来的参数 |
|---|---|
| 说会话 | `<可执行文件> -p --input-format stream-json --output-format stream-json --verbose --permission-prompts none --setting-sources "" --strict-mcp-config --tools "Read,Glob,Grep" [--model M] [--effort E] (--session-id U \| --resume U)` |
| 沙盒会话 | 同上，去掉 `--tools`，换成 `--permission-mode bypassPermissions` |
| 试一下 | 同说会话，`--tools ""`，不带续接和模型以外的可选项 |

- `-p`、流式输入输出、`--verbose`：一个常驻进程，平台往标准输入写一行一条，它往标准输出写一行一条。（实测）`--output-format stream-json` 不带 `--verbose` 起不来：标准错误一行 `Error: When using --print, --output-format=stream-json requires --verbose`，退出码 1。
- 不带 `--include-partial-messages`：一段话一个内容块、到达时是完整的，一块就是一条条目，A-34「一字不差」自然成立。代价是长答复要等整段写完才出现（A-38 约束的是平台收到之后的这一段，不破）。要逐字流再开（实测记录 N 有形状；开了以后完整的 `assistant` 行照样还来一遍，得去重）。
- 不用 `--append-system-prompt`：回执的说明已经在派发的那段话里（待裁点 7）；而且（实测）本机这版没有 `--append-system-prompt-file`，长文本只能走参数，参数里的换行经 Windows 的 `cmd.exe` 会丢。
- 工作目录不变：说会话站在自己的检出里，沙盒会话站在任务工作树里。不传 `--add-dir`。

### 环境（A-26）

照 `buildAgentEnv`：操作系统的最小集，加平台的三样（`NEXUS_SESSION_CREDENTIAL`、`NEXUS_SESSION_ID`、`NEXUS_API_BASE`），加助手配置里的 `env` 和 `envNames`。`process.env` 不整包传。（实测）只给白名单这一套它跑得起来，连 `HOME`、`USERPROFILE` 都没有也跑得起来——那是凭据走环境变量的场合；靠它自己的登录凭据的场合本机没法测，实现卡的真件测试要钉。Windows 上白名单建议再带 `USERPROFILE`：它的配置目录按它找（未实测）。

### 映射表

| 平台线协议 | Claude Code 的一行 | 怎么翻 |
|---|---|---|
| 就绪 | 平台拉起后立刻写 `{"type":"control_request","request_id":"<平台铸>","request":{"subtype":"initialize"}}`；它回 `{"type":"control_response","response":{"subtype":"success","request_id":"<同一个>","response":{…}}}` | `request_id` 对得上的成功回应翻成 `ready`。（实测）约 0.5 秒回。`response` 里有账号、机器上的路径，只认 `subtype` 和 `request_id`，整行不落库 |
| 开始处理 | `{"type":"system","subtype":"init",…}` | 翻成 `turn_start`。（实测）每轮消息到达后都会来一行，不等第一条消息时一行都没有——所以它不能当启动时的就绪，正好当「开始处理」。保险：工作态为假时收到任何属于一轮的输出行，先翻一个 `turn_start`。`init` 里的 `session_id`、`model`、`permissionMode`、`claude_code_version` 写日志，整行不落库 |
| 一段话 | `{"type":"assistant","message":{"content":[{"type":"text","text":"…"}],…}}` | `text` → assistant 条目，原文照存。一个内容块一行，一轮里可以有多行 |
| 思考 | 同上，`content` 里是 `{"type":"thinking","thinking":"…","signature":"…"}` | → thinking 条目。`signature` 不存 |
| 工具调用开始 | 同上，`content` 里是 `{"type":"tool_use","id":"call_…","name":"Read","input":{…}}` | `tool` 是 `name`（MCP 工具是 `mcp__<服务器>__<工具>`），`callId` 是 `id`，条目的 `text` 是平台派生的一行摘要（至多 200 个码点：读写改给工作目录下的相对路径，Bash 给命令的首行，别的给入参的 JSON） |
| 工具调用结束 | `{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"call_…","content":…,"is_error":true?}]},…}` | `callId` 是 `tool_use_id`。`content` 是字符串就原样，是块数组就取其中 `text` 块拼起来。`tool_use_result`、`tool_result_meta` 不存 |
| 动作被拒 | `{"type":"system","subtype":"permission_denied","tool_name":…,"tool_use_id":…,"message":…}` | 不单独翻（紧跟的工具结果已经带着出错标记）。本轮结果里 `permission_denials` 非空时，本轮结束处记一条系统条目「有 N 个动作因权限被拒」 |
| 本轮结束 | `{"type":"result","subtype":…,"is_error":…,"terminal_reason":…,"result":…,"permission_denials":[…],"num_turns":…}` | 翻成 `turn_end`。`is_error` 为真时另记一条系统条目「代理报错：…」：`terminal_reason` 是 `aborted_streaming` 的是被打断，不另记；别的取 `errors` 的第一项或 `result` 的首行，至多 200 个码点。`result.result` 不再翻（正文已经在 assistant 行里）。**不看 `subtype`**：（实测）认证失败那次它是 `success` |
| 接口在重试 | `{"type":"system","subtype":"api_retry","attempt":…,"error":…}`（文档） | 一条系统条目「模型接口在重试（第 N 次：<类别>）」 |
| 其它 | `system/thinking_tokens`（实测一次回合几千行）、`system/status`、不认识的 `type` | 忽略；同一个不认识的 `subtype` 只在日志里记一次 |
| 进程退出 | 标准输出关、退出事件 | 退出码怎么记见下表 |
| 反方向：人的消息 | 平台写 `{"type":"user","message":{"role":"user","content":"<正文>"}}` | 一行一条。附件：正文后面由平台附一段说明，列每个附件的路径和名字；路径在工作目录下时写相对的，否则是存储目录下的绝对路径（待裁点 12） |
| 反方向：打断 | 平台写 `{"type":"control_request","request_id":"<平台铸>","request":{"subtype":"interrupt"}}` | 回应的 `control_response` 忽略；紧跟的合成 `user` 文本行（`[Request interrupted by user]`）丢掉——平台自己记「这一轮被打断了」 |
| 反方向：续接 | 不走标准输入 | 拉起时的 `--session-id` 或 `--resume`（待裁点 3） |

- **子代理的输出**：`parent_tool_use_id` 不是空的 `assistant`、`user` 行照常翻，它是代理活的一部分，进同一份轨迹。
- **一轮还在跑时又投了一条**：它会排在本轮后面（结果行里有 `queued_turn_count`），平台照旧直接写。没响应提醒（A-22）是按条武装的：排队的这一条如果前一轮超过 60 秒，会多一条「还没有听到它开始处理」——说的是实话，不改。
- **合成的 `user` 文本行一律不翻**：打断的那句、接口出错的那句（`is_api_error_message` 为真）。平台只翻带 `tool_result` 的 `user` 行。

### 退出码怎么记

五个原因照旧由**谁请的退**决定，退出码只如实记下来，不用它去猜原因：

| 情形 | 退出码（实测，除注明外） | 平台记的 |
|---|---|---|
| 平台关停、人停、合入收回、废弃 | POSIX 上是 143（文档：SIGTERM）；Windows 强杀后未实测 | `platform`、`person`——请求退出时就定下 |
| 平台重启后发现它没了 | — | `platform_restart`（对账） |
| 拉起后 60 秒没就绪 | — | `start_timeout` |
| 平台关了它的标准输入，它做完本轮自己退出 | 0 | `exited`，不记系统条目 |
| 参数不对（比如缺 `--verbose`） | 1；标准输出空，标准错误一行原因 | `exited`，加一条系统条目（见下「退出之前的话」） |
| 认证不通 | 1；有 `init`，有一行合成的 assistant（`model` 是 `<synthetic>`、`is_api_error_message` 为真），结果是 `is_error` | 就绪已过，那一轮已记「代理报错：Not logged in · Please run /login」；随后 `exited` |
| 续接的编号找不到 | 1；标准输出只有一行出错的结果 | `resume_failed` → 换标识重起一次 |
| 被打断的那一轮之后退出 | 1 | 正常：**退出码 1 不等于进程崩了**，看上一轮是不是被打断 |

### 退出之前的话

它的标准错误里有排障要用的那一句（缺旗标、没登录、找不到会话）。今天监管器把标准错误消费掉就扔。适配器声明 `wantsStderr` 之后：末尾至多 2 KB 留在一个环形的缓冲里；进程没就绪就退出时，全文连同会话编号进日志，**另记一条系统条目**——取标准错误的第一行，至多 200 个码点，先过一遍检查件（出方向），判了拦截就不记，再去掉 `PROJECTS_ROOT`、`DATA_DIR` 两个值。就绪之后退出的不记这一条（那一轮的话已经在轨迹里）。

### 停止

现有的序列（请退、10 秒宽限、强杀整棵树）不动，只在前面加一步：先写打断的控制请求。实测它 6 毫秒就取消了在途的模型请求，省下的是真钱和下一轮的等待；随后请退，POSIX 上它自己会把还在跑的 Bash 子进程收掉（文档）。关标准输入不算停止：（实测）它会把进行中的那一轮做完再退出。

### 它自己的会话记录

落在运行平台那个账号的配置目录下（Linux 是 `~/.claude/projects/<工作目录路径编码>/<会话编号>.jsonl`；（实测）一段几句话的会话 160 到 220 KB）。平台不读、不写、不删（A-27）。不用 `CLAUDE_CONFIG_DIR` 把它挪进数据目录：（文档，实测也认这个变量）登录凭据也按这个目录找，挪了就得让账号在挪过去的目录里重新登录。保留期是它自己的事（文档：`cleanupPeriodDays`，默认值未实测）——记进遗留。

## 事件

三个，`source` 还是 `sessions`，`subject` 是助手的编号（事件日志对 `subject` 只要求非空串）。payload 都是严格对象：发出去之前先过形状，多一个键当场抛。

| 事件 | 什么时候发 | subject | payload |
|---|---|---|---|
| `sessions.assistant.created` | 新建；种子灌进去的**不发**（没有操作者，启动时也没有请求号） | 助手编号 | `assistantId`、`name`、`adapter`、`actorId` |
| `sessions.assistant.updated` | 改了、设了默认 | 助手编号 | `assistantId`、`actorId`、`changes` |
| `sessions.assistant.deleted` | 删了 | 助手编号 | `assistantId`、`name`、`actorId` |

- `changes` 只列真变了的键，至少一处。`name` 是 `{ from, to }`；`isDefault` 是 `{ from, to }`；`command`、`env`、`envNames`、`model`、`effort`、`resume`、`adapter` 只记 `{ changed: true }`——命令里可能带路径，环境变量里可能带值（同 06a 对连接档案的做法，A-68）。
- 「试一下」不发事件：它什么都不改。
- 三个名字都是三段，`eventName` 现有规则放行。

## 页面

| 路由 | 谁能看 | 内容 |
|---|---|---|
| `/settings` | 管理员（非管理员直接敲地址给「需要管理员」的挡板卡，同人员页） | 标题「设置」，从上到下是几栏；这一片只有一栏「助手」 |

- **侧栏**：「平台」组在「系统状态」之后加 `{ to: "/settings", label: "设置", adminOnly: true }`。放「平台」组：它管的是整个平台的助手，不属于哪一个工程。
- **取数都走生成的客户端**：管理员的清单 `GET /api/v1/assistants/config`，进页面取一次，改完刷新（不轮询：助手表没有别人在改）。数值不进页面（ADR 0004）；对话框用 `Dialog`，两步确认用 `ConfirmButton`，失败常显用 `Notice`，清单用 `ItemList`，徽章用 `StatusBadge`；全程不用浏览器原生对话框。`apps/web` 里不另写一套按钮和输入框。
- **「助手」一栏**（`components/settings/assistants-panel.tsx`）：栏头一句说明（「会话和沙盒用这些助手干活。改了只影响之后启动的会话。」）和主按钮「登记助手」。下面每条助手一张行：
  - 左：头像字（名字的第一个字）、名字、一行辅助信息（种类：`Claude Code` 或「通用线协议」；是默认的带「默认」徽章）。
  - 右：能不能用的徽章——可用（「找得到命令」）、不可用（「找不到命令」，`ink-3` 写一句「检查可执行文件在不在服务器的 PATH 上」）。
  - 管理员的动作行：「编辑」「试一下」「设为默认」（自己已经是默认时不画）「移除」（`ConfirmButton`，第一下变成「再点一次确认」，确认态说明「移除后新会话不能再选它；对话记录都还在」）。被 409 `sessions_assistant_in_use` 拦下时，原因常显在这一行：还有没收起的会话在用它。
  - 「试一下」在途时按钮锁住、字换成「正在试…」；结果常显在行内：通是一句成功提示（「通，X 秒，回了：好」），不通是 `reason` 那句。不持久化：刷新就没了。
  - 空清单：一句话「还没有助手。登记一个，或者在启动配置里给一份、重启后自动灌进来。」——如实说，不显示成「加载中」。
- **登记和编辑表单**（`components/settings/assistant-dialog.tsx`）：一个对话框两个模式，从上到下：
  1. 名字（必填）。
  2. 种类（`SelectInput`：`Claude Code`、`通用线协议`）。选前者时命令只留一个输入框「可执行文件」（缺省填 `claude`），并多出「模型」「用力程度」两个可留空的输入（留空的提示语写「留空用它自己的缺省」）；选后者时是「可执行文件」加「固定参数」（`TextArea`，一行一个参数——每行本身不含换行，所以「命令是单行、没有控制字符」在界面上是结构上成立的），多出「支持续接」的开关。
  3. 「环境变量」小标题下两块：「按名字透传」（一行一个名字；旁边常显一句「密钥请放进运行平台那个账号的环境变量，这里只填名字，值不经过平台」）和「固定值」（一行一个 `名字=值`；保存时值像密钥会被拒，那句 400 的话显示在这一块）。选 `Claude Code` 时按名字透传的输入框下面给例子：「例如 ANTHROPIC_AUTH_TOKEN、ANTHROPIC_BASE_URL」。
  4. 对话框底部的结果条：请求失败常显在这里；`sessions_assistant_taken` 的那句挪到编号旁边挨着说。
  - 编号在编辑时只读显示；登记时不出现在表单里（平台铸），要自定义的以后再说。
  - 成功后关对话框、刷新清单。
- **窄窗口（768 像素以下）**：行里的动作折到名字下面一行；对话框占满宽度、内部滚动；输入框各占一整行。
- **失败翻译**（`apps/web/src/lib/failure.ts`）加两个码的人话。

## 验证

| 验的是什么 | 在哪一层、怎么验 |
|---|---|
| 规则表驱动：编号、名字、命令（空、多项、带换行和制表、超长）、环境变量的名字和值（含凭据样式的值被拒）、`envNames`（重复、`NEXUS_` 开头）、模型和用力程度、这个适配器用不上的键 | 单元 `assistant-rules.test.ts`，不碰数据库 |
| Claude Code 的翻译：录好的输出样本 → 期望的事件序列（A-27 的做法）。样本就是「实测记录」里那些行：`control_response` → `ready`；`init` → `turn_start`；思考块、正文块、工具调用、工具结果（字符串的和块数组的）、被拒的那行、合成的 `user` 文本行（丢）、正常的 `result`、被打断的 `result`、认证失败的合成行和 `result`、续接找不到的 `result`（→ `resume_failed`）、几千行 `thinking_tokens`（一行事件都不产）、不认识的 `type` | 单元 `adapter-claude.test.ts`，逐项相等 |
| 命令行怎么拼：说会话、沙盒、试一下三种各自的参数逐个对；首次启动带 `--session-id`、有轨迹带 `--resume`；模型和用力程度留空就不带 | 单元，表驱动 |
| 六条路由：访问级别、请求体严格（多一个键 400）、两个新码各被断言打到、非管理员打管理路由 403、未登录 401 | 契约 `apps/api/src/sessions-contract` 相关；集成 `sessions-assistants` |
| 种子：空表加环境变量 → 灌进去、第一条是默认；坏掉的那一条跳过、启动不失败、日志有那一行；表不空 → 环境变量不读；`config.ts` 收到不是 JSON 的 `ASSISTANTS` 不抛 | 集成 `sessions-assistants`；单元 `apps/api/src/config.test.ts` |
| 不存密钥：`env` 里凭据样式的值 400；按名字透传一个已知串走完登记、读、改、试一下、删，全部响应正文、事件表、内存日志都不含那个串 | 集成 `sessions-assistants` |
| 事件：三个事件逐场景（类型、`source`、`subject`、键集合、`traceId` 等于请求号；`changes` 不带命令和环境变量的值）；同事务回滚（仓储在写入后抛错，行和事件都没有）；没变的写不发 | 集成 `sessions-assistants-events`；单元 `events.test.ts` 加三个名字 |
| **假的 Claude Code**（`testing/fake-claude.ts`，照实测的线协议说话，不起模型）：握手回 `control_response`；每条消息回 `init`、一段正文、`result`；收到打断回被打断的 `result` 并留着进程；`--resume` 的编号在它自己记的小本子上有就续、没有就回「找不到」；按 `--session-id` 拒绝重复的编号。用它走通会话的一生：就绪、发消息、工具调用的两种结果、打断（进程留着）、停止、续接、重置、续接失败后重起 | 集成 `sessions-claude-adapter`；端到端不用它（端到端照旧用假助手） |
| 拉起器：挂了 `error` 监听（可执行文件换成不存在的，会话 `exited`、后端不挂）；Windows 上 `.cmd` 经 `cmd.exe /d /c` 拉得起、带空串和空格的参数原样到达 | 集成 `sessions-launcher`（用一个打印参数的 `.cmd`，不需要装着 claude） |
| **真件实弹**（本机装着 `claude` 才跑：设了 `NEXUS_TEST_CLAUDE=1` 才进套件，持续集成不设）：起一个说会话 → 就绪 ≤ 5 秒 → 发「只回复一个字：好」→ assistant 条目是「好」→ 状态回空闲；打断一个长回合 ≤ 2 秒；停掉再启动，问「我上一句让你回复什么」答得上来；重置后答不上来；沙盒会话里让它写一个文件，写得成；说会话里让它写，写不成 | 集成 `sessions-claude-real.integration.test.ts`，交付前在开发机跑一轮，结果（命令、耗时）抄进模块卡「实测」 |
| 页面：管理员登记一个通用线协议的假助手 → 清单里有了、可用；「试一下」→「通，…回了：好」；改名；移除（不在用的）→ 消失；被在用的会话拦下时原因常显；非管理员侧栏没有「设置」、直接敲地址是挡板卡；全程没有浏览器原生弹窗 | 端到端 `apps/web/e2e/assistants.spec.ts` |

- **假件要和真件同一个契约**（`AGENTS.md` 的实弹教训）：假的 Claude Code 照「实测记录」的行写，不照实现写；真件实弹那一层不能省。
- 测试怎么不踩前几片的坑：等条件用拨表，不睡固定时长；起真进程的用例给显式超时，并把应用的 warn 和 error 摊进断言。

## 预算

读接口 p95 ≤ 100 毫秒，写接口 ≤ 200 毫秒（任务书 §10.3）。

| 路由 | 预算 | 理由 |
|---|---|---|
| 三键清单、管理员的清单 | ≤ 100ms | 纯库；「能不能用」有 60 秒缓存 |
| 新建、改、删 | ≤ 200ms | 一两句 SQL 加一条事件；删除前多一句「有没有会话在用」 |
| 试一下 | **单次上界 30 秒**（ADR 0007 式的例外） | 等一个真进程握手加一句回话。低频（登记时、排障时才点）；同步语义值得保（待裁点 10）。30 秒是硬超时，到点收进程。初值没有实测依据：本机关掉工具的一句回话 1.5 到 12 秒 |

数字留到实现卡记进模块卡的「实测」。

## 卡拆分

三张实现卡，T-0067 起，都排在产品负责人试用之后。后端拆「存库与管理」「Claude Code 适配器」两张：前者不依赖真助手就能独立验收（假助手走通管理的一生），后者单独对着录好的样本和真件实弹。前端不必等适配器：T-0067 的路由声明和重生成的客户端一落，T-0069 就能开工。

| 编号 | 卡 | scope（tasks.json 的字段） | 验收要点 | 依赖 |
|---|---|---|---|---|
| T-0067 | 实现：助手存库与管理（后端）。`assistants` 表与迁移、六条路由、规则、种子、`AssistantConfig`、按名字透传、两个错误码、三个事件、试一下（通用线协议这条路）、`config.ts` 放宽、测试现场的「先清后灌」、模块卡、README 的配置一节 | 见 tasks.json | 契约重生成且一致；迁移可重放；单元与集成全绿；种子不挡启动；已知串不泄漏；`pnpm verify` | T-0058、T-0065 |
| T-0068 | 实现：Claude Code 适配器（后端）。适配器的接口与登记、`launch.ts`、Claude Code 适配器与它的样本测试、假的 Claude Code、拉起器两处修正、续接与续不上、打断与停止、退出之前的话、队列那段说明补三句、真件实弹、试用指引「换成真的助手」改写、模块卡 | 见 tasks.json | 样本测试逐项相等；假的 Claude Code 走通会话的一生；真件实弹一轮的记录；既有集成测试一条断言不改；`pnpm verify` | T-0067 |
| T-0069 | 设置页的「助手」一栏（前端）。`/settings`、侧栏一项、助手行、登记和编辑对话框、试一下的结果、两步确认、失败翻译两个码、端到端 | 见 tasks.json | `pnpm --filter @nexus/web test`、`typecheck` 绿；`pnpm gate:l3` 绿；没有浏览器原生弹窗 | T-0067 |

审查卡等三张实现卡之后由编排者定。

## 实现记录（2026-12-02，T-0068）

实现卡照本文落地，落在 `modules/sessions`（`adapters.ts`、`adapter-claude.ts`、`launch.ts`、`process.ts`、`supervisor.ts`、`assistant-probe.ts`；模块卡「Claude Code 适配器」「Windows 上的拉起」两节有逐条的记法）。设计里含糊或没写到的地方，实现时取了下面这些，理由各一句：

- **接口的名字**：`AssistantAdapter` 这个名字 T-0067 已经给了助手表上「用哪一种」的编号（`assistant-rules.ts`，页面在用），接口改叫 `Adapter`、住在 `adapter.ts`、登记在 `adapters.ts`，不从模块出口转手（应用用不着它的类型）。`shared.ts` 贴着 400 行的上限，放不进去也是原因之一。
- **`prepare` 的入参多了 `contextId`**：设计只写了 `resume`，但 Claude Code 首次启动的 `--session-id` 也要会话的上下文标识；试一下没有会话，两项都不给。
- **`createParser` 多一个可选的来路**（`{ cwd?, log? }`）：工具调用摘要要把工作目录下的路径写成相对的（待裁点 12，要 cwd）；不认识的输出行要进日志（映射表「其它」一行说的），解析器自己没有日志器。
- **多一样 `interruptBeforeStop`**：「停止先打断」写在 Claude Code 那一节，理由是省在途的模型请求（真钱）；通用线协议的停止序列不改（A-64 的「本轮中断」系统条目靠进程带着工作态退出来记，先打断就没了）。缺省假。请退之前至多等 300 毫秒让它把这一轮收掉（实测 6 毫秒回、9 毫秒到）；轨迹里照实记「会话被停掉，它正在处理的那一轮被打断了，没有做完。」。关停（`stopAll`）不打断。
- **控制请求的编号带平台的前缀**（`nexus-init-`、`nexus-interrupt-`），解析器按前缀认握手回应：`handshake()` 和 `createParser()` 之间没有共享状态的地方，一个进程里只有平台在发控制请求。
- **合成的 `assistant` 行也不翻**：`is_api_error_message` 为真的是它自己的报错横幅（实测记录 H），同一句话随 result 进「代理报错」的系统条目；映射表只说了合成的 `user` 文本行不翻。
- **续不上重起的收场**：旧进程按内部重试收场——不写 stopped、不发 stopped 事件、不收检出（它一条消息都没处理过，检出是干净的）、凭据删掉重铸。规格只说「换一段空的上下文重起，只重试一次」；发一队 stopped/exited 再 started 会让订阅者以为会话停过。
- **退出之前的话记的是脱敏版**：设计说了「判了拦截就不记」，没说脱敏了记哪一版；按 A-32 的口径只有脱敏版进轨迹。实弹看到规则层的 `named-secret` 会把 `Error: …` 这类英文报错整句脱敏掉（它是「名字: 一串 ASCII」的宽式子），这一句话对这种行就没有用——全文在日志里。要不要这一条只认「拦截」的判决，请审查裁决。取的是标准错误**最后一个非空行**（设计说第一行）：它平常只有一行；多行时致命的那句在末尾（实测记录 C 的标准错误前头是不致命的「不认识的模型名」诊断）。
- **Windows 的两步**：bare 名字先经 PATH 和 PATHEXT 解析成全路径（`resolveLaunchCommand`，异步、纯文件系统、和「能不能用」共用一个解析），再由拉起器按扩展名决定经不经过 `cmd.exe /d /c`——拉起器是同步的，解析要在调它之前做；`ProcessLauncher` 的形状不变。经 cmd 起的进程请退时整棵树一起收（直系是 cmd.exe）。
- **试一下的第四句人话**「代理连不上模型：…」：设计「契约」一节列了它（「代理连不上模型：…」），T-0067 只落了三句；T-0068 靠适配器的 `notice`（`error` 为真）认出来。「还没接进来」那句只留给助手表上写着没登记的适配器那一种兜底。
- **Windows 上白名单带 `USERPROFILE`**：真件实弹带着它跑通了（2026-12-03 凌晨，数在模块卡「实测」）。
- **「就绪不超过 5 秒」怎么卡**：真件实弹里卡在从第二次起的每一次启动上（实测 2952 到 3611 毫秒，其中启动请求本身 0.5 到 0.8 秒；握手单独量 2.5 到 3.2 秒）。头一回启动只按平台自己的 60 秒上界卡、数照记：同一台机器上头一回拉起它量到过 17280 毫秒，之后十几次都是 3 秒上下，没有复现、原因没有查实（按现象猜是冷的缓存或当时机器忙）。重置那一次量到过 8401 毫秒，也是单次观察。
- **「打断多久收场」怎么量**：盯会话的实时流上「工作态为假」的 status——打断路由会抢先把库里那一位翻假，只有代理报了本轮结束、监管器再发的那一条才是真收场。这个量法先用假的 Claude Code 走通（`sessions-claude-settle.integration.test.ts`），真件实测 44 毫秒。
- **真件那段测试红的时候不摊日志的随行字段**：别的集成测试断言失败时把 warn/error 日志整行摊开（`dumpWarnings`）；真件的随行字段里可能有代理标准错误的原文，那里面什么都可能有，所以只打平台自己写的那句话（等级加 msg）。回话的正文照打（那是模型的话，至多 80 个字）。
- **Windows 上强杀之后的退出码是 1**（人停、经 `taskkill /T /F`）：实测记录「退出码怎么记」里标了未实测的那一格，现在有了；停止到落定 578 毫秒。

两处既有测试要跟着改（实现卡没有改它们，报告里说明）：

- `sessions-assistants-probe.integration.test.ts` 里「claude-code 的助手：这条路等 T-0068 的适配器，先回一句人话」那条占位断言，T-0068 接上之后必然不再成立——装了 Claude Code 的机器上它还真会去拉起 `claude`（命令写的是 `claude`、不带网关的两个变量），那条用例的命令要换成不存在的可执行文件，或者改写成「连不上模型」的断言并保证不碰真件。
- `sessions-receipts.integration.test.ts` 里 A-26 那条的白名单清单：Windows 上多了 `USERPROFILE`（设计「环境（A-26）」建议的），清单要加上它（可以按平台加）。

## 不做什么

助手的可见性按用户组分（没有提出这个需求）；每工程、每会话选模型；令牌用量和花费的统计；助手的版本表和修订号（待裁点 11）；密钥存库（待裁点 1）；平台自己做模型网关；Agent SDK（待裁点 2）；给真助手做 MCP 工具（记为升级，待裁点 7）；逐字流的输出（实测了形状，先不开）；把它的会话记录挪进数据目录；操作系统的沙盒隔离（B-017）；别的真助手（一种一个文件，以后进来）；Windows 上 `claude.ps1` 那个垫片。

## 遗留（不阻塞，记在案）

- 真助手的话和工具结果里会出现服务器上的绝对路径（待裁点 12），要一次规格勘误；图片附件现在只能给路径让它自己读，内联成内容块没有实测。
- 它自己的会话记录在服务账号的配置目录下只增不减（一段短会话 160 到 220 KB），保留期归它的 `cleanupPeriodDays`；真用起来之后看一眼磁盘。
- 一句话回话在本机走网关约 1.3 万输入令牌（单次样本）：它带着整张工具表和技能清单。说会话只留三件工具会少一些，没有量。沙盒要跑长任务时，`--max-budget-usd` 可以当保险，这篇没有用。
- 排在一条长回合后面的消息会被没响应提醒点名（映射表里说了，是实话）；嫌吵可以让适配器在投递时正在处理的那条不武装提醒。
- 被全删空之后重启，环境变量那份会回来（待裁点 9 的边）。
- 没实测的：SIGTERM 之外别的信号；Linux 上的 npm 装法；靠它自己的登录凭据的那条路；预算用尽、轮数用尽那两种结果行长什么样（一律按出错处理）。（Windows 上强杀之后的退出码 2026-12-03 量到了：1，见「实现记录」。）
- 头一回启动可能很慢：同一台机器上量到过一次 17 秒（之后都是 3 秒上下），原因没有查实；平台的启动上界是 60 秒，够用，但第一次点「启动」的人要等。重置那一次量到过 8.4 秒，同样是单次观察。两条都记在模块卡「实测」。
- 真件实弹每跑一次，会在运行它的账号的配置目录下留下几段它自己的会话记录（平台不读不写不删，A-27），测试没有去清。

## 实测记录（2026-12-01，开发机：Windows 11、Node v24.22.3、Claude Code 2.1.318）

命令都在一个空的临时目录里跑；子进程的环境去掉了标记嵌套的变量（名字以 `CLAUDECODE`、`CLAUDE_` 开头的），其余原样。本机的 `claude` 经 `ANTHROPIC_BASE_URL` 和 `ANTHROPIC_AUTH_TOKEN` 两个环境变量接模型网关，模型是 `glm-5.4[1m]`——所以下列输出里的模型名和令牌数是这台机器的事。路径里的探测目录记作 `<探测目录>`。没有任何一行含令牌。

**A. 版本与安装形态**

```
$ claude --version
2.1.318 (Claude Code)
```

npm 全局装法：`%APPDATA%\npm\` 下三个垫片 `claude`（sh）、`claude.cmd`、`claude.ps1`，PATH 上没有 `claude.exe`。`claude.cmd` 的正文是 `"%dp0%\node_modules\@anthropic-ai\claude-code\bin\claude.exe"   %*`。

**B. 帮助里的原文（节选，`claude --help` 共 313 行）**

```
-p, --print                           Print response and exit (useful for
                                      pipes). Note: The workspace trust dialog
                                      is skipped when Claude is run in
                                      non-interactive mode (via -p, or when
                                      stdout is not a TTY, e.g. piped or
                                      redirected output). Only use this in
                                      directories you trust. Settings files
                                      that fail validation are silently
                                      ignored in this mode (no error dialog is
                                      shown).
--output-format <format>              Output format (only works with --print):
                                      "text" (default), "json" (single
                                      result), or "stream-json" (realtime
                                      streaming) (choices: "text", "json",
                                      "stream-json")
--input-format <format>               Input format (only works with --print):
                                      "text" (default), or "stream-json"
                                      (realtime streaming input) (choices:
                                      "text", "stream-json")
-v, --verbose                         Override verbose mode setting from
                                      config
-r, --resume [value]                  Resume a conversation by session ID or
                                      name, or open interactive picker with
                                      optional search term
--session-id <uuid>                   Use a specific session ID for the
                                      conversation (must be a valid UUID)
--no-session-persistence              Disable session persistence - sessions
                                      will not be saved to disk and cannot be
                                      resumed (only works with --print)
--model <model>                       Model for the current session. Provide
                                      an alias for the latest model (e.g.
                                      'fable', 'opus', or 'sonnet') or a
                                      model's full name.
--effort <level>                      Effort level for the current session
                                      (low, medium, high, xhigh, max)
--permission-mode <mode>              Permission mode to use for the session
                                      (choices: "acceptEdits", "auto",
                                      "bypassPermissions", "manual",
                                      "dontAsk", "plan")
--permission-prompts <target>         Who answers permission prompts with
                                      --print: "host" (the SDK host or
                                      --permission-prompt-tool) or "none"
                                      (nobody: anything that would prompt is
                                      denied automatically; the permission
                                      mode still decides everything else)
                                      (choices: "host", "none", default:
                                      "host")
--allowedTools, --allowed-tools <tools...>
                                      Comma or space-separated list of tool names to allow (e.g. "Bash(git *)
                                      Edit")
--disallowedTools, --disallowed-tools <tools...>
                                      Comma or space-separated list of tool names to deny (e.g. "Bash(git *)
                                      Edit")
--tools <tools...>                    Specify the list of available tools from
                                      the built-in set. Use "" to disable all
                                      tools, "default" to use the default set,
                                      or specify tool names (e.g.
                                      "Bash,Edit,Read").
--append-system-prompt <prompt>       Append a system prompt to the default
                                      system prompt
--system-prompt <prompt>              System prompt to use for the session
--add-dir <directories...>            Additional directories to allow tool
                                      access to
--setting-sources <sources>           Comma-separated list of setting sources
                                      to load (user, project, local).
--settings <file-or-json>             Path to a settings JSON file or a JSON
                                      string to load additional settings from
--strict-mcp-config                   Only use MCP servers from --mcp-config,
                                      ignoring all other MCP configurations
--mcp-config <configs...>             Load MCP servers from JSON files or
                                      strings (space-separated)
--bare                                Minimal mode: skip hooks (…), LSP, plugin sync,
                                      attribution, auto-memory, background
                                      prefetches, keychain reads, and
                                      CLAUDE.md auto-discovery. (…) Anthropic auth is
                                      strictly ANTHROPIC_API_KEY or
                                      apiKeyHelper via --settings (OAuth and
                                      keychain are never read).
--dangerously-skip-permissions        Bypass all permission checks.
                                      Recommended only for sandboxes with no
                                      internet access.
--include-partial-messages            Include partial message chunks as they
                                      arrive (only works with --print and
                                      --output-format=stream-json)
--replay-user-messages                Re-emit user messages from stdin back on
                                      stdout for acknowledgment (only works
                                      with --input-format=stream-json and
                                      --output-format=stream-json)
--max-budget-usd <amount>             Maximum dollar amount to spend on API
                                      calls (only works with --print)
Commands:
  auth                                  Manage authentication
  setup-token                           Set up a long-lived authentication token
                                        (requires Claude subscription)
```

帮助里**没有** `--append-system-prompt-file`（在线的命令行参考里有，本机这版没有）。

**C. 最小的一次（单发、文本输入）**

```
$ claude -p "只回复一个字：好" --output-format stream-json --verbose      → 退出码 0，标准输出 3 行
{"type":"system","subtype":"init","cwd":"<探测目录>","session_id":"7b565ada-7754-4d9b-bdc1-b35f47fc0893","tools":["Task","Bash","CronCreate","CronDelete","CronList","Edit","EnterWorktree","ExitWorktree","Glob","Grep","ListAgents","Monitor","NotebookEdit","Read","ReportFindings","ScheduleWakeup","SendMessage","Skill","TaskStop","ToolSearch","WebFetch","WebSearch","Workflow","Write"],"mcp_servers":[{"name":"web-reader","status":"failed","source":"user"},{"name":"zread","status":"failed","source":"user"},{"name":"local-computer","status":"pending","source":"user"},{"name":"zai-mcp-server","status":"pending","source":"user"},{"name":"web-search-prime","status":"failed","source":"user"}],"model":"glm-5.4[1m]","permissionMode":"bypassPermissions","slash_commands":[…],"terminal_slash_commands":[…],"apiKeySource":"none","claude_code_version":"2.1.318","output_style":"default","agents":[…],"skills":[…],"plugins":[…],"capabilities":[…],"analytics_disabled":true,"product_feedback_disabled":true,"uuid":"35b61ea7-…","memory_paths":{"auto":"C:\\Users\\…\\memory\\"},"original_cwd":"<探测目录>","additional_directories":[…],"messaging_socket_path":"\\\\.\\pipe\\LOCAL\\cc-msg-…","fast_mode_state":"off","fast_mode_disabled_reason":"sdk_opt_in_required","per_turn_effort_active":false,"ultrathink_available":false,"ultrathink_typed_raises":false,"view_mode":"default","powershell_path":"…"}
{"type":"assistant","message":{"id":"msg_20261201092121e1a28fe4b5144fb6","type":"message","role":"assistant","model":"glm-5.4","content":[{"type":"text","text":"好"}],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":0,"output_tokens":0},"context_management":null},"parent_tool_use_id":null,"session_id":"7b565ada-…","uuid":"c3ece5e5-…","timestamp":"2026-12-01T01:21:27.648Z"}
{"duration_api_ms":6044,"stop_reason":"end_turn","session_id":"7b565ada-…","total_cost_usd":0.06697100000000002,"usage":{"input_tokens":13328,"cache_creation_input_tokens":0,"cache_read_input_tokens":512,"output_tokens":3,"output_tokens_details":{"thinking_tokens":0},…},"permission_denials":[],"terminal_reason":"completed","fast_mode_state":"off",…,"is_error":false,"num_turns":1,"subtype":"success","api_error_status":null,"result":"好","ttft_ms":6155,"type":"result","duration_ms":6171,"uuid":"1751fe5a-…","ttft_stream_ms":758,"time_to_request_ms":129,"first_content_frame_ms":5404,"queued_turn_count":0,"result_index":0,…}
标准错误：[claude-code:unrecognized_model] {"model":"glm-5.4[1m]","query_source":"sdk"}

$ claude -p "只回复一个字：好" --output-format stream-json                           → 退出码 1，标准输出空
标准错误：Error: When using --print, --output-format=stream-json requires --verbose
```

- 第一行是 `system/init`，带会话编号。`init` 里的 `permissionMode`、`mcp_servers`、`skills`、`plugins` 来自这台机器用户级的设置——没带 `--setting-sources ""`、`--strict-mcp-config` 时它们会被带进来。
- 工具表随版本、插件和连接状态变：同一台机器上几次运行分别是 24、25、32 件。

**D. 工具调用（单发，`--permission-mode dontAsk`；4987 行）**

按顶层类型数：`system/init` 1、`system/thinking_tokens` 4973、`assistant` 7、`user` 3、`system/permission_denied` 2、`result` 1。去掉思考计数的次序（行号是原文件里的）：

```
#1548 {"type":"assistant","message":{"id":"msg_202612010922485c1d3829126a4826","type":"message","role":"assistant","model":"glm-5.4","content":[{"type":"thinking","thinking":"The user asks in Chinese: …","signature":"0e2ac85ad1244a5db254964e"}],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":0,"output_tokens":0},"context_management":null},"parent_tool_use_id":null,"session_id":"88314dba-…","uuid":"27fb3ac3-…","timestamp":"2026-12-01T01:23:05.568Z","thinking_duration_ms":15706,"thinking_display":"updates"}
#1549 {"type":"assistant","message":{"id":"msg_202612010922485c1d3829126a4826","type":"message","role":"assistant","model":"glm-5.4","content":[{"type":"tool_use","id":"call_48de606eb3a047abb56f8f6e","name":"Read","input":{"file_path":"C:\\Users\\…\\probe-t0058\\sample.txt"}}],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":0,"output_tokens":0},"context_management":null},"parent_tool_use_id":null,"session_id":"88314dba-…","uuid":"f4e95b0b-…","timestamp":"2026-12-01T01:23:06.078Z"}
#1550 {"type":"user","message":{"role":"user","content":[{"tool_use_id":"call_48de606eb3a047abb56f8f6e","type":"tool_result","content":"1\talpha\n2\tbravo\n3\tcharlie\n4\tdelta\n5\t"}]},"parent_tool_use_id":null,"session_id":"88314dba-…","uuid":"29d76062-…","timestamp":"2026-12-01T01:23:06.149Z","tool_use_result":{"type":"text","file":{"filePath":"C:\\Users\\…\\sample.txt","content":"alpha\nbravo\ncharlie\ndelta\n","numLines":5,"startLine":1,"totalLines":5}},"tool_result_meta":[{"id":"call_48de606eb3a047abb56f8f6e","permission_decision":{"decision":"accept","source":"config","reason_type":"mode"}}]}
#1551 {"type":"assistant","message":{…"content":[{"type":"tool_use","id":"call_15dc3379556d4ebbb8bc9d5e","name":"Write","input":{"file_path":"C:\\Users\\…\\out.txt","content":"done"}}]…},"session_id":"88314dba-…",…}
#1552 {"type":"system","subtype":"permission_denied","tool_name":"Write","tool_use_id":"call_15dc3379556d4ebbb8bc9d5e","decision_reason_type":"mode","message":"Permission to use Write has been denied because Claude Code is running in don't ask mode. IMPORTANT: You *may* attempt to accomplish this action using other tools that might naturally be used to accomplish this goal, …","uuid":"71b80567-…","session_id":"88314dba-…"}
#1553 {"type":"user","message":{"role":"user","content":[{"type":"tool_result","content":"Permission to use Write has been denied because Claude Code is running in don't ask mode. …","is_error":true,"tool_use_id":"call_15dc3379556d4ebbb8bc9d5e"}]},"parent_tool_use_id":null,"session_id":"88314dba-…",…,"tool_use_result":"Error: Permission to use Write has been denied …","tool_result_meta":[{"id":"call_15dc3379556d4ebbb8bc9d5e","non_execution_kind":"permission-rule","permission_decision":{"decision":"reject","source":"config","reason_type":"mode"}}]}
#4243 {"type":"assistant",…"content":[{"type":"tool_use","id":"call_a0244865b65d40959073fd50","name":"Bash","input":{"command":"wc -l sample.txt; printf 'done' > out.txt && wc -c out.txt","description":"Count lines in sample.txt and write \"done\" to out.txt"}}]…}      ← Write 被拒之后它改试 Bash
#4244 {"type":"system","subtype":"permission_denied","tool_name":"Bash","tool_use_id":"call_a0244865b65d40959073fd50","decision_reason_type":"mode","message":"Permission to use Bash has been denied because Claude Code is running in don't ask mode. …",…}
#4986 {"type":"assistant",…"content":[{"type":"text","text":"两件事只完成了一件，如实汇报：…"}]…}
#4987 {"duration_api_ms":59659,"stop_reason":"end_turn","session_id":"88314dba-…","total_cost_usd":0.24187999999999998,"usage":{…},"permission_denials":[{"tool_name":"Write","tool_use_id":"call_15dc3379556d4ebbb8bc9d5e","tool_input":{"file_path":"C:\\Users\\…\\out.txt","content":"done"}},{"tool_name":"Bash","tool_use_id":"call_a0244865b65d40959073fd50","tool_input":{…}}],"terminal_reason":"completed",…,"is_error":false,"num_turns":4,"subtype":"success",…,"result":"两件事只完成了一件，如实汇报：…",…}
```

- 一个内容块一行 `assistant`；一轮里几次模型往返合在一个 `result` 里（`num_turns` 是 4）。`stop_reason` 在 `assistant` 行里是空的，不能靠它判一轮完没完。
- `out.txt` 没有被写出来。

**E. 常驻进程、多轮（`-p --input-format stream-json --output-format stream-json --verbose`）**

```
+825ms   [写] {"type":"user","message":{"role":"user","content":"只回复一个字：好"}}
+2525ms  [读] {"type":"system","subtype":"init","cwd":"<探测目录>","session_id":"bc9cc6b4-5495-4c26-b08d-c5c21eccd329",…,"permissionMode":"bypassPermissions",…}
+3946ms  [读] {"type":"assistant","message":{"id":"msg_202612010929327f25554b688d4cf1","type":"message","role":"assistant","model":"glm-5.4","content":[{"type":"text","text":"好"}],…},"parent_tool_use_id":null,"session_id":"bc9cc6b4-…",…}
+3998ms  [读] {"type":"result",…,"is_error":false,"num_turns":1,"subtype":"success",…,"result":"好",…,"result_index":0}
+5011ms  [写] {"type":"user","message":{"role":"user","content":"我上一句让你回复的是什么？原样答出来，不要加别的字。"}}
+5046ms  [读] {"type":"system","subtype":"init","cwd":"<探测目录>","session_id":"bc9cc6b4-5495-4c26-b08d-c5c21eccd329",…}      ← 每轮再发一次
+8095ms  [读] {"type":"assistant",…"content":[{"type":"thinking","thinking":"…their previous message was \"只回复一个字：好\"…","signature":"cdc5f8be1b024051a2358360"}],…}
+8130ms  [读] {"type":"assistant",…"content":[{"type":"text","text":"好"}],…}
+8146ms  [读] {"type":"result",…,"usage":{"input_tokens":66,"cache_read_input_tokens":13824,"output_tokens":78,…},…,"is_error":false,"num_turns":1,"subtype":"success",…,"result":"好",…,"result_index":1}
+8661ms  [关标准输入]
+8758ms  [进程退出] code=0
```

- 同一个进程里第二轮记得第一轮。`result_index` 每轮加一。
- **不给输入就没有 `init`**：先起进程、什么都不写，150 秒零行输出。所以 `init` 不能当启动时的就绪。

**F. 握手与打断（同一个常驻进程）**

```
+12ms    [写] {"type":"control_request","request_id":"probe-init-1","request":{"subtype":"initialize"}}
+495ms   [读] {"type":"control_response","response":{"subtype":"success","request_id":"probe-init-1","response":{"commands":[…54 项…],"agents":…,"output_style":…,"available_output_styles":…,"user_output_styles_dir":…,"models":…,"account":…,"pid":…,"claude_code_version":"2.1.318","current_permission_mode":…,"hook_on_failure_supported":…,"feedback_mode":…,"analytics_disabled":…,"remote_control_auto_enable":…,"remote_control_auto_connect_default":…,"remote_control_available":…,"remote_control_auto_on_by_default":…,"ide_rc_auto_enable_gate":…,"fast_mode_state":…,"fast_mode_disabled_reason":…,"session_state":…,"capabilities":[…]}}}
+2514ms  [写] 一条要它把一句话重复 60 遍的消息
+2570ms  [读] {"type":"system","subtype":"init","session_id":"17708a32-bbff-4d98-a700-a64c3ce6b76f",…}
+8514ms  [写] {"type":"control_request","request_id":"probe-interrupt-1","request":{"subtype":"interrupt"}}
+8520ms  [读] {"type":"control_response","response":{"subtype":"success","request_id":"probe-interrupt-1","response":{"still_queued":[]}}}
+8525ms  [读] {"type":"user","message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user]"}]},"parent_tool_use_id":null,"session_id":"17708a32-…","uuid":"cb606693-…","timestamp":"…"}
+8529ms  [读] {"type":"result","duration_ms":6004,"duration_api_ms":0,"stop_reason":null,"session_id":"17708a32-…","total_cost_usd":0,"usage":{…全 0…},"permission_denials":[],"terminal_reason":"aborted_streaming",…,"is_error":true,"num_turns":2,"subtype":"error_during_execution","errors":["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null"],"queued_turn_count":0,"result_index":0,"uuid":"93e809e4-…"}
+9344ms  [写] {"type":"user","message":{"role":"user","content":"只回复一个字：好"}}
+9379ms  [读] {"type":"system","subtype":"init","session_id":"17708a32-…",…}
+11006ms [读] {"type":"assistant",…"content":[{"type":"text","text":"好"}],…}
+11047ms [读] {"type":"result",…,"is_error":false,"num_turns":1,"subtype":"success",…,"result":"好",…,"result_index":1}
+11548ms [关标准输入] → +11645ms [进程退出] code=0
```

- 握手不等第一条消息就有回应；`response` 里有 `account`、`pid`，这一行不落库。
- 打断之后进程留着，下一轮照常；那一轮的结果行没有 `result` 字段。

**G. 续接与编号**

```
$ claude -p "我最早让你只回复哪一个字？原样答出来，不要加别的字。" --resume bc9cc6b4-5495-4c26-b08d-c5c21eccd329 … < /dev/null
  → 退出码 0；init 的 session_id 是 bc9cc6b4-…；答「好」
  （换到子目录里再跑一次：同样接得上，init 的 cwd 是子目录，另建了一个项目文件夹）

$ claude -p "只回复一个字：甲" --session-id 40cf84e3-7d7e-46a7-9fe4-eeccdd5f4a9a …        → 退出码 0，答「甲」
$ claude -p "我上一句让你回复的是哪个字？…" --session-id 40cf84e3-7d7e-46a7-9fe4-eeccdd5f4a9a …   → 退出码 1，标准输出空
  标准错误：Error: Session ID 40cf84e3-7d7e-46a7-9fe4-eeccdd5f4a9a is already in use.

$ claude -p "只回复一个字：好" --resume f312c307-b982-45d9-b571-19c79467fbaf …            → 退出码 1
  标准错误：No conversation found with session ID: f312c307-b982-45d9-b571-19c79467fbaf
  标准输出（一行，没有 init）：
  {"type":"result","subtype":"error_during_execution","duration_ms":0,"duration_api_ms":0,"is_error":true,"num_turns":0,"stop_reason":null,"session_id":"f312c307-b982-45d9-b571-19c79467fbaf","total_cost_usd":0,"permission_denials":[],"uuid":"55b768b1-…","errors":["No conversation found with session ID: f312c307-b982-45d9-b571-19c79467fbaf"],"result_index":0}
```

**H. 认证不通（子进程环境里去掉令牌）**

```
→ 退出码 1，标准输出 3 行
{"type":"system","subtype":"init",…,"apiKeySource":"none",…}
{"type":"assistant","message":{"diagnostics":null,"id":"a2f49d65-b6dd-40e2-aaea-21b13b2c0b77","container":null,"model":"<synthetic>","role":"assistant","stop_details":null,"stop_reason":"stop_sequence","stop_sequence":"","type":"message","content":[{"type":"text","text":"Not logged in · Please run /login"}],"context_management":null},"parent_tool_use_id":null,"session_id":"a13103de-…","uuid":"ce8eb08b-…","timestamp":"…","error":"authentication_failed","is_api_error_message":true}
{"duration_api_ms":0,"stop_reason":"stop_sequence","session_id":"a13103de-…","total_cost_usd":0,"permission_denials":[],"terminal_reason":"api_error",…,"is_error":true,"num_turns":1,"subtype":"success","api_error_status":null,"result":"Not logged in · Please run /login","type":"result","duration_ms":170,…,"result_index":0}
```

`subtype` 是 `success`，靠的是 `is_error` 和 `terminal_reason`。

**I. 会不会停下来等人（`acceptEdits`，让它跑 `node -e "console.log(1+1)"`）**

```
不带 --permission-prompts（外套 90 秒超时）→ 11.5 秒正常收场，退出码 0，没有卡住
{"type":"system","subtype":"permission_denied","tool_name":"Bash","tool_use_id":"call_bbfabca068264517ad93dcac","decision_reason_type":"other","decision_reason":"This command requires approval","message":"This command requires approval…",…}
{"type":"user",…,"content":[{"type":"tool_result","content":"This command requires approval","is_error":true,"tool_use_id":"call_bbfabca068264517ad93dcac"}],…,"tool_use_result":"Error: This command requires approval","tool_result_meta":[{"id":"call_bbfabca068264517ad93dcac","non_execution_kind":"user-rejected","permission_decision":{"decision":"reject","source":"config"}}]}

带 --permission-prompts none → 同样自动拒绝，41 毫秒
{"type":"system","subtype":"permission_denied","tool_name":"Bash",…,"decision_reason_type":"asyncAgent","decision_reason":"no approval surface in this session; permission request denied automatically","message":"Permission for this tool use was denied. It requires approval, and this session has no approval surface — nobody can answer a permission prompt here — so it was denied automatically. The action was NOT performed; do not claim it succeeded, and do not retry it: this action, and anything else that requires approval, will be denied the same way for the rest of the session. …",…}
标准错误另有一行（标准输入是空着的管道时）：Warning: no stdin data received in 3s, proceeding without it. If piping from a slow command, redirect stdin explicitly: < /dev/null to skip, or wait longer.
```

**J. 沙盒式命令行（`--permission-mode bypassPermissions --permission-prompts none --setting-sources "" --strict-mcp-config`，标准输入接 `/dev/null`）**

```
→ 退出码 0；ok.txt 写出来了（3 字节）；node -e 的输出「2」回来了
init：permissionMode=bypassPermissions  mcp_servers=[]  skills=[18 个内置的]  agents=[内置的 5 个]  plugins=[内置的 4 个]  tools=25 件（含 Bash、Edit、Write、WebFetch、Task、EnterWorktree、CronCreate、Monitor、Workflow）
两个工具结果的 tool_result_meta：[{"id":"call_…","permission_decision":{"decision":"accept","source":"config","reason_type":"mode"}}]
```

不需要 `--dangerously-skip-permissions`；`--setting-sources ""`（空串）被接受，用户级的插件、技能、代理都不在了。

**K. 说会话式命令行（`--tools "Read,Glob,Grep" --permission-prompts none --setting-sources "" --strict-mcp-config`）**

```
→ 退出码 0；no.txt 没有被写出来；permission_denials=[]
init：permissionMode=default  tools=["Glob","Grep","Read"]  mcp_servers=[]
它的话：「…当前会话中我只有读取类工具（Read、Glob、Grep），没有 Write 或 Bash 这类可以创建文件的工具，因此无法把 "no" 写入 no.txt。这一步被跳过了，而不是做完了。」
```

**L. 拉起器（Node v24.22.3，win32；脚本照 `modules/sessions/process.ts` 的写法）**

```
A. spawn('claude', ['--version']) 不带 shell，挂了 error 监听      → close code=-4058；[error event] code=ENOENT message=spawn claude ENOENT
B. spawn('claude.cmd', ['--version']) 不带 shell                  → 同步抛：code=EINVAL message=spawn EINVAL
C. spawn('claude', ['--version']) 带 shell:true                   → code=0，stdout "2.1.318 (Claude Code)"（Node 另印一条 DEP0190 弃用警告）
D. spawn('cmd.exe', ['/c', 'claude', '--version'])                → code=0，stdout "2.1.318 (Claude Code)"
E. 同 A，不挂 error 监听（拉起器现在的写法）                        → 未捕获异常 code=ENOENT message=spawn claude ENOENT；close 事件没来，20 秒超时
```

参数经 `cmd.exe /c` 再经一个和 `claude.cmd` 同构的 `.cmd`（`%*`）到达子进程：

```
空串参数            → ["--tools","","--setting-sources",""]            完好
带空格、无元字符     → ["--append-system-prompt","两个 空格 的词"]        完好
带 ASCII 双引号      → ["--append-system-prompt","say \"hi\" now"]      完好
带 & < >            → ["--append-system-prompt","a & b < c > d"]       完好
带 %                → ["--append-system-prompt","100% done"]           完好
带 ^ ( )            → ["--append-system-prompt","a ^ b (c)"]           完好
带换行（只经 cmd.exe）→ ["--append-system-prompt","line one"]           第二行丢了
```

真跑一次：系统提示是两行（第二行 `蓝鲸 "42" <x> & 'y' 100%`）→ 模型说「那行字本身并没有写出来」，换行处断了；改成一行 → 回复逐字等于 `蓝鲸 "42" <x> & 'y' 100%`。

**M. MCP 工具（`--mcp-config <文件>` 加 `--strict-mcp-config`；服务器是一个约 70 行的 Node 脚本）**

```
init：mcp_servers=[{"name":"nexus","status":"connected","source":"dynamic"}]
#54 {"type":"assistant",…"content":[{"type":"tool_use","id":"call_165a59e80a824d05936a59cf","name":"ToolSearch","input":{"query":"select:mcp__nexus__submit_receipt","max_results":1}}],…}      ← 先找出延迟加载的工具
#55 {"type":"user",…,"content":[{"type":"tool_result","tool_use_id":"call_165a59e80a824d05936a59cf","content":[{"type":"tool_reference","tool_name":"mcp__nexus__submit_receipt"}]}],"tool_use_result":{"matches":["mcp__nexus__submit_receipt"],"query":"select:mcp__nexus__submit_receipt","total_deferred_tools":13},…}
#77 {"type":"assistant",…"content":[{"type":"tool_use","id":"call_ea0bbb6d78a343dab6fe9fed","name":"mcp__nexus__submit_receipt","input":{"status":"done","report":"探测完成"}}],…,"tool_use_meta":[{"id":"call_ea0bbb6d78a343dab6fe9fed","display_name":"Submit Receipt","server_display_name":"nexus-receipt","tool_name":"submit_receipt"}]}
#78 {"type":"user",…,"content":[{"tool_use_id":"call_ea0bbb6d78a343dab6fe9fed","type":"tool_result","content":[{"type":"text","text":"{\"ok\":true,\"accepted\":{\"status\":\"done\",\"report\":\"探测完成\"}}"}]}],"tool_use_result":[{"type":"text","text":"{…}"}],…}
服务器一侧收到的 tools/call：{"name":"submit_receipt","arguments":{"status":"done","report":"探测完成"},"_meta":{"claudecode/toolUseId":"call_ea0bbb6d78a343dab6fe9fed","progressToken":2}}
```

我自己的服务器脚本第一次有语法错误时，`init` 里是 `{"name":"nexus","status":"failed","source":"dynamic"}`，模型收到「nexus (CONNECTION_CLOSED): "Connection closed"」。

**N. 逐字流（`--include-partial-messages`）**

```
{"type":"stream_event","event":{"type":"message_start","message":{"id":"msg_…","type":"message","role":"assistant","model":"glm-5.4","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":0,"output_tokens":0}}},"parent_tool_use_id":null,"ttft_ms":10141,"thinking_display":"updates","api_message_id":"msg_…"}
{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":""}},…}
{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"The"}},…}
…（正文是 delta.type 为 text_delta 的 content_block_delta）…
{"type":"stream_event","event":{"type":"content_block_stop","index":0},…}   {"type":"stream_event","event":{"type":"message_delta",…}}   {"type":"stream_event","event":{"type":"message_stop"},…}
之后完整的 assistant 行照样各来一遍（思考一块、正文一块）
```

**O. 环境、目录、停止**

- 照平台的白名单拼环境（没有 `USERPROFILE`、`APPDATA`、`LOCALAPPDATA`）→ 退出码 0，答「好」；连 `HOME` 也去掉 → 退出码 0，3.5 秒，答「好」。
- 它的会话记录：`~/.claude/projects/C--Users-…-probe-t0058/<会话编号>.jsonl`，几次短会话各 160 到 220 KB；设 `CLAUDE_CONFIG_DIR=<目录>` 之后落到 `<目录>/projects/…`。
- 一轮进行到一半时关标准输入（不发打断）：本轮做完出了 `result`，约 1 秒后进程退出，退出码 0。先发打断再关：退出码 1。
