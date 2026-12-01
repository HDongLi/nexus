import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef } from "react";
import type { Outcome } from "./api.ts";
import { withoutSession, type Session, type SessionList } from "./sessions.ts";

/**
 * 会话页左侧清单的缓存写入：页面只认「写回一行」和「让一行退场」两个函数。
 * 2026-12-01（T-0066）从 routes/sessions/$projectId.tsx 抽出，直接原因是铁律 8 的行数上限
 * （收起会话的那一段加进去之后页面贴着 400 行）；writeSession 的行为一个字节没变。
 */
export function useSessionList(projectId: string): {
  /** 会话行变了（流推的 status、发送带回的会话）写回清单缓存，左边的点跟着活。退场了的不再写回。 */
  writeSession: (session: Session) => void;
  /**
   * 一段会话从清单里退场（A-76：清单只列没收起的；删聊天位成了、废弃沙盒时连带收起）。
   * 缓存里先去掉它——页面那边「选中的那段不在清单里了」的那一段会立刻回到主会话；
   * 再作废会话清单和总览两份查询（总览里在跑的聊天位也只数没收起的，A-08）。
   */
  dropSession: (sessionId: string) => void;
} {
  const queryClient = useQueryClient();
  /**
   * 已经从清单里退场的会话编号。它的流可能还开着：进程退出后监管器还会推一次状态上来
   * （modules/sessions 的 finalize 在收起的响应之后才推，读码所见），不挡住就会把它重新塞回清单。
   * 记录从不删，编号不会被别的会话再用。
   */
  const retired = useRef(new Set<string>());

  const writeSession = useCallback(
    (session: Session): void => {
      if (retired.current.has(session.id)) return;
      queryClient.setQueryData<Outcome<SessionList>>(["sessions", "list", projectId], (old) => {
        if (old === undefined || !old.ok) {
          return { ok: true, data: { sessions: [session] } };
        }
        const known = old.data.sessions.some((row) => row.id === session.id);
        return {
          ok: true,
          data: {
            sessions: known
              ? old.data.sessions.map((row) => (row.id === session.id ? session : row))
              : [...old.data.sessions, session],
          },
        };
      });
    },
    [projectId, queryClient],
  );

  const dropSession = useCallback(
    (sessionId: string): void => {
      retired.current.add(sessionId);
      queryClient.setQueryData<Outcome<SessionList>>(["sessions", "list", projectId], (old) =>
        old === undefined || !old.ok
          ? old
          : { ok: true, data: withoutSession(old.data, sessionId) },
      );
      void queryClient.invalidateQueries({ queryKey: ["sessions", "list", projectId] });
      void queryClient.invalidateQueries({ queryKey: ["sessions", "overview"] });
    },
    [projectId, queryClient],
  );

  return { writeSession, dropSession };
}
