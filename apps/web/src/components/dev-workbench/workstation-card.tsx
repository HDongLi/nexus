import { Button, InlineCode, Notice, StatusBadge, TextInput, cn } from "@nexus/ui-kit";
import { ArrowUpRight, SendHorizontal } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { Binding } from "../../lib/deploy.ts";
import type { WorkstationCardModel } from "../../lib/dev-workstation.ts";
import { shortCommit } from "../../lib/projects.ts";
import { PRIORITY_LABELS, taskTextIsLong } from "../../lib/queue.ts";
import type { ReceiptAudience } from "../../lib/receipt-inbox.ts";
import { aheadBehindLine, sandboxStateInfo, type Session } from "../../lib/sessions.ts";
import { formatLocalTime } from "../../lib/time.ts";
import { ExecutionStepDrawer } from "./execution-step-drawer.tsx";
import { useWorkstationCardActions } from "./use-workstation-card-actions.ts";
import { WorkstationActionBar } from "./workstation-action-bar.tsx";
import { WorkstationReceiptCard } from "./workstation-receipt-card.tsx";

export interface WorkstationCardProps {
  projectId: string;
  meId: string;
  card: WorkstationCardModel;
  highlighted: boolean;
  bindings: readonly Binding[];
  serverNames: ReadonlyMap<string, string>;
  onJumpToDiscussion: (sessionId: string) => void;
  onMarkReceiptRead: (audience: ReceiptAudience) => void;
  onSessionChanged: (session: Session) => void;
  onSessionDropped: (sessionId: string) => void;
  onRefresh: () => void;
  onSessionExpired: () => void;
}

/** 通道二单张施工工位卡（2026-12-10 T-0114 设计 1B §4.1、§4.2）：同卡闭环回执、解阻、两步确认与步骤抽屉。 */
export function WorkstationCard(props: WorkstationCardProps) {
  const { projectId, meId, card, highlighted, bindings, serverNames } = props;
  const { sandbox: box, task, receipt } = card;
  const cardRef = useRef<HTMLLIElement>(null);
  const [textExpanded, setTextExpanded] = useState(false);
  const [replyText, setReplyText] = useState("");

  const acts = useWorkstationCardActions({
    projectId,
    card,
    onSessionChanged: props.onSessionChanged,
    onSessionDropped: props.onSessionDropped,
    onRefresh: props.onRefresh,
    onSessionExpired: props.onSessionExpired,
  });

  useEffect(() => {
    if (highlighted) cardRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [highlighted]);

  const boxInfo = box !== undefined ? sandboxStateInfo(box.state) : null;
  const longTask = task !== undefined && taskTextIsLong(task.text);
  const needsStandaloneReply =
    box !== undefined &&
    box.state !== "merged" &&
    card.stage === "blocked" &&
    (receipt === null || (receipt.status !== "blocked" && receipt.asks.length === 0));

  return (
    <li
      ref={cardRef}
      aria-label={`施工工位 ${box?.task ?? task?.id.slice(0, 8) ?? card.key}`}
      className={cn(
        "space-y-3 rounded-card border border-border bg-card p-4 shadow-soft",
        highlighted && "ring-2 ring-primary/40",
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <StatusBadge tone={card.stageTone}>{card.stageLabel}</StatusBadge>
          {box !== undefined && boxInfo !== null ? (
            <>
              <InlineCode>{box.task}</InlineCode>
              <StatusBadge tone={boxInfo.tone}>{boxInfo.label}</StatusBadge>
              <span className="text-caption text-ink-3">{aheadBehindLine(box)}</span>
            </>
          ) : null}
          {task !== undefined && task.priority !== "normal" ? (
            <StatusBadge tone={task.priority === "high" ? "warn" : "neutral"}>
              优先级 {PRIORITY_LABELS[task.priority]}
            </StatusBadge>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {card.sourceSessionId !== null && card.sourceSessionLabel !== null ? (
            <Button
              variant="ghost"
              size="sm"
              className="text-primary"
              onClick={() => props.onJumpToDiscussion(card.sourceSessionId ?? "")}
            >
              源自讨论：{card.sourceSessionLabel}
              <ArrowUpRight />
            </Button>
          ) : null}
          <time
            dateTime={card.createdAt}
            title={card.createdAt}
            className="font-mono text-caption tabular-nums text-ink-3"
          >
            {formatLocalTime(card.createdAt)}
          </time>
        </div>
      </div>

      {task !== undefined ? (
        <div className="space-y-1">
          <p
            className={cn(
              "text-ui whitespace-pre-wrap break-words text-foreground",
              longTask && !textExpanded && "line-clamp-2",
            )}
          >
            {task.text}
          </p>
          {longTask ? (
            <Button
              variant="link"
              size="sm"
              className="px-0"
              aria-expanded={textExpanded}
              onClick={() => setTextExpanded((v) => !v)}
            >
              {textExpanded ? "收起指令" : "展开指令全文"}
            </Button>
          ) : null}
          {task.reason !== "" ? <p className="text-caption text-ink-2">{task.reason}</p> : null}
        </div>
      ) : null}

      {box?.state === "conflict" ? (
        <Notice tone="info" title="合入遇到冲突">
          默认分支未受影响，解冲突指令已派入当前沙盒工位，处理完成后可再次合入。
        </Notice>
      ) : null}

      {box?.state === "merged" && box.mergeCommit !== null ? (
        <p className="text-caption text-ink-2">
          已合入主干提交 <InlineCode>{shortCommit(box.mergeCommit)}</InlineCode>
        </p>
      ) : null}

      {receipt !== null ? (
        <WorkstationReceiptCard
          receipt={receipt}
          unread={card.receiptUnread}
          onMarkRead={props.onMarkReceiptRead}
          {...(box !== undefined && box.state !== "merged"
            ? { onReply: acts.sendInlineReply }
            : {})}
          replyPending={acts.replyPending}
          replyFailure={acts.replyFailure}
        />
      ) : null}

      {needsStandaloneReply ? (
        <form
          noValidate
          className="space-y-2 rounded-control border border-border bg-fill p-3"
          onSubmit={(event) => {
            event.preventDefault();
            void acts.sendInlineReply(replyText).then((ok) => {
              if (ok) setReplyText("");
            });
          }}
        >
          {acts.replyFailure !== null ? (
            <Notice
              tone="error"
              title={acts.replyFailure.title}
              requestId={acts.replyFailure.requestId}
            >
              {acts.replyFailure.detail}
            </Notice>
          ) : null}
          <div className="flex flex-wrap items-start gap-2">
            <div className="min-w-48 flex-1">
              <TextInput
                label="补充指示"
                placeholder="输入处理指示并继续施工"
                value={replyText}
                disabled={acts.replyPending}
                onChange={(e) => setReplyText(e.target.value)}
              />
            </div>
            <div className="pt-6">
              <Button
                type="submit"
                size="sm"
                disabled={acts.replyPending}
                aria-busy={acts.replyPending}
              >
                <SendHorizontal />
                {acts.replyPending ? "发送中…" : "发送并继续施工"}
              </Button>
            </div>
          </div>
        </form>
      ) : null}

      <WorkstationActionBar
        card={card}
        acts={acts}
        bindings={bindings}
        serverNames={serverNames}
        onRefresh={props.onRefresh}
        onSessionExpired={props.onSessionExpired}
      />

      {box !== undefined ? (
        <ExecutionStepDrawer
          projectId={projectId}
          sessionId={box.sessionId}
          session={card.session}
          meId={meId}
          onSessionChanged={props.onSessionChanged}
          onSessionExpired={props.onSessionExpired}
        />
      ) : null}
    </li>
  );
}
