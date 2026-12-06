# 规格：生产面认证、OIDC 单点登录与权限域隔离

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-06 |
| 状态 | 定稿（Wave 1-C），作为 Slice P1 实现与独立审查依据 |
| 对应 | 变更 `docs/changes/2026-12-06-prod-face/`；旧路由 `R176`（`auth_request` 验票）、`R178`（OIDC 状态）、`R183`（`/signin`）、`R184`（`/signin-oidc`）、`R169`（SSO 登出）、`R141`（`sso-absorb` 并号）、`R185`（用户登录页）；待办 `B-004`、`B-013`；任务书 §4.1、§7.1、§11 条款 8、9 |
| 读者 | 实现代理照它做，审查代理照它验 |

## 它管什么

在既有[身份与会话规格](identity.md)（I-01 至 I-49）与[人员与用户组规格](people.md)（G-01 至 G-43）的基线上，补齐生产面运行和退役旧生产面所需的四块认证能力：

1. **反向代理 `auth_request` 验票闸（`GET /api/auth/check`）**：供边缘 nginx 对托管应用子路径做统一认证与授权判定，校验会话并下发 `X-Nexus-User` 与 `X-Nexus-Role` 响应头，未登录回 401、无权或应用不存在回 403。
2. **标准 OIDC Authorization Code + PKCE（S256）单点登录**：包含启用状态探测、授权跳转、回调换票与首登建号（JIT）、OIDC 会话注销（联动 IdP `end_session_endpoint`）；所有 `state` / `code_verifier` 持久化落库并单次消费，彻底淘汰进程内存态。
3. **安全并号（`sso-absorb`）**：当同一同事既存在管理员预建的本地账号，又因防撞改名产生了一个纯 OIDC 自动建号（JIT 账号）时，允许管理员在显式审计与防接管护栏下将 JIT 账号的 OIDC 身份与用户组成员关系并入目标本地账号。
4. **凭据不跨机同步（`B-004`）与开发/生产权限域隔离**：口令散列仅驻留身份权威本库，实例间、接口、事件、日志永不传输散列与盐；支持按部署面模式（`dev` / `prod` / `all`）隔离路由暴露面，且生产面与开发面独立数据库、独立会话域，生产面权限不会越界进入开发面。

不管：本地口令登录、锁定、改密、会话续期、账号与用户组 CRUD、Git 访问令牌（沿用 `identity.md`、`people.md`、`git-access.md` 既有规则，**不破坏任何既有接口的响应字段集合**）；桌面壳的 OIDC 轮询桥与切换页（`R179–R182`，已退役）；跨机超管认领与续登桥接（`R166–R167`、`R172–R175`，决策 2.a 已退役）；旧系统按工程直授角色（`roles[app]` 字段已由统一工程可见性判定 `G-32` 与显式管理员位 `I-27` 承接）。

## 术语

| 词 | 意思 |
|---|---|
| 外部身份绑定 | 库里的一行记录：`(issuer, subject)` 到平台 `userId` 的一对一映射，外加最近一次从身份中心观察到的外部用户名与显示名 |
| OIDC 状态票 | 一次登录往返的临时记录：库里只存随机 `state` 的 SHA-256 散列、PKCE `code_verifier`、校验过的回跳路径 `next` 与过期时刻（600 秒） |
| JIT 账号 | 用户首次经 OIDC 登录、且未命中已有外部身份绑定时自动创建的本地 `identity_users` 记录；`password_hash` 为 `null`（不走口令登录） |
| 并号（absorb） | 管理员将纯 OIDC JIT 账号（无口令、非管理员）的外部身份绑定与用户组成员关系原子迁移到指定目标账号，并清理源 JIT 账号的操作 |
| 角色预览降级 | 管理员携带只降不升的 `nx_as_user=1` cookie 时，`auth_request` 将其 `X-Nexus-Role` 由 `admin` 临时降为 `user` 以便排查普通用户视角；对非管理员无效 |
| 部署面模式 | 启动环境变量 `NEXUS_FACE_MODE`：`all`（默认，单机全量）、`dev`（仅开发面）、`prod`（仅生产面） |
| 身份中心（IdP） | 遵循 OpenID Connect 1.0 的外部认证提供方（如 OpenIddict / Keycloak / 企业统一认证中心） |
| 中继地址（relay） | 可选的后端出站反代基址（`OIDC_RELAY_BASE`），仅用于服务端到服务端的 `token`/`userinfo` 请求；浏览器跳转（`authorize`/`logout`）恒走真 `OIDC_ISSUER` |

下文的「任务书」指 `docs/charter.md`；`R`、`B` 编号分别见 `docs/parity/routes.csv`、`docs/parity/backlog.md`；`I`、`G`、`P` 编号分别见[身份](identity.md)、[人员](people.md)、[工程](projects.md)规格；旧仓路径均相对旧仓 `server/nexus_server/` 与 `tools/ops/`。

## 要求

每条三样：EARS 要求句、来源、验收方式。所有涉及时间与过期的验收使用注入时钟；涉及 IdP 外部 HTTP 交互的验收使用注入的异步 OIDC 客户端桩（单元测试与集成测试不发真实外网请求）。

### 形状定义

- `OidcStatus` 恰好三个键：`{ "enabled": 布尔, "providerName": 字符串, "faceMode": "all" | "dev" | "prod" }`。
- `AuthCheckResponse` 恰好两个键：`{ "user": User, "role": "" | "user" | "admin" }`（`User` 为 `identity.md` 定义的四个键）。
- `OidcLogoutResponse` 恰好两个键：`{ "ok": true, "endSessionUrl": 字符串 | null }`。
- `OidcLinkView` 恰好九个键：`{ "id": UUID, "userId": UUID, "username": 字符串, "displayName": 字符串, "hasPassword": 布尔, "isAdmin": 布尔, "issuer": 字符串, "subject": 字符串, "lastLoginAt": ISO时间 }`。
- `AbsorbResult` 恰好三个键：`{ "ok": true, "targetUserId": UUID, "movedGroupsCount": 整数 }`。

### 路由与总则

| 路由 | 访问级别 | 请求入参 | 成功时 |
|---|---|---|---|
| `GET /api/auth/check` | user | 查询串 `app`?（工程短名） | 200 `AuthCheckResponse`，带响应头 `X-Nexus-User`、`X-Nexus-Role`、`Cache-Control: no-store` |
| `GET /api/v1/auth/oidc/status` | public | 无 | 200 `OidcStatus` |
| `GET /api/v1/auth/oidc/signin` | public | 查询串 `next`?、`prompt`?（`login` \| `select_account`） | 302 `Location: <IdP authorize URL>`，带 `Cache-Control: no-store` |
| `GET /api/v1/auth/oidc/callback`（及兼容入口 `GET /signin-oidc`） | public | 查询串 `code`?、`state`?、`error`?、`error_description`? | 302 `Location: <next>` 并下发 `nexus_session` cookie；失败时 302 `/login?oidc_error=<固定错误码>`，带 `Cache-Control: no-store` |
| `POST /api/v1/auth/oidc/logout` | user | 无 | 200 `OidcLogoutResponse`，带清除 `nexus_session` cookie 的 `Set-Cookie` |
| `GET /api/v1/identity/oidc-links` | admin | 无 | 200 `{ "links": OidcLinkView[] }`，按 `lastLoginAt` 降序 |
| `POST /api/v1/identity/sso-absorb` | admin | 严格对象 `{ "sourceUserId": UUID, "targetUserId": UUID }` | 200 `AbsorbResult` |

新增错误码（延续 `identity` 既有错误码体系，其余继续复用 `invalid_request`、`not_found`、`auth_required`、`auth_forbidden`、`csrf_origin_mismatch`、`identity_self_change`、`identity_user_has_projects`）：

| 错误码 | 状态码 | 什么时候 |
|---|---|---|
| `oidc_not_configured` | 404 | OIDC 未配置时调用 `/api/v1/auth/oidc/signin` |
| `oidc_absorb_source_invalid` | 409 | 并号来源账号不存在 OIDC 绑定、带有本地口令，或是管理员账号 |
| `oidc_target_already_linked` | 409 | 并号目标账号在同一个 `issuer` 下已经绑定了其他 OIDC `subject` |

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| PA-01 路由与访问级别 | 系统应提供上表七组路由（含 `/api/v1/auth/oidc/callback` 与 `/signin-oidc` 兼容入口，共八条 OpenAPI 操作），每条均经 `route(access, ...)` 显式声明访问级别并与上表一致，且不改动既有的四条登录会话路由与十七条人员/组路由的请求与响应形状。 | [ADR 0002](../adr/0002-模块解剖与契约管线.md) 决定 2、3；`I-01`、`G-01`；`R176`、`R178`、`R183`、`R184`、`R169`、`R141` | 契约测试——断言八条 OpenAPI 操作的 `x-auth`、路径参数与安全方案（全文档唯一安全方案仍为 `cookieSession`）；既有 `identity-contract.test.ts` 与 `people-contract.test.ts` 一字不改全绿 |
| PA-02 严格入参校验 | 当查询串或请求体不合形状（如 `app` 不符合工程短名正则、`prompt` 不在白名单、`sso-absorb` 多出未声明键或 UUID 不合法）时，系统应回 400 `invalid_request`，不写库、不发事件、不调外部 IdP。 | [ADR 0002](../adr/0002-模块解剖与契约管线.md) 决定 5；`I-02`、`G-02` | 集成测试——表驱动非法入参各回 400；OIDC 客户端桩调用数为 0，库与事件表行数不变 |
| PA-03 旧路径不保留 | 当请求打到已退役的旧路径 `/api/auth/oidc/status`、`/api/auth/oidc/start`、`/api/auth/oidc/poll`、`/api/auth/oidc/accounts`、`/sso-done`、`/sso-switch`、`/api/auth/bridge-code`、`/api/auth/bridge-verify`、`/sso-bridge`、`/api/auth/machine-grant`、`/api/auth/grant-in`、`/api/auth/session-ticket`、`/api/auth/session-in`、`/api/identity/export`、`/api/identity/replica`、`/api/identity/dev-flags`、`/api/identity/sso-absorb` 时，系统应回 404 `not_found`。 | `routes.csv` 退役清单；决策 2.a；`G-03`、`B-004`、`B-005`、`B-006` | 集成测试——逐条对上述旧路径发 GET/POST 均回 404 |
| PA-04 不按来源地址放行 | 当任意请求携带回环来源地址或伪造 `X-Forwarded-For` / `X-Real-IP` / `X-Nexus-User` / `X-Nexus-Role` 而无有效 `nexus_session` cookie 时，所有 `user` 与 `admin` 级路由（含 `GET /api/auth/check`）均应回 401 `auth_required`。 | `B-013`；任务书 §11 条款 8；`core/auth.py:175-178` 教训 | 集成测试——携带伪造 `X-Nexus-User: admin`、`X-Nexus-Role: admin` 与回环转发头调 `/api/auth/check` 与 `/api/v1/identity/sso-absorb` 均回 401 |

### 反向代理 `auth_request` 验票（`R176`）

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| PA-05 未登录回 401 | 当 `GET /api/auth/check` 未带会话 cookie、令牌无效、会话已过期或对应账号已停用时，系统应回 401 `auth_required`，响应头带 `Cache-Control: no-store`，且不得带 `X-Nexus-User` 与 `X-Nexus-Role` 响应头。 | `R176`（`prod/app.py:723-745`）；`I-23`、`I-29`；`tools/ops/nginx/app-segment.template:6,20` | 集成测试——匿名、过期会话、停用账号三种场景均回 401，`x-nexus-user` 与 `x-nexus-role` 头均为 `undefined`，`cache-control` 含 `no-store` |
| PA-06 无 app 参数的会话探活 | 当已登录用户调 `GET /api/auth/check` 且不带 `app` 查询参数时，系统应回 200，`X-Nexus-User` 为当前用户的 `username`，`X-Nexus-Role` 为空串，`Cache-Control: no-store`，响应体为 `{ user, role: "" }`。 | `R176`（`prod/app.py:734`）；旧测试 `test_session_alive.py` | 集成测试——普通用户与管理员不带 `app` 均回 200，响应头与响应体逐项断言 |
| PA-07 按工程可见性判定放行与 403 | 当已登录用户调 `GET /api/auth/check?app=<slug>` 时，系统应仅通过工程模块的公开可见性判定（`projects.canSee`，`G-32`）核验该用户是否可见该工程。可见时回 200；**不可见或工程短名不存在时一律回 403 `auth_forbidden`**（两者错误码与文案完全相同，防止枚举短名，且满足 nginx `auth_request` 仅识别 2xx/401/403 的协议要求），不得带 `X-Nexus-User` 与 `X-Nexus-Role` 头。 | `R176`；`G-32`、`P-11`；nginx `ngx_http_auth_request_module` 协议约束 | 集成测试——甲可见工程 A、不可见工程 B：查 A 回 200；查 B 与查不存在的短名均回 403 `auth_forbidden`，去掉 `requestId` 后响应体逐字相等且无身份响应头 |
| PA-08 生效角色与只降不升预览 | 当 `GET /api/auth/check?app=<slug>` 判定放行时，若当前用户 `isAdmin` 为真则生效角色为 `admin`，否则为 `user`。当请求携带 `nx_as_user=1` cookie 时，**仅当原生效角色为 `admin` 时降为 `user`**；原角色为 `user` 时忽略该 cookie，绝不升权。响应头 `X-Nexus-User` 写当前 `username`，`X-Nexus-Role` 写最终生效角色，并附 `Cache-Control: no-store`。 | `R176`（`prod/app.py:735-745`，0.57.88 只降不升角色预览）；`I-27`（显式 `isAdmin` 位） | 单元测试（角色推导纯函数表驱动）+ 集成测试——管理员默认回 `admin`、带 `nx_as_user=1` 回 `user`；普通用户带或未带该 cookie 均回 `user` |
| PA-09 续期同步生效 | 当 `GET /api/auth/check` 验证的会话剩余有效期不足 15 天时，系统应按 `I-22` 自动顺延 30 天并回传 `Set-Cookie`，不破坏用户长时间在托管应用内工作的会话连续性。 | `I-22`；`apps/api/src/http/identity-verifier.ts:23` | 集成测试（注入时钟）——第 16 天调 `/api/auth/check` 回 200 且带续期 `Set-Cookie` |

### OIDC Authorization Code + PKCE（`R178`、`R183`、`R184`、`R169`）

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| PA-10 启用状态探测 | 当任何人调 `GET /api/v1/auth/oidc/status` 时，系统应回 200 `OidcStatus`：`enabled` 仅在必填 OIDC 环境变量（`OIDC_ISSUER`、`OIDC_CLIENT_ID`、`OIDC_CLIENT_SECRET` 与有效回调基址）齐全时为真；响应绝不包含 `clientSecret`、内部中继地址或私钥。 | `R178`（`prod/app.py:811-814`、`oidc.py:54-78`） | 集成测试——未配时 `enabled: false`；配齐时 `enabled: true`；契约测试扫描不含 `secret`/`token`/`key` 字段 |
| PA-11 启动配置校验 | 当只配置了部分 OIDC 变量（例如给了 `OIDC_CLIENT_ID` 却漏了 `OIDC_CLIENT_SECRET` 或 `OIDC_ISSUER` 格式非法、或 `OIDC_ISSUER` 非 `http`/`https`）时，系统应在启动阶段即失败退出并指出缺失或非法的配置项，不带残缺配置上线。 | `I-38` 同款启动校验原则（`apps/api/src/config.ts`） | 单元测试——表驱动全缺（合法，禁用）、全齐（合法，启用）、半残或非法 URL（抛错） |
| PA-12 发起授权与 PKCE S256 | 当调用 `GET /api/v1/auth/oidc/signin` 且 OIDC 已启用时，系统应生成至少 24 字节随机 `state` 与 48 字节随机 `code_verifier`，按 RFC 7636 计算 `S256` `code_challenge`，将 `sha256(state)`、`code_verifier`、安全化后的 `next` 与 600 秒过期时刻写入数据库表 `identity_oidc_states`，然后回 302 跳转至真 `OIDC_ISSUER` 的 `authorization_endpoint`（绝不走 `OIDC_RELAY_BASE`），查询串带 `client_id`、`redirect_uri`、`response_type=code`、`scope`、`state`、`code_challenge`、`code_challenge_method=S256`；仅当 `prompt` 为 `login` 或 `select_account` 时透传 `prompt`。OIDC 未启用时回 404 `oidc_not_configured`。 | `R183`（`prod/app.py:970-978`、`oidc.py:129-145,181-229`）；`workers.md` 淘汰内存 `_STATES` | 单元测试（PKCE S256 计算与端点解析）+ 集成测试——校验 302 `Location` 全部参数、确认数据库存在 `state_hash`（不含明文 `state`）、确认配了 `OIDC_RELAY_BASE` 时 `Location` 仍指向真 `OIDC_ISSUER` |
| PA-13 回跳地址防开放重定向 | 当 `signin` 收到 `next` 查询参数时，系统应只接受同站相对路径：必须以单个 `/` 开头，不得以 `//` 开头，不得含反斜杠 `\` 或控制字符，且不得指向 `/login` 或 `/signin-oidc` 自身；不合规则一律回落到默认落点（生产面 `/apps`，其余 `/`）。 | `oidc.py:212-215`（台账 BUG-2026-10-29-63 `\` 归一化绕过）；`apps/web/src/lib/auth-gate.ts` | 单元测试——表驱动 `https://evil.example`、`//evil.example`、`/\evil.example`、`/%2f/evil.example`、含 `\r\n`、`/login` 均回落默认落点；`/apps`、`/my-feedback?projectId=1` 保留 |
| PA-14 状态票有界驱逐与防灌水 | 当写入新的 `identity_oidc_states` 记录时，系统应先清理已过期行；若未过期行仍超过上限（缺省 1000 条），仅按 `expires_at` 升序驱逐超出上限的最旧若干条，**绝不得全表清空**，避免匿名高频调用把正在登录的正常用户集体踢出。 | `oidc.py:196-209`（台账 BUG-2026-10-31-7 与 BUG-2026-11-18-177 教训） | 集成测试（调参上限设为 5）——写入 5 条正常 state 后再灌入第 6 条：最新 5 条存活、仅最旧 1 条被逐出，不会全清 |
| PA-15 回调单次消费与防重放 | 当 `GET /api/v1/auth/oidc/callback`（或兼容入口 `/signin-oidc`）收到回调时，系统应在单条原子数据库语句（`DELETE ... WHERE state_hash = $1 AND expires_at > $2 RETURNING ...`）中核销状态票。状态票不存在、已过期或已使用过时，不得发起换票请求，记录 `identity.oidc.login.failed` 事件并 302 跳转 `/login?oidc_error=invalid_state`。 | `R184`（`prod/app.py:981-1000`、`oidc.py:280-285`）；`workers.md` 多进程/重启安全 | 集成测试——同一 `state` 连续或并发回调两次：至多一次换票成功，第二次必回 `oidc_error=invalid_state` 且不调用 IdP 客户端；过 601 秒后回调同理 |
| PA-16 异步换票、发现缓存与 WAF 兼容 | 当回调换取令牌并拉取 `userinfo` 时，系统应全程走异步非阻塞 HTTP 调用（单次超时 15 秒，不读取系统 HTTP 代理环境变量以防内网回环被劫持，带浏览器形态 `User-Agent` 避免前置 WAF 拦截默认客户端 UA），并在配置了 `OIDC_RELAY_BASE` 时仅将 `token` 与 `userinfo` 走中继基址；发现文档（`/.well-known/openid-configuration`）异步探测并缓存 1 小时，探测失败自动回落显式配置的端点或标准 OpenIddict 路径（`/connect/{authorize,token,userinfo,logout}`）。 | `AGENTS.md` 铁律 10；`oidc.py:86-145,156-168`（WAF 实弹与发现缓存）；`B-049`（不读系统代理） | 单元测试（端点解析、发现缓存与回落、UA 断言）+ `pnpm gate:l0` 请求路径零阻塞检查通过 |
| PA-17 回调错误不外泄原文 | 当 IdP 返回 `error` 参数、换票失败、拉取 `userinfo` 失败、响应缺少 `sub` 时，系统应将底层原因连同请求号写入服务端日志，发 `identity.oidc.login.failed` 事件，并以 302 跳转 `/login?oidc_error=<固定错误码>`（仅限 `provider_denied`、`invalid_state`、`token_exchange_failed`、`userinfo_failed`、`account_disabled`、`not_configured` 封闭枚举），**不得将上游原始报错或堆栈拼进跳转 URL**。 | `R184`（`prod/app.py:983,997-1000`）；`DM-06` 同款不外泄原文原则 | 集成测试——让 IdP 客户端桩抛出含内部主机名和密钥的错误：302 `Location` 仅含封闭错误码、不含任何桩报错原文，日志带 `requestId` 记有原文 |
| PA-18 身份解析、防撞建号与反接管护栏 | 当回调拿到 `(issuer, sub)` 后，系统应在同一数据库事务内按以下顺序解析目标本地账号：<br>1. 若 `identity_oidc_links` 已有 `(issuer, sub)`，直接命中该 `user_id`（即使 IdP 侧改了用户名，也不改本地 `username`、不触发重绑）；<br>2. 否则，从 `preferred_username`（回落 `name` 或 `sso_<sub前8位>`）按 `I-34` 规则清洗出候选用户名；<br>3. 若候选用户名未被任何 `identity_users` 占用（不分大小写），新建 `identity_users` 行（`password_hash = null`、`is_admin = false`、`disabled_at = null`）并写入 `identity_oidc_links`；<br>4. 若候选用户名已被已有本地账号占用：**默认绝不自动并入已有账号**，而是按 `-2`、`-3`… 追加数字后缀创建独立 JIT 账号，后续由管理员显式执行并号（`PA-21`）；仅当显式开启可选配置 `OIDC_AUTO_CLAIM_NON_ADMIN=true` 且被占用的本地行满足「`is_admin = false` 且该 `issuer` 下尚无 OIDC 绑定」时，才允许自动认领并写 `identity.oidc.auto-claimed` 事件——**管理员账号（`is_admin = true`）在任何配置下均严禁自动认领**。 | `R184`（`oidc.py:313-375,453-475` 0.53.7 反接管红线与 0.58.04 管理员护栏）；`I-34` | 集成测试——覆盖全部四分支：再次登录稳定命中原 `user_id`；首登无撞名建 JIT 且 `password_hash` 为空；撞名本地普通号默认建 `-2`；开启 `OIDC_AUTO_CLAIM_NON_ADMIN=true` 后普通号可认领但管理员号仍建 `-2` 绝不接管 |
| PA-19 停用拦截与种会话 | 当解析出的本地账号已停用（`disabled_at` 非空）时，系统应拒绝签发会话、写 `identity.oidc.login.failed`（`reason: "account_disabled"`）并 302 跳转 `/login?oidc_error=account_disabled`；启用账号则创建 `auth_method = 'oidc'` 的会话行、下发与 `I-19`/`I-20` 同属性的 `nexus_session` cookie、更新 `identity_oidc_links.last_login_at`、发 `identity.oidc.login.succeeded` 事件并 302 跳转 `next`。 | `I-19`、`I-20`、`I-28`、`I-29`；`oidc.py:448-449` | 集成测试——停用后的 OIDC 账号再次回调得 `oidc_error=account_disabled` 且会话数不变；启用账号回调得 302 + `Set-Cookie`（含 `HttpOnly; SameSite=Lax; Path=/`）且会话表 `auth_method='oidc'` |
| PA-20 登出分义与 IdP 注销 | 当已登录用户调 `POST /api/v1/auth/oidc/logout` 时，系统应在删除当前会话行并清除 `nexus_session` cookie、发 `identity.logout` 事件后：若该会话的 `auth_method` 为 `oidc` 且 OIDC 已启用，返回 `{ ok: true, endSessionUrl: "<真 OIDC_ISSUER 的 end_session_endpoint>" }`（绝不走中继地址）；否则返回 `{ ok: true, endSessionUrl: null }`。既有 `POST /api/v1/auth/logout` 保持原行为与响应 `{ ok: true }` 不变。 | `R169`（`prod/app.py:494-512`、`oidc.py:130-154` 0.57.36 裸注销与真 issuer 约束）；`I-24` | 集成测试——口令会话调接口 `endSessionUrl` 为 `null`；OIDC 会话调接口 `endSessionUrl` 为真 `issuer` 注销地址，且复制走的旧 cookie 随即 401 |

### 安全并号（`R141` `sso-absorb`）

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| PA-21 管理员显式并号 | 当管理员调 `POST /api/v1/identity/sso-absorb` 提交 `{ sourceUserId, targetUserId }` 时，系统应在**单一数据库事务**内校验并执行：<br>1. 源与目标不能相同（否则 400 `invalid_request`），源不能是操作者自己（否则 409 `identity_self_change`）；<br>2. 源与目标必须存在（否则 404 `not_found`）；<br>3. 源账号必须是无本地口令（`password_hash IS NULL`）、非管理员（`is_admin = false`）且至少有一条 `identity_oidc_links` 的纯 OIDC JIT 账号（否则 409 `oidc_absorb_source_invalid`）；<br>4. 目标账号在源账号绑定的同一 `issuer` 下不得已绑定其他 OIDC `subject`（否则 409 `oidc_target_already_linked`）；<br>5. 原子执行：将源账号的 `identity_oidc_links` 迁到目标账号；将源账号所在的用户组成员关系并入目标账号（`ON CONFLICT DO NOTHING`）；吊销源账号全部会话与访问令牌；删除源账号记录（若源账号创建过工程，库外键 `ON DELETE RESTRICT` 拒绝并翻成 409 `identity_user_has_projects`，整事务回滚）；目标账号原有口令散列、管理员位、用户组与会话原封不动；<br>6. 同事务发 `identity.oidc.absorbed` 审计事件，回 200 `{ ok: true, targetUserId, movedGroupsCount }`。 | `R141`（`identity/registry.py:544-555`、`oidc.py:478-548`）；`G-21`、`G-22`、`B-011` | 集成测试——正常并号后源号消失、目标号同时可用原口令与原 OIDC `sub` 登录、两组并集完整、源旧会话 401；逐一验证源带口令/源是管理员/目标已绑它 `sub`/源建过工程/事务中断回滚五类护栏 |
| PA-22 OIDC 绑定清单 | 当管理员调 `GET /api/v1/identity/oidc-links` 时，系统应返回全部外部身份绑定（含 `hasPassword` 与 `isAdmin` 布尔标识，绝不返回口令散列、盐或令牌），便于人员管理页标识哪些纯 JIT 账号可执行并号。非管理员调回 403 `auth_forbidden`。 | `R141` 页面操作入口（`prod.html:1397`）；`B-002`、`G-05` | 集成测试——管理员可见全部绑定且响应不含 `passwordHash`/`salt`/`secret`；非管理员回 403 |

### 口令散列不跨机（`B-004`）与权限域隔离

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| PA-23 口令散列驻留唯一权威（`B-004`） | 平台不应提供任何导出或同步口令散列、盐、口令版本号的接口或后台任务；OIDC 回调与并号过程中，任何 HTTP 响应、EventLog 事件、服务端日志均不得出现 `passwordHash`、`salt`、`clientSecret`、`codeVerifier`、`access_token`、`id_token` 原文。 | `B-004`（`identity/pull.py:163-197`、`R138` 退役）；`B-002`、`I-40`、`I-45` | 契约测试——全量扫描新增路由的请求/响应 Schema 无凭据字段；集成测试——登录/回调/并号全程序列化检查响应、事件表与日志均不含散列、`clientSecret`、`codeVerifier` 与上游 `access_token` |
| PA-24 开发/生产权限域隔离 | 系统应支持环境变量 `NEXUS_FACE_MODE`（`all` \| `dev` \| `prod`，缺省 `all`）。当部署为生产面（`NEXUS_FACE_MODE=prod`）时：<br>1. 后端组合根**不得挂载**开发面专属 HTTP 路由（`sessions`、`queue`、`project-docs`、`servers`、`deploy`、`inspection`、`projects` 写路由、`feedback` 接受进队列路由及 `/git/*`）且不启动开发面后台循环，对这些路径的请求一律由访问闸回 404 `not_found`（`servers`/`deploy` 的内部只读门面可继续在组合根内供生产面模块只读使用）；<br>2. 生产面实例使用独立数据库与独立会话表，不与开发面共享数据库、会话 cookie 或权限位；<br>3. 生产面上的管理员账号仅对本实例生产管理路由生效，不会借同一 cookie 越权进入独立部署的开发面。 | 任务书 §11 条款 8（「开发组管开发，生产组管使用；生产权限不上开发面；两面独立部署、独立库」）；`R162`、`R176` | 集成测试——以 `faceMode: "prod"` 装配应用：`/api/auth/check`、`/api/v1/auth/oidc/*`、`/api/v1/feedback` 可达，`/api/v1/sessions`、`/api/v1/servers`、`/api/v1/deploy/bindings`、`POST /api/v1/projects`、`POST /api/v1/feedback/{id}/accept`、`/git/demo.git/info/refs` 均回 404；以两份独立库装配 `dev` 与 `prod` 实例：各自会话 cookie 互不互通 |

### 审计事件

所有事件走 `EventLog.emit`，`source` 为 `identity`，写库与发事件同事务，请求内触发的带 `traceId`（等于 `x-request-id`），事件名符合 `packages/contracts/src/events.ts` 规则：

| 事件名 | 触发时机 | `subject` | `payload` 严格键集 |
|---|---|---|---|
| `identity.oidc.login.succeeded` | OIDC 回调成功种会话 | 用户名 | `userId`、`issuer`、`ip`、`provisioned`（布尔，是否首登建号） |
| `identity.oidc.login.failed` | OIDC 回调失败（含 state 无效、换票失败、账号停用） | 已知用户名或 `"unknown"` | `ip`、`reason`（封闭枚举：`invalid_state` \| `provider_denied` \| `token_exchange_failed` \| `userinfo_failed` \| `account_disabled`） |
| `identity.oidc.auto-claimed` | 显式开启 `OIDC_AUTO_CLAIM_NON_ADMIN` 时首登自动认领非管理员本地账号 | 用户名 | `userId`、`issuer`、`ip` |
| `identity.oidc.absorbed` | 管理员并号成功 | 目标用户名 | `sourceUserId`、`sourceUsername`、`targetUserId`、`issuer`、`actorId`、`movedGroupsCount` |

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| PA-25 四类 OIDC 审计事件 | 系统应在上表时机于同一事务中发出四类事件，payload 严格校验键集、多键即抛，绝不含 `code`、`codeVerifier`、`clientSecret`、`access_token`、`passwordHash`。 | [ADR 0002](../adr/0002-模块解剖与契约管线.md) 决定 6；`I-39`、`I-40`、`I-41`、`B-011` | 单元测试（事件名过 `eventName` 校验、payload 严格 schema）+ 集成测试（每场景断言事件行与 `traceId`，仓储抛错时事件随事务回滚） |

### 页面与端到端

| 编号 | 要求 | 来源 | 验收 |
|---|---|---|---|
| PA-26 登录页企业登录入口 | `/login` 页在挂载时调 `GET /api/v1/auth/oidc/status`：当 `enabled` 为真时，在口令表单下方展示次级按钮「使用 `<providerName>` 登录」（跳转 `/api/v1/auth/oidc/signin?next=<安全回跳>`）；`enabled` 为假时不渲染该按钮。当 URL 带 `oidc_error` 查询参数时，以 `Notice`（`tone="error"`）常显对应的中文提示（无原生弹窗），并在重新提交登录时清掉提示。 | `R185`（`server/web/login.html:91-94`）；[ADR 0004](../adr/0004-视觉语言.md)；任务书 §11 条款 2 | 端到端——启用 OIDC 时按钮可见且点击发起授权跳转；带 `oidc_error=account_disabled` 打开 `/login` 常显停用提示；未启用时按钮不出现 |
| PA-27 人员页并号操作与退出分义 | 管理员在 `/people` 页能看到每个账号的 OIDC 绑定标识，对纯 OIDC JIT 账号提供「并入已有账号」操作（选择目标本地账号 + 两步确认，调用 `POST /api/v1/identity/sso-absorb`，错误常显于对话框/卡片内）。侧栏账号菜单「退出登录」改为调用 `POST /api/v1/auth/oidc/logout`：若返回非空 `endSessionUrl` 则浏览器整页跳转至该注销地址，否则回到 `/login`。 | `R141`（`prod.html:1397`）；`R169`（`prod.html:708`）；[ADR 0004](../adr/0004-视觉语言.md) | 端到端——管理员在真浏览器中将 OIDC JIT 账号并入本地账号并验收列表刷新与登录连续性；OIDC 会话点退出跳转到注销目标 |

## 旧系统的做法与教训

读的是旧仓 `server/nexus_server/prod/oidc.py`、`prod/app.py`、`identity/registry.py`、`identity/pull.py`、`tools/ops/nginx/app-segment.template`。

- **内存态易失与全清 DoS**：旧 `oidc.py:42,196-209` 将 `_STATES` 放在进程内存，重启即失；早期 `len(_STATES) > 500` 直接 `clear()` 导致单请求踢掉全部在途登录（BUG-2026-10-31-7）。新版落库 `identity_oidc_states` 并做有界驱逐与原子 `DELETE ... RETURNING`。（→ PA-12、PA-14、PA-15）
- **中继仅罩后端通道**：旧 `oidc.py:129-145` 实弹证明 `authorize` 与 `end_session` 必须由浏览器直连真 IdP 域名，否则 IdP 域 cookie 无法送达导致注销假成功（BUG-2026-11-09-120）。（→ PA-12、PA-20）
- **前置 WAF 拦截默认客户端 UA**：旧 `oidc.py:86-90` 实弹遇 IdP 前置 WAF 拦截默认脚本 UA 返回 403 HTML，后端换票与 `userinfo` 需带浏览器形态 `User-Agent`。（→ PA-16）
- **反斜杠开放重定向**：旧 `oidc.py:212-215` 曾仅拒 `//` 而漏掉 `/\evil`，被浏览器归一化为协议相对跳转（BUG-2026-10-29-63）。（→ PA-13）
- **凭据跨机同步与并号防接管**：旧 `identity/pull.py:163-197` 每 5 分钟同步全员口令散列与盐（`B-004`）；旧 `oidc.py:316-369` 多次加固「永不让 OIDC 自动接管管理员账号」与「双门并存」的并号护栏。（→ PA-18、PA-21、PA-23）
- **回环免鉴权漏洞**：旧 `core/auth.py:175-178` 对回环来源免鉴权（`B-013`），新版全线取消。（→ PA-04）

## 明确不做的

- 不做桌面壳 OIDC 轮询桥与换号中继页（`R179–R182`）。
- 不做跨机身份拉平、整表导出、超管认领与续登桥接（`R134`、`R138`、`R139`、`R166–R167`、`R172–R175`）。
- 不在内核中硬编码特定企业的 `department`/`emp_no` claim 词表或 `identity:<部门名>` 动态组展开（属第一条客户线定制逻辑，可在定制包扩展）。
- 不在 `GET /api/auth/check` 引入独立于 `projects.canSee` 的第二套工程权限字段（遵守 `G-32`、`B-040` 单一事实源）。
