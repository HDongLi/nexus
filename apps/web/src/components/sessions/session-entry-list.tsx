import { Button, InlineCode, Notice, StatusBadge } from "@nexus/ui-kit";
import { ChevronDown, ChevronRight, Paperclip, Wrench } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { formatSize, type Entry } from "../../lib/sessions.ts";
import { formatLocalTime } from "../../lib/time.ts";
import type { TranscriptView } from "../../lib/use-session-transcript.ts";

/**
 * 共享无黑框结构化会话与步骤流组件（2026-12-10 T-0114 设计 1B §3.1、§4.2 ④、§5.2、§7）：
 * - 由 `/dev` 双通道（`AskChannelPanel`、`ExecutionStepDrawer`）与 `/sessions/$projectId`（`MessageFlow`）共同消费；
 * - 按 `callId` 将 `tool_call` 与对应 `tool_result` 配对为 `StepPairCard`（相对路径摘要 + 可展开结果明细）；
 * - 零 `#000` 仿终端黑框、零 ANSI 控制符、完整句子一律使用 `text-foreground` 或 `text-ink-2`（严守 ADR-0004）。
 */

export type GroupedSessionItem =
  | { kind: "entry"; seq: number; entry: Entry }
  | { kind: "step_pair"; seq: number; call: Entry | undefined; result: Entry | undefined };

/** 按 `callId` 配对工具调用与返回结果，其余条目保持原有时序（纯函数，单测可直验）。 */
export function groupSessionEntries(entries: readonly Entry[]): GroupedSessionItem[] {
  const consumedResults = new Set<number>();
  const items: GroupedSessionItem[] = [];

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry === undefined) continue;
    if (entry.kind === "tool_result" && consumedResults.has(entry.seq)) continue;

    if (entry.kind === "tool_call") {
      let matched: Entry | undefined;
      if (entry.callId !== "") {
        for (let j = i + 1; j < entries.length; j++) {
          const candidate = entries[j];
          if (
            candidate !== undefined &&
            candidate.kind === "tool_result" &&
            candidate.callId === entry.callId &&
            !consumedResults.has(candidate.seq)
          ) {
            matched = candidate;
            consumedResults.add(candidate.seq);
            break;
          }
        }
      }
      items.push({ kind: "step_pair", seq: entry.seq, call: entry, result: matched });
      continue;
    }

    if (entry.kind === "tool_result") {
      items.push({ kind: "step_pair", seq: entry.seq, call: undefined, result: entry });
      continue;
    }

    items.push({ kind: "entry", seq: entry.seq, entry });
  }
  return items;
}

export interface SessionEntryListProps {
  transcript: TranscriptView & { loadOlder: () => Promise<void> };
  meId: string;
  emptyText?: string;
  /** 可选：挂在最新一条助手回复气泡下方的快捷动作（如通道一「按当前讨论新建沙盒施工」）。 */
  afterLatestAssistant?: ReactNode;
}

export function SessionEntryList({
  transcript,
  meId,
  emptyText = "已就绪，发第一条消息开始。",
  afterLatestAssistant,
}: SessionEntryListProps) {
  const grouped = useMemo(() => groupSessionEntries(transcript.entries), [transcript.entries]);
  const latestAssistantSeq = useMemo(() => {
    for (let i = transcript.entries.length - 1; i >= 0; i--) {
      const entry = transcript.entries[i];
      if (entry?.kind === "assistant") return entry.seq;
    }
    return -1;
  }, [transcript.entries]);

  return (
    <>
      {transcript.failure !== null ? (
        <Notice
          tone="error"
          title={transcript.failure.title}
          requestId={transcript.failure.requestId}
        >
          {transcript.failure.detail}
        </Notice>
      ) : null}

      {transcript.loading ? <p className="text-ink-2">正在取对话……</p> : null}

      {!transcript.loading && transcript.entries.length === 0 && transcript.failure === null ? (
        <div className="py-10 text-center">
          <p className="text-ink-2">{emptyText}</p>
        </div>
      ) : null}

      {transcript.hasMore ? (
        <div className="text-center">
          <Button
            variant="ghost"
            size="sm"
            disabled={transcript.loadingOlder}
            onClick={() => void transcript.loadOlder()}
          >
            {transcript.loadingOlder ? "正在取……" : "加载更早的消息"}
          </Button>
        </div>
      ) : null}

      {grouped.map((item) =>
        item.kind === "step_pair" ? (
          <StepPairCard key={`step-${String(item.seq)}`} call={item.call} result={item.result} />
        ) : (
          <EntryItem
            key={item.seq}
            entry={item.entry}
            meId={meId}
            redactionCount={transcript.redactions.get(item.entry.seq)}
            trailingAction={
              item.entry.seq === latestAssistantSeq ? afterLatestAssistant : undefined
            }
          />
        ),
      )}
    </>
  );
}

function StepPairCard({ call, result }: { call: Entry | undefined; result: Entry | undefined }) {
  const [expanded, setExpanded] = useState(false);
  const toolName = call?.tool || result?.tool || "tool";
  const summaryLine = (call?.text ?? "").split("\n")[0]?.trim() ?? "";
  const at = result?.at ?? call?.at ?? "";
  const hasDetail = result !== undefined || (call !== undefined && call.text.includes("\n"));
  const truncated = call?.truncated === true || result?.truncated === true;

  return (
    <div className="rounded-control border border-border bg-fill px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          disabled={!hasDetail}
          aria-expanded={hasDetail ? expanded : undefined}
          onClick={() => {
            if (hasDetail) setExpanded((open) => !open);
          }}
          className="flex min-w-0 flex-1 items-center gap-2 text-left disabled:cursor-default"
        >
          {hasDetail ? (
            expanded ? (
              <ChevronDown aria-hidden="true" className="size-4 shrink-0 text-ink-3" />
            ) : (
              <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-ink-3" />
            )
          ) : (
            <Wrench aria-hidden="true" className="size-4 shrink-0 text-ink-3" />
          )}
          <InlineCode>{toolName}</InlineCode>
          {summaryLine !== "" ? (
            <span className="min-w-0 flex-1 truncate font-mono text-caption text-foreground">
              {summaryLine}
            </span>
          ) : null}
        </button>
        <div className="flex shrink-0 items-center gap-2">
          <StatusBadge tone={result !== undefined ? "ok" : "neutral"}>
            {result !== undefined ? "已完成" : "执行中"}
          </StatusBadge>
          {at !== "" ? (
            <time
              dateTime={at}
              title={at}
              className="font-mono text-caption tabular-nums text-ink-3"
            >
              {formatLocalTime(at)}
            </time>
          ) : null}
        </div>
      </div>

      {expanded && hasDetail ? (
        <div className="mt-2 space-y-1.5">
          {call !== undefined && call.text.includes("\n") ? (
            <pre className="max-h-40 overflow-y-auto rounded-control border border-border bg-card p-2.5 font-mono text-caption whitespace-pre-wrap break-words text-ink-2">
              {call.text}
            </pre>
          ) : null}
          {result !== undefined ? (
            <pre className="max-h-60 overflow-y-auto rounded-control border border-border bg-card p-2.5 font-mono text-caption whitespace-pre-wrap break-words text-ink-2">
              {result.text !== "" ? result.text : "（无输出内容）"}
            </pre>
          ) : null}
          {truncated ? <p className="text-caption text-ink-2">内容过长，已截断。</p> : null}
        </div>
      ) : null}
    </div>
  );
}

function EntryItem({
  entry,
  meId,
  redactionCount,
  trailingAction,
}: {
  entry: Entry;
  meId: string;
  redactionCount: number | undefined;
  trailingAction?: ReactNode;
}) {
  const stamp = (
    <time
      dateTime={entry.at}
      title={entry.at}
      className="font-mono text-caption tabular-nums text-ink-3"
    >
      {formatLocalTime(entry.at)}
    </time>
  );

  if (entry.kind === "system") {
    return (
      <p className="px-6 text-center text-caption">
        <span className="text-ink-2">{entry.text}</span>
        <span className="text-ink-3">{" · "}</span>
        {stamp}
      </p>
    );
  }

  if (entry.kind === "thinking") {
    return (
      <div className="rounded-control border border-border bg-fill px-3 py-2">
        <p className="flex items-baseline gap-2 text-caption text-ink-3">
          <span>思考</span>
          {stamp}
        </p>
        <p className="mt-1 text-ui whitespace-pre-wrap break-words text-ink-2">{entry.text}</p>
        {entry.truncated ? (
          <p className="mt-1 text-caption text-ink-2">内容过长，已截断。</p>
        ) : null}
      </div>
    );
  }

  const own = entry.kind === "user" && entry.senderId === meId;
  const who = entry.kind === "user" ? (own ? "你" : "同事") : "助手";

  return (
    <div className={own ? "flex flex-col items-end" : "flex flex-col items-start"}>
      <p className="flex items-baseline gap-2 text-caption text-ink-3">
        <span>{who}</span>
        {stamp}
      </p>
      <div
        className={own ? "mt-1 max-w-2xl rounded-card bg-brand-soft px-4 py-2.5" : "mt-1 max-w-2xl"}
      >
        <p className="text-body whitespace-pre-wrap break-words text-foreground">{entry.text}</p>
        {entry.truncated ? (
          <p className="mt-1 text-caption text-ink-2">内容过长，已截断。</p>
        ) : null}
        {entry.attachments.length > 0 ? (
          <ul className="mt-2 space-y-1">
            {entry.attachments.map((attachment) => (
              <li key={attachment.id} className="flex items-center gap-1.5 text-caption text-ink-2">
                <Paperclip aria-hidden="true" className="size-3.5 shrink-0" />
                <span className="truncate">{attachment.name}</span>
                <span className="shrink-0 text-ink-3">{formatSize(attachment.size)}</span>
              </li>
            ))}
          </ul>
        ) : null}
        {redactionCount !== undefined ? (
          <p className="mt-1 text-caption text-ink-2">已自动脱敏 {String(redactionCount)} 项</p>
        ) : null}
        {trailingAction !== undefined ? <div className="mt-2">{trailingAction}</div> : null}
      </div>
    </div>
  );
}
