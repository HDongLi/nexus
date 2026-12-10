import { useMemo } from "react";
import type {
  DevChannel,
  DevWorkbenchSearch,
  WorkbenchProjectRow,
} from "../../lib/dev-workbench.ts";
import { buildWorkstationCards } from "../../lib/dev-workstation.ts";
import { isOpenTask } from "../../lib/queue.ts";
import type { useDevWorkbench } from "../../lib/use-dev-workbench.ts";
import { AskChannelPanel } from "./ask-channel-panel.tsx";
import { BuildChannelBoard } from "./build-channel-board.tsx";
import { FocusOpsPanel } from "./focus-ops-panel.tsx";
import { ProjectFocusHeader } from "./project-focus-header.tsx";

export interface DevFocusColumnProps {
  row: WorkbenchProjectRow;
  wb: ReturnType<typeof useDevWorkbench>;
  meId: string;
  channel: DevChannel;
  search: DevWorkbenchSearch;
  updateSearch: (next: DevWorkbenchSearch) => void;
  onSessionExpired: () => void;
}

/** `/dev` 聚焦工程主列（2026-12-10 T-0114 设计 1B §1）：通道头切换 + 双通道主区 + 运维回执折叠板。 */
export function DevFocusColumn({
  row,
  wb,
  meId,
  channel,
  search,
  updateSearch,
  onSessionExpired,
}: DevFocusColumnProps) {
  const projectId = row.project.id;

  const counts = useMemo(() => {
    const sessions = wb.sessions.data?.sessions ?? [];
    const proj = buildWorkstationCards({
      tasks: wb.queue.data?.tasks ?? [],
      sandboxes: wb.sandboxes.data?.sandboxes ?? [],
      sessions,
      receipts: wb.projectAllReceipts,
      rulingReceipts: wb.rulingReceipts,
    });
    return {
      topics: sessions.filter((s) => s.kind === "main" || s.kind === "chat").length,
      totalCards: proj.activeCards.length,
      blockedCards: proj.activeCards.filter((c) => c.stage === "blocked").length,
    };
  }, [
    wb.queue.data,
    wb.sandboxes.data,
    wb.sessions.data,
    wb.projectAllReceipts,
    wb.rulingReceipts,
  ]);

  const receiptFailure = wb.receipts.user.failure ?? wb.receipts.platform.failure;
  const receiptsLoaded = wb.receipts.user.loaded && wb.receipts.platform.loaded;

  return (
    <div className="min-w-0 flex-1 space-y-4">
      <ProjectFocusHeader
        row={row}
        detail={wb.detail}
        channel={channel}
        onChannelChange={(next) => updateSearch({ project: projectId, channel: next })}
        topicCount={counts.topics}
        workstationCount={counts.totalCards}
        blockedCount={counts.blockedCards}
      />

      {channel === "ask" ? (
        <AskChannelPanel
          projectId={projectId}
          meId={meId}
          sessions={wb.sessions}
          requestedSessionId={search.session}
          writeSession={wb.writeSession}
          dropSession={wb.dropSession}
          onSelectSession={(sid) =>
            updateSearch({ project: projectId, channel: "ask", session: sid })
          }
          onSandboxStarted={(sandbox, updated) => {
            if (updated !== undefined) wb.writeSession(updated);
            wb.recordCreatedSandbox(projectId, sandbox);
            wb.refreshFocused();
            updateSearch({ project: projectId, channel: "build", sandbox: sandbox.id });
          }}
          onEnqueued={(res) => {
            wb.recordEnqueuedTask(projectId, res);
            wb.refreshFocused();
            updateSearch({ project: projectId, channel: "build" });
          }}
          onSessionExpired={onSessionExpired}
        />
      ) : (
        <BuildChannelBoard
          row={row}
          meId={meId}
          focusedSandboxId={search.sandbox}
          sessions={wb.sessions}
          queue={wb.queue}
          sandboxes={wb.sandboxes}
          receipts={wb.projectAllReceipts}
          rulingReceipts={wb.rulingReceipts}
          onMarkReceiptRead={wb.receipts.markAllRead}
          onJumpToDiscussion={(sid) =>
            updateSearch({ project: projectId, channel: "ask", session: sid })
          }
          onEnqueued={(res) => {
            wb.recordEnqueuedTask(projectId, res);
            wb.refreshFocused();
          }}
          onSandboxOpened={(sandbox, updated) => {
            if (updated !== undefined) wb.writeSession(updated);
            wb.recordCreatedSandbox(projectId, sandbox);
            wb.refreshFocused();
            updateSearch({ project: projectId, channel: "build", sandbox: sandbox.id });
          }}
          onSessionChanged={wb.writeSession}
          onSessionDropped={wb.dropSession}
          onRefresh={wb.refreshFocused}
          onSessionExpired={onSessionExpired}
        />
      )}

      <FocusOpsPanel
        row={row}
        bindings={wb.bindings}
        dataMap={wb.dataMap}
        dataJobs={wb.dataJobs}
        receipts={wb.selectedReceipts}
        receiptsLoaded={receiptsLoaded}
        receiptFailure={receiptFailure}
      />
    </div>
  );
}

/** 计算当前选中工程的在途队列数（供左轨紧凑徽标用）。 */
export function countOpenQueueTasks(wb: ReturnType<typeof useDevWorkbench>): number {
  return (wb.queue.data?.tasks ?? []).filter(isOpenTask).length;
}
