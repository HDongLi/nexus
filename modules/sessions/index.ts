import { bind, fail, requireUser, type AnyRouteBinding, type AppEnv } from "@nexus/http-kit";
import type { Context } from "hono";
import { createSessionsRepo } from "./repo.ts";
import { archiveBindings } from "./bind-archive.ts";
import { sandboxBindings } from "./bind-sandboxes.ts";
import { toAttachment, toEntry, toReceipt, toSession } from "./views.ts";
import { sessionStreamResponse } from "./stream.ts";
import { createArchiveExtractor } from "./workspace.ts";
import { createSupervisor } from "./supervisor.ts";
import { createRealTimers } from "@nexus/timers";
import { createSpawnLauncher } from "./process.ts";
import { ruleInspection } from "./inspection.ts";
import {
  interruptSessionRoute,
  listAssistantsRoute,
  listSessionsRoute,
  createSessionRoute,
  getSessionRoute,
  overviewRoute,
  sendMessageRoute,
  startSessionRoute,
  stopSessionRoute,
  streamSessionRoute,
  transcriptRoute,
  uploadAttachmentRoute,
} from "./routes-core.ts";
import { createReceiptRoute, listReceiptsRoute } from "./routes-receipts.ts";
import { createSessionsService, type SessionsService } from "./service.ts";
import { type Caller, type ResolvedDeps, type SessionsDeps } from "./shared.ts";
import { join } from "node:path";

/**
 * 本模块唯一出口（任务书 §5.3）。别的模块和应用只准 import 这一个文件，依赖方向检查会拦下伸进来的手。
 * 处理函数只做三件事：解析入参、调用用例、把结果交回去。看不见和不存在回同一句话、同一个码（A-05）。
 */

const NOT_FOUND_MESSAGE = "没有这个会话或工程";

/** 模块交给应用挂载的东西：绑好处理函数的路由、用例、关停时要收的东西。 */
export interface SessionsModule {
  bindings: readonly AnyRouteBinding[];
  service: SessionsService;
}

/** 本模块唯一出口。依赖全部由创建函数传进来，模块不自己去拿。 */
export function createSessionsModule(input: SessionsDeps): SessionsModule {
  const deps: ResolvedDeps = {
    ...input,
    repo: input.repo ?? createSessionsRepo(),
    assistants: input.assistants ?? [],
    chatQuota: input.chatQuota ?? 3,
    sandboxQuota: input.sandboxQuota ?? 2,
    inspect: input.inspect ?? ruleInspection,
    launcher: input.launcher ?? createSpawnLauncher(),
    extractWorkspace:
      input.extractWorkspace ??
      createArchiveExtractor({ git: input.git, scratchDir: join(input.projectsRoot, ".tmp") }),
    timers: input.timers ?? createRealTimers(),
    log: input.log ?? { warn: () => undefined, error: () => undefined },
    now: input.now ?? ((): Date => new Date()),
  };
  const supervisor = createSupervisor(deps);
  const service = createSessionsService(deps, supervisor);

  const caller = (c: Context<AppEnv>): Caller => ({
    ...requireUser(c),
    groupIds: c.get("groupIds") ?? [],
  });
  const notFound = (c: Context<AppEnv>) => fail(c, 404, "not_found", NOT_FOUND_MESSAGE);
  const traceId = (c: Context<AppEnv>) => c.get("requestId");
  /** 已收起的会话不能再启动、发消息、打断（2026-12-01 T-0065，规格 A-76）：三条路由翻同一句话。 */
  const archived = (c: Context<AppEnv>) =>
    fail(c, 409, "sessions_session_archived", "这个会话已经收起了，不能再启动、发消息或打断");
  // 沙盒四条与收起一条的绑定在各自的文件里（铁律 8 拆文件），装配用同一份。
  const io = { service, caller, notFound, traceId };

  return {
    service,
    bindings: [
      bind(listAssistantsRoute, async (c) =>
        c.json({ assistants: await service.listAssistants() }, 200),
      ),
      bind(overviewRoute, async (c) => {
        const projects = await service.overview(caller(c));
        return c.json(
          {
            projects: projects.map((state) => ({
              projectId: state.projectId,
              session: state.session === undefined ? null : toSession(state.session),
              activeSandboxes: state.activeSandboxes,
              conflictSandboxes: state.conflictSandboxes,
              runningChats: state.runningChats,
            })),
          },
          200,
        );
      }),
      bind(listSessionsRoute, async (c) => {
        const sessions = await service.listSessions(caller(c), c.req.valid("param").projectId);
        if (sessions === undefined) return notFound(c);
        return c.json({ sessions: sessions.map(toSession) }, 200);
      }),
      bind(createSessionRoute, async (c) => {
        const result = await service.createSession(
          caller(c),
          c.req.valid("param").projectId,
          c.req.valid("json"),
          traceId(c),
        );
        if (result.kind === "ok") return c.json({ session: toSession(result.session) }, 201);
        if (result.kind === "existing") return c.json({ session: toSession(result.session) }, 200);
        if (result.kind === "name_taken") {
          return fail(c, 409, "sessions_name_taken", "这个名字已经被占用了，换一个");
        }
        if (result.kind === "assistant_unknown") {
          return fail(c, 400, "invalid_request", "没有这个助手编号");
        }
        return notFound(c);
      }),
      bind(getSessionRoute, async (c) => {
        const { projectId, sessionId } = c.req.valid("param");
        const session = await service.getSession(caller(c), projectId, sessionId);
        if (session === undefined) return notFound(c);
        return c.json({ session: toSession(session) }, 200);
      }),
      bind(startSessionRoute, async (c) => {
        const { projectId, sessionId } = c.req.valid("param");
        const result = await service.startSession(
          caller(c),
          projectId,
          sessionId,
          c.req.valid("json"),
          traceId(c),
        );
        if (result.kind === "ok") return c.json({ session: toSession(result.session) }, 200);
        if (result.kind === "archived") return archived(c);
        if (result.kind === "assistant_unavailable") {
          return fail(c, 409, "sessions_assistant_unavailable", "要用的助手现在用不了");
        }
        if (result.kind === "quota_exceeded") {
          return fail(c, 409, "sessions_quota_exceeded", "在跑的聊天位到配额了，停掉一个再开");
        }
        if (result.kind === "sandbox_closed") {
          return fail(c, 409, "sessions_sandbox_closed", "这个沙盒已经合入或废弃，会话不能再启动");
        }
        if (result.kind === "start_failed") {
          return fail(
            c,
            500,
            "sessions_start_failed",
            "代理进程没有拉起来，什么都没留下。稍后再试；还不行就带上请求号找管理员",
          );
        }
        return notFound(c);
      }),
      bind(stopSessionRoute, async (c) => {
        const { projectId, sessionId } = c.req.valid("param");
        const result = await service.stopSession(caller(c), projectId, sessionId, traceId(c));
        if (result.kind === "ok") return c.json({ session: toSession(result.session) }, 200);
        return notFound(c);
      }),
      bind(interruptSessionRoute, async (c) => {
        const { projectId, sessionId } = c.req.valid("param");
        const result = await service.interruptSession(caller(c), projectId, sessionId);
        if (result.kind === "ok") return c.json({ session: toSession(result.session) }, 200);
        if (result.kind === "archived") return archived(c);
        return notFound(c);
      }),
      bind(sendMessageRoute, async (c) => {
        const { projectId, sessionId } = c.req.valid("param");
        const body = c.req.valid("json");
        const result = await service.sendMessage(
          caller(c),
          projectId,
          sessionId,
          { text: body.text, attachmentIds: body.attachments },
          traceId(c),
        );
        if (result.kind === "ok") {
          return c.json(
            {
              entry: toEntry(result.entry),
              session: toSession(result.session),
              inspection: {
                verdict: result.hits.length === 0 ? "passed" : "redacted",
                hits: result.hits,
              },
            },
            201,
          );
        }
        if (result.kind === "archived") return archived(c);
        if (result.kind === "blocked") {
          return fail(c, 422, "sessions_message_blocked", "安检拦下了这条消息：疑似向外传凭据", {
            hits: result.hits,
          });
        }
        if (result.kind === "attachment_unknown") {
          return fail(c, 400, "invalid_request", "附件的编号有不存在或不是这个工程的");
        }
        return notFound(c);
      }),
      bind(transcriptRoute, async (c) => {
        const { projectId, sessionId } = c.req.valid("param");
        const page = await service.readTranscript(
          caller(c),
          projectId,
          sessionId,
          c.req.valid("query"),
        );
        if (page === undefined) return notFound(c);
        return c.json(
          { entries: page.entries.map(toEntry), lastSeq: page.lastSeq, hasMore: page.hasMore },
          200,
        );
      }),
      bind(uploadAttachmentRoute, async (c) => {
        const projectId = c.req.valid("param").projectId;
        const lengthHeader = c.req.header("content-length");
        const result = await service.uploadAttachment({
          caller: caller(c),
          projectId,
          body: c.req.raw.body,
          contentType: c.req.header("content-type"),
          contentLength: lengthHeader === undefined ? undefined : Number(lengthHeader),
        });
        if (result.kind === "ok")
          return c.json({ attachment: toAttachment(result.attachment) }, 201);
        if (result.kind === "too_large") {
          return fail(c, 413, "sessions_attachment_too_large", "附件超过上限了");
        }
        if (result.kind === "empty_file") {
          return fail(c, 400, "invalid_request", "空的文件传不了");
        }
        if (result.kind === "no_file") {
          return fail(c, 400, "invalid_request", "multipart 里要恰好一个文件");
        }
        return notFound(c);
      }),
      bind(streamSessionRoute, async (c) => {
        const { projectId, sessionId } = c.req.valid("param");
        const after = c.req.valid("query").after ?? 0;
        const snapshot = await service.streamSnapshot(caller(c), projectId, sessionId, after);
        if (snapshot === undefined) return notFound(c);
        // 流的字节在 stream.ts 里；这里只做解析与鉴权（看不见回 404，同别的路由）。
        return sessionStreamResponse({
          snapshot,
          sessionId,
          after,
          subscribe: (id, listener) => service.subscribeStream(id, listener),
          signal: c.req.raw.signal,
        });
      }),
      // 沙盒四条、收起一条的绑定在各自的文件里（铁律 8 拆文件）：结果翻话在那里，装配在这里。
      ...sandboxBindings({ ...io, quota: deps.sandboxQuota }),
      ...archiveBindings(io),
      bind(createReceiptRoute, async (c) => {
        const result = await service.createReceipt(
          { authorization: c.req.header("authorization"), body: c.req.valid("json") },
          traceId(c),
        );
        if (result.kind === "ok") return c.json({ receipt: toReceipt(result.receipt) }, 201);
        if (result.kind === "blocked") {
          return fail(c, 422, "sessions_message_blocked", "安检拦下了这份回执：疑似向外传凭据", {
            hits: result.hits,
          });
        }
        return fail(c, 401, "sessions_bad_credential", "会话凭据没带、不对，或者已经作废");
      }),
      bind(listReceiptsRoute, async (c) => {
        const query = c.req.valid("query");
        const page = await service.listReceipts(caller(c), query);
        return c.json(
          {
            receipts: page.receipts.map(toReceipt),
            nextAfter: page.nextAfter,
            hasMore: page.hasMore,
          },
          200,
        );
      }),
    ],
  };
}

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
export { buildAgentEnv, createSpawnLauncher } from "./process.ts";
// 定时器的三样（TimerHandle、Timers、createRealTimers）2026-11-30 起从 @nexus/timers 拿，这里不再转出口（设计 06b）。
// 停止 2026-12-01（T-0065）起住在 stop.ts（收起要和它共用那一段，lifecycle.ts 贴着行数上限）；出口不变。
export { interruptSession, startSession, createSession } from "./lifecycle.ts";
export { stopSession } from "./stop.ts";
export { createArchiveExtractor } from "./workspace.ts";
export { STOP_GRACE_MS, createSessionsContext, findAssistant, truncateForEntry } from "./shared.ts";
export type {
  AssistantConfig,
  Caller,
  DeliveryItem,
  ExitReason,
  LaunchCause,
  LaunchedProcess,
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
  projectStateSchema,
  inspectionSchema,
  sandboxSchema,
  sandboxStateSchema,
  createSandboxRequest,
  discardSandboxRequest,
} from "./schemas.ts";
export type { SandboxState } from "./schemas.ts";
export { parseAgentLine, formatCommand, LineBuffer } from "./adapter.ts";
export type { AgentEvent, PlatformCommand } from "./adapter.ts";
export {
  createProjectLocks,
  mergeTempDir,
  sandboxWorktreeDir,
  SANDBOX_BRANCH_PREFIX,
} from "./shared.ts";
export type { ProjectLocks } from "./shared.ts";
