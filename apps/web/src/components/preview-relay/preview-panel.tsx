import {
  Button,
  ConfirmButton,
  Notice,
  Panel,
  SelectInput,
  StatusBadge,
  buttonClass,
} from "@nexus/ui-kit";
import { useQueryClient } from "@tanstack/react-query";
import {
  ExternalLink,
  GitCompareArrows,
  Globe,
  Play,
  RotateCw,
  ScrollText,
  Square,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, callApi, type Outcome } from "../../lib/api.ts";
import type { Explanation } from "../../lib/failure.ts";
import {
  DEFAULT_BRANCH_TARGET,
  buildPreviewStartBody,
  explainPreviewFailure,
  isPreviewTransitioning,
  isSameRunningTarget,
  previewActionState,
  previewOutcomePollInterval,
  previewRelayKeys,
  previewStatusInfo,
  previewTargetHint,
  previewTargetOptions,
  previewVersionFeedbackText,
  previewableSandboxes,
  resolveSelectedTarget,
  targetValueOf,
  type PreviewInstance,
  type PreviewResponse,
  type PreviewVersionCheck,
} from "../../lib/preview-relay.ts";
import { useExpireSession } from "../../lib/session.ts";
import { useDelayedFlag } from "../../lib/use-delayed-flag.ts";
import { useEndpoint, useOutcome } from "../../lib/use-endpoint.ts";
import { PreviewLogDialog } from "./preview-log-dialog.tsx";
import { PreviewMetaList } from "./preview-meta-list.tsx";

export interface PreviewPanelProps {
  projectId: string;
  projectSlug: string;
}

type ActiveAction = "start" | "restart" | "stop" | "versionCheck" | null;

/**
 * 服务端开发预览控制面板（Phase 2A D2-FE，规格 PR-20，2026-12-07）：
 * - 复用在 `/dev`（经 `PreviewSlot`）与 `/projects/$projectId`（非 `prod` 模式）；
 * - 过渡态（`starting`/`stopping`）每 2 秒轮询，稳态降为 15 秒；
 * - 支持选择默认分支 `main` 或活跃沙盒快照启动/更新重启、核对版本、查看脱敏日志与两步确认停止。
 */
export function PreviewPanel({ projectId, projectSlug }: PreviewPanelProps) {
  const queryClient = useQueryClient();
  const expire = useExpireSession();
  const previewKey = previewRelayKeys.detail(projectId);

  const previewQuery = useOutcome<PreviewResponse>(
    previewKey,
    () =>
      callApi(() =>
        api.GET("/api/v1/projects/{projectId}/preview", {
          params: { path: { projectId } },
        }),
      ),
    (query) => previewOutcomePollInterval(query.state.data),
  );

  // 复用共享沙盒清单缓存键（与 `/dev` 工作台合并去重，并在工程详情页独立提供在役沙盒候选项）。
  const sandboxesQuery = useEndpoint(["sandboxes", "list", projectId], () =>
    api.GET("/api/v1/projects/{projectId}/sandboxes", {
      params: { path: { projectId } },
    }),
  );

  const [cached, setCached] = useState<{ projectId: string; preview: PreviewInstance } | null>(
    null,
  );
  const [selectedTarget, setSelectedTarget] = useState<string>(DEFAULT_BRANCH_TARGET);
  const [userPickedTarget, setUserPickedTarget] = useState(false);
  const [activeAction, setActiveAction] = useState<ActiveAction>(null);
  const [actionFailure, setActionFailure] = useState<Explanation | null>(null);
  const [versionFeedback, setVersionFeedback] = useState<PreviewVersionCheck | null>(null);
  const [logOpen, setLogOpen] = useState(false);

  const busy = useDelayedFlag(activeAction !== null);
  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);
  const currentProjectIdRef = useRef(projectId);
  currentProjectIdRef.current = projectId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 切换聚焦工程时重置本面板的临时选择、错误与弹窗态，避免跨工程残留。
  useEffect(() => {
    setSelectedTarget(DEFAULT_BRANCH_TARGET);
    setUserPickedTarget(false);
    setActiveAction(null);
    setActionFailure(null);
    setVersionFeedback(null);
    setLogOpen(false);
  }, [projectId]);

  const outcome = previewQuery.data;
  useEffect(() => {
    if (outcome?.ok === true) {
      setCached({ projectId, preview: outcome.data.preview });
    }
  }, [outcome, projectId]);

  const lastGood = cached !== null && cached.projectId === projectId ? cached.preview : null;
  const preview = outcome?.ok === true ? outcome.data.preview : lastGood;
  const pollFailure =
    outcome !== undefined && !outcome.ok
      ? explainPreviewFailure(outcome.failure, outcome.details)
      : null;
  const loading = preview === null && pollFailure === null;

  const allSandboxes = useMemo(
    () => (sandboxesQuery.data?.ok === true ? sandboxesQuery.data.data.sandboxes : []),
    [sandboxesQuery.data],
  );
  const activeSandboxCount = useMemo(
    () => previewableSandboxes(allSandboxes).length,
    [allSandboxes],
  );
  const targetOptions = useMemo(() => previewTargetOptions(allSandboxes), [allSandboxes]);

  const previewTargetValue = preview !== null ? targetValueOf(preview) : null;
  useEffect(() => {
    if (!userPickedTarget && previewTargetValue !== null) {
      setSelectedTarget(previewTargetValue);
    }
  }, [userPickedTarget, previewTargetValue]);

  const effectiveTarget = resolveSelectedTarget(selectedTarget, targetOptions);
  const actions = previewActionState(preview, activeAction !== null);
  const statusInfo = preview !== null ? previewStatusInfo(preview.status) : null;
  const transitioning = preview !== null && isPreviewTransitioning(preview.status);
  const targetDiffersWhileRunning =
    preview !== null &&
    preview.status === "running" &&
    !isSameRunningTarget(preview, effectiveTarget);

  const writePreviewCache = (targetProjectId: string, next: PreviewInstance): void => {
    const nextOutcome: Outcome<PreviewResponse> = { ok: true, data: { preview: next } };
    queryClient.setQueryData<Outcome<PreviewResponse>>(
      previewRelayKeys.detail(targetProjectId),
      () => nextOutcome,
    );
    void queryClient.invalidateQueries({ queryKey: previewRelayKeys.detail(targetProjectId) });
  };

  const runPreviewAction = async <T extends { preview: PreviewInstance }>(
    action: Exclude<ActiveAction, null>,
    invoke: (reqProjectId: string) => Promise<Outcome<T>>,
    onSuccess?: (data: T) => void,
  ): Promise<void> => {
    if (inFlightRef.current) return;
    const reqProjectId = projectId;
    inFlightRef.current = true;
    setActiveAction(action);
    setActionFailure(null);
    if (action !== "versionCheck") setVersionFeedback(null);

    try {
      const result = await invoke(reqProjectId);
      if (!result.ok) {
        if (result.failure.code === "auth_required") {
          expire();
          return;
        }
        if (mountedRef.current && currentProjectIdRef.current === reqProjectId) {
          setActionFailure(explainPreviewFailure(result.failure, result.details));
        }
        return;
      }

      writePreviewCache(reqProjectId, result.data.preview);
      if (mountedRef.current && currentProjectIdRef.current === reqProjectId) {
        setCached({ projectId: reqProjectId, preview: result.data.preview });
        if (action === "start" || action === "restart") setUserPickedTarget(false);
        onSuccess?.(result.data);
      }
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current && currentProjectIdRef.current === reqProjectId) {
        setActiveAction(null);
      }
    }
  };

  const handleLaunch = (mode: "start" | "restart"): void => {
    const body = buildPreviewStartBody(effectiveTarget);
    const path =
      mode === "start"
        ? "/api/v1/projects/{projectId}/preview/start"
        : "/api/v1/projects/{projectId}/preview/restart";
    void runPreviewAction(mode, (reqProjectId) =>
      callApi(() => api.POST(path, { params: { path: { projectId: reqProjectId } }, body })),
    );
  };

  const handleStop = (): void => {
    void runPreviewAction("stop", (reqProjectId) =>
      callApi(() =>
        api.POST("/api/v1/projects/{projectId}/preview/stop", {
          params: { path: { projectId: reqProjectId } },
        }),
      ),
    );
  };

  const handleVersionCheck = (): void => {
    void runPreviewAction(
      "versionCheck",
      (reqProjectId) =>
        callApi(() =>
          api.POST("/api/v1/projects/{projectId}/preview/version-check", {
            params: { path: { projectId: reqProjectId } },
          }),
        ),
      (data) => setVersionFeedback(data.version),
    );
  };

  const targetHint = previewTargetHint(targetDiffersWhileRunning, activeSandboxCount);

  return (
    <>
      <Panel
        title="开发预览"
        icon={<Globe />}
        aria-label="开发预览"
        actions={
          statusInfo !== null ? (
            <StatusBadge
              tone={statusInfo.tone}
              {...(transitioning ? { className: "animate-pulse-soft" } : {})}
            >
              {statusInfo.label}
            </StatusBadge>
          ) : null
        }
        bodyClassName="space-y-4 p-5"
      >
        {loading ? <p className="text-ink-2">正在获取预览状态……</p> : null}

        {pollFailure !== null ? (
          <Notice
            tone="error"
            title={`预览状态拉取失败：${pollFailure.title}`}
            requestId={pollFailure.requestId}
          >
            {pollFailure.detail}
          </Notice>
        ) : null}

        {preview !== null ? (
          <>
            <PreviewMetaList preview={preview} sandboxes={allSandboxes} />

            <SelectInput
              label="预览目标"
              value={effectiveTarget}
              disabled={!actions.canChangeTarget}
              hint={targetHint}
              onChange={(event) => {
                setSelectedTarget(event.target.value);
                setUserPickedTarget(true);
              }}
            >
              {targetOptions.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </SelectInput>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant={actions.canOpen ? "secondary" : "default"}
                size="sm"
                disabled={!actions.canStart}
                onClick={() => handleLaunch("start")}
              >
                <Play />
                {busy && activeAction === "start" ? "启动中……" : "启动"}
              </Button>

              {actions.canOpen ? (
                <a
                  href={preview.entryPath}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={buttonClass({ variant: "default", size: "sm" })}
                >
                  <ExternalLink />
                  打开预览
                </a>
              ) : (
                <Button variant="secondary" size="sm" disabled>
                  <ExternalLink />
                  打开预览
                </Button>
              )}

              <Button
                variant="secondary"
                size="sm"
                disabled={!actions.canVersionCheck}
                onClick={handleVersionCheck}
              >
                <GitCompareArrows />
                {busy && activeAction === "versionCheck" ? "核对中……" : "核对版本"}
              </Button>

              <Button
                variant="secondary"
                size="sm"
                disabled={!actions.canRestart}
                onClick={() => handleLaunch("restart")}
              >
                <RotateCw />
                {busy && activeAction === "restart" ? "重启中……" : "更新重启"}
              </Button>

              <ConfirmButton
                key={projectId}
                variant="secondary"
                size="sm"
                disabled={!actions.canStop}
                confirmTitle="将终止当前预览进程并断开预览连接"
                onConfirm={handleStop}
              >
                <Square />
                {busy && activeAction === "stop" ? "停止中……" : "停止"}
              </ConfirmButton>

              <Button variant="ghost" size="sm" onClick={() => setLogOpen(true)}>
                <ScrollText />
                查看日志
              </Button>
            </div>
          </>
        ) : null}

        {versionFeedback !== null ? (
          <Notice
            tone={versionFeedback.stale ? "info" : "success"}
            title={versionFeedback.stale ? "检测到新提交" : "版本已是最新"}
          >
            {previewVersionFeedbackText(versionFeedback)}
          </Notice>
        ) : null}

        {actionFailure !== null ? (
          <Notice tone="error" title={actionFailure.title} requestId={actionFailure.requestId}>
            {actionFailure.detail}
          </Notice>
        ) : null}
      </Panel>

      {logOpen ? (
        <PreviewLogDialog
          projectId={projectId}
          projectSlug={projectSlug}
          onClose={() => setLogOpen(false)}
        />
      ) : null}
    </>
  );
}
