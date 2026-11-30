import { Button, InlineCode, Notice, Panel, StatusBadge, type NoticeProps } from "@nexus/ui-kit";
import { Rocket, X } from "lucide-react";
import { useEffect, useRef } from "react";
import {
  LOG_TAIL_LINES,
  RELEASE_STATUS_INFO,
  TRIGGER_LABELS,
  shortReleaseCommit,
  type Release,
  type Tone,
} from "../../lib/deploy.ts";
import { releaseOutcome } from "../../lib/deploy-outcome.ts";
import { CLEANUP_TAIL_NOTE } from "../../lib/deploy-poll.ts";
import { explainFailure } from "../../lib/failure.ts";
import { formatLocalTime } from "../../lib/time.ts";
import { useReleaseDetail, useReleaseLog } from "../../lib/use-deploy-data.ts";
import { ReleaseSteps } from "./release-steps.tsx";

/** 四色到提示条的三色（提示条没有「警示」那一档：在跑、被打断都用中性的「提示」）。 */
const NOTICE_TONE = (tone: Tone): NoticeProps["tone"] =>
  tone === "ok" ? "success" : tone === "fail" ? "error" : "info";

export interface ReleaseProgressProps {
  releaseId: string;
  /** 记录还没取到时先写的标题（工程名 → 服务器名，页面从绑定和服务器清单拼出来）。 */
  heading: string;
  /** 记录到了之后用它自己的工程编号取名字：历史比绑定和服务器活得久（规格 RL-23）。 */
  projectNameOf: (projectId: string) => string;
  /** 这条发布收场了（成功、失败、被打断）：页面据此作废历史清单。每条只叫一次。 */
  onSettled: (release: Release) => void;
  onClose: () => void;
}

/**
 * 进度区（规格 RL-66、RL-68；设计 06b「页面」，2026-11-30 T-0053）：盯着的那一条——「<工程> → <服务器>」、触发、
 * 七步条（每步一个圆点加词，在走的那一步轻微脉动）、原因（有字就常显）、日志的最后几行；收场后显示结果，
 * 一直留到人点关闭或另一条被盯上。记录 2 秒一轮、收场后停；日志从 after = 0 起接着读。
 * 调用方按发布编号给这个组件换 key（换了一条就从头读日志）。
 * 2026-12-01（T-0063，退修件 (c)）：成功之后收尾的结局跟满了上限还没到，不再自动取，另画一行普通文字解释和怎么办
 * （CLEANUP_TAIL_NOTE）——不和结果那条抢，结果条照旧说「发布成功」。
 */
export function ReleaseProgress({
  releaseId,
  heading,
  projectNameOf,
  onSettled,
  onClose,
}: ReleaseProgressProps) {
  const { query: detail, tail } = useReleaseDetail(releaseId, true);
  const record = detail.data?.ok === true ? detail.data.data.release : undefined;
  const detailFailure =
    detail.data !== undefined && !detail.data.ok
      ? explainFailure(detail.data.failure, detail.data.details)
      : null;
  const finished = record !== undefined && record.status !== "running";
  const log = useReleaseLog(releaseId, true, finished);

  // 收场那一刻告诉页面一次（作废历史清单，新记录出现在历史里）。进页面时它已经收场了也算一次。
  const settledId = useRef<string | null>(null);
  useEffect(() => {
    if (record === undefined || !finished || settledId.current === releaseId) return;
    settledId.current = releaseId;
    onSettled(record);
  }, [record, finished, onSettled, releaseId]);

  const status = record === undefined ? undefined : RELEASE_STATUS_INFO[record.status];
  const outcome = record === undefined ? null : releaseOutcome(record);
  const title =
    record === undefined ? heading : `${projectNameOf(record.projectId)} → ${record.serverName}`;
  const logTail = log.lines.slice(-LOG_TAIL_LINES);

  return (
    <Panel
      title="发布进度"
      icon={<Rocket />}
      aria-label="发布进度"
      actions={
        <Button variant="ghost" size="icon-sm" aria-label="关闭进度" onClick={onClose}>
          <X />
        </Button>
      }
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h3 className="min-w-0 break-words text-body font-semibold">{title}</h3>
        {status !== undefined ? <StatusBadge tone={status.tone}>{status.label}</StatusBadge> : null}
        {record !== undefined ? (
          <>
            <span className="text-caption text-ink-3">
              {TRIGGER_LABELS[record.trigger]} ·{" "}
              <time dateTime={record.startedAt} title={record.startedAt}>
                {formatLocalTime(record.startedAt)}
              </time>
            </span>
            <InlineCode title={record.commit}>{shortReleaseCommit(record.commit)}</InlineCode>
          </>
        ) : null}
      </div>

      {record?.steps !== undefined ? (
        <div className="mt-3">
          <ReleaseSteps steps={record.steps} status={record.status} />
        </div>
      ) : null}
      {record === undefined && detailFailure === null ? (
        <p className="mt-3 text-ink-2">正在取这条发布……</p>
      ) : null}
      {detailFailure !== null ? (
        <Notice
          tone="error"
          title="发布记录拉取失败"
          requestId={detailFailure.requestId}
          className="mt-3"
        >
          {detailFailure.detail}
        </Notice>
      ) : null}
      {/* 在走：一句「正在取码」说停在哪一步（七步条里那一步也在脉动）。 */}
      {record !== undefined && !finished && outcome !== null ? (
        <p className="mt-2 text-ink-2">{outcome.title}</p>
      ) : null}
      {/* 在走时的原因有字就常显；收场后原因在结果那条里，不重复画。 */}
      {record !== undefined && !finished && record.reason !== "" ? (
        <p className="mt-2 text-ink-2">{record.reason}</p>
      ) : null}
      {finished && outcome !== null ? (
        <Notice tone={NOTICE_TONE(outcome.tone)} title={outcome.title} className="mt-3">
          {outcome.detail !== "" ? outcome.detail : null}
        </Notice>
      ) : null}
      {/* 收尾的结局跟满了上限还没到：一行普通文字，解释和怎么办（不是结果条，结果条照旧是上面那条）。 */}
      {tail.capped ? <p className="mt-2 text-ink-2">{CLEANUP_TAIL_NOTE}</p> : null}

      <div className="mt-3 rounded-control bg-fill px-3 py-2" aria-label="日志的最后几行">
        {logTail.length === 0 ? (
          <p className="text-caption text-ink-3">还没有日志。</p>
        ) : (
          <ul className="space-y-0.5 font-mono text-caption text-ink-2">
            {logTail.map((line) => (
              <li key={line.seq} className="break-words">
                <time dateTime={line.at} title={line.at} className="tabular-nums text-ink-3">
                  {formatLocalTime(line.at)}
                </time>{" "}
                {line.text}
              </li>
            ))}
          </ul>
        )}
        {log.failure !== null ? (
          <Notice
            tone="error"
            title="日志拉取失败"
            requestId={log.failure.requestId}
            className="mt-2"
          >
            {log.failure.detail}
          </Notice>
        ) : null}
      </div>
    </Panel>
  );
}
