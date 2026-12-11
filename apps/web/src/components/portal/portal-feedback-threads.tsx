import {
  Button,
  ItemList,
  ItemMain,
  Notice,
  StatusBadge,
  TextArea,
  itemRowClass,
} from "@nexus/ui-kit";
import { ChevronDown, ChevronUp } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  FEEDBACK_TEXT_MAX_CODEPOINTS,
  STATUS_INFO,
  TYPE_LABELS,
  canReply,
  codepointLength,
  replyButtonLabel,
  replyHintFor,
  requiredTextProblem,
  statusContextNote,
  type MyFeedbackItem,
} from "../../lib/my-feedback.ts";
import { resolveFeedbackAppName, sortDrawerFeedbackItems } from "../../lib/portal-feedback.ts";
import type { PortalApp } from "../../lib/portal.ts";
import { formatLocalTime } from "../../lib/time.ts";
import type { PortalFeedbackModel } from "../../lib/use-portal-feedback.ts";
import { PublicTimeline } from "../my-feedback/public-timeline.tsx";

function DrawerFeedbackRow({
  item,
  appName,
  expanded,
  autoFocusReply,
  feedback,
  onToggle,
}: {
  item: MyFeedbackItem;
  appName: string;
  expanded: boolean;
  autoFocusReply: boolean;
  feedback: PortalFeedbackModel;
  onToggle: (id: string) => void;
}) {
  const [replyText, setReplyText] = useState("");
  const [attempted, setAttempted] = useState(false);
  const replyRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (expanded && autoFocusReply) {
      replyRef.current?.focus();
    }
  }, [autoFocusReply, expanded]);

  const status = STATUS_INFO[item.status];
  const contextNote = statusContextNote(item.status);
  const replyAllowed = canReply(item.status);
  const problem = requiredTextProblem(replyText);
  const count = codepointLength(replyText);
  const replyError =
    problem !== null && (attempted || replyText.trim() !== "") ? problem : undefined;
  const failure = feedback.itemFailures[item.id];
  const notice = feedback.itemNotices[item.id];
  const replying = feedback.replyingId === item.id;

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    setAttempted(true);
    if (problem !== null || !replyAllowed) return;
    const ok = await feedback.replyToItem(item, replyText);
    if (ok) {
      setReplyText("");
      setAttempted(false);
    }
  };

  return (
    <li className="rounded-control border border-border">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => onToggle(item.id)}
        className={itemRowClass()}
      >
        <StatusBadge tone={status.tone} className="shrink-0">
          {status.label}
        </StatusBadge>
        <ItemMain
          title={item.text}
          subtitle={
            <span>
              {appName} · {TYPE_LABELS[item.type]} ·{" "}
              <time
                dateTime={item.createdAt}
                title={item.createdAt}
                className="font-mono tabular-nums"
              >
                {formatLocalTime(item.createdAt)}
              </time>
            </span>
          }
        />
        {expanded ? (
          <ChevronUp aria-hidden="true" className="size-4 shrink-0 text-ink-3" />
        ) : (
          <ChevronDown aria-hidden="true" className="size-4 shrink-0 text-ink-3" />
        )}
      </button>

      {expanded ? (
        <div className="space-y-3 px-3 pt-1 pb-3">
          <p className="whitespace-pre-wrap break-words text-foreground">{item.text}</p>
          {contextNote !== null ? <p className="text-ui text-ink-2">{contextNote}</p> : null}

          <section aria-label="处理记录" className="space-y-1.5">
            <h3 className="text-caption text-ink-3">处理记录（旧的在前）</h3>
            <PublicTimeline
              posts={item.posts}
              currentUserId={feedback.currentUserId}
              people={feedback.people}
            />
          </section>

          {failure !== undefined ? (
            <Notice tone="error" title={failure.title} requestId={failure.requestId}>
              {failure.detail}
            </Notice>
          ) : null}

          {notice === "reopened" ? (
            <Notice tone="success" title="留言已发送，意见已重开">
              状态已回到「待分拣」，等待处理人继续跟进。
            </Notice>
          ) : notice === "replied" ? (
            <Notice tone="success" title="留言已发送">
              你的补充已记入处理记录。
            </Notice>
          ) : null}

          {replyAllowed ? (
            <form
              onSubmit={(event) => void handleSubmit(event)}
              noValidate
              className="space-y-2 rounded-control border border-border p-3"
            >
              <TextArea
                ref={replyRef}
                {...(autoFocusReply ? { "data-autofocus": true } : {})}
                label="追加留言"
                rows={3}
                value={replyText}
                disabled={replying}
                placeholder="补充复现步骤或回应处理人的追问……"
                hint={`${replyHintFor(item.status)} 已写 ${String(count)} / ${String(FEEDBACK_TEXT_MAX_CODEPOINTS)} 字。`}
                error={replyError}
                onChange={(event) => setReplyText(event.target.value)}
              />
              <div className="flex items-center justify-end">
                <Button
                  type="submit"
                  variant="secondary"
                  size="sm"
                  disabled={replying || count > FEEDBACK_TEXT_MAX_CODEPOINTS}
                  aria-busy={replying}
                >
                  {replying ? "正在发送……" : replyButtonLabel(item.status)}
                </Button>
              </div>
            </form>
          ) : (
            <Notice tone="info" title="已进队列处理中">
              这条意见已进入队列，暂不能追加留言。有新情况请另提一条。
            </Notice>
          )}
        </div>
      ) : null}
    </li>
  );
}

/** 抽屉内「我的意见」视图：`questioned` 待回应项置顶，复用 PublicTimeline 并支持原位回复重开。 */
export function PortalFeedbackThreadList({
  feedback,
  portalApps,
  focusFeedbackId,
}: {
  feedback: PortalFeedbackModel;
  portalApps: readonly PortalApp[] | undefined;
  focusFeedbackId: string | undefined;
}) {
  const [expanded, setExpanded] = useState<Record<string, true>>(() =>
    focusFeedbackId !== undefined ? { [focusFeedbackId]: true } : {},
  );

  useEffect(() => {
    if (focusFeedbackId !== undefined) {
      setExpanded((cur) =>
        cur[focusFeedbackId] === true ? cur : { ...cur, [focusFeedbackId]: true },
      );
    }
  }, [focusFeedbackId]);

  const sorted = useMemo(
    () => (feedback.items === undefined ? undefined : sortDrawerFeedbackItems(feedback.items)),
    [feedback.items],
  );

  const toggle = (id: string): void => {
    setExpanded((cur) => {
      const next = { ...cur };
      if (next[id] === true) delete next[id];
      else next[id] = true;
      return next;
    });
  };

  return (
    <div className="space-y-3">
      {feedback.listFailure !== null ? (
        <Notice tone="error" title="我的意见拉取失败" requestId={feedback.listFailure.requestId}>
          {feedback.listFailure.detail}
        </Notice>
      ) : null}

      {feedback.listPending ? <p className="text-ink-2">正在加载我的意见……</p> : null}

      {sorted !== undefined && sorted.length === 0 ? (
        <p className="py-4 text-center text-ui text-ink-2">
          还没有提交过意见，可切换到「提新意见」直接反馈。
        </p>
      ) : null}

      {sorted !== undefined && sorted.length > 0 ? (
        <ItemList aria-label="抽屉我的意见清单" className="space-y-2">
          {sorted.map((item) => (
            <DrawerFeedbackRow
              key={item.id}
              item={item}
              appName={resolveFeedbackAppName(item.projectId, portalApps, feedback.projects)}
              expanded={expanded[item.id] === true}
              autoFocusReply={focusFeedbackId === item.id}
              feedback={feedback}
              onToggle={toggle}
            />
          ))}
        </ItemList>
      ) : null}
    </div>
  );
}
