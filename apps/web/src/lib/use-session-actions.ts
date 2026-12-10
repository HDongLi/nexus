import { useCallback, useEffect, useRef, useState } from "react";
import { api, callApi } from "./api.ts";
import { explainFailure, type Explanation } from "./failure.ts";
import type { Session } from "./sessions.ts";

export type SessionControlAction = "start" | "stop" | "interrupt" | "reset";

export interface UseSessionActionsInput {
  projectId: string;
  sessionsLoaded: boolean;
  sessions: readonly Session[] | undefined;
  writeSession: (session: Session) => void;
  dropSession: (sessionId: string) => void;
  onSessionExpired: () => void;
}

/**
 * 会话主会话幂等初始化与 start/stop/interrupt/reset/archive 共享动作钩子（2026-12-10 T-0114 设计 1B §6）：
 * 由 `/dev` 通道一（`AskChannelPanel`）与 `/sessions/$projectId` 共同复用，守住单文件 ≤ 300 行。
 */
export function useSessionActions({
  projectId,
  sessionsLoaded,
  sessions,
  writeSession,
  dropSession,
  onSessionExpired,
}: UseSessionActionsInput) {
  const [actionPending, setActionPending] = useState(false);
  const [actionFailure, setActionFailure] = useState<Explanation | null>(null);
  const ensureMainForProjectRef = useRef<string>("");

  useEffect(() => {
    setActionFailure(null);
  }, [projectId]);

  // 进工程后若尚无主会话，幂等调 POST .../sessions({ kind: "main" })（A-10、A-74）。
  useEffect(() => {
    if (projectId === "" || !sessionsLoaded || sessions === undefined) return;
    if (sessions.some((s) => s.kind === "main")) return;
    if (ensureMainForProjectRef.current === projectId) return;
    ensureMainForProjectRef.current = projectId;
    let cancelled = false;
    void (async () => {
      const result = await callApi(() =>
        api.POST("/api/v1/projects/{projectId}/sessions", {
          params: { path: { projectId } },
          body: { kind: "main" },
        }),
      );
      if (cancelled) return;
      if (!result.ok) {
        if (result.failure.code === "auth_required") {
          onSessionExpired();
          return;
        }
        ensureMainForProjectRef.current = "";
        setActionFailure(explainFailure(result.failure, result.details));
        return;
      }
      writeSession(result.data.session);
    })();
    return () => {
      cancelled = true;
    };
  }, [projectId, sessionsLoaded, sessions, onSessionExpired, writeSession]);

  const runSessionAction = useCallback(
    async (sessionId: string, action: SessionControlAction): Promise<boolean> => {
      if (projectId === "" || sessionId === "") return false;
      setActionPending(true);
      const path =
        action === "stop"
          ? "/api/v1/projects/{projectId}/sessions/{sessionId}/stop"
          : action === "interrupt"
            ? "/api/v1/projects/{projectId}/sessions/{sessionId}/interrupt"
            : "/api/v1/projects/{projectId}/sessions/{sessionId}/start";
      const result = await callApi(() =>
        api.POST(path, {
          params: { path: { projectId, sessionId } },
          ...(action === "start"
            ? { body: {} }
            : action === "reset"
              ? { body: { reset: true } }
              : {}),
        }),
      );
      setActionPending(false);
      if (!result.ok) {
        if (result.failure.code === "auth_required") {
          onSessionExpired();
          return false;
        }
        setActionFailure(explainFailure(result.failure, result.details));
        return false;
      }
      setActionFailure(null);
      writeSession(result.data.session);
      return true;
    },
    [projectId, onSessionExpired, writeSession],
  );

  const archiveSession = useCallback(
    async (sessionId: string): Promise<boolean> => {
      if (projectId === "" || sessionId === "") return false;
      setActionPending(true);
      const result = await callApi(() =>
        api.DELETE("/api/v1/projects/{projectId}/sessions/{sessionId}", {
          params: { path: { projectId, sessionId } },
        }),
      );
      setActionPending(false);
      if (!result.ok) {
        if (result.failure.code === "auth_required") {
          onSessionExpired();
          return false;
        }
        setActionFailure(explainFailure(result.failure, result.details));
        return false;
      }
      setActionFailure(null);
      dropSession(sessionId);
      return true;
    },
    [projectId, onSessionExpired, dropSession],
  );

  const clearActionFailure = useCallback((): void => setActionFailure(null), []);

  return {
    actionPending,
    actionFailure,
    clearActionFailure,
    runSessionAction,
    archiveSession,
  };
}
