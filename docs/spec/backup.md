# 规格：生产备份编排与数据地图备份来源

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-06 |
| 状态 | 定稿（Wave 1-C），作为 Slice P3 实现与独立审查依据 |
| 对应 | 变更 `docs/changes/2026-12-06-prod-face/`；旧路由 `R195`（备份清单）、`R199`（执行备份），复接 `R200`（数据路径声明 `nexus.data.json`），替代旧进程外定时器 `nexus-daily-backup.timer` 与 `nexus-registry-backup.timer`（`docs/parity/workers.md`）；待办 `B-050`、`B-013`；对接 [数据地图规格](data-map.md) DM-50、DM-51 |
| 读者 | 实现代理照它做，审查代理照它验 |

## 它管什么

管「生产数据定期且可靠地留好底、失败必留痕且醒目告警、为数据地图提供真实备份来源」这一整套能力，形成独立领域模块 `modules/backup`：

1. **工程声明数据路径的手动与每日定时备份**：依据每个发成过的启用绑定在 `deployedCommit` 上声明的 `nexus.data.json`（`DM-10` 至 `DM-14`），经服务器模块的执行器以服务登录用户身份零提权执行热备（SQLite 走在线 Backup API，普通文件原子复制，目录原子 `tar.gz` 归档），落于服务器 `<应用根目录>/<工程编号>/backups/`，并在成功校验后按路径轮换保留最近 N 份（缺省 2 份）。
2. **平台注册表与核心数据本机备份**：替代旧 `nexus-registry-backup.timer`，支持每日定时与手动触发对平台自身数据目录/数据库做 `0600` 本机隔离快照，独立轮换保留 14 代（防静默损坏超过 2 天窗口），严禁经 HTTP 下载或明文外传。
3. **落库的运行账本与失败告警（彻底修复 `B-050`）**：每次运行的成败、跳过原因、每个落点每条路径的明细、保留与修剪后的产物全部持久化到 PostgreSQL；超过 26 小时无有效备份或最近一次运行失败均显式标记并可查；所有响应、事件与报错文案严禁泄露服务器文件系统路径或凭据原文。
4. **对接 `modules/data-map` 的 `BackupSource` 槽位（`DM-50`、`DM-51`）**：提供纯读库、零网络阻塞的 `backupSummaryOf({ projectId, serverId, bindingId })`，组合根接入后 `/data-map` 页的备份列由「未接入备份」切换为真实的份数、最新时刻、超 26 小时警示与最近一次失败时刻。
5. **为定制包异地容灾（Track P6，`R196–R198`）预留洁净边界**：通过只读导出接口与 `backup.run.*` 事务事件向外部扩展暴露最新有效产物清单，通用内核不引入任何云厂商 SDK。

不管：腾讯云 COS 异地容灾推送与进度跟踪（`R196–R198`，决策 2.a 归第一条客户线定制包 Track P6，仍维持手动触发不挂自动链）；客户端数据分块快照拉取（`R201–R204`，`routes.csv` 已退役）；数据地图的测量轮与审计轮（`modules/data-map`）；在线一键恢复覆盖生产库（高危操作留待专门提案，本片只做备份与可核验产物管理）。

## 术语

| 词 | 意思 |
|---|---|
| 备份运行（Run） | 一次备份任务的顶层记录：手动触发（`manual`）或每日定时触发（`scheduled`），状态为 `running`、`succeeded`、`partial`、`failed`、`interrupted` 五者之一 |
| 备份项（Item） | 一次运行中针对某个落点的单条声明路径（或平台注册表自身）的执行记录：状态为 `succeeded`、`failed`、`skipped` 三者之一 |
| 备份产物（Artifact） | 一次成功备份项在目标位置生成的具体快照文件记录：含文件名（仅 basename，不含目录路径）、字节数、SHA-256 校验和与生命周期状态（`retained` \| `pruned`） |
| 热备 | 针对 SQLite 库文件（`.db`、`.sqlite`、`.sqlite3`、`.db3`）调用 SQLite Online Backup API 生成一致性快照，绝不对运行中的 WAL 库裸执行 `cp` |
| 保留轮换（Pruning） | 同一 `(bindingId, declaredPath)` 按新到旧只保留最近 `keepCount`（缺省 2）份有效产物；**仅在新一份校验成功后**才删除超出上限的旧份 |
| 平台本机快照（Registry Backup） | 平台自身数据库与核心状态的本机 `0600` 备份，独立保留 `registryKeepCount`（缺省 14）代，永不出本机保护域 |
| 新鲜度警线 | 26 小时（与 `data-map.md` DM-51 一致）：有备份需求却超过 26 小时无成功快照时标为陈旧（`stale: true`） |

下文的「任务书」指 `docs/charter.md`；`R`、`B` 编号见 `docs/parity/routes.csv`、`docs/parity/backlog.md`；`DM`、`RL` 编号分别见[数据地图](data-map.md)与[发布](release.md)规格。

## 要求

### 形状定义

- `BackupRun` 恰好十二个键：`{ "id": UUID, "trigger": "manual" | "scheduled", "scope": "all" | "projects" | "registry", "status": "running" | "succeeded" | "partial" | "failed" | "interrupted", "createdById": UUID | null, "startedAt": ISO时间, "finishedAt": ISO时间或空串, "succeededCount": 整数, "failedCount": 整数, "skippedCount": 整数, "totalBytes": 整数, "summary": 字符串 }`。
- `BackupItem` 恰好十一个键：`{ "id": UUID, "bindingId": UUID | null, "projectId": UUID | null, "serverId": UUID | null, "targetKind": "db" | "file" | "dir" | "registry", "declaredPath": 字符串, "status": "succeeded" | "failed" | "skipped", "sizeBytes": 整数, "artifactId": UUID | null, "reason": 字符串, "finishedAt": ISO时间 }`。
- `BackupArtifact` 恰好十三个键：`{ "id": UUID, "runId": UUID, "bindingId": UUID | null, "projectId": UUID | null, "serverId": UUID | null, "targetKind": "db" | "file" | "dir" | "registry", "declaredPath": 字符串, "fileName": 字符串, "sizeBytes": 整数, "sha256": 六十四位十六进制, "status": "retained" | "pruned", "createdAt": ISO时间, "prunedAt": ISO时间或空串 }`。
- `BackupBindingStatus` 恰好九个键：`{ "bindingId": UUID, "projectId": UUID, "serverId": UUID, "enabled": 布尔, "count": 整数, "latestAt": ISO时间或空串, "latestSize": 整数, "lastFailedAt": ISO时间或空串, "stale": 布尔 }`。
- `RegistryBackupStatus` 恰好七个键：`{ "enabled": 布尔, "count": 整数, "latestAt": ISO时间或空串, "latestSize": 整数, "lastFailedAt": ISO时间或空串, "stale": 布尔, "keepCount": 整数 }`。
- `BackupScheduleInfo` 恰好四个键：`{ "enabled": 布尔, "hour": 整数, "minute": 整数, "nextRunAt": ISO时间或空串 }`。

### 路由与总则

| 路由 | 访问级别 | 请求入参 | 成功时 |
|---|---|---|---|
| `GET /api/v1/backups/status` | admin | 无 | 200 `{ "schedule": BackupScheduleInfo, "runningRunId": UUID \| null, "bindings": BackupBindingStatus[], "registry": RegistryBackupStatus, "staleCount": 整数, "failedBindingCount": 整数, "keepCount": 整数, "staleThresholdHours": 整数 }` |
| `GET /api/v1/backups/artifacts` | admin | 查询串 `projectId`?、`serverId`?、`bindingId`?、`includePruned`?（布尔，默认假）、`limit`?（1..200，默认 100） | 200 `{ "artifacts": BackupArtifact[], "keepCount": 整数 }`，新的在前 |
| `GET /api/v1/backups/runs` | admin | 查询串 `limit`?（1..100，默认 20） | 200 `{ "runs": BackupRun[] }`，新的在前 |
| `GET /api/v1/backups/runs/{runId}` | admin | 路径参数 `runId`（UUID） | 200 `{ "run": BackupRun, "items": BackupItem[] }` |
| `POST /api/v1/backups/run` | admin | 可选严格对象 `{ "scope"?: "all" \| "projects" \| "registry", "projectId"?: UUID, "bindingId"?: UUID }` | 202 `{ "run": BackupRun }`（立即入账并在后台异步执行，不阻塞请求） |

新增错误码（其余复用 `invalid_request`、`not_found`、`auth_required`、`auth_forbidden`、`csrf_origin_mismatch`）：

| 错误码 | 状态码 | 什么时候 |
|---|---|---|
| `backup_already_running` | 409 | 已有备份运行处于 `running` 态时再次触发；`details.runningRunId` 给出当前在跑编号 |

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| BK-01 五条路由与管理级访问 | 备份模块应交出上表五条路由，访问级别均为 `admin`；**严禁任何按回环或来源地址免鉴权的例外**（定时备份走进程内 `@nexus/timers`，不走裸 HTTP 回环触发）。 | [ADR 0002](../adr/0002-模块解剖与契约管线.md) 决定 3；`R195`、`R199`；`B-013`（旧 `prod/app.py:1637-1639` 回环免鉴权） | 契约测试——五条路由 `x-auth` 全为 `admin`、无下载/删除产物路由；集成测试——未登录与普通用户打五条路由分别回 401/403，带回环转发头仍回 401 |
| BK-02 严格入参校验 | 当请求体或查询串不合形状（如同时传 `projectId` 与 `bindingId`、`scope: "registry"` 却带 `projectId`、`limit` 越界、出现表外键）时，系统应回 400 `invalid_request`，不写库、不启任务、不发事件。 | [ADR 0002](../adr/0002-模块解剖与契约管线.md) 决定 5 | 集成测试——表驱动非法入参各回 400，运行表与事件表行数不变 |
| BK-03 旧路径不保留 | 当请求打到旧路径 `/api/backup/list`、`/api/backup/run`、`/api/backup/dr-status`、`/api/backup/dr-run`、`/api/backup/dr-job`、`/api/data/pull`、`/api/data/snap_manifest`、`/api/data/snap_chunk`、`/api/data/dir_manifest` 时，内核应回 404 `not_found`（其中 DR 三条若挂载客户定制包 Track P6 则由定制包自行声明命名空间）。 | `routes.csv`；决策 2.a | 集成测试——上述旧路径在内核应用上均回 404 |
| BK-04 零路径、零凭据、零原文外泄 | 五条路由的全部响应、`BackupSource` 返回值、事件 payload 均不得出现服务器文件系统绝对路径（应用根目录、数据根目录、备份目录、临时路径）、连接档案、部署钥匙或远端命令原始 stderr/stdout。`fileName` 仅为文件名（basename），`declaredPath` 仅为声明相对路径，`reason`/`summary` 仅为平台写的人话；底层输出连同 `runId` 写入结构化日志。 | `B-010`、`B-050`、`DM-06`、`RL-06` | 契约测试——扫描五条路由响应无 `path`/`root`/`dir`/`stderr`/`stdout`/`password`/`secret`/`key`/`token` 违规字段（仅允许 `declaredPath`）；集成测试——让假执行器在 stderr 夹带服务器路径与内部主机名：接口响应与事件正文均不含之，日志含之且带 `runId` |

### 备份执行与热备安全

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| BK-05 异步触发与单飞互斥 | 当管理员调 `POST /api/v1/backups/run` 且当前无在跑任务时，系统应在单一事务内插入 `backup_runs`（`status = 'running'`）并发 `backup.run.started` 事件，立即回 202 `{ run }` 并在后台异步执行，不在 HTTP 请求路径上同步等待备份完成。通过数据库部分唯一索引（`WHERE status = 'running'`）保证全平台至多一条在途运行；撞锁时回 409 `backup_already_running` 并带 `details.runningRunId`。 | `AGENTS.md` 铁律 10；`RL-37`（库级在途互斥）；旧 `R199` 请求挂起 15–30 分钟教训（`prod/app.py:1661,1687`） | 集成测试——触发后立即 202；在跑期间并发再触发回 409 且 `details.runningRunId` 等于在跑编号；`pnpm gate:l0` 零阻塞检查通过 |
| BK-06 目标绑定与声明读取 | 执行 `projects` 或 `all` 范围备份时，系统应读取发布模块出口的全量绑定清单（`listAllBindings()`），筛选出已启用且已发成过（`enabled === true && deployedCommit !== ""`）的绑定（若请求指定了 `projectId` 或 `bindingId`，则进一步收窄；指定的 `projectId`/`bindingId` 不存在时在触发前即回 404 `not_found`）。对每条目标绑定，从工程裸仓的 `deployedCommit` 读 `nexus.data.json`（复用 `@nexus/data-map` 的 `validateDataDeclaration`）：无声明或空声明记 `skipped`；声明 `invalid` 或 git `unreadable` 记一条 `failed` 备份项并带人话原因（绝不静默跳过）。 | `DM-10` 至 `DM-14`、`R199`、`R200`、`B-050` | 集成测试——无声明绑定记 `skipped`；声明损坏或 git 超时记 `failed` 且该绑定 `lastFailedAt` 更新 |
| BK-07 零提权远端备份与热备协议 | 备份远端路径应经服务器模块 `Executor` 以连接档案登录用户身份执行平台自带常量脚本（零 `sudo`，所有路径仅经位置参数 `"$1"`… 传入，严禁拼进脚本源码）：<br>1. 备份归档位于 `<应用根目录>/<工程编号>/backups/`（与 `data/`、`releases/` 并列，发布轮换不碰它）；<br>2. 路径以 `.db`、`.sqlite`、`.sqlite3`、`.db3` 结尾且 `kind === "file"`：走 SQLite Online Backup API（`python3` `sqlite3.backup()`，无 `python3` 时回落 `sqlite3` CLI `.backup`），先写 `.tmp` 再原子 `mv` 为最终文件；<br>3. 其他 `kind === "file"`：原子 `cp -p` 到 `.tmp` 后 `mv`；<br>4. `kind === "dir"`：原子 `tar -C <父目录> -czf <tmp> -- <目录名>` 后 `mv`；<br>5. 源路径在服务器上确实不存在时（区别于权限不足），记 `skipped`（「生产侧尚无此路径」）而非静默忽略，亦不删既有好备份；权限不足、超时、连接失败或非零退出一律记 `failed`；<br>6. 成功后由脚本计算真实字节数与 SHA-256 返回平台落库。 | `R199`（`prod/app.py:1646-1697`）；`DM-14`、`DM-33`、`DM-34`；任务书 §11 条款 7 | 单元测试（脚本静态断言：无 `sudo`、参数仅经 `"$n"`、写目标仅限 `backups/`）+ 真脚本对着本地临时 SQLite WAL 库与目录运行的集成测试（验证备份出的 SQLite 可读且完整性检查 `PRAGMA integrity_check` 为 `ok`） |
| BK-08 成功后才轮换修剪 | 当一条 `(bindingId, declaredPath)` 的新快照校验成功并落入 `backup_artifacts`（`status = 'retained'`）后，系统应将该 `(bindingId, declaredPath)` 下超过保留份数 `keepCount`（环境变量 `BACKUP_KEEP_COUNT`，缺省 2，范围 1..30）的最旧产物在远端删除，并在库中将其标记为 `status = 'pruned'`、`pruned_at = now`。**当新备份失败或跳过时，严禁删除任何既有 `retained` 产物**，且远端脚本必须清理本次残留的 `.tmp` 文件。 | `R199`（`prod/app.py:1347,1669-1671,1695-1697` 每库留 2 份）；防止失败顶掉好备份 | 集成测试——连续成功 3 次（`keepCount=2`）：前 2 份留存，第 1 份变 `pruned`；第 4 次注入失败：留存的 2 份毫发无损，`lastFailedAt` 更新为第 4 次时刻 |
| BK-09 平台注册表与配置本机备份 | 当运行范围为 `all` 或 `registry` 且本机备份已启用时，系统应在平台本机 `<BACKUP_ROOT>/registry/`（目录权限 `0700`，文件权限 `0600`）生成带时间戳的平台核心状态快照，校验文件可读且非空后落入 `backup_artifacts`（`targetKind = 'registry'`、`bindingId = null`），并按 `registryKeepCount`（环境变量 `BACKUP_REGISTRY_KEEP_COUNT`，缺省 14，范围 1..90）轮换修剪旧份；若源文件校验损坏或导出失败，仍记为 `failed` 备份项且不删除既有好快照。**严禁提供任何下载平台本机快照的 HTTP 路由。** | `workers.md`（`tools/ops/nexus-registry-backup-run.py` 14 代轮换与 `0600` 本机隔离铁律）；`B-004` | 集成测试——触发 `scope: "registry"` 后本地生成 `0600` 文件、校验 SHA-256 并落库；连跑 3 次（`registryKeepCount=2`）留 2 份；注入损坏源记 `failed` 且好快照不删 |

### 定时调度、重启对账与进程生命周期

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| BK-10 进程内每日定时调度 | 当 `BACKUP_AUTO_ENABLED` 为真（缺省真）时，备份模块应在启动后经 `@nexus/timers` 预约下一次每日定时执行（默认 `04:33`，可通过 `BACKUP_SCHEDULE_HOUR`、`BACKUP_SCHEDULE_MINUTE` 配置），触发 `trigger = 'scheduled'`、`scope = 'all'` 运行，并在每次运行收场后自动预约下一日；若到达触发时刻已有手动任务在跑，记录告警日志并顺延至下一日，不重叠执行。定时器必须 `unref` 并在平台关停时清除。 | `workers.md`（`nexus-daily-backup.timer` 04:33）；`B-013`；任务书 §11 条款 15 | 集成测试（注入假时钟与假定时器）——拨表至 `04:33` 自动起一轮并落库；已有手动任务在跑时拨表跳过不冲突；关停后定时器队列为空 |
| BK-11 启动对账与优雅关停 | 平台启动听端口之前，`backup.service.reconcileAtBoot()` 应将上次进程异常退出遗留的 `status = 'running'` 运行行置为 `interrupted`（填 `finished_at` 与人话原因、发 `backup.run.interrupted` 事件），确保不会永久锁死单飞互斥。平台关停时，`backup.service.shutdown()` 应清除定时器、中止在跑远端命令并至多等待 2 秒，不留僵尸进程。 | `RL-51`、`DJ-55` 同款重启对账；任务书 §11 条款 15 | 集成测试——直写一条 `running` 行后重启装配：启动完成前该行变为 `interrupted`，随后可立即触发新备份；关停测试断言定时器清空且命令中止 |

### 失败留痕、新鲜度告警（`B-050`）与 `data-map` 接入（`DM-50`、`DM-51`）

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| BK-12 失败必留痕与终态归类 | 一次运行收场时应按明细计数确定终态：`failedCount === 0` 为 `succeeded`；`succeededCount > 0 && failedCount > 0` 为 `partial`；`succeededCount === 0 && failedCount > 0` 为 `failed`（即使全部绑定均因连不上或没配钥匙失败，运行行与每条失败项也必须完整落库）。重启进程后，历史运行、产物与最近失败时刻全部保留。 | `B-050`（台账 BUG-2026-10-31-4 连败五夜零告警、旧接口失败不留记录） | 集成测试——全成、半成半败、全败三类场景终态准确；重启应用后 `GET /api/v1/backups/status` 与 `runs` 原样可读 |
| BK-13 26 小时新鲜度警线 | `GET /api/v1/backups/status` 应对每条启用且已发成过的绑定计算 `stale`：当 `count === 0` 或 `now - latestAt > 26 小时`（`BACKUP_STALE_HOURS`，缺省 26）时 `stale` 为真，否则为假；`staleCount` 汇总 `stale === true` 的绑定数，`failedBindingCount` 汇总「存在失败记录且 `lastFailedAt > latestAt`（或从未成功）」的绑定数。 | `B-050`、`DM-51`（`prod.html:815-817` 26 小时红点线） | 单元测试（纯函数表驱动：2 小时前、26 小时零 1 秒前、0 份、先败后成、先成后败）+ 集成测试 |
| BK-14 对接 `data-map` 的 `BackupSource` 槽位 | 备份模块应导出 `service.backupSummaryOf(input: { projectId, serverId, bindingId }): Promise<BackupSummary>`，其返回严格匹配 `@nexus/data-map` 的 `BackupSummary` 四键：`count`（该绑定 `status = 'retained'` 产物数）、`latestAt`（最新保留产物时刻，无则空串）、`latestSize`（最新成功运行中该绑定保留产物的字节之和，无则 0）、`lastFailedAt`（该绑定最近一条 `status = 'failed'` 备份项的时刻，无则空串）。该方法**仅读本模块数据库表**，不连服务器、不跑 git；组合根将其注入 `wireDataMap` 的 `backup` 槽位。 | `DM-30`、`DM-50`、`DM-51`；`modules/data-map/shared.ts:38-42` | 集成测试——组合根接通后调用 `GET /api/v1/data-map`：落点 `backup` 不再为 `null`；刚跑完为 `{ count, latestAt, latestSize, lastFailedAt: "" }`；注入失败后再读 `lastFailedAt` 出现；读数据地图时执行器调用数为 0 |
| BK-15 绑定删除与历史保留 | 当某条部署绑定或工程被删除时，`backup_runs`、`backup_items`、`backup_artifacts` 的历史审计记录应保留（只存 UUID，不对 `deploy_bindings`/`projects`/`servers` 建外键阻塞删除），且已删绑定不再计入 `GET /api/v1/backups/status` 的活跃绑定清单。 | `RL-59`、`FB-07`（历史活得比工程/绑定久，不阻塞工程删除） | 集成测试——备份完成后删除工程与绑定：删除不被阻塞，历史 `runs`/`artifacts` 仍可查，`status.bindings` 不再含该绑定 |

### 审计事件与定制容灾对接

| 事件名 | 触发时机 | `subject` | `payload` 严格键集 |
|---|---|---|---|
| `backup.run.started` | 新备份运行落库为 `running` | `runId` | `runId`、`trigger`、`scope`、`actorId`（定时触发时为 `null`） |
| `backup.run.succeeded` | 运行以 `succeeded` 收场 | `runId` | `runId`、`trigger`、`scope`、`succeededCount`、`skippedCount`、`totalBytes` |
| `backup.run.partial` | 运行以 `partial` 收场 | `runId` | `runId`、`trigger`、`scope`、`succeededCount`、`failedCount`、`skippedCount`、`totalBytes` |
| `backup.run.failed` | 运行以 `failed` 收场 | `runId` | `runId`、`trigger`、`scope`、`failedCount`、`skippedCount` |
| `backup.run.interrupted` | 启动对账将残留 `running` 置为 `interrupted` | `runId` | `runId`、`trigger`、`scope` |

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| BK-16 五类事件与同事务 | 系统应在上表时机与对应运行状态写库同一事务内发出事件（`source: "backup"`，手动触发带 `traceId`，定时与对账不带），payload 严禁带路径、凭据或原始 stderr。 | [ADR 0002](../adr/0002-模块解剖与契约管线.md) 决定 6；`B-011`、`BK-04` | 单元测试（事件名过 `eventName`、payload 严检）+ 集成测试（仓储抛错回滚后事件不多） |
| BK-17 定制容灾扩展点（Track P6） | 备份模块出口应提供只读方法 `service.listLatestRetainedArtifacts()`（返回每个 `(bindingId, declaredPath)` 最新一份 `retained` 产物元数据，**不含 `registry` 类原始凭据快照**），供客户定制包（Track P6，COS 异地容灾 `R196–R198`）在管理员手动触发时读取并上传，通用内核自身绝不自动触发异地推送。 | 决策 2.a；`prod/app.py:1698-1701`（异地 DR 仅手动推）；`nexus-registry-backup-run.py:14-15`（本机凭据不离本机保护域） | 单元测试——`listLatestRetainedArtifacts()` 仅含工程最新保留产物、绝不含 `registry` 类型产物 |

### 页面与端到端

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| BK-18 备份运维面板与 `/data-map` 联动 | 管理员在 `/prod`（或独立 `/backups` 子面板）能看到：整体新鲜度概览（陈旧数、失败落点数、定时计划与下次运行时间）、每个落点的备份状态行（份数、最新时刻、超 26 小时警示徽标、最近失败时刻）、平台本机快照状态行、最近运行历史（可展开查看逐项明细与失败人话原因）、以及「立即备份」按钮（触发 `POST /api/v1/backups/run`，运行中禁用并轮询状态至收场，409 冲突与 500 失败常显 `Notice`，无原生弹窗）。同时 `/data-map` 页的备份列自动展示真实备份份数、新鲜度警示与最近失败行。 | `B-050`、`DM-50`、`DM-51`、`prod.html:811-842`；[ADR 0004](../adr/0004-视觉语言.md) | 端到端——管理员在 `/prod` 点「立即备份」触发假执行器备份，看到运行完成与产物清单，切换 `/data-map` 看到从「还没有备份」变为「1 份 · 最新 …」；注入失败后再跑看到两页同时常显最近失败时刻；430px 窄屏无横向溢出 |

## 旧系统的做法与教训

读的是旧仓 `server/nexus_server/prod/app.py`（1343–1702 行）、`tools/ops/nexus-daily-backup-run.py`、`tools/ops/nexus-registry-backup-run.py`、`server/web/prod.html`（811–842 行）。

- **夜备连败五夜零告警（`B-050`）**：旧 `nexus-daily-backup.service` 内联单行脚本手工誊抄丢单引号，导致连续 5 晚秒败；而旧 `POST /api/backup/run` 的结果只返回给调用方、从不落库，页面只看目录里残留的旧文件，毫无失败痕迹（BUG-2026-10-31-4）。新版将运行、明细、失败时刻全部落库，26 小时警线与最近失败行双常显。（→ BK-12、BK-13、BK-14）
- **回环免鉴权漏洞（`B-013`）**：旧 `R199` 为照顾 systemd 定时器对回环免鉴权，放宽了信任边界。新版改由进程内 `@nexus/timers` 调度，HTTP 接口一律要求管理员会话。（→ BK-01、BK-10）
- **同步等待 15–30 分钟与 `sudo` 拼接注入面**：旧 `R199` 在请求里同步跑 `timeout=900`/`1800` 子进程并拼字符串进 `sudo python3 -c`。新版异步 202 返回 + 库级单飞锁 + 零 `sudo` 常量脚本 + 位置参数传参。（→ BK-05、BK-07）
- **注册表本机备份与 14 代留存**：旧 `nexus-registry-backup-run.py` 补上了「权威配置被意外覆写后无恢复点」的致命缺口，并立下「`0600` 仅留本机、留 14 代、损坏也标红告警、绝不推云端」四条铁律。（→ BK-09、BK-17）

## 明确不做的

- 不在通用内核集成腾讯云 COS 等特定云厂商 SDK（`R196–R198` 归定制包 Track P6）。
- 不做通过 HTTP 下载备份文件或在线一键覆盖恢复生产库（数据导出归 `data-jobs`，高危恢复另立变更提案）。
- 不做客户端增量分块快照拉取（`R201–R204` 已随本机端退役）。
- 不把工程备份和异地容灾串成一条自动链（遵循「自动推云可能把坏数据覆写远端好副本」的实弹教训）。
