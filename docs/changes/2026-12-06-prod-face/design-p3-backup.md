# 设计 P3：备份编排模块（`modules/backup`）与数据地图 `BackupSource` 接线

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-06 |
| 状态 | 定稿（Wave 1-C），供 Wave 2 后端与前端实现卡并行开工 |
| 对应的规格 | [规格：生产备份编排与数据地图备份来源](../../spec/backup.md)（`BK-01` 至 `BK-18`）；对接 [数据地图规格](../../spec/data-map.md) `DM-50`、`DM-51` |
| 读者 | Wave 2 P3 后端实现代理、P3 前端实现代理、独立审查代理 |
| 跟着 | [proposal.md](proposal.md)、[设计 13（数据地图）](../2026-11-26-dev-face/design-13-data-map.md)、[ADR 0002](../../adr/0002-模块解剖与契约管线.md)、[ADR 0004](../../adr/0004-视觉语言.md)、[ADR 0006](../../adr/0006-模块之间的三种关系.md)、[`modules/data-map/module.md`](../../../modules/data-map/module.md) |

行为以 `docs/spec/backup.md` 为准。本文定义独立模块 `modules/backup` 的全部契约、三张数据库表、零提权远端热备脚本、平台本机 `0600` 注册表快照、每日 `@nexus/timers` 调度、组合根接入 `modules/data-map` 的 `BackupSource` 槽位以及 `/prod` 备份运维面板设计。

## 目标与非目标

- **目标**：
  1. 新建 `modules/backup`（5 条 `admin` 路由、3 张表 `backup_runs` / `backup_items` / `backup_artifacts`、5 类 EventLog 事件、每日定时调度 + 启动对账 + 优雅关停）；
  2. 提供零 `sudo`、参数位置传入的远端热备与归档脚本（SQLite Online Backup API / 普通文件原子复制 / 目录原子 `tar.gz` / 成功后按保留份数修剪）以及可编排的假备份服务器（供单元测试、集成测试与端到端复用）和真脚本对着本地临时 SQLite WAL 库跑的探测集成测试；
  3. 提供平台本机 `0600` 注册表/状态快照（14 代轮换，不经 HTTP 暴露）；
  4. 将 `backup.service.backupSummaryOf` 直接接入 `apps/api/src/compose.ts` → `wireDataMap(..., { backup })`，使 `/data-map` 备份列自动亮灯并彻底修复 `B-050`；
  5. 为第一条客户线定制包（Track P6，COS 异地容灾 `R196–R198`）导出只读接口 `listLatestRetainedArtifacts()`。
- **非目标**：不在内核集成腾讯云 COS SDK、不提供 HTTP 下载备份文件或在线一键覆盖恢复、不设回环免鉴权触发入口（`B-013`）。

## 模块边界与依赖方向

```
管理员浏览器 ──cookie──▶ accessGuard(admin) ──▶ modules/backup（5 条路由）
                                                  ├─ 写：backup_runs / backup_items / backup_artifacts
                                                  ├─ 写：EventLog.emit（backup.run.*，同事务）
                                                  ├─ 只读依赖：@nexus/deploy（listAllBindings, dataRootOf, projectDirOf）
                                                  ├─ 只读依赖：@nexus/servers（connectionOf, factsOf, Executor）
                                                  ├─ 只读依赖：@nexus/projects（GitRunner, projectRepoPath）
                                                  ├─ 只读依赖：@nexus/data-map（validateDataDeclaration, DATA_DECLARATION_FILE, looksLikeDatabase, BackupSummary）
                                                  ├─ 定时器：@nexus/timers（每日 04:33 定时 + unref + 关停清）
                                                  └─ 出口只读查询：backupSummaryOf ──(组合根注入)──▶ wireDataMap({ backup })

平台启动顺序：… → deploy 对账 → backup.service.reconcileAtBoot() → backup.service.start() → dataMap.service.start() → 听端口
平台关停顺序：… → deploy → backup.service.shutdown() → dataMap → … → servers → queue → sessions → 关库
```

- **严格无环验证**：
  - `backup` 导入 `data-map` 出口导出的纯函数/类型（`validateDataDeclaration`、`DATA_DECLARATION_FILE`、`looksLikeDatabase`、`BackupSummary`——需在 `modules/data-map/index.ts` 补一行只增转出 `export { DATABASE_SUFFIXES, looksLikeDatabase } from "./schemas.ts";`，守住铁律 3 不伸手进内部文件），而 `data-map` 对 `backup` **零 import**；组合根（`apps/api/src/compose.ts`）先构造 `backup`，再把 `backup.service.backupSummaryOf` 作为 `BackupSource` 传进 `wireDataMap`。`pnpm run arch` 完全合规。
  - **组合根接线要点（`apps/api/src/compose.ts`、`data-map-module.ts` & `backup-module.ts`）**：
    ```ts
    const backup = wireBackup(
      {
        db: input.db,
        log: input.log,
        projectsRoot: input.projectsRoot,
        dataDir: input.dataDir,
        backupRoot: input.backupRoot,
        serversExecutor: input.serversExecutor,
        git: input.projects?.git ?? createGitRunner(),
        ...clock,
        ...(input.backup === undefined ? {} : { backup: input.backup }),
      },
      { servers, deploy: built, eventLog },
    );
    await backup.service.reconcileAtBoot();
    backup.service.start();

    const dataMapBuilt = wireDataMap(
      {
        /* 既有字段不变 */
        dataMap: {
          ...input.dataMap,
          // 测试显式传 backup: null 模拟「未接入备份」，传桩则用桩；未传时默认接真实备份模块（DM-50）。
          // null 在此处归一为 undefined 再进入 createDataMapModule，与 DataMapDeps["backup"] 类型对齐。
          backup:
            input.dataMap?.backup === null
              ? undefined
              : (input.dataMap?.backup ?? ((q) => backup.service.backupSummaryOf(q))),
        },
      },
      { servers, projects, deploy: built },
    );
    ```
  - **现有 `data-map` 集成测试零回归**：`DataMapOptions.backup` 放宽为 `DataMapDeps["backup"] | null`（`wireDataMap` 同样把 `null` 归一为 `undefined`）：`data-map-backup.integration.test.ts` 中显式传 `backup: stub` 的用例继续命中桩，验证「未接入备份（`backup: null`）」的用例传 `dataMap: { backup: null }`，确保既有 `data-map` 测试零破坏！
- **单文件 ≤ 400 行、`service.ts` ≤ 300 行拆分计划**：

| 文件 | 职责（均 ≤ 400 行） |
|---|---|
| `modules/backup/index.ts` | 唯一出口：`createBackupModule(deps)`、5 条路由绑定、导出 `backupContract`、表、脚本常量、假服务器与事件 |
| `modules/backup/routes.ts` | 5 条路由纯数据声明（铁律 5） |
| `modules/backup/schemas.ts` | 严格 Zod 形状：`backupRunSchema`、`backupItemSchema`、`backupArtifactSchema`、`backupStatusSchema`、`startBackupRequestSchema` |
| `modules/backup/codes.ts` | `backup_already_running`（409） |
| `modules/backup/events.ts` | 5 个事件名与严格 payload 校验器（`backup.run.{started,succeeded,partial,failed,interrupted}`） |
| `modules/backup/schema.ts` | 3 张表（`backup_runs`、`backup_items`、`backup_artifacts`）与约束/索引 |
| `modules/backup/repo.ts` | 全部 SQL：运行插入（靠部分唯一索引防并发）、明细写、产物写与修剪标记、`backupSummaryOf` 聚合查询、`listLatestRetainedArtifacts` |
| `modules/backup/remote.ts` | 常量脚本（`BACKUP_PATH_SCRIPT`、`PRUNE_FILES_SCRIPT`）、远端备份目录拼法 `backupDirOf(appRoot, projectId)`（`<appRoot>/<projectId>/backups`）、解析纯函数 |
| `modules/backup/registry-backup.ts` | 平台本机快照实现（`0700` 目录、`0600` 文件、先写 `.tmp` 核 SHA-256 再原子 `rename`、14 代轮换；可注入 `RegistrySnapshotWriter` 供测试与 PGlite/Postgres 适配） |
| `modules/backup/runner.ts` | 后台单飞执行器：读声明、按目标绑定逐项备份、校验成功后才修剪、写明细与终态、支持 `AbortSignal` 关停中止 |
| `modules/backup/scheduler.ts` | 基于 `@nexus/timers` 的每日定时调度（计算下一次 `hour:minute` 毫秒差、`unref`、关停清空、假时钟可拨表） |
| `modules/backup/service.ts` | 用例门面（≤ 300 行）：`status`、`listArtifacts`、`listRuns`、`getRun`、`startRun`、`backupSummaryOf`、`listLatestRetainedArtifacts`、`reconcileAtBoot`、`start`、`shutdown` |
| `modules/backup/shared.ts` | `BackupDeps`、`BackupTuning`、`DEFAULT_TUNING`、安全人话表 `sentences` |
| `modules/backup/testing/fake-backup-server.ts` | 假备份服务器（套在 `FakeExecutor` 上，识别本模块两支脚本并按编排表返回成功/不存在/权限不足/失败/超时） |
| `modules/backup/*.test.ts` | 脚本静态安全断言、输出解析、新鲜度纯函数、调度算时纯函数、保留轮换纯函数单测 |
| `modules/data-map/index.ts` | 只增 1 行出口转出：`export { DATABASE_SUFFIXES, looksLikeDatabase } from "./schemas.ts";`（铁律 3：不伸进内部文件） |

## 契约（OpenAPI 3.1）

全部路由位于 `/api/v1/backups`，访问级别一律 `admin`（**零回环免鉴权例外**，`B-013`）：

| 方法与路径 | operationId | 访问级别 | 请求入参（严格 Zod） | 成功响应 | 声明的错误状态 |
|---|---|---|---|---|---|
| `GET /api/v1/backups/status` | `getBackupStatus` | `admin` | 无 | 200 `{ schedule, runningRunId, bindings, registry, staleCount, failedBindingCount, keepCount, staleThresholdHours }` | 401, 403, 500 |
| `GET /api/v1/backups/artifacts` | `listBackupArtifacts` | `admin` | Query：`z.strictObject({ projectId?: uuid, serverId?: uuid, bindingId?: uuid, includePruned?: z.enum(["true","false"]), limit?: z.coerce.number().int().min(1).max(200) })` | 200 `{ artifacts: BackupArtifact[], keepCount: int }` | 400, 401, 403, 500 |
| `GET /api/v1/backups/runs` | `listBackupRuns` | `admin` | Query：`z.strictObject({ limit?: z.coerce.number().int().min(1).max(100) })` | 200 `{ runs: BackupRun[] }` | 400, 401, 403, 500 |
| `GET /api/v1/backups/runs/{runId}` | `getBackupRun` | `admin` | Params：`z.strictObject({ runId: uuid })` | 200 `{ run: BackupRun, items: BackupItem[] }` | 400, 401, 403, 404, 500 |
| `POST /api/v1/backups/run` | `startBackupRun` | `admin` | Body（可选）：`z.strictObject({ scope?: z.enum(["all","projects","registry"]), projectId?: uuid, bindingId?: uuid })` | 202 `{ run: BackupRun }` | 400, 401, 403, 404, 409, 500 |

- **409 冲突形状**：`{ error: { code: "backup_already_running", message, requestId, details: { runningRunId: uuid } } }`（写进 OpenAPI Schema，前端类型安全感知当前在跑编号）。
- **字段净度约束（`BK-04`）**：`BackupArtifact.fileName` 仅为文件名（如 `20261206-043300-app.db`），`declaredPath` 仅为 `nexus.data.json` 中的相对路径；响应中永不出现目录路径前缀、主机地址、SSH 账号或命令 stderr。

## 表与迁移计划

迁移文件：`apps/api/drizzle/<序号>_backup.sql`（合并队列按空位占 `0023+`，`drizzle-kit generate --name backup`）。不对 `projects`、`servers`、`deploy_bindings` 建外键，保证删除工程/绑定不被历史审计表阻塞（`BK-15`）。

```ts
export const backupRuns = pgTable(
  "backup_runs",
  {
    id: uuid("id").primaryKey(),
    /** manual | scheduled */
    trigger: text("trigger").notNull(),
    /** all | projects | registry */
    scope: text("scope").notNull(),
    /** running | succeeded | partial | failed | interrupted */
    status: text("status").notNull(),
    /** 手动触发的管理员编号；定时触发为 null。 */
    createdById: uuid("created_by_id"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    succeededCount: integer("succeeded_count").notNull().default(0),
    failedCount: integer("failed_count").notNull().default(0),
    skippedCount: integer("skipped_count").notNull().default(0),
    /** bigint 存总字节数，防大目录归档超出 32 位整数上限。 */
    totalBytes: bigint("total_bytes", { mode: "number" }).notNull().default(0),
    summary: text("summary").notNull().default(""),
  },
  (table) => [
    check("backup_runs_trigger_check", sql`${table.trigger} in ('manual', 'scheduled')`),
    check("backup_runs_scope_check", sql`${table.scope} in ('all', 'projects', 'registry')`),
    check(
      "backup_runs_status_check",
      sql`${table.status} in ('running', 'succeeded', 'partial', 'failed', 'interrupted')`,
    ),
    // 全平台单飞互斥：至多一条处于 running 态（规格 BK-05）。
    uniqueIndex("backup_runs_one_running")
      .on(sql`(1)`)
      .where(sql`${table.status} = 'running'`),
    index("backup_runs_started_at_idx").on(desc(table.startedAt), desc(table.id)),
  ],
);

export const backupItems = pgTable(
  "backup_items",
  {
    id: uuid("id").primaryKey(),
    runId: uuid("run_id")
      .notNull()
      .references(() => backupRuns.id, { onDelete: "cascade" }),
    bindingId: uuid("binding_id"),
    projectId: uuid("project_id"),
    serverId: uuid("server_id"),
    /** db | file | dir | registry */
    targetKind: text("target_kind").notNull(),
    declaredPath: text("declared_path").notNull(),
    /** succeeded | failed | skipped */
    status: text("status").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull().default(0),
    artifactId: uuid("artifact_id"),
    /** 平台写的人话，不含服务器路径与原始 stderr（规格 BK-04）。 */
    reason: text("reason").notNull().default(""),
    finishedAt: timestamp("finished_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check("backup_items_kind_check", sql`${table.targetKind} in ('db', 'file', 'dir', 'registry')`),
    check("backup_items_status_check", sql`${table.status} in ('succeeded', 'failed', 'skipped')`),
    index("backup_items_run_id_idx").on(table.runId),
    // 供 backupSummaryOf 毫秒级查询某绑定最近一次失败时刻（DM-50）。
    index("backup_items_binding_failed_idx")
      .on(table.bindingId, desc(table.finishedAt))
      .where(sql`${table.status} = 'failed'`),
  ],
);

export const backupArtifacts = pgTable(
  "backup_artifacts",
  {
    id: uuid("id").primaryKey(),
    runId: uuid("run_id")
      .notNull()
      .references(() => backupRuns.id, { onDelete: "cascade" }),
    bindingId: uuid("binding_id"),
    projectId: uuid("project_id"),
    serverId: uuid("server_id"),
    /** db | file | dir | registry */
    targetKind: text("target_kind").notNull(),
    declaredPath: text("declared_path").notNull(),
    /** 仅 basename，绝不存绝对路径（规格 BK-04）。 */
    fileName: text("file_name").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    sha256: text("sha256").notNull(),
    /** retained | pruned */
    status: text("status").notNull().default("retained"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    prunedAt: timestamp("pruned_at", { withTimezone: true }),
  },
  (table) => [
    check(
      "backup_artifacts_kind_check",
      sql`${table.targetKind} in ('db', 'file', 'dir', 'registry')`,
    ),
    check("backup_artifacts_status_check", sql`${table.status} in ('retained', 'pruned')`),
    // 供 backupSummaryOf 与保留轮换查询使用。
    index("backup_artifacts_binding_retained_idx")
      .on(table.bindingId, desc(table.createdAt))
      .where(sql`${table.status} = 'retained'`),
    index("backup_artifacts_created_at_idx").on(desc(table.createdAt), desc(table.id)),
  ],
);
```

## 远端热备脚本与本机注册表快照细节

### 1. 远端常量脚本（`modules/backup/remote.ts`）

- 所有命令统一采用 `["sh", "-c", <常量脚本>, "nexus-backup", <位置参数…>]`，零 `sudo`、零模板插值拼接路径、所有临时文件写 `<backupDir>/.tmp-<uuid>`，退出前 `trap 'rm -f -- "$TMP"' EXIT` 确保失败绝不留半成品。
- **`BACKUP_PATH_SCRIPT`** 接收 5 个位置参数：`"$1"` = `dataRoot`、`"$2"` = `backupDir`、`"$3"` = `targetKind`（`db` | `file` | `dir`）、`"$4"` = `declaredPath`、`"$5"` = `outFileName`（由本机纯函数生成，格式 `<YYYYMMDD-HHMMSS>-<安全基名>[.tar.gz]`，只含 `[A-Za-z0-9._-]`）：
  - 先判源路径是否存在与可读（复用 `data-map` 的区分规则：父目录可进且目标不存在 → 打印 `SKIP\tmissing` 退出 0；存在但不可读或祖先不可进 → 打印 `FAIL\tpermission` 退出 0）；
  - `mkdir -p -- "$2"` 确保 `<appRoot>/<projectId>/backups` 存在；
  - `db`：优先 `python3 -c 'import sqlite3,sys; s=sqlite3.connect(sys.argv[1]); d=sqlite3.connect(sys.argv[2]); s.backup(d); d.close(); s.close()' "$SRC" "$TMP"`；若远端无 `python3` 回落 `sqlite3 "$SRC" ".backup '$TMP'"`（`$TMP` 仅由校验过的 UUID 与安全文件名拼出，不含引号）；
  - `file`：`cp -p -- "$SRC" "$TMP"`；
  - `dir`：`tar -C "$(dirname -- "$SRC")" -czf "$TMP" -- "$(basename -- "$SRC")"`；
  - 成功后算 `SIZE=$(stat -Lc %s -- "$TMP")` 与 `HASH=$(sha256sum -- "$TMP" | cut -d' ' -f1)`，执行 `mv -f -- "$TMP" "$2/$5"`，输出 `OK\t$SIZE\t$HASH`。
- **`PRUNE_FILES_SCRIPT`** 接收 `"$1"` = `backupDir` 及后续待删文件名列表 `"$2"...`（仅 basename，先在脚本内校验不含 `/` 与 `..`），逐一 `rm -f -- "$1/$f"`。**仅在数据库已成功写入新 `retained` 记录之后触发**（`BK-08`）。

### 2. 平台本机快照（`modules/backup/registry-backup.ts`）

- 存放目录：`<BACKUP_ROOT>/registry/`（配置项 `BACKUP_ROOT`，缺省 `<DATA_DIR>/backups`），目录权限 `0700`，快照文件权限 `0600`（`chmod 0o600`）。
- 两种库模式自适应：
  - **进程内 PGlite 模式**：对核心控制表（或逻辑导出 SQL/归档）生成一致性快照写入 `.tmp`，校验文件非空与基本可读性后算 SHA-256 并原子 `rename`；
  - **外部 PostgreSQL 模式**：若系统存在 `pg_dump` 则异步 `spawn("pg_dump", ["--format=custom", "--file", tmpPath], { env: { ...minimalEnv, PGPASSWORD/DATABASE_URL } })`（超时 300 秒，不经 shell，口令不进命令行参数与日志）；未安装 `pg_dump` 时如实记 `failed`（「平台未找到 pg_dump 工具，无法完成数据库快照」）绝不伪造成功。
- 轮换保留 `registryKeepCount`（缺省 14 代），同样严格遵守「新快照校验成功后再修剪旧代」。

## 环境变量配置（`apps/api/src/config.ts`）

| 环境变量 | 缺省与范围 | 说明 |
|---|---|---|
| `BACKUP_ROOT` | `<DATA_DIR>/backups` | 本机注册表快照根目录（留空报错，同 `DATA_JOBS_ROOT`） |
| `BACKUP_AUTO_ENABLED` | `true`（`NODE_ENV=test` 可关） | 是否开启进程内每日定时备份 |
| `BACKUP_SCHEDULE_HOUR` | `4`（`0..23`） | 每日定时小时 |
| `BACKUP_SCHEDULE_MINUTE` | `33`（`0..59`） | 每日定时分钟（沿用旧 `04:33`） |
| `BACKUP_KEEP_COUNT` | `2`（`1..30`） | 每个 `(bindingId, declaredPath)` 远端保留份数 |
| `BACKUP_REGISTRY_KEEP_COUNT` | `14`（`1..90`） | 平台本机注册表快照保留份数 |
| `BACKUP_STALE_HOURS` | `26`（`1..720`） | 新鲜度警线小时数（与 `DM-51` 一致） |

## `BackupSource` 精确查询实现（`DM-50`、`DM-51`）

`backup.service.backupSummaryOf({ bindingId })` 仅执行两次轻量索引查询（不连服务器、不跑 `git`）：

1. 查 `backup_artifacts` WHERE `binding_id = $1 AND status = 'retained'`：
   - 得到 `count`（总保留条数）与 `latestAt`（`MAX(created_at)`）及该最新 `run_id` 下各保留产物的 `SUM(size_bytes)` 作为 `latestSize`；
2. 查 `backup_items` WHERE `binding_id = $1 AND status = 'failed'` ORDER BY `finished_at DESC` LIMIT 1：
   - 得到 `lastFailedAt`（有则 ISO 串，无则 `""`）。
3. 永远返回合法的 4 键 `BackupSummary`（未备份过的绑定返回 `{ count: 0, latestAt: "", latestSize: 0, lastFailedAt: "" }`），使 `/data-map` 清晰区分「未接入备份（`null`）」与「已接入但还没有备份（`count: 0`）」。

## 界面设计（遵循 ADR 0004）

- **挂载位置**：嵌入 `/prod` 生产管理台的「备份运维」`Panel`（组件住在 `apps/web/src/components/backup/`），复用 `@nexus/ui-kit` 的 `Panel`、`StatusBadge`、`Button`、`Notice`、`DescriptionList`、`InlineCode` 与 `formatLocalTime`、`formatSize`。
- **内容分区**：
  1. **顶部摘要与操作行**：定时计划一句（「每日 04:33 自动备份 · 下次 `<formatLocalTime>`」）、陈旧落点数与失败落点数 `StatusBadge`、主按钮「立即备份全部」（`POST /api/v1/backups/run`，运行中变为禁用态「备份进行中…」并每 3 秒轮询 `/api/v1/backups/status` 与当前运行详情直至收场；409 冲突常显提示「已有一次备份在运行」）。
  2. **落点与本机注册表状态表**：每条已部署绑定一行（工程名 + 服务器名、份数与最新时刻、超 26 小时亮 `tone="warn"`「超过一天没有备份」、有失败记录常显 `text-destructive`「最近失败：`<时间>`」），另单列一行「平台本机快照（14 代本机隔离）」。窄屏（<768px）每行自动折为卡片，零横向溢出。
  3. **最近运行历史**：可展开查看某次运行的逐项 `BackupItem`（目标路径、类型、大小、状态徽标与平台人话原因）。
- **`/data-map` 页自动生效**：`apps/web/src/components/data-map/location-block.tsx` 与 `apps/web/src/lib/data-map.ts` 已完整实现 `DM-50/51` 展示逻辑，P3 后端合入接线后 `/data-map` 无需改代码即可自动显示真实备份状态。

## Wave 2 任务拆分与验收矩阵

| 任务卡 | 严格 `scope`（互不相交） | 依赖 |
|---|---|---|
| **W2-P3-BE**（后端） | `modules/backup/**`、`modules/data-map/index.ts`（只增转出 `DATABASE_SUFFIXES` 与 `looksLikeDatabase`）、`apps/api/drizzle/*_backup.sql`、`apps/api/drizzle/meta/**`、`apps/api/src/{backup-module,data-map-module,compose,compose-types,config,contract-sources,shutdown}.ts`、`apps/api/src/backup-*.test.ts`、`packages/api-client/**` | 本设计定稿 |
| **W2-P3-FE**（前端） | `apps/web/src/components/backup/**`、`apps/web/src/lib/backup*.ts`、`apps/web/src/routes/prod.tsx`（仅挂载备份 `Panel`）、`apps/web/e2e/backup.spec.ts` | `W2-P3-BE` 契约与 `W2-P2-FE` `/prod` 壳合入 |

| 规格条款 | 单元测试 | 集成测试（PGlite + 真路由） | 契约测试 | 端到端（Playwright） |
|---|---|---|---|---|
| BK-01..04 | — | 未登/普通用户 401/403、回环头仍 401、旧路径 404、stderr 含路径不外泄 | 5 路由全 `admin`、无下载/路径/密钥字段 | — |
| BK-05..08 | 远端脚本无 `sudo`/位置参数断言、输出解析、保留轮换纯函数 | 202 异步、并发 409、热备真 SQLite WAL 完整性检验、成功修剪、失败保底不删旧份 | 409 `runningRunId` Schema | — |
| BK-09..11 | 每日定时算时纯函数 | 本机 `0600` 快照与 14 代轮换、拨表触发定时、启动对账 `interrupted`、优雅关停清定时器 | — | — |
| BK-12..17 | 新鲜度 26h 纯函数、事件名与 payload 严检、`listLatestRetainedArtifacts` 滤除 `registry` | 全成/半败/全败落库重启犹存、组合根接通 `GET /api/v1/data-map` 返回真实 `BackupSummary` 且零执行器调用、删工程不阻塞 | — | — |
| BK-18 | 前端备份状态展示纯函数 | — | — | `/prod` 点「立即备份」→ 轮询收场 → 切 `/data-map` 见真实份数与失败行；430px 窄屏适配 |
