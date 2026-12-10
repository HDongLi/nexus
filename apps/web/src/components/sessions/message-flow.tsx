import { Button, ConfirmButton, Notice, Panel, StatusBadge, type PanelProps } from "@nexus/ui-kit";
import { useEffect, useRef } from "react";
import {
  canArchiveSession,
  sessionStatusInfo,
  type MessageSent,
  type Session,
} from "../../lib/sessions.ts";
import type { TranscriptView } from "../../lib/use-session-transcript.ts";
import { Composer } from "./composer.tsx";
import { SessionEntryList } from "./session-entry-list.tsx";

/**
 * 会话页的消息流加输入框（设计 04「页面」；2026-12-10 T-0114 复用共享无黑框 SessionEntryList，清零完整句子 ink-3）。
 */

export interface MessageFlowProps extends PanelProps {
  projectId: string;
  session: Session;
  meId: string;
  transcript: TranscriptView & {
    loadOlder: () => Promise<void>;
    recordSent: (sent: MessageSent) => void;
  };
  onSessionChanged: (session: Session) => void;
  onSessionExpired: () => void;
  onAction: (action: "start" | "stop" | "interrupt" | "reset") => Promise<boolean>;
  onArchive: () => Promise<boolean>;
  actionPending: boolean;
}

function sessionActions(session: Session): Array<"start" | "stop" | "interrupt" | "reset"> {
  if (session.kind === "sandbox") return [];
  const actions: Array<"start" | "stop" | "interrupt" | "reset"> = [];
  if (session.status === "stopped") actions.push("start");
  if (session.status !== "stopped") actions.push("stop");
  if (session.status === "running" && session.working) actions.push("interrupt");
  actions.push("reset");
  return actions;
}

const ACTION_LABELS = {
  start: "启动",
  stop: "停止会话",
  interrupt: "打断",
  reset: "重置会话",
} as const;

export function MessageFlow({
  projectId,
  session,
  meId,
  transcript,
  onSessionChanged,
  onSessionExpired,
  onAction,
  onArchive,
  actionPending,
  ...panel
}: MessageFlowProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  const firstPageRef = useRef(true);

  useEffect(() => {
    const el = scrollRef.current;
    if (el === null) return;
    const follow = firstPageRef.current || pinnedRef.current;
    firstPageRef.current = false;
    if (follow) el.scrollTop = el.scrollHeight;
  }, [transcript.entries.length, transcript.loading]);

  const onScroll = (): void => {
    const el = scrollRef.current;
    if (el !== null) {
      pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    }
  };

  const status = sessionStatusInfo(session);

  return (
    <Panel
      {...panel}
      className="flex min-h-0 flex-1 flex-col"
      bodyClassName="flex min-h-0 flex-1 flex-col p-0"
      title={
        <span className="flex items-center gap-2">
          {panel.title}
          <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
        </span>
      }
      actions={
        <span className="flex flex-wrap items-center gap-1.5">
          {sessionActions(session).map((action) =>
            action === "stop" || action === "reset" ? (
              <ConfirmButton
                key={`${session.id}:${action}`}
                variant="ghost"
                size="sm"
                confirmLabel="再点一次确认"
                confirmTitle={`${ACTION_LABELS[action]}：${action === "stop" ? "会话进程会结束，轨迹保留" : "代理从空的上下文重新开始，轨迹保留"}`}
                disabled={actionPending}
                onConfirm={() => void onAction(action)}
              >
                {ACTION_LABELS[action]}
              </ConfirmButton>
            ) : (
              <Button
                key={`${session.id}:${action}`}
                variant="ghost"
                size="sm"
                disabled={actionPending}
                onClick={() => void onAction(action)}
              >
                {ACTION_LABELS[action]}
              </Button>
            ),
          )}
          {canArchiveSession(session) ? (
            <ConfirmButton
              key={session.id}
              variant="ghost"
              size="sm"
              confirmLabel="再点一次删除"
              confirmTitle="删除：从清单里删掉；对话记录平台还留着"
              disabled={actionPending}
              onConfirm={() => void onArchive()}
            >
              删除
            </ConfirmButton>
          ) : null}
        </span>
      }
    >
      {transcript.streamBroken ? (
        <div className="px-5 pt-4">
          <Notice tone="info" title="实时连接断开，已切换轮询">
            消息每 2 秒对一次，仍在正常收发。
          </Notice>
        </div>
      ) : null}
      <div
        ref={scrollRef}
        onScroll={onScroll}
        className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4"
        aria-label="消息流"
      >
        <SessionEntryList transcript={transcript} meId={meId} />
      </div>
      <Composer
        projectId={projectId}
        session={session}
        recordSent={transcript.recordSent}
        onSessionChanged={onSessionChanged}
        onSessionExpired={onSessionExpired}
      />
    </Panel>
  );
}
