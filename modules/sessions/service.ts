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
  stopSession,
  type CreateSessionResult,
  type SessionResult,
  type StartSessionResult,
} from "./lifecycle.ts";
import { listAssistants, getSession, listSessions, overview } from "./overview.ts";
import { readTranscript, sendMessage, type SendMessageResult } from "./messages.ts";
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
import { mergeSandbox, type MergeResult } from "./merge.ts";
import {
  ATTACHMENT_CLEANUP_INTERVAL_MS,
  createProjectLocks,
  createSessionsContext,
  type Caller,
  type ResolvedDeps,
  type SessionsContext,
  type StreamMessage,
  type Supervisor,
  type TimerHandle,
} from "./shared.ts";
import type { EntryRow, SessionRow } from "./repo.ts";
import type { SandboxView } from "./views.ts";

/**
 * 会话模块的门面（设计 04「文件怎么分」）：所有用例的入口，只做分派。
 * 业务规则在 lifecycle / messages / attachments / overview / receipts / supervisor 里；
 * 这一行到 300 行是上限，超了就拆，不调限额（铁律 8）。
 */
export interface SessionsService {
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
    caller: Caller,
    projectId: string,
    sessionId: string,
    traceId: string | undefined,
  ): Promise<SessionResult>;
  interruptSession(caller: Caller, projectId: string, sessionId: string): Promise<SessionResult>;
  sendMessage(
    caller: Caller,
    projectId: string,
    sessionId: string,
    input: { text: string; attachmentIds?: string[] | undefined },
    traceId: string | undefined,
  ): Promise<SendMessageResult>;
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
  /** 建沙盒（A-44…A-46）：配额前置查、幂等与续挂；201 时会话已经拉起。 */
  createSandbox(
    caller: Caller,
    projectId: string,
    input: { task: string; assistant?: string | undefined },
    traceId: string | undefined,
  ): Promise<CreateSandboxResult>;
  /** 清单（A-47）：状态现算九态；看不见的工程回 undefined。 */
  listSandboxes(caller: Caller, projectId: string): Promise<SandboxView[] | undefined>;
  /** 合入协议（A-49…A-55）：工程锁内七步；冲突回 409 带派单结果。 */
  mergeSandbox(
    caller: Caller,
    projectId: string,
    sandboxId: string,
    traceId: string | undefined,
  ): Promise<MergeResult>;
  /** 废弃（A-57、A-58）：先强杀进程、强制闸、force 旁路、幂等。 */
  discardSandbox(
    caller: Caller,
    projectId: string,
    sandboxId: string,
    input: { force?: boolean | undefined },
    traceId: string | undefined,
  ): Promise<DiscardResult>;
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
  /** 启动对账（A-65、A-66、A-59）：会话半边、沙盒残枝、合入临时树。组合根在迁移之后、听端口之前调一次。 */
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
    overview: (caller) => overview(ctx, caller),
    getSession: (caller, projectId, sessionId) => getSession(ctx, caller, projectId, sessionId),
    listSessions: (caller, projectId) => listSessions(ctx, caller, projectId),
    createSession: (caller, projectId, input, traceId) =>
      createSession(ctx, caller, projectId, input, traceId),
    startSession: (caller, projectId, sessionId, input, traceId) =>
      startSession(ctx, supervisor, caller, projectId, sessionId, input, traceId),
    stopSession: (caller, projectId, sessionId, traceId) =>
      stopSession(ctx, supervisor, caller, projectId, sessionId, traceId),
    interruptSession: (caller, projectId, sessionId) =>
      interruptSession(ctx, supervisor, caller, projectId, sessionId),
    sendMessage: (caller, projectId, sessionId, input, traceId) =>
      sendMessage(ctx, supervisor, caller, projectId, sessionId, input, traceId),
    readTranscript: (caller, projectId, sessionId, query) =>
      readTranscript(ctx, caller, projectId, sessionId, query),
    uploadAttachment: (request) => uploadAttachment(ctx, request),
    createSandbox: (caller, projectId, input, traceId) =>
      createSandbox(ctx, supervisor, locks, caller, projectId, input, traceId),
    listSandboxes: (caller, projectId) => listSandboxes(ctx, caller, projectId),
    mergeSandbox: (caller, projectId, sandboxId, traceId) =>
      mergeSandbox({ ctx, supervisor, locks }, caller, projectId, sandboxId, traceId),
    discardSandbox: (caller, projectId, sandboxId, input, traceId) =>
      discardSandbox(ctx, supervisor, locks, caller, projectId, sandboxId, input, traceId),
    createReceipt: (input, traceId) => createReceipt(ctx, input, traceId),
    listReceipts: (caller, query) => listReceipts(ctx, caller, query),
    async streamSnapshot(caller, projectId, sessionId, after) {
      const session = await getSession(ctx, caller, projectId, sessionId);
      if (session === undefined) return undefined;
      const entries = await deps.repo.entriesAfter(deps.db, sessionId, after, 200);
      return { session, entries };
    },
    subscribeStream: (sessionId, listener) => supervisor.subscribe(sessionId, listener),
    // 对账的次序（设计 04「文件怎么分」）：会话半边 → 沙盒残枝（prune、空目录）→ 合入临时树。
    async reconcileAtBoot() {
      await supervisor.reconcileAtBoot();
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
      supervisor.dispose();
    },
  };
  return service;
}
