# 模块卡：统一 Skill 与 MCP 反向代理安全网关（mcp-gateway）

| 项 | 内容 |
|---|---|
| 名字 | `@nexus/mcp-gateway` |
| 一句话 | 两级确定性 Skill / MCP 能力目录、代持密钥加密、双阶段 SSRF 防护与外部 BYOA JSON-RPC 2.0 反向代理安全网关 |
| 日期 | 2026-12-11（Wave 5B `T-0127` 落地）；2026-12-12（Wave 7D `T-0137` + 迁移 `0042` 扩充客观物理可变性 `mutability` / `target_object_types` 与控制芯核护栏窄端口 `evaluateToolGuardrail`） |

## 职责

1. **两级确定性能力目录**：系统管理员维护全平台全局可信 `SKILL.md` 模板与全局 MCP 服务（远端 `http` 与仅限本机常驻 OpenHands 注入的受控 `stdio`）；系统管理员与本工程管理员按工程勾选全局能力、维护工程专属 `SKILL.md`（写入前经九类凭据同步扫描拦截硬编码私钥与令牌）及工程专属远端 `http` MCP 服务（三层硬禁工程级 `stdio`）。
2. **服务端代持密钥与双阶段 SSRF 防护**：上游 MCP 认证密钥经 `AES-256-GCM` 加密落库，所有管理面接口仅返回 `hasSecret` 与脱敏掩码 `secretMask`；远端 URL 执行注册期静态校验与出站 TCP 建连前 DNS `lookup` 双阶段 SSRF 校验（永久阻断 `169.254.169.254` / `::ffff:169.254.169.254` 与 `3xx` 重定向）。
3. **常驻 OpenHands 会话挂载**：提供 `resolveEffectiveCapabilities` 与进程内 `resolveOpenhandsCapabilities`，由组合根经可选窄端口注入 `modules/sessions`（两模块零互相 import），在首次创建与 `/resume` 唤醒两条路径自动并入工程生效 `skills` 与 `mcp_config`。
4. **面向外部自带 AI（BYOA）的 JSON-RPC 2.0 安全反向代理**：按工程签发作用域隔离的 `nxgw_` 令牌（一次性明文，库内仅存 `SHA-256` 摘要），在 `POST /api/v1/mcp-gateway/rpc` 提供 `initialize`、`notifications/*`（无 `id` 严格回 `202 Accepted` 空体）、`ping`、`prompts/list`、`prompts/get`、`tools/list`（`<serverSlug>__<toolName>` 命名空间）与 `tools/call`（内存代填认证头、入参凭据阻断、返回凭据递归脱敏/拦截）。

## 部署面与两级权限矩阵

- **部署面**：仅在 `NEXUS_FACE_MODE=all` 与 `NEXUS_FACE_MODE=dev` 下挂载；纯生产面（`NEXUS_FACE_MODE=prod`）整组路由与 `rpcGuard` 均不挂载，请求一律返回 `404`。
- **全局目录（`/api/v1/mcp-gateway/catalog*`）**：`GET` 允许系统管理员或任一工程管理员读取（纯普通用户回 `403`）；`POST/PATCH/DELETE` 仅系统管理员可调（`x-auth: "admin"`）。
- **工程装配与令牌（`/api/v1/mcp-gateway/projects/{projectId}*`）**：工程不可编辑回 `404 not_found`；可见但非系统管理员且非该工程管理员回 `403 mcp_gateway_forbidden`。

## 公开接口

- `createMcpGatewayModule(deps)` → `{ bindings, rpcGuard, service }`
- 契约源：`mcpGatewayContract`（18 条管理路由）与 `mcpGatewayRpcContract`（1 条 `public` Bearer JSON-RPC 路由）。

## 事件（`source = "mcp-gateway"`）

- `mcp-gateway.token.issued` / `mcp-gateway.token.revoked`：工程网关令牌签发与吊销审计；
- `mcp-gateway.rpc.called`：外部 BYOA 调用 `prompts/get` 与 `tools/call` 的结果、耗时与凭据命中类型审计（携带 `caseKey: "mcp-gateway:${projectId}"`，自动归入 `modules/literature` 工程案卷）；
- `mcp-gateway.catalog.{skill,server}.{upserted,deleted}`：全局可信目录变更；
- `mcp-gateway.project.{skill,server}.{upserted,deleted}` / `mcp-gateway.project.bindings.updated`：工程能力装配变更。

## 拥有的表（迁移 `0037_skill_mcp_gateway.sql`）

1. `mcp_gateway_global_skills`
2. `mcp_gateway_global_servers`（`CHECK (transport IN ('http', 'stdio'))`）
3. `mcp_gateway_project_skills`（`project_id REFERENCES projects(id) ON DELETE CASCADE`）
4. `mcp_gateway_project_servers`（`project_id REFERENCES projects(id) ON DELETE CASCADE`，`CHECK (transport = 'http')`）
5. `mcp_gateway_skill_bindings`（双 `ON DELETE CASCADE`）
6. `mcp_gateway_server_bindings`（双 `ON DELETE CASCADE`）
7. `mcp_gateway_tokens`（`project_id REFERENCES projects(id) ON DELETE CASCADE`，仅存 `token_hash` 与 `token_prefix`）

## 不做什么

- 不在外部 `/rpc` 网关上代执行任何宿主机 `stdio` 子进程（全局受控 `stdio` 仅注入本机常驻 OpenHands 会话）。
- 不在纯 `prod` 生产面暴露研发 MCP 网关（托管业务应用推理归 `modules/ai-gateway`）。
- 不跨模块共享事务，不直写其他模块库表，不与 `modules/sessions` 或 `modules/cybernetics` 互相 import；绝不私设工具权限白名单或独立审批表（一切 `allow / deny / require_approval` 裁决唯一归属 `modules/cybernetics`）。
