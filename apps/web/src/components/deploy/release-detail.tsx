import {
  Button,
  DescriptionDetail,
  DescriptionList,
  DescriptionTerm,
  Dialog,
  Notice,
  StatusBadge,
} from "@nexus/ui-kit";
import { ChevronDown } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  RELEASE_STATUS_INFO,
  STEP_LABELS,
  STEP_LOOK_INFO,
  TRIGGER_LABELS,
  fetchRelease,
  fetchReleaseLog,
  releaseKey,
  stepLook,
  type ReleaseDetail,
  type ReleaseLogPage,
} from "../../lib/deploy.ts";
import { SWITCH_BACK_LABELS, switchBackKind } from "../../lib/deploy-outcome.ts";
import { explainFailure, type Explanation } from "../../lib/failure.ts";
import { useExpireSession } from "../../lib/session.ts";
import { formatLocalTime } from "../../lib/time.ts";
import { useOutcome } from "../../lib/use-endpoint.ts";
import { StepMark } from "./release-steps.tsx";

/** 说明列表里的一行「标签 值」。 */
function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <DescriptionTerm>{label}</DescriptionTerm>
      <DescriptionDetail>{children}</DescriptionDetail>
    </>
  );
}

/**
 * 「切回」那一行（2026-12-01 T-0064）：说不说、按哪一种说由 lib/deploy-outcome.ts 的 switchBackKind 定——失败的记录都说
 * （四种收场各一句，审查 D-09）；被打断的记录带着平台记的 failureKind 时也照它说；没有这个字段的老记录不画这一行。
 */
function SwitchBackRow({ release }: { release: ReleaseDetail }) {
  const kind = switchBackKind(release);
  return kind === null ? null : <Row label="切回">{SWITCH_BACK_LABELS[kind]}</Row>;
}

/** 一个时刻（label 空着就只有时间）；还没有的是一道短横，不冒充成别的时间。 */
function Moment({ label, at }: { label?: string; at: string }) {
  if (at === "") return <span className="text-ink-3">—</span>;
  const text = (
    <time dateTime={at} title={at} className="font-mono tabular-nums">
      {formatLocalTime(at)}
    </time>
  );
  return label === undefined ? (
    text
  ) : (
    <span>
      {label} {text}
    </span>
  );
}

export interface ReleaseDetailProps {
  releaseId: string;
  /** 历史比绑定活得久（规格 RL-23）：名字按记录上的工程编号取，取不到也不冒充。 */
  projectNameOf: (projectId: string) => string;
  onClose: () => void;
}

/**
 * 一条发布的详情（规格 RL-47 到 RL-49、RL-66；设计 06b「页面」，2026-11-30 T-0053）：点开历史的一行，对话框里看
 * 状态、提交、触发、起止、原因，七步各自的结局、开始结束的时刻、一句原因，和日志（每页 200 行，「再读一些」）。
 * 记录走缓存里那一份（进度区读的是同一个键）；日志一页一页按游标读，不定时。全程不用浏览器原生对话框。
 */
export function ReleaseDetailDialog({ releaseId, projectNameOf, onClose }: ReleaseDetailProps) {
  const expire = useExpireSession();
  const detail = useOutcome(releaseKey(releaseId), () => fetchRelease(releaseId));
  const [pages, setPages] = useState<ReleaseLogPage[]>([]);
  const [logFailure, setLogFailure] = useState<Explanation | null>(null);
  const [reading, setReading] = useState(false);
  // 读过的游标：开发模式的严格模式会把挂载时的副作用跑两遍，靠它不重复读同一页。
  const read = useRef(new Set<number>());

  /** 读 after 之后的一页，接在已有的后面；失败常显，重试时同一个游标再读。 */
  const loadLog = useCallback(
    async (after: number): Promise<void> => {
      if (read.current.has(after)) return;
      read.current.add(after);
      setReading(true);
      const result = await fetchReleaseLog(releaseId, after);
      setReading(false);
      if (!result.ok) {
        read.current.delete(after);
        if (result.failure.code === "auth_required") {
          expire();
          return;
        }
        setLogFailure(explainFailure(result.failure, result.details));
        return;
      }
      setLogFailure(null);
      setPages((current) => [...current, result.data]);
    },
    [releaseId, expire],
  );
  // 打开时从头读第一页。
  useEffect(() => {
    void loadLog(0);
  }, [loadLog]);

  const lines = pages.flatMap((page) => page.lines);
  const last = pages.at(-1);
  const record: ReleaseDetail | undefined =
    detail.data?.ok === true ? detail.data.data.release : undefined;
  const failure =
    detail.data !== undefined && !detail.data.ok
      ? explainFailure(detail.data.failure, detail.data.details)
      : null;

  return (
    <Dialog
      title="发布详情"
      description={
        record === undefined
          ? undefined
          : `${projectNameOf(record.projectId)} → ${record.serverName}`
      }
      onClose={onClose}
      className="max-w-xl"
      footer={
        <Button variant="secondary" onClick={onClose}>
          关闭
        </Button>
      }
    >
      {record === undefined ? (
        failure === null ? (
          <p className="text-ink-2">正在取这条发布……</p>
        ) : (
          <Notice tone="error" title="发布记录拉取失败" requestId={failure.requestId}>
            {failure.detail}
          </Notice>
        )
      ) : (
        <div className="space-y-4">
          <DescriptionList>
            <Row label="状态">
              <StatusBadge tone={RELEASE_STATUS_INFO[record.status].tone}>
                {RELEASE_STATUS_INFO[record.status].label}
              </StatusBadge>
            </Row>
            <Row label="提交">
              <code title={record.commit} className="break-all font-mono">
                {record.commit}
              </code>
            </Row>
            <Row label="触发">{TRIGGER_LABELS[record.trigger]}</Row>
            <Row label="发起">
              <Moment at={record.startedAt} />
            </Row>
            {record.finishedAt !== "" ? (
              <Row label="结束">
                <Moment at={record.finishedAt} />
              </Row>
            ) : null}
            <SwitchBackRow release={record} />
            {record.reason !== "" ? <Row label="原因">{record.reason}</Row> : null}
          </DescriptionList>

          <div>
            <p className="font-medium">七步</p>
            <ol className="mt-2 space-y-1.5" aria-label="七步详情">
              {record.steps.map((step) => {
                // 记录不在跑而这一步还写着 running：画成「没跑完」、不脉动（审查 D-04）。
                const look = stepLook(record, step);
                return (
                  <li key={step.name} className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
                    <span className="flex items-center gap-1.5">
                      <StepMark look={look} />
                      <span>{STEP_LABELS[step.name]}</span>
                      <span className="text-caption text-ink-3">{STEP_LOOK_INFO[look].label}</span>
                    </span>
                    {step.startedAt !== "" ? (
                      <span className="text-caption text-ink-3">
                        <Moment label="开始" at={step.startedAt} />
                        {step.finishedAt !== "" ? (
                          <>
                            {" · "}
                            <Moment label="结束" at={step.finishedAt} />
                          </>
                        ) : null}
                      </span>
                    ) : null}
                    {step.reason !== "" ? (
                      <span className="basis-full text-ink-2">{step.reason}</span>
                    ) : null}
                  </li>
                );
              })}
            </ol>
          </div>

          <div>
            <p className="font-medium">日志</p>
            <div
              className="mt-2 max-h-64 overflow-y-auto rounded-control bg-fill px-3 py-2 font-mono text-caption text-ink-2"
              aria-label="发布日志"
            >
              {lines.length === 0 ? (
                <p>{reading ? "正在读日志……" : "没有日志。"}</p>
              ) : (
                <ol className="space-y-0.5">
                  {lines.map((line) => (
                    <li key={line.seq} className="break-words">
                      <time dateTime={line.at} title={line.at} className="tabular-nums text-ink-3">
                        {formatLocalTime(line.at)}
                      </time>{" "}
                      {line.text}
                    </li>
                  ))}
                </ol>
              )}
            </div>
            {logFailure !== null ? (
              <Notice
                tone="error"
                title="日志拉取失败"
                requestId={logFailure.requestId}
                className="mt-2"
              >
                {logFailure.detail}
                <div className="mt-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void loadLog(last?.nextAfter ?? 0)}
                  >
                    重试
                  </Button>
                </div>
              </Notice>
            ) : null}
            {last !== undefined && last.hasMore ? (
              <div className="mt-2">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={reading}
                  onClick={() => void loadLog(last.nextAfter)}
                >
                  <ChevronDown />
                  再读一些
                </Button>
              </div>
            ) : null}
          </div>
        </div>
      )}
    </Dialog>
  );
}
