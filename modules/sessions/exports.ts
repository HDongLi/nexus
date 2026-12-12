/**
 * 出口的转手清单（2026-12-02 T-0067 从 index.ts 挪出，只因为铁律 8 的行数上限：index.ts 423 行）。
 * 「模块只从 index.ts 出门」不变：index.ts 把这里的全部原样再转出去（export *），外面的人照旧只 import index.ts；
 * 这个文件不导出 createSessionsModule，装配仍在 index.ts。
 */
export { sessionsContract } from "./routes-contract.ts";
export { sessionsErrorCodes } from "./codes.ts";
export {
  MESSAGE_REDACTED,
  MESSAGE_SENT,
  RECEIPT_RECORDED,
  SANDBOX_CONFLICTED,
  SANDBOX_CREATED,
  SANDBOX_DISCARDED,
  SANDBOX_MERGED,
  SESSION_ARCHIVED,
  SESSION_CREATED,
  SESSION_STARTED,
  SESSION_STOPPED,
  payloadSchemas,
} from "./events.ts";
export { ruleInspection, SECRET_RULES, mergeHits } from "./inspection.ts";
export type { Inspection, InspectionHit, InspectionVerdict } from "./inspection.ts";
export { createSessionsRepo } from "./repo.ts";
export type {
  AttachmentRow,
  EntryRow,
  NewEntry,
  NewSandbox,
  ReceiptRow,
  SandboxPatch,
  SandboxRow,
  SessionRow,
  SessionsRepo,
} from "./repo.ts";
export {
  createSandbox,
  discardSandbox,
  reconcileSandboxes,
  type CreateSandboxResult,
  type DiscardResult,
} from "./sandboxes.ts";
export {
  computeSandboxState,
  describeSandbox,
  listSandboxes,
  sandboxBranch,
  type SandboxObservation,
} from "./sandbox-state.ts";
export {
  CONFLICT_INSTRUCTION,
  mergeCommitMessage,
  mergeSandbox,
  type MergeResult,
} from "./merge.ts";
export { toSandbox, type SandboxView } from "./views.ts";
// 助手管理（设计 04b，2026-12-02 T-0067）：视图、规则、种子、探测的常量给组合根与集成测试用。
export { toAssistantConfig, type AssistantConfig } from "./views.ts";
export {
  ASSISTANT_ADAPTERS,
  EFFORT_LEVELS,
  OPENHANDS_COMMAND_MESSAGE,
  SECRET_IN_ENV_MESSAGE,
  assistantIdAccepted,
  checkAssistant,
  credentialHit,
  type AssistantAdapter,
  type AssistantFields,
  type AssistantInput,
  type McpHttpServer,
  type McpServerConfig,
  type McpStdioServer,
} from "./assistant-rules.ts";
export {
  ASSISTANT_CREATED,
  ASSISTANT_UPDATED,
  ASSISTANT_DELETED,
  type AssistantUpdatedChanges,
} from "./events.ts";
export {
  PROBE_REASONS,
  PROBE_TEXT,
  PROBE_TIMEOUT_MS,
  type ProbeResult,
} from "./assistant-probe.ts";
export type { SeedOutcome } from "./assistant-seed.ts";
export { createAssistantRepo, type AssistantRepo } from "./repo-assistants.ts";
export type { AssistantService } from "./assistant-store.ts";
export type { AssistantPatch, AssistantRecord, NewAssistant } from "./repo.ts";
export { createSessionsService } from "./service.ts";
export type { SessionsService } from "./service.ts";
// 2026-11-29 第 5 片加盖（规格 Q-51、ADR 0006 决定 1；设计 05 第 1、6、8 条）：队列模块要的三样——
// 没有账号的调用方、两条只读查询、sandboxes 的表定义（队列的外键引用它，不伸进 schema.ts）。
export { PLATFORM, isPlatform, platformCaller } from "./actor.ts";
export type { Actor, PlatformCaller } from "./actor.ts";
export { sandboxSnapshot, sessionReceipts } from "./snapshot.ts";
export type { SandboxSnapshot } from "./snapshot.ts";
export { sandboxes } from "./schema.ts";
export { createSupervisor } from "./supervisor.ts";
export {
  buildAgentEnv,
  createSpawnLauncher,
  resolveExecutable,
  resolveLaunchCommand,
} from "./process.ts";
// 定时器的三样（TimerHandle、Timers、createRealTimers）2026-11-30 起从 @nexus/timers 拿，这里不再转出口（设计 06b）。
// 停止 2026-12-01（T-0065）起住在 stop.ts（收起要和它共用那一段，lifecycle.ts 贴着行数上限）；出口不变。
export { interruptSession, startSession, createSession } from "./lifecycle.ts";
export { stopSession } from "./stop.ts";
export { createArchiveExtractor } from "./workspace.ts";
export { STOP_GRACE_MS, createSessionsContext, findAssistant, truncateForEntry } from "./shared.ts";
export type {
  Caller,
  DeliveryItem,
  ExitReason,
  LaunchCause,
  LaunchedProcess,
  OpenhandsProjectCapabilities,
  OpenhandsRuntimeConfig,
  ProcessLauncher,
  SessionsDeps,
  SessionsLog,
  StreamMessage,
  Supervisor,
  WorkspaceExtractor,
} from "./shared.ts";
export {
  TASK_NAME_PATTERN,
  TASK_NAME_RULE,
  codepoints,
  sessionSchema,
  entrySchema,
  attachmentSchema,
  receiptSchema,
  assistantSchema,
  assistantConfigSchema,
  assistantAdapterSchema,
  mcpHttpServerSchema,
  mcpServerSchema,
  mcpStdioServerSchema,
  probeResultSchema,
  createAssistantRequest,
  updateAssistantRequest,
  assistantIdParam,
  projectStateSchema,
  inspectionSchema,
  sandboxSchema,
  sandboxStateSchema,
  createSandboxRequest,
  discardSandboxRequest,
} from "./schemas.ts";
export { isTalkSessionOfProject } from "./sandbox-handoff.ts";
export {
  startFakeOpenhandsServer,
  type FakeOpenhandsConversation,
  type FakeOpenhandsOptions,
  type FakeOpenhandsRequest,
  type FakeOpenhandsServer,
  type FakeOpenhandsTurnBehavior,
  type FakeOpenhandsWsBehavior,
} from "./testing/fake-openhands-server.ts";
export type { SandboxState } from "./schemas.ts";
export { parseAgentLine, formatCommand, LineBuffer } from "./adapter.ts";
export type { AgentEvent, PlatformCommand } from "./adapter.ts";
export { createProjectLocks } from "./locks.ts";
export { mergeTempDir, sandboxWorktreeDir, SANDBOX_BRANCH_PREFIX } from "./shared.ts";
export type { ProjectLocks } from "./locks.ts";
// 2026-12-03 T-0095（设计 12 裁决 1 的 A，只增）：安检模块的事后问经组合根接到 onMessageInspected，输入的形状在这里。
export type { MessageInspected } from "./notify.ts";
// 2026-12-03 T-0095：安检模块把 sessions.message.redacted 投影成「最近的记录」里的一种，按这个形状收窄一次（形状只有一份）。
export type { MessageRedactedPayload } from "./events.ts";
