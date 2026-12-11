# 提案：统一 Skill & MCP 反向代理安全网关（Wave 5B）

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-11 |
| 状态 | 规格与任务卡定稿（Wave 5B：`T-0127` 后端新建独立模块 `modules/mcp-gateway`、OpenHands 会话能力注入与契约/集成验证 → `T-0128` 前端 `/mcp-gateway` 两级能力与外部接入管理台及端到端验证） |
| 依据 | [`docs/charter.md`](../../charter.md)（§2.4 产品五原则、§3.3 P1–P12、§4.1 MCP 接口基线、§11 实弹条款）、[`docs/adr/0004-视觉语言.md`](../../adr/0004-视觉语言.md)、[`docs/architecture/workspace.dsl`](../../architecture/workspace.dsl)（`L2` OpenHands 常驻引擎预留统一 Skill/MCP 网关、`E1-3` 两级管理员研发权限门禁、`E1-6` 文献馆事件归卷审计链） |
| 前序衔接 | Wave 1（`T-0113..T-0114`，常驻 OpenHands 适配器与助手级 `skills` / `mcpServers` 槽位）、Wave 2（`T-0115..T-0118`，系统管理员 vs 工程管理员两级权限矩阵）、Wave 3（`T-0119..T-0122`，`literature` 案卷审计链）、Wave 4（`T-0123..T-0124`，三态双视角侧栏导航与 `0035` 迁移）、Wave 5A（`T-0125..T-0126`，预分配 `0036` 迁移） |
| 设计与任务卡 | [`design.md`](design.md)、[`tasks.json`](tasks.json) |

## 1. 背景与痛点诊断

在 Wave 1（`T-0113`）落地常驻 OpenHands Agent Server 适配器后，平台具备了工作目录内 `.agents/skills/*/SKILL.md` 扫描与助手级（`assistants.mcp_servers`）静态配置槽位，但在多工程协作与开发者外部自带 AI 工具（BYOA：如本地 IDE 智能体、命令行 MCP 客户端）接入场景下，仍存在三项结构性缺口：

1. **缺少「全局可信目录 × 工程级自主装配」的两级确定性能力体系**：
   - 现有 `assistants.mcp_servers` 绑定在全局助手实例上，只有系统管理员可改，工程管理员无法为所辖工程独立维护专属 `SKILL.md` 规约或工程专属远端 MCP 工具源，也无法按工程勾选启停平台全局可信能力。
2. **上游 MCP 认证密钥与宿主机执行边界缺少反向代理隔离**：
   - 若将上游第三方或企业内部 MCP 服务的认证密钥直接分发给各开发者的外部客户端，一旦人员变动或终端泄露便无法单点吊销，且极易在对话上下文或代码仓中留下硬编码凭据；同时，若允许非系统管理员配置 `stdio` 型 MCP 服务，将带来宿主机任意命令执行越权风险。
3. **外部自带 AI（BYOA）缺少受凭据安检与审计留痕保护的统一接入面**：
   - 开发者使用外部 AI 客户端连接工程知识与工具时，缺少按工程作用域隔离的可吊销网关令牌（`nxgw_`），工具调用的入参与上游返回文本未经过平台 `modules/inspection` 九类敏感凭据同步扫描，调用行为也未进入 `EventLog` 与文献馆（`modules/literature`）形成可检索审计链。

## 2. 目标与核心产品架构决策

### 2.1 新建独立模块 `modules/mcp-gateway`（仅 `all` 与 `dev` 面挂载）

- 新建领域模块 `modules/mcp-gateway`（包名 `@nexus/mcp-gateway`），严格遵循 `apps → modules → packages` 单向依赖铁律：仅通过公开出口 `index.ts` 与组合根窄端口对接 `projects`（两级管理员与可见性只读查询）、`inspection`（九类敏感凭据同步检查件）与 `event-log`（同事务/结构化审计事件发射），**零常驻后台轮询守护进程、零跨模块共享事务、零直写其他模块库表**。
- 部署面严格隔离：在 `NEXUS_FACE_MODE=all` 与 `NEXUS_FACE_MODE=dev` 下挂载；在纯生产面（`NEXUS_FACE_MODE=prod`）下组合根不挂载任何 `mcp-gateway` 路由与中间件，访问 `/api/v1/mcp-gateway/*` 一律回 `404`。

### 2.2 两级确定性能力目录（Global Catalog × Project Bindings）与 OpenHands 会话挂载

1. **系统管理员全局可信目录（Global Trusted Catalog）**：
   - **全局 Skill 模板**：维护 `slug`、`title`、`description`、`contentMarkdown`（经 `inspection` 同步凭据检查，拒绝明文私钥/令牌入库）与 `enabled` 总开关；
   - **全局可信 MCP 服务**：支持两类传输协议——① 远端 `http` JSON-RPC 端点（支持服务端代持认证头 `authHeaderName` 与 `AES-256-GCM` 加密存储密钥，**任何查询与写返回接口永远只回 `hasSecret: boolean` 与脱敏掩码 `secretMask`，绝不回传明文密钥**）；② 仅限本机常驻 OpenHands 会话进程内注入的受控 `stdio` 声明（`command`、`args`、`envNames`，严禁对外部 `/rpc` 暴露）。
2. **工程管理员（及系统管理员）工程级能力装配（Project Bindings & Custom）**：
   - 勾选启用或停用全局可信目录中的 Skill 与 MCP 服务；
   - 维护本工程专属自定义 Skill（`SKILL.md` 规范正文，写入前强制经 `inspection` 同步安检拦截硬编码凭据）；
   - 维护本工程专属远端 `http` MCP 服务（**数据库 `CHECK` 约束、契约 Schema 与用例三层严禁工程管理员注册宿主机 `stdio` 命令**；远端 URL 执行注册期与出站连接期双阶段 SSRF 防护，生产环境阻断云元数据 `169.254.169.254`、回环与私网段，测试环境支持显式 `allowLoopback` 开关接入本地真实 HTTP MCP 测试上游而继续硬阻断 `169.254.169.254`）；
   - 导出确定性聚合接口 `resolveEffectiveCapabilities(projectId)`（同 `slug` 工程专属覆盖全局模板，按 `slug` 字典序稳定输出），并在组合根向 `modules/sessions` 注入可选 `resolveProjectCapabilities` 窄端口，使常驻 OpenHands 会话启动时自动挂载该工程生效的 Skills 与受控 MCP 清单。

### 2.3 面向外部自带 AI（BYOA）的 MCP 反向代理安全网关

1. **按工程签发作用域隔离网关令牌**（`POST /api/v1/mcp-gateway/projects/{projectId}/tokens`）：
   - 系统管理员或本工程管理员可签发/吊销网关令牌；采用 `nxgw_` 前缀 + 32 字节（256 位）密码学随机熵（`base64url`），**完整明文仅在 `201` 创建响应返回一次**，库内仅存 64 位十六进制 `SHA-256` 摘要、展示前缀 `tokenPrefix`、到期时间 `expiresAt`、每分钟限频 `rateLimitPerMinute` 与最近调用时间 `lastUsedAt`。
2. **统一 MCP JSON-RPC 2.0 反向代理端点**（`POST /api/v1/mcp-gateway/rpc`）：
   - 采用 `public` 路由级声明 + 应用层 `mcpGatewayRpcGuard`（夹在 `accessGuard` 与 `jsonBodyGuard` 之间，先恒时核验 `Bearer nxgw_` 令牌与有效期，未授权/已吊销/已过期零读体回 `401`，显式跨工程头 `X-Nexus-Project-Id` 不匹配零读体回 `403`，再做 `256 KiB` 无损限体 `413` 与 `FOR UPDATE` 原子分钟限频 `429`，保持 OpenAPI 顶层唯一 `cookieSession` 安全方案锁）；
   - 完整支持标准 MCP JSON-RPC 2.0 方法：`initialize`、`notifications/initialized`（无 `id` 的 JSON-RPC Notification 严格返回 `202 Accepted` 空响应体）、`ping`、`prompts/list` 与 `prompts/get`（将该工程生效的 Skills 作为标准 MCP Prompt 资源暴露给外部 AI）、`tools/list`（聚合该工程已启用远端 `http` MCP 的工具清单，统一加 `<serverSlug>__<toolName>` 命名空间防冲突）、`tools/call`（服务端在内存解密并代填上游认证头转发请求，直连免环境代理劫持、零重定向跟随、`15s` 硬超时与 `1 MiB` 响应体上限，**上游密钥与内部地址对外部客户端零泄露**）；
   - **双向凭据安检与文献馆审计留痕**：`tools/call` 入参经 `inspection` 进方向扫描（命中敏感凭据立即阻断外发，上游收到 0 请求），上游返回结果经 `inspection` 出方向递归扫描（命中私钥或令牌即时脱敏为 `[REDACTED:<type>]` 或按拦截结论阻断），并向 `EventLog` 发射 `mcp-gateway.rpc.called`、`mcp-gateway.token.issued`、`mcp-gateway.token.revoked` 等事件，自动归入 `modules/literature` 工程案卷审计链。

### 2.4 前端 `/mcp-gateway` 管理台与端到端闭环

- 在 `研发中枢` -> `开发` 组新增「能力网关」（`/mcp-gateway`）入口（`prod` 面隐藏且直访重定向回 `/apps`）；
- 供工程管理员与系统管理员按工程勾选全局能力、管理工程自定义 `SKILL.md` 与远端 HTTP MCP 服务、签发/吊销 `nxgw_` 令牌，并提供**一键复制标准 `mcpServers` JSON 接入配置片段**；系统管理员额外可切换至「全局可信目录」页签维护全平台可信 Skill 模板与全局 MCP 服务。

## 3. 验收标准（EARS 句式）

- **MG-01（部署面隔离）**：当平台以 `NEXUS_FACE_MODE=prod` 运行时，系统不得挂载任何 `/api/v1/mcp-gateway/*` 路由（请求一律返回 `404`），前端访问 `/mcp-gateway` 应立即重定向至 `/apps` 且发出 `0` 条能力网关请求。
- **MG-02（两级管理门禁）**：当非系统管理员访问全局目录写路由（`/api/v1/mcp-gateway/catalog/*` 的 `POST/PATCH/DELETE`）时，系统应返回 `403`；当调用者访问 `/api/v1/mcp-gateway/projects/{projectId}/*` 时，若该工程对其不可编辑应返回 `404 not_found`，若可见但调用者既非系统管理员也非该工程管理员应返回 `403 mcp_gateway_forbidden`。
- **MG-03（代持密钥零明文回传与禁工程级 `stdio`）**：当登记或修改包含上游认证密钥的 MCP 服务时，系统应以 `AES-256-GCM` 密文落库，且所有读取与写入响应仅返回 `hasSecret: boolean` 与脱敏掩码 `secretMask`；当工程级 MCP 接口收到 `stdio` 传输类型或命令字段时，系统应以 `400 invalid_request` 拒绝。
- **MG-04（Skill 同步凭据安检与远端 URL SSRF 防护）**：当提交的全局或工程 `SKILL.md` 命中 `inspection` 九类凭据模式时，系统应以 `422 mcp_gateway_skill_credential_blocked` 拒绝入库；当登记或调用的远端 MCP URL 指向 `169.254.169.254`（含 `::ffff:169.254.169.254` 映射及 DNS 解析命中）等危险地址时，系统应拒绝请求且不发起上游连接。
- **MG-05（`nxgw_` 令牌一次性明文与吊销/越权拦截）**：当签发网关令牌时，系统应仅在 `201` 响应返回一次 `nxgw_` 明文并在库内只存 `SHA-256` 摘要；当持已吊销、已过期或伪造令牌调用 `POST /api/v1/mcp-gateway/rpc` 时应返回 `401`（零读体），当携带不匹配的 `X-Nexus-Project-Id` 跨工程请求时应返回 `403`。
- **MG-06（MCP JSON-RPC 代理、双向安检与审计事件）**：当外部客户端持有效 `nxgw_` 令牌调用 `/api/v1/mcp-gateway/rpc` 时，系统应按该令牌所属工程作用域返回生效 Skills（`prompts/list`、`prompts/get`）与带 `<serverSlug>__<toolName>` 命名空间的工具清单（`tools/list`），在 `tools/call` 时自动代填上游认证头、对入参命中凭据阻断外发、对上游返回命中私钥/令牌执行脱敏或阻断，并发射 `mcp-gateway.rpc.called` 事件进入 `EventLog`。

## 4. 任务卡 DAG 与范围划分

```mermaid
flowchart LR
  BASE["main 基线 (2fe1c57) + Wave 5A 0036 迁移序号衔接"]
  T127["T-0127 (mcp-gateway 后端与契约): 0037_skill_mcp_gateway.sql + modules/mcp-gateway + OpenHands 挂载端口 + 真 HTTP MCP 上游集成测试"]
  T128["T-0128 (web 前端与 E2E): /mcp-gateway 两级能力与令牌管理台 + mcpServers JSON 一键复制 + Playwright E2E"]
  BASE --> T127 --> T128
```

| 任务卡 | 依赖（`depends_on`） | 归属范围（`scope`） | 核心交付物 |
|---|---|---|---|
| **`T-0127`** | `[]` | `modules/mcp-gateway/**`、`modules/sessions/**`、`apps/api/**`、`packages/api-client/**` | 迁移 `0037_skill_mcp_gateway.sql`（`idx: 37`）、独立模块 `modules/mcp-gateway`（两级目录、AES-256-GCM 代持密钥、SSRF 防护、`nxgw_` 令牌、JSON-RPC 2.0 代理与双向 `inspection`）、组合根与 OpenHands `resolveProjectCapabilities` 接线、`pnpm contracts` 生成物、L1 契约/单测与起本地真 HTTP MCP 上游的 L2 集成测试 |
| **`T-0128`** | `["T-0127"]` | `apps/web/src/components/*sidebar*`、`apps/web/src/components/mcp-gateway/**`、`apps/web/src/routes/mcp-gateway.tsx`、`apps/web/src/routeTree.gen.ts`、`apps/web/src/lib/nav-perspective*`、`apps/web/src/lib/*mcp-gateway*`、`apps/web/playwright.config.ts`、`apps/web/e2e/*mcp-gateway*` | `研发中枢 -> 开发` 侧栏入口、`/mcp-gateway` 管理台（工程能力勾选与自定义、外部 AI `nxgw_` 令牌签发吊销、`mcpServers` JSON 配置片段一键复制、系统管理员「全局可信目录」页签，单文件全部 `≤ 300` 行）及 `apps/web/e2e/mcp-gateway.spec.ts` |

## 5. 非目标（本变更明确不做）

- **不在外部 `/rpc` 网关上代执行宿主机 `stdio` 子进程**：全局受控 `stdio` MCP 仅在平台本机常驻 OpenHands 会话启动时注入其 `mcp_config`，外部 BYOA JSON-RPC 网关仅代理经过 SSRF 校验的远端 `http` MCP 服务。
- **不在纯 `prod` 生产面暴露研发 MCP 网关**：生产面托管业务应用的模型推理继续走 `modules/ai-gateway`，与研发期的 `modules/mcp-gateway` 职责正交、物理隔离。
- **不引入任何新第三方 npm 依赖、不触碰 `docs/parity/routes.csv`**：加密、令牌摘要、恒时比对与免代理出站 HTTP 客户端全部基于 Node 24+ 标准库（`node:crypto`、`node:http`、`node:https`、`node:dns`）实现。
