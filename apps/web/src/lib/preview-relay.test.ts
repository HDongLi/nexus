import type { ApiFailure } from "@nexus/api-client";
import { describe, expect, it } from "vitest";
import { NETWORK_FAILURE } from "./failure.ts";
import {
  DEFAULT_BRANCH_TARGET,
  PREVIEW_LOG_DEFAULT_BYTES,
  PREVIEW_STEADY_POLL_MS,
  PREVIEW_TRANSITION_POLL_MS,
  buildPreviewStartBody,
  describePreviewTarget,
  explainPreviewFailure,
  isPreviewTransitioning,
  isSameRunningTarget,
  previewActionState,
  previewOutcomePollInterval,
  previewPhaseLabel,
  previewPollInterval,
  previewRelayKeys,
  previewStatusInfo,
  previewStopReasonLabel,
  previewTargetHint,
  previewTargetOptions,
  previewVersionFeedbackText,
  previewableSandboxes,
  resolveSelectedTarget,
  targetValueOf,
  type PreviewInstance,
  type PreviewPhase,
  type PreviewStatus,
  type PreviewStopReason,
} from "./preview-relay.ts";
import type { Sandbox } from "./sessions.ts";

const PROJECT_ID = "11111111-1111-4000-8000-000000000001";
const SB_ACTIVE = "22222222-2222-4000-8000-000000000001";
const SB_DIRTY = "22222222-2222-4000-8000-000000000002";
const SB_MERGED = "22222222-2222-4000-8000-000000000003";
const SB_DISCARDED = "22222222-2222-4000-8000-000000000004";

const makePreview = (overrides: Partial<PreviewInstance> = {}): PreviewInstance => ({
  projectId: PROJECT_ID,
  slug: "demo-app",
  status: "stopped",
  phase: "idle",
  targetKind: "branch",
  sandboxId: null,
  targetRef: "main",
  runningCommit: "",
  latestCommit: "",
  stale: false,
  entryPath: "",
  startedById: null,
  startedAt: null,
  stoppedAt: null,
  lastActiveAt: null,
  idleExpiresAt: null,
  failureReason: "",
  stopReason: "",
  updatedAt: null,
  ...overrides,
});

const makeSandbox = (id: string, task: string, state: Sandbox["state"]): Sandbox => ({
  id,
  projectId: PROJECT_ID,
  task,
  branch: `sandbox/${task}`,
  sessionId: "33333333-3333-4000-8000-000000000001",
  state,
  ahead: 1,
  behind: 0,
  dirty: state === "dirty",
  baseCommit: "0123456789abcdef0123456789abcdef01234567",
  mergeCommit: null,
  createdById: null,
  createdAt: "2026-12-07T00:00:00.000Z",
  mergedAt: state === "merged" ? "2026-12-07T01:00:00.000Z" : null,
  lastConflictAt: null,
});

const makeFailure = (code: string, overrides: Partial<ApiFailure> = {}): ApiFailure => ({
  status: 409,
  code,
  message: "",
  requestId: "req-preview-1",
  ...overrides,
});

describe("查询键与轮询节奏（PR-20）", () => {
  it("查询键与常量符合约定", () => {
    expect(PREVIEW_TRANSITION_POLL_MS).toBe(2_000);
    expect(PREVIEW_STEADY_POLL_MS).toBe(15_000);
    expect(PREVIEW_LOG_DEFAULT_BYTES).toBe(8_192);
    expect(previewRelayKeys.all()).toEqual(["preview-relay"]);
    expect(previewRelayKeys.list()).toEqual(["preview-relay", "list"]);
    expect(previewRelayKeys.detail(PROJECT_ID)).toEqual(["preview-relay", "detail", PROJECT_ID]);
    expect(previewRelayKeys.log(PROJECT_ID)).toEqual(["preview-relay", "log", PROJECT_ID]);
  });

  it("starting/stopping 使用 2 秒轮询，稳态与失败/空数据使用 15 秒轮询", () => {
    for (const status of ["starting", "stopping"] as const) {
      expect(isPreviewTransitioning(status)).toBe(true);
      expect(previewPollInterval({ status })).toBe(2_000);
      expect(
        previewOutcomePollInterval({ ok: true, data: { preview: makePreview({ status }) } }),
      ).toBe(2_000);
    }
    for (const status of ["running", "stopped", "failed"] as const) {
      expect(isPreviewTransitioning(status)).toBe(false);
      expect(previewPollInterval({ status })).toBe(15_000);
      expect(
        previewOutcomePollInterval({ ok: true, data: { preview: makePreview({ status }) } }),
      ).toBe(15_000);
    }
    expect(previewPollInterval(undefined)).toBe(15_000);
    expect(previewOutcomePollInterval(undefined)).toBe(15_000);
    expect(
      previewOutcomePollInterval({
        ok: false,
        failure: makeFailure("internal_error", { status: 500 }),
        details: {},
      }),
    ).toBe(15_000);
  });
});

describe("状态、阶段与停止原因中文映射", () => {
  it("覆盖全部五种预览状态、六种阶段与七种停止原因", () => {
    const statusCases: readonly [PreviewStatus, string, string][] = [
      ["running", "ok", "运行中"],
      ["starting", "warn", "启动中"],
      ["stopping", "warn", "停止中"],
      ["failed", "fail", "启动失败"],
      ["stopped", "neutral", "已停止"],
    ];
    for (const [status, tone, label] of statusCases) {
      expect(previewStatusInfo(status)).toEqual({ tone, label });
    }

    const phaseCases: readonly [PreviewPhase, string][] = [
      ["idle", "空闲"],
      ["extracting", "抽取快照"],
      ["building", "构建中"],
      ["booting", "等待就绪"],
      ["healthy", "健康就绪"],
      ["stopping", "正在停止"],
    ];
    for (const [phase, label] of phaseCases) {
      expect(previewPhaseLabel(phase)).toBe(label);
    }

    const reasonCases: readonly [PreviewStopReason, string][] = [
      ["", ""],
      ["manual", "手动停止"],
      ["idle_timeout", "空闲超时回收"],
      ["restart", "更新重启"],
      ["platform_restart", "平台重启重置"],
      ["process_exit", "进程异常退出"],
      ["project_deleted", "工程已删除"],
    ];
    for (const [reason, label] of reasonCases) {
      expect(previewStopReasonLabel(reason)).toBe(label);
    }
  });
});

describe("目标选择、请求体组装与可读说明", () => {
  const sandboxes: readonly Sandbox[] = [
    makeSandbox(SB_ACTIVE, "fix-nav", "ready"),
    makeSandbox(SB_DIRTY, "wip-theme", "dirty"),
    makeSandbox(SB_MERGED, "done-feat", "merged"),
    makeSandbox(SB_DISCARDED, "old-try", "discarded"),
  ];

  it("仅保留未合入且未废弃的活跃沙盒供选择，首项固定默认分支", () => {
    expect(previewableSandboxes(sandboxes).map((box) => box.id)).toEqual([SB_ACTIVE, SB_DIRTY]);
    const options = previewTargetOptions(sandboxes);
    expect(options).toEqual([
      { value: DEFAULT_BRANCH_TARGET, label: "默认分支（main）" },
      { value: SB_ACTIVE, label: "沙盒：fix-nav（sandbox/fix-nav）" },
      { value: SB_DIRTY, label: "沙盒：wip-theme（sandbox/wip-theme）" },
    ]);
    expect(resolveSelectedTarget(SB_ACTIVE, options)).toBe(SB_ACTIVE);
    expect(resolveSelectedTarget(SB_MERGED, options)).toBe(DEFAULT_BRANCH_TARGET);
  });

  it("目标值与严格请求体互相对应，默认分支省略 sandboxId", () => {
    expect(targetValueOf(makePreview())).toBe(DEFAULT_BRANCH_TARGET);
    expect(targetValueOf(makePreview({ targetKind: "sandbox", sandboxId: SB_ACTIVE }))).toBe(
      SB_ACTIVE,
    );
    expect(buildPreviewStartBody(DEFAULT_BRANCH_TARGET)).toEqual({});
    expect(buildPreviewStartBody("")).toEqual({});
    expect(buildPreviewStartBody(SB_ACTIVE)).toEqual({ sandboxId: SB_ACTIVE });
  });

  it("判断运行中目标是否一致并格式化目标说明", () => {
    const running = makePreview({ status: "running", entryPath: "/preview/demo-app/" });
    expect(isSameRunningTarget(running, DEFAULT_BRANCH_TARGET)).toBe(true);
    expect(isSameRunningTarget(running, SB_ACTIVE)).toBe(false);
    expect(isSameRunningTarget(makePreview({ status: "stopped" }), DEFAULT_BRANCH_TARGET)).toBe(
      false,
    );
    expect(describePreviewTarget(running, sandboxes)).toBe("默认分支（main）");
    expect(
      describePreviewTarget(
        makePreview({ targetKind: "sandbox", sandboxId: SB_ACTIVE, targetRef: "sandbox/fix-nav" }),
        sandboxes,
      ),
    ).toBe("沙盒 fix-nav（sandbox/fix-nav）");
    expect(
      describePreviewTarget(
        makePreview({
          targetKind: "sandbox",
          sandboxId: "99999999-9999-4000-8000-999999999999",
          targetRef: "sandbox/ghost",
        }),
        sandboxes,
      ),
    ).toBe("沙盒（sandbox/ghost）");
  });
});

describe("操作按钮可用性矩阵（PR-20）", () => {
  it("不同状态与在途态下精确控制启停、打开预览、核对版本、更新重启与目标切换", () => {
    const cases: readonly [
      PreviewInstance | null,
      boolean,
      readonly [boolean, boolean, boolean, boolean, boolean, boolean],
    ][] = [
      [null, false, [false, false, false, false, false, false]],
      [makePreview({ status: "stopped" }), false, [true, false, true, false, false, true]],
      [makePreview({ status: "starting" }), false, [false, false, false, false, true, false]],
      [
        makePreview({ status: "running", entryPath: "/preview/demo-app/" }),
        false,
        [false, true, true, true, true, true],
      ],
      [
        makePreview({ status: "running", entryPath: "" }),
        false,
        [false, false, true, true, true, true],
      ],
      [makePreview({ status: "stopping" }), false, [false, false, false, false, false, false]],
      [makePreview({ status: "failed" }), false, [true, false, true, true, false, true]],
      [
        makePreview({ status: "running", entryPath: "/preview/demo-app/" }),
        true,
        [false, true, false, false, false, false],
      ],
    ];
    for (const [
      preview,
      mutating,
      [canStart, canOpen, canVersionCheck, canRestart, canStop, canChangeTarget],
    ] of cases) {
      expect(previewActionState(preview, mutating)).toEqual({
        canStart,
        canOpen,
        canVersionCheck,
        canRestart,
        canStop,
        canChangeTarget,
      });
    }
  });
});

describe("10 个 preview_relay_* 错误码与通用失败翻译（PR-20）", () => {
  const cases: readonly [string, number, string, string][] = [
    ["preview_relay_in_flight", 409, "预览正在切换状态", "启动或停止迁移中"],
    ["preview_relay_capacity_reached", 409, "预览并发已达上限", "上限"],
    ["preview_relay_sandbox_closed", 409, "所选沙盒已收场", "合入或废弃"],
    ["preview_relay_declaration_missing", 422, "缺少预览声明", "nexus.preview.json"],
    ["preview_relay_declaration_invalid", 422, "预览声明不合法", "格式有误"],
    ["preview_relay_payload_too_large", 413, "预览请求体过大", "超过平台限制"],
    ["preview_relay_upstream_failed", 502, "预览应用连接失败", "查看预览日志"],
    ["preview_relay_not_running", 503, "预览尚未运行", "未处于运行状态"],
    ["preview_relay_port_exhausted", 503, "预览端口暂时耗尽", "端口池"],
    ["preview_relay_upstream_timeout", 504, "预览应用响应超时", "响应超时"],
  ];

  it("全部 10 个专属错误码翻译为可读中文并保留 requestId", () => {
    for (const [code, status, title, detailFragment] of cases) {
      const explained = explainPreviewFailure(
        makeFailure(code, { status, requestId: `req-${code}` }),
      );
      expect(explained.title).toBe(title);
      expect(explained.detail).toContain(detailFragment);
      expect(explained.requestId).toBe(`req-${code}`);
    }
  });

  it("preview_relay_in_flight 优先转述服务端具体消息，非专属码委托 explainFailure", () => {
    const switched = explainPreviewFailure(
      makeFailure("preview_relay_in_flight", {
        message: "该工程已有预览在运行且目标或提交已变更，请先停止或调用更新重启",
        requestId: "req-switch-target",
      }),
    );
    expect(switched.title).toBe("预览正在切换状态");
    expect(switched.detail).toContain("目标或提交已变更");
    expect(switched.requestId).toBe("req-switch-target");

    const notFound = explainPreviewFailure(
      makeFailure("not_found", { status: 404, requestId: "req-404" }),
    );
    expect(notFound.title).toBe("找不到");
    expect(notFound.requestId).toBe("req-404");

    const offline = explainPreviewFailure(NETWORK_FAILURE);
    expect(offline.title).toBe("连不上服务器");
    expect(offline.requestId).toBeUndefined();
  });

  it("目标提示与版本核对反馈文案随状态切换", () => {
    expect(previewTargetHint(true, 2)).toContain("更新重启");
    expect(previewTargetHint(false, 0)).toContain("无在役沙盒");
    expect(previewTargetHint(false, 1)).toContain("只读快照");
    expect(
      previewVersionFeedbackText({
        targetRef: "main",
        runningCommit: "1111111122222222",
        latestCommit: "aaaaaaaa11111111",
        stale: true,
        checkedAt: "2026-12-07T08:00:00.000Z",
      }),
    ).toContain("aaaaaaaa");
    expect(
      previewVersionFeedbackText({
        targetRef: "main",
        runningCommit: "aaaaaaaa11111111",
        latestCommit: "aaaaaaaa11111111",
        stale: false,
        checkedAt: "2026-12-07T08:00:00.000Z",
      }),
    ).toContain("一致（aaaaaaaa）");
    expect(
      previewVersionFeedbackText({
        targetRef: "main",
        runningCommit: "",
        latestCommit: "bbbbbbbb22222222",
        stale: false,
        checkedAt: "2026-12-07T08:00:00.000Z",
      }),
    ).toContain("目标最新提交为 bbbbbbbb");
  });
});
