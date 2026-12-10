import {
  Button,
  InlineCode,
  ItemMain,
  ItemMeta,
  Notice,
  StatusBadge,
  TextArea,
  itemRowClass,
} from "@nexus/ui-kit";
import { ChevronDown, ChevronUp, ThumbsUp } from "lucide-react";
import { useState, type FormEvent } from "react";
import type { Explanation } from "../../lib/failure.ts";
import {
  FEEDBACK_TEXT_MAX_CODEPOINTS,
  STATUS_INFO,
  TYPE_LABELS,
  canReply,
  codepointLength,
  hasCrossFaceWriteback,
  projectGoneForUser,
  projectNameOf,
  replyButtonLabel,
  replyHintFor,
  requiredTextProblem,
  statusContextNote,
  type MyFeedbackItem,
} from "../../lib/my-feedback.ts";
import type { Person } from "../../lib/people.ts";
import { shortCommit, type Project } from "../../lib/projects.ts";
import { formatLocalTime } from "../../lib/time.ts";
import { useBridgeStatus } from "../../lib/use-bridge-status.ts";
import type { ReplyNoticeKind } from "../../lib/use-my-feedback.ts";
import { PublicTimeline } from "./public-timeline.tsx";

export interface MyFeedbackRowProps {
  item: MyFeedbackItem;
  expanded: boolean;
  onToggle: (id: string) => void;
  currentUserId: string | undefined;
  projects: readonly Project[] | undefined;
  people: readonly Person[] | undefined;
  liking: boolean;
  replying: boolean;
  failure: Explanation | undefined;
  notice: ReplyNoticeKind | undefined;
  onToggleLike: (item: MyFeedbackItem) => Promise<void>;
  onReply: (item: MyFeedbackItem, text: string) => Promise<boolean>;
}

/**
 * 「我的意见」清单里的一条（2026-12-06，规格 FB-11..FB-15）：
 * 收起时是一行（状态、正文开头、工程、类型、赞数、回复数、时间）；
 * 点开看全文、点赞开关、公开处理记录（绝不含内部备注）和追加留言表单（追问中/完结/已驳回会提示自动重开）。
 */
export function MyFeedbackRow({
  item,
  expanded,
  onToggle,
  currentUserId,
  projects,
  people,
  liking,
  replying,
  failure,
  notice,
  onToggleLike,
  onReply,
}: MyFeedbackRowProps) {
  const [replyText, setReplyText] = useState("");
  const [replyAttempted, setReplyAttempted] = useState(false);
  const bridge = useBridgeStatus();

  const status = STATUS_INFO[item.status];
  const project = projectNameOf(item.projectId, projects);
  const gone = projectGoneForUser(item, projects);
  const contextNote = statusContextNote(item.status);
  const replyAllowed = canReply(item.status);
  const crossFace = bridge.status?.mode === "prod" || hasCrossFaceWriteback(item);

  const replyProblem = requiredTextProblem(replyText);
  const replyCount = codepointLength(replyText);
  const replyError =
    replyProblem !== null && (replyAttempted || replyText.trim() !== "") ? replyProblem : undefined;

  const moment = (
    <time dateTime={item.createdAt} title={item.createdAt} className="font-mono tabular-nums">
      {formatLocalTime(item.createdAt)}
    </time>
  );

  const handleReply = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    setReplyAttempted(true);
    if (replyProblem !== null || !replyAllowed) return;
    const ok = await onReply(item, replyText);
    if (ok) {
      setReplyText("");
      setReplyAttempted(false);
    }
  };

  return (
    <li className="rounded-control border border-border">
      <button
        type="button"
        className={itemRowClass()}
        aria-expanded={expanded}
        onClick={() => onToggle(item.id)}
      >
        <StatusBadge tone={status.tone} className="shrink-0">
          {status.label}
        </StatusBadge>
        <ItemMain
          title={item.text}
          subtitle={
            <>
              {project} · {TYPE_LABELS[item.type]} · 赞 {String(item.likeCount)}
              {item.posts.length > 0 ? ` · 记录 ${String(item.posts.length)}` : ""}
              {item.status === "done" && item.mergeCommit !== ""
                ? ` · 合并提交 ${shortCommit(item.mergeCommit)}`
                : ""}
              {/* 窄屏时右侧 ItemMeta 藏起来，时间单独占一行落到下方，不被省略号吃掉。 */}
              <span className="block md:hidden">{moment}</span>
            </>
          }
        />
        <ItemMeta className="hidden md:block">{moment}</ItemMeta>
        {expanded ? (
          <ChevronUp aria-hidden="true" className="size-4 shrink-0 text-ink-3" />
        ) : (
          <ChevronDown aria-hidden="true" className="size-4 shrink-0 text-ink-3" />
        )}
      </button>

      {expanded ? (
        <div className="space-y-3 px-3 pb-3 pt-1">
          <p className="whitespace-pre-wrap break-words text-foreground">{item.text}</p>

          <div className="flex flex-wrap items-center gap-3">
            <Button
              variant={item.liked ? "secondary" : "outline"}
              size="sm"
              aria-pressed={item.liked}
              aria-busy={liking}
              disabled={liking || gone}
              className={item.liked ? "border-primary/40 bg-brand-soft text-primary" : undefined}
              onClick={() => void onToggleLike(item)}
            >
              <ThumbsUp aria-hidden="true" />
              {item.liked ? "已赞" : "赞"} {String(item.likeCount)}
            </Button>

            {gone ? (
              <span className="text-caption text-ink-3">所属工程已删除或不可见，暂不能点赞</span>
            ) : null}

            {crossFace ? <StatusBadge tone="neutral">研发工作台协同处理</StatusBadge> : null}

            {item.status === "queued" && item.taskId !== "" ? (
              <span className="text-caption text-ink-2">
                队列任务 <InlineCode title={item.taskId}>{item.taskId.slice(0, 8)}</InlineCode>
              </span>
            ) : null}

            {item.status === "done" && item.mergeCommit !== "" ? (
              <span className="text-caption text-ink-2">
                合并提交{" "}
                <InlineCode title={item.mergeCommit}>{shortCommit(item.mergeCommit)}</InlineCode>
              </span>
            ) : null}
          </div>

          {contextNote !== null ? <p className="text-ink-2">{contextNote}</p> : null}

          <section aria-label="处理记录" className="space-y-2">
            <h3 className="text-caption text-ink-3">处理记录（旧的在前）</h3>
            <PublicTimeline posts={item.posts} currentUserId={currentUserId} people={people} />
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
              onSubmit={(event) => void handleReply(event)}
              noValidate
              className="space-y-2 rounded-control border border-border p-3"
            >
              <TextArea
                label="追加留言"
                rows={3}
                value={replyText}
                disabled={replying}
                placeholder="补充复现步骤、补充说明或回应处理人的追问……"
                hint={`${replyHintFor(item.status)} 已写 ${String(replyCount)} / ${String(FEEDBACK_TEXT_MAX_CODEPOINTS)} 字。`}
                error={replyError}
                onChange={(event) => setReplyText(event.target.value)}
              />
              <div className="flex items-center justify-end">
                <Button
                  type="submit"
                  variant="secondary"
                  size="sm"
                  disabled={replying || replyCount > FEEDBACK_TEXT_MAX_CODEPOINTS}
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
