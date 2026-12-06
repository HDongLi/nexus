# 设计 P1：生产面认证闸（`auth_request`）、OIDC 单点登录与权限域隔离

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-06 |
| 状态 | 定稿（Wave 1-C），供 Wave 2 后端与前端实现卡并行开工 |
| 对应的规格 | [规格：生产面认证、OIDC 与权限域隔离](../../spec/prod-auth.md)（`PA-01` 至 `PA-27`）；沿用 [身份规格](../../spec/identity.md)（`I-01` 至 `I-49`）、[人员规格](../../spec/people.md)（`G-01` 至 `G-43`） |
| 读者 | Wave 2 P1 后端实现代理、P1 前端实现代理、独立审查代理 |
| 跟着 | [proposal.md](proposal.md)、[ADR 0002](../../adr/0002-模块解剖与契约管线.md)、[ADR 0004](../../adr/0004-视觉语言.md)、[ADR 0005](../../adr/0005-身份与会话的基线.md)、[ADR 0006](../../adr/0006-模块之间的三种关系.md)、[`modules/identity/module.md`](../../../modules/identity/module.md) |

行为以 `docs/spec/prod-auth.md` 为准。本文冻结契约、表结构、模块边界、环境变量、组合根接线、前端交互与验收矩阵，保证 Wave 2 后端与前端可并行开发，且**一字不改既有 `identity-contract.test.ts` 与 `people-contract.test.ts` 锁死的契约形状**。

## 目标与非目标

- **目标**：
  1. 在 `modules/identity` 内按子文件扩展 OIDC Authorization Code + PKCE（S256）、`GET /api/auth/check`（nginx `auth_request`）、`POST /api/v1/identity/sso-absorb` 与 `GET /api/v1/identity/oidc-links`；
  2. 新增两张持久化表（`identity_oidc_links`、`identity_oidc_states`）与 `identity_sessions.auth_method` 列，彻底淘汰进程内存态；
  3. 在 `apps/api` 落地 `NEXUS_FACE_MODE`（`all` | `dev` | `prod`）路由装配隔离与异步无代理 OIDC 客户端；
  4. 在 `apps/web` 的 `/login` 增加企业登录入口与错误常显，在 `/people` 增加 OIDC 标识与安全并号操作，并将侧栏退出切至 `POST /api/v1/auth/oidc/logout`。
- **非目标**：不改既有 `POST /api/v1/auth/login`、`GET /api/v1/auth/me`、`POST /api/v1/auth/logout`、`POST /api/v1/auth/password` 与 17 条人员/组路由的形状；不建桌面壳 OIDC 桥（`R179–R182`）或跨机同步桥（`R138`、`R166–R167`、`R172–R175`）。

## 模块边界与依赖方向

```
浏览器 / 边缘 nginx
  ├─ GET /api/auth/check?app=<slug> ──▶ noStore ──▶ accessGuard(user) ──▶ identity (oidc-bindings.ts)
  │                                                                          └─ 注入回调 resolveAppAccess(caller, slug)
  │                                                                             (apps/api/src/compose.ts 组合 projects.service.bySlug + canSee)
  ├─ GET /api/v1/auth/oidc/{status,signin,callback} (+ /signin-oidc)
  ├─ POST /api/v1/auth/oidc/logout
  └─ GET /api/v1/identity/oidc-links & POST /api/v1/identity/sso-absorb
                                         │
                                         ▼
                              modules/identity（唯一写口）
                               ├─ identity_users / identity_sessions / identity_group_members
                               ├─ identity_oidc_links / identity_oidc_states（新表）
                               ├─ 注入 OidcHttpClient（异步 fetch、禁系统代理、带浏览器 UA）
                               └─ EventLog.emit（同事务）
```

- **严格单向依赖（`apps → modules → packages`）**：
  - `modules/identity` **零 import** `modules/projects`（守住 ADR 0006 无环铁律）。`IdentityModuleDeps` 新增可选字段：
    - `oidc?: OidcRuntimeConfig`（未配置时为 `undefined`，OIDC 功能关闭）；
    - `oidcClient?: OidcHttpClient`（缺省为 `createOidcHttpClient()`，测试注入内存桩）；
    - `faceMode?: FaceMode`（`"all" | "dev" | "prod"`，缺省 `"all"`）；
    - `resolveAppAccess?: (caller: AuthCheckCaller, slug: string) => Promise<boolean>`（由 `apps/api/src/compose.ts` 直接组合 `modules/projects` 已有的 `projects.service.bySlug(slug)` 与 `projects.service.canSee(caller, found.id)` 注入——**不改动 `modules/projects` 任何文件**，与 P2 的任务范围零重叠）。
- **单文件 ≤ 400 行、`service.ts` ≤ 300 行拆分计划**：

| 文件 | 职责（均 ≤ 400 行） |
|---|---|
| `modules/identity/oidc-routes.ts` | 纯数据路由声明（铁律 5），导出 `prodAuthContract`（`name: "prod-auth"`）与 `prodAuthCompatContract`（`name: "prod-auth-compat"`，含 `GET /api/auth/check` 与 `GET /signin-oidc`，共 7 组路由 / 8 条 OpenAPI 操作） |
| `modules/identity/oidc-schemas.ts` | 严格 Zod 形状：`oidcStatusSchema`、`authCheckResponseSchema`、`oidcLogoutSchema`、`oidcLinkViewSchema`、`absorbRequestSchema`、`absorbResultSchema` |
| `modules/identity/oidc-codes.ts` | 新增错误码常量：`oidcNotConfigured`、`oidcAbsorbSourceInvalid`、`oidcTargetAlreadyLinked`；回调跳转封闭错误枚举 `OIDC_CALLBACK_ERRORS` |
| `modules/identity/oidc-events.ts` | 4 个事件常量与严格 payload 校验器（`identity.oidc.login.succeeded`、`identity.oidc.login.failed`、`identity.oidc.auto-claimed`、`identity.oidc.absorbed`） |
| `modules/identity/oidc-client.ts` | 异步 OIDC 客户端接口与默认实现：1 小时发现文档缓存、失败回落默认端点、中继仅作用于 `token`/`userinfo`、15 秒超时、不读系统代理（`undici` 直连或无代理 Dispatcher）、浏览器 UA |
| `modules/identity/oidc-repo.ts` | 两张新表的全部 SQL（状态票插入/有界驱逐/原子 `DELETE ... RETURNING`、外部绑定 CRUD、并号事务内迁移） |
| `modules/identity/oidc-service.ts` | `startSignin`、`completeCallback`、`logoutWithOidc`、`checkAppAccess`、`listOidcLinks`（纯函数 `computePkce`、`sanitizeNextPath`、`resolveEndpoints`、`deriveEffectiveRole` 独立导出单测） |
| `modules/identity/oidc-absorb.ts` | `absorbOidcAccount` 用例（单一事务内护栏校验、迁移 `links` 与 `group_members`、吊销源会话与令牌、删源账号、`isForeignKeyViolation` 翻译 `identity_user_has_projects`） |
| `modules/identity/oidc-bindings.ts` | `prodAuthBindings(...)`：把 7 组路由（8 条 OpenAPI 操作）声明绑定到用例 |
| `modules/identity/testing/fake-oidc.ts` | 单元测试与集成测试用内存 OIDC 客户端桩（可编排发现成功/失败、换票结果、`userinfo` 字段、错误与超时） |
| `apps/api/src/config.ts` | 新增 `NEXUS_FACE_MODE` 与 `OIDC_*` 环境变量校验 |
| `apps/api/src/app.ts`、`compose.ts`、`feedback-module.ts`、`shutdown.ts` | 中间件增挂 `noStore` 与 `/api/auth/check`、`/signin-oidc`；按 `NEXUS_FACE_MODE` 隔离 HTTP 路由与后台任务，保留只读服务门面并安全关停 |

## 契约（OpenAPI 3.1）

所有路由均经 `route(access, ...)` 声明，加入 `apps/api/src/contract-sources.ts`；全文档安全方案仍仅 `cookieSession`（守住 `identity-contract.test.ts:267`）。

| 方法与路径 | operationId | 访问级别 | 请求入参（严格 Zod） | 成功响应 | 声明的错误状态 |
|---|---|---|---|---|---|
| `GET /api/auth/check` | `checkAppAuth` | `user` | Query：`z.strictObject({ app: slug.optional() })` | 200 `{ user: currentUser, role: z.enum(["", "user", "admin"]) }`；响应头 `X-Nexus-User`、`X-Nexus-Role`、`Cache-Control: no-store` | 400, 401, 403, 500 |
| `GET /api/v1/auth/oidc/status` | `getOidcStatus` | `public` | 无 | 200 `{ enabled: boolean, providerName: string, faceMode: "all" \| "dev" \| "prod" }` | 500 |
| `GET /api/v1/auth/oidc/signin` | `startOidcSignin` | `public` | Query：`z.strictObject({ next: z.string().max(512).optional(), prompt: z.enum(["login", "select_account"]).optional() })` | 302 `Location` + `Cache-Control: no-store` | 400, 404, 500 |
| `GET /api/v1/auth/oidc/callback` | `completeOidcCallback` | `public` | Query：`z.object({ code: z.string().optional(), state: z.string().optional(), error: z.string().optional(), error_description: z.string().optional() })`（允许 IdP 附带标准可选参数如 `iss`/`session_state`） | 302 `Location` + 可选 `Set-Cookie` + `Cache-Control: no-store` | 500 |
| `GET /signin-oidc` | `compatOidcCallback` | `public` | 同 `completeOidcCallback`（与上共用处理函数） | 同上 | 500 |
| `POST /api/v1/auth/oidc/logout` | `oidcLogout` | `user` | 无 | 200 `{ ok: true, endSessionUrl: z.string().url().nullable() }` + 清除 `Set-Cookie` | 401, 403, 500 |
| `GET /api/v1/identity/oidc-links` | `listOidcLinks` | `admin` | 无 | 200 `{ links: OidcLinkView[] }` | 401, 403, 500 |
| `POST /api/v1/identity/sso-absorb` | `absorbOidcAccount` | `admin` | Body：`z.strictObject({ sourceUserId: uuid, targetUserId: uuid })` | 200 `{ ok: true, targetUserId: uuid, movedGroupsCount: int }` | 400, 401, 403, 404, 409, 500 |

- **错误码**：新增 `oidc_not_configured`（404）、`oidc_absorb_source_invalid`（409）、`oidc_target_already_linked`（409）；其余复用平台与 `identity` 既有错误码。
- **`/api/auth/check` 头部安全**：无论请求头中是否传入 `X-Nexus-User`/`X-Nexus-Role`，处理函数均按会话认证结果重新生成；401/403 分支绝不设置这两个头；响应必带 `Cache-Control: no-store`。
- **回跳参数宽容与安全分离**：IdP 回调可能附带 `iss`、`session_state`、`scope` 等 RFC 扩展查询参数，因此 `callback` 查询 schema 只提取所需四个字段，不因 IdP 附加标准参数而误报 400；所有错误统一落入 302 `/login?oidc_error=<封闭枚举>`。

## 表与迁移计划

迁移文件命名：`apps/api/drizzle/<序号>_oidc_auth.sql`（当前主干最新为 `0022_data_map.sql`，合入时按合并队列实际空位占 `0023+`，由 `drizzle-kit generate --name oidc_auth` 生成并提交快照与日志）。

### 1. 修改 `identity_sessions`（只增一列）

```ts
// modules/identity/schema.ts（在 identitySessions 中增列）
authMethod: text("auth_method").notNull().default("password"),
// 约束：CHECK (auth_method IN ('password', 'oidc'))
```

### 2. 新增 `identity_oidc_links`

```ts
export const identityOidcLinks = pgTable(
  "identity_oidc_links",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => identityUsers.id, { onDelete: "cascade" }),
    /** 规范化后的发行者基址（去掉末尾斜杠），与 subject 构成全局外部主键。 */
    issuer: text("issuer").notNull(),
    subject: text("subject").notNull(),
    externalUsername: text("external_username").notNull().default(""),
    externalDisplayName: text("external_display_name").notNull().default(""),
    lastLoginAt: timestamp("last_login_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex("identity_oidc_links_issuer_subject_idx").on(table.issuer, table.subject),
    uniqueIndex("identity_oidc_links_user_issuer_idx").on(table.userId, table.issuer),
  ],
);
```

### 3. 新增 `identity_oidc_states`

```ts
export const identityOidcStates = pgTable(
  "identity_oidc_states",
  {
    /** 随机 state 的 SHA-256（六十四位小写十六进制），库里不存明文 state。 */
    stateHash: text("state_hash").primaryKey(),
    /** PKCE S256 code_verifier（48 字节随机 base64url），核销即删。 */
    codeVerifier: text("code_verifier").notNull(),
    /** 已过防开放重定向校验的站内回跳路径。 */
    nextPath: text("next_path").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table) => [index("identity_oidc_states_expires_at_idx").on(table.expiresAt)],
);
```

## 环境变量配置（`apps/api/src/config.ts`）

| 环境变量 | 类型与缺省 | 校验规则 |
|---|---|---|
| `NEXUS_FACE_MODE` | `"all" \| "dev" \| "prod"`，缺省 `"all"` | 非法值启动即报错；生产独立部署设 `"prod"` |
| `OIDC_ISSUER` | 可选 URL | 若配置，须为不带查询串/片段的 `http`/`https` 地址，规范化去尾斜杠；与 `CLIENT_ID`/`CLIENT_SECRET` 同存同缺（PA-11） |
| `OIDC_CLIENT_ID` | 可选非空串 | 同上 |
| `OIDC_CLIENT_SECRET` | 可选非空串 | 同上；仅驻留内存，绝不写库、事件、日志或响应（PA-23） |
| `OIDC_PROVIDER_NAME` | 字符串，缺省 `"企业账号"` | 1..40 码点，用于登录页按钮文案 |
| `OIDC_SCOPES` | 字符串，缺省 `"openid profile"` | 空白分隔非空串 |
| `OIDC_REDIRECT_BASE` | 可选 URL | 缺省回落 `PUBLIC_ORIGIN`；启用 OIDC 时两者至少配其一，否则启动失败 |
| `OIDC_REDIRECT_PATH` | 字符串，缺省 `"/signin-oidc"` | 只能是 `"/signin-oidc"` 或 `"/api/v1/auth/oidc/callback"` |
| `OIDC_RELAY_BASE` | 可选 URL | 仅用于后端到后端的 `token`/`userinfo` 通道，不影响浏览器 `authorize`/`logout`（PA-12、PA-20） |
| `OIDC_AUTO_CLAIM_NON_ADMIN` | 布尔，缺省 `false` | 显式为真时仅对非管理员无绑定本地账号自动认领，管理员永不自动认领（PA-18） |

## 组合根与面模式隔离（`apps/api/src/compose.ts`、`app.ts`、`feedback-module.ts`、`shutdown.ts`）

1. **`app.ts` 中间件顺序与 `PA-05` `Cache-Control: no-store`**：
   - 将 `"/api/auth/check"` 与 `"/signin-oidc"` 加入 `originGuard`、`accessGuard`、`jsonBodyGuard` 保护路径列表，确保未声明路由 404、`GET /api/auth/check` 先过 `accessGuard(user)`、`POST` 写路由全过 `originGuard`。
   - **关键细节（`PA-05`、`PA-12`、`PA-15`）**：`accessGuard` 先于路由处理函数执行，而 `apps/api/src/http/identity-verifier.ts` 拦截未登录直接返回 401 时不附带 `Cache-Control` 头。因此必须在 `accessGuard` **之前**为 `"/api/auth/check"`、`"/api/v1/auth/oidc/signin"`、`"/api/v1/auth/oidc/callback"`、`"/signin-oidc"` 挂载轻量的 `noStore` 中间件（`await next(); c.res.headers.set("Cache-Control", "no-store");`），保证 401、403、302、200 全部分支均携带 `Cache-Control: no-store`。
2. **`compose.ts` 按 `NEXUS_FACE_MODE` 装配（HTTP 暴露面隔离 + 内部只读依赖不断链）**：
   - `all`（默认）：挂载全量 HTTP `bindings`、`/git/*` 与全部后台定时器/对账，兼容全部既有测试与单机部署。
   - `prod`：
     - **HTTP 暴露面与开发面后台任务隔离**：**不挂载** `sessions`、`queue`、`project-docs`、`servers`、`deploy`、`inspection` 的 HTTP `bindings`、`projects` 的写路由（建/改/删工程）以及 `/git/*`（全部由 `accessGuard` 回 404），且**不启动**开发面的后台循环与对账（不调用 `sessions.reconcileAtBoot`/`startAttachmentCleanupTimer`、`queue.reconcileAtBoot`/`wake`、`inspection.service.start`、`projectDocs.sweeper`、`servers.service.startKeepalive`、`deploy.service.reconcileAtBoot`/`start`）。
     - **内部只读门面保留接线**：`projects`（保留 `GET /api/v1/projects`、`GET/PUT /api/v1/groups/{groupId}/projects` 与内部 `bySlug`/`canSee`/`slugOf`/`list`）、`servers`（提供 `connectionOf`、`factsOf`、`executor`）与 `deploy`（提供只读查询 `listBindings`、`listAllBindings`、`deployedTargetOf`）的对象实例仍在组合根中构造，供 `portal`、`data-jobs`、`data-map`、`backup` 正常运作，但 `servers` 与 `deploy` 的 HTTP 路由不挂上路由器。
     - **`feedback` 的 `QueuePort` 处置**：`wireFeedback` 支持在 `prod` 模式下接收只读停用桩 `disabledQueuePort`（`taskFactsOf` 回 `undefined`、`queuedOfSource` 回 `[]`、`cancelQueued` 空操作、`enqueueInternal` 抛出不可用错误），不调用 `feedback.service.reconcileAtBoot()`，且 `prod` 模式不挂载分拣「接受进队列」路由（`POST /api/v1/feedback/{feedbackId}/accept` 回 404，保留用户侧 4 条路由与管理员读/驳回/追问/备注），避免生产面依赖开发面任务队列。
     - **`Composed` 与 `shutdown.ts`**：保持 `Composed` 既有字段类型兼容（或在 `prod` 模式下仅按已启动句柄调用 `shutdown()`；未启动的 `keepalive`/`runner` 关停本就幂等为空操作，`shutdownApp` 对可选开发面模块统一做安全收尾，不抛异常）。
   - `dev`：挂载开发面模块，不挂载 `GET /api/auth/check`。

## 界面设计（遵循 ADR 0004）

1. **登录页（`apps/web/src/routes/login.tsx`）**：
   - 路由 `validateSearch` 增收 `oidc_error?: string`；加载时调 `GET /api/v1/auth/oidc/status`（失败静默降级为不展示企业按钮，不阻断口令登录）。
   - 若 `oidc_error` 命中封闭枚举，在表单顶部用 `Notice`（`tone="error"`）展示中文人话（如 `account_disabled` →「该账号已停用，请联系管理员」、`invalid_state` →「登录状态已过期，请重新点击登录」）。
   - `enabled === true` 时在主按钮下方以淡分割线（`border-border`）隔开，放置次级按钮 `Button variant="secondary" className="w-full"`，文案「使用 `<providerName>` 登录」，点击整页跳转 `/api/v1/auth/oidc/signin?next=<encodeURIComponent(target)>`。
2. **人员页并号（`apps/web/src/routes/people.tsx` 及 `apps/web/src/components/people/`）**：
   - 管理员视图并行拉取 `GET /api/v1/users` 与 `GET /api/v1/identity/oidc-links`（前端按 `userId` 关联，不改动 `Account` 7 键）。
   - 对每条绑定在账号行上以 `StatusBadge` 标出「SSO」；对满足 `hasPassword === false && isAdmin === false` 的纯 JIT 行提供「并入已有账号」按钮。
   - 点击后展开行内表单或对话框：下拉选择目标账号（排除自身与已同 `issuer` 绑定的账号），采用两步确认（首击切为确认态说明「将把该 SSO 身份与所属用户组并入目标账号，原 JIT 账号会被删除」，8 秒未确认自动复原），调用 `POST /api/v1/identity/sso-absorb`；错误用行内 `Notice` 常显，绝不用原生 `window.confirm`。
3. **侧栏账号菜单退出（`apps/web/src/components/account-menu.tsx`）**：
   - 退出动作改调 `POST /api/v1/auth/oidc/logout`：成功且 `endSessionUrl !== null` 时执行 `window.location.assign(endSessionUrl)` 联动注销 IdP 会话；否则清空 Query 缓存并导航至 `/login`。

## Wave 2 任务拆分与验收矩阵

| 任务卡 | 严格 `scope`（互不相交） | 依赖 |
|---|---|---|
| **W2-P1-BE**（后端） | `modules/identity/**`、`apps/api/drizzle/*_oidc_auth.sql`、`apps/api/drizzle/meta/**`、`apps/api/src/{config,app,compose,compose-types,contract-sources,feedback-module,shutdown}.ts`、`apps/api/src/prod-auth-*.test.ts`、`packages/api-client/**` | 本设计定稿 |
| **W2-P1-FE**（前端） | `apps/web/src/routes/{login,people}.tsx`、`apps/web/src/components/{account-menu,people/*}.tsx`、`apps/web/src/lib/{oidc,failure}.ts`、`apps/web/e2e/prod-auth.spec.ts` | `W2-P1-BE` 契约合入 |

| 规格条款 | 单元测试 | 集成测试（PGlite + 真路由） | 契约测试 | 端到端（Playwright） |
|---|---|---|---|---|
| PA-01..04 | — | 旧路径 404、伪造头/回环 401、400 严格入参 | 7 组路由（8 条 OpenAPI 操作）`x-auth`、`cookieSession` 唯一性、既有测试不破 | — |
| PA-05..09 | 角色推导（含 `nx_as_user=1` 只降不升） | `auth/check` 401/403/200、无 `app` 探活、续期 `Set-Cookie` | `X-Nexus-User`/`Role` 响应头声明 | — |
| PA-10..20 | 配置校验、PKCE S256、防开放重定向、端点解析与中继分离、发现缓存 | 完整 PKCE 回调建号、单次消费防重放、有界驱逐、撞名 `-2`、管理员护栏、停用拦截、错误封闭枚举、SSO 登出分义 | 无 `secret`/`verifier`/`token` 泄漏 | 登录页 OIDC 按钮显隐与错误 `Notice`、SSO 登出跳转 |
| PA-21..22 | — | 并号成功（双门并存+组合并+源会话失效）、5 类护栏 409、事件回滚 | `oidc-links` 与 `sso-absorb` 形状 | 人员页并号两步确认与列表刷新 |
| PA-23..25 | 事件名正则与 payload 严格校验 | 全流程零散列/密钥泄漏（响应+事件+日志）；`faceMode=prod` 屏蔽开发面路由与 `/git/*` | 全文档凭据字段扫描 | — |
