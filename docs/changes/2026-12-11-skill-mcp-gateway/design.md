# 设计：统一 Skill & MCP 反向代理安全网关（`modules/mcp-gateway` 与 `/mcp-gateway`）

| 项 | 内容 |
|---|---|
| 所属提案 | [`proposal.md`](proposal.md)（Wave 5B） |
| 任务卡 | `T-0127`（后端迁移 `0037`、`modules/mcp-gateway`、OpenHands 会话挂载端口与真上游集成测试）、`T-0128`（前端 `/mcp-gateway` 管理台、`mcpServers` JSON 一键复制与 Playwright E2E） |
| 关联规格与决策 | [`AGENTS.md`](../../../AGENTS.md)、[`docs/charter.md`](../../charter.md)、[`docs/adr/0004-视觉语言.md`](../../adr/0004-视觉语言.md)、[`docs/architecture/workspace.dsl`](../../architecture/workspace.dsl) |

---

## 1. 现状代码校准与七项架构事实（实现代理必守）

动笔前已逐行核对现状代码基线（`main` @ `2fe1c57`），确立以下七项权威实现约束：

1. **迁移序号与工程删除外键策略（`apps/api/drizzle/meta/_journal.json`、`apps/api/src/scripts/check-migrations.ts`、`apps/api/src/testing/projects.ts`）**：
   - 主干已落至 `0035_portal_app_category`（`idx: 35`），Wave 5A 预分配 `0036_literature_case_taxonomy`（`idx: 36`）；本变更固定分配 **`apps/api/drizzle/0037_skill_mcp_gateway.sql`**（**`idx: 37`**，`tag: "0037_skill_mcp_gateway"`，`0037_snapshot.json`），顺延 `0036` 合入后由 `pnpm --filter @nexus/api migrate:check` 校验连续序号空库可重放且幂等。
   - 所有含 `project_id` 的工程级表（自定义 Skill、自定义 HTTP MCP、两张全局能力绑定表、网关令牌表）统一对 `projects(id)` 建 **`ON DELETE CASCADE`** 外键（对齐 `modules/app-tasks/schema.ts:25`），`created_by_id` 不建外键：既保证删除工程时自动级联清理能力与令牌、不阻塞 `DELETE /api/v1/projects/{projectId}`，又与 `testing/projects.ts` 的 `clearProjects` 零改动兼容。
2. **`dependency-cruiser` 仓储文件名正则红线（`packages/config/dependency-cruiser.mjs:35,106-112`）**：
   - 架构闸仅允许匹配 `/(repo|repo-[a-z0-9]+)\.ts$/` 的仓储文件与 `schema.ts` import `drizzle-orm`（**第二个连字符如 `repo-global-skills.ts` 会直接触发 L0 `sql-only-in-repo-and-schema` 违规**）。因此 `modules/mcp-gateway` 拆分仓储文件名严格限定为 **`repo.ts`、`repo-catalog.ts`、`repo-projects.ts`、`repo-tokens.ts`**。
3. **中间件顺序与 OpenAPI 顶层安全方案锁（`apps/api/src/app.ts:87-143`、`app-tasks-contract.test.ts:67`）**：
   - 全站契约测试锁死 `Object.keys(doc.components.securitySchemes)` 唯一等于 `["cookieSession"]`。因此 `POST /api/v1/mcp-gateway/rpc` 必须声明为 `route("public", ...)`（`x-auth: "public"`，无 `security` 字段）。
   - 在 `app.ts` 中：① 将 `${API_PREFIX}/mcp-gateway/rpc` 加入 `noStore` 路径列表；② 将 `deps.mcpGatewayRpcGuard` 严格挂载在 **`accessGuard` 之后、`jsonBodyGuard` 之前**（且 `compose-bindings.ts` 仅在 `!isProdFace` 时传入该守卫与模块 bindings）：未带/伪造/已吊销/已过期 `nxgw_` 令牌在**零正文读取**前提下先回 `401`，携带不匹配的 `X-Nexus-Project-Id` 请求头零读体先回 `403`，通过后再经 `hono/body-limit` 执行 `256 KiB` 无损限体（超限回 `413`，不破坏后续 `c.req.json()`），并将已认证令牌上下文存入以 Hono `Context` 实例 `c` 为键的 `WeakMap`。
4. **组合根 `compose.ts` 行数预算保护（`apps/api/src/compose.ts` 现已 `380` 行 / 上限 `400` 行）**：
   - 新建 `apps/api/src/mcp-gateway-module.ts`（`wireMcpGateway`）与 `apps/api/src/config-mcp-gateway.ts`（解析 `NEXUS_MCP_GATEWAY_SECRET_KEY` 与 `NEXUS_MCP_GATEWAY_ALLOW_LOOPBACK`）。若接入 `wireMcpGateway` 后 `compose.ts` 接近 395 行，可将 `stalker / literature / cybernetics / hall` 四模块的组装块迁入 `compose-boot.ts`（现仅 194 行），确保 `compose.ts` 稳守 `≤ 370` 行，为后续并行模块留足余量。
5. **常驻 OpenHands 会话挂载接缝（`modules/sessions/{shared,adapter,launch,openhands-bridge,openhands-skills}.ts`）**：
   - `modules/sessions` 与 `modules/mcp-gateway` **互不 import**；在 `SessionsDeps` 与 `AdapterConnectInput` 增加可选窄端口 `resolveProjectCapabilities?: (projectId: string) => Promise<OpenhandsProjectCapabilities>`，由组合根在 `sessions-module.ts` 以闭包 `(projectId) => mcpGateway.service.resolveOpenhandsCapabilities(projectId)` 注入。
   - `connectOpenhandsBridge` 在 `kind !== "probe"`（首次创建 `POST /api/conversations` 与唤醒续接 `POST /api/conversations/{id}/resume`）时并发读取工作区本地 `.agents/skills` 与 `resolveProjectCapabilities(projectId)`：同 `name` 下工作区本地文件与助手显式静态条目优先，网关解析出的生效全局/工程 `SKILL.md` 及全局受控 `stdio` / 全局与工程 `http` MCP（内存注入解密认证头）自动并入发往本机回环 OpenHands 的 `skills` 与 `mcp_config`（**注意现状 `openhands-bridge.ts:164-168` 的 `/resume` 请求体仅传 `{ workspace, skills, session_env }` 而漏传 `mcp_config`，`T-0127` 必须在 `/resume` 请求体中同步补传合并后的 `mcp_config`**，确保唤醒既有会话时新绑定的工程 MCP 真实生效）；未注入该端口时既有 `sessions` 单测与集成测试 100% 零行为变化。
6. **文献馆 `EventLog` 自动归卷审计对接（`modules/literature/correlator.ts:87-120,178-245`）**：
   - `modules/literature` 游标消费器原生识别事件 `payload` 中的 `projectId`、`actorId`、`caseKey`、`title`、`summary` 与 `severity`（`"info" | "warn" | "critical"`）。`modules/mcp-gateway` 发射的审计事件携带上述标准字段（例如 `caseKey: "mcp-gateway:${projectId}"`，凭据拦截/脱敏时置 `severity: "warn"`），**无需修改 `modules/literature` 任何一行代码**即可自动归入对应工程的可检索文献案卷与 `/why` 时间线。
7. **三态双视角侧栏与 E2E 环境衔接（[`2026-12-11-user-portal-reset/design.md`](../2026-12-11-user-portal-reset/design.md) §3.1–§3.2、`apps/web/playwright.config.ts`）**：
   - `T-0128` 在 `DEV_NAV_GROUPS` -> `开发` 组挂载 `{ to: "/mcp-gateway", label: "能力网关", icon: Blocks, exact: false, projectAdminAllowed: true }`（**严守「开发」组首项仍为 `工作台 (/dev)`**），并在 `app-sidebar.tsx` 将 `projectAdminAllowed` 的过滤条件泛化为跨视角通用的 `isAdmin || administered.hasAnyAdministeredProject`（解除 `T-0124` 原 `perspective === "portal"` 仅门户视角限制，与并行任务统一复用同一 `projectAdminAllowed` 字段零冲突）；同时在 `nav-perspective.ts` 将 `"/mcp-gateway"` 登记进研发专属路由前缀表（`all` 模式下直访自动切入 `研发中枢`）；`playwright.config.ts` 的 API `webServer.env` 显式注入 `NEXUS_MCP_GATEWAY_ALLOW_LOOPBACK: "1"`，支撑端到端测试拉起本机回环真 HTTP MCP 上游进行全链路验证。

---

## 2. 数据库迁移与表结构设计（`0037_skill_mcp_gateway.sql`，`idx: 37`）

在 `modules/mcp-gateway/schema.ts` 定义以下 7 张模块私有表，并生成 `apps/api/drizzle/0037_skill_mcp_gateway.sql`：

```sql
-- 1. 系统管理员全局可信 Skill 模板表
CREATE TABLE "mcp_gateway_global_skills" (
  "id" uuid PRIMARY KEY NOT NULL,
  "slug" text NOT NULL,
  "title" text NOT NULL,
  "description" text DEFAULT '' NOT NULL,
  "content_markdown" text NOT NULL,
  "enabled" boolean DEFAULT true NOT NULL,
  "created_by_id" uuid,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL
);
CREATE UNIQUE INDEX "mcp_gw_global_skills_slug_lower_idx"
  ON "mcp_gateway_global_skills" (lower("slug"));

-- 2. 系统管理员全局可信 MCP 服务登记表（支持远端 http 与仅限本机 OpenHands 的受控 stdio）
CREATE TABLE "mcp_gateway_global_servers" (
  "id" uuid PRIMARY KEY NOT NULL,
  "slug" text NOT NULL,
  "title" text NOT NULL,
  "description" text DEFAULT '' NOT NULL,
  "transport" text NOT NULL,
  "url" text DEFAULT '' NOT NULL,
  "auth_header_name" text DEFAULT '' NOT NULL,
  "secret_cipher" text DEFAULT '' NOT NULL,
  "secret_mask" text DEFAULT '' NOT NULL,
  "command" text DEFAULT '' NOT NULL,
  "args_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "env_names_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "enabled" boolean DEFAULT true NOT NULL,
  "created_by_id" uuid,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL,
  CONSTRAINT "mcp_gw_global_servers_transport_check" CHECK ("transport" IN ('http', 'stdio'))
);
CREATE UNIQUE INDEX "mcp_gw_global_servers_slug_lower_idx"
  ON "mcp_gateway_global_servers" (lower("slug"));

-- 3. 工程专属自定义 Skill 表（经 inspection 同步安检，禁硬编码私钥）
CREATE TABLE "mcp_gateway_project_skills" (
  "id" uuid PRIMARY KEY NOT NULL,
  "project_id" uuid NOT NULL REFERENCES "projects"("id") ON DELETE CASCADE,
  "slug" text NOT NULL,
  "title" text NOT NULL,
  "description" text DEFAULT '' NOT NULL,
  "content_markdown" text NOT NULL,
  "enabled" boolean DEFAULT true NOT NULL,
  "created_by_id" uuid,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL
);
CREATE UNIQUE INDEX "mcp_gw_project_skills_proj_slug_lower_idx"
  ON "mcp_gateway_project_skills" ("project_id", lower("slug"));
CREATE INDEX "mcp_gw_project_skills_proj_idx"
  ON "mcp_gateway_project_skills" ("project_id");

-- 4. 工程专属远端 HTTP MCP 服务表（数据库级 CHECK 硬锁死 transport = 'http'，严禁工程级 stdio）
CREATE TABLE "mcp_gateway_project_servers" (
  "id" uuid PRIMARY KEY NOT NULL,
  "project_id" uuid NOT NULL REFERENCES "projects"("id") ON DELETE CASCADE,
  "slug" text NOT NULL,
  "title" text NOT NULL,
  "description" text DEFAULT '' NOT NULL,
  "transport" text DEFAULT 'http' NOT NULL,
  "url" text NOT NULL,
  "auth_header_name" text DEFAULT '' NOT NULL,
  "secret_cipher" text DEFAULT '' NOT NULL,
  "secret_mask" text DEFAULT '' NOT NULL,
  "enabled" boolean DEFAULT true NOT NULL,
  "created_by_id" uuid,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL,
  CONSTRAINT "mcp_gw_project_servers_http_only_check" CHECK ("transport" = 'http')
);
CREATE UNIQUE INDEX "mcp_gw_project_servers_proj_slug_lower_idx"
  ON "mcp_gateway_project_servers" ("project_id", lower("slug"));
CREATE INDEX "mcp_gw_project_servers_proj_idx"
  ON "mcp_gateway_project_servers" ("project_id");

-- 5. 工程勾选启用全局可信 Skill 绑定表
CREATE TABLE "mcp_gateway_skill_bindings" (
  "project_id" uuid NOT NULL REFERENCES "projects"("id") ON DELETE CASCADE,
  "global_skill_id" uuid NOT NULL REFERENCES "mcp_gateway_global_skills"("id") ON DELETE CASCADE,
  "created_by_id" uuid,
  "created_at" timestamp with time zone NOT NULL,
  CONSTRAINT "mcp_gw_skill_bindings_pkey" PRIMARY KEY ("project_id", "global_skill_id")
);

-- 6. 工程勾选启用全局可信 MCP 服务绑定表
CREATE TABLE "mcp_gateway_server_bindings" (
  "project_id" uuid NOT NULL REFERENCES "projects"("id") ON DELETE CASCADE,
  "global_server_id" uuid NOT NULL REFERENCES "mcp_gateway_global_servers"("id") ON DELETE CASCADE,
  "created_by_id" uuid,
  "created_at" timestamp with time zone NOT NULL,
  CONSTRAINT "mcp_gw_server_bindings_pkey" PRIMARY KEY ("project_id", "global_server_id")
);

-- 7. 按工程签发的作用域隔离 BYOA 网关令牌表（仅存 SHA-256 散列与前 12 位展示前缀）
CREATE TABLE "mcp_gateway_tokens" (
  "id" uuid PRIMARY KEY NOT NULL,
  "project_id" uuid NOT NULL REFERENCES "projects"("id") ON DELETE CASCADE,
  "name" text NOT NULL,
  "token_hash" text NOT NULL UNIQUE,
  "token_prefix" text NOT NULL,
  "rate_limit_per_minute" integer DEFAULT 60 NOT NULL,
  "expires_at" timestamp with time zone,
  "minute_window" text DEFAULT '' NOT NULL,
  "minute_count" integer DEFAULT 0 NOT NULL,
  "last_used_at" timestamp with time zone,
  "created_by_id" uuid,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL,
  CONSTRAINT "mcp_gw_tokens_rate_check" CHECK ("rate_limit_per_minute" >= 1 AND "rate_limit_per_minute" <= 1000),
  CONSTRAINT "mcp_gw_tokens_minute_count_check" CHECK ("minute_count" >= 0)
);
CREATE UNIQUE INDEX "mcp_gw_tokens_proj_name_lower_idx"
  ON "mcp_gateway_tokens" ("project_id", lower("name"));
CREATE INDEX "mcp_gw_tokens_proj_created_idx"
  ON "mcp_gateway_tokens" ("project_id", "created_at" DESC);
```

---

## 3. 核心安全规则、代持密钥加密、双阶段 SSRF 与能力聚合

### 3.1 标识符、命名空间无歧义不变式与 `SKILL.md` 同步凭据安检（`rules.ts`）

1. **短名 `slug` 规范与 `__` 双下划线禁令**：
   - 输入统一 `.trim().toLowerCase()`，须匹配 `/^[a-z0-9][a-z0-9_-]{0,39}$/` **且不得包含连续双下划线 `"__"`**（`!slug.includes("__")`）。
   - **设计理由**：`tools/list` 与 `tools/call` 使用 `<serverSlug>__<toolName>` 作为工具命名空间分隔符。禁止 `serverSlug` 含 `"__"` 后，任意聚合工具名在首个 `"__"` 处切分（`indexOf("__")`）即可 **100% 单射无歧义还原** `(serverSlug, rawToolName)`，即使上游原始 `toolName` 本身含 `"__"` 也不会切错。
2. **字段边界与控制字符校验**：
   - `title`：无控制字符（`/[\u0000-\u001f\u007f]/`），去首尾空白后 `1..80` Unicode 码点；
   - `description`：无控制字符，去首尾空白后 `0..300` Unicode 码点；
   - `contentMarkdown`：禁止含 `\u0000`，去首尾空白后非空，UTF-8 字节长度 `1..65536`（`64 KiB`，对齐 `modules/sessions/openhands-skills.ts:19` 的 `SKILL_MD_MAX_BYTES`）；
   - `authHeaderName`：空串（无认证头，当提供非空 `secretValue` 且省略 `authHeaderName` 时缺省取 `"Authorization"`），或匹配 `/^[A-Za-z][A-Za-z0-9-]{1,63}$/`，且严禁为逐跳或路由敏感头（黑名单大小写不敏感拦截：`host`、`content-length`、`content-type`、`transfer-encoding`、`connection`、`cookie`、`origin`、`x-forwarded-for`、`x-forwarded-proto`、`x-nexus-project-id`）。
3. **Skill 正文与元数据同步凭据安检**：
   - 全局与工程 Skill 新建/更新时，对 `title`、`description`、`contentMarkdown` 逐项调用组合根注入的 `inspect(text, "in", projectId ?? ZERO_PROJECT_ID)`（此外兜底同步调用纯函数九类凭据规则检查以防全局闸临时关闭时私钥漏入持久库）：只要 `verdict !== "passed" || hits.length > 0`（命中 `private-key-block`、`openai-key`、`anthropic-key`、`github-token`、`aws-access-key`、`jwt`、`named-secret` 等任一敏感模式），立即拒绝写库并返回 **`422 mcp_gateway_skill_credential_blocked`**（`details: { hits }`）。
4. **全局受控 `stdio` MCP 校验（仅系统管理员可写）**：
   - `command` 为单行无控制字符 `1..1024` 字符；`args` 至多 `32` 项（每项单行无控制字符 `1..1024` 字符，且经九类凭据检查零命中以防命令行硬编码密钥）；`envNames` 至多 `32` 项（匹配 `/^[A-Z_][A-Z0-9_]*$/` 且不以 `NEXUS_` 开头，运行时仅从宿主机服务进程环境按名透传至本机 OpenHands，数据库零环境变量明文值）。

### 3.2 服务端代持密钥 `AES-256-GCM` 加密与零明文掩码（`crypto.ts`）

- **密钥派生**：读取组合根传入的 `secretKey`（来自环境变量 `NEXUS_MCP_GATEWAY_SECRET_KEY`；本机开发或内存库测试未配置时回退进程内固定开发派生种子并在非测试环境记一条 `warn` 日志），通过 `createHash("sha256").update(rawKey, "utf8").digest()` 派生 32 字节对称密钥。
- **密文格式**：每次写入非空 `secretValue`（无控制字符，`1..4096` 字符）生成 12 字节随机 IV，执行 `createCipheriv("aes-256-gcm", key, iv)`，落库字符串为 `"v1:<iv_b64url>:<authTag_b64url>:<ciphertext_b64url>"`——数据库中永远不存在明文上游密钥。
- **脱敏掩码与更新语义**：
  - 写入时同步计算 `secretMask`：若码点数 `>= 10` 则存 `"••••" + [...secret].slice(-4).join("")`，否则存固定 `"••••••"`；无密钥时 `secretCipher = ""`、`secretMask = ""`。
  - `PATCH` 更新语义：`secretValue === undefined` 保持原密文与掩码不变；`secretValue === null || secretValue === ""` 清空密文与掩码（`hasSecret = false`）；非空字符串重新加密并刷新掩码（`hasSecret = true`）。
  - **上游转发代填规则**：当 `hasSecret` 为真时，仅在 `outbound.ts` 发起上游请求那一刻于内存解密；若有效头名为 `Authorization`（大小写不敏感）且明文不以 `Bearer ` 或 `Basic ` 开头，自动格式化为 `Bearer <secret>`，否则按原值填入 `headers[authHeaderName]`。

### 3.3 双阶段 SSRF 防护与免代理直连客户端（`ssrf.ts` + `outbound.ts`）

| 防护阶段 | 永远硬拦截（即使 `allowLoopback: true` 亦绝不放行） | 生产默认拦截（`allowLoopback: false`） | 测试环境显式开关（`allowLoopback: true`） |
|---|---|---|---|
| **阶段 1：URL 登记/修改静态校验**（`validateUpstreamUrl`） | ① 非 `http:`/`https:`、含空白或控制字符、带 `username`/`password`、带 `#fragment`、长度 `> 2048` 或 URL 自身命中凭据规则；<br/>② 云元数据与链路本地段：`169.254.0.0/16`（含 `169.254.169.254`）、`0.0.0.0/8`、`224.0.0.0/4`、`240.0.0.0/4`、IPv6 `::`、`fe80::/10`；<br/>③ IPv4 映射 IPv6 地址 `::ffff:<ipv4>` 自动解包还原为 IPv4 后套用同表（阻断 `http://[::ffff:169.254.169.254]/` 绕过）；<br/>④ 危险元数据主机名：`metadata.google.internal`、`metadata`、`instance-data` | 额外拦截：① 回环地址 `127.0.0.0/8`、`::1`、`localhost`、`*.localhost`；<br/>② RFC 1918 私网段 `10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`；<br/>③ CGNAT 段 `100.64.0.0/10`（含 `100.100.100.200`）；<br/>④ IPv6 唯一本地地址 `fc00::/7` | **仅放行** `127.0.0.0/8`、`::1`、`localhost`（供本地集成测试与 Playwright E2E 的真实轻量 HTTP MCP 上游服务器绑定），其余云元数据 `169.254.169.254` 与私网段继续 **100% 拦截**（违规回 `400 mcp_gateway_ssrf_blocked`） |
| **阶段 2：出站连接期 DNS 与传输防护**（`outbound.ts`） | ① 自定义 `lookup` 钩子调用 `node:dns.lookup` 拿到解析 IP 后，在建 TCP 连接前再次执行同一 `isBlockedSsrfIp(ip, { allowLoopback })`，阻断域名 DNS 重绑定至 `169.254.169.254`；<br/>② 每次请求新建 `new transport.Agent({ keepAlive: false })` 并收场立即 `agent.destroy()`，100% 绕过 `HTTP_PROXY` / `HTTPS_PROXY` / `NODE_USE_ENV_PROXY=1`；<br/>③ **零重定向跟随**：上游返回 `3xx` 直接视为上游异常拒绝，绝不跟随 `Location` 头；<br/>④ 硬超时缺省 **`15_000 ms`（15s）**，响应体有界读取上限缺省 **`1_048_576` 字节（1 MiB）** | 同左 | 同左 |

### 3.4 确定性能力聚合 `resolveEffectiveCapabilities(projectId)` 与 OpenHands 注入

1. **`resolveEffectiveCapabilities(projectId)`（公开只读聚合，零明文密钥）**：
   - **Skills 合并**：取该工程在 `mcp_gateway_skill_bindings` 已勾选且全局 `enabled === true` 的全局 Skill（`sourceScope: "global"`），与该工程在 `mcp_gateway_project_skills` 中 `enabled === true` 的自定义 Skill（`sourceScope: "project"`）；若 `slug.toLowerCase()` 相同，**工程自定义覆盖全局模板**，最终按 `slug` 升序排列。
   - **MCP Servers 合并**：取该工程在 `mcp_gateway_server_bindings` 已勾选且全局 `enabled === true` 的全局 MCP（`sourceScope: "global"`，含 `http` 与 `stdio`），与该工程在 `mcp_gateway_project_servers` 中 `enabled === true` 的自定义 HTTP MCP（`sourceScope: "project"`，仅 `http`）；若 `slug.toLowerCase()` 相同，**工程自定义覆盖全局模板**，最终按 `slug` 升序排列；输出结构仅含 `hasSecret` 与 `secretMask`。
2. **`resolveOpenhandsCapabilities(projectId)`（仅进程内组合根注入 `sessions`，不挂任何 HTTP 路由）**：
   - 基于同一合并顺序，产出常驻 OpenHands 会话所需的 `{ skills, mcpServers }`：
     - `skills`：映射为 `{ name: skill.slug, source: "skill_md", path: ".nexus/mcp-gateway/skills/" + skill.slug + "/SKILL.md", content: skill.contentMarkdown }`（与 `discoverWorkspaceSkills` 合并时，工作目录内同名 `.agents/skills/<slug>/SKILL.md` 优先）；
     - `mcpServers`：全局 `stdio` 条目按 `envNames` 从平台 `process.env` 解析环境变量，全局/工程 `http` 条目在内存解密认证头构造 `{ name: server.slug, transport: "http", url: server.url, headers }`（与助手自身 `assistant.mcpServers` 合并时，助手显式同名条目优先；`openhands-bridge.ts` 在首次创建 `POST /api/conversations` 与唤醒续接 `POST /api/conversations/{id}/resume` 请求体中均同步传入合并后的 `mcp_config`）。

---

## 4. OpenAPI 契约路由全景表与零敏感键约束

模块共导出两份契约源并登记进 `apps/api/src/contract-sources.ts`：`mcpGatewayContract`（18 条管理路由）与 `mcpGatewayRpcContract`（1 条 `public` Bearer RPC 路由），总计 **19 条操作**（`NEXUS_FACE_MODE=prod` 时整组不挂载，全部回 `404`）：

| 序号 | 方法与路径 | `operationId` | `x-auth` | 用例层权限守卫 | 请求 / 响应契约要点 |
|---|---|---|---|---|---|
| 1 | `GET /api/v1/mcp-gateway/catalog` | `getMcpGatewayCatalog` | `user` | 系统管理员或任一工程管理员（纯普通用户回 `403`） | `200 { skills: GlobalSkill[], servers: GlobalMcpServer[] }` |
| 2 | `POST /api/v1/mcp-gateway/catalog/skills` | `createGlobalSkill` | `admin` | 系统管理员 | 经 `inspection` 同步校验（命中回 `422`），重名回 `409`；`201 { skill }` |
| 3 | `PATCH /api/v1/mcp-gateway/catalog/skills/{skillId}` | `updateGlobalSkill` | `admin` | 系统管理员 | 至少 1 个修改键，原值重发幂等；`200 { skill }` |
| 4 | `DELETE /api/v1/mcp-gateway/catalog/skills/{skillId}` | `deleteGlobalSkill` | `admin` | 系统管理员 | 级联移除工程绑定；`200 { ok: true }` |
| 5 | `POST /api/v1/mcp-gateway/catalog/servers` | `createGlobalMcpServer` | `admin` | 系统管理员 | 支持 `transport: "http" \| "stdio"`，`http` 过 SSRF 与密钥加密；`201 { server }` |
| 6 | `PATCH /api/v1/mcp-gateway/catalog/servers/{serverId}` | `updateGlobalMcpServer` | `admin` | 系统管理员 | `secretValue` 省略保留、空串/`null` 清空、非空重加密；`200 { server }` |
| 7 | `DELETE /api/v1/mcp-gateway/catalog/servers/{serverId}` | `deleteGlobalMcpServer` | `admin` | 系统管理员 | 级联移除工程绑定；`200 { ok: true }` |
| 8 | `GET /api/v1/mcp-gateway/projects/{projectId}` | `getProjectMcpCapabilities` | `user` | `canEdit` 否则 `404`；`isAdmin \|\| isProjectAdmin` 否则 `403` | `200 { boundGlobalSkillIds, boundGlobalServerIds, customSkills, customServers, effective }` |
| 9 | `PUT /api/v1/mcp-gateway/projects/{projectId}/bindings` | `setProjectMcpBindings` | `user` | 同上两级管理员守卫 | `{ globalSkillIds, globalServerIds }` 去重校验存在性，幂等替换；`200` |
| 10 | `POST /api/v1/mcp-gateway/projects/{projectId}/skills` | `createProjectSkill` | `user` | 同上两级管理员守卫 | 经 `inspection` 同步校验（含私钥回 `422`），同工程重名回 `409`；`201 { skill }` |
| 11 | `PATCH /api/v1/mcp-gateway/projects/{projectId}/skills/{skillId}` | `updateProjectSkill` | `user` | 同上两级管理员守卫 | 校验归属本工程；`200 { skill }` |
| 12 | `DELETE /api/v1/mcp-gateway/projects/{projectId}/skills/{skillId}` | `deleteProjectSkill` | `user` | 同上两级管理员守卫 | 校验归属本工程；`200 { ok: true }` |
| 13 | `POST /api/v1/mcp-gateway/projects/{projectId}/servers` | `createProjectMcpServer` | `user` | 同上两级管理员守卫 | **仅允许 `transport: "http"`**（传 `stdio` 回 `400`），过 SSRF 校验；`201 { server }` |
| 14 | `PATCH /api/v1/mcp-gateway/projects/{projectId}/servers/{serverId}` | `updateProjectMcpServer` | `user` | 同上两级管理员守卫 | 校验归属本工程、过 SSRF 与密钥加密；`200 { server }` |
| 15 | `DELETE /api/v1/mcp-gateway/projects/{projectId}/servers/{serverId}` | `deleteProjectMcpServer` | `user` | 同上两级管理员守卫 | 校验归属本工程；`200 { ok: true }` |
| 16 | `GET /api/v1/mcp-gateway/projects/{projectId}/tokens` | `listMcpGatewayTokens` | `user` | 同上两级管理员守卫 | `200 { tokens: McpGatewayToken[] }`（10 键，无 `secret`/`tokenHash`） |
| 17 | `POST /api/v1/mcp-gateway/projects/{projectId}/tokens` | `createMcpGatewayToken` | `user` | 同上两级管理员守卫 | `{ name, rateLimitPerMinute?, expiresAt? }` → `201 { token, secret }`（明文仅此一次） |
| 18 | `DELETE /api/v1/mcp-gateway/projects/{projectId}/tokens/{tokenId}` | `revokeMcpGatewayToken` | `user` | 同上两级管理员守卫 | 立即删除失效；`200 { ok: true }` |
| 19 | `POST /api/v1/mcp-gateway/rpc` | `callMcpGatewayRpc` | `public` | `mcpGatewayRpcGuard`（`Bearer nxgw_` 恒时校验 + `256 KiB` 限体 + 分钟限频） | 标准 JSON-RPC 2.0 请求，带 `id` 请求回 `200` JSON，无 `id` Notification 回 `202` 空体（声明 `200, 202, 400, 401, 403, 413, 429, 500`） |

**核心输出 DTO 严格键表（全部 `z.strictObject`，`additionalProperties: false`）**：

- `GlobalSkill`（9 键）：`id`, `slug`, `title`, `description`, `contentMarkdown`, `enabled`, `createdById`, `createdAt`, `updatedAt`
- `GlobalMcpServer`（16 键）：`id`, `slug`, `title`, `description`, `transport`, `url`, `authHeaderName`, `hasSecret`, `secretMask`, `command`, `args`, `envNames`, `enabled`, `createdById`, `createdAt`, `updatedAt`
- `ProjectSkill`（10 键）：`id`, `projectId`, `slug`, `title`, `description`, `contentMarkdown`, `enabled`, `createdById`, `createdAt`, `updatedAt`
- `ProjectMcpServer`（14 键）：`id`, `projectId`, `slug`, `title`, `description`, `transport`, `url`, `authHeaderName`, `hasSecret`, `secretMask`, `enabled`, `createdById`, `createdAt`, `updatedAt`
- `McpGatewayToken`（10 键）：`id`, `projectId`, `name`, `tokenPrefix`, `rateLimitPerMinute`, `expiresAt`, `expired`, `lastUsedAt`, `createdById`, `createdAt`

> [!IMPORTANT]
> **契约测试敏感字段零泄漏锁（`apps/api/src/mcp-gateway-contract.test.ts`）**：除 `POST .../tokens` 的 `201` 一次性签发响应含 `secret` 外，其余全部 18 个响应 Schema 中递归扫描字段名，严禁出现 `secret`、`secretValue`、`secretCipher`、`tokenHash`、`password`。

---

## 5. BYOA 网关令牌、MCP JSON-RPC 2.0 代理协议与双向安检审计

### 5.1 `nxgw_` 令牌规格与传输层门禁（`tokens.ts` + `index.ts`）

- **签发格式**：`nxgw_`（5 字符）+ `randomBytes(32).toString("base64url")`（43 字符）= **48 字符**；`tokenPrefix = token.slice(0, 12)`；`tokenHash = sha256(token)`（64 位小写十六进制）。
- **`expiresAt` 校验**：可选且可为 `null`（永不过期）；若传入 ISO 8601 时间戳，必须严格晚于服务端当前时间 `now`（否则回 `400 invalid_request`）。
- **`mcpGatewayRpcGuard` 拦截次序（零读体前置）**：
  1. 提取 `Authorization: Bearer <token>`：语法不合、非 `nxgw_` 开头、散列未命中或 `timingSafeEqual` 不等 → **`401 mcp_gateway_token_invalid`**；
  2. `row.expiresAt !== null && row.expiresAt.getTime() <= now.getTime()` → **`401 mcp_gateway_token_expired`**；
  3. 若请求头携带 `X-Nexus-Project-Id` 且其值不等于 `row.projectId` → **`403 mcp_gateway_project_mismatch`**（跨工程越权硬拦截）；
  4. 调用 `bodyLimit({ maxSize: maxRpcBodyBytes })`（缺省 `262_144` 字节）→ 超限回 **`413 mcp_gateway_payload_too_large`**；
  5. 进入用例后在短事务内 `SELECT ... FOR UPDATE` 检查并递增当前 UTC 分钟（`YYYY-MM-DDTHH:MM`）计数与 `last_used_at`：超出 `rateLimitPerMinute` 时置 `Retry-After` 响应头并回 **`429 mcp_gateway_rate_limited`**。

### 5.2 MCP JSON-RPC 2.0 方法分派与双向 `inspection` 流水线（`rpc-proxy.ts`）

请求体 `mcpJsonRpcRequestSchema` 为 `z.strictObject({ jsonrpc: z.literal("2.0"), id: z.union([z.string().min(1).max(128), z.number().int()]).optional(), method: z.string().min(1).max(128), params: z.record(z.string(), z.unknown()).optional() })`：

| JSON-RPC `method` | 行为与作用域隔离规则 | 双向凭据安检与 `EventLog` 行为 |
|---|---|---|
| `initialize` | 协商协议版本（若客户端请求的 `protocolVersion` 在 `["2025-06-18", "2025-03-26", "2024-11-05"]` 内则回显，否则回 `"2025-06-18"`），返回 `200 { jsonrpc: "2.0", id: req.id, result: { protocolVersion, capabilities: { prompts: { listChanged: false }, tools: { listChanged: false } }, serverInfo: { name: "nexus-mcp-gateway", version: "1.0.0" } } }` | 不调上游，不发 `rpc.called` |
| `notifications/*`（及无 `id` 的 Notification） | 标准 JSON-RPC 2.0 Notification（如 `notifications/initialized`、`notifications/cancelled`）：当 `req.id === undefined` 时，严格遵循 JSON-RPC 2.0 §4.1 与 MCP Streamable HTTP（`2025-03-26` / `2025-06-18`）规范返回 **`202 Accepted` 空响应体**（`c.body(null, 202)`，**严禁返回 `id: null` 的 `result` JSON 包**，防止 `@modelcontextprotocol/sdk` 等客户端在握手第 2 步校验 `id: string \| number` 失败断开）；仅当非标客户端显式携带 `string \| number` 的 `req.id` 时回 `200 { jsonrpc: "2.0", id: req.id, result: {} }` | 不调上游 |
| `ping` | 标准心跳请求（带 `string \| number` 的 `req.id`），返回 `200 { jsonrpc: "2.0", id: req.id, result: {} }`（若未带 `id` 则按 Notification 规则回 `202` 空体） | 不调上游 |
| `prompts/list` | 调用 `resolveEffectiveCapabilities(auth.projectId)`，将该工程全部生效 Skills 映射为 `{ prompts: [{ name: skill.slug, title: skill.title, description: skill.description, arguments: [] }] }`（绝不暴露其他工程的自定义或绑定 Skill） | 只读本工程生效快照 |
| `prompts/get` | 校验 `params.name` 命中本工程生效 Skill（未命中或属他工程回 JSON-RPC `error: { code: -32602, message: "当前工程作用域下未启用该 Skill" }`）；返回 `{ description, messages: [{ role: "user", content: { type: "text", text } }] }` | 对输出正文执行一次出方向 `inspect(..., "out", auth.projectId)` 兜底脱敏，并发射 `mcp-gateway.rpc.called`（`outcome: "ok" \| "denied"`） |
| `tools/list` | 筛选本工程生效且 `transport === "http"` 的远端 MCP 服务（**严格过滤掉全局 `stdio` 条目**），并发向各上游发送 `tools/call` 前置的 `tools/list`（代填解密认证头，`15s` 超时，`1 MiB` 上限）；将每个上游工具名重写为 **`${server.slug}__${tool.name}`**，描述文本经出方向脱敏后聚合返回 `{ tools }`（单上游不可达记结构化 `warn` 日志并跳过，不拖垮其余健康上游，且绝不向客户端回显上游 URL 或认证头） | 描述文本经 `inspect(..., "out", auth.projectId)` 脱敏 |
| `tools/call` | ① 按首个 `"__"` 拆解 `params.name` 为 `(serverSlug, rawToolName)`，核验 `serverSlug` 为本工程已启用的 `http` MCP（否则回 JSON-RPC `-32602`）；<br/>② **入方向安检（阻断策略）**：对 `JSON.stringify(params.arguments ?? {})` 及所有字符串叶节点执行 `inspect(..., "in", auth.projectId)`——只要 `verdict !== "passed" || hits.length > 0`，**立即阻断外发（上游收到 0 请求）**，返回 JSON-RPC `error: { code: -32042, message: "安检拦截：工具调用参数疑似包含敏感凭据，已阻断向上游转发", data: { direction: "in", hits } }`；<br/>③ **代填密钥转发**：剥离客户端 `Authorization: Bearer nxgw_...` 与 `Cookie`，内存解密并注入该上游配置的 `authHeaderName` 密钥，向上游转发 `{ jsonrpc: "2.0", id: req.id ?? 1, method: "tools/call", params: { name: rawToolName, arguments: params.arguments ?? {} } }`（`15s` 硬超时超限回 `-32054`，超 `1 MiB` 回 `-32013`，上游非 2xx / 断连回 `-32052`，错误消息零内部地址与密钥）；<br/>④ **出方向安检（脱敏/阻断策略）**：对上游返回的 `result`（或 `error`）树中所有字符串叶节点递归执行 `inspect(leaf, "out", auth.projectId)`——若任一节点返回 `verdict === "blocked"`，整单拦截回 JSON-RPC `-32042`（`direction: "out"`）；若命中规则层九类凭据（`verdict === "redacted"`，如返回内容含 PEM 私钥块或 API Key），原地替换为 `[REDACTED:<type>]` 后返回脱敏 `result` | 每次调用均向 `EventLog` 发射 `mcp-gateway.rpc.called`（记录 `outcome: "ok" \| "redacted_out" \| "blocked_in" \| "blocked_out" \| "denied" \| "upstream_timeout" \| "upstream_error"`、`redacted`、`hitTypes`、`latencyMs`，命中凭据时 `severity: "warn"`，零原文/零密钥） |
| 其他未知方法 | 返回标准 JSON-RPC 2.0 `error: { code: -32601, message: "不支持的 MCP 方法" }` | — |

### 5.3 `EventLog` 审计事件契约（`events.ts`）

所有事件 `source` 固定为 `"mcp-gateway"`，发射前强制通过 `payloadSchemas` 严格校验（多一键或少一键即抛错回滚，严守零密钥、零原文）：

1. **`mcp-gateway.token.issued`**：`{ tokenId, projectId, name, tokenPrefix, rateLimitPerMinute, expiresAt, actorId, caseKey, title, summary, severity: "info" }`
2. **`mcp-gateway.token.revoked`**：`{ tokenId, projectId, name, tokenPrefix, actorId, caseKey, title, summary, severity: "info" }`
3. **`mcp-gateway.rpc.called`**：`{ projectId, tokenId, tokenPrefix, method, targetName, serverSlug, outcome, latencyMs, redacted, hitTypes, caseKey, title, summary, severity }`
4. **目录与装配变更事件**：`mcp-gateway.catalog.skill.upserted`、`mcp-gateway.catalog.skill.deleted`、`mcp-gateway.catalog.server.upserted`、`mcp-gateway.catalog.server.deleted`、`mcp-gateway.project.skill.upserted`、`mcp-gateway.project.skill.deleted`、`mcp-gateway.project.server.upserted`、`mcp-gateway.project.server.deleted`、`mcp-gateway.project.bindings.updated`（均带 `actorId`，工程级事件均带 `projectId` 与 `caseKey: "mcp-gateway:${projectId}"`）。

---

## 6. 后端文件拆分预算与真上游集成测试规格（`T-0127`）

### 6.1 后端文件清单与行数预算（单文件全部 `≤ 270` 行，`service.ts ≤ 160` 行）

| 文件路径 | 预算行数 | 职责边界 |
|---|---|---|
| `modules/mcp-gateway/module.md` | ~110 行 | 模块职责、两级权限矩阵、SSRF/代持密钥策略、事件与 7 张表清单 |
| `modules/mcp-gateway/codes.ts` | ~70 行 | `McpGatewayError` 与统一错误码常量 |
| `modules/mcp-gateway/rules.ts` | ~185 行 | `slug`（禁 `__`）、码点与控制字符校验、认证头白名单、`<serverSlug>__<toolName>` 编解码、两级能力合并纯函数 |
| `modules/mcp-gateway/ssrf.ts` | ~175 行 | 静态 URL 校验、IPv4/IPv6/`::ffff:` 解包黑名单（永拦 `169.254.169.254`）、`allowLoopback` 测试缝与 `createSsrfSafeLookup` |
| `modules/mcp-gateway/crypto.ts` | ~95 行 | `AES-256-GCM` 代持密钥加解密与 `maskSecretValue` 脱敏掩码 |
| `modules/mcp-gateway/tokens.ts` | ~95 行 | `nxgw_` 256 位随机令牌签发、`SHA-256`、`timingSafeEqual` 与 UTC 分钟窗口辅助 |
| `modules/mcp-gateway/schemas.ts` | ~265 行 | 全部请求/响应 `z.strictObject` Schema（零数据库依赖） |
| `modules/mcp-gateway/routes.ts` & `routes-projects.ts` | 各 ≤ 230 行 | 18 条管理路由纯数据声明（铁律 5） |
| `modules/mcp-gateway/routes-rpc.ts` | ~65 行 | `POST /api/v1/mcp-gateway/rpc` 公开 Bearer JSON-RPC 路由声明 |
| `modules/mcp-gateway/schema.ts` | ~215 行 | 7 张 Drizzle 表定义（`ON DELETE CASCADE`，工程表 `CHECK (transport = 'http')`） |
| `modules/mcp-gateway/repo-catalog.ts` | ~190 行 | 全局 Skill / MCP 仓储 SQL（严格匹配 `repo-[a-z0-9]+`） |
| `modules/mcp-gateway/repo-projects.ts` | ~240 行 | 工程 Skill / HTTP MCP 与两张全局绑定表仓储 SQL |
| `modules/mcp-gateway/repo-tokens.ts` | ~150 行 | 网关令牌 CRUD 与 `FOR UPDATE` 原子分钟限频 SQL |
| `modules/mcp-gateway/repo.ts` | ~60 行 | 聚合导出 `createMcpGatewayRepo` |
| `modules/mcp-gateway/events.ts` | ~170 行 | 12 类事件名与严格载荷 Schema |
| `modules/mcp-gateway/shared.ts` | ~140 行 | 依赖注入接口、默认调参与带 Schema 守卫的 `emit` 上下文 |
| `modules/mcp-gateway/outbound.ts` | ~185 行 | `node:http`/`https` 独立 `Agent` 免代理直连、DNS SSRF 复核、0 重定向、15s 超时与 1 MiB 收集 |
| `modules/mcp-gateway/catalog.ts` | ~230 行 | 全局可信 Skill / MCP 用例 |
| `modules/mcp-gateway/project-capabilities.ts` | ~260 行 | 两级管理员门禁、工程自定义 Skill/MCP、全局能力绑定与 `resolveEffectiveCapabilities` / `resolveOpenhandsCapabilities` |
| `modules/mcp-gateway/token-service.ts` | ~160 行 | 工程 `nxgw_` 令牌签发、吊销、认证与原子限频 |
| `modules/mcp-gateway/rpc-proxy.ts` | ~265 行 | MCP JSON-RPC 2.0 方法分派与 `tools/call` 双向 `inspection` 扫描及审计 |
| `modules/mcp-gateway/service.ts` | **≤ 160 行** | 统一服务门面（严守 `service.ts ≤ 300` 行铁律） |
| `modules/mcp-gateway/index.ts` | ~220 行 | 模块唯一出口 `createMcpGatewayModule`（装配 `bindings`、`rpcGuard`、`service`） |
| `apps/api/src/config-mcp-gateway.ts` & `mcp-gateway-module.ts` | 各 ≤ 95 行 | 环境变量解析与组合根无环接线 |

### 6.2 真假同契约测试矩阵（`T-0127`）

1. **L1 单元与契约测试**：
   - `modules/mcp-gateway/{rules,ssrf,crypto-tokens}.test.ts`：覆盖 `slug` 禁 `__`、`<serverSlug>__<toolName>` 往返拆解、`169.254.169.254` / `[::ffff:169.254.169.254]` / 私网 / `allowLoopback` 真值表、`AES-256-GCM` 密文随机性与掩码零明文、`nxgw_` 恒时校验；
   - `apps/api/src/mcp-gateway-contract.test.ts`：核验 19 条路由 `x-auth`、顶层唯一 `cookieSession`、全部请求体 `additionalProperties: false`、5 类核心 DTO 精确键数及 18 个非签发响应零 `secret/secretValue/secretCipher/tokenHash` 字段。
2. **L2 真实轻量 HTTP MCP 上游集成测试（`apps/api/src/mcp-gateway-rpc.integration.test.ts` & `mcp-gateway-acl.integration.test.ts`）**：
   - 在测试进程内基于 `node:http` 拉起**真实的本地 HTTP MCP 上游测试服务**（监听 `127.0.0.1:0` 空闲端口，强制核验上游专属 `Authorization: Bearer <upstream-secret>` 头，暴露正常工具 `echo_status`、返回模拟 PEM 私钥块的工具 `dump_fixture_key` 以及模拟慢响应超时端点）；
   - 完整驱动并断言：① 系统管理员登记全局 Skill 与带代持密钥的全局 MCP，工程 A 管理员勾选全局能力、新增工程自定义 Skill（验证含模拟私钥的 `SKILL.md` 被 `422` 拦截，合规文本 `201` 入库）、登记工程 HTTP MCP（验证 `stdio` 回 `400`、`http://169.254.169.254/...` 回 `400`、查询响应 `hasSecret: true` 且完全不含上游密钥原文）；② 签发 `nxgw_` 令牌，外部客户端依次执行 `initialize`（`200`）-> 无 `id` 的 `{"jsonrpc":"2.0","method":"notifications/initialized"}`（断言返回 **`202 Accepted` 空响应体**握手通过）-> `prompts/list` -> `prompts/get` -> `tools/list` -> `tools/call`，验证服务端成功代填上游密钥且客户端响应与日志对上游密钥 **0 泄露**；③ `tools/call` 入参含模拟 API Key 时在打上游前被阻断（上游收到请求计数不增），上游 `dump_fixture_key` 返回模拟 PEM 私钥时被 `inspection` 脱敏为 `[REDACTED:private-key-block]`（响应零私钥原文）；④ `EventLog` 与 `modules/literature` 游标消费后可检索到 `mcp-gateway.token.issued` 与 `mcp-gateway.rpc.called` 审计记录；⑤ 吊销令牌或过期令牌回 `401`，携带工程 B 的 `X-Nexus-Project-Id` 或由工程 B 管理员跨工程读写工程 A 能力/令牌回 `403/404`，`faceMode: "prod"` 下全部路由回 `404`，常驻 OpenHands 假服务端在首次创建与 `/resume` 唤醒两条路径均收到注入的生效工程 `skills` 与 `mcp_config`。

---

## 7. 前端 `/mcp-gateway` 管理台架构与 Playwright E2E 规格（`T-0128`）

### 7.1 信息架构、交互动线与标准 `mcpServers` JSON 片段

1. **角色视图与工程切换**：
   - **纯 `prod` 面（`faceMode === "prod"`）**：侧栏不渲染，`routes/mcp-gateway.tsx` 在 `beforeLoad` 直接 `redirect({ to: "/apps", replace: true })`，发出 **0 条** API 请求。
   - **开发/全量面（`dev` / `all`）**：
     - **系统管理员（`isAdmin`）**：页头下方提供无阴影分段切换器 **`[工程能力与外部接入 | 全局可信目录]`**；工程选择器可选全站任意可编辑工程（支持 `?project=<projectId>` URL 查询参数同步深链）；
     - **工程管理员（`!isAdmin && hasAnyAdministeredProject`）**：隐藏「全局可信目录」页签，直接展示「工程能力与外部接入」，工程选择器仅列出本人担任工程管理员（`administered.projectIds`）的工程，发出 **0 条** `403` 探测请求；
     - **无管辖工程的普通用户**：展示清爽引导 `Panel`（「新建工程后你将自动成为该工程管理员，即可在此装配工程专属 Skill、MCP 服务与外部 AI 接入令牌」及前往 `/projects` 按钮），发出 **0 条** `/api/v1/mcp-gateway/*` 请求。
2. **「工程能力与外部接入」页签三大卡片区**：
   - **区块一 · 全局可信能力挂载与生效预览（`project-bindings-panel.tsx`）**：列出平台全局可信 Skill 与全局 MCP 服务，使用 `@nexus/ui-kit` `<Switch>` 勾选启停本工程绑定，并在底部折叠/紧凑展示 `effective` 最终生效清单（以 `StatusBadge` 区分 `全局可信` 与 `工程专属覆盖`）；
   - **区块二 · 工程专属自定义能力（`project-custom-panel.tsx`）**：
     - 「工程专属 Skill（`SKILL.md`）」列表与新建/编辑 `<Dialog>`（提交命中 `422` 凭据拦截时在对话框内以 `<Notice tone="error" requestId={...}>` 常显命中类型并完整保留已输入草稿）；
     - 「工程专属远端 MCP 服务」列表与新建/编辑 `<Dialog>`（传输固定为 `HTTP JSON-RPC`，绝不提供 `stdio` 选项；展示 `hasSecret` 状态徽标与 `secretMask` 脱敏掩码，编辑时密钥框留空表示保持原密钥不变，同时提供显式「清除已存密钥」开关；命中 SSRF `400` 时在框内常显错误 `Notice`）；
   - **区块三 · 外部自带 AI（BYOA）网关令牌与一键接入配置（`project-tokens-panel.tsx`）**：
     - 签发表单（令牌名称、每分钟限频缺省 `60`、有效期快捷选择 `30 天 / 90 天 / 7 天 / 永不过期`）；
     - 签发成功（`201`）即时展开一次性明文揭示面板：包含完整 `nxgw_...` 令牌 `<CopyButton />`、单次可见提示，以及**自动预填本次明文令牌的标准 `mcpServers` JSON 配置片段与一键复制按钮**（关闭后在面板常驻展示带 `<在此粘贴已签发的 nxgw_ 令牌>` 占位符的接入模板片段供随时复制）：
       ```json
       {
         "mcpServers": {
           "nexus-<projectSlug>": {
             "type": "http",
             "url": "<origin>/api/v1/mcp-gateway/rpc",
             "headers": {
               "Authorization": "Bearer <nxgw_token>"
             }
           }
         }
       }
       ```
     - 已签发令牌清单：展示名称、`InlineCode` 前缀 `tokenPrefix`、每分钟限频、`formatLocalTime` 格式化的创建时间 / 到期时间 / 最近调用时间，以及右侧免原生弹窗的两步确认 `<ConfirmButton label="吊销" confirmLabel="确认吊销" tone="danger" />`。
3. **系统管理员专属「全局可信目录」页签（`global-catalog-panel.tsx`）**：
   - 上半区管理全局可信 Skill 模板（新建、编辑、启停、两步确认删除）；下半区管理全局可信 MCP 服务（支持切换 `远端 HTTP JSON-RPC` [含代持认证头与加密密钥] 与 `本机 OpenHands 受控 stdio` [命令、参数行、环境变量名透传白名单]）。

### 7.2 前端组件拆分与单文件行数预算（全部 `≤ 250` 行，硬红线 `≤ 300` 行）

```mermaid
flowchart TD
  SIDEBAR["components/*sidebar* & lib/nav-perspective* (≤180行)"] --> ROUTE["routes/mcp-gateway.tsx (≤215行)"]
  ROUTE --> HOOKS["lib/use-mcp-gateway.ts (≤225行)"]
  ROUTE --> PURE["lib/mcp-gateway.ts (≤185行)"]
  ROUTE --> BINDINGS["components/mcp-gateway/project-bindings-panel.tsx (≤210行)"]
  ROUTE --> CUSTOM["components/mcp-gateway/project-custom-panel.tsx (≤245行)"]
  ROUTE --> TOKENS["components/mcp-gateway/project-tokens-panel.tsx (≤240行)"]
  ROUTE --> GLOBAL["components/mcp-gateway/global-catalog-panel.tsx (≤250行)"]
```

| 文件路径 | 动作 | 预算行数 | 职责说明 |
|---|---|---|---|
| `apps/web/src/components/*sidebar*` & `apps/web/src/lib/nav-perspective*` | 修改 | 各 ≤ 180 行 | 在 `DEV_NAV_GROUPS -> 开发` 组挂载 `能力网关 (/mcp-gateway, projectAdminAllowed: true)`（保持首项 `工作台`），在 `app-sidebar.tsx` 将 `projectAdminAllowed` 泛化为 `isAdmin \|\| administered.hasAnyAdministeredProject`，并登记研发专属路由前缀 |
| `apps/web/src/lib/mcp-gateway.ts` | 新增 | ≤ 185 行 | `buildMcpServersJsonSnippet`、草稿校验、到期预设换算与 `explainMcpGatewayFailure` 纯函数 |
| `apps/web/src/lib/mcp-gateway.test.ts` | 新增 | ≤ 120 行 | `mcpServers` JSON 生成、草稿校验与错误映射单元测试 |
| `apps/web/src/lib/use-mcp-gateway.ts` | 新增 | ≤ 225 行 | 基于 `@nexus/api-client` 的目录、工程能力与网关令牌查询/变更钩子 |
| `apps/web/src/routes/mcp-gateway.tsx` | 新增 | ≤ 215 行 | `prod` 面重定向守卫、角色分流、工程选择与 `[工程能力与外部接入 \| 全局可信目录]` 页签装配 |
| `apps/web/src/components/mcp-gateway/project-bindings-panel.tsx` | 新增 | ≤ 210 行 | 工程勾选全局可信 Skill/MCP 与最终生效能力清单预览 |
| `apps/web/src/components/mcp-gateway/project-custom-panel.tsx` | 新增 | ≤ 245 行 | 工程专属 `SKILL.md` 与远端 HTTP MCP 列表及新建/编辑模态框 |
| `apps/web/src/components/mcp-gateway/project-tokens-panel.tsx` | 新增 | ≤ 240 行 | `nxgw_` 令牌签发、一次性明文与 `mcpServers` JSON 一键复制、两步确认吊销 |
| `apps/web/src/components/mcp-gateway/global-catalog-panel.tsx` | 新增 | ≤ 250 行 | 系统管理员全局可信 Skill 模板与全局 `http`/`stdio` MCP CRUD 面板 |
| `apps/web/e2e/mcp-gateway.spec.ts` | 新增 | ≤ 275 行 | Playwright 端到端全链路验收测试（含工人进程内本地真 HTTP MCP 上游联动） |

### 7.3 `ADR-0004` 视觉铁律、`430×932` 窄屏响应式与 E2E 验收要点

- **严格遵守 `ADR-0004`**：仅使用 `packages/ui-kit/src/styles.css` 具名令牌（`text-title`、`text-body`、`text-ui`、`text-caption`、`text-foreground`、`text-ink-2`、`text-ink-3`、`bg-card`、`bg-fill`、`border-border`、`rounded-control`、`rounded-card`、`shadow-soft`）；完整可读句子只用 `text-foreground` 与 `text-ink-2`；**零 `dark:` 前缀、零硬编码 `#hex`/`rgb`/`px`、零内联 `style`、零按钮阴影、零浏览器原生弹窗**；所有时间统一使用 `apps/web/src/lib/time.ts` 的 `formatLocalTime`。
- **`430×932` 窄屏零横向溢出**：JSON 配置代码块使用 `overflow-x-auto max-w-full rounded-control bg-fill p-3 font-mono text-caption`，令牌与服务行在 `< 768px` 下自动纵向折行（`flex-col sm:flex-row`），确保 `document.documentElement.scrollWidth <= window.innerWidth`。
- **`apps/web/e2e/mcp-gateway.spec.ts` 端到端覆盖**：
  1. `prod` 面模拟下侧栏隐藏「能力网关」且直访 `/mcp-gateway` 重定向 `/apps`（0 网关 API 请求）；
  2. 系统管理员在「全局可信目录」创建全局 Skill 与带代持密钥的全局 HTTP MCP（指向测试内拉起的 `127.0.0.1` 真 HTTP MCP 服务），刷新页面验证密钥仅显示脱敏掩码；
  3. 工程管理员登录（无「全局可信目录」页签、零 `403` 请求），在所辖工程勾选全局能力、验证含模拟私钥的工程 Skill 被 `422` 行内拦截而合规 Skill 创建成功、验证 `http://169.254.169.254/mcp` 被 SSRF 行内拦截、签发 `nxgw_` 令牌并校验生成的 `mcpServers` JSON 片段可解析且用该配置直打 `/api/v1/mcp-gateway/rpc` 跑通 `initialize -> prompts/list -> tools/list -> tools/call`（含代填密钥与返回私钥脱敏），随后两步确认吊销令牌并确认再次调用立即回 `401`；最后切换 `430×932` 视口断言零横向溢出。
