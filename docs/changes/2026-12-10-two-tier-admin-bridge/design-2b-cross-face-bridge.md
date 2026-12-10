# 设计 2B：`Prod ⇄ Dev` 跨面协同桥（无口令名单同步、一次性单点换票与跨面意见流转）

| 项 | 内容 |
|---|---|
| 所属提案 | [`proposal.md`](proposal.md)（Wave 2 / Slice 2B） |
| 任务卡 | `T-0117`（后端与契约）、`T-0118`（前端与端到端） |
| 架构视图对齐 | [`docs/architecture/workspace.dsl`](../../architecture/workspace.dsl) `L2`、`L2DT`（目标双专机拓扑）、`L3`、`E1-3`（跨面名单供赋权）、`E1-5`（跨面意见流转与完结回写） |
| 关联规格与决策 | [`docs/charter.md`](../../charter.md)、[`docs/adr/0004-视觉语言.md`](../../adr/0004-视觉语言.md)、[`docs/adr/0005-身份与会话的基线.md`](../../adr/0005-身份与会话的基线.md)、[`modules/identity/module.md`](../../../modules/identity/module.md)、[`modules/feedback/module.md`](../../../modules/feedback/module.md) |

---

## 1. 模块边界与存量核查

### 1.1 存量表、路由与契约核查

1. **身份模块（`modules/identity`）**：
   - `identity_users.password_hash` 自基础迁移 `0001_identity.sql` 起即允许 `NULL`，并在 `0023_oidc_auth.sql` 承载无本地口令 OIDC 账号（无口令行天然不可走口令登录，满足口令散列绝不跨机红线）。
   - `identity_sessions.auth_method` 自 `0023_oidc_auth.sql` 起带有 `CHECK (auth_method IN ('password', 'oidc'))`，跨面单点换票登录需在 `0032` 迁移扩充 `'bridge'` 枚举值以区分审计来源。
   - **存量契约与行数红线**：`identity-contract.test.ts` 与 `prod-auth-contract.test.ts` 断言 OpenAPI `securitySchemes` 精确等于 `["cookieSession"]`，且 `CurrentUser`（4 键）、`Person`（4 键）、`Account`（7 键）与 17 条 `/users*`/`/people`/`/groups*` 路由键数锁死；`modules/identity/service.ts` 已达 299/300 行、`repo.ts` 已达 383/400 行，跨面同步端口必须独立拆入 `modules/identity/bridge-port.ts`。
2. **意见模块（`modules/feedback`，迁移 `0019_feedback.sql`）**：
   - **存量三张表真实结构**（`modules/feedback/schema.ts`）：
     - `feedback_items`：`id uuid PK`、`project_id uuid NOT NULL`（**刻意不建指向 `projects` 的外键**，工程删除或不在本机时意见照常保留，见 `schema.ts:18, 28`）、`created_by_id uuid NOT NULL`（不建外键）、`type text NOT NULL`（`'bug' | 'idea' | 'question'`）、`text text NOT NULL`（正文直接存此列，首次提交不插 `feedback_posts`）、`status text NOT NULL`（`'pending' | 'questioned' | 'queued' | 'done' | 'rejected'`）、`task_id uuid`（可空）、`merge_commit text`（可空，40 位小写 hex）、`like_count integer NOT NULL DEFAULT 0`、`created_at timestamptz NOT NULL`、`updated_at timestamptz NOT NULL`。
     - `feedback_posts`：`id uuid PK`、`item_id uuid NOT NULL REFERENCES feedback_items(id) ON DELETE CASCADE`、`seq bigserial`（时间线按 `seq` 保序）、`kind text NOT NULL`（`'user' | 'answer' | 'notice' | 'internal'`）、`created_by_id uuid`（**原生可空**，系统通知即为 `null`）、`text text NOT NULL`、`at timestamptz NOT NULL`。
     - `feedback_likes`：`(item_id, user_id)` 复合主键。
   - **存量 10 条路由与契约锁**（`modules/feedback/routes.ts`、`schemas.ts`、`apps/api/src/feedback-contract.test.ts`）：
     - 用户侧 4 条（`user`）：`POST /api/v1/feedback`（`createFeedback`）、`GET /api/v1/feedback/mine`（`listMyFeedback`）、`PUT /api/v1/feedback/{feedbackId}/like`（`setFeedbackLike`）、`POST /api/v1/feedback/{feedbackId}/replies`（`replyToFeedback`）。
     - 分拣侧 6 条（`admin`）：`GET /api/v1/feedback`（`listFeedback`）、`GET /api/v1/feedback/counts`（`getFeedbackCounts`）、`POST /api/v1/feedback/{feedbackId}/accept`（`acceptFeedback`，在 `compose-bindings.ts:68` 中 `prod` 面已不挂载）、`POST /api/v1/feedback/{feedbackId}/reject`（`rejectFeedback`）、`POST /api/v1/feedback/{feedbackId}/question`（`questionFeedback`）、`POST /api/v1/feedback/{feedbackId}/note`（`addFeedbackNote`）。
     - `feedbackSchema`（分拣侧）与 `publicFeedbackSchema`（用户侧，仅过滤 `internal` 帖）在 `schemas.ts:50-73` **共用同一份 `itemFields`（当前精确 13 键：`id`、`projectId`、`createdById`、`type`、`text`、`status`、`taskId`、`mergeCommit`、`likeCount`、`liked`、`createdAt`、`updatedAt` 加 `posts`）**；`feedback-contract.test.ts` 锁死 `/api/v1/feedback*` 下精确 10 个操作，并对 8 处返回形状共用 `FEEDBACK_KEYS` 校验；`apps/web/src/lib/feedback.test.ts` 与 `my-feedback.test.ts` 含有 13 键字面量夹具（新增跨面元数据字段在 `itemFields` 上必须标 `.optional()`）。

### 1.2 新建独立内聚模块 `modules/face-bridge`（`@nexus/face-bridge`）

遵循 `apps → modules → packages` 单向依赖铁律，新建业务模块 **`modules/face-bridge`**，集中承载机间 HMAC 鉴权验签、防重放随机数账本、防 SSRF 出站 HTTP 传输、持久化退避发件箱（Outbox）调度器、60 秒一次性单点换票以及跨面名单/意见桥接用例：

- `modules/face-bridge` 仅依赖基础包（`@nexus/db`、`@nexus/event-log`、`@nexus/http-kit`、`@nexus/timers`、`zod`），**不直接 import `modules/identity`、`modules/feedback` 或 `modules/projects`**。
- `modules/identity/bridge-port.ts` 与 `modules/feedback/bridge-port.ts` 各自暴露窄服务端口，在组合根 `apps/api/src/face-bridge-module.ts` 中完成双向无环装配。
- **中间件挂载精确位置（`apps/api/src/app.ts`）**：
  - 在 `accessGuard` **之前**的 `noStore` 路径列表追加 `${API_PREFIX}/bridge/sso-tickets` 与 `${API_PREFIX}/bridge/sso-exchange`，保证 `200`/`201`/`401`/`403` 均强制携带 `Cache-Control: no-store`。
  - 所有机间路由统一挂在 `/api/v1/bridge/m2m/*` 命名空间，在 `routes.ts` 中标 `route("public", ...)`（不污染 OpenAPI `securitySchemes`），在 `app.ts` 中将 **`faceBridgeM2mGuard`** 严格夹在 `accessGuard`（未知子路径已回 `404`）与 `jsonBodyGuard` 之间（与 `aiGatewayRelayGuard`、`appTasksSubmitGuard` 同位）：机间请求不带浏览器 `Origin` 头（由 `originGuard` 按非浏览器请求放行、再由 `faceBridgeM2mGuard` 验 HMAC），而浏览器发起的 `POST /api/v1/bridge/sso-exchange` 受 `originGuard` 同源校验保护防跨站 CSRF。

---

## 2. 数据库迁移 `0032_cross_face_bridge.sql`

接续 Slice 2A 的 `0031_two_tier_admin.sql`，在 `apps/api/drizzle.config.ts` 登记 `../../modules/face-bridge/schema.ts` 并生成迁移 `0032_cross_face_bridge.sql`（`_journal.json` `idx: 32`，经 `pnpm --filter @nexus/api migrate:check` 校验）：

```sql
-- apps/api/drizzle/0032_cross_face_bridge.sql

-- 1. 身份表：记录无口令同步来源节点与同步时间；会话表认证方式扩充 'bridge'
ALTER TABLE "identity_users" ADD COLUMN "source_node" text;
--> statement-breakpoint
ALTER TABLE "identity_users" ADD COLUMN "synced_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "identity_sessions" DROP CONSTRAINT "identity_sessions_auth_method_check";
--> statement-breakpoint
ALTER TABLE "identity_sessions"
  ADD CONSTRAINT "identity_sessions_auth_method_check"
  CHECK ("identity_sessions"."auth_method" IN ('password', 'oidc', 'bridge'));
--> statement-breakpoint

-- 2. 意见表：保持 project_id NOT NULL 不变，新增跨面来源节点与源端意见单/帖子 ID 及部分唯一索引
ALTER TABLE "feedback_items" ADD COLUMN "source_node" text;
--> statement-breakpoint
ALTER TABLE "feedback_items" ADD COLUMN "remote_feedback_id" uuid;
--> statement-breakpoint
CREATE UNIQUE INDEX "feedback_items_remote_source_unique"
  ON "feedback_items" USING btree ("source_node", "remote_feedback_id")
  WHERE "source_node" IS NOT NULL AND "remote_feedback_id" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "feedback_posts" ADD COLUMN "remote_post_id" uuid;
--> statement-breakpoint
CREATE UNIQUE INDEX "feedback_posts_remote_post_unique"
  ON "feedback_posts" USING btree ("item_id", "remote_post_id")
  WHERE "remote_post_id" IS NOT NULL;
--> statement-breakpoint

-- 3. 跨面异步发件箱（Prod 与 Dev 共用结构，指数退避投递，绝不阻塞用户请求主路径）
CREATE TABLE "face_bridge_outbox" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "target_node" text NOT NULL,
  "kind" text NOT NULL,
  "dedupe_key" text NOT NULL,
  "payload" jsonb NOT NULL,
  "status" text NOT NULL DEFAULT 'pending',
  "attempts" integer NOT NULL DEFAULT 0,
  "next_attempt_at" timestamp with time zone NOT NULL,
  "last_error" text,
  "created_at" timestamp with time zone NOT NULL,
  "delivered_at" timestamp with time zone,
  CONSTRAINT "face_bridge_outbox_kind_check"
    CHECK ("face_bridge_outbox"."kind" IN ('roster_sync', 'feedback_submit', 'feedback_reply', 'feedback_update')),
  CONSTRAINT "face_bridge_outbox_status_check"
    CHECK ("face_bridge_outbox"."status" IN ('pending', 'delivered', 'failed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "face_bridge_outbox_pending_dedupe_idx"
  ON "face_bridge_outbox" USING btree ("target_node", "dedupe_key")
  WHERE "status" = 'pending';
--> statement-breakpoint
CREATE INDEX "face_bridge_outbox_due_idx"
  ON "face_bridge_outbox" USING btree ("status", "next_attempt_at", "id");
--> statement-breakpoint

-- 4. 一次性跨面单点换票表（仅存 64 位十六进制 SHA-256 摘要，消费即 DELETE，零明文票据落库）
CREATE TABLE "face_bridge_tickets" (
  "ticket_hash" text PRIMARY KEY NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "public"."identity_users"("id") ON DELETE cascade,
  "username" text NOT NULL,
  "source_node" text NOT NULL,
  "next_path" text NOT NULL DEFAULT '/dev',
  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "face_bridge_tickets_expires_at_idx"
  ON "face_bridge_tickets" USING btree ("expires_at");
--> statement-breakpoint

-- 5. 机间 HMAC 防重放随机数账本（覆盖 300 秒回放窗口，定时清扫过期行）
CREATE TABLE "face_bridge_nonces" (
  "node_id" text NOT NULL,
  "nonce" text NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  CONSTRAINT "face_bridge_nonces_node_id_nonce_pk" PRIMARY KEY("node_id", "nonce")
);
--> statement-breakpoint
CREATE INDEX "face_bridge_nonces_expires_at_idx"
  ON "face_bridge_nonces" USING btree ("expires_at");
```

---

## 3. 机间鉴权、防重放、防 SSRF 与零明文密钥配置

### 3.1 启动环境变量配置（`apps/api/src/config-face-bridge.ts`）

严守「数据库零明文密钥」与「按源节点独立令牌隔离」原则，所有跨面配置仅从进程环境变量读取并驻留内存（不配置则桥接能力静默停用，单机模式零额外负担）：

1. **`Prod` 节点配置（全有或全无校验，缺项启动即快速失败）**：
   - `BRIDGE_NODE_ID`：本生产节点短标识（正则 `/^[a-z0-9][a-z0-9-]{1,31}$/`，如 `prod-east`）。
   - `BRIDGE_DEV_BASE_URL`：`Prod` 后端访问 `Dev` 后端机间接口的基地址（如内网专线地址 `https://dev-internal.example.com`）。
   - `BRIDGE_DEV_PUBLIC_ORIGIN`（可选，缺省取 `BRIDGE_DEV_BASE_URL` 的 `origin`）：浏览器单点换票跳转的目标前端 `Origin`（如 `https://dev.example.com`，对齐 `OIDC_ISSUER` 与 `OIDC_RELAY_BASE` 的内外网分离模式）。
   - `BRIDGE_SHARED_SECRET`：本 `Prod` 节点与 `Dev` 中枢共享的高熵签名密钥（长度 `≥ 32` ASCII 可见字符，仅驻内存，绝不写入日志或响应）。
2. **`Dev` 节点配置**：
   - `BRIDGE_PEERS_JSON`：已登记 `Prod` 对端清单 JSON 数组，每项结构为 `{ "nodeId": "prod-east", "secretEnvName": "BRIDGE_SECRET_PROD_EAST", "baseUrl": "https://prod-east-internal.example.com" }`。
     - **间接环境变量解引用**：`BRIDGE_PEERS_JSON` 本身也不含明文密钥，启动时由 `config-face-bridge.ts` 读取 `process.env[peer.secretEnvName]`（缺值或 `< 32` 字符直接拒绝启动），实现多台 `Prod` 专机**一机一密**，吊销单台 `Prod` 不影响其余生产节点。
     - `baseUrl` 用于 `Dev → Prod` 异步回写跨面意见结论。
   - `BRIDGE_TICKET_TTL_SECONDS`（可选，整数 `10..120`，缺省 **`60`**）：一次性单点换票有效期。

### 3.2 机间 HMAC-SHA256 签名协议与 300 秒防重放窗口

所有 `/api/v1/bridge/m2m/*` 请求必须携带以下 4 个 HTTP 头，由应用层 `faceBridgeM2mGuard`（前置 `hono/body-limit` 256 KiB 请求体上限保护，未过验签前对缺头请求直接零读体回 `401`）统一核验：

| 请求头 | 格式要求 | 校验规则 |
|---|---|---|
| `X-Nexus-Bridge-Node` | `/^[a-z0-9][a-z0-9-]{1,31}$/` | 必须命中本机内存已配置的合法对端 `nodeId`（`Dev` 查 `peersMap`，`Prod` 固定验 `"dev"` 对应本机密钥） |
| `X-Nexus-Bridge-Timestamp` | Unix 秒级十进制整数 | `\|nowSeconds - ts\| <= 300`（`±5 分钟` 时钟偏斜窗口），超窗直接回 `401 bridge_signature_expired` |
| `X-Nexus-Bridge-Nonce` | 16~64 位十六进制或 base64url 随机串 | 验签通过后执行 `INSERT INTO face_bridge_nonces (node_id, nonce, expires_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`；若影响行数为 `0`，判定为窗口内重放攻击，回 `401 bridge_replay_detected` |
| `X-Nexus-Bridge-Signature` | `v1=<64位小写hex>` | 规范串为 `["v1", METHOD, PATH_WITHOUT_QUERY, TIMESTAMP, NONCE, sha256Hex(rawBodyBytes)].join("\n")`；使用对端独立密钥计算 `HMAC-SHA256`，经固定 32 字节 `crypto.timingSafeEqual` 常量时间比对，失配回 `401 bridge_signature_invalid` |

### 3.3 防 SSRF 与出站传输加固（`modules/face-bridge/transport.ts`）

1. **零用户输入 URL 拼接**：出站请求的目标主机与端口 **100% 取自启动时冻结的静态配置**（`BRIDGE_DEV_BASE_URL` 或 `peersMap.get(sourceNode).baseUrl`），请求体与数据库字段绝不能指定或覆盖目标主机名、端口或路径前缀。
2. **启动期 URL 安全白名单校验**：
   - 仅允许 `http:` 与 `https:` 协议；在 `NODE_ENV === "production"` 下，除本机回环（`127.0.0.1` / `[::1]` / `localhost`）或显式内网后缀外强制要求 `https:`。
   - 严禁 URL 携带内嵌凭据（`username` / `password`）、查询串或 `#fragment`；严禁指向云厂商链路本地元数据网段（`169.254.0.0/16`、`fe80::/10`、`0.0.0.0`）。
3. **纯净直连出站客户端**：基于 Node 原生 `node:http` / `node:https` 与独立 `Agent({ keepAlive: false })` 发包（不走全局 `fetch`，不受宿主 `HTTP_PROXY` / `HTTPS_PROXY` 劫持）；单次请求硬超时 `10_000 ms`、响应体硬上限 `256 KiB`、**重定向跟随次数 `0`（收到 `3xx` 一律按失败处理，杜绝重定向型 SSRF）**。

---

## 4. 三大跨面协同链路精确设计

### 4.1 链路一：`Prod → Dev` 无口令用户名单同步（`L2DT`）

1. **触发点与非阻塞发件箱入列（`Prod` 侧）**：
   - 当 `Prod` 配置了 `faceBridge` 时，在 `identity` 模块以下账号生命周期动作的**主事务成功提交之后**，调用 `faceBridge.enqueueRosterSync({ username, displayName, status, sourceNode })`（写入 `face_bridge_outbox` 并 `setImmediate` 异步唤醒投递器，入列异常只记结构化告警日志，**绝不阻塞或打断用户 OIDC 登录或管理员建号响应**）：
     - 本地建号 `createAccount`、改名/改状态 `updateAccount` / `setAccountDisabled`、删号 `deleteAccount`（删号映射为 `status: "disabled"`，确保 `Dev` 侧同步停用并吊销会话）。
     - 企业 OIDC 首登 JIT 自动建号与后续登录资料刷新 `finishOidcLogin`、存量本地账号吸收 `absorbOidcAccount`。
     - **启动对账快照**：`Prod` 进程启动时扫描本地 `identity_users`（口令散列绝不进入查询列），将人员状态幂等压入 `face_bridge_outbox`（`dedupe_key = "roster:" + username`），覆盖停机期间通过 `create-user.ts` CLI 新建的账号。
   - 发件箱退避策略：单批最多取 `20` 条到期 `pending` 任务；遇到网络超时或远端 `5xx` 按 `min(300s, 2s * 2^attempts)` 指数退避重试（上限 `12` 次后标 `failed` 并记告警事件）；同一 `username` 在 `pending` 期间多次变更时，`ON CONFLICT (target_node, dedupe_key) WHERE status = 'pending' DO UPDATE` 自动合并为最新状态快照。
2. **`Dev` 侧无口令在场用户物化与防夺权门禁（`POST /api/v1/bridge/m2m/roster`）**：
   - 载荷 Schema：`{ users: z.array(z.object({ username: usernameSchema, displayName: z.string().max(80), status: z.enum(["active", "disabled"]), sourceNode: nodeIdSchema })).min(1).max(100) }`；强制校验每项 `user.sourceNode === headerNodeId`（防止节点 A 伪造节点 B 的名单，违者回 `403 bridge_node_mismatch`）。
   - 单用户物化规则（`modules/identity/bridge-port.ts`）：
     - **不存在同名用户**：若 `status === "active"`，插入 `identity_users`（`password_hash = null`、`is_admin = false`、`is_disabled = false`、`source_node = headerNodeId`、`synced_at = now`），同事务发射 `identity.user.bridge_synced`（`action: "created"`）；若首次即 `"disabled"` 则幂等跳过不建垃圾行。
     - **已存在且 `existing.source_node === headerNodeId`**：更新 `display_name`、`is_disabled = (status === "disabled")`、`synced_at = now`；**若状态变为 `"disabled"`，在同一事务内立即删除该用户在 `Dev` 的全部 `identity_sessions` 并吊销全部未撤销的 `identity_access_tokens`（Git PAT）**，确保生产端封禁秒级联动切断研发面访问！
     - **防夺权红线 1（保护 `Dev` 原生本地账号）**：若已存在同名用户且 `existing.source_node === null`（例如 `Dev` 本机创建的系统管理员或本地密码账号），**绝不覆盖其 `password_hash`、`is_admin` 或将其停用**，记单条 `conflict_local` 结果并返回 `200`（跳过该行，不卡死整批同步）。
     - **防夺权红线 2（防跨节点同名碰撞）**：若 `existing.source_node !== null && existing.source_node !== headerNodeId`，拒绝篡改并记 `conflict_peer` 告警日志。
3. **`Dev` 侧选人来源辅助查询（`GET /api/v1/bridge/synced-users`，`user` 级）**：
   - 为严格守住 `Account`（7 键）与 `Person`（4 键）既有契约锁，不改动 `/api/v1/people` 返回结构；新增轻量只读路由 `GET /api/v1/bridge/synced-users`（`Dev` / `all` 面挂载），返回 `{ users: Array<{ userId: uuid, username: string, sourceNode: string, syncedAt: isoDatetime }> }`。`Dev` 前端的 `ProjectTeamDrawer` 与 `/people` 页按 `userId` 关联即可渲染「同步自 `prod-east`」标签。

### 4.2 链路二：`Prod → Dev` 高熵短寿一次性单点换票（`≤ 60s`，含严格防夺权）

```mermaid
sequenceDiagram
  participant B as 浏览器 (已登录 Prod)
  participant P as Prod 专机 (/api/v1/bridge/*)
  participant D as Dev 专机 (/api/v1/bridge/*)

  B->>P: 1. POST /api/v1/bridge/sso-tickets { nextPath: "/dev" } (带 Prod Cookie)
  P->>D: 2. POST /api/v1/bridge/m2m/tickets (HMAC 签名: username, displayName, sourceNode, nextPath)
  Note over D: 强防夺权校验：sourceNode === headerNodeId；<br/>撞上 Dev 原生账号(source_node IS NULL)或异源节点一律回 403 bridge_account_conflict；<br/>已停用回 403 bridge_user_disabled；<br/>校验通过后生成 32 字节 rawTicket，仅存 sha256(rawTicket) (TTL=60s)
  D-->>P: 3. 201 { ticket: rawTicket, expiresAt }
  P-->>B: 4. 201 { redirectUrl: "https://dev.example.com/bridge/login#ticket=<rawTicket>&next=%2Fdev", expiresInSeconds: 60 }
  B->>D: 5. 浏览器顶层跳转 /bridge/login#ticket=... (auth-gate 公开页；#fragment 不进 HTTP GET 与 Referer)
  Note over B: 首帧同步执行 history.replaceState(null, "", "/bridge/login")<br/>立即清空地址栏票据参数
  B->>D: 6. POST /api/v1/bridge/sso-exchange { ticket }
  Note over D: 原子 DELETE ... WHERE ticket_hash = sha256(ticket) AND expires_at > now RETURNING *<br/>复核 user.sourceNode === ticket.source_node 且未停用；写 identity_sessions(auth_method='bridge')
  D-->>B: 7. 200 { user, nextPath: "/dev" } + Set-Cookie: nexus_session (HttpOnly, SameSite=Lax, Cache-Control: no-store)
```

1. **签票防夺权硬门禁（`POST /api/v1/bridge/m2m/tickets` 安全红线）**：
   - **节点一致性校验**：必须满足 `body.sourceNode === headerNodeId`（`X-Nexus-Bridge-Node`），否则立即回 **`403 bridge_node_mismatch`**。
   - **原生管理员与异源账号防夺权**：按归一化 `username` 查 `Dev` `identity_users`：
     - 若存在同名用户且 `existing.sourceNode === null`（`Dev` 原生系统管理员或本地密码账号）或 `existing.sourceNode !== headerNodeId`（归属另一台 `Prod` 节点）：**严禁签票、严禁改写账号，立即记高危安全告警日志并回 `403 bridge_account_conflict`**（`Prod` 侧向前端透传语义化不可换票提示，杜绝任何 `Prod` 同名账号或沦陷节点冒用 `Dev` 原生管理员身份！）。
     - 若存在同名同源用户但 `existing.isDisabled === true`：立即回 **`403 bridge_user_disabled`**。
     - 仅当 `existing === undefined`（当场物化 `source_node = headerNodeId`、`password_hash = null`、`is_admin = false`、`is_disabled = false` 的普通无口令账号）或 `existing.sourceNode === headerNodeId && !existing.isDisabled` 时，方允许签发票据！
2. **票据全生命周期安全细节**：
   - **高熵与仅存摘要**：明文票据由 `randomBytes(32).toString("base64url")` 生成（256 bit 熵，带 `nx_sso_` 前缀），`face_bridge_tickets` 表主键为 `sha256Hex(ticket)`，数据库零明文票据。
   - **容量上限与过期清扫**：未过期在途票据硬上限 `1000` 张（超出先清扫 `expires_at <= now`，仍满回 `429 bridge_tickets_busy`），后台定时器每 `60s` 清理过期票据与过期 `face_bridge_nonces`。
   - **防开放重定向（Open Redirect）**：`nextPath` 严格校验必须以单斜杠 `/` 开头、不得以 `//` 或 `/\\` 开头、不得含控制字符、且不得指向登录/换票公开页自身，不满足统一回退为 `"/dev"`。
   - **双重防 Referer / 日志泄露**：① 票据放在 URL `#fragment`（浏览器在 HTTP GET 请求行与跨域 `Referer` 头中绝不发送 `#` 后片段）；② `/bridge/login` 组件首帧同步调用 `window.history.replaceState(null, "", "/bridge/login")` 立即剥离地址栏全部片段与查询参数，接口由 `app.ts` `noStore` 中间件强制设 `Cache-Control: no-store` 并附 `Referrer-Policy: no-referrer`。
   - **消费即焚防重放与二次复核**：`POST /api/v1/bridge/sso-exchange` 执行单条原子 SQL `DELETE FROM face_bridge_tickets WHERE ticket_hash = $1 AND expires_at > $2 RETURNING user_id, source_node, next_path`；随后在同一事务内复核 `user` 仍满足 `user.sourceNode === ticket.source_node && !user.isDisabled`（防止签票后 60 秒窗口内账号被停用或变更），复核通过后写入 `identity_sessions`（`auth_method: "bridge"`）、发射 `identity.session.bridge_exchanged` 并下发标准 `nexus_session` Cookie；任何重放、过期或状态异常一律回 `401 bridge_ticket_invalid`。

### 4.3 链路三：`Prod ⇄ Dev` 跨面意见流转与完结回写（`E1-S5`，精确对齐 `modules/feedback` 真表）

1. **`Prod` 提交与追加留言异步汇聚至 `Dev`（`Prod → Dev`）**：
   - 用户在 `Prod` 调用存量 `POST /api/v1/feedback`（新建意见）或 `POST /api/v1/feedback/{feedbackId}/replies`（提交人追加留言）时：
     - **第一步（本地即时可见）**：照常写入 `Prod` 本地 `feedback_items`（`status = 'pending'`、`text`、`type`）或 `feedback_posts`（`kind = 'user'`，若原状态为 `'questioned' | 'done' | 'rejected'` 则重开回 `'pending'`），提交人调 `Prod` `GET /api/v1/feedback/mine` 零延迟即时可见，主请求立即回 `201`。
     - **第二步（异步入列）**：事务提交后，若 `Prod` 启用了 `faceBridge`，向 `face_bridge_outbox` 压入：
       - 新建意见 `kind: "feedback_submit"`：`{ remoteFeedbackId: item.id, remoteProjectId: item.projectId, projectSlug, type: item.type, text: item.text, authorUsername, authorDisplayName, createdAt }`（注：首次提交按存量契约 `posts` 为空，正文在 `text` 列）。
       - 追加留言 `kind: "feedback_reply"`：`{ remoteFeedbackId: item.id, remotePostId: post.id, authorUsername, authorDisplayName, text: post.text, at: post.at }`。
   - **`Dev` 接收落库与 `project_id NOT NULL` 确定性裁决（`POST /api/v1/bridge/m2m/feedback`）**：
     - **保持 `feedback_items.project_id uuid NOT NULL` 与契约 `projectId: uuid` 100% 不变**！
     - `Dev` 先按 `authorUsername` 校验/物化同源无口令用户（若撞上 `Dev` 原生 `source_node IS NULL` 或异源用户，则在 `Dev` 为该来源节点派生受控隔离用户名 `<sourceNode>__<username>` 作为意见提交人占位行，绝不丢单亦绝不污染原生账号）。
     - **工程匹配策略**：`Dev` 调用 `projects.bySlug(projectSlug)`：
       - 若命中 `Dev` 工程，取 `devProject.id` 写入 `feedback_items.project_id`（后续系统管理员点 `accept` 可直接入该工程队列）；
       - 若 `Dev` 上暂不存在该 `projectSlug`（如外链门户卡或尚未建仓），利用 `feedback_items.project_id` **原生无外键约束**的设计（`modules/feedback/schema.ts:18, 28`），直接存入源端 `remoteProjectId`（合法 UUID，满足 `NOT NULL` 与契约校验）并在 `text` 首行标注 `[源节点工程: <projectSlug>] `：分拣池列表 `listFeedback`、追问 `questionFeedback`、驳回 `rejectFeedback`、内部备注 `addFeedbackNote` 均 100% 正常工作，而 `acceptFeedback` 自然命中存量 `triage.ts:64`（`!(await canSeeProject(...))`）回 `404` 提示工程不存在，彻底杜绝空 UUID 炸裂！
     - **幂等写入**：新建意见按 `(source_node, remote_feedback_id)` 部分唯一索引幂等插入 `feedback_items`（`status = 'pending'`）；追加留言按 `(item_id, remote_post_id)` 部分唯一索引幂等插入 `feedback_posts`（`kind = 'user'`），并在当前状态为 `'questioned' | 'done' | 'rejected'` 时同事务将 `Dev` 意见重开回 `'pending'`，发射 `feedback.item.created` / `feedback.item.replied`。
2. **系统管理员在 `Dev` 统一分拣施工与公开结论异步回写（`Dev → Prod`）**：
   - **`Prod` 侧分拣防脑裂守卫**：在 `compose-bindings.ts:68` 中 `acceptFeedback` 在 `prod` 面本已不挂载；当 `Prod` 启用跨面桥（`faceBridge.mode === "prod"`）时，`Prod` 上的 `POST /api/v1/feedback/{feedbackId}/reject`、`POST .../question` 与 `POST .../note` 用例前置守卫统一返回 **`409 feedback_managed_on_dev`**（`"该生产节点意见已汇聚至研发中枢统一分拣"`），从根源杜绝双端并发改状态脑裂。
   - **系统管理员在 `Dev` 分拣与队列联动**：系统管理员在 `Dev` `/feedback` 查看全站与各 `Prod` 汇聚意见（支持按 `sourceNode` 筛选），执行 `POST /api/v1/feedback/{feedbackId}/{accept|reject|question|note}`；当施工队列任务落定触发 `queue → feedback.onTaskSettled` 时，`Dev` 意见单自动更新为 `'done'`（写入 `merge_commit` 与 `kind = 'notice'` 帖）或退回 `'pending'`（写入退回 `kind = 'notice'` 帖）。
   - **公开结论异步回写源 `Prod`（`POST /api/v1/bridge/m2m/feedback-updates`）**：
     - 每当 `Dev` 上带有 `source_node != null && remote_feedback_id != null` 的意见单在 `accept` / `reject` / `question` / `onTaskSettled` 后发生状态变更或新增**公开帖子**（`kind IN ('answer', 'notice')`）时，`Dev` 向 `face_bridge_outbox`（`target_node = item.source_node`）压入 `kind: "feedback_update"`，载荷为 `{ remoteFeedbackId, status, mergeCommit, updatedAt, posts: Array<{ remotePostId, kind: "answer" | "notice", text, at }> }`。
     - **私密备注隔离红线**：`addFeedbackNote` 产生的 `kind === 'internal'` 内部备注**绝不触发回写、绝不进入跨面载荷**，保证系统管理员内部研判记录在 `Prod` 数据库中永远是 `0` 条！
     - 源 `Prod` 收到 `/api/v1/bridge/m2m/feedback-updates` 后，按 `id = remoteFeedbackId` 在单事务内更新本地 `feedback_items` 的 `status`（`'pending' | 'questioned' | 'queued' | 'done' | 'rejected'`）、`merge_commit`、`updated_at`，并按 `(item_id, remote_post_id)` 部分唯一索引幂等插入 `feedback_posts`（**`created_by_id` 直接置 `null`**，完美契合 `feedback_posts.created_by_id` 原生可空设计，无需伪造本地管理员 ID）；提交人在 `Prod` 打开 `/my-feedback`（`GET /api/v1/feedback/mine`）即可实时看到最新状态、追问答复与 40 位完结 `mergeCommit`，并可直接在展开行内追加留言（再次经 `feedback_reply` 推回 `Dev` 重开闭环）！

---

## 5. HTTP 契约总表与契约单测同步清单（`T-0117`）

### 5.1 `modules/face-bridge/routes.ts` 路由规格

| `operationId` | 方法与路径 | OpenAPI 访问级别 | 实际鉴权门禁与挂载面 | 请求 / 响应核心契约 |
|---|---|---|---|---|
| `getBridgeStatus` | `GET /api/v1/bridge/status` | `user` | Cookie 会话（`all`、`prod`、`dev`） | `200`: `{ mode: "disabled" \| "prod" \| "dev", nodeId: string \| null, targetDevOrigin: string \| null, peerNodes: string[] }` |
| `createBridgeSsoTicket` | `POST /api/v1/bridge/sso-tickets` | `user` | Cookie 会话 + `noStore`（`prod`、`all`；`dev` 回 `404`） | 请求：`{ nextPath?: string }`；未配跨面桥回 `409 bridge_not_configured`；撞上 `Dev` 原生/异源账号回 `403 bridge_account_conflict`；远端不可达回 `502 bridge_peer_unreachable`。<br>`201`: `{ redirectUrl: string, expiresInSeconds: number }` |
| `exchangeBridgeSsoTicket` | `POST /api/v1/bridge/sso-exchange` | `public` | `originGuard` + `noStore` + SHA-256 一次性票据原子销毁（`dev`、`all`；`prod` 回 `404`） | 请求：`{ ticket: z.string().min(20).max(200) }`；无效/过期/重放/停用回 `401 bridge_ticket_invalid`。<br>`200`: `{ user: CurrentUser, nextPath: string }` + `Set-Cookie: nexus_session` |
| `listBridgeSyncedUsers` | `GET /api/v1/bridge/synced-users` | `user` | Cookie 会话（`dev`、`all`；`prod` 回 `404`） | `200`: `{ users: Array<{ userId: uuid, username: string, sourceNode: string, syncedAt: string }> }` |
| `syncBridgeRosterM2m` | `POST /api/v1/bridge/m2m/roster` | `public` | `faceBridgeM2mGuard` HMAC + Nonce（`dev`、`all`） | 请求：`{ users: RosterItem[] }`；节点不符回 `403 bridge_node_mismatch`。<br>`200`: `{ synced: number, skippedLocal: number, skippedPeerConflict: number }` |
| `issueBridgeTicketM2m` | `POST /api/v1/bridge/m2m/tickets` | `public` | `faceBridgeM2mGuard` HMAC + Nonce（`dev`、`all`） | 请求：`{ username, displayName, sourceNode, nextPath }`；节点不符回 `403 bridge_node_mismatch`；撞上原生/异源账号回 `403 bridge_account_conflict`；停用回 `403 bridge_user_disabled`。<br>`201`: `{ ticket: string, expiresAt: string }` |
| `forwardBridgeFeedbackM2m` | `POST /api/v1/bridge/m2m/feedback` | `public` | `faceBridgeM2mGuard` HMAC + Nonce（`dev`、`all`） | 请求：新建意见（`feedback_submit`）或追加留言（`feedback_reply`）判别联合载荷。<br>`200`: `{ devFeedbackId: uuid, deduplicated: boolean }` |
| `writebackBridgeFeedbackM2m` | `POST /api/v1/bridge/m2m/feedback-updates` | `public` | `faceBridgeM2mGuard` HMAC + Nonce（`prod`、`all`） | 请求：`{ remoteFeedbackId: uuid, status: FeedbackStatus, mergeCommit: string \| null, updatedAt: string, posts: PublicReplyPost[] }`。<br>`200`: `{ updated: boolean }` |

### 5.2 `modules/feedback` 契约向后兼容扩充与契约单测同步

1. `modules/feedback/schemas.ts` & `routes.ts`：
   - 在 `feedbackSchema` 与 `publicFeedbackSchema` 共用的 **`itemFields`** 中增加两个可选字段：`sourceNode: z.string().nullable().optional()`、`remoteFeedbackId: uuid.nullable().optional()`（运行时恒填 `string | null`；Zod `.optional()` 同时覆盖 `feedbackSchema` 与 `publicFeedbackSchema`，且保证 `apps/web/src/lib/feedback.test.ts` 与 `my-feedback.test.ts` 13 键字面量夹具零修改过 `tsc`）。
   - `listFeedbackQuery`（`GET /api/v1/feedback`）增加可选查询项 `sourceNode: z.string().min(1).max(32).optional()`。
   - `addFeedbackNoteRoute`（`POST /api/v1/feedback/{feedbackId}/note`）响应错误码补入 `409`（`...errors(400, 401, 403, 404, 409, 500)`），与 `rejectFeedbackRoute`、`questionFeedbackRoute` 一致承载 `Prod` 跨面托管防脑裂 `409 feedback_managed_on_dev`。
2. **契约单测同步清单**：
   - 更新 `apps/api/src/feedback-contract.test.ts`：`/api/v1/feedback*` 保持 **精确 10 个操作**不变；`FEEDBACK_KEYS` 增加 `"remoteFeedbackId"` 与 `"sourceNode"`（`feedbackSchema` 与 `publicFeedbackSchema` 同步由 13 属性扩为 15 属性，`required` 仍精确保持原 13 键）；`O.list()` query 参数断言更新为 `["projectId", "sourceNode", "status", "type"]`；`O.note().responses` 状态码列表补入 `"409"`。
   - 新增 `apps/api/src/face-bridge-contract.test.ts`（L1）：校验 8 条 `/api/v1/bridge/*` 路由契约、无敏感字段名泄露，且顶层 `securitySchemes` 仍唯一为 `["cookieSession"]`。

---

## 6. 双 PGlite 实例（独立 `Prod` + 独立 `Dev`）真实 HTTP 桥接集成测试方案

为严格兑现 `AGENTS.md`「假件不演的部分拿真东西跑」铁律，`T-0117` 必须新建 **`apps/api/src/face-bridge-dual.integration.test.ts`**（L2），在同一测试进程内拉起**两套完全隔离的 PGlite 数据库与两个监听 `127.0.0.1:0` 动态端口的真实 Node HTTP 服务实例**：

- **测试拓扑装配**：
  - `prodDb` + `prodServer`：`composeApp({ db: prodDb, faceMode: "prod", faceBridge: { mode: "prod", nodeId: "prod-alpha", devBaseUrl: devOrigin, devPublicOrigin: devOrigin, sharedSecret } })`。
  - `devDb` + `devServer`：`composeApp({ db: devDb, faceMode: "dev", faceBridge: { mode: "dev", ticketTtlSeconds: 60, peers: [{ nodeId: "prod-alpha", sharedSecret, baseUrl: prodOrigin }, { nodeId: "prod-beta", sharedSecret: betaSecret }] } })`。
  - 两端拥有各自独立的 `identity_users`、`projects`、`feedback_items` 表，零共享内存状态，一切交互真实走 `127.0.0.1` HTTP + HMAC-SHA256 签名 + `face_bridge_outbox` 投递器！
- **必测四大端到端场景**：
  1. **场景 A（无口令名单同步 + 封禁联动 + 原生账号防夺权）**：`prodServer` 新建本地用户 `alice`（含密码）与模拟 OIDC 首登用户 `bob` → 触发 outbox 投递后查 `devDb.identity_users`：两人均已生成且 `password_hash IS NULL`、`is_admin = false`、`source_node = 'prod-alpha'`；工程管理员在 `devServer` 将 `alice` 加为工程 `'editor'` 成功；在 `prodServer` 停用 `alice` 后，`devServer` 同步置 `is_disabled = true` 并立即使 `alice` 在 `Dev` 的已登录 Cookie 与 Git PAT 回 `401`；伪造同名 `chief`（`Dev` 本地 `source_node IS NULL` 原生管理员）同步包，验证 `Dev` 原生管理员零受影响。
  2. **场景 B（60s 一次性单点换票 + 签票防夺权对抗 + 重放/篡改/超窗拦截）**：
     - 正常换票：`bob` 在 `prodServer` 调 `POST /api/v1/bridge/sso-tickets` 拿到 `#ticket=...` → 查 `devDb.face_bridge_tickets` 确认库内无明文 `ticket`、仅有 64 位 SHA-256 摘要 → 调 `devServer` `POST /api/v1/bridge/sso-exchange` 首次返回 `200`（带 `Cache-Control: no-store` 与有效 `Dev` `nexus_session` Cookie，调 `Dev` `GET /api/v1/auth/me` 回 `bob`）→ 用同一 `ticket` 第二次调用立即回 `401 bridge_ticket_invalid`；拨快虚拟时钟超过 `60s` 后未消费票据兑换回 `401`。
     - **签票防夺权对抗用例**：`prod-alpha` 请求为 `Dev` 原生系统管理员同名账号（`source_node IS NULL`）以及 `prod-beta` 已同步账号签发票据，`devServer` `POST /api/v1/bridge/m2m/tickets` 均必须回 **`403 bridge_account_conflict`** 且 `face_bridge_tickets` 零新增行；为已停用用户请求签票回 **`403 bridge_user_disabled`**。
     - 签名防线：篡改 HMAC 签名、重放相同 `X-Nexus-Bridge-Nonce` 或伪造 `> 300s` 时间戳调用 `/api/v1/bridge/m2m/*` 均被 `faceBridgeM2mGuard` 以 `401` 拦截。
  3. **场景 C（跨面意见汇聚 → `Dev` 分拣与队列办结 → 源 `Prod` 回写且剥离 `internal` 备注）**：`bob` 在 `prodServer` 调 `POST /api/v1/feedback` 提交意见（`prodServer` `GET /api/v1/feedback/mine` 立即可见；在 `prodServer` 直接调 `POST .../reject|question|note` 均被防脑裂守卫以 `409 feedback_managed_on_dev` 拒绝）→ outbox 推送至 `devServer`（重发同一包验证 `(source_node, remote_feedback_id)` 幂等只落 1 单；同时测未匹配 `projectSlug` 时保底落 `remoteProjectId` 不丢单）→ 系统管理员在 `devServer` 调 `POST .../note` 写一条 `internal` 内部备注，再调 `POST .../accept` 转入施工队列 → 模拟队列任务以 40 位 `mergeCommit` 完结触发 `onTaskSettled` → outbox 回写 `prodServer` → `bob` 在 `prodServer` 调 `GET /api/v1/feedback/mine` 看到该条意见 `status === "done"`、`mergeCommit` 已填、`answer` 与 `notice` 公开帖（`createdById === null`）均在，且 **`internal` 内部备注在 `prodDb.feedback_posts` 中条数为 `0`**！随后 `bob` 在 `prodServer` 调 `POST .../replies` 追加留言，验证同步重开 `Dev` 意见单回 `'pending'`。
  4. **场景 D（对端暂时离线退避恢复）**：先关闭或挂起远端连接，在 `Prod` 建号与提意见，验证用户主请求仍毫秒级回 `201` 且 `face_bridge_outbox` 记 `pending` 退避；恢复连接并唤醒一拍后全部积压自动追平投递成功。

---

## 7. 后端与前端文件拆分预算（`T-0117` & `T-0118`）

### 7.1 后端文件预算（`T-0117`，单文件 `≤ 400` 行、`service.ts ≤ 300` 行）

| 文件路径 | 动作 | 预算行数 | 职责说明 |
|---|---|---|---|
| `modules/face-bridge/module.md` / `package.json` / `index.ts` | 新建 | 各 ≤ 120 行 | 模块契约卡、包声明与唯一对外出口 |
| `modules/face-bridge/schema.ts` | 新建 | ≤ 110 行 | `face_bridge_outbox`、`face_bridge_tickets`、`face_bridge_nonces` 三表定义 |
| `modules/face-bridge/routes.ts` | 新建 | ≤ 210 行 | 纯数据声明 8 条 `/api/v1/bridge/*` 路由与 Zod Schema |
| `modules/face-bridge/hmac.ts` | 新建 | ≤ 140 行 | HMAC-SHA256 规范串签名、`timingSafeEqual` 常量时间验签与 300s 窗口校验 |
| `modules/face-bridge/transport.ts` | 新建 | ≤ 180 行 | 防 SSRF URL 校验与免代理 `node:http`/`node:https` 零重定向客户端 |
| `modules/face-bridge/outbox.ts` | 新建 | ≤ 220 行 | 持久化发件箱入列合并、指数退避投递循环与 `shutdown` 优雅排空 |
| `modules/face-bridge/sso.ts` | 新建 | ≤ 200 行 | 签票防夺权校验、32 字节票据签发、SHA-256 摘要落库、容量保护与消费即焚兑换 |
| `modules/face-bridge/repo.ts` / `service.ts` | 新建 | ≤ 260 / ≤ 240 行 | 仓储 SQL 与名单/单点换票/意见双向桥接编排服务 |
| `modules/identity/bridge-port.ts` | 新建 | ≤ 180 行 | 无口令在场账号物化、原生/异源防夺权校验、停用连带吊销会话/PAT、`'bridge'` 会话签发 |
| `modules/feedback/bridge-port.ts` | 新建 | ≤ 200 行 | 跨面意见幂等落库（含 `projectSlug → devProjectId \| remoteProjectId` 映射）、公开状态与非 `internal` 帖提取、源端结论幂等回写 |
| `apps/api/src/config-face-bridge.ts` / `face-bridge-module.ts` / `http/face-bridge-guard.ts` / `app.ts` | 新建 / 修改 | 各 ≤ 185 行 | 环境变量解析（`secretEnvName` 间接取密）、组合根接线、`noStore` 与 `faceBridgeM2mGuard` 中间件挂载 |

### 7.2 前端交互与文件预算（`T-0118`，单文件 `≤ 300` 行，`ADR-0004` 合规）

1. **前端登录闸公开页登记（`apps/web/src/lib/auth-gate.ts`，必做前置项）**：
   - `apps/web/src/routes/__root.tsx` 的 `beforeLoad` 会将所有未在 `auth-gate.ts` `PUBLIC_PATHS` 登记的路径重定向至 `/login`（从而丢失未登录跨面跳转落地机会）。因此**必须在 `apps/web/src/lib/auth-gate.ts` 导出 `BRIDGE_LOGIN_PATH = "/bridge/login"` 并加入 `PUBLIC_PATHS = [LOGIN_PATH, BRIDGE_LOGIN_PATH]`**（同步更新 `apps/web/src/lib/auth-gate.test.ts`），使未登录浏览器可直达 `/bridge/login`、外壳自动隐藏已登录侧栏，且 `safeRedirectTarget("/bridge/login")` 自动回退首页防循环跳转。
2. **`Prod` 面「前往研发工作台」免密跳转动作**：
   - 在 `Prod` 模式（当 `GET /api/v1/bridge/status` 返回 `mode === "prod" && targetDevOrigin !== null`）下，顶栏账号菜单 `AccountMenu` 与侧栏底部展示「前往研发工作台」动作项；点击调 `POST /api/v1/bridge/sso-tickets`，成功即 `window.location.assign(redirectUrl)`，失败在栏内展示 `failureOf(result)` 常显错误提示（零原生弹窗）。
3. **`Dev` 面 `/bridge/login` 单点换票落地路由（`apps/web/src/routes/bridge.login.tsx`）**：
   - 首帧同步从 `window.location.hash` 解析 `ticket` 与 `next`，立即调用 `window.history.replaceState(null, "", "/bridge/login")` 剥离 URL 全部片段与查询参数；随后自动 `POST /api/v1/bridge/sso-exchange`，成功则刷新会话上下文并跳转 `nextPath`（缺省 `/dev`），票据失效则渲染语义化卡片提示并提供前往 `/login` 或返回生产面重试的链接。
4. **跨面同步标识与「我的意见」跨面进展展示**：
   - `Dev` 面 `ProjectTeamDrawer`（协作者选人）与 `/people` 账号列表关联 `GET /api/v1/bridge/synced-users`，对跨面同步账号展示 `text-caption text-ink-3` 来源标签（如 `同步自 prod-alpha`）。
   - `Dev` 面 `/feedback` 分拣列表顶部增加来源节点筛选器（全部 / 本机 / 各 `sourceNode`），`feedback-row.tsx` 展示来源节点徽标；`Prod` 面 `/my-feedback` 在既有展开行组件 **`apps/web/src/components/my-feedback/my-feedback-row.tsx`**（及 `public-timeline.tsx`）中对跨面回写意见展示研发中枢联动答复与完结 `mergeCommit` 短提交号。

| 文件路径 | 动作 | 预算行数 | 职责说明 |
|---|---|---|---|
| `apps/web/src/lib/auth-gate.ts` / `auth-gate.test.ts` | 修改 | 各 ≤ 120 行 | 将 `"/bridge/login"` 注册进 `PUBLIC_PATHS` 并补齐公开路径与安全重定向单测 |
| `apps/web/src/lib/use-bridge-status.ts` | 新建 | ≤ 95 行 | 封装 `getBridgeStatus`、`listBridgeSyncedUsers` 与单点换票触发动作 |
| `apps/web/src/routes/bridge.login.tsx` | 新建 | ≤ 160 行 | `#ticket` 首帧即时剥离、`exchangeBridgeSsoTicket` 兑换与异常恢复卡 |
| `apps/web/src/components/account-menu.tsx` / `app-sidebar.tsx` | 修改 | 各 ≤ 240 行 | `Prod` 面启用跨面桥时展示「前往研发工作台」一键换票入口 |
| `apps/web/src/components/projects/project-team-drawer.tsx` / `routes/people.tsx` | 修改 | 各 ≤ 260 行 | 展示无口令同步用户的 `sourceNode` 来源徽标 |
| `apps/web/src/routes/feedback.tsx` / `components/feedback/feedback-row.tsx` | 修改 | 各 ≤ 270 行 | `Dev` 意见池按 `sourceNode` 筛选与来源徽标展示 |
| `apps/web/src/components/my-feedback/my-feedback-row.tsx` / `public-timeline.tsx` | 修改 | 各 ≤ 250 行 | `Prod`「我的意见」展开行展示跨面回写公开处理记录与完结 `mergeCommit` |
| `apps/web/e2e/cross-face-bridge.spec.ts` | 新建 | ≤ 270 行 | Playwright 端到端验收（未登录直达 `/bridge/login#ticket=...` 首帧剥离 hash + 兑换进 `/dev`、重放失效恢复卡、协作者同步来源展示与跨面意见展示；含窄屏零溢出断言） |
