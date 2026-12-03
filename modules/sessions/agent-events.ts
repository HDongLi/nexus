import type { AgentHandle, AgentStore, PublishFn } from "./agent-store.ts";
import type { AgentEvent } from "./adapter.ts";
import { SESSION_STARTED } from "./events.ts";
import type { ResolvedDeps, SessionsContext } from "./shared.ts";
import type { Timers } from "@nexus/timers";

/**
 * 代理的事件翻成条目和状态（A-16、A-27）。逐件落库，链条保证次序。
 * 自 supervisor.ts 挪出来只因为铁律 8 的行数上限；监管器的其余一生还在那边（拉起在 launch.ts）。
 * 2026-12-02 T-0068：事件来自适配器的解析器（一行输出可以翻几个事件）；多了 notice（平台写的系统条目）、
 * tool_call 的 text（适配器派生的一行摘要）。resume_failed 不在这里——它在 launch.ts 里换标识重起。
 */
export function applyAgentEvent(input: {
  deps: ResolvedDeps;
  ctx: SessionsContext;
  store: AgentStore;
  publish: PublishFn;
  timers: Timers;
  log: (level: "warn" | "error", info: Record<string, unknown>, message: string) => void;
  handle: AgentHandle;
  event: AgentEvent;
}): void {
  const { deps, ctx, store, publish, timers, log, handle, event } = input;
  if (handle.finalized) return;
  handle.chain = handle.chain
    .then(async () => {
      if (handle.finalized) return;
      switch (event.type) {
        case "ready": {
          if (handle.ready) break;
          handle.ready = true;
          if (handle.readyTimer !== undefined) timers.clear(handle.readyTimer);
          await deps.repo.updateSession(deps.db, handle.sessionId, {
            status: "running",
          });
          await ctx.emit(
            undefined,
            SESSION_STARTED,
            handle.sessionId,
            {
              sessionId: handle.sessionId,
              projectId: handle.projectId,
              kind: handle.kind,
              // 没有操作者就不带这个键（2026-11-29 第 5 片加盖）：平台自己带起的没有 actorId，空串过不了 uuid。
              ...(handle.actorId === undefined ? {} : { actorId: handle.actorId }),
              cause: handle.cause,
            },
            handle.traceId,
          );
          const session = await deps.repo.findSessionById(deps.db, handle.sessionId);
          if (session !== undefined) publish(handle.sessionId, { kind: "status", session });
          // 就绪前排下的消息按序投出去：一条不丢、一条不乱（A-13）。
          for (const item of handle.pending.splice(0)) await store.deliver(handle, item);
          break;
        }
        case "turn_start":
          store.clearReminders(handle);
          await store.setWorking(handle, true);
          break;
        case "turn_end":
          await store.setWorking(handle, false);
          break;
        case "text":
          await store.appendAgentEntry(handle, {
            kind: "assistant",
            text: event.text,
            tool: "",
            callId: "",
          });
          break;
        case "thinking":
          await store.appendAgentEntry(handle, {
            kind: "thinking",
            text: event.text,
            tool: "",
            callId: "",
          });
          break;
        case "tool_call":
          await store.appendAgentEntry(handle, {
            kind: "tool_call",
            // 摘要是平台派生的（适配器给的），不是代理的话；通用线协议不发就是空串，和从前一样。
            text: event.text ?? "",
            tool: event.tool,
            callId: event.callId,
          });
          break;
        case "tool_result":
          await store.appendAgentEntry(handle, {
            kind: "tool_result",
            text: event.text ?? "",
            tool: "",
            callId: event.callId,
          });
          break;
        case "notice":
          await store.appendSystemEntry(handle.sessionId, event.text);
          break;
        case "resume_failed":
          // 拉起那一段（launch.ts）截下来换标识重起，不会走到这里。
          break;
      }
    })
    .catch((err: unknown) => {
      log("error", { sessionId: handle.sessionId, err }, "代理的输出没有落成轨迹");
    });
}
