import {
  cleanupAttachments,
  uploadAttachment,
  type UploadRequest,
  type UploadResult,
} from "./attachments.ts";
import {
  createSession,
  interruptSession,
  startSession,
  type CreateSessionResult,
  type InterruptResult,
  type SessionResult,
  type StartSessionResult,
} from "./lifecycle.ts";
import {
  listAssistants,
  getSession,
  listSessions,
  overview,
  projectDeletionCheck,
} from "./overview.ts";
import { archiveSession, type ArchiveSessionResult } from "./archive.ts";
import { reconcileArchivesAtBoot } from "./reconcile.ts";
import { stopSession } from "./stop.ts";
import { createProjectLocks } from "./locks.ts";
import { readTranscript, sendMessage, type SendMessageResult } from "./messages.ts";
import { appendSystemEntry as appendNotice, type AppendNoticeResult } from "./notice.ts";
import {
  createReceipt,
  listReceipts,
  type CreateReceiptResult,
  type ReceiptInput,
  type ReceiptPage,
} from "./receipts.ts";
import {
  createSandbox,
  discardSandbox,
  reconcileSandboxes,
  type CreateSandboxResult,
  type DiscardResult,
} from "./sandboxes.ts";
import { listSandboxes } from "./sandbox-state.ts";
import { isTalkSessionOfProject } from "./sandbox-handoff.ts";
import { destroyAllOpenhandsAgents } from "./openhands-bridge.ts";
import { mergeSandbox, type MergeResult } from "./merge.ts";
import { sandboxSnapshot, sessionReceipts } from "./snapshot.ts";
import type { SandboxSnapshot } from "./snapshot.ts";
import type { ReceiptRow } from "./repo.ts";
import type { Actor, PlatformCaller } from "./actor.ts";
import { createAssistantService, type AssistantService } from "./assistant-store.ts";
import {
  ATTACHMENT_CLEANUP_INTERVAL_MS,
  createSessionsContext,
  type Caller,
  type ResolvedDeps,
  type SessionsContext,
  type StreamMessage,
  type Supervisor,
} from "./shared.ts";
import type { TimerHandle } from "@nexus/timers";
import type { EntryRow, SessionRow } from "./repo.ts";
import type { SandboxView } from "./views.ts";

/**
 * 会话模块的门面（设计 04「文件怎么分」）：所有用例的入口，只做分派。
 * 业务规则在 lifecycle / messages / attachments / overview / receipts / supervisor 里；
 * 这一行到 300 行是上限，超了就拆，不调限额（铁律 8）。
 *
 * 2026-11-29 第 5 片加盖（规格 Q-51、设计 05「会话模块要加的几样」第 2、6 条）：队列模块要调的六个用例
 * （建沙盒、发消息、停会话、合入、废弃、清单）第一个参数放宽成 Actor——人照旧，平台自己（没有账号）也认；
 * 另加两条只读查询（沙盒快照、会话回执）。都是只增不改：传 Caller 的调用方不用动。
 */
export interface SessionsService extends AssistantService {
  listAssistants(): Promise<Array<{ id: string; name: string; available: boolean }>>;
  overview(caller: Caller): Promise<Awaited<ReturnType<typeof overview>>>;
  getSession(caller: Caller, projectId: string, sessionId: string): Promise<SessionRow | undefined>;
  listSessions(caller: Caller, projectId: string): Promise<SessionRow[] | undefined>;
  createSession(
    caller: Caller,
    projectId: string,
    input: {
      kind: "main" | "chat";
      name?: string | undefined;
      assistant?: string | undefined;
    },
    traceId: string | undefined,
  ): Promise<CreateSessionResult>;
  startSession(
    caller: Caller,
    projectId: string,
    sessionId: string,
    input: { assistant?: string | undefined; reset?: boolean | undefined },
    traceId: string | undefined,
  ): Promise<StartSessionResult>;
  stopSession(
    actor: Actor,
    projectId: string,
    sessionId: string,
    traceId: string | undefined,
  ): Promise<SessionResult>;
  /**
   * 收起一个聊天位（2026-12-01 T-0065，规格 A-75 到 A-77）：从清单里收起，记录和轨迹留着；在跑的先停。
   * 主会话、沙盒会话不收（409）；已经收起的回原样。只有人走路由调它——队列没有「收起」这件事。
   */
  archiveSession(
    caller: Caller,
    projectId: string,
    sessionId: string,
    traceId: string | undefined,
  ): Promise<ArchiveSessionResult>;
  interruptSession(caller: Caller, projectId: string, sessionId: string): Promise<InterruptResult>;
  sendMessage(
    actor: Actor,
    projectId: string,
    sessionId: string,
    input: { text: string; attachmentIds?: string[] | undefined },
    traceId: string | undefined,
  ): Promise<SendMessageResult>;
  /** 给会话追加一条系统条目（规格 IN-37；2026-12-03 T-0095 只增）：只收「平台自己」，不挂路由、不发事件。 */
  appendSystemEntry(
    actor: PlatformCaller,
    sessionId: string,
    text: string,
  ): Promise<AppendNoticeResult>;
  readTranscript(
    caller: Caller,
    projectId: string,
    sessionId: string,
    query: {
      after?: number | undefined;
      before?: number | undefined;
      limit?: number | undefined;
    },
  ): Promise<Awaited<ReturnType<typeof readTranscript>>>;
  uploadAttachment(request: UploadRequest): Promise<UploadResult>;
  /** 建沙盒（A-44…A-46）：配额前置查、幂等与续挂；201 时会话已经拉起。平台建的创建人是空（Q-19）。 */
  createSandbox(
    actor: Actor,
    projectId: string,
    input: { task: string; assistant?: string | undefined; sourceSessionId?: string | undefined },
    traceId: string | undefined,
  ): Promise<CreateSandboxResult>;
  /** 校验 sourceSessionId 是否为同工程 main/chat 会话（2026-12-10 T-0113 §4，只读库）。 */
  isTalkSessionOfProject(projectId: string, sessionId: string): Promise<boolean>;
  /** 清单（A-47）：状态现算九态；看不见的工程回 undefined。 */
  listSandboxes(actor: Actor, projectId: string): Promise<SandboxView[] | undefined>;
  /** 合入协议（A-49…A-55）：工程锁内七步；冲突回 409 带派单结果。 */
  mergeSandbox(
    actor: Actor,
    projectId: string,
    sandboxId: string,
    traceId: string | undefined,
  ): Promise<MergeResult>;
  /** 废弃（A-57、A-58）：幂等、先判强制闸、过了闸再强杀进程、杀完再数一遍；force 旁路（2026-11-30 T-0042 改的次序）。 */
  discardSandbox(
    actor: Actor,
    projectId: string,
    sandboxId: string,
    input: { force?: boolean | undefined },
    traceId: string | undefined,
  ): Promise<DiscardResult>;
  /** 沙盒与会话当前状态（2026-11-29 第 5 片加盖，规格 Q-51）：只读库、不跑 git、不判可见性。 */
  sandboxSnapshot(sandboxId: string): Promise<SandboxSnapshot | undefined>;
  /** 一个会话在某个序号之后的回执，升序、至多 limit 条（规格 Q-33、Q-51）：只读库。 */
  sessionReceipts(sessionId: string, after: number, limit: number): Promise<ReceiptRow[]>;
  /** 删除工程前的一句只读查询（2026-12-02，设计 08）：没结束的会话几个、在役的沙盒几个。 */
  projectDeletionCheck(
    projectId: string,
  ): Promise<{ runningSessions: number; activeSandboxes: number }>;
  createReceipt(
    input: { authorization: string | undefined; body: ReceiptInput },
    traceId: string | undefined,
  ): Promise<CreateReceiptResult>;
  listReceipts(
    caller: Caller,
    query: {
      after?: number | undefined;
      audience?: "user" | "platform" | undefined;
      projectId?: string | undefined;
    },
  ): Promise<ReceiptPage>;
  /** SSE 流：先补 after 之后的条目，再订阅新的（设计 04「契约」第十八条）。 */
  streamSnapshot(
    caller: Caller,
    projectId: string,
    sessionId: string,
    after: number,
  ): Promise<{ session: SessionRow; entries: EntryRow[] } | undefined>;
  subscribeStream(sessionId: string, listener: (message: StreamMessage) => void): () => void;
  /** 启动对账（A-65、A-66、A-78、A-59）：会话半边、收起补账、沙盒残枝、合入临时树。 */
  reconcileAtBoot(): Promise<void>;
  /** 一轮附件自净（A-43）。启动时一遍；之后由定时器叫。 */
  runAttachmentCleanup(): Promise<void>;
  /** 附件自净的定时器（A-43：定时做，后台任务，不在任何请求的路上）。 */
  startAttachmentCleanupTimer(): void;
  /** 平台关停：请每个代理退出（10 秒宽限，强杀），清掉自己的定时器（A-64）。 */
  shutdown(): Promise<void>;
}

export function createSessionsService(deps: ResolvedDeps, supervisor: Supervisor): SessionsService {
  const ctx: SessionsContext = createSessionsContext(deps);
  // 工程级的合入/废弃（和建沙盒的备料）互斥锁：进程内按工程排队（设计 04「沙盒与合入」第 1 步）。
  const locks = createProjectLocks();
  let cleanupTimer: TimerHandle | undefined;
  const runCleanup = async (): Promise<void> => {
    const { removed } = await cleanupAttachments(ctx);
    if (removed > 0) deps.log.info?.({ removed }, "附件自净清掉了一批");
  };
  // 自拨的循环：跑完一轮再约下一轮，不用 setInterval——跑久了不会叠拍。
  const scheduleCleanup = (): void => {
    cleanupTimer = deps.timers.set(() => {
      void runCleanup()
        .catch((err: unknown) => {
          deps.log.error({ err }, "附件自净这一轮没有跑完");
        })
        .finally(scheduleCleanup);
    }, ATTACHMENT_CLEANUP_INTERVAL_MS);
  };

  const service: SessionsService = {
    listAssistants: () => listAssistants(deps),
    // 助手管理的六个方法在 assistant-store.ts（2026-12-02 T-0067；只因为这里的行数上限）。
    ...createAssistantService(deps, ctx),
    overview: (caller) => overview(ctx, caller),
    getSession: (caller, projectId, sessionId) => getSession(ctx, caller, projectId, sessionId),
    listSessions: (caller, projectId) => listSessions(ctx, caller, projectId),
    createSession: (caller, projectId, input, traceId) =>
      createSession(ctx, caller, projectId, input, traceId),
    startSession: (caller, projectId, sessionId, input, traceId) =>
      startSession(ctx, supervisor, caller, projectId, sessionId, input, traceId),
    stopSession: (actor, projectId, sessionId, traceId) =>
      stopSession(ctx, supervisor, actor, projectId, sessionId, traceId),
    archiveSession: (caller, projectId, sessionId, traceId) =>
      archiveSession(ctx, supervisor, caller, projectId, sessionId, traceId),
    interruptSession: (caller, projectId, sessionId) =>
      interruptSession(ctx, supervisor, caller, projectId, sessionId),
    sendMessage: (actor, projectId, sessionId, input, traceId) =>
      sendMessage(ctx, supervisor, actor, projectId, sessionId, input, traceId),
    appendSystemEntry: (actor, sessionId, text) =>
      appendNotice(ctx, supervisor, actor, sessionId, text),
    readTranscript: (caller, projectId, sessionId, query) =>
      readTranscript(ctx, caller, projectId, sessionId, query),
    uploadAttachment: (request) => uploadAttachment(ctx, request),
    createSandbox: (actor, projectId, input, traceId) =>
      createSandbox(ctx, supervisor, locks, actor, projectId, input, traceId),
    isTalkSessionOfProject: (projectId, sessionId) =>
      isTalkSessionOfProject(ctx, projectId, sessionId),
    listSandboxes: (actor, projectId) => listSandboxes(ctx, actor, projectId),
    mergeSandbox: (actor, projectId, sandboxId, traceId) =>
      mergeSandbox({ ctx, supervisor, locks }, actor, projectId, sandboxId, traceId),
    discardSandbox: (actor, projectId, sandboxId, input, traceId) =>
      discardSandbox(ctx, supervisor, locks, actor, projectId, sandboxId, input, traceId),
    sandboxSnapshot: (sandboxId) => sandboxSnapshot(ctx, sandboxId),
    sessionReceipts: (sessionId, after, limit) => sessionReceipts(ctx, sessionId, after, limit),
    projectDeletionCheck: (projectId) => projectDeletionCheck(ctx, projectId),
    createReceipt: (input, traceId) => createReceipt(ctx, input, traceId),
    listReceipts: (caller, query) => listReceipts(ctx, caller, query),
    async streamSnapshot(caller, projectId, sessionId, after) {
      const session = await getSession(ctx, caller, projectId, sessionId);
      if (session === undefined) return undefined;
      const entries = await deps.repo.entriesAfter(deps.db, sessionId, after, 200);
      return { session, entries };
    },
    subscribeStream: (sessionId, listener) => supervisor.subscribe(sessionId, listener),
    // 对账的次序（设计 04「文件怎么分」）：会话半边 → 收起补账（A-78，在跑的残状态已先置停）→ 沙盒残枝（prune、空目录）→ 合入临时树。
    async reconcileAtBoot() {
      await supervisor.reconcileAtBoot();
      await reconcileArchivesAtBoot(deps, ctx);
      await reconcileSandboxes(ctx);
    },
    runAttachmentCleanup: runCleanup,
    startAttachmentCleanupTimer() {
      if (cleanupTimer !== undefined) return;
      scheduleCleanup();
    },
    async shutdown() {
      if (cleanupTimer !== undefined) deps.timers.clear(cleanupTimer);
      cleanupTimer = undefined;
      await supervisor.stopAll();
      destroyAllOpenhandsAgents();
      supervisor.dispose();
    },
  };
  return service;
}
