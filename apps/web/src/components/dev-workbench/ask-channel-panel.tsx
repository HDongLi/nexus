import { Button, ConfirmButton, Notice, Panel, StatusBadge } from "@nexus/ui-kit";
import { FlaskConical } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { EnqueueResult } from "../../lib/queue.ts";
import {
  canArchiveSession,
  nextSelection,
  sessionStatusInfo,
  sessionTitle,
  sortSessions,
  type Sandbox,
  type Session,
  type SessionList,
} from "../../lib/sessions.ts";
import type { StickySource } from "../../lib/use-dev-workbench.ts";
import { useSessionActions } from "../../lib/use-session-actions.ts";
import { useSessionTranscript } from "../../lib/use-session-transcript.ts";
import { Composer } from "../sessions/composer.tsx";
import { SessionEntryList } from "../sessions/session-entry-list.tsx";
import { DiscussToSandboxBar } from "./discuss-to-sandbox-bar.tsx";
import { TopicSessionBar } from "./topic-session-bar.tsx";

export interface AskChannelPanelProps {
  projectId: string;
  meId: string;
  sessions: StickySource<SessionList>;
  requestedSessionId: string | undefined;
  writeSession: (session: Session) => void;
  dropSession: (sessionId: string) => void;
  onSelectSession: (sessionId: string) => void;
  onSandboxStarted: (sandbox: Sandbox, updatedSession?: Session) => void;
  onEnqueued: (result: EnqueueResult) => void;
  onSessionExpired: () => void;
}

/**
 * 主区通道一：探索与长保留问答（2026-12-10 T-0114 设计 1B §3）：
 * - 主会话幂等置顶 + `TopicSessionBar` 多主题会话切换与 8 秒两步确认收起；
 * - 永久历史翻查、停止态直接发追问自动唤醒 `resume` 续聊；
 * - 头部与最新助手回复下方提供「按当前讨论新建沙盒施工」内联转化栏。
 */
export function AskChannelPanel({
  projectId,
  meId,
  sessions,
  requestedSessionId,
  writeSession,
  dropSession,
  onSelectSession,
  onSandboxStarted,
  onEnqueued,
  onSessionExpired,
}: AskChannelPanelProps) {
  const talkSessions = useMemo(
    () =>
      sessions.data !== null
        ? sortSessions(sessions.data.sessions).filter((s) => s.kind === "main" || s.kind === "chat")
        : [],
    [sessions.data],
  );

  const activeId = useMemo(
    () => nextSelection(talkSessions, requestedSessionId ?? null),
    [talkSessions, requestedSessionId],
  );
  const activeSession = useMemo(
    () => talkSessions.find((s) => s.id === activeId),
    [talkSessions, activeId],
  );

  const { actionPending, actionFailure, runSessionAction, archiveSession } = useSessionActions({
    projectId,
    sessionsLoaded: sessions.data !== null,
    sessions: talkSessions,
    writeSession,
    dropSession,
    onSessionExpired,
  });

  const [handoffOpen, setHandoffOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);

  useEffect(() => {
    setHandoffOpen(false);
  }, [projectId]);

  const transcript = useSessionTranscript(projectId, activeSession?.id ?? "", writeSession);

  useEffect(() => {
    const el = scrollRef.current;
    if (el !== null && pinnedRef.current) el.scrollTop = el.scrollHeight;
  }, [transcript.entries.length, transcript.loading]);

  const status = activeSession !== undefined ? sessionStatusInfo(activeSession) : null;

  return (
    <Panel
      aria-label="探索与问答通道"
      bodyClassName="flex flex-col p-0"
      title={
        <span className="flex flex-wrap items-center gap-2">
          <span>{activeSession !== undefined ? sessionTitle(activeSession) : "探索与问答"}</span>
          {status !== null ? <StatusBadge tone={status.tone}>{status.label}</StatusBadge> : null}
        </span>
      }
      actions={
        activeSession !== undefined ? (
          <span className="flex flex-wrap items-center gap-1.5">
            <Button
              variant={handoffOpen ? "secondary" : "default"}
              size="sm"
              aria-expanded={handoffOpen}
              onClick={() => setHandoffOpen((open) => !open)}
            >
              <FlaskConical />
              按当前讨论新建沙盒施工
            </Button>
            {activeSession.status === "running" && activeSession.working ? (
              <Button
                key={`${activeSession.id}:interrupt`}
                variant="ghost"
                size="sm"
                disabled={actionPending}
                onClick={() => void runSessionAction(activeSession.id, "interrupt")}
              >
                打断
              </Button>
            ) : null}
            {activeSession.status !== "stopped" ? (
              <ConfirmButton
                key={`${activeSession.id}:stop`}
                variant="ghost"
                size="sm"
                confirmLabel="再点一次确认"
                confirmTitle="停止会话：会话进程会结束，轨迹永久保留，下次直接发消息自动续聊"
                disabled={actionPending}
                onConfirm={() => void runSessionAction(activeSession.id, "stop")}
              >
                停止会话
              </ConfirmButton>
            ) : null}
            <ConfirmButton
              key={`${activeSession.id}:reset`}
              variant="ghost"
              size="sm"
              confirmLabel="再点一次确认"
              confirmTitle="重置会话：代理从空上下文重新开始，历史轨迹保留"
              disabled={actionPending}
              onConfirm={() => void runSessionAction(activeSession.id, "reset")}
            >
              重置会话
            </ConfirmButton>
            {canArchiveSession(activeSession) ? (
              <ConfirmButton
                key={`${activeSession.id}:archive`}
                variant="ghost"
                size="sm"
                confirmLabel="再点一次删除"
                confirmTitle="删除：从清单里删掉；对话记录平台还留着"
                disabled={actionPending}
                onConfirm={() => {
                  void archiveSession(activeSession.id).then((ok) => {
                    if (ok) {
                      const main = talkSessions.find((s) => s.kind === "main");
                      if (main !== undefined) onSelectSession(main.id);
                    }
                  });
                }}
              >
                删除
              </ConfirmButton>
            ) : null}
          </span>
        ) : null
      }
    >
      <TopicSessionBar
        projectId={projectId}
        talkSessions={talkSessions}
        activeSessionId={activeSession?.id}
        onSelectSession={onSelectSession}
        onTopicCreated={(created) => {
          writeSession(created);
          onSelectSession(created.id);
        }}
        onSessionExpired={onSessionExpired}
      />

      {sessions.failure !== null ? (
        <div className="px-5 pt-3">
          <Notice tone="error" title="会话清单拉取失败" requestId={sessions.failure.requestId}>
            {sessions.failure.detail}
          </Notice>
        </div>
      ) : null}
      {actionFailure !== null ? (
        <div className="px-5 pt-3">
          <Notice tone="error" title={actionFailure.title} requestId={actionFailure.requestId}>
            {actionFailure.detail}
          </Notice>
        </div>
      ) : null}
      {transcript.streamBroken ? (
        <div className="px-5 pt-3">
          <Notice tone="info" title="实时连接断开，已切换轮询">
            消息每 2 秒对一次，仍在正常收发。
          </Notice>
        </div>
      ) : null}

      {activeSession !== undefined ? (
        <>
          <div
            ref={scrollRef}
            onScroll={() => {
              const el = scrollRef.current;
              if (el !== null)
                pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
            }}
            aria-label="消息流"
            className="max-h-128 min-h-64 space-y-3 overflow-y-auto px-5 py-4"
          >
            <SessionEntryList
              transcript={transcript}
              meId={meId}
              afterLatestAssistant={
                !handoffOpen ? (
                  <Button variant="secondary" size="sm" onClick={() => setHandoffOpen(true)}>
                    <FlaskConical />
                    按当前讨论新建沙盒施工
                  </Button>
                ) : undefined
              }
            />
          </div>

          {handoffOpen ? (
            <DiscussToSandboxBar
              projectId={projectId}
              session={activeSession}
              entries={transcript.entries}
              onClose={() => setHandoffOpen(false)}
              onSandboxStarted={(sandbox, updated) => {
                setHandoffOpen(false);
                onSandboxStarted(sandbox, updated);
              }}
              onEnqueued={(result) => {
                setHandoffOpen(false);
                onEnqueued(result);
              }}
              onSessionExpired={onSessionExpired}
            />
          ) : null}

          <Composer
            projectId={projectId}
            session={activeSession}
            recordSent={transcript.recordSent}
            onSessionChanged={writeSession}
            onSessionExpired={onSessionExpired}
          />
        </>
      ) : (
        <div className="px-5 py-10 text-center">
          <p className="text-ink-2">
            {sessions.loading ? "正在准备讨论主会话……" : "暂无可用讨论会话。"}
          </p>
        </div>
      )}
    </Panel>
  );
}
