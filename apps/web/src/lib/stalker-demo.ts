import type { paths } from "@nexus/api-client";
import type { StatusTone } from "@nexus/ui-kit";

/**
 * Stalker Wave 7 DEMO 责任角色 / 执行阶段正交剥离、两类道义违约二分与父子派生子单纯辅助
 * （2026-12-12 T-0138，设计 §3 & §6.2；全部类型由 @nexus/api-client 派生）。
 */

type ItemView = NonNullable<
  paths["/api/v1/stalker/items/{itemId}"]["get"]["responses"][200]
>["content"]["application/json"]["item"];
type MetricsResponse = NonNullable<
  paths["/api/v1/stalker/metrics"]["get"]["responses"][200]
>["content"]["application/json"];

export type StalkerBallKind = ItemView["ballKind"];
export type StalkerExecutionStage = ItemView["executionStage"];
export type StalkerBreachKind = NonNullable<ItemView["breachKind"]>;
export type CreateStalkerSubitemBody = NonNullable<
  paths["/api/v1/stalker/items/{itemId}/subitems"]["post"]["requestBody"]
>["content"]["application/json"];
export type StalkerSubitemKind = CreateStalkerSubitemBody["kind"];

export interface StalkerBreachCounts {
  readonly unacceptedTimeoutCount: MetricsResponse["unacceptedTimeoutCount"];
  readonly pledgeBreachCount: MetricsResponse["pledgeBreachCount"];
}

const BALL_KIND_BADGES: Readonly<Record<StalkerBallKind, { tone: StatusTone; label: string }>> = {
  system_admin: { tone: "warn", label: "系统管理员" },
  project_admin: { tone: "warn", label: "工程管理员" },
  agent_role: { tone: "ok", label: "代理角色" },
  submitter: { tone: "neutral", label: "提单人" },
  none: { tone: "neutral", label: "球权归零" },
};

export function stalkerBallKindBadgeOf(kind: StalkerBallKind): {
  tone: StatusTone;
  label: string;
} {
  return BALL_KIND_BADGES[kind];
}

const EXECUTION_STAGE_BADGES: Readonly<
  Record<StalkerExecutionStage, { tone: StatusTone; label: string }>
> = {
  idle: { tone: "neutral", label: "空闲" },
  queued: { tone: "warn", label: "队列待派" },
  in_sandbox: { tone: "ok", label: "沙盒执行中" },
  awaiting_child: { tone: "warn", label: "挂起等子单" },
};

export function stalkerExecutionStageBadgeOf(stage: StalkerExecutionStage): {
  tone: StatusTone;
  label: string;
} {
  return EXECUTION_STAGE_BADGES[stage];
}

export function stalkerBreachKindBadgeOf(
  breachKind: StalkerBreachKind | null,
): { tone: StatusTone; label: string } | null {
  if (breachKind === "unaccepted_timeout") {
    return { tone: "fail", label: "未接单超时" };
  }
  if (breachKind === "pledge_breach") {
    return { tone: "fail", label: "承诺后违约" };
  }
  return null;
}

export const STALKER_SUBITEM_KIND_OPTIONS: ReadonlyArray<{
  value: StalkerSubitemKind;
  label: string;
}> = [
  { value: "request", label: "子请示（request · 向上求裁）" },
  { value: "query", label: "子提问（query · 澄清求证）" },
];
