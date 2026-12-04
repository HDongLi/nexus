import { Button, Notice, StatusBadge, buttonClass } from "@nexus/ui-kit";
import { RefreshCw } from "lucide-react";
import type { Explanation } from "../../lib/failure.ts";
import {
  attemptLabel,
  downloadUrl,
  jobActions,
  jobBytesLine,
  jobMoments,
  jobServerLine,
  jobStatusInfo,
  KIND_LABELS,
  offersDownload,
  STAGING_GONE_NOTE,
  type DataJob,
  type DataJobAction,
} from "../../lib/data-jobs.ts";
import { formatLocalTime } from "../../lib/time.ts";

/**
 * 数据页的一行工单（设计 09「页面」的「一行」，规格 DJ-78，2026-12-04 T-0090）：方向徽章、文件名、中文状态、
 * 已收和申报、派给了哪台、时间、动作；原因有字就常显（二级墨的句子）。
 * 宽窗口左边是内容、右边是动作；窄窗口（768 以下）折成一列（文件名、状态和字节、时间、动作），同一份标记只靠断点类切换。
 * 已完成的导出给「取走」的直链；收件中、排队的给「取消」；失败的、已取消的导出给「重试」（已取消的导入不给，审查 D-01）——都点一下（规格 DJ-79）。
 * 重试被拒 data_jobs_staging_gone 的那一行：「重试」点不动，旁边常显一句（规格 DJ-78）。
 * 动作失败按行记账、常显在那一行下面；全程不用原生对话框。行是模块级组件、按工单编号做键：五秒一轮的轮询重画时状态留得住。
 */
export interface JobRowProps {
  job: DataJob;
  /** 正在处理动作的那一条。 */
  pending: boolean;
  /** 这一行上一次动作失败的说明；没有是 undefined。 */
  failure: Explanation | undefined;
  /** 重试被拒过「暂存已清理」：按钮点不动、旁边常显一句。 */
  stagingGone: boolean;
  onAction: (job: DataJob, action: DataJobAction) => void;
}

/** 方向徽章：导入、导出。它只说方向，不带状态，所以不用带圆点的 StatusBadge。 */
function KindBadge({ kind }: { kind: DataJob["kind"] }) {
  return (
    <span className="rounded-full bg-fill px-2 py-px text-caption font-medium text-ink-2">
      {KIND_LABELS[kind]}
    </span>
  );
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

export function JobRow({ job, pending, failure, stagingGone, onAction }: JobRowProps) {
  const status = jobStatusInfo(job.status);
  const bytes = jobBytesLine(job);
  const server = jobServerLine(job);
  const moments = jobMoments(job);
  const attempt = attemptLabel(job);
  const actions = jobActions(job);
  return (
    <div className="rounded-card border border-border px-3 py-2.5">
      <div // 窄窗口一列：内容在上、动作在下；宽窗口内容占满、动作靠右。
        className="grid grid-cols-1 items-center gap-y-2 md:grid-cols-[minmax(0,1fr)_auto] md:gap-x-3"
      >
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <KindBadge kind={job.kind} />
            <span className="truncate font-medium" title={job.filename}>
              {job.filename}
            </span>
            <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
            {attempt !== "" ? <span className="text-caption text-ink-3">{attempt}</span> : null}
          </p>
          <p className="flex flex-wrap gap-x-3 gap-y-1 text-caption text-ink-3">
            {bytes !== "" ? <span className="tabular-nums">{bytes}</span> : null}
            {server !== "" ? <span>{server}</span> : null}
            {moments.map((moment) => (
              <Moment key={moment.label} label={moment.label} at={moment.at} />
            ))}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 md:justify-end">
          {offersDownload(job) ? (
            // 直链：浏览器自己导航过去才带得上续传和中文文件名（设计 09「取走是直链」，裁决 7）。
            <a
              href={downloadUrl(job.id)}
              className={buttonClass({ variant: "secondary", size: "sm" })}
              aria-label={`取走 ${job.filename}`}
            >
              取走
            </a>
          ) : null}
          {actions.map((action) => {
            // 暂存已清理的导入：重试永远会被拒，按钮点不动（规格 DJ-78）。
            const blocked = action === "retry" && stagingGone;
            return (
              <Button
                key={action}
                variant="ghost"
                size="sm"
                aria-label={`${action === "cancel" ? "取消" : "重试"} ${job.filename}`}
                disabled={pending || blocked}
                onClick={() => onAction(job, action)}
              >
                {action === "cancel" ? "取消" : "重试"}
              </Button>
            );
          })}
          {stagingGone ? <span className="text-ink-2">{STAGING_GONE_NOTE}</span> : null}
          {pending ? (
            <span className="inline-flex items-center gap-1 text-caption text-ink-3">
              <RefreshCw aria-hidden="true" className="size-3.5 animate-spin" />
              正在处理……
            </span>
          ) : null}
        </div>
      </div>
      {job.reason !== "" ? (
        // reason 有字就常显（规格 DJ-78）：它是平台写的一句人话，用二级的墨。
        <p className="mt-1 text-ink-2">{job.reason}</p>
      ) : null}
      {failure !== undefined ? (
        <div className="pt-2">
          <Notice tone="error" title={failure.title} requestId={failure.requestId}>
            {failure.detail}
          </Notice>
        </div>
      ) : null}
    </div>
  );
}
