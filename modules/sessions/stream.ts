import type { EntryRow, SessionRow } from "./repo.ts";
import { STREAM_HEARTBEAT_MS, type StreamMessage } from "./shared.ts";
import { toEntry, toSession } from "./views.ts";

/**
 * 会话实时流的响应体（设计 04「契约」第十八条）。拆出这个文件只因为铁律 8 的行数上限：
 * 绑定的装配在 index.ts，这条流的字节怎么出去在这里。
 *
 * 每会话一条单向流：先补 after 之后的条目，再推新条目（event: entry）与会话状态（event: status），
 * 15 秒一行注释当心跳。断开由请求的 abort 信号或读端取消触发，清场只做一次。
 */
export function sessionStreamResponse(input: {
  snapshot: { session: SessionRow; entries: EntryRow[] };
  sessionId: string;
  after: number;
  subscribe: (sessionId: string, listener: (message: StreamMessage) => void) => () => void;
  signal: AbortSignal | undefined;
}): Response {
  const { snapshot, sessionId, after, subscribe, signal } = input;
  const encoder = new TextEncoder();
  let cleanup: () => void = () => undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (event: string, data: unknown): void => {
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      };
      let lastSentSeq = after;
      // 先订阅再补历史：补与推之间的新条目靠序号去重，一条不丢也不重。
      const unsubscribe = subscribe(sessionId, (message) => {
        if (message.kind === "entry") {
          const entry = message.entry as EntryRow;
          if (entry.seq <= lastSentSeq) return;
          lastSentSeq = entry.seq;
          send("entry", toEntry(entry));
          return;
        }
        send("status", toSession(message.session as SessionRow));
      });
      for (const entry of snapshot.entries) {
        if (entry.seq <= lastSentSeq) continue;
        lastSentSeq = entry.seq;
        send("entry", toEntry(entry));
      }
      send("status", toSession(snapshot.session));
      const heartbeat = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(": heartbeat\n\n"));
        } catch {
          // 流已经关了：清场的那一边会来。
        }
      }, STREAM_HEARTBEAT_MS);
      heartbeat.unref?.();
      cleanup = () => {
        clearInterval(heartbeat);
        unsubscribe();
        try {
          controller.close();
        } catch {
          // 已经关过就算了。
        }
      };
    },
    cancel() {
      cleanup();
    },
  });
  if (signal !== undefined) signal.addEventListener("abort", () => cleanup(), { once: true });
  return new Response(body, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      // 穿反向代理的缓冲（设计 04「契约」；部署配置落下来后要实弹对一遍——遗留清单里有它）。
      "x-accel-buffering": "no",
    },
  });
}
