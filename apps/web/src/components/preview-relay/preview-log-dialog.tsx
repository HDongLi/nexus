import { Button, Dialog, Notice } from "@nexus/ui-kit";
import { RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { api, callApi } from "../../lib/api.ts";
import {
  PREVIEW_LOG_DEFAULT_BYTES,
  explainPreviewFailure,
  previewRelayKeys,
  type PreviewLogResponse,
  type PreviewLogTail,
} from "../../lib/preview-relay.ts";
import { formatSize } from "../../lib/sessions.ts";
import { formatLocalTime } from "../../lib/time.ts";
import { useOutcome } from "../../lib/use-endpoint.ts";

export interface PreviewLogDialogProps {
  projectId: string;
  projectSlug: string;
  onClose: () => void;
}

/**
 * 预览运行日志抽屉（Phase 2A D2-FE，规格 PR-20，2026-12-07）：
 * - 按 `@nexus/ui-kit` `Dialog` 契约由外层条件挂载控制开合（无 `open` 属性）；
 * - 每次打开均即时拉取最新脱敏尾部日志（`staleTime = 0`），支持手动刷新与 Esc 关闭；
 * - 发生截断时以 `Notice tone="info"` 说明，拉取失败以 `Notice tone="error"`（带 `requestId`）常显。
 */
export function PreviewLogDialog({ projectId, projectSlug, onClose }: PreviewLogDialogProps) {
  const logQuery = useOutcome<PreviewLogResponse>(
    previewRelayKeys.log(projectId),
    () =>
      callApi(() =>
        api.GET("/api/v1/projects/{projectId}/preview/log", {
          params: {
            path: { projectId },
            query: { tailBytes: PREVIEW_LOG_DEFAULT_BYTES },
          },
        }),
      ),
    undefined,
    true,
    0,
  );

  const [cached, setCached] = useState<{ projectId: string; log: PreviewLogTail } | null>(null);
  const outcome = logQuery.data;

  useEffect(() => {
    if (outcome?.ok === true) {
      setCached({ projectId, log: outcome.data.log });
    }
  }, [outcome, projectId]);

  const lastGood = cached !== null && cached.projectId === projectId ? cached.log : null;
  const log = outcome?.ok === true ? outcome.data.log : lastGood;
  const failure =
    outcome !== undefined && !outcome.ok
      ? explainPreviewFailure(outcome.failure, outcome.details)
      : null;
  const loading = log === null && failure === null;

  return (
    <Dialog
      title="预览运行日志"
      description={`工程 ${projectSlug} 的预览进程输出尾部日志（已自动脱敏平台路径）。`}
      onClose={onClose}
      className="max-w-2xl"
      footer={
        <>
          <Button
            variant="secondary"
            onClick={() => void logQuery.refetch()}
            disabled={logQuery.isFetching}
          >
            <RefreshCw />
            {logQuery.isFetching ? "刷新中……" : "刷新"}
          </Button>
          <Button variant="ghost" onClick={onClose} data-autofocus>
            关闭
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {log !== null ? (
          <div className="flex flex-wrap items-center justify-between gap-2 text-caption text-ink-3">
            <span>日志总计 {formatSize(log.totalBytes)}</span>
            {log.updatedAt !== null ? (
              <span>
                最近写入{" "}
                <time
                  dateTime={log.updatedAt}
                  title={log.updatedAt}
                  className="font-mono tabular-nums"
                >
                  {formatLocalTime(log.updatedAt)}
                </time>
              </span>
            ) : (
              <span>尚未产生写入记录</span>
            )}
          </div>
        ) : null}

        {log !== null && log.truncated ? (
          <Notice tone="info" title="日志已按尾部截断">
            当前仅展示末尾 {formatSize(PREVIEW_LOG_DEFAULT_BYTES)}（总计{" "}
            {formatSize(log.totalBytes)}），更早的输出已省略。
          </Notice>
        ) : null}

        {failure !== null ? (
          <Notice tone="error" title={failure.title} requestId={failure.requestId}>
            {failure.detail}
          </Notice>
        ) : null}

        {loading ? <p className="text-ink-2">正在读取预览日志……</p> : null}

        {log !== null ? (
          log.text.trim() === "" ? (
            <p className="rounded-control border border-border bg-fill px-4 py-6 text-center text-ink-2">
              暂无预览日志输出。
            </p>
          ) : (
            <pre
              aria-label="预览日志内容"
              className="max-h-96 overflow-auto rounded-control border border-border bg-surface p-3 font-mono text-caption whitespace-pre-wrap break-words text-foreground"
            >
              {log.text}
            </pre>
          )
        ) : null}
      </div>
    </Dialog>
  );
}
