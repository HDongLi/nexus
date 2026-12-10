import { useState } from "react";
import { api, callApi } from "../../lib/api.ts";
import type { WorkstationCardModel } from "../../lib/dev-workstation.ts";
import { explainFailure, type Explanation } from "../../lib/failure.ts";
import type { QueueTask } from "../../lib/queue.ts";
import type { Receipt } from "../../lib/receipt-inbox.ts";
import type { Session } from "../../lib/sessions.ts";

/**
 * 判断行内回话后是否应串调队列 `POST .../queue/tasks/{taskId}/resume`（2026-12-10 审查 #190 修复）：
 * 除前端已观测到 `task.status === "waiting"` 外，当 5s 回执轮询先于 10s 队列轮询拿到 `blocked` 或带 `asks` 的回执、
 * 本地 `task.status` 仍停留在 `"running"` 快照时，同样触发 `resume`（若后端尚未切入 `waiting`，409 `queue_not_waiting` 已幂等忽略）。
 */
export function shouldResumeTaskOnReply(
  task: Pick<QueueTask, "status"> | undefined,
  receipt: Pick<Receipt, "status" | "asks"> | null,
): boolean {
  if (task === undefined) return false;
  if (task.status === "waiting") return true;
  return (
    task.status === "running" && (receipt?.status === "blocked" || (receipt?.asks.length ?? 0) > 0)
  );
}

export interface UseWorkstationCardActionsInput {
  projectId: string;
  card: WorkstationCardModel;
  onSessionChanged: (session: Session) => void;
  onSessionDropped: (sessionId: string) => void;
  onRefresh: () => void;
  onSessionExpired: () => void;
}

/**
 * 单张施工工位卡的写动作编排钩子（2026-12-10 T-0114 设计 1B §4.1、§4.2，拆出守住单文件 ≤ 300 行）：
 * 承接队列置顶/取消/重试、沙盒合入/废弃/强制废弃、以及受阻行内回话并自动串调队列 `resume`。
 */
export function useWorkstationCardActions({
  projectId,
  card,
  onSessionChanged,
  onSessionDropped,
  onRefresh,
  onSessionExpired,
}: UseWorkstationCardActionsInput) {
  const { sandbox: box, task } = card;
  const [pending, setPending] = useState(false);
  const [forceUnlocked, setForceUnlocked] = useState(false);
  const [actionFailure, setActionFailure] = useState<Explanation | null>(null);
  const [replyPending, setReplyPending] = useState(false);
  const [replyFailure, setReplyFailure] = useState<Explanation | null>(null);

  const handleQueueAction = async (
    action: "pin" | "cancel" | "retry" | "resume",
  ): Promise<void> => {
    if (task === undefined || pending) return;
    setPending(true);
    setActionFailure(null);
    const path =
      action === "pin"
        ? "/api/v1/projects/{projectId}/queue/tasks/{taskId}/pin"
        : action === "cancel"
          ? "/api/v1/projects/{projectId}/queue/tasks/{taskId}/cancel"
          : action === "resume"
            ? "/api/v1/projects/{projectId}/queue/tasks/{taskId}/resume"
            : "/api/v1/projects/{projectId}/queue/tasks/{taskId}/retry";
    const result = await callApi(() =>
      api.POST(path, { params: { path: { projectId, taskId: task.id } } }),
    );
    setPending(false);
    if (!result.ok) {
      if (result.failure.code === "auth_required") {
        onSessionExpired();
        return;
      }
      setActionFailure(explainFailure(result.failure, result.details));
      return;
    }
    onRefresh();
  };

  const handleMerge = async (): Promise<void> => {
    if (box === undefined || pending) return;
    setPending(true);
    setActionFailure(null);
    const result = await callApi(() =>
      api.POST("/api/v1/projects/{projectId}/sandboxes/{sandboxId}/merge", {
        params: { path: { projectId, sandboxId: box.id } },
      }),
    );
    setPending(false);
    if (!result.ok) {
      if (result.failure.code === "auth_required") {
        onSessionExpired();
        return;
      }
      setActionFailure(explainFailure(result.failure, result.details));
      onRefresh();
      return;
    }
    onRefresh();
  };

  const handleDiscard = async (force: boolean): Promise<void> => {
    if (box === undefined || pending) return;
    setPending(true);
    setActionFailure(null);
    const result = await callApi(() =>
      api.POST("/api/v1/projects/{projectId}/sandboxes/{sandboxId}/discard", {
        params: { path: { projectId, sandboxId: box.id } },
        body: force ? { force: true } : {},
      }),
    );
    setPending(false);
    if (!result.ok) {
      if (result.failure.code === "auth_required") {
        onSessionExpired();
        return;
      }
      if (result.failure.code === "sessions_sandbox_unmerged") setForceUnlocked(true);
      setActionFailure(explainFailure(result.failure, result.details));
      return;
    }
    onSessionDropped(box.sessionId);
    onRefresh();
  };

  const sendInlineReply = async (textToSend: string): Promise<boolean> => {
    if (box === undefined || replyPending) return false;
    const trimmed = textToSend.trim();
    if (trimmed === "") return false;
    setReplyPending(true);
    setReplyFailure(null);
    const sent = await callApi(() =>
      api.POST("/api/v1/projects/{projectId}/sessions/{sessionId}/messages", {
        params: { path: { projectId, sessionId: box.sessionId } },
        body: { text: trimmed },
      }),
    );
    if (!sent.ok) {
      setReplyPending(false);
      if (sent.failure.code === "auth_required") {
        onSessionExpired();
        return false;
      }
      setReplyFailure(explainFailure(sent.failure, sent.details));
      return false;
    }
    onSessionChanged(sent.data.session);
    // 关联队列任务已进 waiting 或本地快照仍在 running 但已收到受阻/待确认回执时自动串调 resume（2026-12-10 审查 #190）。
    if (task !== undefined && shouldResumeTaskOnReply(task, card.receipt)) {
      const resumed = await callApi(() =>
        api.POST("/api/v1/projects/{projectId}/queue/tasks/{taskId}/resume", {
          params: { path: { projectId, taskId: task.id } },
        }),
      );
      if (!resumed.ok && resumed.failure.code === "auth_required") {
        setReplyPending(false);
        onSessionExpired();
        return false;
      }
      if (
        !resumed.ok &&
        resumed.failure.code !== "queue_not_waiting" &&
        resumed.failure.code !== "queue_task_closed"
      ) {
        setReplyFailure(explainFailure(resumed.failure, resumed.details));
      }
    }
    setReplyPending(false);
    onRefresh();
    return true;
  };

  return {
    pending,
    forceUnlocked,
    actionFailure,
    replyPending,
    replyFailure,
    handleQueueAction,
    handleMerge,
    handleDiscard,
    sendInlineReply,
  };
}

export type WorkstationCardActions = ReturnType<typeof useWorkstationCardActions>;
