import type { Adapter, StderrRing } from "./adapter.ts";
import {
  appendStandaloneEntry,
  type LaunchCause,
  NO_RESPONSE_MS,
  truncateForEntry,
  type DeliveryItem,
  type LaunchedProcess,
  type ResolvedDeps,
  type SessionsContext,
  type StreamMessage,
} from "./shared.ts";
import type { TimerHandle, Timers } from "@nexus/timers";
import type { AssistantRecord, EntryRow, SessionRow } from "./repo.ts";

/**
 * 一个登记着的代理的账（设计 04「进程」）：句柄的形状，加「往库里和标准输入写」的那几下手。
 * 拆出这个文件只因为铁律 8 的行数上限：监管的登记与收尾在 supervisor.ts，拉起在 launch.ts，条目与投递的写手在这里。
 */

/** 拉起的入参（launch.ts 用；住在这里只因为句柄要存着它续不上重起用，而 launch.ts 依赖本文件，反向引用会成环）。 */
export interface LaunchInput {
  session: SessionRow;
  assistant: AssistantRecord;
  /** 动因与操作者：就绪时发 sessions.session.started 用（A-67）；操作者可以没有（平台自己带起的）。 */
  cause: LaunchCause;
  actorId: string | undefined;
  traceId: string | undefined;
  /** 说会话的检出目录（A-15）：进程的 cwd，进程结束就收回。沙盒会话不给。 */
  workspaceDir: string | undefined;
  /** 沙盒会话的任务工作树：只当工作目录，不随进程退出收回。 */
  cwd?: string | undefined;
  /** 续不上之后的重起：标识已换新、不续接、沿用同一个检出（旧进程一条消息都没处理过，检出还是干净的）。 */
  restarted?: boolean | undefined;
}

/** 一个登记着的代理：进程句柄、它的定时器、待投递队列、启动的动因。 */
export interface AgentHandle {
  readonly sessionId: string;
  readonly projectId: string;
  readonly kind: string;
  /** 用的是哪个助手（日志用）和它的适配器（投递、打断、停止都经它翻成行）。 */
  readonly assistantId: string;
  readonly adapter: Adapter;
  readonly proc: LaunchedProcess;
  /** 标准错误的环形缓冲（适配器要看的才有，设计 04b「退出之前的话」）。 */
  stderr: StderrRing | undefined;
  /** 这次拉起的入参（续不上重起时要原样再拉一次，只换会话行）。 */
  readonly launchInput: LaunchInput;
  /** 这次是带续接的启动（只有它才可能续不上）。 */
  readonly resumeRequested: boolean;
  /** 续不上之后重起的那一次：再续不上也不重试了（规格 A-20 勘误：只重试一次）。 */
  readonly retriedResume: boolean;
  /** 停止之前先打断了正在处理的那一轮：收尾时照旧记「那一轮没有做完」，和工作态无关。 */
  stopCutTurn: boolean;
  readyTimer: TimerHandle | undefined;
  /** 没响应提醒，一条投递一个；代理报告开始处理时全部清掉（A-22）。 */
  readonly reminders: Map<number, TimerHandle>;
  /** 就绪前收到的消息，ready 一到按序投（A-13）。 */
  readonly pending: DeliveryItem[];
  ready: boolean;
  working: boolean;
  finalized: boolean;
  /**
   * 启动的动因与操作者：就绪时发 started 事件用（A-67）。
   * 2026-11-29 第 5 片加盖：动因加 queue；操作者可以没有（平台自己带起的），started 里就不带 actorId。
   */
  readonly cause: LaunchCause;
  readonly actorId: string | undefined;
  readonly traceId: string | undefined;
  /** 请退时定下的结束原因与操作者；没被请过退就是 exited / start_timeout。 */
  exitReason: "person" | "platform" | "start_timeout" | "exited" | undefined;
  stopActorId: string | undefined;
  stopTraceId: string | undefined;
  /** 说会话的检出目录：进程结束就收回（A-15）。沙盒会话不给这个字段（T-0029）。 */
  workspaceDir: string | undefined;
  /** 代理的事件按到达次序一件一件落库：链条串住，不并行写轨迹（A-33 的连续性）。 */
  chain: Promise<void>;
  readonly done: Promise<void>;
  doneResolve: () => void;
}

export interface PublishFn {
  (sessionId: string, message: StreamMessage): void;
}

/** 往库里、标准输入里写的那几手：条目、工作态、投递与没响应提醒。 */
export interface AgentStore {
  appendSystemEntry(sessionId: string, text: string): Promise<EntryRow>;
  appendAgentEntry(
    handle: AgentHandle,
    row: { kind: string; text: string; tool: string; callId: string },
  ): Promise<void>;
  setWorking(handle: AgentHandle, working: boolean): Promise<void>;
  /** 投一条：写标准输入、置 delivered、武装没响应提醒（A-13、A-22）。投不进回 false。 */
  deliver(handle: AgentHandle, item: DeliveryItem): Promise<boolean>;
  clearReminders(handle: AgentHandle): void;
}

export function createAgentStore(
  deps: ResolvedDeps,
  ctx: SessionsContext,
  publish: PublishFn,
  timers: Timers,
): AgentStore {
  return {
    /** 落一条平台写的系统条目：轨迹里说明发生了什么（A-14、A-20、A-21、A-22、A-64…都靠它）。 */
    async appendSystemEntry(sessionId, text) {
      const entry = await appendStandaloneEntry(deps, sessionId, {
        kind: "system",
        text,
        tool: "",
        callId: "",
        senderId: null,
        attachments: [],
        at: ctx.now(),
        truncated: false,
        delivered: true,
      });
      publish(sessionId, { kind: "entry", entry });
      return entry;
    },

    /** 落一条代理交出的条目：文本原样（A-34），超长截断打标记（A-35），附件没有（那是用户消息的事）。 */
    async appendAgentEntry(handle, row) {
      const cut = truncateForEntry(row.text);
      const entry = await appendStandaloneEntry(deps, handle.sessionId, {
        kind: row.kind,
        text: cut.text,
        tool: row.tool,
        callId: row.callId,
        senderId: null,
        attachments: [],
        at: ctx.now(),
        truncated: cut.truncated,
        delivered: true,
      });
      publish(handle.sessionId, { kind: "entry", entry });
    },

    /** 工作态只由代理的输出事件决定（A-16）：这里只替事件把库里那一位翻过来。 */
    async setWorking(handle, working) {
      handle.working = working;
      await deps.repo.updateSession(deps.db, handle.sessionId, { working });
      const session = await deps.repo.findSessionById(deps.db, handle.sessionId);
      if (session !== undefined) publish(handle.sessionId, { kind: "status", session });
    },

    async deliver(handle, item) {
      // 命令由这个进程的适配器翻成行（2026-12-02 T-0068）：通用线协议是 JSON，Claude Code 是它自己的 user 行。
      const line = handle.adapter.formatCommand(item.command);
      if (line === undefined) return false;
      try {
        handle.proc.writeLine(line);
      } catch {
        return false;
      }
      await deps.repo.markEntryDelivered(deps.db, handle.sessionId, item.seq);
      const reminder = timers.set(() => {
        handle.reminders.delete(item.seq);
        void (handle.chain = handle.chain.then(async () => {
          await this.appendSystemEntry(
            handle.sessionId,
            "这条消息投给代理已经 60 秒，还没有听到它开始处理。",
          );
        }));
      }, NO_RESPONSE_MS);
      handle.reminders.set(item.seq, reminder);
      return true;
    },

    clearReminders(handle) {
      for (const reminder of handle.reminders.values()) timers.clear(reminder);
      handle.reminders.clear();
    },
  };
}
