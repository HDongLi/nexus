import type { ApiFailure, paths } from "@nexus/api-client";
import type { StatusTone } from "@nexus/ui-kit";
import type { Outcome } from "./api.ts";
import { explainFailure, type Explanation, type FailureDetails } from "./failure.ts";
import { shortCommit } from "./projects.ts";
import { activeSandboxes, type Sandbox } from "./sessions.ts";
import { formatLocalTime } from "./time.ts";

type PreviewListOk = NonNullable<
  paths["/api/v1/previews"]["get"]["responses"][200]
>["content"]["application/json"];
type PreviewGetOk = NonNullable<
  paths["/api/v1/projects/{projectId}/preview"]["get"]["responses"][200]
>["content"]["application/json"];
type PreviewStartBodyRaw = NonNullable<
  paths["/api/v1/projects/{projectId}/preview/start"]["post"]["requestBody"]
>["content"]["application/json"];
type PreviewVersionCheckOk = NonNullable<
  paths["/api/v1/projects/{projectId}/preview/version-check"]["post"]["responses"][200]
>["content"]["application/json"];
type PreviewLogOk = NonNullable<
  paths["/api/v1/projects/{projectId}/preview/log"]["get"]["responses"][200]
>["content"]["application/json"];

/**
 * 服务端开发预览前端纯逻辑与契约类型推导（Phase 2A D2-FE，规格 PR-20，2026-12-07）：
 * 全部请求与响应形状均由 `@nexus/api-client` 推导；10 个 `preview_relay_*` 专属错误码翻译
 * 收敛于此，不触碰 `lib/failure.ts`。
 */

/** 单个工程的预览实例视图（19 键严格对象，绝不含内部端口、进程号或路径）。 */
export type PreviewInstance = NonNullable<PreviewGetOk>["preview"];
export type PreviewStatus = PreviewInstance["status"];
export type PreviewPhase = PreviewInstance["phase"];
export type PreviewTargetKind = PreviewInstance["targetKind"];
export type PreviewStopReason = PreviewInstance["stopReason"];
export type PreviewResponse = NonNullable<PreviewGetOk>;
export type PreviewListResponse = NonNullable<PreviewListOk>;
export type PreviewStartBody = PreviewStartBodyRaw;
export type PreviewVersionCheck = NonNullable<PreviewVersionCheckOk>["version"];
export type PreviewVersionCheckResponse = NonNullable<PreviewVersionCheckOk>;
export type PreviewLogTail = NonNullable<PreviewLogOk>["log"];
export type PreviewLogResponse = NonNullable<PreviewLogOk>;

/** 过渡态（starting / stopping）轮询间隔：2 秒（PR-20）。 */
export const PREVIEW_TRANSITION_POLL_MS = 2_000;

/** 稳态（running / stopped / failed）轮询间隔：15 秒（PR-20）。 */
export const PREVIEW_STEADY_POLL_MS = 15_000;

/** 默认尾读日志字节数（与后端 PR-02 缺省值对齐）。 */
export const PREVIEW_LOG_DEFAULT_BYTES = 8_192;

/** 目标下拉框中代表默认分支 `main` 的哨兵值（与 UUID 沙盒编号永不冲突）。 */
export const DEFAULT_BRANCH_TARGET = "__branch__";

/** 服务端预览相关 React Query 查询键。 */
export const previewRelayKeys = {
  all: (): string[] => ["preview-relay"],
  list: (): string[] => ["preview-relay", "list"],
  detail: (projectId: string): string[] => ["preview-relay", "detail", projectId],
  log: (projectId: string): string[] => ["preview-relay", "log", projectId],
};

/** 是否处于启动中或停止中过渡态。 */
export function isPreviewTransitioning(status: PreviewStatus): boolean {
  return status === "starting" || status === "stopping";
}

/** 按预览实例状态选择轮询间隔：过渡态 2 秒，稳态 15 秒（PR-20）。 */
export function previewPollInterval(preview: Pick<PreviewInstance, "status"> | undefined): number {
  if (preview !== undefined && isPreviewTransitioning(preview.status)) {
    return PREVIEW_TRANSITION_POLL_MS;
  }
  return PREVIEW_STEADY_POLL_MS;
}

/** 供 `useOutcome` 回调使用的轮询间隔计算器。 */
export function previewOutcomePollInterval(outcome: Outcome<PreviewResponse> | undefined): number {
  if (outcome?.ok === true) return previewPollInterval(outcome.data.preview);
  return PREVIEW_STEADY_POLL_MS;
}

/** 预览五态对应的 StatusBadge 语气与中文标签。 */
export function previewStatusInfo(status: PreviewStatus): {
  tone: StatusTone;
  label: string;
} {
  switch (status) {
    case "running":
      return { tone: "ok", label: "运行中" };
    case "starting":
      return { tone: "warn", label: "启动中" };
    case "stopping":
      return { tone: "warn", label: "停止中" };
    case "failed":
      return { tone: "fail", label: "启动失败" };
    case "stopped":
      return { tone: "neutral", label: "已停止" };
  }
}

/** 预览六阶段中文标签。 */
export function previewPhaseLabel(phase: PreviewPhase): string {
  switch (phase) {
    case "idle":
      return "空闲";
    case "extracting":
      return "抽取快照";
    case "building":
      return "构建中";
    case "booting":
      return "等待就绪";
    case "healthy":
      return "健康就绪";
    case "stopping":
      return "正在停止";
  }
}

/** 预览停止原因中文标签。 */
export function previewStopReasonLabel(reason: PreviewStopReason): string {
  switch (reason) {
    case "":
      return "";
    case "manual":
      return "手动停止";
    case "idle_timeout":
      return "空闲超时回收";
    case "restart":
      return "更新重启";
    case "platform_restart":
      return "平台重启重置";
    case "process_exit":
      return "进程异常退出";
    case "project_deleted":
      return "工程已删除";
  }
}

export interface PreviewTargetOption {
  value: string;
  label: string;
}

/** 将预览实例当前目标转为目标选择器值。 */
export function targetValueOf(preview: Pick<PreviewInstance, "targetKind" | "sandboxId">): string {
  if (preview.targetKind === "sandbox" && preview.sandboxId !== null) {
    return preview.sandboxId;
  }
  return DEFAULT_BRANCH_TARGET;
}

/** 构造 start / restart 的严格请求体（省略默认分支的 sandboxId，绝不发未知键）。 */
export function buildPreviewStartBody(targetValue: string): PreviewStartBody {
  if (targetValue === "" || targetValue === DEFAULT_BRANCH_TARGET) {
    return {};
  }
  return { sandboxId: targetValue };
}

/** 过滤可用于预览的活跃沙盒（排除已合入与已废弃）。 */
export function previewableSandboxes(sandboxes: readonly Sandbox[]): Sandbox[] {
  return activeSandboxes(sandboxes).filter((box) => box.state !== "discarded");
}

/** 构造目标下拉选项：首项固定默认分支 `main`，其后按清单顺序列出在役沙盒。 */
export function previewTargetOptions(sandboxes: readonly Sandbox[]): PreviewTargetOption[] {
  const options: PreviewTargetOption[] = [
    { value: DEFAULT_BRANCH_TARGET, label: "默认分支（main）" },
  ];
  for (const box of previewableSandboxes(sandboxes)) {
    options.push({
      value: box.id,
      label: `沙盒：${box.task}（${box.branch}）`,
    });
  }
  return options;
}

/** 确保当前选中的目标值存在于候选项中；沙盒已收场时自动回落至默认分支。 */
export function resolveSelectedTarget(
  selectedTarget: string,
  options: readonly PreviewTargetOption[],
): string {
  if (options.some((option) => option.value === selectedTarget)) {
    return selectedTarget;
  }
  return DEFAULT_BRANCH_TARGET;
}

/** 当前选中目标是否与正在运行的预览实例目标一致。 */
export function isSameRunningTarget(
  preview: Pick<PreviewInstance, "status" | "targetKind" | "sandboxId">,
  selectedTarget: string,
): boolean {
  return preview.status === "running" && targetValueOf(preview) === selectedTarget;
}

/** 将实例的当前目标渲染为可读中文说明。 */
export function describePreviewTarget(
  preview: Pick<PreviewInstance, "targetKind" | "sandboxId" | "targetRef">,
  sandboxes: readonly Sandbox[] = [],
): string {
  if (preview.targetKind === "branch") {
    const ref = preview.targetRef === "" ? "main" : preview.targetRef;
    return `默认分支（${ref}）`;
  }
  const matched =
    preview.sandboxId === null ? undefined : sandboxes.find((box) => box.id === preview.sandboxId);
  if (matched !== undefined) {
    return `沙盒 ${matched.task}（${preview.targetRef}）`;
  }
  return preview.targetRef === "" ? "沙盒" : `沙盒（${preview.targetRef}）`;
}

export interface PreviewActionState {
  canStart: boolean;
  canOpen: boolean;
  canVersionCheck: boolean;
  canRestart: boolean;
  canStop: boolean;
  canChangeTarget: boolean;
}

/** 按当前实例状态与请求在途态计算各操作按钮与目标选择器的可用性（PR-20）。 */
export function previewActionState(
  preview: Pick<PreviewInstance, "status" | "entryPath"> | null,
  mutating: boolean,
): PreviewActionState {
  if (preview === null) {
    return {
      canStart: false,
      canOpen: false,
      canVersionCheck: false,
      canRestart: false,
      canStop: false,
      canChangeTarget: false,
    };
  }
  const transitioning = isPreviewTransitioning(preview.status);
  return {
    canStart: !mutating && (preview.status === "stopped" || preview.status === "failed"),
    canOpen: preview.status === "running" && preview.entryPath !== "",
    canVersionCheck: !mutating && !transitioning,
    canRestart: !mutating && (preview.status === "running" || preview.status === "failed"),
    canStop: !mutating && (preview.status === "running" || preview.status === "starting"),
    canChangeTarget: !mutating && !transitioning,
  };
}

/** 目标选择器下方的动态提示文案。 */
export function previewTargetHint(
  targetDiffersWhileRunning: boolean,
  activeSandboxCount: number,
): string {
  if (targetDiffersWhileRunning) {
    return "已选择与当前运行实例不同的目标，点击「更新重启」切换生效。";
  }
  return activeSandboxCount === 0
    ? "当前无在役沙盒，默认预览 main 分支最新提交。"
    : "可选默认分支 main 或在役沙盒只读快照，不改动工作树。";
}

/** 核对版本成功后的卡内反馈文案。 */
export function previewVersionFeedbackText(version: PreviewVersionCheck): string {
  if (version.stale) {
    return `当前运行提交已落后于最新提交 ${shortCommit(version.latestCommit)}，点击「更新重启」拉取最新代码。`;
  }
  if (version.runningCommit !== "") {
    return `运行提交与目标最新提交一致（${shortCommit(version.latestCommit)}），核对于 ${formatLocalTime(version.checkedAt)}。`;
  }
  return `目标最新提交为 ${shortCommit(version.latestCommit)}，核对于 ${formatLocalTime(version.checkedAt)}。`;
}

function saidByServer(failure: ApiFailure, fallback: string): string {
  const trimmed = failure.message.trim();
  return trimmed === "" ? fallback : trimmed;
}

/**
 * 服务端预览失败翻译（PR-20，2026-12-07）：
 * 在 `explainFailure` 之上补充全部 10 个 `preview_relay_*` 专属错误码，
 * 并统一保留服务端 `requestId` 供面板 `Notice tone="error"` 常显对账（客户端离线 `"unknown"` 除外）。
 */
export function explainPreviewFailure(
  failure: ApiFailure,
  details: FailureDetails = {},
): Explanation {
  const realRequestId =
    failure.requestId !== "" && failure.requestId !== "unknown" ? failure.requestId : undefined;
  const withReq = (title: string, detail: string): Explanation => ({
    title,
    detail,
    ...(realRequestId !== undefined ? { requestId: realRequestId } : {}),
  });

  switch (failure.code) {
    case "preview_relay_in_flight":
      return withReq(
        "预览正在切换状态",
        saidByServer(failure, "该工程的预览正处于启动或停止迁移中，请稍后再试。"),
      );
    case "preview_relay_capacity_reached":
      return withReq(
        "预览并发已达上限",
        "全平台同时运行的预览实例数量已达上限。请先停止其他闲置预览后再试。",
      );
    case "preview_relay_sandbox_closed":
      return withReq(
        "所选沙盒已收场",
        "目标沙盒已经合入或废弃，无法启动预览。请改选默认分支或其他在役沙盒。",
      );
    case "preview_relay_declaration_missing":
      return withReq(
        "缺少预览声明",
        "目标提交根目录既没有 nexus.preview.json，也没有可回落的 nexus.deploy.json。请补充声明并提交后再试。",
      );
    case "preview_relay_declaration_invalid":
      return withReq(
        "预览声明不合法",
        "目标提交的预览声明格式有误、含未知字段或命令不合规。请修正提交后再试。",
      );
    case "preview_relay_payload_too_large":
      return withReq("预览请求体过大", "发往预览应用的请求体超过平台限制，请缩小内容后重试。");
    case "preview_relay_upstream_failed":
      return withReq(
        "预览应用连接失败",
        "无法连接到运行中的预览应用。请查看预览日志排查原因，或点击「更新重启」。",
      );
    case "preview_relay_not_running":
      return withReq("预览尚未运行", "该工程的预览实例当前未处于运行状态，请先启动预览。");
    case "preview_relay_port_exhausted":
      return withReq(
        "预览端口暂时耗尽",
        "平台预览端口池暂无空闲端口。请先停止其他闲置预览，或稍后再试。",
      );
    case "preview_relay_upstream_timeout":
      return withReq(
        "预览应用响应超时",
        "等待预览应用响应超时。请查看预览日志排查原因，或稍后再试。",
      );
  }

  const base = explainFailure(failure, details);
  if (base.requestId === undefined && realRequestId !== undefined) {
    return { ...base, requestId: realRequestId };
  }
  return base;
}
