# 设计 3B：去官僚化控制芯核（`modules/cybernetics`）、跨面网关路由下发、人话监控桥（`tools/kuma-bridge.ts`）、名人堂占位（`modules/hall`）与 Wave 3 前端

| 项 | 内容 |
|---|---|
| 所属提案 | [`proposal.md`](proposal.md)（Wave 3 / Slice 3-0、Slice 3B-BE、Slice 3-FE） |
| 任务卡 | `T-0119`（`tools/kuma-bridge.ts` + `modules/hall` 占位）、`T-0121`（`0034` 迁移 + `modules/cybernetics` + `face-bridge` 路由下发与契约）、`T-0122`（Wave 3 前端与 Playwright E2E） |
| 架构视图对齐 | [`docs/architecture/workspace.dsl`](../../architecture/workspace.dsl) `L2`、`L3`、`E1-7`（`kuma-bridge` 防抖/整机合并/恢复结案与单服务掉线自动派沙盒）、`E1-8`（控制芯核去官僚化自动响应与跨面模型路由确认闭环） |
| 关联规格与前序 | [设计 3A](design-3a-stalker-and-literature.md)、[Wave 2 设计 2B：`modules/face-bridge`](../2026-12-10-two-tier-admin-bridge/design-2b-cross-face-bridge.md)、[`docs/adr/0004-视觉语言.md`](../../adr/0004-视觉语言.md)、[`modules/ai-gateway/module.md`](../../../modules/ai-gateway/module.md)、[`modules/dr-extension/kuma-client.ts`](../../../modules/dr-extension/kuma-client.ts) |

---

## 1. `tools/kuma-bridge.ts`：驻 `Dev` 机的人话多机监控桥（`T-0119`）

### 1.1 部署位置与零外部依赖工程约束

- **驻留形态**：与 `tools/serve.ts`、`tools/tunnel.ts` 同级的一等公民 TypeScript 工具，**仅驻留在 `Dev` 开发中枢机运行**（绝不放在 `Prod` 机上，防止 `Prod` 整机断网或宕机时无人报警）。支持常驻轮询模式（`node tools/kuma-bridge.ts --config <path>`）与单轮探针模式（`--once`）。
- **零新增 npm 包、免代理直连**：仅使用 Node 24+ 内建 `node:http`、`node:https`、`node:crypto`、`node:fs/promises`；出站请求一律创建独立 `Agent({ keepAlive: false })` **强制绕过宿主 `HTTP_PROXY` / `HTTPS_PROXY` / `NODE_USE_ENV_PROXY=1`**，单次硬超时缺省 `5_000 ms`、响应体上限 `1 MiB`、**`3xx` 重定向跟随次数 `0`**。
- **零明文令牌入配置**：配置文件仅声明 `ingestTokenEnv`（如 `"NEXUS_KUMA_BRIDGE_TOKEN"`），进程启动时从 `process.env[ingestTokenEnv]` 读取 `nx_lit_` 256 位 Bearer 令牌，日志与错误信息中绝不回显令牌。

### 1.2 三条核心行为铁律（纯状态机 `tools/kuma-bridge-core.ts`）

监控桥每轮（缺省间隔 `30_000 ms`，可配置）并发拉取各目标 `Prod` 节点的 Uptime-Kuma 公开状态页端点 `/api/status-page/<slug>` 与 `/api/status-page/heartbeat/<slug>`（对齐 `modules/dr-extension/kuma-client.ts` 的状态码语义：`1 → up`、`0 → down`、`2 → pending`、`3 → maintenance`；`maintenance` 与单次 `pending` 不计入故障），按节点独立推进纯函数状态机：

1. **① 单服务连续 2 次探测失败防抖（消除瞬时抖动误报）**：
   - 每个被监控服务维护 `consecutiveFailures` 计数器。
   - 第 1 次探测为 `down`：仅将 `consecutiveFailures` 置 `1` 并记录 `firstFailedAtMs`，**不向 `R223` 推送任何事件**；若下一轮恢复为 `up`，计数器静默归零，全程 `0` 告警。
   - **连续第 2 次探测仍为 `down`**（按 30 秒一拍约 60 秒）：确认服务掉线（`confirmedDown = true`），若未触发下方整机合并条件，则向 `Dev` 本机 `POST /api/event` 推送 1 条人话单服务掉线事件：
     - `kind`: `"kuma.service.down"`，`severity`: `"critical"`
     - `externalId`: `"kuma-svc-down:" + nodeId + ":" + serviceKey + ":" + String(firstFailedAtMs)`（网络重试幂等）
     - `correlationKey`: `"kuma:service:" + nodeId + ":" + serviceKey`（其中 `serviceKey` 优先取映射表配置的工程 `projectSlug`，未绑定工程时取归一化 `monitorId`）
     - `title`: `"生产节点 " + nodeLabel + " 上的服务「" + serviceLabel + "」连续两次探测无响应"`（完整 UTF-8 中文人话）。
2. **② 防刷屏整机合并（Kuma 不可达或同机 `>= 3` 个服务同掉 → 1 条整机连接中断事件）**：
   - 满足以下任一条件时，该节点进入 **`hostDown = true`（整机离线合并态）**：
     - **条件 A**：该节点 Kuma 状态页 HTTP 拉取自身连续 **2 次**超时、拒绝连接或非 `200`；
     - **条件 B**：该节点在同一轮中有 **`>= 3` 个服务**处于连续 `>= 2` 次探测失败的确认掉线态（缺省阈值 `hostMergeThreshold = 3`，可配置）。
   - **合并行为**：**立即抑制该节点下所有单服务 `kuma.service.down` 事件的逐条发送**，仅向 `POST /api/event` 发送 **1 条**整机级事件：
     - `kind`: `"kuma.host.down"`，`severity`: `"critical"`
     - `hostNode`: `nodeId`，`correlationKey`: `"kuma:host:" + nodeId`
     - `externalId`: `"kuma-host-down:" + nodeId + ":" + String(hostDownSinceMs)`
     - `title`: `"生产服务器「" + nodeLabel + "」连接中断"`
     - `summary`: 若因 Kuma 不可达触发，写 `"连续 2 次无法连接该生产服务器本机监控端点，请优先排查主机电源、网络或跨机隧道。"`；若因多服务同掉触发，写 `"该生产服务器同时有 N 个托管服务无响应（含：…），已自动合并为整机级告警防刷屏。"`。
   - 若某单服务在前一轮曾单独发过 `kuma.service.down`、下一轮因同机其他服务相继掉线升级为 `hostDown`，该节点后续轮次不再重复刷屏，待恢复时一并发送恢复结案信号。
3. **③ 恢复带持续时长自动结案**：
   - 当处于确认 `confirmedDown` 的单服务恢复为 `up`（或处于 `hostDown` 的节点恢复可达且掉线服务数降至 `0`）时，计算精确持续秒数 `durationSeconds = Math.max(1, Math.round((nowMs - downSinceMs) / 1000))` 与人话时长（如 `"持续 4 分 15 秒"`），推送恢复事件：
     - `kind`: `"kuma.service.recovered"` 或 `"kuma.host.recovered"`，`severity`: `"info"`
     - **`correlationKey` 与掉线时完全一致**（`"kuma:service:..."` 或 `"kuma:host:..."`）
     - `externalId`: `"kuma-recovered:" + correlationKey + ":" + String(downSinceMs)`
     - `title`: `"生产节点 " + nodeLabel + " 服务「" + serviceLabel + "」已恢复正常（持续 " + humanDuration + "）"`（或整机恢复文案）
     - `attributes`: `{ durationSeconds, downSince: iso(downSinceMs), recoveredAt: iso(nowMs) }`。
   - 该事件经 `R223` 入库后：文献馆自动将其追加至原故障案卷尾部，`modules/stalker` 消费 `literature.telemetry.ingested` 自动执行 `declare`（`completed`）解除死线并结案。

### 1.3 工具层真 HTTP 闭环测试（`tools/kuma-bridge.test.ts`）

注意 `tools/gates/l1.ts` 第 3 步通过 **`node --test "tools/gates/*.test.ts" "tools/*.test.ts" && pnpm run typecheck:root`** 执行工具层测试。因此 `tools/kuma-bridge.test.ts` 必须使用 Node 原生 `node:test` 与 `node:assert/strict`（不引入 `vitest`），在进程内拉起**真实监听 `127.0.0.1:0` 的假多节点 Kuma HTTP 服务与假 `R223` `POST /api/event` HTTP 服务**，覆盖：
1. 单次抖动（第 1 轮 `0`、第 2 轮 `1`）零告警；连续 2 轮 `0` 精确发出 1 条 `kuma.service.down`（验 Bearer 头与中文 UTF-8 正文），持续 `0` 不重复刷屏；第 4 轮回 `1` 发出带 `durationSeconds` 与同 `correlationKey` 的 `kuma.service.recovered`。
2. 同节点 3 个服务同时连续 2 轮 `0`，或节点 Kuma 端口连续 2 轮 `502`/断连，精确合并为 **1 条 `kuma.host.down`**（0 条单服务刷屏），恢复后发 `kuma.host.recovered`。
3. 在设置 `HTTP_PROXY=http://127.0.0.1:1` 坏代理环境下直连 `127.0.0.1` 假 Kuma 与假 `R223` 仍 100% 成功。

---

## 2. `modules/hall`：名人堂极简合规骨架占位（`T-0119` 建模块，`T-0120` 接组合根）

按产品负责人裁决，本期不做复杂的提名、唯一约束投票与 72h 收卷定时任务，仅保留最小可演进模块接缝：

- **文件清单（`modules/hall/`，零数据库表、零后台定时器）**：
  - `package.json`（`"@nexus/hall"`，仅依赖 `@hono/zod-openapi`、`@nexus/http-kit`、`hono`、`zod`）、`tsconfig.json`、`module.md`、`routes.ts`、`index.ts`、`hall.test.ts`。
- **唯一只读占位路由（`routes.ts`）**：
  - `GET /api/v1/hall/status`（`operationId: "getHallStatus"`，`route("user", ...)`，`all`、`dev`、`prod` 均挂载）
  - `200` 响应严格形状：`z.strictObject({ status: z.literal("placeholder"), enabled: z.literal(false), summary: z.string() })`，固定返回 `{ status: "placeholder", enabled: false, summary: "名人堂模块处于规划占位阶段，暂未开放提名与投票。" }`。

---

## 3. 数据库迁移 `0034_cybernetics_and_gateway_bridge.sql`（`T-0121`）

接续 `T-0120` 的 `0033_stalker_and_literature.sql`，`T-0121` 生成 **`apps/api/drizzle/0034_cybernetics_and_gateway_bridge.sql`**（`_journal.json` `idx: 34`）：

```sql
-- apps/api/drizzle/0034_cybernetics_and_gateway_bridge.sql

-- ==================== 1. modules/face-bridge 增量：跨面 AI 网关遥测与快照 ====================
ALTER TABLE "face_bridge_outbox" DROP CONSTRAINT "face_bridge_outbox_kind_check";
--> statement-breakpoint
ALTER TABLE "face_bridge_outbox"
  ADD CONSTRAINT "face_bridge_outbox_kind_check"
  CHECK ("face_bridge_outbox"."kind" IN (
    'roster_sync',
    'feedback_submit',
    'feedback_reply',
    'feedback_update',
    'ai_gateway_telemetry'
  ));
--> statement-breakpoint

CREATE TABLE "face_bridge_gateway_snapshots" (
  "node_id" text PRIMARY KEY NOT NULL,
  "overall_health" text NOT NULL,
  "ok_providers" integer NOT NULL DEFAULT 0,
  "total_providers" integer NOT NULL DEFAULT 0,
  "default_capability" text NOT NULL DEFAULT 'text',
  "strict_models" boolean NOT NULL DEFAULT false,
  "providers" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "routes" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "observed_at" timestamp with time zone NOT NULL,
  "synced_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint

-- ==================== 2. modules/cybernetics：版本化规则、三道熔断与待确认单 ====================
CREATE TABLE "cybernetics_cursors" (
  "consumer" text PRIMARY KEY NOT NULL,
  "last_event_id" bigint NOT NULL DEFAULT 0,
  "updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint

CREATE TABLE "cybernetics_rules" (
  "id" text PRIMARY KEY NOT NULL,
  "name" text NOT NULL,
  "description" text NOT NULL,
  "enabled" boolean NOT NULL DEFAULT true,
  "trigger_kind" text NOT NULL,
  "action_kind" text NOT NULL,
  "require_approval" boolean NOT NULL DEFAULT false,
  "cooldown_seconds" integer NOT NULL DEFAULT 1800,
  "max_hops" integer NOT NULL DEFAULT 3,
  "config" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "version" integer NOT NULL DEFAULT 1,
  "updated_by_id" uuid,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL,
  CONSTRAINT "cybernetics_rules_action_check"
    CHECK ("cybernetics_rules"."action_kind" IN (
      'alert_only',
      'enqueue_project_diagnosis',
      'upsert_ai_gateway_route'
    )),
  -- 数据库级铁律：修改 ai-gateway 模型路由表永远强制 require_approval = true，任何配置更新均不可绕过！
  CONSTRAINT "cybernetics_rules_gateway_approval_mandatory"
    CHECK ("cybernetics_rules"."action_kind" <> 'upsert_ai_gateway_route' OR "cybernetics_rules"."require_approval" = true),
  CONSTRAINT "cybernetics_rules_cooldown_check"
    CHECK ("cybernetics_rules"."cooldown_seconds" >= 0 AND "cybernetics_rules"."cooldown_seconds" <= 86400),
  CONSTRAINT "cybernetics_rules_max_hops_check"
    CHECK ("cybernetics_rules"."max_hops" >= 1 AND "cybernetics_rules"."max_hops" <= 3),
  CONSTRAINT "cybernetics_rules_version_check"
    CHECK ("cybernetics_rules"."version" >= 1)
);
--> statement-breakpoint

CREATE TABLE "cybernetics_rule_versions" (
  "rule_id" text NOT NULL REFERENCES "public"."cybernetics_rules"("id") ON DELETE cascade,
  "version" integer NOT NULL,
  "snapshot" jsonb NOT NULL,
  "actor_id" uuid,
  "created_at" timestamp with time zone NOT NULL,
  CONSTRAINT "cybernetics_rule_versions_pk" PRIMARY KEY("rule_id", "version")
);
--> statement-breakpoint

CREATE TABLE "cybernetics_cooldowns" (
  "fingerprint" text PRIMARY KEY NOT NULL,
  "rule_id" text NOT NULL,
  "last_triggered_at" timestamp with time zone NOT NULL,
  "expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "cybernetics_cooldowns_expires_idx" ON "cybernetics_cooldowns" USING btree ("expires_at");
--> statement-breakpoint

CREATE TABLE "cybernetics_approvals" (
  "id" uuid PRIMARY KEY NOT NULL,
  "case_key" text NOT NULL,
  "rule_id" text NOT NULL,
  "rule_version" integer NOT NULL,
  "action_kind" text NOT NULL,
  "target_node" text NOT NULL,
  "capability" text,
  "project_id" uuid,
  "title" text NOT NULL,
  "summary" text NOT NULL,
  "payload" jsonb NOT NULL,
  "status" text NOT NULL DEFAULT 'pending',
  "actor_id" uuid,
  "decision_note" text,
  "fail_count" integer NOT NULL DEFAULT 0,
  "last_error" text,
  "applied_result" jsonb,
  "executing_at" timestamp with time zone,
  "decided_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL,
  CONSTRAINT "cybernetics_approvals_status_check"
    CHECK ("cybernetics_approvals"."status" IN ('pending', 'executing', 'approved', 'rejected'))
);
--> statement-breakpoint
-- 同节点同能力路由在途确认单唯一互斥索引（数据库级第三道在途熔断）
CREATE UNIQUE INDEX "cybernetics_approvals_gateway_inflight_unique"
  ON "cybernetics_approvals" USING btree ("target_node", "capability")
  WHERE "status" IN ('pending', 'executing') AND "action_kind" = 'upsert_ai_gateway_route' AND "capability" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "cybernetics_approvals_status_created_idx"
  ON "cybernetics_approvals" USING btree ("status", "created_at" DESC);
--> statement-breakpoint

CREATE TABLE "cybernetics_evaluations" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "event_id" bigint,
  "case_key" text NOT NULL,
  "project_id" uuid,
  "host_node" text,
  "rule_id" text NOT NULL,
  "rule_version" integer NOT NULL,
  "causal_hop" integer NOT NULL DEFAULT 1,
  "fingerprint" text NOT NULL,
  "verdict" text NOT NULL,
  "detail" text NOT NULL,
  "task_id" uuid,
  "approval_id" uuid,
  "created_at" timestamp with time zone NOT NULL,
  CONSTRAINT "cybernetics_evaluations_verdict_check"
    CHECK ("cybernetics_evaluations"."verdict" IN (
      'auto_executed',
      'approval_created',
      'alert_only',
      'breaker_cooldown',
      'breaker_hop_limit',
      'breaker_in_flight',
      'skipped_disabled'
    ))
);
--> statement-breakpoint
CREATE INDEX "cybernetics_evaluations_created_idx"
  ON "cybernetics_evaluations" USING btree ("created_at" DESC, "id" DESC);
--> statement-breakpoint
CREATE INDEX "cybernetics_evaluations_project_verdict_idx"
  ON "cybernetics_evaluations" USING btree ("project_id", "verdict", "created_at" DESC)
  WHERE "project_id" IS NOT NULL AND "task_id" IS NOT NULL;
```

---

## 4. 第四层：`modules/cybernetics` 去官僚化规则、三道硬熔断与两大业务闭环（`T-0121`）

### 4.1 「人在环上 ≠ 事事审批」与三道防循环硬熔断

1. **内置种子规则（启动时 `seedRulesAtBoot` 幂等补齐，`cybernetics_rules` 非空时不覆盖管理员修改）**：

   | `rule.id` | `trigger_kind` | `action_kind` | `require_approval` | `cooldown_seconds` | `max_hops` | 行为定义 |
   |---|---|---|---|---|---|---|
   | `kuma-host-offline-alert` | `kuma.host.down` | `alert_only` | `false` | `900`（15m） | `3` | **整机/隧道离线只告警不派码**：记录评估留痕与文献案卷，`Stalker` 球在系统管理员，**绝不触发任何工程代码沙盒** |
   | `kuma-service-down-diagnose` | `kuma.service.down` | `enqueue_project_diagnosis` | `false` | `1800`（30m） | `3` | **单工程服务掉线自动派沙盒排障**：过三道熔断后直调 `queue.enqueueInternal` 唤醒 `Dev` OpenHands 沙盒诊断修码交 6 键回执，**零前置人工审批** |
   | `ai-gateway-health-route-switch` | `ai-gateway.degraded` | `upsert_ai_gateway_route` | **`true`（库约束锁死）** | `1800`（30m） | `3` | 当 `Prod`（或本机）`ai-gateway` 健康恶化且存在可用备选供应商/模型（或管理员/AI 主动拟定建议）时，生成**路由切换确认单**待系统管理员两步确认 |

   管理员每次通过 `PATCH /api/v1/cybernetics/rules/{ruleId}` 修改 `enabled`、`cooldownSeconds`、`requireApproval`（`upsert_ai_gateway_route` 不可设为 `false`，违者回 `422 cybernetics_gateway_approval_mandatory`）或 `config` 时，在同一事务内将 `version = version + 1`、写入 `cybernetics_rule_versions` 不可变快照并发射 `cybernetics.rule.updated`。

2. **三道防循环硬熔断（`breakers.ts`，每次规则命中必须按序全过，任一拦截均写 `cybernetics_evaluations` 并发射 `cybernetics.evaluation.recorded` 供 `/why` L2 层透明展示）**：
   - **第一道：同指纹冷却窗（`breaker_cooldown`）**：计算确定性指纹（如 `"kuma-svc-down:" + projectId` 或 `"gw-degraded:" + targetNode + ":" + capability`），查 `cybernetics_cooldowns` 若 `expires_at > now` 则直接折叠拦截。
   - **第二道：因果跳数上限（`breaker_hop_limit`，`hop <= 3`）**：从触发事件载荷提取上游跳数 `parentHop`（外部信号/人工动作为 `0`），本次派生动作为 `hop = parentHop + 1`；若 `hop > Math.min(3, rule.maxHops)` 立即硬熔断拦截，彻底消灭自动化规则自激死循环。
   - **第三道：同卷 / 同对象在途互斥（`breaker_in_flight`，零改动 `modules/queue`）**：
     - 对 `enqueue_project_diagnosis`：先走 `cybernetics_evaluations_project_verdict_idx` 查询本模块 `cybernetics_evaluations` 表中同 `project_id`（或同 `case_key`）最近一条 `verdict = 'auto_executed' AND task_id IS NOT NULL` 的记录，调用主干 `modules/queue` 既有公开只读口 **`queue.service.taskFactsOf(taskId)`**：若返回事实仍处于 **`status ∈ {'queued', 'running', 'waiting'}`**（叠加 `queue.service.enqueueInternal` 自身的 `(project_id, dedupe_key)` 部分唯一索引兜底），或同 `case_key` 已有未结待确认单，立即以 `breaker_in_flight` 熔断跳过；
     - 对 `upsert_ai_gateway_route`：同 `(targetNode, capability)` 已有 `pending | executing` 待确认单时（同步受 `cybernetics_approvals_gateway_inflight_unique` 部分唯一索引兜底），熔断跳过不重复建单。

### 4.2 闭环一：Kuma 生产掉线 → `Dev` OpenHands 沙盒自动排障 → `blocked + asks` 保活沙盒防自动合入发版 → 工程管理员预览发版 → Kuma 恢复结案

> **与主干 `modules/queue/settle.ts` & `deploy.autoRelease` 的关键对齐裁决（零侵入 `modules/queue`）**：
> 主干 `modules/queue/settle.ts:77, 150` 收到队列任务的 `status: "done"` 回执后会在下一拍自动执行 `mergeSandbox` 合入裸仓并销毁沙盒，且 `apps/api/src/compose.ts:194` 会经 `onMerged → deploy.service.onMerged` 对启用 `autoRelease: true` 的绑定自动向 `Prod` 发版。为刚性兑现「绝不跳过人裸发 `Prod`，必经工程管理员在 `/dev` 预览核验」，`kuma-service-down-diagnose` 注入给 `queue.service.enqueueInternal` 的排障任务指令**明确要求代理在隔离沙盒分支完成根因定位与候选修复提交后，提交 `status: "blocked"` 且携带结构化 `asks`（不少于 2 个候选项：预览确认合入发版 / 继续调整 / 误报废弃）的 6 键回执**（集成测试直接复用 `modules/sessions/testing/fake-assistant.ts:27` 原生支持的 `FAKE_COMMIT + FAKE_BLOCKED + FAKE_ASK`）。如此：队列在 `settle.ts:128` 确定性停在 `waiting` **完整保活未合入沙盒且绝不触发自动合入与 `autoRelease`**，`Stalker` 经 `Pl → Rq` 将球切给工程管理员在 `/dev` 同源预览、两步确认合入（`queue` 自动走 `finishByPersonMerge` 收口任务）并手动触发七步发布！

```mermaid
sequenceDiagram
  participant KB as tools/kuma-bridge.ts (驻 Dev)
  participant LIT as modules/literature (R223)
  participant EL as EventLog (events 表)
  participant CYB as modules/cybernetics
  participant Q as modules/queue & sessions (OpenHands)
  participant STK as modules/stalker
  participant PA as 工程管理员 (/dev 工作台)

  KB->>LIT: 1. POST /api/event (Bearer nx_lit_... · 单服务连续 2 次失败 kuma.service.down)
  LIT->>EL: 2. 幂等归卷 + emit literature.telemetry.ingested + notify()
  EL-->>STK: 3. 游标开卷 (Op · source_kind='kuma_outage')
  EL-->>CYB: 4. 命中 kuma-service-down-diagnose · 过 30m 冷却 / hop=1<=3 / taskFactsOf 无在途互斥
  alt 若上报的是 kuma.host.down (整机/隧道离线)
    CYB->>EL: 仅记 alert_only 告警系统管理员，绝不派代码沙盒！
  else 单工程服务连续掉线 (命中已登记 projectSlug)
    CYB->>Q: 5. 自动调 queue.service.enqueueInternal(source='cybernetics', priority='high')
    Q->>EL: 6. OpenHands 隔离沙盒启动(Pl) → 定位原因并在沙盒分支提交候选修复 → 交 6 键回执(status='blocked' + asks，队列停在 waiting 保活沙盒防自动合入与 autoRelease)
    EL-->>STK: 7. 自动映射 Pl → Rq · 将球切给该工程 project_admin ("候选修复就绪，请预览、合入并发布")
    PA->>Q: 8. 在 /dev 同源预览核验 → 两步确认合入裸仓(finishByPersonMerge) → 两步确认触发七步发布上线 (绝不跳过人裸发 Prod)
    KB->>LIT: 9. 探测生产服务恢复绿灯 → POST /api/event (kuma.service.recovered + durationSeconds)
    LIT->>EL: 10. 追加恢复记录至同案卷 + emit literature.telemetry.ingested
    EL-->>STK: 11. 经 deriveClosureSteps 自动落锤 Dc (status='completed')，清死线、球权归零结案
  end
```

### 4.3 闭环二：跨面修改 `Prod` 机 `ai-gateway` 模型路由表（与 `ed6ef16` 主干 `modules/face-bridge` 无缝衔接契约）

1. **主干 `modules/face-bridge` 实代码对接要点与三条契约红线**：
   - **复用既有 M2M 鉴权与传输骨架**：复用 `modules/face-bridge/guard.ts`（`createFaceBridgeM2mGuard` → `FaceBridgeModule.m2mGuard`，已在 `apps/api/src/app.ts:129` 挂于 `${API_PREFIX}/bridge/m2m/*`）、`transport.ts`（`directBridgeTransport`，在 `BridgeM2mEndpointPath` 联合类型追加 `"/api/v1/bridge/m2m/ai-gateway-telemetry"` 与 `"/api/v1/bridge/m2m/ai-gateway-routes"`）及 `outbox.ts`（在 `shared-types.ts` `OutboxKind` 追加 `"ai_gateway_telemetry"`）。
   - **行数红线拆分保护**：主干 `modules/face-bridge/service.ts` 已达 `277/300` 行、`outbox.ts` 已达 `274/400` 行、`index.ts` 已达 `266/400` 行。因此新增路由声明、仓储与网关同步逻辑**必须独立拆入 `routes-gateway.ts`、`repo-gateway.ts`、`gateway-sync.ts`**，`service.ts` 仅做单行方法委托，严守 `service.ts ≤ 300` 行。
   - **严守 `face-bridge-contract.test.ts:169` 零敏感字段名红线（不放宽正则）**：存量契约测试对所有 `/api/v1/bridge/*` 字段名断言 `not.toMatch(/password|salt|hash|secret|token|key|verifier|pwv/i)`。因此跨面桥的 3 条新接口 Schema 中**严禁出现 `apiKeyEnvVar`、`max_tokens`、`caseKey` 等含 `token`/`key` 子串的字段名**：模型默认生成上限字段在 `/api/v1/bridge/*` 契约上统一命名为 **`params: { temperature?: number, topP?: number, maxOutput?: number }`**，在 `gateway-sync.ts` 内部与 `aiGateway` 的 `{ temperature, top_p, max_tokens }` 做无损双向映射，使 `face-bridge-contract.test.ts` 在由 8 条扩充为 11 条操作时保持安全正则一字不松动！

   | `operationId` | 方法与路径 | OpenAPI 级别 | 挂载面与鉴权 | 请求 / 响应精确契约 |
   |---|---|---|---|---|
   | `syncBridgeAiGatewayTelemetryM2m` | `POST /api/v1/bridge/m2m/ai-gateway-telemetry` | `public` | `faceBridgeM2mGuard`（`dev`、`all`；`prod` 回 `404`） | **何时发**：启用 `faceBridge`（`mode === "prod"`）的 `Prod` 节点在 `start()` 完成及本地 `EventLog` 出现 `ai-gateway.health.changed`、`ai-gateway.route.*`、`ai-gateway.provider.*`、`ai-gateway.config.updated` 时，经组合根注入的 `FaceBridgeAiGatewayPort` 读取本地 `aiGateway.service.{health,listRoutes,listProviders,getConfig}` 脱敏快照压入 `face_bridge_outbox`（`kind = 'ai_gateway_telemetry'`，`dedupe_key = 'ai_gateway_telemetry'` 自动合并最新态）异步推至 `Dev`。<br>**请求体**：`{ sourceNode: string, overallHealth: OverallHealthStatus, okProviders: number, totalProviders: number, defaultCapability: string, strictModels: boolean, providers: Array<{ id: uuid, slug: string, name: string, models: string[] }>, routes: BridgeGatewayRouteItem[], observedAt: isoDatetime }`（校验 `sourceNode === headerNodeId`，不符回 `403 bridge_node_mismatch`）。<br>**`Dev` 处理**：幂等 `UPSERT face_bridge_gateway_snapshots`；若 `overallHealth` 较前值变化，同事务发射 `face-bridge.gateway.health-changed`（`{ nodeId, from, to, okProviders, totalProviders }`），每次同步发射 `face-bridge.gateway.synced`。<br>**响应**：`200 { synced: true }` |
   | `applyBridgeAiGatewayRouteM2m` | `POST /api/v1/bridge/m2m/ai-gateway-routes` | `public` | `faceBridgeM2mGuard`（`prod`、`all`；`dev` 回 `404`） | **何时发**：`Dev` 系统管理员两步确认批准路由切换确认单后，由 `Dev` `faceBridge.service.dispatchAiGatewayRoute(targetNode, input)` 签名直连目标 `Prod`（核验 `headerNodeId === "dev"`，否则回 `403 bridge_node_mismatch`）。<br>**请求体**：`{ approvalId: uuid, actorId: uuid, capability: string, providerId: uuid | null, providerSlug?: string | null, model: string, params?: { temperature?: number, topP?: number, maxOutput?: number }, note: string }`。<br>**`Prod` 处理**：若 `providerId === null && providerSlug != null`，先按 `slug` 反查本地 `aiGateway.service.listProviders()` 解析 UUID；将 `params` 映射为 `{ temperature, top_p, max_tokens }` 后调用既有公开方法 **`aiGateway.service.upsertRoute(actorId, capability, { providerId, model, params, note }, traceId)`**（零改动 `modules/ai-gateway` 内部代码！`Prod` 自动刷快照、探活、写 `ai-gateway.route.upserted` 并入列一次遥测回传 `Dev`）。若校验不合（如模型不在供应商目录）回 `422`。<br>**响应**：`200 { applied: true, nodeId: string, route: BridgeGatewayRouteItem }` |
   | `listBridgeAiGatewayNodes` | `GET /api/v1/bridge/ai-gateway-nodes` | `admin` | Cookie 会话（`dev`、`all`；`prod` 回 `404`） | 返回 `Dev` 已同步的全部 `Prod` 节点网关快照（在 `all` 一体模式下额外附带 `nodeId: "local"` 本机实时快照），供系统管理员查看各节点当前模型路由并拟定切换单。<br>**响应**：`200 { nodes: BridgeGatewayNodeSnapshotView[] }` |

2. **待确认单生成与两阶段 CAS 批准执行（`modules/cybernetics/approvals.ts`）**：
   - **两条生成路径**：
     - **自动感知建单**：当 `face-bridge.gateway.health-changed`（或一体模式本机 `ai-gateway.health.changed`）恶化为 `'degraded' | 'down'`，且该节点快照（或规则 `config.fallbackRoutes`）存在备选供应商与模型时，过三道熔断后自动创建 `status = 'pending'` 的路由切换确认单，并发射 `cybernetics.approval.created`（`Stalker` 或顶栏提醒系统管理员确认）。
     - **主动拟定建单**：系统管理员（或运维工具）调用 `POST /api/v1/cybernetics/route-proposals`（`admin` 级）提交 `{ targetNode, capability, providerId, providerSlug?, model, params?, note?, summary }`，直接创建 `status = 'pending'` 的路由切换确认单（同样受 `(targetNode, capability)` 在途唯一索引保护，防重复建单回 `409 cybernetics_approval_in_flight`）。
   - **系统管理员两步确认批准（`POST /api/v1/cybernetics/approvals/{approvalId}/approve`，`admin` 级）**：
     - **阶段 1（原子抢占锁）**：`UPDATE cybernetics_approvals SET status = 'executing', actor_id = $callerId, executing_at = $now, updated_at = $now WHERE id = $approvalId AND status = 'pending' RETURNING *`；若返回 `0` 行，立即回 **`409 cybernetics_approval_not_pending`**，保证并发双击或多管理员同点绝不重复跨机下发！
     - **阶段 2（跨面签名下发或本机直调）**：
       - 若 `targetNode === "local"`（一体模式）：直接调注入的本机 `localAiGateway.upsertRoute(caller.id, capability, routeInput, traceId)`；
       - 若 `targetNode` 为远端 `Prod` 节点：调 `faceBridge.dispatchAiGatewayRoute(targetNode, { approvalId, actorId: caller.id, ...routeInput })` 走 HMAC-SHA256 签名通道下发目标 `Prod`。
     - **阶段 3（落锤核销或安全退回）**：
       - 下发成功：在单事务内 `UPDATE cybernetics_approvals SET status = 'approved', decision_note = $note, applied_result = $route, last_error = NULL, decided_at = $now, updated_at = $now WHERE id = $approvalId AND status = 'executing'`，并发射 **`cybernetics.approval.decided`**（`{ approvalId, caseKey, ruleId, ruleVersion, targetNode, capability, decision: "approved", actorId: caller.id }`）→ `eventLog.notify()` → **文献馆游标自动摄入该事件写入同案卷 `L3_decision`/`L4_outcome` 完成核销**！
       - 远端网络不可达或校验拒绝：将状态安全退回 `'pending'`（`fail_count = fail_count + 1`，`last_error = safeReason`），发射 `cybernetics.approval.failed` 并返回 `502` / `422`，前端卡内经 `failureOf` 常显错误原因，系统管理员待网络恢复后可再次批准重试或点驳回。
   - **系统管理员驳回（`POST /api/v1/cybernetics/approvals/{approvalId}/reject`，`admin` 级）**：
     - 单条 `UPDATE ... SET status = 'rejected', actor_id = $callerId, decision_note = $note, decided_at = $now WHERE id = $approvalId AND status = 'pending'` + 同事务发射 `cybernetics.approval.decided`（`decision: "rejected"`），文献馆同步归档结案。

### 4.4 `modules/cybernetics` HTTP 契约总表（全部 `admin` 级，`all`/`dev` 挂载，`prod` 回 `404`）

| `operationId` | 方法与路径 | 访问级别 | 核心请求 / 响应契约 |
|---|---|---|---|
| `listCyberneticsRules` | `GET /api/v1/cybernetics/rules` | `admin` | `200`: `{ rules: CyberneticsRuleView[], activeCooldownCount: number }` |
| `getCyberneticsRuleVersions` | `GET /api/v1/cybernetics/rules/{ruleId}/versions` | `admin` | 查看指定规则的不可变历史版本链（`version DESC`）；不存在回 `404`。<br>`200`: `{ ruleId: string, versions: CyberneticsRuleVersionView[] }` |
| `updateCyberneticsRule` | `PATCH /api/v1/cybernetics/rules/{ruleId}` | `admin` | 请求体：`{ enabled?: boolean, cooldownSeconds?: 0..86400, requireApproval?: boolean, description?: string, config?: Record<string, unknown> }`。试图将 `upsert_ai_gateway_route` 的 `requireApproval` 改为 `false` 回 `422 cybernetics_gateway_approval_mandatory`；真变了才递增 `version` 并记快照。<br>`200`: `{ rule: CyberneticsRuleView }` |
| `listCyberneticsEvaluations` | `GET /api/v1/cybernetics/evaluations` | `admin` | 三道熔断与自动执行审计透明墙：`{ verdict?: EvaluationVerdict, ruleId?: string, caseKey?: string, limit?: 1..100 }`。<br>`200`: `{ evaluations: CyberneticsEvaluationView[] }` |
| `listCyberneticsApprovals` | `GET /api/v1/cybernetics/approvals` | `admin` | 待确认单列表：`{ status?: "pending"\|"executing"\|"approved"\|"rejected", limit?: 1..100 }`。<br>`200`: `{ approvals: CyberneticsApprovalView[], pendingCount: number }` |
| `createCyberneticsRouteProposal` | `POST /api/v1/cybernetics/route-proposals` | `admin` | 拟定跨面或本机 `ai-gateway` 路由切换确认单：`{ targetNode: string, capability: string, providerId: uuid \| null, providerSlug?: string \| null, model: string, params?: RouteParams, note?: string, summary: string }`。同 `(targetNode, capability)` 已有在途单回 `409 cybernetics_approval_in_flight`。<br>`201`: `{ approval: CyberneticsApprovalView }` |
| `approveCyberneticsApproval` | `POST /api/v1/cybernetics/approvals/{approvalId}/approve` | `admin` | 请求体：`{ note?: string }`。执行两阶段 CAS `pending → executing → approved` 并跨面签名下发 `Prod` `aiGateway.upsertRoute`。<br>`200`: `{ approval: CyberneticsApprovalView }` |
| `rejectCyberneticsApproval` | `POST /api/v1/cybernetics/approvals/{approvalId}/reject` | `admin` | 请求体：`{ note?: string }`。CAS `pending → rejected` 并记 `actorId`。<br>`200`: `{ approval: CyberneticsApprovalView }` |

---

## 5. Wave 3 前端交互设计与 `ADR-0004` 合规布局（`T-0122`，单文件 `≤ 300` 行）

### 5.1 导航接入与 `prod` 面零泄漏守卫

1. **侧栏入口（`apps/web/src/components/app-sidebar.tsx`）**：
   - 仅在 `ALL_NAV_GROUPS`（`faceMode !== "prod"`）挂载，生产面 `PROD_NAV_GROUPS` **零新增入口**：
     - 「开发」组新增：**`待我接球`**（`/stalker`，图标 `Radar` 或 `Target`，所有人可见，右侧附 `StalkerNavBadge` 60 秒轮询展示本人待接球 + 超期数；为 0 时不画徽标）与 **`文献馆`**（`/literature`，图标 `BookOpen` 或 `Library`，对系统管理员与有可编辑工程的用户可见）。
     - 「平台」组新增：**`控制芯核`**（`/cybernetics`，图标 `Cpu` 或 `ShieldAlert`，`adminOnly: true`，右侧附 `CyberneticsNavBadge` 展示 `pendingCount` 待确认单数）。
2. **`prod` 面双重硬守卫**：`routes/stalker.tsx`、`routes/literature.tsx`、`routes/cybernetics.tsx` 均与 `routes/dev.tsx` 一致，在 `beforeLoad` 中当 `faceMode === "prod"` 时立即 `redirect({ to: "/apps", replace: true })`，确保生产面发出 `0` 个研发治理接口请求；非系统管理员直接访问 `/cybernetics` 渲染既有 `<AdminRequired>` 挡板且零管理请求。

### 5.2 三大核心页面交互闭环

1. **`/stalker` —— 待我接球（Stalker 活任务球权雷达与吸收马尔可夫实证预测）**：
   - 页头 `PageHeader` 展示「待我接球」，下方紧接紧凑的**吸收马尔可夫实证可预测性摘要栏**（调 `getStalkerMarkovMetrics`：当 `computable === true` 时展示当前各主要在途态的期望剩余结案步数 $\mathbf{t} = N\mathbf{1}$ 与按期办结率/违约率 $B = NR$；样本不足时优雅展示 `"历史样本积累中"`），以及三段筛选条：`待我接球 (N)`（默认，调 `listMyBallStalkerItems`）、`超期悬空榜 (M)`（调 `listOverdueStalkerItems`）、`工程在途总览`（调 `listStalkerItems`，支持按所辖工程筛选）。
   - 每张球权卡片清晰展示四要素：① **当前八态基徽标与状态色调**（`StatusBadge` 合法四色：`working`→`ok`、`blocked`→`warn`、`expired`→`fail`、`open`→`neutral`，配中文标签 `意见` / `提问` / `请示` / `指令` / `承诺` / `汇报` / `宣告` / `超期违约` 及连问 $k_t$、跳数 $h_t$ 计数）；② **球在谁手与法定下句集合**（`ballLabel` + `期待下一步：expectedNext`）；③ **死线倒计时 / 违约时长**（统一用 `formatLocalTime(item.deadlineAt)` 并标明剩余或已违约分钟数）；④ **一键直达现场深链**（带 `sandboxId`/`projectId` 直跳 `/dev?project=<id>&channel=build&sandbox=<id>`；带 `feedbackItemId` 直跳 `/feedback`；点击「矩阵步进轨迹」展开右侧抽屉查看 `getStalkerItem` 完整步进链）。
2. **`/literature` —— 文献馆（多维检索、不可篡改时间线、`/why` 溯源与现实反馈打标）**：
   - **顶部多维检索栏**：关键词搜索框 `q`（占位符用 `text-ink-4`）、工程下拉（`listProjects`）、来源筛选（全部 / `kuma-bridge` / `sessions` / `cybernetics` / `feedback` / `deploy`）、严重度筛选、人工反馈标签筛选（`全部` / `未打标` / `有效处置` / `误报噪音`）；系统管理员页头右侧附「外部事件源令牌」按钮展开 `LiteratureTokensDrawer`（签发、轮换、吊销 `nx_lit_` 256 位 Bearer 令牌，一次性明文回显条）。
   - **主区左列案卷清单 + 右列（窄屏自动叠为下方面板）案卷详情与 `/why` 双视图切换**：
     - **「时间线」视图**：按因果发生顺序展示案卷内全部不可篡改条目（含脱敏标识与结构化属性）。
     - **「`/why` 因果溯源」视图**（调 `getLiteratureCaseWhy`）：纵向清晰呈现 `L1 触发信号` → `L2 规则与熔断判定（含规则版本号）` → `L3 球权与人工决策（含真实操作人）` → `L4 执行回执与现实核销` 四层证据卡片。
     - **「人工现实反馈打标」操作栏**：系统管理员或本工程管理员可点击 **`标为有效处置`** / **`标为误报噪音`**（附可选单行备注输入，调 `tagLiteratureCaseFeedback`），当前标签常显于案卷头部，错误统一走 `failureOf(result)` 行内提示，零原生弹窗。
3. **`/cybernetics` —— 控制芯核（待确认单闸门、版本化规则与三道熔断观测）**：
   - **第一区：`ai-gateway` 模型路由切换待确认单（置顶醒目）**：
     - 展示所有 `pending` / `executing` 确认单（显示目标节点如 `prod-alpha` 或 `local`、目标能力如 `text`、拟切换的目标供应商/模型、触发案卷 `/why` 深链、规则版本及上次失败提示 `lastError`），每单提供 8 秒两步确认 `ConfirmButton`（**`批准并跨面下发`** 与 **`驳回`**）。
     - 页头提供 **`+ 拟定路由切换单`** 按钮，展开内联表单（从 `GET /api/v1/bridge/ai-gateway-nodes` 选择目标生产节点、能力及该节点在册供应商与模型，提交 `createCyberneticsRouteProposal`），底下附近期已裁决确认单折叠列表。
   - **第二区：版本化规则清单（`cybernetics_rules`）**：
     - 每行展示规则名、当前版本号 `vN`、触发器 → 动作说明、冷却窗秒数、是否需人工确认（`upsert_ai_gateway_route` 常显「强制人工两步确认」锁定标识）；支持行内开关启停、调整冷却秒数保存（递增版本）及点击「版本历史」抽屉查看 `getCyberneticsRuleVersions` 快照。
   - **第三区：三道熔断与自动执行透明审计流（`cybernetics_evaluations`）**：
     - 按判定结论筛选（全部 / 自动派单执行 / 已产确认单 / 整机仅告警 / 冷却窗折叠 / 跳数上限熔断 / 在途互斥拦截），让管理员一眼看清哪些故障已自动派往沙盒、哪些重复风暴被哪一道熔断器挡住。

---

## 6. 文件拆分预算与全链路验证清单（`T-0119`、`T-0121`、`T-0122`）

### 6.1 后端、工具与前端文件预算（后端单文件 `≤ 400` 行、`service.ts ≤ 300` 行；前端全部 `≤ 300` 行）

| 归属任务卡 | 文件路径 | 预算行数 | 职责说明 |
|---|---|---|---|
| `T-0119` | `tools/kuma-bridge-core.ts` / `tools/kuma-bridge.ts` | ≤ 240 / ≤ 260 行 | 2 次防抖 + 整机合并 + 恢复时长纯状态机；免代理 HTTP 拉取与 `R223` Bearer 推送 CLI |
| `T-0119` | `tools/kuma-bridge.test.ts` | ≤ 320 行 | `node:test` 真本地 `127.0.0.1` 假 Kuma + 假 `R223` 闭环测试（防抖、整机合并、恢复时长、绕坏代理） |
| `T-0119` | `modules/hall/{package.json,tsconfig.json,module.md,routes.ts,index.ts,hall.test.ts}` | 各 ≤ 80 行 | 名人堂极简合规模块骨架占位与自测 |
| `T-0121` | `modules/face-bridge/{routes-gateway.ts,repo-gateway.ts,gateway-sync.ts}` + `schema.ts`/`routes.ts`/`repo.ts`/`outbox.ts`/`transport.ts`/`shared-types.ts`/`service.ts`/`index.ts` 微小增量 | 新文件各 ≤ 190 行（`service.ts ≤ 295` 行） | `Prod → Dev` `ai_gateway_telemetry` 异步同步、`face_bridge_gateway_snapshots` 落库与 `Dev → Prod` 签名路由下发 |
| `T-0121` | `modules/cybernetics/{module.md,package.json,index.ts,schema.ts}` | 各 ≤ 180 行 | 控制芯核模块卡、包声明、唯一出口与 6 张表定义 |
| `T-0121` | `modules/cybernetics/{routes.ts,schemas.ts,codes.ts,events.ts}` | 各 ≤ 210 行 | 8 条 `admin` 路由纯数据声明、Zod 契约、错误码与 5 类事件 |
| `T-0121` | `modules/cybernetics/{repo.ts,repo-approvals.ts}` | 各 ≤ 260 行 | 规则/版本/冷却/评估 SQL 与待确认单两阶段 CAS SQL |
| `T-0121` | `modules/cybernetics/{seed.ts,breakers.ts,consumer.ts,approvals.ts,service.ts}` | 各 ≤ 240 行 | 3 条内置种子规则、三道硬熔断纯判定、游标自动响应调度、两阶段 CAS 跨面路由下发与薄门面服务（`≤ 220` 行） |
| `T-0121` | `apps/api/src/cybernetics-module.ts` + `compose*.ts` / `contract-sources.ts` 增量 | 新增 ≤ 140 行 | 组合根接线 `queue.service.{enqueueInternal,taskFactsOf}`、`faceBridge` 与 `aiGateway` 窄端口，`prod` 面屏蔽 |
| `T-0122` | `apps/web/src/routes/stalker.tsx` + `components/stalker/{stalker-card.tsx,stalker-steps-drawer.tsx,nav-badge.tsx}` | 各 ≤ 230 行 | 待我接球活任务雷达三视图、步进轨迹抽屉、现场深链与侧栏徽标 |
| `T-0122` | `apps/web/src/routes/literature.tsx` + `components/literature/{case-filter-bar.tsx,case-detail-panel.tsx,case-why-panel.tsx,tokens-drawer.tsx}` | 各 ≤ 250 行 | 文献馆多维检索、时间线、`/why` 四层溯源、有效/误报打标与 `nx_lit_` 令牌管理抽屉 |
| `T-0122` | `apps/web/src/routes/cybernetics.tsx` + `components/cybernetics/{approvals-panel.tsx,route-proposal-form.tsx,rules-panel.tsx,evaluations-panel.tsx,nav-badge.tsx}` | 各 ≤ 250 行 | 控制芯核路由切换待确认单（两步确认）、拟定表单、规则版本与三道熔断审计流 |
| `T-0122` | `apps/web/src/components/app-sidebar.tsx` | ≤ 260 行 | `ALL_NAV_GROUPS` 挂载 `/stalker`、`/literature`、`/cybernetics`（`PROD_NAV_GROUPS` 不挂载） |
| `T-0122` | `apps/web/e2e/wave3-stalker-cybernetics.spec.ts` | ≤ 280 行 | Playwright 真实入口形状端到端验收 + `430×932` 窄屏零横向溢出断言 |

### 6.2 核心集成测试必测场景（`T-0121` L2）

1. **`apps/api/src/cybernetics-kuma.integration.test.ts`**：
   - **整机离线不派码**：经 `POST /api/event` 推入 `kuma.host.down` → 验证文献馆成卷、`Stalker` 球在 `system_admin`、`cybernetics_evaluations` 记 `alert_only`，且 **`queue_tasks` 新增任务数为 `0`**！
   - **单服务掉线自动派沙盒 + 保活防自动发版 + 三道熔断护栏**：推入已登记工程（甚至绑定了 `autoRelease: true`）的 `kuma.service.down` → 验证零审批自动入队 `queue_tasks`（`source = 'cybernetics'`）并唤醒假助手沙盒（`FAKE_COMMIT + FAKE_BLOCKED + FAKE_ASK`）提交候选修复并交 `blocked + asks` 6 键回执 → 验证队列任务停在 `waiting` 保活未合入沙盒、**零自动合入且零触发 `autoRelease` 裸发 `Prod`**，`Stalker` 经 `Pl → Rq` 将球切给该工程 `project_admin`；此时未结期间若冷却过期前/后再次推入同工程 `kuma.service.down` 分别被 `breaker_cooldown` 与 `breaker_in_flight`（`queue.service.taskFactsOf` 识别 `waiting`）拦截；伪造 `causalHop = 3` 事件被 `breaker_hop_limit` 拦截；工程管理员合入并推入 `kuma.service.recovered` 后 `Stalker` 经 `deriveClosureSteps` 自动落锤 `declare`（`completed`）结案。
2. **`apps/api/src/cybernetics-gateway-dual.integration.test.ts`（双独立 PGlite 实例：`Prod` + `Dev` 真 `127.0.0.1` HTTP 签名桥）**：
   - `Prod` 实例配置供应商与初始 `text` 能力路由并模拟健康降级 → `face_bridge_outbox` 自动经 HMAC 签名同步 `ai_gateway_telemetry` 至 `Dev` → `Dev` 自动生成（及管理员调 `POST /api/v1/cybernetics/route-proposals` 拟定）路由切换确认单（`status = 'pending'`，同能力重复建单回 `409`）。
   - 系统管理员在 `Dev` 调 `POST /api/v1/cybernetics/approvals/{id}/approve`（同时并发发起第二次请求验证 CAS 拦截回 `409`）→ `Dev` 经 `POST /api/v1/bridge/m2m/ai-gateway-routes` HMAC 签名下发 `Prod` → 验证 **`Prod` 数据库 `ai_gateway_routes` 立即切换为新模型且发出 `ai-gateway.route.upserted`**、`Dev` 确认单置 `approved` 并记真实 `actorId`，且 **`Dev` 文献馆同案卷 `/why` 完整出现 `L1` 健康异动、`L2` 规则版本、`L3` 管理员批准、`L4` 生效核销四层记录**！
