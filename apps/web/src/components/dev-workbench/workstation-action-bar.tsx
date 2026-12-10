import { Button, ConfirmButton, Notice } from "@nexus/ui-kit";
import { GitMerge, Pin, RefreshCw, RotateCcw, Trash2 } from "lucide-react";
import type { Binding } from "../../lib/deploy.ts";
import type { WorkstationCardModel } from "../../lib/dev-workstation.ts";
import type { WorkstationCardActions } from "./use-workstation-card-actions.ts";
import { WorkstationReleaseBox } from "./workstation-release-box.tsx";

export interface WorkstationActionBarProps {
  card: WorkstationCardModel;
  acts: WorkstationCardActions;
  bindings: readonly Binding[];
  serverNames: ReadonlyMap<string, string>;
  onRefresh: () => void;
  onSessionExpired: () => void;
}

/** 施工工位卡底部动作栏（2026-12-10 T-0114 设计 1B §4.2 ③）：8 秒两步确认合入、预检发布、废弃与强制废弃。 */
export function WorkstationActionBar({
  card,
  acts,
  bindings,
  serverNames,
  onRefresh,
  onSessionExpired,
}: WorkstationActionBarProps) {
  const { sandbox: box, task } = card;

  return (
    <>
      {acts.actionFailure !== null ? (
        <Notice
          tone="error"
          title={acts.actionFailure.title}
          requestId={acts.actionFailure.requestId}
        >
          {acts.actionFailure.detail}
        </Notice>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        {task?.status === "queued" ? (
          <>
            <Button
              variant="ghost"
              size="sm"
              disabled={acts.pending}
              onClick={() => void acts.handleQueueAction("pin")}
            >
              <Pin />
              置顶
            </Button>
            <ConfirmButton
              key={`${card.key}:cancel-queued`}
              variant="secondary"
              size="sm"
              confirmLabel="再点一次取消"
              confirmTitle="取消排队：任务将标为已取消，不再分配沙盒"
              disabled={acts.pending}
              onConfirm={() => void acts.handleQueueAction("cancel")}
            >
              取消排队
            </ConfirmButton>
          </>
        ) : null}

        {task?.status === "failed" || task?.status === "canceled" ? (
          <Button
            variant="secondary"
            size="sm"
            disabled={acts.pending}
            onClick={() => void acts.handleQueueAction("retry")}
          >
            <RotateCcw />
            重试
          </Button>
        ) : null}

        {box !== undefined && box.state !== "merged" ? (
          <ConfirmButton
            key={`${box.id}:merge`}
            variant={card.stage === "ready_to_merge" ? "default" : "secondary"}
            size="sm"
            confirmLabel="再点一次合入"
            confirmTitle="合入：把沙盒任务分支并进默认分支；若遇冲突整体撤回且默认分支不动"
            disabled={acts.pending}
            onConfirm={() => void acts.handleMerge()}
          >
            <GitMerge />
            合入
          </ConfirmButton>
        ) : null}

        {box !== undefined ? (
          <WorkstationReleaseBox
            cardId={card.key}
            bindings={bindings}
            serverNames={serverNames}
            disabled={acts.pending}
            onRefresh={onRefresh}
            onSessionExpired={onSessionExpired}
          />
        ) : null}

        {box !== undefined ? (
          <ConfirmButton
            key={acts.forceUnlocked ? `${box.id}:force-discard` : `${box.id}:discard`}
            variant={acts.forceUnlocked ? "destructive" : "secondary"}
            size="sm"
            confirmLabel={acts.forceUnlocked ? "再点一次强制废弃" : "再点一次废弃"}
            confirmTitle={
              acts.forceUnlocked
                ? "强制废弃：未合入提交、工作树与分支都会被永久清理"
                : "废弃：清理任务工作树与分支并释放任务名"
            }
            disabled={acts.pending}
            onConfirm={() => void acts.handleDiscard(acts.forceUnlocked)}
          >
            <Trash2 />
            {acts.forceUnlocked ? "强制废弃" : "废弃"}
          </ConfirmButton>
        ) : null}

        {acts.pending ? (
          <span className="inline-flex items-center gap-1 text-caption text-ink-3">
            <RefreshCw aria-hidden="true" className="size-3.5 animate-spin" />
            处理中…
          </span>
        ) : null}
      </div>
    </>
  );
}
