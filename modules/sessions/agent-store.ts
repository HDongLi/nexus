import { LineBuffer } from "./adapter.ts";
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
import type { EntryRow } from "./repo.ts";

/**
 * 一个登记着的代理的账（设计 04「进程」）：句柄的形状，加「往库里和标准输入写」的那几下手。
 * 拆出这个文件只因为铁律 8 的行数上限：监管的登记与收尾在 supervisor.ts，条目与投递的写手在这里。
 */

/** 一个登记着的代理：进程句柄、它的定时器、待投递队列、启动的动因。 */
export interface AgentHandle {
  readonly sessionId: string;
  readonly projectId: string;
  readonly kind: string;
  readonly proc: LaunchedProcess;
  readonly buffer: LineBuffer;
  /** 开流模式的解码器：四字节字符跨块不拆坏（A-34）。结构化形状，不依赖 DOM 库里的 TextDecoder 类型。 */
  readonly decoder: {
    decode(input: Uint8Array, options?: { stream?: boolean }): string;
  };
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
      try {
        handle.proc.writeLine(item.line);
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
