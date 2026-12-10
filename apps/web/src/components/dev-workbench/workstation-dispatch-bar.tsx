import { Button, Notice, Panel, TextInput } from "@nexus/ui-kit";
import { FlaskConical, ListPlus } from "lucide-react";
import { useRef, useState } from "react";
import { api, callApi } from "../../lib/api.ts";
import { TASK_NAME_PATTERN, TASK_NAME_RULE } from "../../lib/dev-workstation.ts";
import { explainFailure, type Explanation } from "../../lib/failure.ts";
import { inspectionHitsLine, type EnqueueResult } from "../../lib/queue.ts";
import {
  messageTooLong,
  quotaLine,
  redactedCount,
  type Sandbox,
  type Session,
} from "../../lib/sessions.ts";
import { useDelayedFlag } from "../../lib/use-delayed-flag.ts";

export interface WorkstationDispatchBarProps {
  projectId: string;
  quota: number | undefined;
  activeCount: number;
  onEnqueued: (result: EnqueueResult) => void;
  onSandboxOpened: (sandbox: Sandbox, updatedSession?: Session) => void;
  onSessionExpired: () => void;
}

/**
 * 通道二顶部一句话快派栏（2026-12-10 T-0114 设计 1B §4.1）：
 * 默认单行输入回车即「加入队列」，支持一键切换「直开沙盒」模式，右侧实时显示沙盒配额余量。
 */
export function WorkstationDispatchBar({
  projectId,
  quota,
  activeCount,
  onEnqueued,
  onSandboxOpened,
  onSessionExpired,
}: WorkstationDispatchBarProps) {
  const [mode, setMode] = useState<"queue" | "sandbox">("queue");
  const [queueText, setQueueText] = useState("");
  const [queueError, setQueueError] = useState<string | undefined>(undefined);
  const [taskName, setTaskName] = useState("");
  const [taskError, setTaskError] = useState<string | undefined>(undefined);
  const [initialPrompt, setInitialPrompt] = useState("");
  const [failure, setFailure] = useState<Explanation | null>(null);
  const [blockedLine, setBlockedLine] = useState<string | null>(null);
  const [redactedNote, setRedactedNote] = useState<number | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const busy = useDelayedFlag(submitting);
  const inFlight = useRef(false);

  const submitQueue = async (): Promise<void> => {
    if (inFlight.current) return;
    const trimmed = queueText.trim();
    if (trimmed === "") {
      setQueueError("请输入要交给施工队列的一句话任务说明。");
      return;
    }
    if (messageTooLong(trimmed)) {
      setQueueError("任务说明最多 20000 个字。");
      return;
    }
    setQueueError(undefined);
    setFailure(null);
    setBlockedLine(null);
    setRedactedNote(null);
    inFlight.current = true;
    setSubmitting(true);

    const result = await callApi(() =>
      api.POST("/api/v1/projects/{projectId}/queue/tasks", {
        params: { path: { projectId } },
        body: { text: trimmed },
      }),
    );
    inFlight.current = false;
    setSubmitting(false);
    if (!result.ok) {
      if (result.failure.code === "auth_required") {
        onSessionExpired();
        return;
      }
      setFailure(explainFailure(result.failure, result.details));
      if (result.failure.code === "queue_text_blocked" && result.details.hits !== undefined) {
        setBlockedLine(inspectionHitsLine(result.details.hits));
      }
      return;
    }
    setQueueText("");
    const hits = result.data.inspection?.hits ?? [];
    if (hits.length > 0) setRedactedNote(redactedCount(hits));
    onEnqueued(result.data);
  };

  const submitSandbox = async (): Promise<void> => {
    if (inFlight.current) return;
    const trimmedTask = taskName.trim();
    if (!TASK_NAME_PATTERN.test(trimmedTask)) {
      setTaskError(TASK_NAME_RULE);
      return;
    }
    setTaskError(undefined);
    setFailure(null);
    setBlockedLine(null);
    inFlight.current = true;
    setSubmitting(true);

    const created = await callApi(() =>
      api.POST("/api/v1/projects/{projectId}/sandboxes", {
        params: { path: { projectId } },
        body: { task: trimmedTask },
      }),
    );
    if (!created.ok) {
      inFlight.current = false;
      setSubmitting(false);
      if (created.failure.code === "auth_required") {
        onSessionExpired();
        return;
      }
      const explained = explainFailure(created.failure, created.details);
      if (created.failure.code === "sessions_name_taken") {
        setTaskError(explained.title);
        return;
      }
      setFailure(explained);
      return;
    }

    const box = created.data.sandbox;
    let updatedSession: Session | undefined;
    const prompt = initialPrompt.trim();
    if (prompt !== "" && !messageTooLong(prompt)) {
      const sent = await callApi(() =>
        api.POST("/api/v1/projects/{projectId}/sessions/{sessionId}/messages", {
          params: { path: { projectId, sessionId: box.sessionId } },
          body: { text: prompt },
        }),
      );
      if (!sent.ok && sent.failure.code === "auth_required") {
        inFlight.current = false;
        setSubmitting(false);
        onSessionExpired();
        return;
      }
      if (sent.ok) updatedSession = sent.data.session;
    }

    inFlight.current = false;
    setSubmitting(false);
    setTaskName("");
    setInitialPrompt("");
    onSandboxOpened(box, updatedSession);
  };

  return (
    <Panel aria-label="施工快派栏" bodyClassName="space-y-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div role="group" aria-label="派发方式" className="flex flex-wrap items-center gap-1.5">
          <Button
            variant={mode === "queue" ? "secondary" : "ghost"}
            size="sm"
            aria-pressed={mode === "queue"}
            onClick={() => {
              setMode("queue");
              setFailure(null);
            }}
          >
            <ListPlus />
            一句话入队
          </Button>
          <Button
            variant={mode === "sandbox" ? "secondary" : "ghost"}
            size="sm"
            aria-pressed={mode === "sandbox"}
            onClick={() => {
              setMode("sandbox");
              setFailure(null);
            }}
          >
            <FlaskConical />
            直开沙盒
          </Button>
        </div>
        {quota !== undefined ? (
          <span className="text-caption text-ink-3">{quotaLine(quota, activeCount)}</span>
        ) : null}
      </div>

      {failure !== null ? (
        <Notice tone="error" title={failure.title} requestId={failure.requestId}>
          {failure.detail}
          {blockedLine !== null && blockedLine !== "" ? `（${blockedLine}）` : ""}
        </Notice>
      ) : null}

      {redactedNote !== null ? (
        <p className="text-caption text-ink-2">已自动脱敏 {String(redactedNote)} 项</p>
      ) : null}

      {mode === "queue" ? (
        <form
          noValidate
          className="flex flex-wrap items-start gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void submitQueue();
          }}
        >
          <div className="min-w-52 flex-1">
            <TextInput
              label="施工任务说明"
              placeholder="输入施工要求，回车立即加入队列等空槽开沙盒"
              value={queueText}
              disabled={submitting}
              error={queueError}
              onChange={(event) => {
                setQueueText(event.target.value);
                if (queueError !== undefined) setQueueError(undefined);
              }}
            />
          </div>
          <div className="pt-6">
            <Button type="submit" disabled={submitting} aria-busy={submitting}>
              <ListPlus />
              {busy ? "入队中…" : "加入队列"}
            </Button>
          </div>
        </form>
      ) : (
        <form
          noValidate
          className="grid grid-cols-1 gap-3 md:grid-cols-12 md:items-start"
          onSubmit={(event) => {
            event.preventDefault();
            void submitSandbox();
          }}
        >
          <div className="md:col-span-4">
            <TextInput
              label="任务短名"
              placeholder="例如 fix-export"
              value={taskName}
              disabled={submitting}
              autoCapitalize="none"
              autoComplete="off"
              spellCheck={false}
              error={taskError}
              onChange={(event) => {
                setTaskName(event.target.value);
                if (taskError !== undefined) setTaskError(undefined);
              }}
            />
          </div>
          <div className="md:col-span-6">
            <TextInput
              label="首条施工指令（可省）"
              placeholder="建好沙盒后立即发给代理的首条指令"
              value={initialPrompt}
              disabled={submitting}
              onChange={(event) => setInitialPrompt(event.target.value)}
            />
          </div>
          <div className="md:col-span-2 md:pt-6">
            <Button type="submit" className="w-full" disabled={submitting} aria-busy={submitting}>
              <FlaskConical />
              {busy ? "开启中…" : "开沙盒"}
            </Button>
          </div>
        </form>
      )}
    </Panel>
  );
}
