import { Button, Notice, Panel, StatusBadge, buttonClass } from "@nexus/ui-kit";
import { Link } from "@tanstack/react-router";
import { ListTodo, Plus } from "lucide-react";
import { useState } from "react";
import {
  PRIORITY_LABELS,
  splitTasks,
  taskStatusInfo,
  type EnqueueResult,
  type QueueTaskList,
} from "../../lib/queue.ts";
import { formatLocalTime } from "../../lib/time.ts";
import type { StickySource } from "../../lib/use-dev-workbench.ts";
import { EnqueueForm } from "../queue/enqueue-form.tsx";

export interface FocusQueuePanelProps {
  projectId: string;
  queue: StickySource<QueueTaskList>;
  onEnqueued: (result: EnqueueResult) => void;
  onSessionExpired: () => void;
}

/**
 * 聚焦区「任务队列与快速入队」卡（Phase 2A D1，DW-10、DW-13，2026-12-07）：
 * 复用既有 EnqueueForm 与 lib/queue.ts 拆分/状态函数，共享 ["queue", "tasks", projectId] 缓存；
 * 轮询失败时常显带 requestId 的 Notice 并保留 lastGood 快照。
 */
export function FocusQueuePanel({
  projectId,
  queue,
  onEnqueued,
  onSessionExpired,
}: FocusQueuePanelProps) {
  const [enqueueOpen, setEnqueueOpen] = useState(false);
  const split = queue.data !== null ? splitTasks(queue.data.tasks) : null;

  return (
    <Panel
      title="任务队列"
      icon={<ListTodo />}
      aria-label="聚焦任务队列"
      actions={
        <>
          <Button
            variant="secondary"
            size="sm"
            aria-expanded={enqueueOpen}
            onClick={() => setEnqueueOpen((open) => !open)}
          >
            <Plus />
            {enqueueOpen ? "收起入队" : "快速入队"}
          </Button>
          <Link
            to="/projects/$projectId/queue"
            params={{ projectId }}
            className={buttonClass({ variant: "ghost", size: "sm" })}
          >
            完整队列
          </Link>
        </>
      }
      bodyClassName="space-y-4 p-5"
    >
      {queue.failure !== null ? (
        <Notice tone="error" title="任务队列拉取失败" requestId={queue.failure.requestId}>
          {queue.failure.detail}
        </Notice>
      ) : null}

      {enqueueOpen ? (
        <div className="rounded-card border border-border bg-fill p-4">
          <EnqueueForm
            key={projectId}
            projectId={projectId}
            onEnqueued={onEnqueued}
            onSessionExpired={onSessionExpired}
          />
        </div>
      ) : null}

      {queue.loading ? <p className="text-ink-2">正在取任务队列……</p> : null}

      {split !== null ? (
        <div className="space-y-3">
          <p className="text-caption text-ink-3">
            在途 {String(split.open.length)} 条 · 最近收场 {String(split.finished.length)} 条
          </p>

          {split.open.length === 0 ? (
            <p className="text-ink-2">还没有在途任务。点击右上角「快速入队」可直接派单。</p>
          ) : (
            <ul aria-label="在途任务列表" className="space-y-2">
              {split.open.map((task) => {
                const status = taskStatusInfo(task.status);
                return (
                  <li
                    key={task.id}
                    className="space-y-1.5 rounded-control border border-border px-3.5 py-2.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
                        {task.priority !== "normal" ? (
                          <StatusBadge tone={task.priority === "high" ? "warn" : "neutral"}>
                            优先级：{PRIORITY_LABELS[task.priority]}
                          </StatusBadge>
                        ) : null}
                        {task.pinnedAt !== null ? (
                          <StatusBadge tone="neutral">已置顶</StatusBadge>
                        ) : null}
                      </div>
                      <div className="flex items-center gap-2">
                        <time
                          dateTime={task.createdAt}
                          title={task.createdAt}
                          className="font-mono text-caption tabular-nums text-ink-3"
                        >
                          {formatLocalTime(task.createdAt)}
                        </time>
                        {task.status === "waiting" ? (
                          <Link
                            to="/projects/$projectId/queue"
                            params={{ projectId }}
                            className="text-caption font-medium text-primary hover:underline"
                          >
                            去裁决
                          </Link>
                        ) : null}
                      </div>
                    </div>
                    <p className="line-clamp-2 break-words text-ui text-foreground">{task.text}</p>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : null}
    </Panel>
  );
}
