import { Notice, Panel, StatusBadge } from "@nexus/ui-kit";
import { FlaskConical } from "lucide-react";
import { useMemo } from "react";
import type { Binding } from "../../lib/deploy.ts";
import type { WorkbenchProjectRow, WorkbenchReceiptItem } from "../../lib/dev-workbench.ts";
import { buildWorkstationCards } from "../../lib/dev-workstation.ts";
import type { EnqueueResult, QueueTaskList } from "../../lib/queue.ts";
import type { Receipt, ReceiptAudience } from "../../lib/receipt-inbox.ts";
import {
  activeSandboxes,
  type Sandbox,
  type SandboxList,
  type Session,
  type SessionList,
} from "../../lib/sessions.ts";
import type { StickySource } from "../../lib/use-dev-workbench.ts";
import { PreviewPanel } from "../preview-relay/preview-panel.tsx";
import { WorkstationCard } from "./workstation-card.tsx";
import { WorkstationDispatchBar } from "./workstation-dispatch-bar.tsx";

export interface BuildChannelBoardProps {
  row: WorkbenchProjectRow;
  meId: string;
  focusedSandboxId: string | undefined;
  sessions: StickySource<SessionList>;
  queue: StickySource<QueueTaskList>;
  sandboxes: StickySource<SandboxList>;
  receipts: readonly WorkbenchReceiptItem[];
  rulingReceipts: ReadonlyMap<number, Receipt>;
  onMarkReceiptRead: (audience: ReceiptAudience) => void;
  onJumpToDiscussion: (sessionId: string) => void;
  onEnqueued: (result: EnqueueResult) => void;
  onSandboxOpened: (sandbox: Sandbox, updatedSession?: Session) => void;
  onSessionChanged: (session: Session) => void;
  onSessionDropped: (sessionId: string) => void;
  onRefresh: () => void;
  onSessionExpired: () => void;
}

/**
 * 主区通道二：A2A 风格施工工位看板（2026-12-10 T-0114 设计 1B §4）：
 * - 顶部 `WorkstationDispatchBar` 一句话入队/直开沙盒 + 配额余量；
 * - 直接挂载 `PreviewPanel`（零修改 387 行文件，删除薄皮 `preview-slot.tsx`）；
 * - 按 `sandboxId` 去重投影四阶段工位卡片（`受阻待确认 → 完工待合入 → 沙盒施工中 → 排队中`）及可折叠「近期已合入」。
 */
export function BuildChannelBoard({
  row,
  meId,
  focusedSandboxId,
  sessions,
  queue,
  sandboxes,
  receipts,
  rulingReceipts,
  onMarkReceiptRead,
  onJumpToDiscussion,
  onEnqueued,
  onSandboxOpened,
  onSessionChanged,
  onSessionDropped,
  onRefresh,
  onSessionExpired,
}: BuildChannelBoardProps) {
  const projectId = row.project.id;
  const projectSlug = row.project.slug;

  const serverNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const loc of row.dataMap?.locations ?? []) {
      if (loc.serverName !== "") map.set(loc.serverId, loc.serverName);
    }
    return map;
  }, [row.dataMap]);

  const allBoxes = sandboxes.data?.sandboxes ?? [];
  const activeBoxCount = useMemo(() => activeSandboxes(allBoxes).length, [allBoxes]);
  const projection = useMemo(
    () =>
      buildWorkstationCards({
        tasks: queue.data?.tasks ?? [],
        sandboxes: allBoxes,
        sessions: sessions.data?.sessions ?? [],
        receipts,
        rulingReceipts,
      }),
    [queue.data, allBoxes, sessions.data, receipts, rulingReceipts],
  );

  const stageCounts = useMemo(() => {
    const counts = { blocked: 0, ready_to_merge: 0, building: 0, queued: 0 };
    for (const card of projection.activeCards) counts[card.stage] += 1;
    return counts;
  }, [projection.activeCards]);

  const bindings: readonly Binding[] = row.bindings;
  const loadingInitial = queue.loading && sandboxes.loading;

  return (
    <div className="space-y-4">
      <WorkstationDispatchBar
        projectId={projectId}
        quota={sandboxes.data?.quota}
        activeCount={activeBoxCount}
        onEnqueued={onEnqueued}
        onSandboxOpened={onSandboxOpened}
        onSessionExpired={onSessionExpired}
      />

      <PreviewPanel projectId={projectId} projectSlug={projectSlug} />

      <Panel
        title={`施工工位 (${String(projection.activeCards.length)})`}
        icon={<FlaskConical />}
        aria-label="施工工位看板"
        actions={
          <div className="flex flex-wrap items-center gap-1.5">
            {stageCounts.blocked > 0 ? (
              <StatusBadge tone="warn">受阻待确认 {String(stageCounts.blocked)}</StatusBadge>
            ) : null}
            {stageCounts.ready_to_merge > 0 ? (
              <StatusBadge tone="ok">完工待合入 {String(stageCounts.ready_to_merge)}</StatusBadge>
            ) : null}
            {stageCounts.building > 0 ? (
              <StatusBadge tone="ok">沙盒施工中 {String(stageCounts.building)}</StatusBadge>
            ) : null}
            {stageCounts.queued > 0 ? (
              <StatusBadge tone="neutral">排队中 {String(stageCounts.queued)}</StatusBadge>
            ) : null}
          </div>
        }
        bodyClassName="space-y-4 p-5"
      >
        {queue.failure !== null ? (
          <Notice tone="error" title="任务队列拉取失败" requestId={queue.failure.requestId}>
            {queue.failure.detail}
          </Notice>
        ) : null}
        {sandboxes.failure !== null ? (
          <Notice tone="error" title="沙盒清单拉取失败" requestId={sandboxes.failure.requestId}>
            {sandboxes.failure.detail}
          </Notice>
        ) : null}

        {loadingInitial ? (
          <p className="text-ink-2">正在加载施工工位……</p>
        ) : projection.activeCards.length === 0 ? (
          <p className="py-4 text-center text-ink-2">
            当前没有活跃施工工位。可在上方输入任务加入队列，或从「探索与问答」将讨论一键转化为沙盒。
          </p>
        ) : (
          <ul aria-label="施工工位列表" className="space-y-4">
            {projection.activeCards.map((card) => (
              <WorkstationCard
                key={card.key}
                projectId={projectId}
                meId={meId}
                card={card}
                highlighted={
                  focusedSandboxId !== undefined &&
                  card.sandbox !== undefined &&
                  card.sandbox.id === focusedSandboxId
                }
                bindings={bindings}
                serverNames={serverNames}
                onJumpToDiscussion={onJumpToDiscussion}
                onMarkReceiptRead={onMarkReceiptRead}
                onSessionChanged={onSessionChanged}
                onSessionDropped={onSessionDropped}
                onRefresh={onRefresh}
                onSessionExpired={onSessionExpired}
              />
            ))}
          </ul>
        )}

        {projection.mergedCards.length > 0 ? (
          <details className="rounded-control border border-border bg-fill p-3">
            <summary className="cursor-pointer text-ui font-medium text-foreground">
              近期已合入（{String(projection.mergedCards.length)}）
            </summary>
            <ul aria-label="近期已合入工位列表" className="mt-3 space-y-3">
              {projection.mergedCards.map((card) => (
                <WorkstationCard
                  key={card.key}
                  projectId={projectId}
                  meId={meId}
                  card={card}
                  highlighted={
                    focusedSandboxId !== undefined &&
                    card.sandbox !== undefined &&
                    card.sandbox.id === focusedSandboxId
                  }
                  bindings={bindings}
                  serverNames={serverNames}
                  onJumpToDiscussion={onJumpToDiscussion}
                  onMarkReceiptRead={onMarkReceiptRead}
                  onSessionChanged={onSessionChanged}
                  onSessionDropped={onSessionDropped}
                  onRefresh={onRefresh}
                  onSessionExpired={onSessionExpired}
                />
              ))}
            </ul>
          </details>
        ) : null}
      </Panel>
    </div>
  );
}
