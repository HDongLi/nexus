import { Button, Notice, StatusBadge, TextInput, cn } from "@nexus/ui-kit";
import { MessageSquarePlus, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, callApi } from "../../lib/api.ts";
import { TASK_NAME_PATTERN, TASK_NAME_RULE } from "../../lib/dev-workstation.ts";
import { explainFailure, type Explanation } from "../../lib/failure.ts";
import { sessionStatusInfo, sessionTitle, type Session } from "../../lib/sessions.ts";

export interface TopicSessionBarProps {
  projectId: string;
  talkSessions: readonly Session[];
  activeSessionId: string | undefined;
  onSelectSession: (sessionId: string) => void;
  onTopicCreated: (session: Session) => void;
  onSessionExpired: () => void;
}

/**
 * 通道一多主题命名会话切换条（2026-12-10 T-0114 设计 1B §3.1）：
 * 平铺置顶「主会话」与全部未归档 `chat` 命名主题会话，支持行内满足 `TASK_NAME_PATTERN` 的主题创建与字段级校验。
 */
export function TopicSessionBar({
  projectId,
  talkSessions,
  activeSessionId,
  onSelectSession,
  onTopicCreated,
  onSessionExpired,
}: TopicSessionBarProps) {
  const [newTopicOpen, setNewTopicOpen] = useState(false);
  const [topicName, setTopicName] = useState("");
  const [topicError, setTopicError] = useState<string | undefined>(undefined);
  const [topicFailure, setTopicFailure] = useState<Explanation | null>(null);
  const [creating, setCreating] = useState(false);
  const inFlight = useRef(false);

  useEffect(() => {
    setNewTopicOpen(false);
    setTopicName("");
    setTopicError(undefined);
    setTopicFailure(null);
  }, [projectId]);

  const createTopic = async (): Promise<void> => {
    if (inFlight.current) return;
    const trimmed = topicName.trim();
    if (!TASK_NAME_PATTERN.test(trimmed)) {
      setTopicError(TASK_NAME_RULE);
      setTopicFailure(null);
      return;
    }
    setTopicError(undefined);
    setTopicFailure(null);
    inFlight.current = true;
    setCreating(true);

    const result = await callApi(() =>
      api.POST("/api/v1/projects/{projectId}/sessions", {
        params: { path: { projectId } },
        body: { kind: "chat", name: trimmed },
      }),
    );
    inFlight.current = false;
    setCreating(false);
    if (!result.ok) {
      if (result.failure.code === "auth_required") {
        onSessionExpired();
        return;
      }
      const explained = explainFailure(result.failure, result.details);
      if (result.failure.code === "sessions_name_taken") {
        setTopicError(explained.title);
        return;
      }
      setTopicFailure(explained);
      return;
    }
    setTopicName("");
    setNewTopicOpen(false);
    onTopicCreated(result.data.session);
  };

  return (
    <div className="space-y-2 border-b border-border bg-fill px-4 py-2.5">
      <div role="tablist" aria-label="讨论主题列表" className="flex flex-wrap items-center gap-1.5">
        {talkSessions.map((session) => {
          const selected = session.id === activeSessionId;
          const info = sessionStatusInfo(session);
          return (
            <button
              key={session.id}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => onSelectSession(session.id)}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-control border px-2.5 py-1 text-caption font-medium transition-colors",
                selected
                  ? "border-primary/40 bg-card text-primary"
                  : "border-transparent text-ink-2 hover:bg-fill-strong hover:text-foreground",
              )}
            >
              <span>{sessionTitle(session)}</span>
              <StatusBadge tone={info.tone}>{info.label}</StatusBadge>
            </button>
          );
        })}
        <Button
          variant="ghost"
          size="sm"
          aria-expanded={newTopicOpen}
          onClick={() => {
            setNewTopicOpen((open) => !open);
            setTopicError(undefined);
            setTopicFailure(null);
          }}
        >
          <MessageSquarePlus />+ 新建主题
        </Button>
      </div>

      {newTopicOpen ? (
        <form
          noValidate
          className="flex flex-wrap items-start gap-2 pt-1"
          onSubmit={(event) => {
            event.preventDefault();
            void createTopic();
          }}
        >
          <div className="min-w-48 flex-1">
            <TextInput
              label="新主题名称"
              placeholder="例如 export-plan"
              value={topicName}
              disabled={creating}
              autoCapitalize="none"
              autoComplete="off"
              spellCheck={false}
              error={topicError}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  setNewTopicOpen(false);
                  setTopicError(undefined);
                }
              }}
              onChange={(event) => {
                setTopicName(event.target.value);
                if (topicError !== undefined) setTopicError(undefined);
              }}
            />
          </div>
          <div className="flex items-center gap-1.5 pt-6">
            <Button type="submit" size="sm" disabled={creating} aria-busy={creating}>
              创建主题
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="取消新建主题"
              disabled={creating}
              onClick={() => {
                setNewTopicOpen(false);
                setTopicError(undefined);
              }}
            >
              <X />
            </Button>
          </div>
        </form>
      ) : null}

      {topicFailure !== null ? (
        <Notice tone="error" title={topicFailure.title} requestId={topicFailure.requestId}>
          {topicFailure.detail}
        </Notice>
      ) : null}
    </div>
  );
}
