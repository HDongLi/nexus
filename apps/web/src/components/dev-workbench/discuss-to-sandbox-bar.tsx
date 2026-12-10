import { Button, Notice, TextArea, TextInput } from "@nexus/ui-kit";
import { FlaskConical, ListPlus, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, callApi } from "../../lib/api.ts";
import {
  TASK_NAME_PATTERN,
  TASK_NAME_RULE,
  deriveSandboxDraftFromTopic,
} from "../../lib/dev-workstation.ts";
import { explainFailure, type Explanation } from "../../lib/failure.ts";
import type { EnqueueResult } from "../../lib/queue.ts";
import {
  messageTooLong,
  sessionTitle,
  type Entry,
  type Sandbox,
  type Session,
} from "../../lib/sessions.ts";
import { useDelayedFlag } from "../../lib/use-delayed-flag.ts";

export interface DiscussToSandboxBarProps {
  projectId: string;
  session: Session;
  entries: readonly Entry[];
  onClose: () => void;
  onSandboxStarted: (sandbox: Sandbox, updatedSession?: Session) => void;
  onEnqueued: (result: EnqueueResult) => void;
  onSessionExpired: () => void;
}

/**
 * 「按当前讨论新建沙盒施工」内联转化卡（2026-12-10 T-0114 设计 1B §3.2）：
 * - 在消息流下方原地展开，不遮挡聊天历史，零浏览器原生弹窗；
 * - 智能预填合规 `task` 短名、可编辑施工指令摘要与 `sourceSessionId: session.id`；
 * - 支持「立即开沙盒施工」（建沙盒 + 注入首条指令；配额满提示改入队）与「加入施工队列」。
 */
export function DiscussToSandboxBar({
  projectId,
  session,
  entries,
  onClose,
  onSandboxStarted,
  onEnqueued,
  onSessionExpired,
}: DiscussToSandboxBarProps) {
  const initial = deriveSandboxDraftFromTopic({ session, entries });
  const [task, setTask] = useState(initial.task);
  const [prompt, setPrompt] = useState(initial.prompt);
  const [taskError, setTaskError] = useState<string | undefined>(undefined);
  const [promptError, setPromptError] = useState<string | undefined>(undefined);
  const [failure, setFailure] = useState<Explanation | null>(null);
  const [quotaFull, setQuotaFull] = useState(false);
  const [busyMode, setBusyMode] = useState<"sandbox" | "queue" | null>(null);
  const delayedBusy = useDelayedFlag(busyMode !== null);
  const inFlight = useRef(false);

  // 切换讨论会话时重新预填对应主题的短名与摘要。
  useEffect(() => {
    const draft = deriveSandboxDraftFromTopic({ session, entries });
    setTask(draft.task);
    setPrompt(draft.prompt);
    setTaskError(undefined);
    setPromptError(undefined);
    setFailure(null);
    setQuotaFull(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅在切换会话编号时重置草稿，避免流增量冲掉用户正在改的字
  }, [session.id]);

  const validatePrompt = (): string | null => {
    const trimmed = prompt.trim();
    if (trimmed === "") {
      setPromptError("请填写发给沙盒的首条施工指令。");
      return null;
    }
    if (messageTooLong(trimmed)) {
      setPromptError("施工指令最多 20000 个字。");
      return null;
    }
    setPromptError(undefined);
    return trimmed;
  };

  const handleOpenSandbox = async (): Promise<void> => {
    if (inFlight.current) return;
    const trimmedTask = task.trim();
    if (!TASK_NAME_PATTERN.test(trimmedTask)) {
      setTaskError(TASK_NAME_RULE);
      return;
    }
    setTaskError(undefined);
    const validPrompt = validatePrompt();
    if (validPrompt === null) return;

    inFlight.current = true;
    setBusyMode("sandbox");
    setFailure(null);

    const created = await callApi(() =>
      api.POST("/api/v1/projects/{projectId}/sandboxes", {
        params: { path: { projectId } },
        body: { task: trimmedTask, sourceSessionId: session.id },
      }),
    );
    if (!created.ok) {
      inFlight.current = false;
      setBusyMode(null);
      if (created.failure.code === "auth_required") {
        onSessionExpired();
        return;
      }
      const explained = explainFailure(created.failure, created.details);
      if (created.failure.code === "sessions_name_taken") {
        setTaskError(explained.title);
        return;
      }
      if (created.failure.code === "sessions_quota_exceeded") {
        setQuotaFull(true);
      }
      setFailure(explained);
      return;
    }

    const sandbox = created.data.sandbox;
    const sent = await callApi(() =>
      api.POST("/api/v1/projects/{projectId}/sessions/{sessionId}/messages", {
        params: { path: { projectId, sessionId: sandbox.sessionId } },
        body: { text: validPrompt },
      }),
    );
    inFlight.current = false;
    setBusyMode(null);
    if (!sent.ok && sent.failure.code === "auth_required") {
      onSessionExpired();
      return;
    }
    onSandboxStarted(sandbox, sent.ok ? sent.data.session : undefined);
  };

  const handleEnqueue = async (): Promise<void> => {
    if (inFlight.current) return;
    const validPrompt = validatePrompt();
    if (validPrompt === null) return;

    inFlight.current = true;
    setBusyMode("queue");
    setFailure(null);

    const result = await callApi(() =>
      api.POST("/api/v1/projects/{projectId}/queue/tasks", {
        params: { path: { projectId } },
        body: { text: validPrompt, sourceSessionId: session.id },
      }),
    );
    inFlight.current = false;
    setBusyMode(null);
    if (!result.ok) {
      if (result.failure.code === "auth_required") {
        onSessionExpired();
        return;
      }
      setFailure(explainFailure(result.failure, result.details));
      return;
    }
    onEnqueued(result.data);
  };

  return (
    <section
      aria-label="按当前讨论新建沙盒施工"
      className="space-y-3 border-t border-border bg-fill px-5 py-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-ui font-semibold text-foreground">按当前讨论新建沙盒施工</h3>
          <p className="text-caption text-ink-2">
            源自讨论：{sessionTitle(session)}（将在独立工作树施工并保留讨论溯源）
          </p>
        </div>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="收起沙盒转化栏"
          disabled={busyMode !== null}
          onClick={onClose}
        >
          <X />
        </Button>
      </div>

      {failure !== null ? (
        <Notice tone="error" title={failure.title} requestId={failure.requestId}>
          {failure.detail}
          {quotaFull ? " 可直接点击下方「加入施工队列」，空出工位后将自动派发。" : ""}
        </Notice>
      ) : null}

      <TextInput
        label="任务短名"
        value={task}
        disabled={busyMode !== null}
        autoCapitalize="none"
        autoComplete="off"
        spellCheck={false}
        hint={TASK_NAME_RULE}
        error={taskError}
        onBlur={() => {
          if (task.trim() !== "" && !TASK_NAME_PATTERN.test(task.trim())) {
            setTaskError(TASK_NAME_RULE);
          }
        }}
        onChange={(event) => {
          setTask(event.target.value);
          if (taskError !== undefined) setTaskError(undefined);
        }}
      />

      <TextArea
        label="首条施工指令摘要"
        rows={4}
        value={prompt}
        disabled={busyMode !== null}
        error={promptError}
        onChange={(event) => {
          setPrompt(event.target.value);
          if (promptError !== undefined) setPromptError(undefined);
        }}
      />

      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button variant="ghost" size="sm" disabled={busyMode !== null} onClick={onClose}>
          取消
        </Button>
        <Button
          variant={quotaFull ? "default" : "secondary"}
          size="sm"
          disabled={busyMode !== null}
          aria-busy={busyMode === "queue"}
          onClick={() => void handleEnqueue()}
        >
          <ListPlus />
          {delayedBusy && busyMode === "queue" ? "正在入队…" : "加入施工队列"}
        </Button>
        <Button
          variant={quotaFull ? "secondary" : "default"}
          size="sm"
          disabled={busyMode !== null}
          aria-busy={busyMode === "sandbox"}
          onClick={() => void handleOpenSandbox()}
        >
          <FlaskConical />
          {delayedBusy && busyMode === "sandbox" ? "正在开沙盒…" : "立即开沙盒施工"}
        </Button>
      </div>
    </section>
  );
}
