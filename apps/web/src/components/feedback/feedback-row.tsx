import {
  InlineCode,
  ItemMain,
  ItemMeta,
  Notice,
  StatusBadge,
  buttonClass,
  itemRowClass,
} from "@nexus/ui-kit";
import { Link } from "@tanstack/react-router";
import { ChevronDown, ChevronUp } from "lucide-react";
import { formatFeedbackSourceLabel } from "../../lib/face-bridge.ts";
import type { Explanation, InspectionHit } from "../../lib/failure.ts";
import {
  TYPE_LABELS,
  STATUS_INFO,
  PROJECT_GONE_NOTE,
  QUESTIONED_NOTE,
  WITHDRAW_NOTE,
  accountName,
  blockedHitsLine,
  projectNameOf,
  projectGone,
  type Feedback,
  type TriageAction,
} from "../../lib/feedback.ts";
import type { Account } from "../../lib/people.ts";
import type { Project } from "../../lib/projects.ts";
import { shortCommit } from "../../lib/projects.ts";
import { formatLocalTime } from "../../lib/time.ts";
import type { ItemNote } from "../../lib/use-feedback.ts";
import { FeedbackActions } from "./feedback-actions.tsx";
import { Timeline } from "./timeline.tsx";

export interface FeedbackRowProps {
  item: Feedback;
  expanded: boolean;
  onToggle: (id: string) => void;
  projects: readonly Project[] | undefined;
  accounts: readonly Account[] | undefined;
  /** 这一条的常显失败（任何请求失败都在这一条底下）。 */
  failure: Explanation | undefined;
  /** 任务说明被检查件拦下时命中的类型和次数；别的失败是 undefined。 */
  hits: readonly InspectionHit[] | undefined;
  /** 确认态常显的那几句（接受、驳回点了第一下），接受在前、驳回在后；按动作各管各的（审查 D-01）。 */
  armed: readonly string[];
  /** 接受成功后的两句（已入队的任务、脱敏了几处）。 */
  note: ItemNote | undefined;
  pending: TriageAction | undefined;
  onAction: (item: Feedback, action: TriageAction, text: string) => Promise<boolean>;
  onArm: (id: string, action: TriageAction, sentence: string) => void;
  onReset: (id: string, action: TriageAction) => void;
  /** 动作区卸载、意见换状态时把这一条武装过的句子收掉。 */
  onForget: (id: string) => void;
}

/**
 * 意见池里的一条（设计 11「页面」，规格 FB-40）：收起时是一行——状态、正文的开头、提交人、工程、类型、赞数、时间；
 * 点开是正文全文、队列任务的编号和去队列页的链接、完整的时间线、行下的处境与失败、四个动作。
 * 行是一个按钮（aria-expanded），展开的状态由页面按编号记着，轮询重画时留得住。
 */
export function FeedbackRow({
  item,
  expanded,
  onToggle,
  projects,
  accounts,
  failure,
  hits,
  armed,
  note,
  pending,
  onAction,
  onArm,
  onReset,
  onForget,
}: FeedbackRowProps) {
  const status = STATUS_INFO[item.status];
  const project = projectNameOf(item.projectId, projects);
  const gone = projectGone(item, projects);
  const who = accountName(item.createdById, accounts);
  const sourceNode =
    item.sourceNode !== undefined && item.sourceNode !== null && item.sourceNode !== ""
      ? item.sourceNode
      : null;
  const moment = (
    <time dateTime={item.createdAt} title={item.createdAt} className="font-mono tabular-nums">
      {formatLocalTime(item.createdAt)}
    </time>
  );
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
              {sourceNode !== null ? (
                <span className="mr-1.5 inline-flex align-middle">
                  <StatusBadge tone="neutral">{formatFeedbackSourceLabel(sourceNode)}</StatusBadge>
                </span>
              ) : null}
              {who} · {project} · {TYPE_LABELS[item.type]} · 赞 {String(item.likeCount)}
              {/* 窄屏时右侧的时间（ItemMeta 在窄屏藏起来）单独占一行：排在副标题末尾会被省略号吃掉，看不见
                  （2026-12-03 审查 D-04，截图 f07）。块级的一行落在截断的那一行下面，两行都看得见。 */}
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
          {sourceNode !== null ? (
            <div className="flex flex-wrap items-center gap-2">
              <StatusBadge tone="neutral">{formatFeedbackSourceLabel(sourceNode)}</StatusBadge>
              <span className="text-ui text-ink-2">
                跨面上报意见，公开答复与完结状态将自动回写源生产节点。
              </span>
            </div>
          ) : null}
          <p className="whitespace-pre-wrap break-words text-foreground">{item.text}</p>
          {item.status === "queued" ? (
            <div className="space-y-1">
              <p className="flex flex-wrap items-center gap-2 text-ink-2">
                队列任务 <InlineCode title={item.taskId}>{item.taskId.slice(0, 8)}</InlineCode>
                <Link
                  to="/projects/$projectId/queue"
                  params={{ projectId: item.projectId }}
                  className={buttonClass({ variant: "secondary", size: "sm" })}
                >
                  去队列页
                </Link>
              </p>
              <p className="text-caption text-ink-3">{WITHDRAW_NOTE}</p>
            </div>
          ) : null}
          {item.status === "done" && item.mergeCommit !== "" ? (
            <p className="text-caption text-ink-3">
              合并提交{" "}
              <InlineCode title={item.mergeCommit}>{shortCommit(item.mergeCommit)}</InlineCode>
            </p>
          ) : null}
          {item.status === "questioned" ? <p className="text-ink-2">{QUESTIONED_NOTE}</p> : null}
          {item.status === "pending" && gone ? (
            <p className="text-ink-2">{PROJECT_GONE_NOTE}</p>
          ) : null}
          {/* 「已入队」说的只是此刻：任务收场后这一句不再成立（时间线里有那条通知）。 */}
          {note?.queuedTask !== undefined && item.status === "queued" ? (
            <p className="text-ink-2">已入队：任务 {note.queuedTask}</p>
          ) : null}
          {note?.redacted !== undefined ? (
            <p className="text-caption text-ink-2">
              任务说明里有 {String(note.redacted)} 处被脱敏后保存
            </p>
          ) : null}
          <section aria-label="处理记录" className="space-y-2">
            <h3 className="text-caption text-ink-3">处理记录（旧的在前）</h3>
            {item.posts.length === 0 ? (
              <p className="text-ink-3">还没有记录。</p>
            ) : (
              <Timeline posts={item.posts} accounts={accounts} />
            )}
          </section>
          {/* 确认态那句和失败紧挨着动作区放在时间线下面（2026-12-03 截图实弹：放在时间线上头，记录一长就滚出了视线，
              人点了底下的按钮却看不到那一句后果）。都常显，不自己消失。 */}
          {armed.map((sentence) => (
            <p key={sentence} className="text-ink-2">
              {sentence}
            </p>
          ))}
          {failure !== undefined ? (
            <Notice tone="error" title={failure.title} requestId={failure.requestId}>
              {failure.detail}
              {hits !== undefined ? <p>命中：{blockedHitsLine(hits)}</p> : null}
            </Notice>
          ) : null}
          <FeedbackActions
            item={item}
            projectName={project}
            projectGone={gone}
            pending={pending}
            onAction={onAction}
            onArm={onArm}
            onReset={onReset}
            onForget={onForget}
          />
        </div>
      ) : null}
    </li>
  );
}
