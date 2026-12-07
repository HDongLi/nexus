import {
  DescriptionDetail,
  DescriptionList,
  DescriptionTerm,
  InlineCode,
  Notice,
  StatusBadge,
} from "@nexus/ui-kit";
import {
  describePreviewTarget,
  isPreviewTransitioning,
  previewPhaseLabel,
  previewStopReasonLabel,
  type PreviewInstance,
} from "../../lib/preview-relay.ts";
import { shortCommit } from "../../lib/projects.ts";
import type { Sandbox } from "../../lib/sessions.ts";
import { formatLocalTime } from "../../lib/time.ts";

export interface PreviewMetaListProps {
  preview: PreviewInstance;
  sandboxes: readonly Sandbox[];
}

function LocalMoment({ value }: { value: string }) {
  return (
    <time dateTime={value} title={value} className="font-mono tabular-nums">
      {formatLocalTime(value)}
    </time>
  );
}

/**
 * 预览实例元信息只读展示区（Phase 2A D2-FE，规格 PR-20，2026-12-07）：
 * 展示阶段、目标、运行提交与落后标记、同源入口、空闲到期时间与停止/失败原因；
 * 词条名称避开工程详情页既有 `短名`/`编号`/`标题` 术语以免混淆或冲突。
 */
export function PreviewMetaList({ preview, sandboxes }: PreviewMetaListProps) {
  const transitioning = isPreviewTransitioning(preview.status);

  return (
    <>
      <DescriptionList>
        <DescriptionTerm>当前阶段</DescriptionTerm>
        <DescriptionDetail>
          <span className="inline-flex flex-wrap items-center gap-2">
            <span>{previewPhaseLabel(preview.phase)}</span>
            {transitioning ? (
              <span className="text-caption text-ink-3">每 2 秒自动同步</span>
            ) : null}
          </span>
        </DescriptionDetail>

        <DescriptionTerm>运行目标</DescriptionTerm>
        <DescriptionDetail>{describePreviewTarget(preview, sandboxes)}</DescriptionDetail>

        <DescriptionTerm>运行提交</DescriptionTerm>
        <DescriptionDetail>
          <div className="flex flex-wrap items-center gap-2">
            {preview.runningCommit !== "" ? (
              <InlineCode>
                <span title={preview.runningCommit}>{shortCommit(preview.runningCommit)}</span>
              </InlineCode>
            ) : (
              <span className="text-ink-3">尚未运行</span>
            )}
            {preview.stale ? <StatusBadge tone="warn">落后于最新提交</StatusBadge> : null}
            {preview.stale && preview.latestCommit !== "" ? (
              <span className="inline-flex items-center gap-1 text-caption text-ink-3">
                最新
                <InlineCode>
                  <span title={preview.latestCommit}>{shortCommit(preview.latestCommit)}</span>
                </InlineCode>
              </span>
            ) : null}
          </div>
        </DescriptionDetail>

        {preview.status === "running" && preview.entryPath !== "" ? (
          <>
            <DescriptionTerm>同源入口</DescriptionTerm>
            <DescriptionDetail>
              <InlineCode className="max-w-full whitespace-normal break-all">
                {preview.entryPath}
              </InlineCode>
            </DescriptionDetail>
          </>
        ) : null}

        {preview.idleExpiresAt !== null ? (
          <>
            <DescriptionTerm>空闲回收</DescriptionTerm>
            <DescriptionDetail>
              <LocalMoment value={preview.idleExpiresAt} />
              <span className="ml-2 text-caption text-ink-3">到期无访问自动停止</span>
            </DescriptionDetail>
          </>
        ) : null}

        {preview.status === "stopped" && preview.stopReason !== "" ? (
          <>
            <DescriptionTerm>停止原因</DescriptionTerm>
            <DescriptionDetail>
              <span>{previewStopReasonLabel(preview.stopReason)}</span>
              {preview.stoppedAt !== null ? (
                <span className="ml-2 text-caption text-ink-3">
                  <LocalMoment value={preview.stoppedAt} />
                </span>
              ) : null}
            </DescriptionDetail>
          </>
        ) : null}
      </DescriptionList>

      {preview.status === "failed" && preview.failureReason !== "" ? (
        <Notice tone="error" title="最近一次启动失败">
          {preview.failureReason}
        </Notice>
      ) : null}
    </>
  );
}
