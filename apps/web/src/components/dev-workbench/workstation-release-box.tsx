import {
  Button,
  ConfirmButton,
  Notice,
  SelectInput,
  StatusBadge,
  type NoticeProps,
} from "@nexus/ui-kit";
import { useQueryClient } from "@tanstack/react-query";
import { Rocket, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, callApi } from "../../lib/api.ts";
import { RELEASE_STATUS_INFO, preflightKey, type Binding, type Tone } from "../../lib/deploy.ts";
import { releaseOutcome } from "../../lib/deploy-outcome.ts";
import { explainFailure, type Explanation } from "../../lib/failure.ts";
import { invalidateDeploy, usePreflight, useReleaseDetail } from "../../lib/use-deploy-data.ts";
import { ReleaseSteps } from "../deploy/release-steps.tsx";
import { ReleaseConfirm } from "../servers/release-confirm.tsx";

export interface WorkstationReleaseBoxProps {
  cardId: string;
  bindings: readonly Binding[];
  serverNames: ReadonlyMap<string, string>;
  disabled?: boolean;
  onRefresh: () => void;
  onSessionExpired: () => void;
}

const NOTICE_TONE = (tone: Tone): NoticeProps["tone"] =>
  tone === "ok" ? "success" : tone === "fail" ? "error" : "info";

/**
 * 工位卡内嵌两步预检发布与七步发布进度组件（2026-12-10 T-0114 设计 1B §4.2 ③）：
 * 复用 `lib/deploy.ts`、`usePreflight`、`ReleaseConfirm` 与 `ReleaseSteps`：
 * - 第一下按住 `holdArm` 拉取 `GET .../releases/preflight?mode=release` 并展开预检摘要；
 * - 第二下调 `POST .../releases`（202），卡内实时轮询展示七步发布进度与线上健康结果。
 */
export function WorkstationReleaseBox({
  cardId,
  bindings,
  serverNames,
  disabled = false,
  onRefresh,
  onSessionExpired,
}: WorkstationReleaseBoxProps) {
  const queryClient = useQueryClient();
  const enabledBindings = bindings.filter((b) => b.enabled);
  const [selectedBindingId, setSelectedBindingId] = useState<string>(
    enabledBindings[0]?.id ?? bindings[0]?.id ?? "",
  );
  const [armed, setArmed] = useState(false);
  const [armEpoch, setArmEpoch] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState<Explanation | null>(null);
  const [activeReleaseId, setActiveReleaseId] = useState<string>("");
  const inFlight = useRef(false);

  const activeBinding =
    bindings.find((b) => b.id === selectedBindingId) ?? enabledBindings[0] ?? bindings[0];

  useEffect(() => {
    if (activeBinding !== undefined && activeBinding.id !== selectedBindingId) {
      setSelectedBindingId(activeBinding.id);
    }
  }, [activeBinding, selectedBindingId]);

  const bindingId = activeBinding?.id ?? "";
  const preflight = usePreflight(bindingId, "release", armed && bindingId !== "");
  const preflightLoading = armed && preflight.data === undefined;

  const { query: releaseQuery } = useReleaseDetail(activeReleaseId, activeReleaseId !== "");
  const releaseRecord = releaseQuery.data?.ok === true ? releaseQuery.data.data.release : undefined;
  const releaseFinished = releaseRecord !== undefined && releaseRecord.status !== "running";

  const settledRef = useRef<string>("");
  useEffect(() => {
    if (releaseRecord !== undefined && releaseFinished && settledRef.current !== releaseRecord.id) {
      settledRef.current = releaseRecord.id;
      invalidateDeploy(queryClient);
      onRefresh();
    }
  }, [releaseRecord, releaseFinished, queryClient, onRefresh]);

  if (activeBinding === undefined) return null;

  const closePreflight = (): void => {
    setArmed(false);
    setArmEpoch((n) => n + 1);
  };

  const triggerRelease = async (): Promise<void> => {
    if (preflightLoading || inFlight.current || bindingId === "") return;
    inFlight.current = true;
    setSubmitting(true);
    setFailure(null);
    const result = await callApi(() =>
      api.POST("/api/v1/bindings/{bindingId}/releases", { params: { path: { bindingId } } }),
    );
    inFlight.current = false;
    setSubmitting(false);
    if (!result.ok) {
      if (result.failure.code === "auth_required") {
        onSessionExpired();
        return;
      }
      setFailure(explainFailure(result.failure, result.details));
      void queryClient.invalidateQueries({ queryKey: preflightKey(bindingId, "release") });
      return;
    }
    setArmed(false);
    setActiveReleaseId(result.data.release.id);
    invalidateDeploy(queryClient);
  };

  const releaseOutcomeInfo = releaseRecord !== undefined ? releaseOutcome(releaseRecord) : null;
  const releaseBadge =
    releaseRecord !== undefined ? RELEASE_STATUS_INFO[releaseRecord.status] : undefined;

  return (
    <div className="contents">
      {bindings.length > 1 ? (
        <div className="w-44">
          <SelectInput
            label="发布绑定"
            value={activeBinding.id}
            disabled={submitting || disabled}
            onChange={(event) => {
              setSelectedBindingId(event.target.value);
              closePreflight();
            }}
          >
            {bindings.map((b) => (
              <option key={b.id} value={b.id}>
                {serverNames.get(b.serverId) ?? `服务器 ${b.serverId.slice(0, 8)}`}
                {!b.enabled ? "（已停用）" : ""}
              </option>
            ))}
          </SelectInput>
        </div>
      ) : null}

      <ConfirmButton
        key={`${cardId}:release:${activeBinding.id}:${String(armEpoch)}`}
        variant="secondary"
        size="sm"
        confirmLabel="确认发布"
        confirmTitle="把默认分支最新提交发布到绑定服务器；健康检查不过时自动回切上一版"
        disabled={!activeBinding.enabled || disabled || submitting || preflightLoading}
        holdArm={armed && preflightLoading}
        onArm={() => {
          setArmed(true);
          setFailure(null);
        }}
        onConfirm={() => void triggerRelease()}
      >
        <Rocket />
        发布
      </ConfirmButton>

      {armed || failure !== null || activeReleaseId !== "" ? (
        <div className="w-full space-y-2 pt-1">
          {failure !== null ? (
            <Notice
              tone="error"
              title={`发布没有成：${failure.title}`}
              requestId={failure.requestId}
            >
              {failure.detail}
            </Notice>
          ) : null}

          {armed ? (
            <ReleaseConfirm mode="release" outcome={preflight.data} onClose={closePreflight} />
          ) : null}

          {activeReleaseId !== "" ? (
            <section
              aria-label="工位发布进度"
              className="space-y-2 rounded-control border border-border bg-fill px-3 py-2.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-ui font-medium text-foreground">发布进度</span>
                  {releaseBadge !== undefined ? (
                    <StatusBadge tone={releaseBadge.tone}>{releaseBadge.label}</StatusBadge>
                  ) : null}
                </div>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="收起发布进度"
                  onClick={() => setActiveReleaseId("")}
                >
                  <X />
                </Button>
              </div>
              {releaseRecord?.steps !== undefined ? (
                <ReleaseSteps steps={releaseRecord.steps} status={releaseRecord.status} />
              ) : (
                <p className="text-caption text-ink-2">正在同步发布步骤……</p>
              )}
              {releaseFinished && releaseOutcomeInfo !== null ? (
                <Notice
                  tone={NOTICE_TONE(releaseOutcomeInfo.tone)}
                  title={releaseOutcomeInfo.title}
                >
                  {releaseOutcomeInfo.detail !== "" ? releaseOutcomeInfo.detail : null}
                </Notice>
              ) : null}
            </section>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
