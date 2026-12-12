import type { paths } from "@nexus/api-client";
import type { StatusTone } from "@nexus/ui-kit";
import { formatLocalTime } from "./time.ts";

export * from "./stalker-demo.ts";

/**
 * 「待我接球」（Stalker 8×8 言行步矩阵雷达与吸收马尔可夫实证预测）纯逻辑与契约派生类型（2026-12-11 T-0122）。
 * 术语严格遵循 IEEE Std 1849 (XES) / OMG CMMN 裁决：顶层在途实例称「事项」，演化序列称「轨迹」，矩阵步进称「言行步」。
 */

type MyBallOk = NonNullable<
  paths["/api/v1/stalker/my-ball"]["get"]["responses"][200]
>["content"]["application/json"];
type ItemDetailOk = NonNullable<
  paths["/api/v1/stalker/items/{itemId}"]["get"]["responses"][200]
>["content"]["application/json"];
type MetricsOk = NonNullable<
  paths["/api/v1/stalker/metrics"]["get"]["responses"][200]
>["content"]["application/json"];

export type StalkerItem = MyBallOk["items"][number];
export type StalkerMyBallCounts = MyBallOk["counts"];
export type StalkerStep = ItemDetailOk["steps"][number];
export type StalkerMarkovMetrics = MetricsOk["metrics"];
export type StalkerMatrixState = StalkerItem["matrixState"];
export type StalkerStatus = StalkerItem["status"];
export type StalkerDirection = StalkerStep["direction"];
export type StalkerViewTab = "my-ball" | "overdue" | "items";

export const STALKER_POLL_MS = 60_000;

export const STALKER_TRANSIENT_STATES = [
  "opinion",
  "query",
  "request",
  "directive",
  "pledge",
  "report",
] as const;
export type StalkerTransientState = (typeof STALKER_TRANSIENT_STATES)[number];

/** 八态基权威中文定名（前 7 项言语行为 + 第 8 项时钟超期违约边界态）。 */
export const STALKER_STATE_LABELS: Readonly<Record<StalkerMatrixState, string>> = {
  opinion: "意见",
  query: "提问",
  request: "请示",
  directive: "指令",
  pledge: "承诺",
  report: "汇报",
  declare: "宣告",
  expired: "超期违约",
};

export function stalkerStateLabel(state: StalkerMatrixState): string {
  return STALKER_STATE_LABELS[state];
}

/** 八态基对应的 StatusBadge 四色调（严格只用 ok / warn / fail / neutral）。 */
export function stalkerStateTone(
  item: Pick<StalkerItem, "matrixState" | "status" | "resolution">,
): StatusTone {
  if (item.matrixState === "pledge") return "ok";
  if (item.matrixState === "query" || item.matrixState === "request") return "warn";
  if (item.matrixState === "expired") return "fail";
  if (item.matrixState === "declare") return item.resolution === "rejected" ? "neutral" : "ok";
  return item.status === "blocked" ? "warn" : "neutral";
}

const STATUS_BADGES: Readonly<Record<StalkerStatus, { tone: StatusTone; label: string }>> = {
  working: { tone: "ok", label: "履约中" },
  blocked: { tone: "warn", label: "受阻待应答" },
  expired: { tone: "fail", label: "超期违约" },
  completed: { tone: "ok", label: "已办结封存" },
  rejected: { tone: "neutral", label: "已驳回封存" },
  open: { tone: "neutral", label: "在途待接" },
};

export function stalkerStatusBadgeOf(status: StalkerStatus): { tone: StatusTone; label: string } {
  return STATUS_BADGES[status];
}

const DIRECTION_LABELS: Readonly<Record<StalkerDirection, string>> = {
  up: "向上级（↑）",
  peer: "平级协同（↔）",
  down: "权威向下（↓）",
  clock: "系统时钟裁决",
};

export function stalkerDirectionLabel(direction: StalkerDirection): string {
  return DIRECTION_LABELS[direction];
}

const SOURCE_LABELS: Readonly<Record<string, string>> = {
  feedback: "用户意见",
  queue_task: "队列任务",
  sandbox: "隔离沙盒",
  kuma_outage: "生产探针告警",
  subitem: "并发派生子单",
};

export function stalkerSourceLabel(sourceKind: string): string {
  return SOURCE_LABELS[sourceKind] ?? sourceKind;
}

export function formatExpectedNext(expectedNext: readonly StalkerMatrixState[]): string {
  if (expectedNext.length === 0) return "已封存（无后续言行步）";
  return expectedNext.map((s) => STALKER_STATE_LABELS[s]).join(" / ");
}

function formatMinutesSpan(totalMinutes: number): string {
  const clamped = Math.max(1, Math.round(totalMinutes));
  if (clamped < 60) return `${String(clamped)} 分钟`;
  const hours = Math.floor(clamped / 60);
  const mins = clamped % 60;
  return mins === 0 ? `${String(hours)} 小时` : `${String(hours)} 小时 ${String(mins)} 分钟`;
}

export interface DeadlineSummary {
  primary: string;
  duration: string | null;
  isBreached: boolean;
}

/** 格式化死线时间戳（统一走 formatLocalTime）及剩余或违约时长。 */
export function formatDeadlineSummary(
  item: Pick<StalkerItem, "deadlineAt" | "breachedAt" | "isTerminal">,
  nowMs: number = Date.now(),
): DeadlineSummary {
  if (item.breachedAt !== null) {
    const breachedMs = Date.parse(item.breachedAt);
    const diffMins = Number.isFinite(breachedMs) ? (nowMs - breachedMs) / 60_000 : 1;
    return {
      primary: `违约时间 ${formatLocalTime(item.breachedAt)}`,
      duration: item.isTerminal ? "曾触发超期违约" : `已违约 ${formatMinutesSpan(diffMins)}`,
      isBreached: true,
    };
  }
  if (item.deadlineAt === null) {
    return {
      primary: item.isTerminal ? "已结案清零死线" : "未设死线",
      duration: null,
      isBreached: false,
    };
  }
  const deadlineMs = Date.parse(item.deadlineAt);
  const formatted = formatLocalTime(item.deadlineAt);
  if (!Number.isFinite(deadlineMs) || item.isTerminal) {
    return { primary: `截止 ${formatted}`, duration: null, isBreached: false };
  }
  const deltaMins = (deadlineMs - nowMs) / 60_000;
  if (deltaMins <= 0) {
    return {
      primary: `截止 ${formatted}`,
      duration: `已逾死线 ${formatMinutesSpan(-deltaMins)}`,
      isBreached: true,
    };
  }
  return {
    primary: `截止 ${formatted}`,
    duration: `剩余 ${formatMinutesSpan(deltaMins)}`,
    isBreached: false,
  };
}

export type StalkerDeepLink =
  | { kind: "dev-sandbox"; label: string; projectId: string; sandboxId: string }
  | { kind: "dev-session"; label: string; projectId: string; sessionId: string }
  | { kind: "dev-project"; label: string; projectId: string }
  | { kind: "feedback"; label: string; to: "/feedback" | "/my-feedback" };

/** 解析事项直达业务现场的深链（/dev 沙盒工位或会话，以及 /feedback 意见分拣）。 */
export function resolveStalkerDeepLinks(
  item: Pick<StalkerItem, "projectId" | "sandboxId" | "sessionId" | "feedbackItemId">,
  isSystemAdmin: boolean,
): StalkerDeepLink[] {
  const links: StalkerDeepLink[] = [];
  if (item.projectId !== null) {
    if (item.sandboxId !== null) {
      links.push({
        kind: "dev-sandbox",
        label: "前往沙盒工位",
        projectId: item.projectId,
        sandboxId: item.sandboxId,
      });
    } else if (item.sessionId !== null) {
      links.push({
        kind: "dev-session",
        label: "前往工作台会话",
        projectId: item.projectId,
        sessionId: item.sessionId,
      });
    } else {
      links.push({ kind: "dev-project", label: "前往工程工作台", projectId: item.projectId });
    }
  }
  if (item.feedbackItemId !== null) {
    links.push({
      kind: "feedback",
      label: isSystemAdmin ? "前往意见分拣" : "查看我的意见",
      to: isSystemAdmin ? "/feedback" : "/my-feedback",
    });
  }
  return links;
}

/** 侧栏「待我接球」徽标：myBall 与 overdue 互斥相加，合计为 0 时不渲染。 */
export function stalkerNavBadgeOf(
  counts: StalkerMyBallCounts,
): { tone: StatusTone; label: string; title: string } | null {
  const total = counts.myBall + counts.overdue;
  if (total <= 0) return null;
  if (counts.overdue > 0) {
    return {
      tone: "fail",
      label: String(total),
      title: `待我接球 ${String(counts.myBall)} 项，超期违约 ${String(counts.overdue)} 项`,
    };
  }
  return { tone: "warn", label: String(total), title: `待我接球 ${String(counts.myBall)} 项` };
}

export interface MarkovStateCard {
  state: StalkerTransientState;
  label: string;
  expectedSteps: string;
  declareRate: string;
  expiredRate: string;
  observedSamples: number;
}

export type MarkovSummaryView =
  | { computable: false; sampleSize: number; hint: string }
  | { computable: true; sampleSize: number; cards: readonly MarkovStateCard[] };

export function summarizeMarkovMetrics(metrics: StalkerMarkovMetrics): MarkovSummaryView {
  if (
    !metrics.computable ||
    metrics.expectedStepsByState === null ||
    metrics.absorptionByState === null
  ) {
    const hint =
      metrics.reason === "singular_matrix"
        ? `当前已记录 ${String(metrics.sampleSize)} 步在途轨迹，尚未观测到闭合宣告或违约吸收样本，吸收马尔可夫基线继续积累中。`
        : "历史言行步轨迹样本积累中，待产生跨态转移与结案样本后自动生成期望剩余步数与按期办结率。";
    return { computable: false, sampleSize: metrics.sampleSize, hint };
  }
  const expected = metrics.expectedStepsByState;
  const absorption = metrics.absorptionByState;
  const cards: MarkovStateCard[] = STALKER_TRANSIENT_STATES.map((state) => {
    const abs = absorption[state];
    return {
      state,
      label: STALKER_STATE_LABELS[state],
      expectedSteps: `${expected[state].toFixed(1)} 步`,
      declareRate: `${(abs.declareProbability * 100).toFixed(1)}%`,
      expiredRate: `${(abs.expiredProbability * 100).toFixed(1)}%`,
      observedSamples: abs.observedSamples,
    };
  });
  return { computable: true, sampleSize: metrics.sampleSize, cards };
}
