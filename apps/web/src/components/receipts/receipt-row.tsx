import { Button, InlineCode, StatusBadge } from "@nexus/ui-kit";
import { Link } from "@tanstack/react-router";
import { ChevronDown, ChevronUp } from "lucide-react";
import { useState } from "react";
import type { Project } from "../../lib/projects.ts";
import {
  receiptProjectInfo,
  receiptSandboxLabel,
  receiptStatusInfo,
  type Receipt,
} from "../../lib/receipt-inbox.ts";
import type { Session } from "../../lib/sessions.ts";
import { formatLocalTime } from "../../lib/time.ts";

export interface ReceiptRowProps {
  receipt: Receipt;
  unread: boolean;
  projects: readonly Project[] | undefined;
  sessions: readonly Session[] | undefined;
}

/**
 * 回执清单里的一行（设计 13「回执收件箱」，规格 A-82、A-83，2026-12-06 T-0098）：
 * 工程名（已删除写「工程已删除」且不给跳工程入口）、沙盒任务名（废弃写「沙盒已废弃」；主会话/聊天位不写）、
 * 时刻、状态（完成/受阻/失败）、结论；asks / emits / text 各自点开查看，不出现凭据和服务器路径。
 */
export function ReceiptRow({ receipt, unread, projects, sessions }: ReceiptRowProps) {
  const [asksOpen, setAsksOpen] = useState(false);
  const [emitsOpen, setEmitsOpen] = useState(false);
  const [textOpen, setTextOpen] = useState(false);

  const status = receiptStatusInfo(receipt.status);
  const project = receiptProjectInfo(receipt.projectId, projects);
  const sandboxLabel = receiptSandboxLabel(receipt, sessions);
  const hasFullText = receipt.text !== null && receipt.text !== "";

  return (
    <li
      className={
        unread
          ? "space-y-2 rounded-control border border-primary/35 bg-brand-soft px-3.5 py-3"
          : "space-y-2 rounded-control border border-border px-3.5 py-3"
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
          {unread ? <StatusBadge tone="warn">未读</StatusBadge> : null}
          {project.deleted ? (
            <span className="text-ui font-medium text-ink-3">{project.label}</span>
          ) : (
            <Link
              to="/projects/$projectId"
              params={{ projectId: receipt.projectId }}
              className="truncate text-ui font-medium text-primary hover:underline"
            >
              {project.label}
            </Link>
          )}
          {sandboxLabel !== null ? <InlineCode>{sandboxLabel}</InlineCode> : null}
        </div>
        <time
          dateTime={receipt.at}
          title={receipt.at}
          className="shrink-0 font-mono text-caption tabular-nums text-ink-3"
        >
          {formatLocalTime(receipt.at)}
        </time>
      </div>

      <p className="whitespace-pre-wrap break-words text-ui text-foreground">{receipt.report}</p>

      {receipt.asks.length > 0 || receipt.emits.length > 0 || hasFullText ? (
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          {receipt.asks.length > 0 ? (
            <Button
              variant="secondary"
              size="sm"
              aria-expanded={asksOpen}
              onClick={() => setAsksOpen((open) => !open)}
            >
              <span>有 {String(receipt.asks.length)} 件事要裁决</span>
              {asksOpen ? <ChevronUp /> : <ChevronDown />}
            </Button>
          ) : null}
          {receipt.emits.length > 0 ? (
            <Button
              variant="ghost"
              size="sm"
              aria-expanded={emitsOpen}
              onClick={() => setEmitsOpen((open) => !open)}
            >
              <span>派生 {String(receipt.emits.length)} 件事</span>
              {emitsOpen ? <ChevronUp /> : <ChevronDown />}
            </Button>
          ) : null}
          {hasFullText ? (
            <Button
              variant="ghost"
              size="sm"
              aria-expanded={textOpen}
              onClick={() => setTextOpen((open) => !open)}
            >
              <span>全文</span>
              {textOpen ? <ChevronUp /> : <ChevronDown />}
            </Button>
          ) : null}
        </div>
      ) : null}

      {asksOpen && receipt.asks.length > 0 ? (
        <div className="space-y-2 rounded-control border border-border bg-card p-3">
          {receipt.asks.map((ask) => (
            <div key={ask.key} className="space-y-1">
              <p className="text-ui font-medium text-foreground">{ask.title}</p>
              <ul className="list-disc space-y-0.5 pl-5 text-caption text-ink-2">
                {ask.options.map((option) => (
                  <li key={option}>{option}</li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      ) : null}

      {emitsOpen && receipt.emits.length > 0 ? (
        <ul className="space-y-1 rounded-control border border-border bg-card p-3 text-caption text-ink-2">
          {receipt.emits.map((emit, index) => (
            <li key={`${emit.type}:${emit.object}:${String(index)}`} className="space-x-2">
              <InlineCode>{emit.type}</InlineCode>
              <span>{emit.summary}</span>
            </li>
          ))}
        </ul>
      ) : null}

      {textOpen && hasFullText ? (
        <div className="rounded-control border border-border bg-card p-3">
          <p className="whitespace-pre-wrap break-words text-ui text-ink-2">{receipt.text}</p>
        </div>
      ) : null}
    </li>
  );
}
