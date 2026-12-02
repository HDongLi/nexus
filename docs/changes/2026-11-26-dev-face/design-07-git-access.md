# 设计：工程的克隆与推送——访问令牌与 Git 端点

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-02 |
| 状态 | 待编排者审（T-0073）。编排者 2026-12-02 的七项裁决（模块归属、停用吊销令牌、重置口令吊销令牌、页面入口、直推与沙盒合入互不协调、推送事件带引用清单、经 `git http-backend`）已照写进各节 |
| 跟着 | [proposal.md](proposal.md)、[规格：工程的克隆与推送](../../spec/git-access.md)（36 条，GA-01 到 GA-36，2026-12-02 定稿）、[设计 01](design-01-login.md)（访问闸与来源校验）、[设计 02](design-02-projects.md)、[设计 04](design-04-ai-sessions.md)（沙盒合入 A-50、A-55）、[设计 06a](design-06a-servers.md)、[ADR 0002](../../adr/0002-模块解剖与契约管线.md)、[ADR 0004](../../adr/0004-视觉语言.md)、[ADR 0006](../../adr/0006-模块之间的三种关系.md)、[ADR 0007](../../adr/0007-新建工程的耗时与预算例外.md) |

行为以规格为准。这一片不新建模块：**访问令牌归身份模块**（凭据都在它那里），**Git 端点归工程模块**（仓库和可见性是它的）。规格没写到、实现要拿主意的地方，本文定下并说为什么。文里所有地址都是占位符。

## 模块边界

- **身份模块加一样凭据：访问令牌。** 新表 `identity_access_tokens`、三条路由、两个事件、四个用例（建、列、吊销、认证）。它只多认一个入参：`Authorization` 头里交上来的**原文**，换回「这个人、他的组、是哪个令牌」。应用层的 Git 闸调它（见「访问闸怎么改」），`/api/v1/` 下的路由照旧不认 `Authorization` 头（I-21）。模块卡要改两句：职责里「不管：给脚本用的接口令牌」删掉；「不做什么」里「不验 `Authorization` 头」改成「只在 Git 端点上验访问令牌（应用层的 Git 闸调本模块的用例），`/api/v1/` 下的路由照旧不认」。
- **工程模块加一组端点：`/git/<短名>.git` 下的四条。** 短名换工程、可见性、起 `git http-backend`、流式、两个上限、推送事件都在这里。它对身份模块仍然一无所知：调用者和令牌编号由应用层放进请求上下文（同 G-34 的接法）。模块对象上多一样 `git`（Git 端点自己的一套：处理函数、关停），不进 `ProjectsService`。
- **两个模块之间零 import。** 令牌的两个事件 `source` 是 `identity`，推送事件 `source` 是 `projects`。
- **对事件日志：** 令牌的两个事件和写入同一个事务（GA-23）。推送事件在传输收场之后发——那一步没有写入，不进事务；写不进去只记日志（GA-21）。
- **对会话、发布模块：零关系。** 直推默认分支和沙盒合入怎么相处见「直推默认分支撞上沙盒合入」一节；这一片不加协调。

## 形状

```
浏览器 ──会话 cookie──▶ /api/v1/access-tokens ──▶ 访问闸（只认 cookie）──▶ identity 模块 ──▶ identity_access_tokens + 事件
Git 客户端 ──Authorization: 访问令牌──▶ /git/<短名>.git/… ──▶ Git 闸（只认令牌，不过来源校验）──▶ projects 模块的 Git 端点
                                               │                                       ├─▶ 短名换工程、可见性（只读库）
                                               └─▶ identity.service.authenticateAccessToken   ├─▶ git http-backend（子进程）──▶ 裸仓库
                                                   （原文换人和组，顺手记上次使用的时间）     └─▶ 事件日志（projects.git.pushed，推送收场后）
平台关停：Git 端点收在途的子进程（至多等 2 秒）→ 发布 → 服务器 → 队列 → 会话 → 关库
```

| 住在哪 | 放什么 |
|---|---|
| `modules/identity` | 令牌表、三条路由的声明与绑定、四个用例、两个事件、名字规则、原文的生成 |
| `modules/projects` | Git 端点：请求形状的匹配、CGI 环境变量、起进程的执行器、流式与两个上限、收进程、推送事件、关停 |
| `apps/api` | Git 闸（解析 `Authorization`、调身份模块、放进上下文）、把 `/git/*` 挂上、配置两项、测试缝、关停顺序加一句 |
| `packages/http-kit` | 请求上下文多一个变量 `accessTokenId` |
| `apps/web`、`packages/api-client`、`packages/contracts` | 访问令牌页、账号菜单一项、工程页的克隆地址、开发代理加 `/git`、端到端。契约产物重生成；三个事件名都是三段，`eventName` 现有规则放行 |
| `infra/nginx` | 边缘模板的 `/git/` 一段 |

## 契约

### 访问令牌的三条路由（规格 GA-25 的表）

声明在 `modules/identity/access-token-routes.ts`，只依赖 `@nexus/http-kit`、`zod` 和 `names.ts`；归在 `identity` 标签下。

| 方法与路径 | operationId | 访问级别 | 请求 | 成功 |
|---|---|---|---|---|
| `GET /api/v1/access-tokens` | `listAccessTokens` | user | 无 | 200 `{ accessTokens: AccessToken[] }`，只有调用者自己的，新的在前 |
| `POST /api/v1/access-tokens` | `createAccessToken` | user | `{ name }` | 201 `{ accessToken: AccessToken, secret }`。`secret` 是原文，只在这里出现一次 |
| `DELETE /api/v1/access-tokens/{tokenId}` | `revokeAccessToken` | user | 路径参数 `tokenId`（编号的形状） | 200 `{ ok: true }` |

- **`AccessToken` 恰好四个键**，都是严格对象：`id`（编号）、`name`、`createdAt`、`lastUsedAt`（从没用过是 `null`）；时间是带时区的 ISO 8601（`z.iso.datetime()`，同工程路由）。
- **请求体是严格对象**：`{ name }`，多一个键（比如 `userId`）400（GA-26）。名字的规则同组名（G-25）：去掉首尾空白后 1 到 64 个码点、不含控制字符；不要求唯一；存去掉首尾空白后的值。规则函数在 `names.ts`（`groupNameAccepted` 同一条，另给一句给人看的 `TOKEN_NAME_RULE`）。
- **`secret` 是 I-45 的唯一例外**：它是响应里仅有的一个名字含 `secret` 的字段，只在建令牌的 201 里。清单和吊销的响应里没有名字含 `secret`、`token`、`password`、`hash`、`salt` 的字段（GA-29）。现有的 I-45 契约测试只扫登录会话那四条路由，不受影响；GA-29 的契约测试另写。
- **失败码不新增**：找不到（编号不存在，或不是调用者自己的）是已有的 `not_found`（404），两句话逐字相同；形状不合是 `invalid_request`（400）；没登录是 `auth_required`（401）。状态码声明：清单 200/401/500，建 201/400/401/403/500（403 是来源校验），吊销 200/401/403/404/500。
- **管理员在这里也是普通人**：三条都是 user 级，用例只认调用者自己的编号。没有替别人建、看别人令牌的路由（GA-25）。

### Git 的四条端点（规格 GA-02 的表）

不走 `route()`（没有访问级别可写），不进接口文档（规格：Git 端点不是给页面的）。路径在 `apps/api` 里挂成一条通配的处理函数，由工程模块的 Git 端点自己判形状：**方法、路径、查询串三者都对上才是四条之一**，其余一律 404。

| 地址 | 方法 | 必带的请求头 | 可带的请求头 | 成功 |
|---|---|---|---|---|
| `/git/<短名>.git/info/refs?service=git-upload-pack` | GET | `Authorization` | `Git-Protocol` | 200，`Content-Type: application/x-git-upload-pack-advertisement` |
| `/git/<短名>.git/info/refs?service=git-receive-pack` | GET | `Authorization` | `Git-Protocol` | 200，`Content-Type: application/x-git-receive-pack-advertisement` |
| `/git/<短名>.git/git-upload-pack` | POST | `Authorization`、`Content-Type: application/x-git-upload-pack-request` | `Content-Encoding: gzip`、`Content-Length`、`Git-Protocol` | 200，`Content-Type: application/x-git-upload-pack-result` |
| `/git/<短名>.git/git-receive-pack` | POST | `Authorization`、`Content-Type: application/x-git-receive-pack-request` | `Content-Length`（超过 1 MiB 的推送 Git 客户端用分块传输，就没有它）、`Git-Protocol` | 200，`Content-Type: application/x-git-receive-pack-result` |

- **形状怎么算对上**：短名要合 `SLUG_PATTERN`（不合就是 404，不去查库）；`info/refs` 只收 GET，查询串里**只有一个**参数 `service`，值是两个之一——没有 `service`（哑协议的问法）、别的值、POST 打 `info/refs`、GET 打两条服务地址、`/git/`、`/git/<短名>`、`/git/<短名>.git/别的`（`HEAD`、`objects/`、`refs/` 下）都是 404（GA-02、GA-03）。**这一道必须在平台这一层挡**：2026-12-02 在开发机上试过，`git http-backend` 自己会应哑协议的取文件请求（`/HEAD` 回 `ref: refs/heads/main`），把 `/git/*` 整个交给它就违反 GA-03。
- **成功响应的头**：状态 200，`Content-Type` 照 CGI 头转，另加 `Cache-Control: no-cache`；**不给 `Content-Length`**，正文以分块传输流式回给客户端，http-backend 的标准输出结束，响应就结束。
- **平台不查 `Content-Type`、`Content-Encoding`、`Git-Protocol` 这几个头**，原样翻译给 http-backend（下表「环境变量」），合不合法由 Git 自己拒；平台只查 `Authorization`（Git 闸）和 `Content-Length`（上限快门）。
- **失败响应**都是平台自己的统一形状 `{ error: { code, message, requestId } }`：

  | 状态码 | `code` | 什么时候 | 头 |
  |---|---|---|---|
  | 401 | `auth_required` | 没带凭据；`Authorization` 不是 Basic 也不是 Bearer、Base64 解不开；令牌不存在或已吊销；账号已停用（GA-05 到 GA-07、GA-10） | 带 `WWW-Authenticate: Basic realm="nexus"`（GA-07） |
  | 404 | `not_found` | 形状不是四条之一；短名不合规则；没有这个工程；调用者看不见（GA-02、GA-03、GA-13） | 和别的 404 一样，没有别的头 |
  | 413 | `projects_git_body_too_large` | 请求体超过上限（GA-16）。**这一片新加的码**，在工程模块的 `codes.ts` | `Connection: close`：响应写完这条连接就关 |
  | 500 | `internal_error` | Git 那一侧失败（http-backend 没回 2xx、非零退出、没能起进程），或到了时长上限而响应还没开始（GA-17、GA-20） | 同上 |
  | —（断开） | — | 响应已经在传的时候到了时长上限、客户端断开、超限：以断开收场，没有正文可回 | — |

- 5xx 不另起码：规格的状态表只给了「5xx」一个格子，Git 客户端也只把状态码给人看（`error: RPC failed; HTTP 500`），多一个码换不来任何东西。超时和 Git 失败靠 `message` 和日志分。
- **先查凭据，再查形状和可见性**（GA-13）：Git 闸挂在整段 `/git` 前缀上，没有有效令牌的请求不论路径在不在都是 401；工程在不在，只对拿得出令牌的人看得出来。

### 契约生成怎么接

- 三条令牌路由加进 `routes.ts` 的 `identityContract.routes`；`apps/api/src/contract-sources.ts` 不改（`identityContract` 已经在里面）。`pnpm contracts` 重生成 `packages/api-client/openapi.json` 和 `src/schema.d.ts`，和代码一起提交；`app.test.ts` 里「写进契约包的那份文档和代码里的一致」一条会盯着重生成。
- 生成的文档里三条操作的 `x-auth` 是 user、`security` 是 `cookieSession`（`buildOpenApiDocument` 给所有非 public 的操作自动加）——GA-08 的契约测试就靠这一句：拿访问令牌调这三条管理路由和别的 `/api/v1/` 路由，鉴权方式仍是 cookie。
- 页面用生成的客户端调 `api.GET("/api/v1/access-tokens")` 等，不手写路径（铁律 2）。
- Git 端点不进文档，由集成测试对着上面的表验；`app.test.ts` 里「每个操作都标了访问级别」一条只扫文档，不受影响。

## 访问闸怎么改

现在只有一道闸（`apps/api/src/http/identity-verifier.ts`）：挂在 `/api/v1/*` 上，只读会话 cookie。这一片加第二道，两道并列，各管一段路径、各认各的凭据：

| 路径 | 读什么凭据 | 不读什么 | 谁验 | 来源校验（I-35） |
|---|---|---|---|---|
| `/api/v1/*` | 会话 cookie | `Authorization` 头，照旧（I-21） | `createIdentityVerifier`（不动） | 过 |
| `/git/*`（含 `/git` 本身） | `Authorization` 里的访问令牌 | cookie（GA-06）、会话凭据（A-25，它根本不在令牌表里） | **新增** `createGitTokenVerifier(identity)` | **不过**（I-35 的唯一例外，GA-09） |

**Git 闸怎么做**（`apps/api/src/http/git-token-verifier.ts`，形状照 `identity-verifier.ts`）：

1. 解析 `Authorization`（纯函数 `secretFromAuthorization(header)`，放在 `http/git-authorization.ts`，单元测试表驱动）：`Basic <Base64>` 解开之后**按第一个冒号切**，冒号之后整段是原文，用户名空着、乱填、填账号名都一样（GA-05）；`Bearer <原文>` 取方案后面去掉首尾空白的那一段；别的方案、Base64 解不开、原文是空串，都当没带凭据。
2. 调 `identity.service.authenticateAccessToken(原文)`：回 `undefined` 就回 401 `auth_required`，带 `WWW-Authenticate: Basic realm="nexus"`，一句话「克隆和推送要带访问令牌：账号菜单里建一个，Git 问口令时填它」。所有 401 一个样子，不告诉人手里的令牌曾经有效过（同登录那句的理由）。
3. 放行时放进上下文三样：`user`（`CurrentUser`）、`groupIds`（他所属的组，可见性要用）、`accessTokenId`（推送事件要带的令牌编号；`packages/http-kit` 的 `AppEnv.Variables` 多这一个可选变量）。

- **为什么 Git 端点不过来源校验**（GA-09）：跨站请求伪造靠的是浏览器自动带 cookie；`/git/` 下的请求不认 cookie，别的页面伪造不出一次带令牌的请求——`Authorization` 不是浏览器能跨源自动加的头，加它要先过预检，平台不答预检。所以 `originGuard` 照旧只挂在 `/api/v1/*` 上，`/git/*` 结构上碰不到它：带外域 `Origin`、`Origin: null` 的推送照常受理，同一个 `Origin` 打 `POST /api/v1/projects` 仍是 403 `csrf_origin_mismatch`。
- **访问闸和 JSON 请求体检查也只挂在 `/api/v1/*`**，`/git/*` 不经过它们：没有访问级别可查，正文是 Git 的打包数据不是 JSON。
- **`/git/*` 自己的 404**：闸只管凭据；形状由工程模块的 Git 端点判，不是四条之一就回 404。`/git` 前缀之外的东西照旧落到应用的 `notFound`。
- **令牌只在 Git 端点上是凭据**（GA-08）：`/api/v1/*` 的闸一个字不改，`Authorization: Bearer <访问令牌>` 打我是谁、工程清单、人员清单都和没登录一样，回 401。
- **请求日志不记请求头**（GA-24）：`requestLogger` 照旧只记方法、路径、状态、耗时；Git 请求多出来的日志行（失败原因、标准错误的尾巴）只带请求号、短名和步骤。令牌的原文和散列从头到尾不进日志、不进事件；`Authorization` 头不整条记，也不拆开记。

## 表

迁移一条：`0014_access_tokens.sql`（现有迁移到 `0013`），由 `drizzle-kit generate` 从 `modules/identity/schema.ts` 生成，连同快照和日志。集成测试里真跑过表才算数（`migrate:check` 只重放 SQL）。

| 表 | 列 | 键与约束 |
|---|---|---|
| `identity_access_tokens` | `id`、`user_id`、`name`、`token_hash`、`created_at`、`last_used_at`（可空） | 主键 `id`。`token_hash` 唯一（同会话表：SHA-256 的六十四位十六进制，原文不落库，GA-28）。`user_id` 引用 `identity_users.id`，**`ON DELETE CASCADE`**：删号时令牌随账号没，不靠应用层一个个去吊销（GA-11，同 G-22 对会话的做法）。索引 `(user_id, created_at)`：清单按人读、新的在前 |

```sql
CREATE TABLE identity_access_tokens (
  id uuid PRIMARY KEY, user_id uuid NOT NULL, name text NOT NULL, token_hash text NOT NULL UNIQUE,
  created_at timestamp with time zone NOT NULL, last_used_at timestamp with time zone);
ALTER TABLE identity_access_tokens ADD CONSTRAINT identity_access_tokens_user_id_identity_users_id_fk
  FOREIGN KEY (user_id) REFERENCES identity_users (id) ON DELETE cascade;
CREATE INDEX identity_access_tokens_user_id_created_at_idx ON identity_access_tokens (user_id, created_at);
```

- **吊销就是删行，不留标记**（同会话：退出时删行）。「这个令牌什么时候被吊销的」在事件 `identity.token.revoked` 里，不在表里。
- **没有 `updated_at`、没有有效期、没有作用域列**：规格明确不做有效期、只读令牌、按工程授权（规格「明确不做的」）。
- **上次使用的时间每次认证都写**（GA-32）：一次 Git 操作是四个请求，就写四次；Git 请求远比页面的轮询稀，不值得为它加节流。
- 仓储放在新文件 `modules/identity/repo-access-tokens.ts`（`repo.ts` 已 377 行；`modules/deploy` 的 `repo-releases.ts` 是先例），接口 `AccessTokenRepo` 挂进 `IdentityRepo.accessTokens`：`insert`、`listForUser`、`findByHash`（联账号表，账号停用的不算找到）、`touch`、`deleteOwn`（`WHERE id = $1 AND user_id = $2`，回删掉的那一行或没有）、`deleteAllForUser`（回删掉的行，发事件用）。

## 访问令牌的用例

住在 `modules/identity/access-tokens.ts`，门面 `IdentityService` 加四个方法。

| 用例（`service.`） | 做什么 |
|---|---|
| `createAccessToken({ userId, name, traceId })` | 原文 = 固定前缀 `nexus_` 加 32 个随机字节的 base64url（43 个字符），共 49 个字符——熵同 I-18 的会话令牌；前缀是为了让人和密钥扫描器一眼认出「这是平台的访问令牌」。库里只存 `hashToken(原文)`（会话令牌同一个函数）。插行和发 `identity.token.created` 一个事务；回 `{ accessToken, secret }` |
| `listAccessTokens(userId)` | 只读库；`ORDER BY created_at DESC, id DESC` |
| `revokeAccessToken({ userId, tokenId, traceId })` | `deleteOwn`：删到行就发 `identity.token.revoked`（一个事务），回 `ok`；没删到（不存在、不是自己的）回 `not_found`，别人的令牌不动。删掉的行不再存在，下一次 Git 请求就 401（GA-10、GA-31） |
| `authenticateAccessToken(secret)` | Git 闸用：`findByHash`；找到就 `touch`（上次使用的时间记成此刻，随后的传输成不成功都算用过，GA-32），取他所属的组，回 `{ user, groupIds, tokenId }`；找不到回 `undefined`。不写事件 |

**凭据被收回的三个入口**（编排者裁决 2、3；规格「未确定」里那两条按这个定，规格要出勘误）：

| 入口 | 会话 | 访问令牌 |
|---|---|---|
| 本人改密（I-30） | 吊销其它会话，当前会话换令牌 | **不动**。令牌不是会话，本人改密不是为了赶走自己的 Git 客户端；真觉得令牌泄了，正路是吊销那个令牌 |
| 管理员重置口令（G-14） | 删光这个账号的会话 | **删光这个账号的令牌**，同一个事务，每个令牌一条 `identity.token.revoked`（`actorId` 是管理员）。重置口令是「这个账号的凭据作废」，令牌也是它的凭据 |
| 停用（G-15、I-29） | 删光会话，再启用也不恢复 | **删光令牌，再启用也不恢复**。停用是收回一切凭据的事；想用就重新建（规格原先默认按 G-17「恢复」，按裁决改成按 I-29「不恢复」） |

- `admin-accounts.ts` 的 `setAccountDisabled`（停用那支）和 `resetAccountPassword` 各加一句删令牌；`accounts.ts` 的 `setDisabled`（I-29 的用例，现在只有测试调）同样删令牌，照它对会话的做法不发事件。
- `identity.user.password.reset` 和 `identity.user.disabled` 的 payload 不加键（人员规格的表定了）：吊销了哪些令牌看同一 `traceId` 的 `identity.token.revoked`。
- 删号（G-22）不发令牌事件：行随外键没，没有本模块的代码参与（同 `projects.visibility.changed` 不发的理由）。

## Git 端点：HTTP 与 CGI 之间的翻译

**Git 那一侧交给 Git 自带的 `git http-backend`**（编排者定）。它是一个 CGI 程序：请求头换成环境变量，请求体从它的标准输入进，它的标准输出先是 CGI 头再是正文。平台不解析打包数据、不实现协议；客户端和 Git 自己商量，协议第 2 版也只是把客户端的要求原样交给它（GA-04）。

### 模块里怎么分

| 件 | 住在哪 | 干什么 |
|---|---|---|
| 请求形状 | `git-request.ts`（纯函数） | `matchGitRequest(method, path, searchParams)` 回 `{ kind: "info/refs" \| "service", slug, service }` 或 `undefined` |
| CGI 环境变量 | `cgi.ts`（纯函数） | `cgiEnv({ repoPath, suffix, method, query, headers, accountId })` 拼出下表的变量；`parseCgiHead(bytes)` 把标准输出的开头拆成状态码、类型和余下的字节 |
| 起进程的执行器 | `git-backend.ts` | 接口 `GitBackend` 和真实实现 `createGitBackend(options)`（起 `git http-backend`）；可执行文件、前置参数可以换，测试换成 `node -e <脚本> --` 的桩 |
| 端点本体 | `git-endpoint.ts` | 处理函数：形状 → 可见性 → 上限快门 → 起进程 → 请求体灌进去 → 读 CGI 头 → 流式回 → 收场；在途登记表和关停 |
| 推送请求的开头 | `pkt-line.ts`（纯函数） | 从推送请求的前几行读出目标引用（旧值、新值、引用名） |
| 推送落定情况 | `push-report.ts` | 推送收场后读一次引用清单，比出 `applied`、`rejected`，发事件 |

`GitBackend` 的形状（本模块只认这个，不认 `child_process`；和建仓用的 `GitRunner` 是两样东西——`GitRunner.run` 把输出整份收成字符串，当不得流式）：

```ts
export interface GitBackendProcess {
  readonly pid: number | undefined;
  readonly stdin: WritableStream<Uint8Array>;          // 调用方写，写完要 end
  readonly stdout: ReadableStream<Uint8Array>;         // 先 CGI 头，后正文
  readonly stderr: ReadableStream<Uint8Array>;         // 只进日志，永不回给客户端
  /** 一定落定：退出码；被结束的是 null。 */
  readonly exited: Promise<{ code: number | null; killed: boolean }>;
  /** 结束它和它的整棵进程树；幂等；之后 exited 落定。 */
  kill(): void;
}
export interface GitBackend {
  start(args: readonly string[], options: { env: NodeJS.ProcessEnv }): GitBackendProcess;
}
```

真实实现照 `createGitRunner` 的规矩：异步 `spawn`、`windowsHide: true`、环境经 `buildEnv` 隔离（`GIT_CONFIG_NOSYSTEM=1`、`GIT_CONFIG_GLOBAL` 指向那个空文件、`GIT_TERMINAL_PROMPT=0`——服务器用户的 git 配置里可能写着 `http.receivepack`、`core.hooksPath`，不读），`options.env` 盖在上面。测试缝：`ProjectsOptions.backend`。

### 环境变量

| 变量 | 值 | 为什么 |
|---|---|---|
| `PATH_TRANSLATED` | 裸仓库的路径 `projectRepoPath(root, 编号)` 加后缀 `/info/refs`、`/git-upload-pack` 或 `/git-receive-pack`。**后缀一律正斜杠**；仓库路径本身 Windows 上是反斜杠没关系 | 告诉它仓库在哪。不用文档里常见的 `GIT_PROJECT_ROOT` 加 `PATH_INFO`：2026-12-02 在开发机上试过（Windows、git 2.52），那种写法各种形式都回 500（标准错误说 `aliased`），`PATH_TRANSLATED` 可行。全反斜杠的路径它认不出后缀（`Request not supported`）。持续集成是 Linux，同一条代码两头都跑 |
| `REQUEST_METHOD` | `GET` 或 `POST` | |
| `QUERY_STRING` | 请求的查询串原样 | `info/refs` 靠它拿到 `service` |
| `CONTENT_TYPE`、`CONTENT_LENGTH` | 请求的 `Content-Type`；`Content-Length`，**没有就不给**（分块传输的推送没有它，http-backend 读到标准输入结束为止——两种服务都试过） | 忠实的 CGI 翻译 |
| `HTTP_CONTENT_ENCODING`、`HTTP_GIT_PROTOCOL` | 请求的 `Content-Encoding`、`Git-Protocol`，没有就不给 | 拉取的大请求 Git 客户端会压缩；第 2 版的协商靠后一个 |
| `REMOTE_USER` | 令牌所属账号的编号 | 不是秘密。http-backend 默认只给「已认证」的用户开推送，看的就是这个变量在不在；不设它推送回 403 `Service not enabled: 'receive-pack'`（试过）。另一条路是 `-c http.receivepack=true`，多一处配置来路，不用 |
| `GIT_HTTP_EXPORT_ALL` | `1` | 平台的裸仓库里没有 `git-daemon-export-ok` |
| 其余 | `buildEnv` 的那几个 | 同建仓：行为只取决于平台显式给的东西 |

### 处理函数的次序

```
handle(c)：
  1 形状     matchGitRequest(方法, 路径, 查询串) 不是四条之一 → 404（不到这里就已经过了 Git 闸，GA-13）
  2 可见性   调用者 = requireUser(c) + 上下文里的 groupIds；accessTokenId 缺了就抛（接线错误，同 requireUser 的理由）
             repo.visibleBySlug(短名, deps.canSee(调用者)) 没有 → 404，和上一步同一句「没有这个仓库」
  3 快门     Content-Length 头就超过上限 → 413，一个字节都不读、不起进程（同附件上传 A-40 的快门）
  4 起进程   backend.start(["http-backend"], { env })；约时长上限的定时器（经注入的 timers，真件 unref）
  5 灌请求体 请求体的流一块一块写进 stdin：数着字节；是推送就把开头至多 64 KiB 留一份给第 8 步
             超过上限 → 收场（超限）；请求体读完 → **stdin.end()**
  6 读 CGI 头 从 stdout 读到第一个空行（至多 16 KiB）：Status 没有就是 200；出错时 http-backend 把头块写两遍，只认第一段
             不是 2xx → 收掉进程，日志带标准错误的尾巴和请求号，回 500
  7 流式回   new Response(stdout 余下的流, { status: 200, headers })；客户端断开由请求的 abort 信号识别
  8 收场     exited 落定：清定时器、出登记表；是推送且退出码 0 → 读引用、发 projects.git.pushed
```

第 5 步和第 6 步同时走。开发机上观察到 http-backend 对带打包数据的推送是把请求体收完才开始 receive-pack，所以实际上头在请求体之后才来；代码不假设这个先后。

### 流式与上限

- **请求体**：平台不整份读。请求体的流（`c.req.raw.body`）读到一块就往 http-backend 的标准输入写一块，背压靠 `stdin.write` 返回的 Promise；只在内存里留两样：字节数，和推送请求的开头至多 64 KiB。客户端慢慢发，桩在客户端发完前就已收到第一块（GA-15 的第二个验收）。
- **响应**：http-backend 的标准输出过了 CGI 头之后，读到一块就回给客户端一块（`ReadableStream`，node-server 按背压写连接）。桩写一块、等一会儿、再写一块，客户端在桩结束前已收到第一块（GA-15 的第一个验收）。
- **体积上限在哪一层量**：**在平台这一层，边灌边数**。不靠 `Content-Length`（大推送是分块传输，没有它），也不交给 http-backend（它没有这个功能）。声明就超的在第 3 步一个字节都不读；没有声明的在第 5 步数到超的那一刻收场。到了上限：停止读（取消请求体的流）、结束进程、回 413 `projects_git_body_too_large`（「单次最多 N MiB」）、带 `Connection: close`，剩下的字节不读进内存——node-server 发完响应后自己有一个有界的排空（至多 500 毫秒、64 MiB），然后关连接。
- **时长上限在哪一层量**：也在平台这一层，一只定时器，从起进程那一刻到响应发完。到了：结束进程；响应没开始的回 500（「Git 这边没有在时限内结束」），已经在传的把响应流置错，连接以断开收场（GA-17）。
- **两个上限是配置项**（GA-19）：`GIT_MAX_BODY_MIB`（缺省 512）、`GIT_TIMEOUT_SECONDS`（缺省 600），见「配置」。集成测试经 `ProjectsOptions.gitLimits` 改小。
- **http-backend 自己的内存**：2026-12-02 在开发机上观察到，带打包数据的推送正文没传完时 receive-pack 还没起来——http-backend 先把整个请求体收进它自己的进程再往下交（给不给 `CONTENT_LENGTH` 都一样）。所以上限也是**每个在途推送的 http-backend 进程的内存量级**；量的时候要把这一项算进去（「预算」）。

### 收进程（GA-18）

四种收场——超限、超时、客户端断开、平台自己出错——走**同一个** `AbortController.abort()`，它做三件事：结束进程（`kill()`）、拆请求体的流、让响应流出错或结束。处理函数的 `finally` 里再调一次 `kill()`（幂等），平台自己抛错也收得掉。**Windows 上起子进程要注意四件事**（2026-12-02 在开发机上试出来的，头两件是实弹）：

1. **标准输入要在请求体读完后结束。** 不给 `CONTENT_LENGTH` 时 http-backend 读到标准输入结束为止；请求体灌完不 `end()`，它就一直等——和 2026-12-02 那回 Windows 自带的 ssh 因输入管道不关而不退出是同一类事（T-0071，`modules/servers/ssh-executor.ts` 里的注释）。GET 没有请求体，起来就 `end()`。
2. **收进程要连树收。** Windows 上 `git http-backend` 是两个进程：`git.exe` 套着 `git-http-backend.exe`，后者再起 `git-receive-pack.exe`。`child.kill()` 只收得下 `git.exe`，剩下的活着、还握着管道，「关闭」事件永远不来（试出来时 `taskkill /T /F` 才收干净）。真实实现：Windows 用 `taskkill /PID <进程号> /T /F`（异步起）；POSIX 起进程时 `detached: true` 另成进程组，收时给整组发 `SIGKILL`。
3. **标准错误要一直读。** 进度、钩子的输出都走它；管道满了（约 64 KiB）子进程就卡住。真实实现把标准错误接进一个只留尾巴的缓冲（末尾 64 KiB），失败时连同请求号写日志（GA-20），永不回给客户端。
4. **`windowsHide: true`**：后端不挂在控制台上，别让每次克隆推送闪一个窗口（同 git 执行器）。

平台关停时 Git 端点先收在途的（登记表里的每一个都中止，至多等 2 秒，都是本机的子进程）；`shutdown.ts` 把它排在最前。main.ts 的 `server.closeAllConnections()` 本来也会让在途的请求走「客户端断开」那一路，这一步是兜底。

## 推送事件与直推默认分支撞上沙盒合入

### `projects.git.pushed` 的 payload

规格事件表给了四个键，编排者裁决 6 加两个（规格「未确定」里「事件要不要带这次推送改了哪些引用」按这个定，事件表要出勘误）：

| 键 | 值 |
|---|---|
| `projectId`、`slug` | 工程 |
| `actorId` | 令牌所属账号的编号 |
| `tokenId` | 用的哪个令牌 |
| `applied`、`rejected` | 目标引用的数组，每项 `{ ref, before, after }`（四十位十六进制，删除是四十个 0）。**落定了的在 `applied`，没落定的在 `rejected`，不写原因**。两个键要么都有、要么都没有 |

- **什么时候发**：`git-receive-pack` 那次请求以成功收场（http-backend 回 2xx、退出码 0）。拉取、克隆不发；没完成的推送（超时、超限、客户端断开、Git 那一侧失败）不发（GA-21、GA-22）。`traceId` 是这次请求的请求号。
- **目标引用从哪来**：推送请求的开头几行（pkt-line：四位的十六进制长度加内容）。每条命令是 `<旧值> <新值> <引用名>`，第一条另带 NUL 分隔的能力表，命令以 `0000` 收尾，之后才是打包数据。第 5 步留下的开头交给 `parsePushCommands`：读到 `0000` 为止，至多 1000 条；读不出一个完整的命令表（签名推送、不认识的形状）就两个键都不带，记一条警告。
- **落定情况从哪来**：推送收场后跑一次只读的 `git --git-dir <裸仓> for-each-ref --format='%(refname)%00%(objectname)'`（经 `deps.git`，30 秒超时），把每条命令比一遍：引用现在的值等于 `after` 的落定了；删除的引用已经不在的落定了；其余没落定（被 Git 拒的非快进、删不掉的分支，都在这里）。读不出来就两个键都不带。
- **发事件在响应之后**：推送已经落进裸仓库，事件写不进去也撤不回；写失败只记错误日志（带请求号），不改这次请求的结果。
- **事件里没有服务器路径、没有令牌**：subject 是工程编号，payload 只有编号、短名、引用名和提交号（GA-24）。

### 直推默认分支撞上沙盒合入（对 A-50、A-55 的确认）

沙盒合入（`modules/sessions/merge.ts`）是在临时树里做好合并提交，再 `git update-ref refs/heads/main <新> <旧>` 落锤——带期望旧值的比较并交换；合入途中 git 失败则默认分支一个字节不动、回 500 `sessions_merge_failed`（A-55）。直推默认分支是 `git receive-pack` 在引用锁下更新同一个引用。**两条路都是普通的 Git 引用更新，由 Git 的引用锁排队，后到的按 Git 的规则失败**：

| 谁先到 | 后到的那个 | 结果 |
|---|---|---|
| 直推（在合入「备料」和「落锤」之间） | 合入 | 比较并交换失败（旧值对不上）→ `merge_failed`，合入撤回；默认分支停在同事推的提交上。人再点一次合入，会在新的默认分支上重做，撞冲突走 A-51 |
| 合入 | 直推 | 非快进，receive-pack 拒绝 `main`；HTTP 照样 200，这条引用进事件的 `rejected`；同事拉取之后再推 |

所以这一片**不加协调**：不装钩子（P-17、RL-38「`hooks` 目录只有 Git 自带的样例」的断言仍然成立）、不给推送加锁、不改会话模块。另外两条是 Git 自己的规则，平台不插手，记在这里免得当成平台的毛病：推一个正被沙盒工作树检出的任务分支，Git 会拒（`branch is currently checked out`，开发机上试过）；直推默认分支不会叫醒自动发布（那条快路只接在合入上，设计 06b），探测每 60 秒顺带看一次待发布，至多一分钟后跟上。

## 用例（工程模块这一侧）

| 用例 | 做什么 |
|---|---|
| `repo.visibleBySlug(短名, 范围)` | 一条 SQL：按短名找记录，套可见性范围的条件（同 `visibleById`）。看不见和不存在都回 `undefined` |
| `git.handle(c)` | 上面「处理函数的次序」 |
| `git.shutdown()` | 中止在途的全部请求、至多等 2 秒 |
| `recordPush(工程, 调用者, 令牌编号, 开头的字节, 请求号)` | 解析命令表、读引用、发事件；只在推送成功收场后调 |

## 事件

三个事件，payload 全是严格对象：发出去之前先过形状，多一个键当场抛（同前几片，GA-24 靠这道闸）。由人触发的带 `actorId` 和该请求的 `traceId`。

| 事件 | 谁发 | `source` | subject | payload |
|---|---|---|---|---|
| `identity.token.created` | 建令牌（和插行同一个事务） | `identity` | 令牌编号 | `userId`、`actorId`、`name` |
| `identity.token.revoked` | 本人吊销；管理员重置口令、停用账号时顺带吊销（每个令牌一条） | `identity` | 令牌编号 | `userId`、`actorId`、`name` |
| `projects.git.pushed` | 推送成功收场 | `projects` | 工程编号 | `projectId`、`slug`、`actorId`、`tokenId`、`applied?`、`rejected?` |

- `identity.token.*` 的 `actorId` 是操作者：本人吊销、本人建就是他自己的编号；管理员重置口令、停用账号时顺带吊销的是管理员。
- 三个名字都是三段，`eventName` 现有规则放行。

## 文件怎么分

每个文件 ≤400 行、`service.ts` ≤300 行（铁律 8）。SQL 只在仓储文件（`repo.ts`、`repo-access-tokens.ts`，发布模块的 `repo-releases.ts` 是先例）和 `schema.ts`。

| 文件 | 放什么 |
|---|---|
| `modules/identity/access-token-routes.ts` | 三条路由的声明（纯数据）、`AccessToken` 的形状、名字规则那句 |
| `modules/identity/token-bindings.ts` | 三条路由的绑定（同 `admin-bindings.ts` 的先例，`index.ts` 只汇） |
| `modules/identity/access-tokens.ts` | 四个用例 |
| `modules/identity/repo-access-tokens.ts`、`schema.ts` | 令牌表的 SQL；表定义（第六张表） |
| `modules/identity/tokens.ts`、`names.ts`、`events.ts` | 原文的生成（复用 `hashToken`）；令牌名字的规则；两个事件与形状。失败码不动 |
| `modules/identity/admin-accounts.ts`、`accounts.ts`、`service.ts`、`index.ts`、`module.md` | 重置口令和停用顺带吊销令牌；门面加四个方法；出口加路由、事件、表定义；模块卡 |
| `modules/projects/git-request.ts`、`cgi.ts`、`pkt-line.ts` | 三个纯函数文件 |
| `modules/projects/git-backend.ts` | `GitBackend` 接口、真实实现（起进程、连树收、标准错误的尾巴） |
| `modules/projects/git-endpoint.ts`、`push-report.ts` | 处理函数、在途登记表、关停；推送的落定情况与事件 |
| `modules/projects/events.ts`、`codes.ts`、`repo.ts`、`shared.ts`、`index.ts`、`module.md` | 推送事件与形状；`projects_git_body_too_large`；`visibleBySlug`；依赖多三样（执行器、定时器、两个上限）；出口加 `git`、事件、码；模块卡（「不定仓库从外面怎么克隆」那句改成指向规格） |
| `apps/api/src/http/git-authorization.ts`、`git-token-verifier.ts` | 解析 `Authorization`（纯函数）；Git 闸 |
| `apps/api/src/app.ts`、`compose.ts`、`config.ts`、`shutdown.ts`、`main.ts` | 挂 `/git/*`；接线与测试缝；配置两项；关停顺序；读配置 |
| `packages/http-kit/src/env.ts` | 上下文变量 `accessTokenId` |

组合根的接线：`createProjectsModule` 的依赖多 `backend`（缺省 `createGitBackend()`）、`timers`（缺省真件）、`gitLimits`（缺省 `{ maxBodyBytes: 512 MiB, timeoutMs: 600 秒 }`）、`log`（已有）。`apps/api` 的 `ProjectsOptions` 加 `backend?`、`timers?`、`gitLimits?`（测试缝，同 `ServersOptions`）；`ComposeInput` 加 `gitLimits?`；`createApp` 的 `AppDeps` 加可省的 `git?: { handle(c): Promise<Response> }`（不给就什么都不挂，`app.test.ts` 那些只装配不挂 Git 的用法不受影响），`compose.ts` 传 `projects.git`。`compose.ts` 已 381 行，这一片只往里加十来行；超了就把这几行接线挪进一个 `apps/api/src/git-module.ts`（`deploy-module.ts` 的先例）。

## 配置

`apps/api/src/config.ts` 加两项，照「环境变量是配置的唯一来源」的既有规矩，启动时校验：

- `GIT_MAX_BODY_MIB`：单次 Git 请求的请求体上限，MiB，整数，缺省 512（GA-19 的初值）。允许 1 到 65536。
- `GIT_TIMEOUT_SECONDS`：单次 Git 请求的时长上限，秒，整数，缺省 600。允许 1 到 3600。

两个都是全局的（规格「明确不做的」：没有按工程、按人的配额）。README 的配置一节加这两行，另加一节「从自己电脑克隆与推送」：建令牌、克隆地址长什么样、Git 问口令时填令牌、用户名随意。边缘模板的 `/git/` 一段的数值要跟着这两个缺省值走（下面「边缘模板」）。

## 页面

**入口在账号菜单**（编排者裁决 4）：和「修改口令」并列一项「访问令牌」，点了进一个独立页面——不是对话框：要显示只出现一次的原文并便于复制，对话框一关就没了。

| 路由 | 谁能看 | 要素 |
|---|---|---|
| `/access-tokens` | 所有登录的人（每人自己的令牌） | 见下 |

- **路由名不放在 `/settings` 下**：规格 GA-33 写的是「设置里」，但设计 04b 的 `/settings` 是管理员的平台设置页（助手那一栏，非管理员进不去），访问令牌是每个人的事。所以另起一条顶层路由 `/access-tokens`（文件路由 `apps/web/src/routes/access-tokens.tsx`，同 `/people`、`/servers` 的层级），规格那一处要出勘误。
- **页面的要素**（取数都走生成的客户端；数值不进页面，ADR 0004）：
  - 清单：每条一行，**名字、建的时间、上次用的时间**（`lastUsedAt` 是 `null` 就写「还没用过」），时间用 `formatLocalTime`；行尾「吊销」。没有令牌时一句空状态。
  - 新建：一个名字输入框（规则那句给人看）加「新建」。名字不合、没登录、别的失败常显在表单下面（`Notice`）。
  - 建成之后：一张**只出现这一次**的卡，原文放在代码框里（ui-kit 的 `InlineCode`），旁边 ui-kit 现成的 `CopyButton`，两句话写明：「只显示这一次，关掉就再也看不到」和「Git 问口令时填它，用户名随意」。这张卡不进任何缓存（不进查询缓存、不进本地存储），刷新页面就没了；清单同时重取。
  - 吊销：ui-kit 的 `ConfirmButton`，要点两下；失败原因常显在那一行。
  - 全程不用浏览器原生弹窗；768 像素以下清单折成一列。
- **工程页的克隆地址**（GA-34）：详情页最新提交那一块下面加一块「克隆」：地址 `<页面自己的源>/git/<短名>.git`，`InlineCode` 加 `CopyButton`，一句「口令处填访问令牌」，链到访问令牌页。地址由页面拼：同源部署下页面的源就是平台地址（规格 I-37、任务书 §3.4），不给 `Project` 加键（它的键数是规格定的）。开发时页面的源是页面服务器，所以 `apps/web/vite.config.ts` 的代理表加一条 `/git` 转给后端（现在只有 `/api`）。
- 失败翻译不加码：令牌的三条路由只用已有的码；Git 端点的码页面看不到。

## 端到端

`apps/web/e2e/git-access.spec.ts` 加 `git-access-kit.ts`（小抄：读页面上显示的原文和克隆地址、起真的 `git`）：真浏览器、真 cookie、页面自己的源、一个真的 `git` 客户端。`PROJECTS_ROOT` 端到端本来就指到本轮的数据目录（`playwright.config.ts`）。起 git 的规矩：`GIT_TERMINAL_PROMPT=0`、`-c credential.helper=`（不碰机器上存的凭据）、令牌经 `-c http.extraHeader="Authorization: Basic <base64(冒号加原文)>"` 给；作者和提交者每条命令显式给；临时目录用完删。

走查（规格 GA-35，一个串行组）：

1. 甲登录，打开自己的工程详情：看得到克隆地址和复制按钮。
2. 账号菜单 →「访问令牌」→ 填一个名字新建：原文显示出来，旁边写着「只显示这一次」；记下原文。
3. 在临时目录里用这个令牌克隆页面上显示的那个地址：成功。
4. 提交、推送 `main`：成功。
5. 刷新工程详情：最新提交就是刚推的那一条。
6. 回访问令牌页：这个令牌的「上次用的时间」有了，不再是「还没用过」。
7. 点两下吊销（第一下按钮变样，第二下才生效）；再推：被拒（401）。
8. 换一个看不见这个工程的同事登录，建自己的令牌，克隆：Git 说找不到仓库（404）。

全程 `watchForMistakes`：没有脚本异常，没有浏览器原生弹窗。另起的账号、工程带本轮的时间戳（规格文件并跑、共用一个后端）。真浏览器点「复制」写进剪贴板这一步不验（无头浏览器里剪贴板不稳），验按钮在、点了有反馈。

## 边缘模板的 `/git/` 一段

`infra/nginx/edge.conf.example` 加一段，转给和 `/api/` 同一个上游：

```nginx
    # /git/ 是 Git 智能协议的入口（克隆与推送）。转给和 /api/ 同一个上游。
    location /git/ {
        proxy_pass http://127.0.0.1:<隧道落点端口>;

        # 后端说的是 HTTP/1.1（分块传输）；nginx 缺省用 1.0 连上游，会把流打断。
        proxy_http_version 1.1;

        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        # 访问令牌在 Authorization 里（Basic 或 Bearer）：写明透传。Git-Protocol（第 2 版的协商）nginx 缺省就透传。
        proxy_set_header Authorization $http_authorization;

        # 请求体不缓冲：推送的打包数据边到边转给后端。响应也不缓冲：克隆的数据边到边回。
        proxy_request_buffering off;
        proxy_buffering off;
        proxy_cache off;

        # 两个超时不低于后端的时长上限（GIT_TIMEOUT_SECONDS，缺省 600 秒），留一分钟的余量。
        proxy_read_timeout 660s;
        proxy_send_timeout 660s;

        # 盖住后端的请求体上限（GIT_MAX_BODY_MIB，缺省 512）再留一点余量（nginx 的 m 是 1048576 字节）。
        # 超线的请求由后端回 413，错误的形状才和别处统一；这里的数字只管别在这一层先掐掉合法的请求。
        client_max_body_size 520m;
    }
```

单元测试读模板（GA-36）：`/git/` 段里 `proxy_pass` 的上游和 `/api/` 段相同，`proxy_set_header Authorization`、`proxy_request_buffering off`、`proxy_buffering off`、`proxy_http_version 1.1` 都在，`proxy_read_timeout`、`proxy_send_timeout` 不低于 `GIT_TIMEOUT_SECONDS` 的缺省值，`client_max_body_size` 不低于 `GIT_MAX_BODY_MIB` 的缺省值。测试放 `apps/api/src/edge-nginx.test.ts`（读仓里的模板文件，不碰数据库）。真机上经边缘的一次大推送、一次超时，留到发布前（规格「未确定」）。

## 验证

规格 GA-01 到 GA-36 每一条的落点。涉及 Git 的验收把 `PROJECTS_ROOT` 指到临时目录，分「打真 Git」和「用桩」两种打法（规格「要求」一节）：桩是把 `ProjectsOptions.backend` 换成起 `node -e <脚本> --` 的执行器，脚本读标准输入、先写一行 CGI 头再写正文、按需睡或挂。

| 规格 | 验什么 | 在哪一层、哪个文件 |
|---|---|---|
| GA-01 | 新建工程后真的 `git clone` 这个地址：成功，提交数是 1，当前分支 `main` | 集成 `git-endpoint`（真 git） |
| GA-02、GA-03 | 带有效令牌打四条：状态码、`Content-Type` 与表一致；`/git`、`/git/`、`/git/<短名>`、`/git/<短名>.git/别的`（`HEAD`、`objects/info/packs`、`refs/heads/main`）、不带 `service`、`service=` 别的值、GET 打服务地址、POST 打 `info/refs` 各回 404；仓库里的文件一个都取不到 | 集成 `git-guards`；单元 `git-request.test.ts`（形状匹配表驱动） |
| GA-04 | `-c protocol.version=2` 和 `=0` 各克隆一次都成功、`git log` 相同；第 2 版克隆之后再拉取成功 | 集成 `git-endpoint` |
| GA-05、GA-06、GA-07 | Basic 的用户名空着、乱填、填账号名三种都克隆成功，Bearer 也成功；带有效会话 cookie、不带 `Authorization` 打四条都是 401；会话凭据当令牌是 401；没带凭据的 401 有 `WWW-Authenticate: Basic` | 集成 `git-guards`；单元 `git-authorization.test.ts`（头的解析表驱动：Basic、Bearer、空原文、解不开、别的方案） |
| GA-08 | 令牌调我是谁、工程清单（user）、人员清单（admin）都是 401 `auth_required` | 集成 `git-guards`；契约 `identity-contract`（三条令牌操作的 `security` 是 cookie；全文档没有第二条鉴权方式） |
| GA-09 | 带外域 `Origin`、`Origin: null` 各推一次都成功；同一个 `Origin` 打 `POST /api/v1/projects` 仍 403 | 集成 `git-guards` |
| GA-10、GA-11 | 吊销后下一个请求 401；停用后 401、再启用仍 401；删号后读表没有他的令牌行、旧令牌 401 | 集成 `access-tokens` |
| GA-12 | 甲建工程，乙同组、丙不在：乙克隆、推 `main` 成功，甲拉到乙的提交；丙克隆和推送都 404；管理员都成功；丙进组后成功；乙出组后推送 404 | 集成 `git-visibility`（真 git） |
| GA-13 | 丙对存在的工程、不存在的短名、不合规则的短名各打四条：都是 404，去掉请求号后状态码、头、正文逐字相等；不带凭据打两个短名都是 401 | 集成 `git-visibility`、`git-guards` |
| GA-14 | 乙直推 `main`、推新分支、删分支、`--force` 改写 `main` 都成功 | 集成 `git-visibility` |
| GA-15 | 桩写一块、等 300 毫秒、再写一块：客户端在桩结束前已收到第一块；客户端慢慢发，桩在客户端发完前已收到第一块（桩把收到的字节回显）；`pnpm gate:l0` 的请求路径零同步检查通过 | 集成 `git-streaming`（真监听的服务，原始 HTTP） |
| GA-16、GA-19 | 上限设 1 MiB：原始 HTTP 发 2 MiB → 413、桩进程已结束；真的 `git` 推超过 1 MiB 的提交 → 推送失败、裸仓库没有新提交；两个缺省值 | 集成 `git-streaming`；单元 `apps/api/src/config.test.ts` |
| GA-17、GA-19 | 上限设 200 毫秒、桩睡 60 秒：请求在 1 秒内结束、桩进程已结束；已经在传的到点以断开收场 | 集成 `git-streaming` |
| GA-18 | 客户端发一半请求体就断开：1 秒内桩进程已结束；GA-16、GA-17、GA-20 的失败场景跑完后各个桩进程都已结束；处理函数中途抛错时也一样 | 集成 `git-streaming` |
| GA-20 | 桩往标准错误里写了 `PROJECTS_ROOT` 的值之后以非零退出：响应是 500，正文不含那个值；日志里有同一请求号的报错行；四种平台自己回的失败回应都不含 | 集成 `git-streaming` |
| GA-21 | 乙推送一个提交：事件表多一条，类型、`source`、`subject` 如表，`traceId` 等于响应头 `x-request-id`，`actorId` 是乙、`tokenId` 是乙用的那个；直推成功的 `applied` 恰是那条、`rejected` 空；非快进被拒的推送 `rejected` 恰是那条；删分支的推送 `applied` 里有它 | 集成 `git-events`；单元 `events.test.ts`、`pkt-line.test.ts`（命令表的解析） |
| GA-22 | 甲、乙各克隆、拉取一次事件数不变；GA-16、GA-17、GA-20 的失败场景事件数不变 | 集成 `git-events`、`git-streaming` |
| GA-23 | 建令牌后事件表多一条、`traceId` 等于响应头；仓储在写入后抛错：令牌表和事件表都没有新行；吊销的事件并入 GA-31 | 集成 `access-tokens-events`；单元 `events.test.ts`（三个事件名过 `eventName`） |
| GA-24 | 带令牌克隆、推送、建令牌、吊销之后：日志行不含原文和散列串；每个事件序列化后不含原文、散列串、`PROJECTS_ROOT` 的值；payload 的键集合与表一致 | 集成 `git-events`、`access-tokens-events` |
| GA-25 | 三条操作的 `x-auth` 都是 user、路径参数名是 `tokenId`、`/api/v1/access-tokens` 下没有第四条操作 | 契约 `identity-contract` |
| GA-26 | 缺 `name`、带 `userId`、`tokenId` 不是 UUID 各回 400；令牌数、事件数不变 | 集成 `access-tokens` |
| GA-27 | 名字规则表驱动：一个汉字、64 个字符通过；空串、65 个字符、含换行不通过；首尾带空白建的读表是去掉空白后的值；同名建两个都是 201、编号不同 | 单元 `names.test.ts`；集成 `access-tokens` |
| GA-28、GA-29、GA-30 | 建后读表：没有一行含原文，有一行的散列等于原文的散列；`createdAt` 如实、`lastUsedAt` 空；连建一百个原文两两不同、每个不少于 32 个字符；清单正文不含原文，三条路由的响应都不含库里的散列串；甲建两个、乙一个、管理员一个：各人的清单只有自己的、新的在前 | 集成 `access-tokens`；契约 `identity-contract`（清单和吊销的响应里没有名字含 `secret`、`token`、`password`、`hash`、`salt` 的字段；建的那条恰好多一个 `secret`） |
| GA-31 | 甲吊销自己的：200、清单少一条、事件一条、`traceId` 等于响应头；甲吊销乙的：404、乙的清单不变、事件数不变 | 集成 `access-tokens`、`access-tokens-events` |
| GA-32 | 注入时钟：新建的 `lastUsedAt` 是 `null`；拨到第 10 分钟克隆一次后是第 10 分钟；拨到第 30 分钟推一次会被 Git 拒的推送后是第 30 分钟 | 集成 `access-tokens` |
| GA-33、GA-34、GA-35 | 「端到端」的八步走查；`pnpm run arch` 通过 | 端到端 `git-access.spec.ts`（T-0075） |
| GA-36 | 模板里 `/git/` 段的指令和两个数值 | 单元 `edge-nginx.test.ts` |

其余几层：

| 验的是什么 | 在哪一层 |
|---|---|
| 请求形状的匹配（表驱动：四条各自成立、十来种不成立）；`Authorization` 的解析；CGI 环境变量的拼法（后缀是正斜杠、没有的请求头不出现、`REMOTE_USER` 是账号编号、隔离的三样在）；CGI 头的解析（没有 `Status` 是 200、头块重复只认第一段、超长拒绝）；命令表的解析（一条、多条、带能力表、`0000` 之后不再读、读不出）；三个事件名与 payload 形状（`applied`、`rejected` 同有同无）；两个上限的缺省值；名字规则 | 单元测试，表驱动，不碰数据库 |
| 真实执行器：可执行文件换成 `node`——桩读到标准输入结束才退出：请求体灌完它就退出（第 1 条注意事项）；桩睡 60 秒加 300 毫秒的上限：收场后桩进程已不在（Windows 上验的是整棵树：`git.exe` 换成 `node` 时另起一个子进程的桩也要收得掉）；标准错误写了超过 64 KiB 的桩不被卡住 | 集成 `git-backend`（真进程，不需要装着 git 以外的东西） |

- 集成测试住在 `apps/api/src/git-*.integration.test.ts` 和 `access-tokens-*.integration.test.ts`，八个文件：`git-endpoint`、`git-guards`、`git-visibility`、`git-streaming`、`git-events`、`git-backend`、`access-tokens`、`access-tokens-events`。公用件 `apps/api/src/testing/git-stage.ts`：甲、乙、丙加管理员各带令牌、一个工程和组、测试自己用的真 git（克隆、推送到给定的地址和令牌）、原始 HTTP 的小抄（慢发、发一半断开）、**一个起在回环临时端口上的真监听**（`app.request()` 造不出「发一半就断开」和慢发；`listen.ts` 的 `listenWithFallback` 回的是它请求的那个端口，请求 0 时拿不到实际分配到的，要另加一个从 `server.address()` 读实际端口的小件）、直读令牌表和事件表。真 git 的用例给显式超时（`HEAVY`，同建仓的用例），并把 warn 和 error 摊进断言（`dumpWarnings`）。
- **测试怎么不踩前几片的坑**：时长上限用真定时器（200 毫秒），断言给到 1 秒；「进程已结束」用 `process.kill(进程号, 0)` 抛出来判，Windows 和 Linux 都行；起真进程的用例结束前把树收干净，不留到下一个用例。
- L2 的集成预算是 420 秒：这一片多八个文件、里头好几个起真 git（开发机上一回 git 约 80 到 100 毫秒，一次克隆四个请求），估计多三十到六十秒；超了由编排者再裁分层，不在设计里预留。

## 预算

访问令牌的三条路由照任务书 §10.3：清单 ≤ 100 毫秒（一条按人读的 SQL）；建、吊销 ≤ 200 毫秒（一两句 SQL 加一条事件，建多算一次 SHA-256，不到一毫秒）。

**Git 端点是传输，不是接口**，不设 p95 线，照 ADR 0007 的写法记例外（收口时写进任务书 §10.3）：单次上界是时长上限加收进程的余量——缺省 600 秒加 5 秒。数字留到发布前量，记进 `modules/projects/module.md` 的「实测」，量三样（`git-access.perf.test.ts`，机器空闲时单跑）：

| 量什么 | 宽线 | 说明 |
|---|---|---|
| `info/refs` 整条请求的 p95（小仓库） | ≤ 500 毫秒 | 平台这边：认证两读一写、可见性一读、一回 git 起停。开发机上一回 git 约 80 到 100 毫秒，估计 p95 一两百毫秒 |
| 一次 64 MiB 推送、一次 64 MiB 克隆期间**平台进程**的内存增量 | 各 < 64 MiB | 流式的证据：正文不整份进平台进程的内存。只量平台，不量 http-backend |
| 一次 64 MiB 推送的端到端耗时 | 只记不拦 | 和裸仓库在同一块盘上用 `git push` 走本地协议推一次比，差的就是平台和 http-backend 的开销 |

两个上限没有量过（规格「未确定」）：512 MiB 够不够、10 分钟够不够，上线后拿 `projects.git.pushed` 和请求日志量一次再调缺省值。调的时候记得 http-backend 进程的内存量级约等于请求体（「流式与上限」的观察）：同时在推的有几个，服务器上就要留几份。

## 卡拆分

两张实现卡，T-0074、T-0075，已经登记。前端不必等后端整张卡：T-0074 的三条令牌路由和重生成的客户端一落，T-0075 就能开工。审查卡等这两张之后由编排者定。

| 编号 | 卡 | scope（tasks.json 的字段） | 验收 | 依赖 |
|---|---|---|---|---|
| T-0074 | 实现：克隆与推送（后端）。身份模块：令牌表与迁移 `0014`、三条路由、四个用例、两个事件、重置口令和停用顺带吊销；工程模块：Git 端点（形状、CGI 翻译、执行器、流式、两个上限、收进程）、推送事件、`visibleBySlug`；应用层：Git 闸、挂 `/git/*`、配置两项、测试缝、关停顺序；`http-kit` 的上下文变量；契约产物重生成；边缘模板的 `/git/` 一段；两张模块卡；README 两节（配置两项、怎么克隆）；`AGENTS.md` 的坑里加一条「Windows 上收子进程要连树收」 | tasks.json 里现成的那一份：`modules/identity/**`、`modules/projects/**`、`modules/event-log/**`、`apps/api/**`、`packages/api-client/**`、`packages/contracts/**`、`packages/http-kit/**`、`packages/db/**`、`infra/**`、`**/package.json`、`pnpm-workspace.yaml`、`turbo.json`、`docs/changes/2026-11-26-dev-face/design-07-git-access.md`、`README.md`、`AGENTS.md`、`docs/changes/2026-11-26-dev-face/tasks.json`（去掉那一条不存在的 `modules/access/**`） | `pnpm contracts`；`pnpm contracts -- --check`；`pnpm --filter @nexus/identity test`；`pnpm --filter @nexus/projects test`；`pnpm --filter @nexus/api test:integration`；`pnpm --filter @nexus/api migrate:check`；`pnpm run arch`；`pnpm verify`；真机：部署后从一台电脑用真 git 克隆并推送成功（编排者做） | T-0073 |
| T-0075 | 实现：克隆与推送（页面）。`/access-tokens` 一页（清单、新建、只显示一次的原文、两下吊销）、账号菜单一项、工程详情的克隆地址、开发代理加 `/git`、端到端 `git-access.spec.ts` 的八步走查 | `apps/web/**`、`packages/ui-kit/**`、`packages/api-client/**`（tasks.json 里现成的） | 规格 GA-35 在真浏览器里全绿，全程没有浏览器原生弹窗；`pnpm --filter @nexus/web test`；`pnpm --filter @nexus/web typecheck`；`pnpm gate:l3` | T-0073（走通要等 T-0074 的三条路由和重生成的客户端） |

T-0074 的 scope 里有一条 `modules/access/**`：仓里没有这个模块，令牌按裁决归身份模块，这一条用不上，收口时从卡上删掉。

## 不做什么（照规格「明确不做的」）

SSH、哑协议、匿名读；分支保护、受保护分支、拉取请求、合并请求、代码评审、拦强推；只读令牌、按工程授权的令牌；每人能建多少令牌的上限；按工程、按人的推送配额和仓库体积配额；Git LFS；下载仓库压缩包、提交历史、分支列表、文件浏览、版本比较；推送前检查；令牌猜错的锁定；访问令牌给别的接口用、拿访问令牌当浏览器会话；令牌的有效期；直推默认分支和沙盒合入之间的协调；Windows 上给仓库开 SSH 口或发部署钥匙。

## 遗留（不阻塞本片，记在案）

- **规格要出勘误的几处**（编排者）：事件表 `projects.git.pushed` 加 `applied`、`rejected`；「未确定」里停用再启用令牌不恢复、管理员重置口令吊销令牌而本人改密不吊销、事件带引用清单；GA-33「设置里」改成账号菜单进独立页面。
- **http-backend 先把请求体整个收进自己的进程**（开发机上观察到）：512 MiB 的上限同时是每个在途推送的内存量级。量过之后若要收紧，改的是缺省值；要挡「几个人同时推大仓库」，另提在途上限。
- 直推默认分支不叫醒自动发布，靠探测的 60 秒慢路跟上；要不要给推送也接一条快路，等有人提出。
- 建仓用的 `GitRunner` 在 Windows 上超时只收 `git.exe`，`git-clone.exe` 这一层未必收得掉——和这一片碰到的是同一件事，那边的命令都短，没见过留下进程；值得单独核一下。
- `GIT_PROJECT_ROOT` 加 `PATH_INFO` 在开发机的 git 2.52 上回 500 的原因没有查清（标准错误只说 `aliased`）；这一片用 `PATH_TRANSLATED` 绕开，持续集成在 Linux 上跑同一条代码。
- `lastUsedAt` 每次 Git 请求写一次库，没有节流；量出它成为负担再议。
- 令牌清单不分页：规格不设每人能建多少的上限，实际不会多。
- 真实域名下的端到端、经边缘的一次大推送和一次超时，留到发布前在真机上做（规格「未确定」）；`/git/` 一段现在只验模板里的指令。

## 实现后的勘误（2026-12-03，T-0074 实现时记下）

实现按本设计落地，以下几处和上面写的不一样，以代码和两张模块卡为准：

- **迁移编号是 `0016`，不是 `0014`**（`0014`、`0015` 留给同时在做的另两张卡，编排者定）；`meta/_journal.json` 里这一条的 `idx` 仍是接上的那个序号，`tag` 是 `0016_access_tokens`。
- **413 和 500 不带 `Connection: close`**（「失败回应表」和「体积上限在哪一层量」两处写了带）。Node 的服务端一带上它，响应刚写完就销毁连接；请求体还剩没读的字节时（超限、超时多半如此）Windows 上这一关是复位不是关闭，客户端一个字节的回应都收不到（开发机上试了四回，四回都是 ECONNRESET；不带就收得到）。剩下的字节由 node-server 发完响应后的有界排空收掉。
- **中止时不取消请求体的流**（「收进程」一节写了 abort 做三件事的第三件是「拆请求体的流」）。拆它等于销毁连接，同样送不出 413、500。停止读就够。
- **http-backend 的标准输出从头到尾有人读。** 只在请求体灌完之后才读的话，Windows 上管道一满子进程就卡住、不再读标准输入，请求体灌不进去（桩回显 6 块 64 KiB 就卡死）。读 CGI 头之前就开始读，头之后的输出一直读进一条流。
- **一条命令都没有的 `git-receive-pack` 请求不记推送事件。** git 推大包之前会先发一个只有 flush 的请求探路（集成测试实弹）；它不是「推上去什么都没变」。
- **CGI 变量三个都给**：`GIT_PROJECT_ROOT`、`PATH_INFO`、`PATH_TRANSLATED`。「遗留」里那条「`GIT_PROJECT_ROOT` 加 `PATH_INFO` 回 500」查清了：是 MSYS 的 shell 把路径改写成了 `aliased`，从 Node 起进程没有这回事。
- **GA-15 的第二个验收看的是桩记下的时刻**（桩把「收到请求体第一块」的 `Date.now()` 写进文件，和客户端发完的时刻比），不是客户端在发完前收到回显：平台在请求体灌完、CGI 头读出之后才开始回响应，回显到不了那么早。
- **测试公用件是三个文件**：`git-stage.ts`（令牌、真 git、真监听）、`git-stubs.ts`（桩）、`raw-http.ts`（原始 HTTP 的小抄）——一个文件装不下 400 行。
- **令牌表的仓储文件叫 `repo-tokens.ts`**（上面「文件怎么分」写的是 `repo-access-tokens.ts`）：架构闸只认 `repo` 或 `repo-<一段小写字母数字>`，带连字符的名字过不了 `sql-only-in-repo-and-schema`。

## 实现后的勘误（页面这一侧，2026-12-03，T-0075 实现时记下）

页面按上面「页面」和「端到端」两节落地，以下几处和写的不一样或是实现时才定下的，以代码为准：

- **端到端起 git，令牌走环境变量，不走命令行。** 「端到端」一节写的是 `-c http.extraHeader="Authorization: Basic <base64(冒号加原文)>"`。实现改走 `GIT_CONFIG_COUNT`、`GIT_CONFIG_KEY_0`、`GIT_CONFIG_VALUE_0`：命令行在进程列表里看得见，spawn 的报错信息里也会原样带出来，令牌不该出现在那两处。**坑**：`GIT_CONFIG_VALUE_0` 只写值本身（`Authorization: Basic …`），不写 `-c` 那种 `http.extraHeader=` 前缀——写了的话 git 会发一个名字就叫 `http.extraHeader=Authorization` 的头，平台的 HTTP 解析器回一个光秃秃的 400。2026-12-03 实弹：经页面的源和直连后端都是 400，先怀疑了开发代理，把原始请求打出来才看清是这里。集成测试的 `git-stage.ts` 走 `-c`，不受影响。另外同样隔离了机器上的 git 配置（`GIT_CONFIG_NOSYSTEM`、`GIT_CONFIG_GLOBAL` 指向空文件）和 `GIT_ASKPASS`。
- **端到端里「页面自己的源」是页面服务器（vite）的源**，`/git` 经 `vite.config.ts` 代理表那一条转给后端，和生产同源反代是同一个形状；走查克隆的就是页面上显示的那个地址。
- **这一个 spec 关掉 trace，原文可见时不截图。** 套件失败时留 trace（页面的快照），只显示一次的原文会被写进 `test-results/`；`git-access.spec.ts` 里 `test.use({ trace: "off" })`，截图只在那张卡收起之后拍。断言原文一律写成布尔，失败时的输出里不会带出原文。
- **「复制」怎么验**：把页面里的 `navigator.clipboard.writeText` 换成记值的桩——反馈成了确定性的（写成功了按钮才换字成「已复制」），顺带核对交出去的值就是页面上显示的地址或原文。和上面「真浏览器点「复制」写进剪贴板这一步不验」一致。
- **401、404 各另问一次端点**：git 对这两种情形说的原话随版本和平台变，走查里 git 那一头只断言「失败」加一句宽松的话，状态码靠只带令牌直接问一次 `/info/refs` 核对。
- **页面要素的几处取舍**：原文卡是单独一块（淡绿的边、「我记下了」收起），放在「新建令牌」那一栏上面，刷新、离开页面、点「我记下了」、再建一个新的都会让它消失；新建是那一栏里的行内表单（名字和「新建」同一行，规则那句在下面），空名字页面自己拦、不发请求，其余照服务器 400 的话常显在表单下面；清单一行宽屏一行站开（名字｜建于｜上次用｜吊销），768 以下折成一列（名字、两个时间、动作）。账号菜单那一项直接用路由器的 `navigate` 进页面。`routeTree.gen.ts` 是生成物，随新路由文件一起提交。
- **端到端是十条，不是八条**：八步各一条，另加「清单拉取失败如实说」和「窄窗口」两条。`ACCOUNTS.other` 只登录、只建自己的令牌、只断言他看不见这个工程；他建的令牌和自建的工程都在 `afterAll` 清掉，每一步记进注解。
