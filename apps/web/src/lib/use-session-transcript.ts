import { sessionStreamUrl } from "@nexus/api-client";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, callApi } from "./api.ts";
import { explainFailure, type Explanation } from "./failure.ts";
import {
  mergeEntries,
  redactedCount,
  type Entry,
  type MessageSent,
  type Session,
} from "./sessions.ts";

/**
 * 进会话页的取数与活流（设计 04「页面」交互规矩第五条）：先 transcript 补历史，再开 SSE 流推增量；
 * 流断开显「实时连接断开，已切换轮询」并回落 2 秒轮询，不自动重连风暴（A-74）。
 *
 * EventSource 自带的自动重连不借用：出错就把流关掉、切轮询——旧系统重连风暴把服务器打满的教训
 * 在规格 A-74 的验收里。轮询的一拍取轨迹增量与会话状态各一次，两条都是只读的便宜接口；
 * 轮询期间的偶发失败不弹卡，页面上保留已取到的数据，只有第一页取不到才如实报错（A-71）。
 */
const POLL_AFTER_STREAM_BREAK_MS = 2000;

export interface TranscriptView {
  /** 画出来的条目：升序、已按序号去重。 */
  entries: Entry[];
  /** 比已取的更早的还有没有（「加载更早的消息」按钮的开关）。 */
  hasMore: boolean;
  /** 第一页正在取。 */
  loading: boolean;
  /** 「加载更早的消息」正在取。 */
  loadingOlder: boolean;
  /** 取历史失败的原因（拉取失败照实说，不冒充空轨迹，A-71）。 */
  failure: Explanation | null;
  /** 实时流断了，已切轮询。 */
  streamBroken: boolean;
  /** 脱敏提示按条目序号记账：只有发送的 201 带回命中数，补历史里没有（A-71 脱敏常显）。 */
  redactions: ReadonlyMap<number, number>;
}

export function useSessionTranscript(
  projectId: string,
  sessionId: string,
  /** 会话行每次变化（流推来的 status、轮询补的会话）从这里出去，页面拿它刷新清单缓存。 */
  onSession: (session: Session) => void,
): TranscriptView & {
  loadOlder: () => Promise<void>;
  recordSent: (sent: MessageSent) => void;
} {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [failure, setFailure] = useState<Explanation | null>(null);
  const [streamBroken, setStreamBroken] = useState(false);
  const [redactions, setRedactions] = useState<ReadonlyMap<number, number>>(new Map());

  /** 收过的最大序号：流从它之后补，轮询从它之后问。用 ref：流的监听器不能因为一次渲染就重开。 */
  const lastSeqRef = useRef(0);
  /** onSession 用 ref 收着：调用方的回调变了不用重开流。 */
  const onSessionRef = useRef(onSession);
  onSessionRef.current = onSession;

  const bumpSeq = useCallback((seq: number): void => {
    if (seq > lastSeqRef.current) lastSeqRef.current = seq;
  }, []);

  const merge = useCallback(
    (incoming: readonly Entry[]): void => {
      setEntries((current) => mergeEntries(current, incoming));
      for (const entry of incoming) bumpSeq(entry.seq);
    },
    [bumpSeq],
  );

  useEffect(() => {
    // 会话切换后，上一个会话在途的回包不许再改状态：整个生命周期用这一个局部的闸，
    // 不用跨渲染的 ref——StrictMode 的两趟挂载会让 ref 失忆（2026-11-29 实现定下）。
    let cancelled = false;
    setEntries([]);
    setHasMore(false);
    setFailure(null);
    setStreamBroken(false);
    setRedactions(new Map());
    lastSeqRef.current = 0;

    // 还没选中任何会话（页面刚进、清单未到）：空编号不发起任何请求，保持空白。
    if (sessionId === "") {
      setLoading(false);
      return;
    }
    setLoading(true);

    let source: EventSource | null = null;
    let poll: number | undefined;

    const openStream = (): void => {
      // 地址从生成的客户端的助手来（A-70：接口路径不手写）。
      source = new EventSource(
        sessionStreamUrl({ projectId, sessionId, after: lastSeqRef.current }),
      );
      source.addEventListener("entry", (event) => {
        if (cancelled) return;
        try {
          merge([JSON.parse((event as MessageEvent).data) as Entry]);
        } catch {
          // 流上的一行不是合法 JSON：跳过这一条，不让一条脏数据掀翻页面。
        }
      });
      source.addEventListener("status", (event) => {
        if (cancelled) return;
        try {
          onSessionRef.current(JSON.parse((event as MessageEvent).data) as Session);
        } catch {
          // 同上。
        }
      });
      source.onerror = () => {
        if (cancelled) return;
        // 断流：关掉不重连，切轮询（设计 04「页面」；A-74 不许重连风暴）。
        source?.close();
        source = null;
        setStreamBroken(true);
        poll = window.setInterval(() => void pollTick(), POLL_AFTER_STREAM_BREAK_MS);
      };
    };

    const pollTick = async (): Promise<void> => {
      const page = await callApi(() =>
        api.GET("/api/v1/projects/{projectId}/sessions/{sessionId}/transcript", {
          params: { path: { projectId, sessionId }, query: { after: lastSeqRef.current } },
        }),
      );
      if (cancelled) return;
      if (page.ok) {
        merge(page.data.entries);
        if (page.data.lastSeq > lastSeqRef.current) lastSeqRef.current = page.data.lastSeq;
      }
      const row = await callApi(() =>
        api.GET("/api/v1/projects/{projectId}/sessions/{sessionId}", {
          params: { path: { projectId, sessionId } },
        }),
      );
      if (cancelled) return;
      if (row.ok) onSessionRef.current(row.data.session);
    };

    void (async () => {
      const page = await callApi(() =>
        api.GET("/api/v1/projects/{projectId}/sessions/{sessionId}/transcript", {
          params: { path: { projectId, sessionId } },
        }),
      );
      if (cancelled) return;
      if (!page.ok) {
        setFailure(explainFailure(page.failure, page.details));
        setLoading(false);
        return;
      }
      setEntries(page.data.entries);
      setHasMore(page.data.hasMore);
      for (const entry of page.data.entries) bumpSeq(entry.seq);
      if (page.data.lastSeq > lastSeqRef.current) lastSeqRef.current = page.data.lastSeq;
      setLoading(false);
      openStream();
    })();

    return () => {
      cancelled = true;
      source?.close();
      if (poll !== undefined) window.clearInterval(poll);
    };
  }, [projectId, sessionId, merge, bumpSeq]);

  const loadOlder = useCallback(async (): Promise<void> => {
    const oldest = entries[0]?.seq;
    if (oldest === undefined || loadingOlder) return;
    setLoadingOlder(true);
    const page = await callApi(() =>
      api.GET("/api/v1/projects/{projectId}/sessions/{sessionId}/transcript", {
        params: { path: { projectId, sessionId }, query: { before: oldest } },
      }),
    );
    if (page.ok) {
      // 旧的一页拼在前头；同一条在两边都出现时以序号去重，不会重画。
      setEntries((current) => mergeEntries(page.data.entries, current));
      setHasMore(page.data.hasMore);
    }
    setLoadingOlder(false);
  }, [entries, loadingOlder, projectId, sessionId]);

  /** 发送 201 带回的那条直接画（A-71 发送即见），脱敏的命中数记到这条的序号上。 */
  const recordSent = useCallback(
    (sent: MessageSent): void => {
      merge([sent.entry]);
      if (sent.inspection.hits.length > 0) {
        const count = redactedCount(sent.inspection.hits);
        setRedactions((current) => new Map(current).set(sent.entry.seq, count));
      }
    },
    [merge],
  );

  return {
    entries,
    hasMore,
    loading,
    loadingOlder,
    failure,
    streamBroken,
    redactions,
    loadOlder,
    recordSent,
  };
}
