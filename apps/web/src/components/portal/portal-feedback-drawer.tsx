import { Button, Dialog, Notice, SelectInput, StatusBadge, TextArea, cn } from "@nexus/ui-kit";
import { Link } from "@tanstack/react-router";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  FEEDBACK_TEXT_MAX_CODEPOINTS,
  FEEDBACK_TYPES,
  TYPE_LABELS,
  codepointLength,
  requiredTextProblem,
  submitProjectProblem,
  type FeedbackType,
} from "../../lib/my-feedback.ts";
import { mergeFeedbackTargetOptions, resolveFeedbackAppName } from "../../lib/portal-feedback.ts";
import { portalDisplayName, type PortalApp } from "../../lib/portal.ts";
import type { PortalFeedbackModel } from "../../lib/use-portal-feedback.ts";
import { PortalFeedbackThreadList } from "./portal-feedback-threads.tsx";

export interface FeedbackDrawerRequest {
  tab: "submit" | "mine";
  lockedProjectId?: string | undefined;
  initialProjectId?: string | undefined;
  focusFeedbackId?: string | undefined;
}

/**
 * 右侧原位「就地提意见与追问互动」滑出抽屉（AP-13；2026-12-11 T-0124 设计 §4.3）：
 * 基于 `@nexus/ui-kit` `<Dialog>` 经 `createPortal` 挂载至 `document.body`，绝不卸载底层舞台 `<iframe />`；
 * 支持 `[提新意见 | 我的意见]` 双分段切换、舞台应用锁定或卡片应用预选，以及底部直达 `/my-feedback`。
 */
export function PortalFeedbackDrawer({
  request,
  feedback,
  portalApps,
  onClose,
}: {
  request: FeedbackDrawerRequest;
  feedback: PortalFeedbackModel;
  portalApps: readonly PortalApp[] | undefined;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<"submit" | "mine">(request.tab);
  const [focusId, setFocusId] = useState<string | undefined>(request.focusFeedbackId);
  const [projectId, setProjectId] = useState<string>(
    request.lockedProjectId ?? request.initialProjectId ?? "",
  );
  const [type, setType] = useState<FeedbackType>("bug");
  const [text, setText] = useState("");
  const [attempted, setAttempted] = useState(false);

  const options = useMemo(
    () => mergeFeedbackTargetOptions(portalApps, feedback.projects),
    [portalApps, feedback.projects],
  );

  useEffect(() => {
    setTab(request.tab);
    setFocusId(request.focusFeedbackId);
    if (request.lockedProjectId !== undefined) {
      setProjectId(request.lockedProjectId);
    } else if (request.initialProjectId !== undefined) {
      setProjectId(request.initialProjectId);
    }
  }, [request]);

  const effectiveProjectId = request.lockedProjectId ?? projectId;
  const lockedApp = useMemo(
    () =>
      request.lockedProjectId === undefined
        ? undefined
        : portalApps?.find((app) => app.projectId === request.lockedProjectId),
    [portalApps, request.lockedProjectId],
  );
  const lockedName =
    request.lockedProjectId === undefined
      ? ""
      : lockedApp !== undefined
        ? portalDisplayName(lockedApp)
        : resolveFeedbackAppName(request.lockedProjectId, portalApps, feedback.projects);

  const noOptions =
    request.lockedProjectId === undefined && !feedback.projectsPending && options.length === 0;
  const projProblem = submitProjectProblem(effectiveProjectId);
  const textProblem = requiredTextProblem(text);
  const count = codepointLength(text);
  const projError = attempted && projProblem !== null ? projProblem : undefined;
  const textError =
    textProblem !== null && (attempted || text.trim() !== "") ? textProblem : undefined;

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    setAttempted(true);
    if (projProblem !== null || textProblem !== null || noOptions) return;
    const created = await feedback.submitFeedback({ projectId: effectiveProjectId, type, text });
    if (created !== null) {
      setText("");
      setAttempted(false);
    }
  };

  return (
    <Dialog
      title={lockedApp !== undefined ? `就地提意见 · ${lockedName}` : "意见与追问互动"}
      description="无需离开当前工作区，直接提交意见或回应处理人追问。"
      onClose={feedback.submitting ? () => undefined : onClose}
      className="my-0 mr-0 ml-auto max-h-dvh w-full max-w-full p-0 sm:max-w-lg sm:p-3"
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <Link
            to="/my-feedback"
            search={effectiveProjectId !== "" ? { projectId: effectiveProjectId } : {}}
            onClick={onClose}
            className="text-ui font-medium text-primary underline-offset-4 hover:underline"
          >
            在独立页面查看全部 →
          </Link>
          <Button variant="secondary" size="sm" onClick={onClose} disabled={feedback.submitting}>
            关闭
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        <div
          role="group"
          aria-label="意见抽屉视图"
          className="grid grid-cols-2 gap-1 rounded-control bg-fill p-1"
        >
          {(["submit", "mine"] as const).map((view) => {
            const active = tab === view;
            return (
              <button
                key={view}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  setTab(view);
                  feedback.resetSubmitBanner();
                }}
                className={cn(
                  "flex h-8 items-center justify-center gap-1.5 rounded-control px-2 text-ui outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50",
                  active
                    ? "border border-border bg-card font-medium text-foreground"
                    : "border border-transparent text-ink-2 hover:text-foreground",
                )}
              >
                <span>{view === "submit" ? "提新意见" : "我的意见"}</span>
                {view === "mine" && feedback.questionedCount > 0 ? (
                  <StatusBadge tone="warn">{String(feedback.questionedCount)}</StatusBadge>
                ) : null}
              </button>
            );
          })}
        </div>

        {tab === "submit" ? (
          <form onSubmit={(event) => void handleSubmit(event)} noValidate className="space-y-4">
            {request.lockedProjectId !== undefined ? (
              <div className="space-y-1.5">
                <div className="text-ui font-medium text-foreground">所属应用</div>
                <div className="flex items-center justify-between gap-2 rounded-control border border-border bg-fill px-3 py-2">
                  <span className="truncate text-ui font-medium text-foreground">{lockedName}</span>
                  <StatusBadge tone="neutral">当前应用</StatusBadge>
                </div>
              </div>
            ) : (
              <SelectInput
                label="工程"
                value={projectId}
                disabled={feedback.submitting || noOptions}
                error={projError}
                onChange={(event) => setProjectId(event.target.value)}
              >
                <option value="">
                  {feedback.projectsPending && options.length === 0 ? "正在取应用……" : "请选择应用"}
                </option>
                {options.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </SelectInput>
            )}

            <SelectInput
              label="类型"
              value={type}
              disabled={feedback.submitting || noOptions}
              onChange={(event) => setType(event.target.value as FeedbackType)}
            >
              {FEEDBACK_TYPES.map((item) => (
                <option key={item} value={item}>
                  {TYPE_LABELS[item]}
                </option>
              ))}
            </SelectInput>

            <TextArea
              data-autofocus
              label="意见内容"
              rows={4}
              value={text}
              disabled={feedback.submitting || noOptions}
              placeholder="描述遇到的问题、改进想法或想咨询的事……"
              hint={`已写 ${String(count)} / ${String(FEEDBACK_TEXT_MAX_CODEPOINTS)} 字；提交与追加留言共用 60 秒限频。`}
              error={textError}
              onChange={(event) => setText(event.target.value)}
            />

            {feedback.submitFailure !== null ? (
              <Notice
                tone="error"
                title={feedback.submitFailure.title}
                requestId={feedback.submitFailure.requestId}
              >
                {feedback.submitFailure.detail}
              </Notice>
            ) : null}

            {feedback.submitSucceeded ? (
              <Notice tone="success" title="意见已提交">
                已进入待分拣，可切换到「我的意见」查看处理进展与追问。
              </Notice>
            ) : null}

            <div className="flex items-center justify-end">
              <Button
                type="submit"
                disabled={feedback.submitting || noOptions || count > FEEDBACK_TEXT_MAX_CODEPOINTS}
                aria-busy={feedback.submitting}
              >
                {feedback.submitting ? "正在提交……" : "提交意见"}
              </Button>
            </div>
          </form>
        ) : (
          <PortalFeedbackThreadList
            feedback={feedback}
            portalApps={portalApps}
            focusFeedbackId={focusId}
          />
        )}
      </div>
    </Dialog>
  );
}
