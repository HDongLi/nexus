# 设计 1A：常驻 OpenHands 适配器、讨论转沙盒接缝与 Skill/MCP 槽位（Slice 1A · `T-0113`）

| 项 | 内容 |
|---|---|
| 日期 | 2026-12-10 |
| 状态 | 定稿（供 `T-0113` 独立实现，与 `T-0114` 前端范围零重叠） |
| 依据 | [proposal.md](proposal.md)、[`docs/spec/ai-sessions.md`](../../spec/ai-sessions.md)（`A-01`–`A-78`）、[`design-04b`](../2026-11-26-dev-face/design-04b-assistants.md)、[`docs/architecture/workspace.dsl`](../../architecture/workspace.dsl) |

## 1. 运行时配置、可用性判定与 `probe` 探活契约

### 1.1 环境变量配置（新建 `apps/api/src/config-openhands.ts`）

为守住 `apps/api/src/config.ts`（现 248/400 行）行数预算，遵循 `config-preview-relay.ts` 先例拆分独立配置文件并在 `config.ts` 聚合（`NEXUS_FACE_MODE=prod` 下会话模块不挂载，零对外连接）：

| 环境变量 | 类型与默认值 | 校验规则与职责 |
|---|---|---|
| `NEXUS_OPENHANDS_SERVER_URL` | 可选 URL，缺省 `undefined`（空串按未配） | 若配置，启动时强制校验协议为 `http:` 或 `https:`，**主机名必须为本机回环**（`127.0.0.1`、`::1`、`[::1]`、`localhost`），禁带账密、查询串或片段；非回环地址启动即报错拒绝，防 SSRF 与跨机工作目录错位 |
| `NEXUS_OPENHANDS_API_KEY` | 可选字符串，缺省 `undefined`（空串按未配） | 若宿主机常驻 `OpenHands Agent Server` 启用了会话密钥，仅在后端进程内存持有并通过回环请求头 `X-Session-API-Key` 发送；**永不落库、不入响应、不入事件、不入日志** |
| `NEXUS_OPENHANDS_REQUEST_TIMEOUT_MS` | 整数 `1000..120000`，缺省 `15000` | 单次 REST 控制调用（建会话、续接、发消息、暂停、停止）硬超时 |
| `NEXUS_OPENHANDS_HEALTH_TIMEOUT_MS` | 整数 `200..10000`，缺省 `1500` | `isAssistantAvailable` 对回环 `/health` 的轻量存活检查超时 |

`SessionsDeps`（`modules/sessions/shared.ts`）与 `SessionsWiringInput`（`apps/api/src/sessions-module.ts`）同步只增可选注入项 `openhands?: { serverUrl?: string; apiKey?: string; requestTimeoutMs?: number; healthTimeoutMs?: number }`，供组合根接线与集成测试注入 Node 内存假服务的随机回环端口。

### 1.2 `GET /api/v1/assistants` 可用性与 `POST /api/v1/assistants/{assistantId}/probe` 契约

- **可用性 `isAssistantAvailable`（`modules/sessions/overview.ts`，严守 `A-07`/`A-09`）**：
  - `ndjson` 与 `claude-code` 保持 `resolveExecutable(command[0])` PATH 文件检查不变；
  - `openhands` **不查宿主机 PATH**（Linux CI 零 Python 依赖也能为真）：若 `deps.openhands?.serverUrl` 未配，立即回 `false`（零 IO）；若已配，经 `127.0.0.1` 免代理直连 `GET <serverUrl>/health`（超时 `healthTimeoutMs`），HTTP `200` 为 `true`，连接拒绝/超时/非 `200` 为 `false`。结果按 `${assistant.id}:${serverUrl}` 缓存（`true` 缓存 `60_000 ms`，`false` 缓存 `5_000 ms`，走注入时钟 `deps.now()`；调 `probeAssistant` 时主动刷新该键缓存），全程**零子进程、零 Git**。
- **管理员探活 `POST /api/v1/assistants/{assistantId}/probe`（`admin` 级，上界 `30s`，契约形状不变）**：
  - 走与真实会话同一套 `openhandsAdapter.connect`（`kind: "probe"`，`tools_mode: "none"`，`NEXUS_SESSION_CREDENTIAL: ""` 不铸回执凭据，工作目录指向临时空目录），握手就绪后发送 `PROBE_TEXT`（`"只回复一个字：好"`），收到 `turn_end` 后异步调 `DELETE <serverUrl>/api/conversations/{probeId}` 与清理临时空目录，不写库、不发事件。
  - 判定契约（响应恒 `200`，`reason` 严禁含 `PROJECTS_ROOT`/`DATA_DIR` 或堆栈原文，`A-06`）：
    - 通：`{ ok: true, latencyMs, reply }`（`reply` 截断至 200 码点）；
    - 未配 `NEXUS_OPENHANDS_SERVER_URL`：`{ ok: false, reason: "起不来：平台未配置 OpenHands 常驻服务地址" }`；
    - 回环连接拒绝或 `POST /api/conversations` 返回非 2xx：`{ ok: false, reason: "起不来：OpenHands 常驻服务不可达或拒绝请求" }`；
    - 30 秒内 WS 未握手就绪：`{ ok: false, reason: PROBE_REASONS.noReady }`；
    - 会话流返回 `execution_status: "error"` 或 `AgentErrorEvent`：`{ ok: false, reason: "代理连不上模型：<脱敏首行≤200码点>" }`；
    - 就绪发话后 30 秒未收到 `turn_end`：`{ ok: false, reason: PROBE_REASONS.noReply }`。

## 2. 适配器接缝与零依赖回环 HTTP/WS 客户端桥

### 2.1 `AssistantAdapter` 与规则扩展（`assistant-rules.ts`、`adapter.ts`、`adapters.ts`）

1. **`assistant-rules.ts`**：
   - `ASSISTANT_ADAPTERS = ["ndjson", "claude-code", "openhands"] as const`；
   - 当 `adapter === "openhands"` 时：`command` 可省（缺省归一为 `[]`），若显式传入非空数组回 `400`（`field: "command"`，理由：`"OpenHands 走平台常驻服务地址，命令必须留空"`，彻底封堵借 `command` 注入宿主机参数）；`resume` 缺省 `true`，若显式传 `false` 回 `400`（`field: "resume"`）；允许配置可选 `model`、`effort`、`env`（值过 `credentialHit` 9 类凭据安检）、`envNames`、`skills`、`mcpServers`。
2. **`adapter.ts` & `adapters.ts`**：
   - `Adapter["id"]` 扩为 `"ndjson" | "claude-code" | "openhands"`，`REGISTRY` 注册 `openhands: openhandsAdapter`；
   - `Adapter` 接口只增一个可选钩子 `connect?(input: AdapterConnectInput): LaunchedProcess`：
     - `ndjson` 与 `claude-code` 不实现 `connect`，`launch.ts` 与 `assistant-probe.ts` 原样调 `deps.launcher`（存量 CLI 与测试桩 100% 零改动）；
     - `openhands` 实现 `connect`，由 `openhands-bridge.ts` 返回进程内虚拟 `LaunchedProcess`（`pid: undefined`，`PassThrough` `stdout` 输出服务端事件 JSON 行，`writeLine` 接收平台命令，`requestExit` / `forceKill` 执行远端暂停与停止并触发 `onExit`），**零 OS 子进程开销**，且无缝复用 `launch.ts` / `supervisor.ts` / `agent-events.ts` 的凭据签发与吊销、就绪前排队（`A-13`）、60s 就绪超时（`A-14`）、60s 无响应提醒（`A-22`）、`resume_failed` 单次换号重起（`A-20`）与平台优雅关停（`A-64`）。

### 2.2 本机回环免代理协议桥（`openhands-bridge.ts` + `adapter-openhands.ts`）

- **100% 直连免代理与句柄零滞留**：使用 Node 原生 `node:http`（每会话独立 `new http.Agent({ keepAlive: true, maxSockets: 4 })`，在会话 `onExit` / `requestExit` / `forceKill` 及平台 `shutdown` 时显式调 `agent.destroy()` 立即回收空闲回环套接口，杜绝句柄滞留挂起进程）与 `node:net` RFC 6455 WebSocket 客户端（复用 `preview-relay` 同款掩码帧编解码约定），不经过全局 `fetch`，**完全免疫宿主机 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` 干扰**，`pnpm-lock.yaml` 零新增依赖。
- **会话生命周期与 `conversation_id` 续接协议**：
  1. **首次创建（`resume === undefined`）**：`POST <serverUrl>/api/conversations`，携带 `conversation_id: contextId`（即 `sessions.context_id` UUID）、`workspace: { workspace_type: "local", working_dir: cwd }`、`llm`（由 `assistant.model`、`effort` 及内存中按 `env` + `envNames` 解析出的模型路由变量组装，不传平台自有 `DATABASE_URL` 等变量，`A-26`）、`skills`（仓库自动发现 + 助手声明）、`mcp_config`（仅 `sandbox` 或管理员显式挂载的可信 MCP）、`agent: { tools_mode: kind === "sandbox" ? "full" : kind === "probe" ? "none" : "readonly", system_prompt_append }` 与 `session_env`（`NEXUS_API_BASE`、`NEXUS_SESSION_ID`、`NEXUS_SESSION_CREDENTIAL`）。非 2xx 一律按启动失败拒绝（绝不吞错）。
  2. **唤醒续聊（`resume !== undefined`，即 `session.lastSeq > 0`）**：`POST <serverUrl>/api/conversations/{resume}/resume`（兼容 `GET /api/conversations/{resume}` 核验存在后更新本次新抽出的 `working_dir` 与新签发的 32 字节 `NEXUS_SESSION_CREDENTIAL`）。若远端返回 `404` 或 `410`（如常驻服务重启过），桥向 `stdout` 推一行内部标记 `{"kind":"NexusResumeFailed"}`，解析器产出 `{ type: "resume_failed" }`，触发 `launch.ts:restartAfterResumeFailure` 自动落系统条目 `"接不上原来的对话，从这里重新开始。"`、刷新 `contextId` 并以新会话重起一次（`A-20`）。
  3. **实时事件流与就绪**：REST 成功后立即连接 `ws://<loopback>/sockets/events/{conversationId}`；完成 `101 Switching Protocols` 并收到首帧状态同步后产出 `{ type: "ready" }`。
  4. **发消息（`PlatformCommand` `message`）**：`POST <serverUrl>/api/conversations/{conversationId}/events`，请求体 `{ role: "user", content: [{ type: "text", text }], run: true }`（带附件时仅在发往代理的电文尾部附存储路径清单，库内 `session_entries` 绝不存路径，`A-42`；且下游 `summarizeAction` 与错误摘要脱敏同步遮蔽 `cwd`/`PROJECTS_ROOT` 与附件根 `DATA_DIR`）。
  5. **主动 `interrupt` 与 `stop`**：
     - **`interrupt`（打断本轮，`A-18`）**：桥收到 `interrupt` 命令后调 `POST <serverUrl>/api/conversations/{conversationId}/pause`；远端中止当前推理/工具循环并推 `paused` 状态，WS 保持连接，会话维持 `status: "running"`、`working: false`，下次发消息带 `run: true` 原地续跑；
     - **`stop`（停止会话，`A-17`/`A-64`）**：`interruptBeforeStop: true`——若当前 `working` 先发 `POST .../pause` 立即掐断上游模型流省 token，随后关闭 WS 并调 `POST <serverUrl>/api/conversations/{conversationId}/stop`（释放执行器内存但保留 `conversation_id` 供隔天 `resume`；仅 `probe` 调 `DELETE`），触发 `onExit(0)` 走 `supervisor.ts:finalize` 删凭据、收临时目录。

### 2.3 OpenHands 事件流到 `AgentEvent` 逐类映射表

| OpenHands 事件帧（`kind`） | 关键字段与触发条件 | 映射出的 `AgentEvent[]` | 落库条目 / 状态副作用 |
|---|---|---|---|
| WS `101` + 首帧 `ConversationStateUpdateEvent` | `execution_status` 为 `idle` / `running` / `paused` | `[{ type: "ready" }]` | `status → "running"`，发 `sessions.session.started`，按序投递 `pending` 队列（`A-13`） |
| `ConversationStateUpdateEvent` | `execution_status === "running"`（且当前 `!inTurn`） | `[{ type: "turn_start" }]` | `working → true`，清除 60s 未响应提醒定时器（`A-16`、`A-22`） |
| `ActionEvent`（`source: "agent"`） | 含可选 `thought`、`tool_name`、`tool_call_id`、`action` | ① `thought` 非空先出 `{ type: "thinking", text: thought }`<br>② `{ type: "tool_call", tool: tool_name, callId: tool_call_id, text: summarizeAction(tool_name, action, cwd, dataDir) }`（若 `!inTurn` 前置补 `turn_start`） | 落 `thinking` 与 `tool_call` 条目；**`text` 为平台派生的 ≤ 200 码点单行脱敏摘要**：文件读写改工具经 `relativize(path, cwd)` 转相对路径，命中 `DATA_DIR` 附件路径统一脱敏为 `<attachment>/文件名`，命令执行取脱敏首行，彻底杜绝 `PROJECTS_ROOT`/`DATA_DIR` 外泄（`A-06`、`A-42`） |
| `ObservationEvent` | 含 `tool_call_id` 与 `observation` / `content` | `[{ type: "tool_result", callId: tool_call_id, text }]` | 按 `callId` 配对落 `tool_result` 条目，原文逐码点保留（`A-34`），超 32000 码点带标截断（`A-35`） |
| `MessageEvent`（`source: "agent"`） | `llm_message.content` 文本块（含可选 `reasoning_content`） | 可选 `thinking` + `[{ type: "text", text }]`（若 `!inTurn` 前置补 `turn_start`） | 逐码点原样落 `assistant` 条目（`A-34`） |
| `MessageEvent`（`source: "user"`） | 服务端回显的用户输入 | `[]`（丢弃） | 用户消息已在投递前同事务落库（`A-28`），防重复气泡 |
| `StreamingDeltaEvent` | 逐 token 增量碎片 | `[]`（忽略，按完整块落库） | 与 `adapter-claude.ts` 一致，保障 `A-34` 完整性与零重复 |
| `PauseEvent` 或状态更新 `paused` / `idle` / `finished` | 本轮完成或被打断暂停 | `[{ type: "turn_end" }]` | `working → false`（`A-16`、`A-18`） |
| `AgentErrorEvent` 或状态更新 `error` / `stuck` | 带 `tool_call_id` 为工具级报错；无 `tool_call_id` 为回合级故障 | 工具级：`tool_result`；回合级：`[{ type: "notice", text: "代理报错：<脱敏首行≤200码点>", error: true }, { type: "turn_end" }]` | 落系统提示并翻 `working → false`；`probe` 捕获 `error: true` 报模型不通 |
| `Condensation` / 未知内部事件 | 内部压缩或未登记 `kind` | `[]`（未知 `kind` 每会话仅记一次结构化日志） | 不污染 `session_entries` |

### 2.4 32 字节一次性回执令牌与 6 键回执协议注入

- **沙盒会话（`kind === "sandbox"`）**：`launch.ts` 每次拉起铸造 32 字节 `base64url` 凭据（库内仅存 SHA-256，进程停即删，`A-25`），经 `session_env` 注入 `NEXUS_API_BASE`、`NEXUS_SESSION_ID`、`NEXUS_SESSION_CREDENTIAL`，并由 `adapter-openhands.ts` 在 `agent.system_prompt_append` 注入与 `modules/queue/prompts.ts` 同源的 6 键回执协议提示（`POST /api/v1/receipts`，`Authorization: Bearer $NEXUS_SESSION_CREDENTIAL`，严格 `{ status, report, asks?, emits?, text?, audience? }`，4xx 按原因修正重交、严禁在回复正文回显凭据值）。由此**手动新建沙盒与队列派发沙盒双路均稳定产出 6 键回执**。
- **说会话（`kind === "main" | "chat"`）**：`tools_mode: "readonly"`（仅开放只读浏览与检索工具，禁 `bash`/写文件），不注入写仓指令。

## 3. 双通道工作目录物理隔离

| 通道 | 会话 `kind` | 工作目录落点与准备方式 | 生命周期与代码主干安全保障 |
|---|---|---|---|
| **通道一：长保留问答** | `main`、`chat` | `PROJECTS_ROOT/.workspaces/<sessionId>`，由 `createArchiveExtractor`（`git archive` + `tar`）抽取默认分支 `main` 当刻 HEAD 纯目录，**不含 `.git`**（`A-15`） | `readonly` 工具白名单 + 无 `.git` 双重隔离，绝不污染主干；会话停止或空闲退出时在 `supervisor.ts:finalize` 自动 `rm -rf` 清理目录（严守 `done` 在 `rm` 后兑现铁律）；轨迹永久保存在 Postgres `session_entries`，再次发消息自动抽新快照并凭 `context_id`（`conversation_id`）唤醒常驻 OpenHands 续聊（`A-20`/`A-23`） |
| **通道二：改码沙盒** | `sandbox` | `PROJECTS_ROOT/.sandboxes/<projectId>/<task>`，由 `git worktree add -b nexus-task/<task>` 基于 `main` HEAD 创建真实工作树（`A-44`） | 会话进程停止不摘树；完工后走 `merge.ts` 工程锁内七步协议（前置查 → 临时树 `.merge/<sandboxId>` `--no-ff` 备料 → 冲突撤回并自动派解冲突指令 → `update-ref` CAS 落锤 → 同事务记账失败反向拨回 → `ctx.notifyMerged` 唤醒 `deploy.onMerged` 自动发布 → 干净树自动摘除回收，`A-49..A-55`） |

## 4. 「按当前讨论新建沙盒施工」后端契约接缝（`sourceSessionId`）

核对既有 `sessions` 与 `queue` 契约后，为支撑通道一讨论一键转化为通道二沙盒/任务并沉淀可追溯因果链（供前端工位卡回跳讨论及后续文献馆归卷），采用**纯增量可选字段**扩展：

1. **数据库迁移 `apps/api/drizzle/0030_openhands_adapter.sql`**（单文件一次到位）：
   ```sql
   ALTER TABLE "assistants" DROP CONSTRAINT "assistants_adapter_check";
   ALTER TABLE "assistants" ADD CONSTRAINT "assistants_adapter_check"
     CHECK ("adapter" IN ('ndjson', 'claude-code', 'openhands'));
   ALTER TABLE "assistants" ADD COLUMN "skills" jsonb DEFAULT '[]'::jsonb NOT NULL;
   ALTER TABLE "assistants" ADD COLUMN "mcp_servers" jsonb DEFAULT '[]'::jsonb NOT NULL;
   ALTER TABLE "sandboxes" ADD COLUMN "source_session_id" uuid;
   ALTER TABLE "queue_tasks" ADD COLUMN "source_session_id" uuid;
   ```
   （两列 `source_session_id` 均追加在表尾、不建外键约束，遵循 `schema.ts` 既有 `created_by_id` / `merged_by_id` 约定，不阻碍会话收起或账号清理。）
2. **精确 Zod Schema 与路由变更（访问级别不变，均为 `user` + `cookieSession`）**：
   - **`POST /api/v1/projects/{projectId}/sandboxes`**（`modules/sessions/schemas.ts`）：
     - `createSandboxRequest` 新增 `sourceSessionId: uuid.optional()`；
     - `sandboxSchema`（及 `GET .../sandboxes`、`POST .../merge` 返回体）新增 `sourceSessionId: uuid.nullable().optional()`（`toSandbox` 恒回 `row.sourceSessionId`）；
     - 校验规则（拆入新文件 `modules/sessions/sandbox-handoff.ts`，避免 `sandboxes.ts` 389 行触顶）：若传入 `sourceSessionId`，在同工程下查 `sessions` 表，必须存在、`projectId` 相等且 `kind` 为 `"main"` 或 `"chat"`，否则回 `400 invalid_request`（不区分跨工程或不存在，零枚举泄露）；
     - 事件 `sessions.sandbox.created`（`modules/sessions/events.ts`）payload 新增 `sourceSessionId: id.optional()`（仅非空时携带，存量测试零影响）。
   - **`POST /api/v1/projects/{projectId}/queue/tasks`**（`modules/queue/schemas.ts`）：
     - `enqueueTaskRequest` 新增 `sourceSessionId: uuid.optional()`（`modules/batch-dispatch` 仅取 `.shape.text` 与 `.shape.dedupeKey`，天然不受影响）；
     - `taskSchema` 新增 `sourceSessionId: uuid.nullable().optional()`（`toTask` 恒回 `row.sourceSessionId`）；
     - `modules/sessions` 出口只增只读校验方法 `isTalkSessionOfProject(projectId, sessionId): Promise<boolean>`，由组合根注入 `modules/queue`：入队带 `sourceSessionId` 不合法时回 `400 invalid_request`；派发器 `dispatch.ts` 调 `sessions.createSandbox` 时原样透传 `sourceSessionId`。
   - **`pnpm contracts` 零跨界编译保障**：新响应字段在 Zod Schema 中标记 `.optional()`（运行时恒序列化输出），重生成 `packages/api-client` 后，存量 `apps/web/src/lib/*.test.ts` 中的严格字面量测试夹具无需修改即可 100% 通过 `pnpm gate:l1` 全仓 `tsc`，确保 `T-0113` 无需触碰 `apps/web/**`。

## 5. `Skill / MCP` 声明槽位预留与安全红线

### 5.1 `assistants` 契约增量与纯数据 Schema 拆分（仅 `admin` 级管理路由，`GET /api/v1/assistants` 三键清单不变）

鉴于 `modules/sessions/schemas.ts` 现已 `375 / 400` 行，为严守单文件 400 行硬上限与铁律 5（纯数据、零数据库依赖），新建 **`modules/sessions/assistant-schemas.ts`**（仅依赖 `zod` 与 `./assistant-rules.ts`）承接全部助手 Schema（`assistantSchema`、`assistantListSchema`、`mcp*Schema`、`assistantConfigSchema`、`createAssistantRequest`、`updateAssistantRequest`、`assistantProbeSchema`、`assistantConfigListSchema`），由 `schemas.ts` 统一再导出，使 `schemas.ts` 回落至 `~265` 行：

```ts
export const mcpStdioServerSchema = z.strictObject({
  name: z.string().regex(TASK_NAME_PATTERN, TASK_NAME_RULE),
  transport: z.literal("stdio"),
  command: singleLine("命令不含控制字符").min(1).max(1024),
  args: z.array(singleLine("参数不含控制字符").min(1).max(1024)).max(32).optional(),
  env: z.record(envName, singleLine("环境变量值不含控制字符")).optional(),
  envNames: z.array(envName).max(32).optional(),
});

export const mcpHttpServerSchema = z.strictObject({
  name: z.string().regex(TASK_NAME_PATTERN, TASK_NAME_RULE),
  transport: z.enum(["http", "sse"]),
  url: singleLine("地址不含控制字符").url(),
  /** 可选：从平台服务账号环境按名读取 Bearer 令牌，库内绝不存密钥值。 */
  authEnvName: envName.optional(),
});

export const mcpServerSchema = z.discriminatedUnion("transport", [
  mcpStdioServerSchema,
  mcpHttpServerSchema,
]);
```

- `createAssistantRequest`、`updateAssistantRequest`、`assistantConfigSchema` 新增 `skills: z.array(z.string().regex(TASK_NAME_PATTERN)).max(32).optional()` 与 `mcpServers: z.array(mcpServerSchema).max(16).optional()`（字段名不含 `root|path|dir|folder|repo`，100% 满足 `sessions-assistants-contract.test.ts` 字段命名守卫）；
- `ndjson` 与 `claude-code` 传入非空 `skills` 或 `mcpServers` 时回 `400` 明说仅 `openhands` 支持；`events.ts` 的 `assistantUpdatedPayload.changes` 只增 `skills` 与 `mcpServers` 的 `{ changed: true }` 标记（不记内容，`A-68`）。

### 5.2 仓库技能自动识别与三道硬安全红线（`modules/sessions/openhands-skills.ts`）

1. **自动识别仓库 `AGENTS.md` 与 `.agents/skills/`**：拉起 OpenHands 会话前，异步扫描当前工作目录（`.workspaces/<sessionId>` 或 `.sandboxes/<projectId>/<task>`）下的根 `AGENTS.md`（上限 `128 KiB`）及 `.agents/skills/<skillName>/SKILL.md`（至多 32 项，单项上限 `64 KiB`；若 `assistant.skills` 非空则按白名单过滤，为空则默认挂载全部合规项），作为声明式 `skills` 注入 `POST /api/conversations`。所有读取先经 `realpath` 校验目标真实路径严格位于工作目录根内，阻断符号链接越界读取宿主机文件。
2. **严守宿主机 `stdio` 仅系统管理员可配红线**：`user` 级会话、沙盒、消息与队列路由零 `mcpServers` 入参；**严禁扫描或自动加载工程仓库内的 `.mcp.json` 或任何可执行钩子**；宿主机 `stdio` MCP 唯一合法来源是系统管理员经 `admin` 级路由写入 `assistants.mcp_servers` 的受控条目。
3. **数据库零明文密钥红线**：`mcpStdioServerSchema.env` 的每个值均过 `credentialHit` 9 类凭据安检（命中即回 `400` `SECRET_IN_ENV_MESSAGE`）；`http`/`sse` URL 禁带 `username:password`；所有敏感令牌一律走 `envNames` / `authEnvName` 在拉起那一刻从宿主机服务进程环境按名注入内存。

## 6. 真假同契约测试（`A-27`）、存量契约单测同步与文件行数预算

1. **存量 OpenAPI 契约单测同步（`T-0113` `apps/api/**` 范围内必改 3 处）**：
   - `apps/api/src/sessions-assistants-contract.test.ts`：`CONFIG_KEYS` 扩为 15 键（增 `mcpServers`、`skills`），`requiredOf(configSchema())` 仍断言既有 13 个必填键（两新键标 `.optional()` 不进 `required`）；`adapter.enum` 扩为 `["ndjson", "claude-code", "openhands"]`；`PATCHABLE_KEYS` 扩为 11 键；
   - `apps/api/src/sessions-contract.test.ts`（现 377 行，仅原地扩数组元素，新断言律入新文件防超 400 行）：`sandboxCreate` 请求体键扩为 `["assistant", "sourceSessionId", "task"]`；`Sandbox` 响应键扩为 16 键（增 `"sourceSessionId"`，`requiredOf` 保持原 15 键）；
   - `apps/api/src/queue-contract.test.ts`：`O.enqueue()` 请求体键扩为 `["dedupeKey", "priority", "sourceSessionId", "text"]`；`TASK_KEYS` 扩为 18 键（增 `"sourceSessionId"`，`requiredOf` 保持原 17 键）。
2. **录制样本契约单测（`modules/sessions/adapter-openhands.test.ts` & `openhands-skills.test.ts`）**：
   - 表驱动覆盖 OpenHands 真实事件帧序列 → `AgentEvent[]` 精确相等、`ActionEvent` 路径经 `relativize` 与 `DATA_DIR` 双重脱敏、`MessageEvent(source="user")` 去重、`StreamingDeltaEvent` 忽略、`error`/`stuck` 映射、`AGENTS.md` 与 `.agents/skills/` 发现及符号链接越界拒读。
3. **Node 内存假 `OpenHands Agent Server` 与集成测试（`modules/sessions/testing/fake-openhands-server.ts` + `apps/api/src/sessions-openhands.integration.test.ts`）**：
   - 基于 `node:http` + `node:net` 在 `127.0.0.1` 启动内存假服务端，严格实现与真实服务一致的契约（`/health` `200`、非 2xx 拒绝、会话状态机、WS 事件广播、持一次性凭据回调 `POST /api/v1/receipts`）；同文件对齐 `fake-model-layer.ts` / `fake-upstream.ts` 惯例支持 `node fake-openhands-server.ts` 独立拉起（读 `FAKE_OPENHANDS_PORT` 监听 `127.0.0.1`），供 `T-0114` Playwright `webServer` 直接托管；
   - 集成测试全覆盖 6 大场景（Linux CI 零 Python 依赖 100% 跑通）：① `probe` 通与各类失败脱敏人话；② `main`/`chat` 问答回合、工具调用相对路径摘要与停止后 `.workspaces/<id>` 自动清理；③ 停止后再发消息凭 `conversation_id` 自动唤醒 `resume` 续聊及远端 `404` 换号重起；④ 长回合主动 `interrupt`（pause 保持 running）与 `stop`；⑤ `sandbox` 持 32 字节一次性令牌打 `POST /api/v1/receipts` 6 键回执落库 + 七步 CAS 合入 + `onMerged` 回调；⑥ `sourceSessionId` 同工程校验与跨工程 `400` 拦截、远端 `500`/`422` 非 2xx 拒绝。

| 新增 / 修改核心文件 | 动作 | 预估行数（上限 400 / `service.ts` 300） |
|---|---|---:|
| `apps/api/drizzle/0030_openhands_adapter.sql` | 新建 | ~20 |
| `apps/api/src/config-openhands.ts` | 新建 | ~85 |
| `modules/sessions/assistant-schemas.ts` | 新建（从 `schemas.ts` 拆出助手纯数据 Schema） | ~145 |
| `modules/sessions/adapter-openhands.ts` | 新建 | ~240 |
| `modules/sessions/openhands-bridge.ts` | 新建 | ~280 |
| `modules/sessions/openhands-skills.ts` | 新建 | ~130 |
| `modules/sessions/sandbox-handoff.ts` | 新建 | ~85 |
| `modules/sessions/testing/fake-openhands-server.ts` | 新建 | ~265 |
| `modules/sessions/assistant-rules.ts` | 修改 | ~265 |
| `modules/sessions/schemas.ts` | 修改（拆出助手 Schema 后大幅瘦身） | ~265 |
| `modules/sessions/sandboxes.ts` | 修改（拆出校验辅助） | ~375 |
| `modules/sessions/service.ts` | 修改（仅补 1 行只读出口） | ~294（≤ 300） |
| `apps/api/src/sessions-assistants-contract.test.ts` | 修改 | ~245 |
| `apps/api/src/sessions-contract.test.ts` | 修改（仅原地扩键集元素） | ~381 |
| `apps/api/src/queue-contract.test.ts` | 修改 | ~225 |
| `apps/api/src/sessions-openhands.integration.test.ts` | 新建 | ~290 |
