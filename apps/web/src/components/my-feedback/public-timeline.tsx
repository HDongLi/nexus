import { StatusBadge } from "@nexus/ui-kit";
import {
  PUBLIC_KIND_LABELS,
  isCrossFaceReplyPost,
  publicPostAuthor,
  publicTimelinePosts,
  type PublicFeedbackPost,
} from "../../lib/my-feedback.ts";
import type { Person } from "../../lib/people.ts";
import { formatLocalTime } from "../../lib/time.ts";

/**
 * 用户侧公开时间线（2026-12-06，规格 FB-11、FB-15；2026-12-10 T-0118 支持跨面回写答复标识）：
 * 旧的在前，只展示留言、答复、通知三种，绝不展示分拣面的内部备注。
 */
export function PublicTimeline({
  posts,
  currentUserId,
  people,
}: {
  posts: readonly PublicFeedbackPost[];
  currentUserId: string | undefined;
  people: readonly Person[] | undefined;
}) {
  const ordered = publicTimelinePosts(posts);
  if (ordered.length === 0) {
    return <p className="text-ink-3">还没有处理记录。</p>;
  }
  return (
    <ol className="space-y-2" aria-label="处理记录">
      {ordered.map((post) => {
        const isNotice = post.kind === "notice";
        const crossFaceAnswer = isCrossFaceReplyPost(post);
        return (
          <li
            key={post.id}
            className={
              isNotice
                ? "rounded-control border border-border bg-fill px-3 py-2"
                : "rounded-control border border-border px-3 py-2"
            }
          >
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-ink-3">
              <span className={isNotice ? "font-medium text-foreground" : "font-medium text-ink-2"}>
                {PUBLIC_KIND_LABELS[post.kind]}
              </span>
              <span>{publicPostAuthor(post, currentUserId, people)}</span>
              {crossFaceAnswer ? <StatusBadge tone="neutral">跨面回写</StatusBadge> : null}
              <time dateTime={post.at} title={post.at} className="font-mono tabular-nums">
                {formatLocalTime(post.at)}
              </time>
            </p>
            <p className="mt-1 whitespace-pre-wrap break-words text-foreground">{post.text}</p>
          </li>
        );
      })}
    </ol>
  );
}
