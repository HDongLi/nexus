import { Button, InlineCode, Notice, StatusBadge, TextInput, type StatusTone } from "@nexus/ui-kit";
import { Check, ChevronDown, ChevronUp, SendHorizontal } from "lucide-react";
import { useState } from "react";
import type { Explanation } from "../../lib/failure.ts";
import type { Receipt, ReceiptAudience, ReceiptStatus } from "../../lib/receipt-inbox.ts";
import { formatLocalTime } from "../../lib/time.ts";

export interface WorkstationReceiptCardProps {
  receipt: Receipt;
  unread: boolean;
  onMarkRead: (audience: ReceiptAudience) => void;
  /** 当工位处于在役可回话状态时传入：支持点选 asks 候选项与行内回话解阻。 */
  onReply?: (replyText: string) => Promise<boolean>;
  replyPending?: boolean;
  replyFailure?: Explanation | null;
}

function receiptBadgeOf(status: ReceiptStatus): { tone: StatusTone; label: string } {
  if (status === "done") return { tone: "ok", label: "完工" };
  if (status === "blocked") return { tone: "warn", label: "受阻待确认" };
  return { tone: "fail", label: "执行失败" };
}

function isLongReceiptText(text: string): boolean {
  return text.split("\n").length > 6 || [...text].length > 360;
}

/**
 * 工位卡内嵌 6 键完工回执展示与受阻行内解阻卡（2026-12-10 T-0114 设计 1B §4.2 ②）：
 * 完整展示 `status`、`report`、`asks`（可一键点选胶囊 + 行内补充回复）、`emits`、`text` 与 `formatLocalTime(at)`。
 */
export function WorkstationReceiptCard({
  receipt,
  unread,
  onMarkRead,
  onReply,
  replyPending = false,
  replyFailure = null,
}: WorkstationReceiptCardProps) {
  const [textExpanded, setTextExpanded] = useState(false);
  const [picks, setPicks] = useState<Record<string, string>>({});
  const [note, setNote] = useState("");
  const [localError, setLocalError] = useState<string | undefined>(undefined);

  const badge = receiptBadgeOf(receipt.status);
  const fullText = receipt.text ?? "";
  const longText = fullText !== "" && isLongReceiptText(fullText);
  const showReplyBox =
    onReply !== undefined && (receipt.status === "blocked" || receipt.asks.length > 0);

  const togglePick = (key: string, title: string, option: string): void => {
    setLocalError(undefined);
    setPicks((current) => {
      const next = { ...current };
      if (next[key] === option) delete next[key];
      else next[key] = option;
      return next;
    });
    if (receipt.asks.length === 1 && note.trim() === "") {
      setNote(`${title}：${option}`);
    }
  };

  const submitReply = async (): Promise<void> => {
    if (onReply === undefined || replyPending) return;
    const chosenLines = receipt.asks
      .filter((ask) => picks[ask.key] !== undefined)
      .map((ask) => `${ask.title}：${picks[ask.key] ?? ""}`);
    const trimmedNote = note.trim();
    const combined =
      trimmedNote !== ""
        ? chosenLines.length > 0 && !chosenLines.includes(trimmedNote)
          ? `${chosenLines.join("；")}\n${trimmedNote}`
          : trimmedNote
        : chosenLines.join("；");

    if (combined === "") {
      setLocalError("请点选上方候选项或输入答复内容。");
      return;
    }
    setLocalError(undefined);
    const ok = await onReply(combined);
    if (ok) {
      setPicks({});
      setNote("");
    }
  };

  return (
    <section
      aria-label="工位完工回执"
      className={
        unread
          ? "space-y-2.5 rounded-control border border-primary/35 bg-brand-soft p-3.5"
          : "space-y-2.5 rounded-control border border-border bg-fill p-3.5"
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
          <span className="text-caption text-ink-3">回执 #{String(receipt.seq)}</span>
          {unread ? <StatusBadge tone="warn">未读</StatusBadge> : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <time
            dateTime={receipt.at}
            title={receipt.at}
            className="font-mono text-caption tabular-nums text-ink-3"
          >
            {formatLocalTime(receipt.at)}
          </time>
          {unread ? (
            <Button variant="ghost" size="sm" onClick={() => onMarkRead(receipt.audience)}>
              <Check />
              标为已读
            </Button>
          ) : null}
        </div>
      </div>

      <p className="text-ui font-medium break-words text-foreground">{receipt.report}</p>

      {receipt.emits.length > 0 ? (
        <ul aria-label="回执产出物清单" className="space-y-1.5">
          {receipt.emits.map((emit, idx) => (
            <li
              key={`${String(idx)}-${emit.type}-${emit.object}`}
              className="flex flex-wrap items-center gap-2 text-ui text-ink-2"
            >
              <StatusBadge tone="neutral">{emit.type}</StatusBadge>
              <InlineCode>{emit.object}</InlineCode>
              <span className="min-w-0 break-words">{emit.summary}</span>
            </li>
          ))}
        </ul>
      ) : null}

      {fullText !== "" ? (
        <div className="space-y-1">
          <p
            className={`text-ui whitespace-pre-wrap break-words text-ink-2 ${longText && !textExpanded ? "line-clamp-6" : ""}`}
          >
            {fullText}
          </p>
          {longText ? (
            <Button
              variant="link"
              size="sm"
              className="px-0"
              aria-expanded={textExpanded}
              onClick={() => setTextExpanded((open) => !open)}
            >
              {textExpanded ? <ChevronUp /> : <ChevronDown />}
              {textExpanded ? "收起全文" : "展开全文"}
            </Button>
          ) : null}
        </div>
      ) : null}

      {receipt.asks.length > 0 ? (
        <div className="space-y-2.5 border-t border-border pt-2.5">
          {receipt.asks.map((ask, idx) => {
            const picked = picks[ask.key];
            return (
              <div key={`${String(idx)}-${ask.key}`} className="space-y-1.5">
                <p className="text-ui font-medium text-foreground">{ask.title}</p>
                <div className="flex flex-wrap gap-1.5">
                  {ask.options.map((option) => {
                    const active = picked === option;
                    return (
                      <Button
                        key={option}
                        variant={active ? "default" : "secondary"}
                        size="sm"
                        aria-pressed={active}
                        className="rounded-full"
                        disabled={replyPending || onReply === undefined}
                        onClick={() => togglePick(ask.key, ask.title, option)}
                      >
                        {option}
                      </Button>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {showReplyBox ? (
        <form
          noValidate
          className="space-y-2 pt-1"
          onSubmit={(event) => {
            event.preventDefault();
            void submitReply();
          }}
        >
          {replyFailure !== null ? (
            <Notice tone="error" title={replyFailure.title} requestId={replyFailure.requestId}>
              {replyFailure.detail}
            </Notice>
          ) : null}
          <div className="flex flex-wrap items-start gap-2">
            <div className="min-w-48 flex-1">
              <TextInput
                label="答复与补充说明"
                placeholder="点选上方方案胶囊，或输入补充裁决意见"
                value={note}
                disabled={replyPending}
                error={localError}
                onChange={(event) => {
                  setNote(event.target.value);
                  if (localError !== undefined) setLocalError(undefined);
                }}
              />
            </div>
            <div className="pt-6">
              <Button type="submit" size="sm" disabled={replyPending} aria-busy={replyPending}>
                <SendHorizontal />
                {replyPending ? "发送中…" : "发送并继续施工"}
              </Button>
            </div>
          </div>
        </form>
      ) : null}
    </section>
  );
}
