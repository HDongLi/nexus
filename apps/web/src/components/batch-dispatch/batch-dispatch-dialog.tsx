import {
  Button,
  ConfirmButton,
  Dialog,
  Notice,
  SelectInput,
  TextArea,
  TextInput,
} from "@nexus/ui-kit";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { api, callApi } from "../../lib/api.ts";
import {
  DEFAULT_BATCH_PRIORITY,
  batchDispatchFormError,
  buildBatchDispatchBody,
  codepointLength,
  dispatchActionLabels,
  explainBatchDispatchFailure,
  initialSelectedProjectIds,
  needsConfirmDispatch,
  queueRefreshProjectIds,
  type BatchDispatchFormError,
  type BatchDispatchResponse,
} from "../../lib/batch-dispatch.ts";
import type { Explanation, InspectionHit } from "../../lib/failure.ts";
import type { Project } from "../../lib/projects.ts";
import {
  DEDUPE_KEY_MAX_CODEPOINTS,
  PRIORITY_LABELS,
  PRIORITY_OPTIONS,
  TASK_TEXT_MAX_CODEPOINTS,
  inspectionHitsLine,
  type QueuePriority,
} from "../../lib/queue.ts";
import { useDelayedFlag } from "../../lib/use-delayed-flag.ts";
import { BatchResultsList } from "./batch-results-list.tsx";
import { ProjectMultiPicker } from "./project-multi-picker.tsx";

export interface BatchDispatchDialogProps {
  defaultProjectId: string | null;
  projects: readonly Project[];
  onClose: () => void;
  onSessionExpired: () => void;
}

/**
 * `/dev` 工作台多工程批量派单对话框（BD-12、BD-13，2026-12-07）：
 * - 按 ui-kit Dialog 契约由外层条件挂载控制开合（无 `open` 属性）；
 * - 选中 1 个工程走单步提交，选中 ≥2 个工程走 `ConfirmButton` 8 秒两步确认 + `useRef` 单飞锁；
 * - 422 `batch_dispatch_text_blocked` 常显带 `requestId` 与 `inspectionHitsLine` 的 Notice 并保留草稿；
 * - 200 切入逐项结果回报态，并对所有新建/判重工程刷新 `["queue", "tasks", projectId]` 缓存。
 */
export function BatchDispatchDialog({
  defaultProjectId,
  projects,
  onClose,
  onSessionExpired,
}: BatchDispatchDialogProps) {
  const queryClient = useQueryClient();
  const formId = useId();

  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    initialSelectedProjectIds(projects, defaultProjectId),
  );
  const [text, setText] = useState("");
  const [priority, setPriority] = useState<QueuePriority>(DEFAULT_BATCH_PRIORITY);
  const [dedupeKey, setDedupeKey] = useState("");
  const [invalid, setInvalid] = useState<BatchDispatchFormError | null>(null);
  const [failure, setFailure] = useState<Explanation | null>(null);
  const [blockedHits, setBlockedHits] = useState<InspectionHit[] | null>(null);
  const [result, setResult] = useState<BatchDispatchResponse | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const busy = useDelayedFlag(submitting);
  // 单飞锁：按钮未重画前同步拒绝连点，防止发出重复批量请求。
  const inFlight = useRef(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const projectMap = useMemo(
    () => new Map(projects.map((project) => [project.id, project])),
    [projects],
  );

  const textCodepoints = codepointLength(text);
  const trimmedTextCodepoints = codepointLength(text.trim());
  const trimmedDedupeCodepoints = codepointLength(dedupeKey.trim());

  const liveTextError =
    trimmedTextCodepoints > TASK_TEXT_MAX_CODEPOINTS
      ? `任务说明太长：最多 ${String(TASK_TEXT_MAX_CODEPOINTS)} 个字。`
      : undefined;
  const liveDedupeError =
    trimmedDedupeCodepoints > DEDUPE_KEY_MAX_CODEPOINTS
      ? `判重键太长：最多 ${String(DEDUPE_KEY_MAX_CODEPOINTS)} 个字。`
      : undefined;

  const runSubmit = async (): Promise<void> => {
    if (inFlight.current) return;
    const formError = batchDispatchFormError({ projectIds: selectedIds, text, dedupeKey });
    if (formError !== null) {
      setInvalid(formError);
      return;
    }

    const body = buildBatchDispatchBody({ projectIds: selectedIds, text, priority, dedupeKey });
    inFlight.current = true;
    setInvalid(null);
    setFailure(null);
    setBlockedHits(null);
    setSubmitting(true);

    const outcome = await callApi(() => api.POST("/api/v1/batch-dispatch", { body }));
    inFlight.current = false;

    if (!outcome.ok) {
      if (!mounted.current) return;
      setSubmitting(false);
      if (outcome.failure.code === "auth_required") {
        onSessionExpired();
        return;
      }
      setFailure(explainBatchDispatchFailure(outcome.failure, outcome.details));
      setBlockedHits(
        outcome.failure.code === "batch_dispatch_text_blocked"
          ? (outcome.details.hits ?? [])
          : null,
      );
      return;
    }

    // 对所有已入队与已判重工程刷新队列缓存，确保关窗后 /dev 聚焦区即刻可见新任务（BD-13）。
    for (const projectId of queueRefreshProjectIds(outcome.data.results)) {
      void queryClient.invalidateQueries({ queryKey: ["queue", "tasks", projectId] });
    }
    if (!mounted.current) return;
    setSubmitting(false);
    setResult(outcome.data);
  };

  const handleFormSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    // 勾选 ≥2 个工程时强制走底部两步 ConfirmButton，防止输入框回车绕过二次确认（BD-13）。
    if (needsConfirmDispatch(selectedIds.length)) return;
    void runSubmit();
  };

  const handleNextBatch = (): void => {
    setResult(null);
    setText("");
    setDedupeKey("");
    setInvalid(null);
    setFailure(null);
    setBlockedHits(null);
    setSelectedIds((current) => current.filter((id) => projectMap.has(id)));
  };

  const requireConfirm = needsConfirmDispatch(selectedIds.length);
  const labels = dispatchActionLabels(selectedIds.length);

  return (
    <Dialog
      onClose={onClose}
      title="批量派单"
      description="把同一条任务独立派发到多个可见工程的任务队列"
      className="max-w-2xl"
      footer={
        result !== null ? (
          <>
            <Button variant="secondary" onClick={handleNextBatch}>
              继续派发新一批
            </Button>
            <Button onClick={onClose}>关闭</Button>
          </>
        ) : (
          <>
            <Button variant="secondary" disabled={submitting} onClick={onClose}>
              取消
            </Button>
            {requireConfirm ? (
              <ConfirmButton
                key={selectedIds.length}
                variant="default"
                confirmLabel={labels.confirm}
                confirmTitle={labels.confirmTitle}
                disabled={submitting}
                aria-busy={submitting}
                onConfirm={() => void runSubmit()}
              >
                {busy ? "正在派发…" : labels.idle}
              </ConfirmButton>
            ) : (
              <Button type="submit" form={formId} disabled={submitting} aria-busy={submitting}>
                {busy ? "正在派发…" : labels.idle}
              </Button>
            )}
          </>
        )
      }
    >
      {result !== null ? (
        <BatchResultsList response={result} projectMap={projectMap} onNavigate={onClose} />
      ) : (
        <form id={formId} noValidate onSubmit={handleFormSubmit} className="space-y-4">
          {failure !== null ? (
            <Notice tone="error" title={failure.title} requestId={failure.requestId}>
              <p>{failure.detail}</p>
              {blockedHits !== null ? (
                <p className="mt-1">
                  命中：
                  {blockedHits.length > 0
                    ? inspectionHitsLine(blockedHits)
                    : "服务器没有说明命中了什么"}
                </p>
              ) : null}
            </Notice>
          ) : null}

          <ProjectMultiPicker
            projects={projects}
            selectedIds={selectedIds}
            disabled={submitting}
            error={invalid?.field === "projectIds" ? invalid.message : undefined}
            onChange={(nextIds) => {
              setSelectedIds(nextIds);
              if (invalid?.field === "projectIds") setInvalid(null);
            }}
          />

          <TextArea
            label="任务说明"
            rows={4}
            value={text}
            disabled={submitting}
            placeholder="要各工程做什么。派发后按所选工程各自独立入队。"
            hint={`已输入 ${String(textCodepoints)} / ${String(TASK_TEXT_MAX_CODEPOINTS)} 字`}
            error={invalid?.field === "text" ? invalid.message : liveTextError}
            onChange={(event) => {
              setText(event.target.value);
              if (invalid?.field === "text") setInvalid(null);
            }}
          />

          <SelectInput
            label="优先级"
            value={priority}
            disabled={submitting}
            hint="批量派单默认低优先级，避免抢占单工程手动任务"
            onChange={(event) => setPriority(event.target.value as QueuePriority)}
          >
            {PRIORITY_OPTIONS.map((option) => (
              <option key={option} value={option}>
                {PRIORITY_LABELS[option]}
              </option>
            ))}
          </SelectInput>

          <details className="rounded-control border border-border px-3 py-2">
            <summary className="cursor-pointer text-ink-2">判重键（可省）</summary>
            <div className="pt-3">
              <TextInput
                label="判重键"
                value={dedupeKey}
                disabled={submitting}
                autoCapitalize="none"
                autoComplete="off"
                spellCheck={false}
                placeholder="例如：依赖升级-2026-12-07"
                hint="各工程按此键独立判重，网络重试不重复入队"
                error={invalid?.field === "dedupeKey" ? invalid.message : liveDedupeError}
                onChange={(event) => {
                  setDedupeKey(event.target.value);
                  if (invalid?.field === "dedupeKey") setInvalid(null);
                }}
              />
            </div>
          </details>
        </form>
      )}
    </Dialog>
  );
}
