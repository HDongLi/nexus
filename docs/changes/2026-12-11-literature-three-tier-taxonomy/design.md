# 设计：文献馆三层同心圆事项分类体系（OCEL 2.0 多锚点对象 × 企业五大业务职能域 × 五大变更意图题材）

| 项 | 内容 |
|---|---|
| 所属提案 | [`proposal.md`](proposal.md)（Wave 5A） |
| 任务卡 | `T-0125`（迁移 `0036`、`modules/literature` 三层分类与 OCEL 多锚点契约及测试）、`T-0126`（前端 `/literature` 三层分面档案柜与 Playwright E2E） |
| 关联规格与决策 | [`docs/charter.md`](../../charter.md)、[`docs/adr/0004-视觉语言.md`](../../adr/0004-视觉语言.md)、[`docs/adr/0006-模块之间的三种关系.md`](../../adr/0006-模块之间的三种关系.md)、[`docs/adr/0008-事件日志游标与唤醒.md`](../../adr/0008-事件日志游标与唤醒.md)、[`docs/research/2026-12-11-speech-act-case-literature-survey.md`](../../research/2026-12-11-speech-act-case-literature-survey.md)、[`docs/changes/2026-12-11-user-portal-reset/design.md`](../2026-12-11-user-portal-reset/design.md) |

---

## 1. 现状源码通读与七项契约事实校准

动笔前已逐行核对主干（`main` @ `2fe1c57`）后端、前端与既有测试代码，确立以下七项权威事实（实现代理严禁偏离）：

1. **迁移序号链（`apps/api/drizzle/meta/_journal.json:250-256`）**：
   - 主干最新迁移为 `idx: 35`、`tag: "0035_portal_app_category"`（共 36 条，`0000..0035`）。
   - 本变更迁移固定为 **`idx: 36`**、文件名 **`apps/api/drizzle/0036_literature_case_taxonomy.sql`**（`tag: "0036_literature_case_taxonomy"`，配套 `apps/api/drizzle/meta/0036_snapshot.json`，`prevId` 对齐 `0035_snapshot.json` 顶层 `id`）。合入后 `pnpm --filter @nexus/api migrate:check` 总计 **37 条**。
2. **门户业务域预设同构与 PGlite 单连接事务外只读继承（`modules/portal/rules.ts:12,85-110`、`modules/portal/index.ts:160`、`apps/api/src/literature-module.ts:29-68`）**：
   - `modules/portal/rules.ts` 已确立 `categoryMax: 32` 与 `validateCategory`（先拒绝 `/[\p{Cc}\u{2028}\u{2029}]/u`，再 `.trim()`，最后按 Unicode 码点校验 `0..32`），以及五大企业价值链预设：**`产品与研发`**、**`销售与合同`**、**`生产与质量`**、**`财务与人力`**、**`运营与通用`**。
   - `modules/portal/index.ts:160` 已公开导出只读可用的 `createPortalRepo`。在组合根 `apps/api/src/literature-module.ts` 中通过 `const portalRepo = createPortalRepo()` 向 `createLiteratureModule` 注入可选闭包 `resolveProjectBusinessDomain: async (projectId) => (await portalRepo.findByProjectId(input.db, projectId))?.category`——**零修改 `modules/portal/**`、零修改 `apps/api/src/compose.ts` 与 `compose-bindings.ts`**，且天然规避 `compose.ts` 中 `literature`（`L271`）早于 `portal`（`L345`）实例化的时序依赖。
   - **单连接 PGlite 防死锁铁律（对齐 `modules/portal/service.ts:79`）**：在内存 PGlite 单连接模式下，若在 `db.transaction(async (tx) => ...)` 内部使用外部 `input.db` 查询另一模块表会导致连接锁死锁。因此 `ingest.ts`（第 2 步解析 `resolvedProjectId` 后、`L225` 进事务前）与 `consumer.ts`（`drainLoop` 每条事件开启 `db.transaction` 前）**必须在事务外先行 `await resolveProjectBusinessDomain(projectId)`**，再将所得字符串传入事务内归卷，严守铁律 7「模块之间不共享事务」。
3. **存量文献馆文件行数与架构闸 `repo-*.ts` 放行规则（`packages/config/dependency-cruiser.mjs:35,110`）**：
   - 存量 `modules/literature/repo.ts` 已达 `376` 行、`schemas.ts` 已达 `364` 行、`ingest.ts` 已达 `344` 行、`index.ts` 已达 `325` 行、`correlator.ts` 为 `295` 行、`service.ts` 为 `213` 行（铁律 8：单文件 `≤ 400` 行，`service.ts ≤ 300` 行）。
   - `dependency-cruiser.mjs:35` 定义 `const REPO_FILES = "repo|repo-[a-z0-9]+"` 放行拆出的姊妹仓储访问 `drizzle-orm`。因此本设计将新增 SQL 拆入 **`modules/literature/repo-taxonomy.ts`**、新增契约 Schema 拆入 **`modules/literature/schemas-taxonomy.ts`**、纯分类与多锚点提取函数放入 **`modules/literature/taxonomy.ts`**、分面与校准用例放入 **`modules/literature/taxonomy-admin.ts`**，确保所有后端文件充裕低于 `400` 行且 `service.ts ≤ 255` 行。
4. **组合根路由自动继承与契约安全方案锁（`apps/api/src/compose-bindings.ts:174`、`contract-sources.ts:54`、`literature-contract.test.ts:21-65`）**：
   - `compose-bindings.ts:174` 整组挂载 `mods.literature.bindings`（`isProdFace` 为真时整组跳过回 `404`），`contract-sources.ts:54` 已注册 `literatureContract`。新增 `GET /api/v1/literature/facets` 与 `PATCH /api/v1/literature/cases/{caseId}/taxonomy` 加入 `literatureContract` 后，全模块路由由 **11 条增至 13 条**（`2 public` + `6 user` + `5 admin`），OpenAPI 顶层唯一 `securitySchemes` 保持 `["cookieSession"]`。
5. **跨包 `typecheck` 零前端破坏核实（`apps/web/src/lib/literature.ts:20-92`、`wave3.test.ts:161-221`）**：
   - 扫描全仓 `apps/web/**` 确认：**不存在任何手写 `LiteratureCase` 或 `LiteratureCaseWhy` 模拟对象字面量**；`buildLiteratureCasesQuery` 构造的 `CasesListQuery` 仅消费可选查询字段。当 `T-0125` 为 `LiteratureCaseSummary` 增加 4 个输出必填键、为 `listLiteratureCasesQuery` 增加 4 个 `.optional()` 查询键并执行 `pnpm contracts` 后，不修改 `apps/web/**` 即可使全仓 35 包 `pnpm gate:l1` 与 `pnpm verify` 100% 全绿。
6. **集成测试清表完整性（`apps/api/src/testing/wave3-stage.ts:91-106`）**：
   - `clearWave3Tables` 按依赖逆序清理文献馆表；新增 `literature_case_objects` 对 `literature_cases(id)` 设 `ON DELETE CASCADE`，并在 `clearWave3Tables` 显式补一行 `delete from literature_case_objects`（排在 `delete from literature_cases` 之前），同时由于 `literature-archive.integration.test.ts` 已达 `382` 行，仅在该文件增补 2 条新路由的 `prod` 面 `404` 探针，完整分类与分面集成测试独立写入 **`apps/api/src/literature-taxonomy.integration.test.ts`**。
7. **前端内层轨迹联动与既有 E2E 选择器零回归锁（`modules/stalker/events.ts:21-46`、`apps/web/e2e/wave3-steps.ts:8-67,186-234`）**：
   - `modules/stalker` 每次步进发出的 `stalker.item.stepped`（含 `fromState`、`toState`、`direction`、`status`、`ballKind`、`queryStreak`、`hopCount`、`isTerminal`）与超期发出的 `stalker.item.overdue` 均已被文献馆归档进案卷 `entries` 的 `attributes` 中；遵循 `ADR-0006` 决定 6「页面要两家的数据，由页面组合」，前端 `/literature` 直接从 `entries` 还原案卷 `8×8` 言行步轨迹，并组合既有 `GET /api/v1/stalker/metrics` 展示当前态吸收马尔可夫 $N = (I_6 - Q)^{-1}$ 期望剩余步数，**零跨模块后端耦合**。
   - `wave3-steps.ts` 依赖的无障碍选择器（`region "案卷多维检索"` 内 `关键词 / 信号来源 / 严重度 / 现实反馈标签`、`list "文献案卷清单"`、`region "案卷详情"` 内 `list "案卷轨迹时间线"`、`tab "/why 因果溯源"`、`region "现实反馈打标"` 及 `dialog "外部信号源令牌"`）在 `T-0126` 中 100% 原名保留。

---

## 2. 数据模型与迁移 `0036_literature_case_taxonomy.sql`（`T-0125`）

### 2.1 SQL 迁移脚本（`idx: 36`，`tag: "0036_literature_case_taxonomy"`）

新建 `apps/api/drizzle/0036_literature_case_taxonomy.sql`（同步更新 `_journal.json` 与 `0036_snapshot.json`）：

```sql
CREATE TABLE "literature_case_objects" (
	"case_id" uuid NOT NULL,
	"object_type" text NOT NULL,
	"object_id" text NOT NULL,
	"label" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "literature_case_objects_pk" PRIMARY KEY("case_id","object_type","object_id"),
	CONSTRAINT "literature_case_objects_type_check" CHECK ("literature_case_objects"."object_type" in ('project', 'host', 'release', 'feedback', 'sandbox', 'ai_route', 'external'))
);
--> statement-breakpoint
ALTER TABLE "literature_cases" ADD COLUMN "business_domain" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "literature_cases" ADD COLUMN "intent_genre" text DEFAULT 'evolution' NOT NULL;--> statement-breakpoint
ALTER TABLE "literature_cases" ADD COLUMN "taxonomy_overridden" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "literature_case_objects" ADD CONSTRAINT "literature_case_objects_case_id_literature_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."literature_cases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "literature_case_objects_type_id_idx" ON "literature_case_objects" USING btree ("object_type","object_id");--> statement-breakpoint
CREATE INDEX "literature_cases_domain_activity_idx" ON "literature_cases" USING btree ("business_domain","last_activity_at" desc);--> statement-breakpoint
CREATE INDEX "literature_cases_genre_activity_idx" ON "literature_cases" USING btree ("intent_genre","last_activity_at" desc);--> statement-breakpoint
ALTER TABLE "literature_cases" ADD CONSTRAINT "literature_cases_business_domain_len_check" CHECK (char_length("literature_cases"."business_domain") <= 32);--> statement-breakpoint
ALTER TABLE "literature_cases" ADD CONSTRAINT "literature_cases_intent_genre_check" CHECK ("literature_cases"."intent_genre" in ('creation', 'evolution', 'remediation', 'incident', 'governance'));
```

- **存量数据平滑兼容**：`business_domain` 默认 `''`（未归域），`intent_genre` 默认 `'evolution'`，`taxonomy_overridden` 默认 `false`；零锁表重写风险，空库重放与二次重放严格幂等。
- **表定义隔离（`modules/literature/schema.ts`）**：新增 `literatureCases` 三列/检查/索引与 `literatureCaseObjects` 表定义及 `LiteratureCaseObjectRow` / `NewLiteratureCaseObjectRow` 类型，保持**零内部文件导入**（严守 `module-literature-schema-depends-on-nothing-internal`）且**零跨模块硬外键**（不阻碍工程、主机或会话记录独立生命周期）。

---

## 3. 三层同心圆确定性推导与两级管理员校准机制（`T-0125`）

所有纯分类、清洗与对象提取逻辑集中于零 I/O 叶子文件 **`modules/literature/taxonomy.ts`**。

### 3.1 外层一：企业五大业务职能域清洗与三级推导真值表

1. **五大企业价值链预设常量（与门户 `category` 100% 同构）**：
   ```ts
   export const LITERATURE_BUSINESS_DOMAIN_PRESETS = [
     "产品与研发",
     "销售与合同",
     "生产与质量",
     "财务与人力",
     "运营与通用",
   ] as const;
   export const BUSINESS_DOMAIN_MAX_CODEPOINTS = 32;
   export const UNCLASSIFIED_BUSINESS_DOMAIN_FILTER = "__unclassified__" as const;
   ```
2. **清洗与校验纯函数 `validateBusinessDomain(raw: string)`**：
   - 若 `/[\p{Cc}\u{2028}\u{2029}]/u.test(raw)` 为真（含 `\u0000`、`\r`、`\n`、`\t` 等控制字符与行/段分隔符），返回 `{ ok: false, message: "业务职能域不能包含控制字符或换行" }`；
   - `const value = raw.trim()`（纯空白串规整为 `""`，代表未归域）；
   - 若 `[...value].length > 32`（按 Unicode 码点计数），返回 `{ ok: false, message: "业务职能域最多 32 个码点" }`；
   - 否则返回 `{ ok: true, value }`。
3. **归卷业务域三级推导函数 `deriveCaseBusinessDomain(input)`**：
   - 输入：`{ explicitDomain?: unknown; inheritedProjectDomain?: string | undefined; source: string; eventType: string; projectId: string | null }`。
   - 产出 `{ highConfidenceDomain: string; fallbackDomain: string; initialDomain: string }`：
     - **第一优先级（高置信 `highConfidenceDomain`）**：
       1. 若 `typeof explicitDomain === "string"`（如 `R223` `attributes.businessDomain` 或事件载荷显式传入）且 `validateBusinessDomain(explicitDomain)` 通过且 `value !== ""`，取该 `value`；
       2. 否则若关联了 `projectId` 且事务外只读查得的门户分组 `inheritedProjectDomain` 经 `validateBusinessDomain` 校验非空（`value !== ""`），取该门户分组 `value`（使已在门户划归 `销售与合同`、`财务与人力` 等业务域的工程案卷自动继承所属业务职能域！）；
       3. 否则 `highConfidenceDomain = ""`。
     - **第二优先级（按事件源/类型的确定性默认映射 `fallbackDomain`）**：
       - `source` 为 `"sessions" | "queue" | "projects" | "project-docs" | "preview-relay" | "deploy" | "app-tasks" | "batch-dispatch"` → **`"产品与研发"`**；
       - `source` 为 `"inspection"` 或 `eventType.startsWith("deploy.auto.blocked")` → **`"生产与质量"`**；
       - `source` 为 `"kuma-bridge" | "servers" | "ai-gateway" | "face-bridge" | "cybernetics" | "backup" | "dr-extension" | "data-jobs" | "data-map" | "identity" | "portal" | "system"`（以及未命中研发源的外部监控/运维信号）→ **`"运营与通用"`**；
       - `source` 为 `"feedback"`：若无门户继承域则默认 **`"产品与研发"`**；
       - `source` 为 `"stalker" | "literature"`（载体或事后打标事件）：`fallbackDomain = ""`（不覆写案卷既有业务域；若极端情况下孤立开卷则取 `""`）。
     - `initialDomain = highConfidenceDomain !== "" ? highConfidenceDomain : fallbackDomain`。
4. **`upsertCaseOnEntry` 业务域冲突更新五态真值表（原子 SQL `CASE WHEN`）**：

   | 既有案卷状态 | 新事件 `highConfidenceDomain` | 新事件 `fallbackDomain` | 更新后 `business_domain` | 设计依据 |
   |---|---|---|---|---|
   | 新建案卷（首条入卷） | 任意 `H` | 任意 `F` | `H !== "" ? H : F` | 开卷即具备高置信继承域或来源默认域 |
   | 既有行 `taxonomy_overridden = true` | 任意 | 任意 | **保持既有 `business_domain` 不变** | 两级管理员人工校准锁死（即使校准为 `""` 亦不被冲掉） |
   | 既有行 `taxonomy_overridden = false` | 非空 `H`（如门户刚配好 `销售与合同` 或 `R223` 显式传入） | 任意 | **升级为 `H`** | 高置信业务域可覆盖早先的空值或低置信来源默认域 |
   | 既有行 `taxonomy_overridden = false` 且既有域非空 | `""` | 任意 `F` | **保持既有 `business_domain` 不变** | 后续 `stalker`、`cybernetics` 或运维载体事件不冲掉既有业务域 |
   | 既有行 `taxonomy_overridden = false` 且既有域为 `""` | `""` | 非空 `F` | **补填为 `F`** | 早先未归域案卷在获得明确来源信号时自动补齐 |

### 3.2 外层二：OCEL 2.0 七类多锚点对象自动提取与 `R223` 显式入库

`LITERATURE_OBJECT_TYPES = ["project", "host", "release", "feedback", "sandbox", "ai_route", "external"] as const`。

| `objectType` | 中文标签 | `EventLog` 自动提取来源（`extractCaseObjectsFromEvent`） | `R223` 外部入库提取来源（`extractCaseObjectsFromIngest`） | `objectId` 规范 | `label` 规范 |
|---|---|---|---|---|---|
| `"project"` | `工程` | 解析出的非空 `projectId`（或 `event.source === "projects"` 时的 UUID `subject`） | 解析出的 `resolvedProjectId` + `input.objects` 显式项 | 工程 UUID | `projectSlug` 或 `payload.slug`（无则 `""`） |
| `"host"` | `主机` | `payload.hostNode ?? payload.nodeId ?? payload.targetNode ?? payload.serverId` | `input.hostNode` + `input.objects` 显式项 | 主机节点标识或服务器 UUID | 主机名/节点名（与 `objectId` 相同时可留 `""`） |
| `"release"` | `发布单` | `payload.releaseId`（或 `event.type.startsWith("deploy.release.")` 时的 UUID `subject`） | `input.objects` 显式项（或 `attributes.releaseId` UUID） | 发布单 UUID | `commit` 前 7 位（如 `a1b2c3d`，无则 `""`） |
| `"feedback"` | `意见单` | `event.source === "feedback" ? payload.itemId : payload.feedbackItemId` | `input.objects` 显式项（或 `attributes.feedbackItemId` UUID） | 意见单 UUID | 意见类型摘要（无则 `""`） |
| `"sandbox"` | `沙盒` | `payload.sandboxId`（或 `event.type.startsWith("sessions.sandbox.")` 时的 UUID `subject`） | `input.objects` 显式项 | 沙盒 UUID | `payload.branch ?? payload.task ?? ""` |
| `"ai_route"` | `AI 路由` | `ai-gateway.route.*`、`face-bridge.gateway.*`、`cybernetics.route.applied`、`cybernetics.approval.*` 中非空 `capability` | `input.objects` 显式项 | `${nodeOrHost ?? "local"}:${capability}` | `payload.model ?? capability` |
| `"external"` | `外部标识` | `payload.objects` 中 `objectType === "external"` 项 | **`input.objects` 显式传入**（如合同编号、外部工单号、第三方探针号） | `1..160` 字符非空去空白标识 | `0..200` 字符业务可读说明（如 `"华东年度销售合同"`） |

- **凭据安检与幂等富化铁律**：
  1. `R223` `ingest.ts` 对 `input.objects` 中每一项的 `objectId` 与 `label` 同样执行 `sanitizeValue(..., inspect, inspectProject, acc, 0)`：若命中高危禁止入库凭据（`blocked`），退还当日令牌配额并回 `422 literature_text_blocked`；若命中可脱敏凭据（`redacted`），置 `acc.redacted = true` 并以脱敏后文本入库（若脱敏或清洗后 `objectId` 为空或含控制字符则回 `400 invalid_request`）。
  2. 同一批次按 `${objectType}\u0000${objectId}` 内存去重（保留首个非空 `label`）；入库 SQL 采用 `ON CONFLICT (case_id, object_type, object_id) DO UPDATE SET label = CASE WHEN literature_case_objects.label = '' AND EXCLUDED.label <> '' THEN EXCLUDED.label ELSE literature_case_objects.label END`，严格幂等且自动用后续更丰富的 `label` 补全早期空标签。

### 3.3 中层：五大变更意图题材 `classifyCaseIntentGenre` 确定性优先级真值表

定义五大变更意图题材及单调升格偏序秩 `INTENT_GENRE_PRIORITY_RANK`：

| 题材枚举（`IntentGenre`） | 中文定名 | 偏序秩（`rank`） | 典型组织语义 |
|---|---|---:|---|
| **`"incident"`** | **应急** | **5（最高）** | 生产探针掉线告警、发布健康探活失败回退、主机断连、上游模型网关降级/熔断、备份或容灾运行失败 |
| **`"governance"`** | **治理** | **4** | 两级管理员权限与可见性赋收、跨面 AI 网关路由确认单审批下发、控制芯核规则调整、门户入口与令牌轮换吊销 |
| **`"remediation"`** | **纠偏** | **3** | 用户意见与缺陷修复、凭据安检拦截/脱敏整改、Stalker 死线超期违约催办、沙盒合入冲突或任务执行失败纠偏 |
| **`"evolution"`** | **演进** | **2（默认基线）** | 常规隔离沙盒改码合入、队列需求实现、版本发布迭代、文档演进、常规数据作业与备份执行 |
| **`"creation"`** | **创设** | **1** | 新建工程与初始化裸仓、登记服务器与发布绑定、签发新事件源/任务令牌、新建网关供应商/应用/助手与账号 |
| *(载体跟随 `null`)* | *(不改题材)* | **0** | `stalker.item.stepped`、`cybernetics.evaluation.recorded`、`sessions.{message.sent,receipt.recorded,session.started,session.stopped}`、`queue.task.{dispatched,waiting,resumed,done}`、`literature.case.{tagged,taxonomy-updated}` 等过程载体事件 |

#### 纯函数 `classifyCaseIntentGenre(input)` 确定性判定表

输入：`{ currentGenre: IntentGenre | null; taxonomyOverridden: boolean; explicitGenre?: unknown; source: string; eventType: string; severity?: LiteratureSeverity; payload?: Record<string, unknown> }`。

1. **步骤一：若 `taxonomyOverridden === true` 且 `currentGenre !== null`**：直接返回 `{ candidate: null, nextGenre: currentGenre, rank: 0 }`（人工校准绝对优先）。
2. **步骤二：计算当前单条事件的候选题材 `candidate: IntentGenre | null`**（按以下自上而下首条命中规则，100% 确定性无歧义）：

   | 匹配顺位 | 条件（`explicitGenre` / `eventType` / `source` / `payload`） | 推导出的 `candidate` | `rank` |
   |---:|---|---|---:|
   | 1 | `explicitGenre`（来自 `R223` `attributes.intentGenre` 或事件载荷）属于合法 5 枚举之一 | `explicitGenre` | 对应 `1..5` |
   | 2 | `eventType` 为 `kuma.host.down`、`kuma.service.down`、`kuma.host.recovered`、`kuma.service.recovered`、`deploy.release.failed`、`deploy.release.interrupted`、`deploy.binding.down`、`servers.server.unreachable`、`backup.run.failed`、`dr-extension.run.failed`、`preview-relay.instance.failed`；或 `eventType === "ai-gateway.health.changed"` 且 `payload.to` 为 `"down" \| "degraded"`；或 `eventType === "face-bridge.gateway.health-changed"` 且 `payload.overallHealth` 为 `"down" \| "degraded"`；或外部 `R223` 事件 `severity === "critical"` | **`"incident"`** | **5** |
   | 3 | `eventType` 为 `projects.{admins,collaborators,access,visibility}.changed`、`servers.visibility.changed`、`cybernetics.rule.updated`、`cybernetics.approval.{created,decided,failed}`、`cybernetics.route.applied`、`ai-gateway.{config.updated,route.upserted,route.deleted,provider.updated,provider.deleted,app.updated,app.token.rotated,app.revoked}`、`face-bridge.gateway.synced`、`inspection.config.updated`、`portal.entry.updated`、`deploy.binding.{updated,deleted}`、`literature.token.{updated,rotated,revoked}`、`app-tasks.token.{updated,rotated,revoked}`、`identity.user.{updated,disabled,enabled,deleted,password.reset}`、`identity.token.revoked`；或 `source === "agent-topology"` 的拓扑配置/治理事件 | **`"governance"`** | **4** |
   | 4 | `source === "feedback"`（`feedback.item.*`）；或 `eventType` 为 `stalker.item.overdue`、`inspection.model.{flagged,unanswered}`、`sessions.message.redacted`、`sessions.sandbox.conflicted`、`deploy.auto.blocked`、`batch-dispatch.batch.blocked`、`queue.task.failed`、`data-jobs.job.failed`；或外部 `R223` 事件 `severity === "warn"` | **`"remediation"`** | **3** |
   | 5 | `eventType` 为 `projects.project.created`、`servers.server.created`、`deploy.binding.created`、`ai-gateway.{provider,app}.created`、`literature.token.created`、`app-tasks.token.created`、`sessions.assistant.created`、`identity.{user,token}.created`、`system.started` | **`"creation"`** | **1** |
   | 6 | `eventType` 为 `stalker.item.stepped`、`cybernetics.evaluation.recorded`、`literature.case.{tagged,taxonomy-updated}`、`sessions.{session.started,session.stopped,session.archived,message.sent,receipt.recorded}`、`queue.task.{dispatched,pinned,waiting,resumed,done,canceled}`、`deploy.binding.up`、`servers.server.reachable`、`identity.{login.succeeded,login.failed,logout,password.changed,user.bridge-synced,session.bridge-exchanged}` | **`null`（载体跟随）** | **0** |
   | 7 | 其余常规研发与交付动作（`sessions.{session,sandbox}.created`、`sessions.sandbox.{merged,discarded}`、`projects.{git.pushed,project.updated,project.deleted}`、`queue.task.enqueued`、`app-tasks.task.submitted`、`batch-dispatch.batch.submitted`、`deploy.release.{started,succeeded}`、`project-docs.*`、`data-jobs.*`、`backup.*`、`dr-extension.*`、`preview-relay.*` 及未显式指定题材的 `info` 级 `R223` 事件） | **`"evolution"`** | **2** |

3. **步骤三：新旧题材合成律（单调升格偏序并运算）**：
   - **新建案卷（`currentGenre === null`）**：`nextGenre = candidate ?? "evolution"`（因此 `projects.project.created` 开卷即得 `"creation"`，孤立载体事件兜底得 `"evolution"`）；
   - **既有案卷追加事件（`currentGenre !== null` 且 `taxonomyOverridden === false`）**：
     - 若 `candidate === null`（`rank = 0`）：`nextGenre = currentGenre`（过程步进与事后打标绝不篡改既有题材）；
     - 若 `INTENT_GENRE_PRIORITY_RANK[candidate] > INTENT_GENRE_PRIORITY_RANK[currentGenre]`：`nextGenre = candidate`（例如常规 `evolution` 发布途中发生 `deploy.release.failed` 升格为 `incident`；常规 `evolution` 沙盒途中发生 `stalker.item.overdue` 违约升格为 `remediation`）；
     - 否则：`nextGenre = currentGenre`（例如 `feedback.item.created` 开卷为 `remediation(3)`，后续派入 `queue.task.enqueued(2)`、`sessions.sandbox.merged(2)`、`deploy.release.succeeded(2)` 均保持 `remediation` 不降级！）。
   - 该合成律在 `repo.ts:upsertCaseOnEntry` 的 `ON CONFLICT (case_key) DO UPDATE` 中同步编码为原子 SQL `CASE WHEN`，彻底消除并发归卷的读后写竞态。

### 3.4 两级管理员分类校准路由与审计事件（`modules/literature/taxonomy-admin.ts` & `events.ts`）

- **路由**：`PATCH /api/v1/literature/cases/{caseId}/taxonomy`（`operationId: "updateLiteratureCaseTaxonomy"`，路由层访问级别 `"user"`）。
- **权限与校验顺序**：
  1. 先调 `await consumer.catchUp()` 确保最新事件已归卷；
  2. 查 `caseRow = await repo.findCaseById(db, caseId)`；若不存在或 `!(await isCaseVisibleToCaller(ctx, caller, caseRow))`，返回 **`404 not_found`**（`"没有这宗文献案卷"`，防枚举越权）；
  3. 核验两级管理员身份：`caller.isAdmin` 为真，或 `caseRow.projectId !== null && (await deps.isProjectAdmin(caseRow.projectId, caller.id))` 为真；不满足（例如普通工程协作者 `editor`）抛出 **`403 literature_forbidden`**（`"仅系统管理员或本工程管理员有权校准文献案卷分类"`）；
  4. 若请求体包含 `businessDomain`：经 `validateBusinessDomain` 清洗校验（失败抛 **`400 invalid_request`**，`details: { field: "businessDomain" }`），再经 `inspect(normalizedDomain, "in", caseRow.projectId ?? ZERO_PROJECT_ID)` 检查（`verdict === "blocked"` 抛 **`422 literature_text_blocked`**；`verdict === "redacted"` 采用脱敏文本并置 `redacted = true`）；
  5. 计算目标值 `nextBusinessDomain = normalizedDomain ?? caseRow.businessDomain`、`nextIntentGenre = input.intentGenre ?? caseRow.intentGenre`：
     - **原值幂等短路**：若 `caseRow.taxonomyOverridden === true && nextBusinessDomain === caseRow.businessDomain && nextIntentGenre === caseRow.intentGenre`，直接拼装 `objects` 返回 `200 { case }`，**零写库、零发重复事件**；
     - **原子落库与审计**：在单一 `db.transaction` 内调用 `taxonomyRepo.updateCaseTaxonomy(tx, caseRow.id, { businessDomain: nextBusinessDomain, intentGenre: nextIntentGenre, at: now })`（将 `taxonomy_overridden` 置为 `true`），并同事务调用 `ctx.emit(tx, CASE_TAXONOMY_UPDATED, ...)` 发射 `literature.case.taxonomy-updated`（9 键严格载荷：`caseId`, `caseKey`, `projectId`, `businessDomain`, `intentGenre`, `previousBusinessDomain`, `previousIntentGenre`, `actorId`, `redacted`）；事务提交后调用 `ctx.deps.eventLog.notify()`。
     - 当游标消费器随后归档 `literature.case.taxonomy-updated` 时，`correlator.ts` 将其归为 **`L3_decision`** 条目（标题：`人工分类校准：${businessDomain || "未归域"} · ${genreLabel}`），且因 `taxonomy_overridden` 已为 `true`，案卷分类锁定不变。

---

## 4. 内层检索、实时分面聚合与 OpenAPI 契约核对表（`T-0125`）

### 4.1 文献馆 13 条 HTTP 路由总表

| 分类 | 方法与路径 | `operationId` | 路由级访问（`x-auth`） | 用例层精细权限 | 状态 |
|---|---|---|---|---|---|
| 外部入库 | `POST /api/v1/literature/ingest` | `ingestLiteratureEvent` | `public`（无 `security`） | `literatureIngestGuard` `nx_lit_` Bearer | 扩展请求可选 `objects` |
| 外部入库 | `POST /api/event` | `ingestExternalEventCompat` | `public`（无 `security`） | 同上 | 扩展请求可选 `objects` |
| **分面聚合** | **`GET /api/v1/literature/facets`** | **`getLiteratureFacets`** | **`user`** | `resolveScope`（系统管理员全量；非管理员限 `listEditable`） | **新增** |
| 案卷列表 | `GET /api/v1/literature/cases` | `listLiteratureCases` | `user` | 同上 | 扩展 4 个查询参数与摘要字段 |
| 案卷详情 | `GET /api/v1/literature/cases/{caseId}` | `getLiteratureCase` | `user` | `isCaseVisibleToCaller`（不可见回 `404`） | `case` 摘要同步升为 25 键 |
| 因果溯源 | `GET /api/v1/literature/cases/{caseId}/why` | `getLiteratureCaseWhy` | `user` | 同上 | 顶层同步增补分类与 `objects` |
| 现实反馈 | `PUT /api/v1/literature/cases/{caseId}/feedback` | `tagLiteratureCaseFeedback` | `user` | 系统管理员或本工程管理员（协作者回 `403`） | 返回 `case` 同步升为 25 键 |
| **分类校准** | **`PATCH /api/v1/literature/cases/{caseId}/taxonomy`** | **`updateLiteratureCaseTaxonomy`** | **`user`** | **系统管理员或本工程管理员（不可见回 `404`，协作者回 `403`）** | **新增** |
| 令牌管理 | `GET/POST /api/v1/literature/tokens` 及 `PATCH / POST rotate / DELETE .../tokens/{tokenId}`（共 5 条） | 既有 5 个 `operationId` | `admin` | 系统管理员 | 保持一字不改 |

> [!IMPORTANT]
> **静态路径顺序与安全方案锁**：在 `modules/literature/routes.ts` 中，`getLiteratureFacetsRoute`（`/api/v1/literature/facets`）置于 `literatureContract.routes` 首位；OpenAPI `components.securitySchemes` 仍唯一保留 `["cookieSession"]`，且令牌列表、更新、分面与案卷查询/校准响应绝不包含 `secret` 或 `tokenHash` 字段（`apps/api/src/literature-contract.test.ts` 强断言）。

### 4.2 OpenAPI 契约 Schema 精确键数核对表（全部 `z.strictObject`，`additionalProperties: false`）

| 契约 Schema 名称 | 变更前键数 | 变更后键数 | 必填键（`required`） | 可选键 | 新增/变更字段明细 |
|---|---:|---:|---|---|---|
| `IngestCaseObjectInput` | — | **3** | `objectType`, `objectId`（2 键） | `label`（1 键） | `objectType: z.enum(LITERATURE_OBJECT_TYPES)`，`objectId: nonEmptyControlFreeText(160)`，`label: controlFreeText(200).optional()` |
| `IngestLiteratureEventRequest` | 13 | **14** | `externalId`, `kind`, `title`（原 3 键不变） | 原 10 键 + **`objects`**（11 键） | `objects: z.array(ingestCaseObjectSchema).max(32).optional()`（100% 兼容存量 R223 调用方） |
| `IngestLiteratureEventResponse` | 5 | **5（不变）** | `entryId`, `caseId`, `caseKey`, `deduplicated`, `redacted` | 无 | 保持 5 键零改动 |
| `LiteratureCaseObjectView` | — | **4** | `objectType`, `objectId`, `label`, `createdAt` | 无 | 单条 OCEL 锚点对象视图 |
| `LiteratureCaseSummary` | 21 | **25** | 原 21 键 + **`businessDomain`**, **`intentGenre`**, **`taxonomyOverridden`**, **`objects`**（25 键全必填） | 无 | `businessDomain: z.string()`，`intentGenre: intentGenreSchema`，`taxonomyOverridden: z.boolean()`，`objects: z.array(literatureCaseObjectViewSchema)` |
| `GetLiteratureCaseWhyResponse` | 9 | **13** | 原 9 键 + **`businessDomain`**, **`intentGenre`**, **`taxonomyOverridden`**, **`objects`**（13 键全必填） | 无 | `/why` 深链直访时同样携带完整三层分类与多锚点上下文 |
| `ListLiteratureCasesQuery` | 9 | **13** | 无（全可选） | 原 9 键 + **`businessDomain`**, **`intentGenre`**, **`objectType`**, **`objectId`** | `businessDomain?: string`（传 `"__unclassified__"` 精确筛 `business_domain = ''`；空串忽略），`intentGenre?: IntentGenre`，`objectType?: CaseObjectType`，`objectId?: string` |
| `GetLiteratureFacetsQuery` | — | **1** | 无 | `projectId`（UUID） | 可选限定单个可见工程（无权工程回 `404`） |
| `GetLiteratureFacetsResponse` | — | **5** | `totalCases`, `byBusinessDomain`, `byIntentGenre`, `byVerdict`, `byObjectType` | 无 | `byIntentGenre` 为严格 5 键对象、`byVerdict` 为严格 3 键对象、`byObjectType` 为严格 7 键对象 |
| `UpdateLiteratureCaseTaxonomyRequest` | — | **2** | 无（`.refine` 强制至少提供 1 键） | `businessDomain`, `intentGenre` | `businessDomain: z.string().max(128).optional()`，`intentGenre: intentGenreSchema.optional()` |
| `UpdateLiteratureCaseTaxonomyResponse` | — | **1** | `case`（25 键 `LiteratureCaseSummary`） | 无 | 返回校准落库后的最新案卷摘要 |

### 4.3 `GET /api/v1/literature/facets` 实时聚合与零 N+1 组装规范

1. **可见范围隔离**：严格共用 `resolveScope(caller, query.projectId)`——系统管理员在未指定 `projectId` 时统计全库（含 `project_id IS NULL` 的主机级/全局案卷），指定 `projectId` 时过滤该工程；非系统管理员仅统计 `project_id IN (editableProjectIds)`（当 `editableProjectIds` 为空数组时直接返回全 `0` 计数结构，不发空 `IN` SQL）。
2. **`byBusinessDomain` 确定性排序**：
   - 前 5 项固定按价值链顺序输出五大预设：`产品与研发`、`销售与合同`、`生产与质量`、`财务与人力`、`运营与通用`（即使当前计数为 `0` 亦稳定返回 `{ businessDomain, count: 0 }`，确保前端顶部业务域导航栏顺序恒定不抖动）；
   - 中间段输出当前可见案卷中出现的**自定义非空业务域**（`count > 0` 且不在五大预设内），按 `count DESC`、再按 `zh-CN` 字典序升序排列；
   - 末尾固定输出 `{ businessDomain: "", count: unclassifiedCount }`（未归域计数）。
3. **`byObjectType` 去重案卷计数**：对可见案卷关联的 `literature_case_objects` 按 `object_type` 统计 `COUNT(DISTINCT case_id)`，保证分面卡片显示的数字与点击该 `objectType` 过滤出的案卷总数精确一致。
4. **`listCases` 批量挂载 `objects`（零 N+1）**：`searchCases` 查出当前页 `cases`（最多 `100` 条）后，调用一次 `taxonomyRepo.listObjectsForCases(db, cases.map(c => c.id))`（`WHERE case_id IN (...) ORDER BY created_at ASC, object_type ASC, object_id ASC`），在内存 `Map<string, LiteratureCaseObjectView[]>` 一步装填。

### 4.4 后端文件职责拆分与行数预算（全部 `≤ 395` 行，`service.ts ≤ 255` 行）

| 文件路径 | 动作 | 预算行数 | 职责边界 |
|---|---|---:|---|
| `modules/literature/schema.ts` | 修改 | ~245 行 | 新增 `literatureCases` 三列/检查/索引与 `literatureCaseObjects` 表定义 |
| `modules/literature/taxonomy.ts` | **新增** | ~235 行 | 五大业务域预设与校验、三级业务域推导、五大题材偏序真值表 `classifyCaseIntentGenre`、OCEL 七类对象提取纯函数 |
| `modules/literature/schemas-taxonomy.ts` | **新增** | ~135 行 | 分类枚举、OCEL 对象输入/输出 Schema、`facets` 与 `taxonomy` PATCH Schema 及转换函数 |
| `modules/literature/schemas.ts` | 修改 | ~380 行 | 转出 `schemas-taxonomy.ts`，扩展 `IngestLiteratureEventRequest`、`LiteratureCaseSummary`（25 键）、`ListLiteratureCasesQuery`（13 键）与 `/why`（13 键） |
| `modules/literature/repo-taxonomy.ts` | **新增** | ~220 行 | `upsertCaseObjects`、`listObjectsForCases`、`updateCaseTaxonomy`、`countFacets` 与共用可见范围 SQL 条件构造 |
| `modules/literature/repo.ts` | 修改 | ~355 行 | `upsertCaseOnEntry` 原子编入 `taxonomy_overridden` 守卫与题材偏序升格；`searchCases` 支持 4 项新过滤与锚点关键词匹配 |
| `modules/literature/taxonomy-admin.ts` | **新增** | ~135 行 | `getCaseFacets` 与 `calibrateCaseTaxonomy`（两级管理员门禁、凭据安检、原值幂等、`literature.case.taxonomy-updated` 事件） |
| `modules/literature/events.ts` | 修改 | ~150 行 | 新增 `CASE_TAXONOMY_UPDATED` 与 9 键 `caseTaxonomyUpdatedPayload` |
| `modules/literature/shared.ts` | 修改 | ~175 行 | `LiteratureDeps` 增加可选 `taxonomyRepo` 与 `resolveProjectBusinessDomain` |
| `modules/literature/consumer.ts` | 修改 | ~130 行 | 事务外预解析 `inheritedProjectDomain` 后传入 `archiveEventInTx`（防 PGlite 单连接死锁） |
| `modules/literature/correlator.ts` | 修改 | ~340 行 | 归卷时调用 `deriveCaseBusinessDomain`、`classifyCaseIntentGenre`、`extractCaseObjectsFromEvent` 并识别 `CASE_TAXONOMY_UPDATED` 为 `L3_decision` |
| `modules/literature/ingest.ts` | 修改 | ~385 行 | `input.objects` 递归凭据安检、事务外查工程门户业务域、单事务落案卷分类与多锚点对象 |
| `modules/literature/why.ts` | 修改 | ~175 行 | `buildCaseWhyView` 与 `tagCaseFeedback` 组装 `objects` 及三层分类字段 |
| `modules/literature/routes.ts` | 修改 | ~245 行 | 新增 `getLiteratureFacetsRoute` 与 `updateLiteratureCaseTaxonomyRoute`（`literatureContract` 共 11 条） |
| `modules/literature/service.ts` | 修改 | **≤ 255 行** | 批量装配 `objects`，暴露 `getFacets` 与 `updateTaxonomy`（严守 `service.ts ≤ 300` 行铁律） |
| `modules/literature/index.ts` | 修改 | ~375 行 | 绑定 2 条新路由并公开导出新类型、Schema 与纯分类器 |
| `modules/literature/taxonomy.test.ts` | **新增** | ~330 行 | 表驱动验证三层分类纯函数、优先级升格、OCEL 提取、R223 `objects` 安检、分面隔离与两级管理员校准锁 |
| `apps/api/src/literature-module.ts` | 修改 | ~82 行 | 经 `@nexus/portal` `createPortalRepo` 注入只读 `resolveProjectBusinessDomain` |
| `apps/api/src/literature-contract.test.ts` | 修改 | ~175 行 | 核验 13 条路由访问级别、`cookieSession` 唯一锁、25 键摘要、分面/校准契约及零敏感字段泄漏 |
| `apps/api/src/literature-archive.integration.test.ts` | 修改 | ~392 行 | `prod` 面 `404` 探针扩展至全部 13 条路由 |
| `apps/api/src/literature-taxonomy.integration.test.ts` | **新增** | ~345 行 | L2 全链路集成验证门户分组继承、OCEL 跨实体挂接、题材自动升格、两级管理员校准防覆盖与分面过滤 |

---

## 5. 前端设计：`/literature` 三层分面档案柜与内层轨迹联动（`T-0126`）

### 5.1 三层同心圆档案柜界面布局与交互闭环

在 `/literature`（`PageBody wide`）自顶向下构建层次分明的三层档案柜：

1. **第一层（外层顶部）· 企业业务职能域分面导航栏（`TaxonomyFacetsBar` 上半区，`role="region" aria-label="企业业务职能域导航"`）**：
   - 采用自然折行卡片式芯片组（`flex flex-wrap items-center gap-2`，窄屏零横向滚动溢出）：
     - 首项 **`全部业务域`**（附 `facets.totalCases` 计数）；
     - 五大企业价值链预设芯片：**`产品与研发`**、**`销售与合同`**、**`生产与质量`**、**`财务与人力`**、**`运营与通用`**（始终按固定价值链次序展示，附实时计数）；
     - 动态自定义业务域芯片（当 `facets.byBusinessDomain` 存在非预设非空项时紧随其后）；
     - **`未归域`** 芯片（当 `unclassifiedCount > 0` 或当前已选中 `UNCLASSIFIED_DOMAIN_FILTER` 时展示，传 `businessDomain: "__unclassified__"`）。
   - 所有分面按钮均设 `type="button"` 与 `aria-pressed={active}`，激活态用 `border border-primary bg-brand-soft font-medium text-primary`，常态用 `border border-border bg-card text-foreground hover:bg-fill`，**严守 `ADR-0004` 按钮零阴影**。
2. **第二层（中层紧接）· 五大变更意图题材过滤条与活跃对象锚点胶囊（`TaxonomyFacetsBar` 下半区）**：
   - `role="group" aria-label="变更意图题材筛选"`：提供 **`全部题材`** 及五大意图题材过滤按钮——**`创设`**（`creation`）、**`演进`**（`evolution`）、**`纠偏`**（`remediation`）、**`应急`**（`incident`）、**`治理`**（`governance`），每项附 `facets.byIntentGenre` 实时计数；
   - 当用户点击了某宗案卷上的 OCEL 锚点对象标签触发跨卷反查（`filter.objectId !== ""`）时，在同栏显式渲染「当前锚点筛选：`{类型中文} · {label || objectId}`」提示胶囊与 **`清除锚点`** 按钮，让跨实体溯源路径一目了然。
3. **多维检索栏（`CaseFilterBar`，保留 `aria-label="案卷多维检索"`）**：
   - 100% 保留既有 5 个表单控件的精确 `label`（`关键词`、`工程`、`信号来源`、`严重度`、`现实反馈标签`），并在网格第 6 列新增 **`锚点对象类型`** `<SelectInput label="锚点对象类型">`（`全部对象类型` + `工程 / 主机 / 发布单 / 意见单 / 沙盒 / AI 路由 / 外部标识` 七项，附 `facets.byObjectType` 计数）。
4. **左侧案卷清单卡片与右侧案卷详情面板（5:7 双栏主从视图，`< 1024px` 自动单列堆叠）**：
   - **左侧案卷卡片**：顶部徽标行展示严重度、**业务职能域徽标**（非空显示域名，空显示 `未归域`）、**变更意图题材徽标**（`应急` 用 `fail`、`纠偏` 用 `warn`、`治理/创设/演进` 用 `neutral`/`ok` 四色体系）与现实反馈结论徽标；标题下方渲染紧凑 **OCEL 多锚点对象标签组（`CaseObjectChips`）**（最多展示前 4 枚 + `+N` 折叠提示）。
   - **右侧 `CaseDetailPanel`（保留 `aria-label="案卷详情"`）**：
     - **头部与完整 OCEL 锚点区**：展示完整标题、`caseKey`、业务域、意图题材、`自动推导 / 人工已校准` 状态标识，以及全部 **OCEL 锚点对象可交互芯片**（点击任一芯片如 `外部标识 · CTR-2026-089` 或 `主机 · node-a`，立即将列表过滤切至该 `objectType + objectId`，一键找出横跨该对象的所有历史案卷！）。
     - **两级管理员原位「分类校准」交互区（`CaseTaxonomyCalibrator`，`role="region" aria-label="案卷分类校准"`）**：
       - 仅当 `canCalibrateActiveCase`（`isSystemAdmin || (detailCase.projectId !== null && administered.isProjectAdminOf(detailCase.projectId))`）为真时渲染；
       - 默认以紧凑摘要条呈现当前业务域与题材及 **`校准分类`** 展开按钮；展开后提供五大企业业务域快捷填入芯片 + `清空归域` 按钮、`<TextInput label="业务职能域">`（实时校验 `<= 32` 码点与禁控制字符）、`<SelectInput label="变更意图题材">` 与 **`保存分类校准`** 主按钮（调用 `PATCH /api/v1/literature/cases/{caseId}/taxonomy`），成功后行内常显 `<Notice tone="success">` 并刷新 `["literature"]`（含 `facets`、列表、详情时间线与 `/why`）。
     - **内层 · `8×8` 言行步轨迹与吸收马尔可夫 $N = (I_6 - Q)^{-1}$ 期望剩余步数摘要卡（`CaseStalkerTraceCard`，`role="region" aria-label="言行步轨迹与马尔可夫预测"`）**：
       - 纯函数 `extractCaseSpeechActTrace(entries, markovMetrics)` 从当前案卷 `entries` 中提取 `stalker.item.stepped` 与 `stalker.item.overdue` 记录，按发生顺序还原言行步状态链（如 `开卷 → 意见 (↔) → 指令 (↓) → 承诺 (↔) → 请示 (↑)`，展示最新态中文名、连问计数 `k/2` 与纵向跳数 `h`）；
       - 同步结合 `GET /api/v1/stalker/metrics`（按当前案卷 `projectId` 或全局可见范围查询）：
         - 若当前案卷最新言行步处于 6 个在途瞬态之一且 `markovMetrics.computable === true`：同卡展示 **`期望剩余 X.X 步`**（取自 $N = (I_6 - Q)^{-1}$ 的 `expectedStepsByState[state]`）及 **`按期办结率 XX.X%` / `超期违约率 XX.X%`**；
         - 若最新言行步已达 `"declare"` 宣告终态：展示 **`已宣告封存（剩余 0.0 步）`**（若首步瞬态在 `markovMetrics` 可算则附「同初态基线期望 `X.X` 步，实际经历 `M` 步」对比）；
         - 若处于 `"expired"` 超期违约边界态：展示 **`超期违约边界态（待权威向下指令或宣告收口）`**；
         - 若案卷尚无言行步事件或马尔可夫样本未达可逆条件：清晰展示无言行步说明或「马尔可夫样本积累中」回退文案，绝不渲染 `NaN` 或空白断层。
     - **下方既有区域完整保留**：`现实反馈打标`（`aria-label="现实反馈打标"`）、`[轨迹时间线 | /why 因果溯源]` 标签页切换（`CaseTimelineList` + `CaseWhyPanel`）。

### 5.2 前端组件拆分图与单文件行数预算表（全部 `≤ 245` 行，硬红线 `≤ 300` 行）

存量 `apps/web/src/components/literature/case-detail-panel.tsx` 已达 `275` 行，必须拆出 `CaseTimelineList`、`CaseObjectChips`、`CaseTaxonomyCalibrator` 与 `CaseStalkerTraceCard`，确保**每一个新增与修改的前端文件严格 `≤ 300` 行**：

```mermaid
flowchart TD
  ROUTE["routes/literature.tsx (≤225行)"] --> FACETS["components/literature/taxonomy-facets-bar.tsx (≤175行)"]
  ROUTE --> FILTER["components/literature/case-filter-bar.tsx (≤135行)"]
  ROUTE --> CHIPS["components/literature/case-object-chips.tsx (≤95行)"]
  ROUTE --> DETAIL["components/literature/case-detail-panel.tsx (≤215行)"]
  DETAIL --> CHIPS
  DETAIL --> CALIB["components/literature/case-taxonomy-calibrator.tsx (≤165行)"]
  DETAIL --> TRACE["components/literature/case-stalker-trace-card.tsx (≤150行)"]
  DETAIL --> TIMELINE["components/literature/case-timeline-list.tsx (≤125行)"]
  DETAIL --> WHY["components/literature/case-why-panel.tsx (121行, 不变)"]
  ROUTE --> HOOK["lib/use-literature.ts (≤245行)"]
  HOOK --> LIB["lib/literature.ts (≤220行)"]
  LIB --> LIBTAX["lib/literature-taxonomy.ts (≤215行)"]
```

| 文件路径 | 动作 | 预算行数 | 职责边界 |
|---|---|---:|---|
| `apps/web/src/lib/literature-taxonomy.ts` | **新增** | ≤ 215 行 | 从 `@nexus/api-client` 派生分面/校准/锚点类型、五大业务域与五大题材元数据、业务域前端校验、`extractCaseSpeechActTrace` 纯函数 |
| `apps/web/src/lib/literature.ts` | 修改 | ≤ 220 行 | 扩展 `LiteratureSearch`、`LiteratureFilter`、`buildLiteratureCasesQuery`（兼容旧 5 键入参）与 `literatureCasesKey`，转出 `literature-taxonomy.ts` |
| `apps/web/src/lib/use-literature.ts` | 修改 | ≤ 245 行 | 接入 `GET /api/v1/literature/facets`、`GET /api/v1/stalker/metrics`、`PATCH .../taxonomy` 校准动作与按 OCEL 锚点反查回调 |
| `apps/web/src/components/literature/taxonomy-facets-bar.tsx` | **新增** | ≤ 175 行 | 第一层企业五大业务职能域分面卡片/芯片导航 + 第二层五大变更意图题材筛选与活跃对象锚点胶囊 |
| `apps/web/src/components/literature/case-filter-bar.tsx` | 修改 | ≤ 135 行 | 保留原 5 项精确标签并新增第 6 项「锚点对象类型」下拉筛选 |
| `apps/web/src/components/literature/case-object-chips.tsx` | **新增** | ≤ 95 行 | OCEL 2.0 七类锚点对象徽标/可点击反查芯片组件（紧凑卡片态 + 详情完整态） |
| `apps/web/src/components/literature/case-taxonomy-calibrator.tsx` | **新增** | ≤ 165 行 | 两级管理员原位分类校准折叠面板（五大业务域快捷芯片 + 自定义输入 + 五大题材选择 + 行内错误/成功提示） |
| `apps/web/src/components/literature/case-stalker-trace-card.tsx` | **新增** | ≤ 150 行 | 内层 `8×8` 言行步轨迹链与吸收马尔可夫 $N=(I-Q)^{-1}$ 期望剩余步数摘要卡 |
| `apps/web/src/components/literature/case-timeline-list.tsx` | **新增** | ≤ 125 行 | 从原 `case-detail-panel.tsx` 拆出的 `案卷轨迹时间线` 与 `现实反馈历史` 纯展示列表 |
| `apps/web/src/components/literature/case-detail-panel.tsx` | 拆分修改 | ≤ 215 行 | 从 275 行瘦身至 ≤ 215 行，装配头部、OCEL 对象芯片、分类校准、现实反馈打标、言行步马尔可夫卡与时间线/`/why` |
| `apps/web/src/routes/literature.tsx` | 修改 | ≤ 225 行 | 装配双层分面导航栏、多维检索栏、带分类与 OCEL 锚点的案卷列表及右侧详情面板 |
| `apps/web/src/lib/literature-taxonomy.test.ts` | **新增** | ≤ 220 行 | 前端分类元数据、业务域输入校验、查询参数拼装、言行步轨迹提取与马尔可夫期望剩余步数配对纯函数单测 |
| `apps/web/e2e/literature-taxonomy.spec.ts` | **新增** | ≤ 285 行 | 三层分面档案柜、OCEL 多锚点跨卷反查、马尔可夫期望步数、两级管理员原位校准防覆盖与 `430×932` 窄屏端到端测试 |

### 5.3 既有 E2E 零回归核对与新增 `literature-taxonomy.spec.ts` 验收矩阵

1. **`apps/web/e2e/wave3-stalker-cybernetics.spec.ts`（零修改回归必绿）**：
   - `prod` 面访问 `/literature` 仍于 `beforeLoad` 立即重定向 `/apps` 且发出 `0` 条治理 API 请求（`useLiteraturePage` 仅在非 `prod` 面渲染的子组件 `LiteraturePage` 内挂载）；
   - `runLiteratureTokensFlow` 与 `runLiteratureSearchWhyAndTagFlow` 使用的全部 `role` / `aria-label` / `label` / `button` 文本保持 100% 一致，无需修改一行测试代码。
2. **新增 `apps/web/e2e/literature-taxonomy.spec.ts` 六大端到端验证点**：
   - **外层门户业务域打通与 R223 多锚点入库**：配置工程门户 `category = "销售与合同"`，签发 `nx_lit_` 令牌并经 `/api/v1/literature/ingest` 上报携带 `objects: [{ objectType: "external", objectId: "CTR-2026-089", label: "年度销售主合同" }, { objectType: "host", objectId: "edge-node-01", label: "边缘网关节点" }]` 的外部信号，同时产生研发沙盒与用户意见案卷；
   - **第一层业务职能域分面导航**：在 `/literature` 验证顶部五大企业价值链业务域芯片与实时计数，点击 `销售与合同` 精确筛出对应工程案卷；
   - **第二层五大变更意图题材自动升格与筛选**：验证用户意见案卷自动归为 `纠偏`，常规沙盒演进案卷在收到掉线/失败信号后自动升格为 `应急`，点击 `应急` / `纠偏` 分面芯片精确过滤；
   - **OCEL 2.0 多锚点对象标签跨卷反查**：在案卷详情点击 `外部标识 · 年度销售主合同`（或 `CTR-2026-089`）锚点芯片，验证列表立即按 `objectType=external&objectId=CTR-2026-089` 过滤并支持一键清除锚点；
   - **内层 `8×8` 言行步轨迹与吸收马尔可夫 $N=(I-Q)^{-1}$ 期望剩余步数展示**：在存在 Stalker 步进样本的案卷详情中，验证 `region "言行步轨迹与马尔可夫预测"` 正确渲染言行步跃迁序列与期望剩余步数（或封存态 `0.0 步`）；
   - **两级管理员原位分类校准与锁死防覆盖**：验证普通工程协作者不显示校准写控件（且直调 `PATCH .../taxonomy` 回 `403`）；工程管理员在原位将案卷校准为自定义业务域 `"法务与合规"` + 题材 `"治理"`，状态翻为 `人工已校准`，再次向同 `correlationKey` 推入 `critical` 告警事件后分类保持 `"法务与合规" · "治理"` 不被冲掉，且时间线/`L3 球权与人工决策` 出现 `人工分类校准` 审计记录；最后在 `430×932` 视口下断言零横向溢出（`scrollWidth <= 430`）。

### 5.4 `ADR-0004` 视觉铁律、`430×932` 窄屏与无障碍自检

- **令牌与色彩**：100% 使用 `packages/ui-kit/src/styles.css` 具名语义类（`text-ui`、`text-caption`、`text-foreground`、`text-ink-2`、`text-ink-3`、`bg-card`、`bg-fill`、`bg-brand-soft`、`text-primary`、`border-border`、`rounded-card`、`rounded-control`）；`StatusBadge` 严格只用 `ok | warn | fail | neutral` 四色调；**零 `dark:` 前缀、零 `#hex`/`rgb`/`px` 硬编码、零内联 `style`、零网络字体、零按钮阴影、零原生弹窗**。
- **`430×932` 窄屏零横向溢出**：双层分面芯片栏与 OCEL 对象芯片一律 `flex flex-wrap`，长 `caseKey` / `objectId` 一律加 `max-w-full break-all`，校准表单在 `< 640px` 自动单列排布，所有时间统一调用 `formatLocalTime`。
