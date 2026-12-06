import { Button, ItemList, Notice, Panel, StatusBadge } from "@nexus/ui-kit";
import type { Project } from "../../lib/projects.ts";
import { formatColumnUnread, unreadCountOf, type ColumnState } from "../../lib/receipt-inbox.ts";
import type { Session } from "../../lib/sessions.ts";
import { ReceiptRow } from "./receipt-row.tsx";

export interface ReceiptColumnProps {
  title: string;
  label: string;
  column: ColumnState;
  projects: readonly Project[] | undefined;
  sessionsByProject: ReadonlyMap<string, readonly Session[]>;
  onMarkAllRead: () => void;
}

/**
 * 回执页的一栏（完工报告或给平台的，设计 13「回执收件箱」，规格 A-81、A-86、A-87，2026-12-06 T-0098）。
 * 栏头带未读计数和「全部已读」（只拨本地游标、不发请求；hasMore 为真时点不动并常显「还有回执没加载完」）。
 * 后续拉取失败常显在栏头下，不清空已经显示的行。
 */
export function ReceiptColumn({
  title,
  label,
  column,
  projects,
  sessionsByProject,
  onMarkAllRead,
}: ReceiptColumnProps) {
  const unread = unreadCountOf(column);
  const unreadLabel = formatColumnUnread(column);
  // 展示时把最新收到的放在最上，方便直接扫到刚交的回执；内部清单保持按 seq 升序。
  const ordered = [...column.items].reverse();

  return (
    <Panel
      aria-label={label}
      className="min-w-0"
      title={
        <span className="flex items-center gap-2">
          <span>{title}</span>
          {column.loaded ? (
            <StatusBadge tone={unread > 0 ? "warn" : "neutral"}>未读 {unreadLabel}</StatusBadge>
          ) : null}
        </span>
      }
      actions={
        <div className="flex flex-wrap items-center gap-2">
          {column.hasMore ? (
            <span className="text-caption text-ink-3">还有回执没加载完</span>
          ) : null}
          <Button
            variant="secondary"
            size="sm"
            disabled={!column.loaded || column.hasMore || unread === 0}
            onClick={onMarkAllRead}
          >
            全部已读
          </Button>
        </div>
      }
    >
      {column.failure !== null ? (
        <Notice
          tone="error"
          title="拉取失败"
          requestId={column.failure.requestId}
          {...(ordered.length > 0 ? { className: "mb-3" } : {})}
        >
          {column.failure.detail}
        </Notice>
      ) : null}

      {!column.loaded && column.failure === null ? (
        <p className="text-ink-2">正在取回执……</p>
      ) : null}

      {column.loaded && ordered.length === 0 ? <p className="text-ink-2">还没有回执</p> : null}

      {ordered.length > 0 ? (
        <ItemList aria-label={`${title}清单`} className="space-y-2.5">
          {ordered.map((receipt) => (
            <ReceiptRow
              key={receipt.seq}
              receipt={receipt}
              unread={receipt.seq > column.cursor}
              projects={projects}
              sessions={sessionsByProject.get(receipt.projectId)}
            />
          ))}
        </ItemList>
      ) : null}
    </Panel>
  );
}
