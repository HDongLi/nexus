import { Button, ConfirmButton, InlineCode, Notice, StatusBadge, buttonClass } from "@nexus/ui-kit";
import { Link } from "@tanstack/react-router";
import { ChevronDown, ChevronUp, RefreshCw } from "lucide-react";
import { useState } from "react";
import type { Explanation } from "../../lib/failure.ts";
import { shortCommit } from "../../lib/projects.ts";
import type { Sandbox } from "../../lib/sessions.ts";
import {
  PRIORITY_LABELS,
  sandboxOf,
  taskActions,
  taskMoments,
  taskStatusInfo,
  taskTextIsLong,
  type QueueTask,
  type RulingState,
  type TaskAction,
} from "../../lib/queue.ts";
import { formatLocalTime } from "../../lib/time.ts";

/**
 * 队列页的两张清单（设计 05「页面」，规格 Q-57、Q-58）：在途的任务、最近收场的。一行是状态徽章、
 * 说明（长的折叠，点开看全文）、优先级、入队和派发的时间、reason（有字就常显）、操作。
 * 取消在跑或等人的、合入要点两下（ConfirmButton：8 秒内没有第二下自己复原，2026-12-01 起原 3 秒，规格 Q-58 勘误）；
 * 取消排队中的、置顶、继续、重试点一下。失败按行记账、常显在那一行下面。全程不用原生对话框。
 * 行是模块级的组件、清单按任务编号做键：五秒一轮的轮询重画时，展开和「再点一次」的状态都留得住。
 * 等人的那一行列哪一份回执由后端定（2026-11-30 T-0043，审查 D-03）：任务行上记着触发等人的回执序号，
 * 页面按序号只取那一份，不再从这个沙盒的回执里挑最新的（见下面的 Ruling）。
 */

/** 一个动作的词和样子；要两下的那句后果，第二下之前悬停可见、读屏软件会念。 */
const ACTION_SPECS: Record<
  TaskAction,
  { label: string; variant: "ghost" | "secondary"; title?: string }
> = {
  pin: { label: "置顶", variant: "ghost" },
  cancel: {
    label: "取消",
    variant: "ghost",
    title: "会停掉这个任务的沙盒会话，任务不再派发",
  },
  resume: { label: "继续", variant: "secondary" },
  merge: {
    label: "合入",
    variant: "secondary",
    title: "把任务分支并进默认分支；撞冲突会整体撤回，默认分支不动",
  },
  retry: { label: "重试", variant: "secondary" },
};

/** 这个动作在这条任务上要不要点两下（规格 Q-58）：合入总是；取消只在跑或等人时——排队中的点一下。 */
function needsSecondClick(task: Pick<QueueTask, "status">, action: TaskAction): boolean {
  if (action === "merge") return true;
  return action === "cancel" && task.status !== "queued";
}

export interface TaskListProps {
  /** 给读屏软件的清单名。 */
  label: string;
  tasks: readonly QueueTask[];
  projectId: string;
  /**
   * 沙盒清单：有带沙盒的在途任务时页面才取。没取、取失败，它就是 undefined，
   * 页面上只少它管的那一块（入口「去会话里回话」要它的会话编号），失败本身在清单那头已经常显。
   */
  sandboxes: readonly Sandbox[] | undefined;
  /**
   * 等人任务那份回执取到哪一步了，按任务编号记（2026-11-30 T-0043）：只有「等人且带着回执序号」的在途任务才有。
   * 取失败在这一行里常显，不冒充「没有裁决」。
   */
  rulings: Readonly<Record<string, RulingState>>;
  /** 正在处理动作的那一条。 */
  pendingId: string | null;
  failures: Readonly<Record<string, Explanation>>;
  /** 入队时被脱敏了几项，按任务编号记：清单接口不带这项，是页面自己记的。 */
  redactions: Readonly<Record<string, number>>;
  /** 行下的一句处境（比如合入成功后「等队列收尾」），按任务编号记。 */
  notes: Readonly<Record<string, string>>;
  onAction: (task: QueueTask, action: TaskAction) => void;
}

export function TaskList({
  label,
  tasks,
  projectId,
  sandboxes,
  rulings,
  pendingId,
  failures,
  redactions,
  notes,
  onAction,
}: TaskListProps) {
  return (
    <ul className="space-y-3" aria-label={label}>
      {tasks.map((task) => (
        <li key={task.id}>
          <TaskRow
            projectId={projectId}
            task={task}
            box={sandboxOf(task.sandboxId, sandboxes)}
            // 只有等人的行看它；因别的原因等人的任务没有条目，ruling 是 undefined：不列裁决那一块。
            ruling={task.status === "waiting" ? rulings[task.id] : undefined}
            pending={pendingId === task.id}
            failure={failures[task.id]}
            redacted={redactions[task.id]}
            note={notes[task.id]}
            onAction={onAction}
          />
        </li>
      ))}
    </ul>
  );
}

interface TaskRowProps {
  projectId: string;
  task: QueueTask;
  /** 任务用的那个沙盒：沙盒清单没取到、或里面没有它，都是 undefined（入口「去会话里回话」要它的会话编号）。 */
  box: Sandbox | undefined;
  /** 等人的任务那份回执取到哪一步了；不在等人、或因别的原因等人（序号是空），都是 undefined。 */
  ruling: RulingState | undefined;
  pending: boolean;
  failure: Explanation | undefined;
  redacted: number | undefined;
  note: string | undefined;
  onAction: (task: QueueTask, action: TaskAction) => void;
}

/** 给人看的时间，悬停给完整的标准格式。 */
function Moment({ label, at }: { label: string; at: string }) {
  return (
    <span>
      {label}{" "}
      <time dateTime={at} title={at} className="font-mono tabular-nums">
        {formatLocalTime(at)}
      </time>
    </span>
  );
}

function TaskRow({
  projectId,
  task,
  box,
  ruling,
  pending,
  failure,
  redacted,
  note,
  onAction,
}: TaskRowProps) {
  const status = taskStatusInfo(task.status);
  const moments = taskMoments(task);
  const actions = taskActions(task, box?.ahead);
  return (
    <div className="rounded-card border border-border px-3 py-2.5">
      <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
        <span className="text-caption text-ink-3">优先级 {PRIORITY_LABELS[task.priority]}</span>
        {task.attempt > 1 ? (
          <span className="text-caption text-ink-3">第 {String(task.attempt)} 次</span>
        ) : null}
        {task.source !== "api" ? (
          <span className="text-caption text-ink-3">来自 {task.source}</span>
        ) : null}
        <span className="flex flex-wrap gap-x-3 text-caption text-ink-3">
          {moments.map((moment) => (
            <Moment key={moment.label} label={moment.label} at={moment.at} />
          ))}
        </span>
      </p>
      <div className="mt-1.5">
        <TaskText text={task.text} />
      </div>
      {redacted !== undefined ? (
        // 脱敏常显：画的就是脱敏版，这一行跟着这条任务常驻。
        <p className="mt-1 text-caption text-ink-2">已自动脱敏 {String(redacted)} 项</p>
      ) : null}
      {task.reason !== "" ? (
        // reason 有字就常显（规格 Q-57）：它是给人看的一句话，用二级的墨。
        <p className="mt-1 text-ink-2">{task.reason}</p>
      ) : null}
      {task.status === "done" && task.mergeCommit !== "" ? (
        <p className="mt-1 text-caption text-ink-3">
          合并提交 <InlineCode>{shortCommit(task.mergeCommit)}</InlineCode>
        </p>
      ) : null}
      {task.status === "waiting" ? (
        <Ruling state={ruling} sessionId={box?.sessionId} projectId={projectId} />
      ) : null}
      {/* 行下的那句处境只说给它说的那个状态（合入后的那句是等人的时候说的），任务换了个状态就不再成立。 */}
      {note !== undefined && task.status === "waiting" ? (
        <p className="mt-1 text-ink-2">{note}</p>
      ) : null}
      {failure !== undefined ? (
        <div className="pt-2">
          <Notice tone="error" title={failure.title} requestId={failure.requestId}>
            {failure.detail}
          </Notice>
        </div>
      ) : null}
      {actions.length > 0 ? (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {actions.map((action) => (
            <ActionButton
              key={action}
              task={task}
              action={action}
              pending={pending}
              onAction={onAction}
            />
          ))}
          {pending ? (
            <span className="inline-flex items-center gap-1 text-caption text-ink-3">
              <RefreshCw aria-hidden="true" className="size-3.5 animate-spin" />
              正在处理……
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function ActionButton({
  task,
  action,
  pending,
  onAction,
}: {
  task: QueueTask;
  action: TaskAction;
  pending: boolean;
  onAction: (task: QueueTask, action: TaskAction) => void;
}) {
  const spec = ACTION_SPECS[action];
  if (!needsSecondClick(task, action)) {
    return (
      <Button
        variant={spec.variant}
        size="sm"
        disabled={pending}
        onClick={() => onAction(task, action)}
      >
        {spec.label}
      </Button>
    );
  }
  return (
    <ConfirmButton
      variant={spec.variant}
      size="sm"
      confirmLabel={`再点一次${spec.label}`}
      confirmTitle={`${spec.label}：${spec.title ?? ""}`}
      disabled={pending}
      onConfirm={() => onAction(task, action)}
    >
      {spec.label}
    </ConfirmButton>
  );
}

/** 任务说明：长的折叠成两行，点开看全文（判据在 lib/queue.ts）。展开的状态留在这一行里。 */
function TaskText({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const long = taskTextIsLong(text);
  return (
    <div>
      <p className={`whitespace-pre-wrap break-words ${long && !expanded ? "line-clamp-2" : ""}`}>
        {text}
      </p>
      {long ? (
        <Button
          variant="link"
          size="sm"
          className="px-0"
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
        >
          {expanded ? (
            <ChevronUp aria-hidden="true" className="size-3.5" />
          ) : (
            <ChevronDown aria-hidden="true" className="size-3.5" />
          )}
          {expanded ? "收起" : "展开全文"}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * 等人的那一行下面：触发等人那份回执的 report 和 asks，旁边「去会话里回话」（规格 Q-57）。
 * 页面不解析 reason。列哪一份由后端定（2026-11-30 T-0043，审查 D-03、D-04）：任务行上记着回执的序号，
 * 页面按序号只取那一份。序号是空的（因别的原因等人）不列裁决那一块，也不冒充——任务回到在跑、沙盒又被废弃
 * 之后再等人，行上不再列旧回执的报告和裁决事项。
 * 「去会话里回话」不依赖回执：等人且带沙盒的任务都照旧给；入口要会话编号，沙盒清单里找得到这个沙盒才给。
 * 取失败、取到了却没有那一份：如实常显在行下，不冒充「没有裁决」。
 */
function Ruling({
  state,
  sessionId,
  projectId,
}: {
  /** undefined：这条任务不是「因受阻回执等人」（序号是空），只给入口。pending：还没取回，也先只给入口。 */
  state: RulingState | undefined;
  sessionId: string | undefined;
  projectId: string;
}) {
  const link =
    sessionId !== undefined ? (
      <Link
        to="/sessions/$projectId"
        params={{ projectId }}
        search={{ session: sessionId }}
        className={buttonClass({ variant: "secondary", size: "sm" })}
      >
        去会话里回话
      </Link>
    ) : null;
  if (state === undefined || state.kind === "pending") {
    return link !== null ? <div className="mt-2">{link}</div> : null;
  }
  if (state.kind === "failed" || state.kind === "missing") {
    return (
      <div className="mt-2 space-y-2">
        {state.kind === "failed" ? (
          <Notice tone="error" title="要裁决的事拉取失败" requestId={state.explanation.requestId}>
            {state.explanation.detail}
          </Notice>
        ) : (
          <Notice tone="error" title="没找到要裁决的那份回执">
            任务是因为一份受阻回执才等人的，可接口没有回这份回执。刷新页面再看；还不行找管理员。
          </Notice>
        )}
        {link}
      </div>
    );
  }
  const { receipt } = state;
  return (
    <div className="mt-2 space-y-2 rounded-control bg-fill px-3 py-2">
      <p className="text-caption text-ink-3">代理的回执（要人裁决）</p>
      {receipt.report !== "" ? (
        <p className="whitespace-pre-wrap break-words">{receipt.report}</p>
      ) : null}
      {receipt.asks.map((ask, index) => (
        <div key={`${String(index)}-${ask.key}`}>
          <p className="font-medium">{ask.title}</p>
          {ask.options.length > 0 ? (
            <ul className="mt-1 flex flex-wrap gap-1.5">
              {ask.options.map((option, optionIndex) => (
                <li
                  key={`${String(index)}-${String(optionIndex)}-${option}`}
                  className="rounded-full bg-card px-2 py-px text-caption text-ink-2"
                >
                  {option}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ))}
      {link}
    </div>
  );
}
