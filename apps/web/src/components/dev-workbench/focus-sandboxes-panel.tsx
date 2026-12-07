import { InlineCode, Notice, Panel, StatusBadge, buttonClass } from "@nexus/ui-kit";
import { Link } from "@tanstack/react-router";
import { FlaskConical, MessagesSquare } from "lucide-react";
import {
  activeSandboxes,
  aheadBehindLine,
  overviewDot,
  quotaLine,
  sandboxStateInfo,
  type ProjectState,
  type SandboxList,
} from "../../lib/sessions.ts";
import type { StickySource } from "../../lib/use-dev-workbench.ts";

export interface FocusSandboxesPanelProps {
  projectId: string;
  sessionState: ProjectState | undefined;
  sandboxes: StickySource<SandboxList>;
}

/**
 * 聚焦区「沙盒与会话」卡（Phase 2A D1，DW-11、DW-13，2026-12-07）：
 * 展示主会话态、在跑聊天位数、沙盒配额与在役沙盒精确状态及直达 `/sessions/$projectId?session=` 链接。
 */
export function FocusSandboxesPanel({
  projectId,
  sessionState,
  sandboxes,
}: FocusSandboxesPanelProps) {
  const dot = overviewDot({ session: sessionState?.session ?? null });
  const runningChats = sessionState?.runningChats ?? 0;
  const active = sandboxes.data !== null ? activeSandboxes(sandboxes.data.sandboxes) : null;
  const quotaText =
    sandboxes.data !== null && active !== null
      ? quotaLine(sandboxes.data.quota, active.length)
      : null;

  return (
    <Panel
      title="沙盒与会话"
      icon={<FlaskConical />}
      aria-label="聚焦沙盒与会话"
      actions={
        <Link
          to="/sessions/$projectId"
          params={{ projectId }}
          className={buttonClass({ variant: "ghost", size: "sm" })}
        >
          <MessagesSquare />
          进入会话
        </Link>
      }
      bodyClassName="space-y-4 p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-control bg-fill px-3.5 py-2.5">
        <div className="flex flex-wrap items-center gap-2 text-ui">
          <span className="font-medium text-foreground">主会话</span>
          <StatusBadge tone={dot.tone}>{dot.label}</StatusBadge>
          <span className="text-caption text-ink-3">
            在跑聊天位 {String(runningChats)}
            {quotaText !== null ? ` · ${quotaText}` : ""}
          </span>
        </div>
        <Link
          to="/sessions/$projectId"
          params={{ projectId }}
          className="text-caption font-medium text-primary hover:underline"
        >
          {sessionState?.session?.status === "running" ? "查看主会话" : "启动或进入主会话"}
        </Link>
      </div>

      {sandboxes.failure !== null ? (
        <Notice tone="error" title="沙盒清单拉取失败" requestId={sandboxes.failure.requestId}>
          {sandboxes.failure.detail}
        </Notice>
      ) : null}

      {sandboxes.loading ? <p className="text-ink-2">正在取沙盒清单……</p> : null}

      {active !== null ? (
        active.length === 0 ? (
          <p className="text-ink-2">当前没有在役沙盒。</p>
        ) : (
          <ul aria-label="在役沙盒列表" className="space-y-2">
            {active.map((box) => {
              const info = sandboxStateInfo(box.state);
              return (
                <li
                  key={box.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-border px-3.5 py-2.5"
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <InlineCode>{box.task}</InlineCode>
                    <StatusBadge tone={info.tone}>{info.label}</StatusBadge>
                    <span className="text-caption text-ink-3">{aheadBehindLine(box)}</span>
                  </div>
                  <Link
                    to="/sessions/$projectId"
                    params={{ projectId }}
                    search={{ session: box.sessionId }}
                    className={buttonClass({ variant: "ghost", size: "sm" })}
                  >
                    看会话
                  </Link>
                </li>
              );
            })}
          </ul>
        )
      ) : null}
    </Panel>
  );
}
