import { Button, Panel, sidebarItemClass } from "@nexus/ui-kit";
import { MessageSquarePlus } from "lucide-react";
import { sessionStatusInfo, sessionTitle, type Session } from "../../lib/sessions.ts";

/**
 * 左侧的会话清单（设计 04「页面」）：主会话置顶，聊天位、沙盒会话跟着。
 * 整行是按钮不是链接：选中哪段会话是这一页的内部状态，不进地址栏。
 */
export function SessionList({
  sessions,
  selectedId,
  onSelect,
  onNewChat,
}: {
  sessions: Session[];
  selectedId: string | undefined;
  onSelect: (sessionId: string) => void;
  onNewChat: () => void;
}) {
  return (
    <Panel
      title="会话"
      aria-label="会话清单"
      actions={
        <Button variant="ghost" size="sm" onClick={onNewChat}>
          <MessageSquarePlus />
          新建聊天位
        </Button>
      }
      bodyClassName="p-2"
    >
      <ul className="space-y-0.5" aria-label="会话清单">
        {sessions.map((session) => {
          const status = sessionStatusInfo(session);
          const selected = session.id === selectedId;
          return (
            <li key={session.id}>
              <button
                type="button"
                className={sidebarItemClass({ active: selected })}
                onClick={() => onSelect(session.id)}
                aria-current={selected ? "true" : undefined}
              >
                {/* 状态圆点加词（读屏软件念词）：色点不是唯一的提示。 */}
                <span
                  aria-hidden="true"
                  className={`size-1.5 shrink-0 rounded-full ${DOT[status.tone]}`}
                />
                <span className="min-w-0 flex-1 truncate text-left">{sessionTitle(session)}</span>
                <span className="sr-only">{status.label}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}

const DOT = {
  ok: "bg-success",
  warn: "bg-warning",
  neutral: "bg-ink-4",
} as const;
