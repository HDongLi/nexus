import type { Account } from "../../lib/people.ts";
import { KIND_LABELS, postAuthor, timelinePosts, type FeedbackPost } from "../../lib/feedback.ts";
import { formatLocalTime } from "../../lib/time.ts";

/**
 * 一条意见的完整时间线（设计 11「页面」，规格 FB-40）：旧的在前，每条带类型的词（留言、答复、通知、内部备注）、
 * 谁写的、时间。内部备注用琥珀色的底标出并写着「仅分拣面可见」——只用有名字的色类，同 StatusBadge 的 warn 那一档。
 */
export function Timeline({
  posts,
  accounts,
}: {
  posts: readonly FeedbackPost[];
  accounts: readonly Account[] | undefined;
}) {
  const ordered = timelinePosts(posts);
  return (
    <ol className="space-y-2" aria-label="处理记录">
      {ordered.map((post) => {
        const internal = post.kind === "internal";
        return (
          <li
            key={post.id}
            className={
              internal
                ? "rounded-control border border-warning/25 bg-warning/12 px-3 py-2"
                : "rounded-control border border-border px-3 py-2"
            }
          >
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-ink-3">
              <span className={internal ? "font-medium text-warning" : "font-medium text-ink-2"}>
                {KIND_LABELS[post.kind]}
              </span>
              {internal ? <span className="text-warning">仅分拣面可见</span> : null}
              <span>{postAuthor(post, accounts)}</span>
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
