import type { Executor, Tx } from "@nexus/db";
import { EVALUATION_RECORDED } from "./events.ts";
import type { CyberneticsEvaluationRow, CyberneticsRuleRow } from "./schema.ts";
import type { CyberneticsEvaluationVerdict } from "./schemas.ts";
import type { CyberneticsContext } from "./shared.ts";

/**
 * 控制芯核三道防循环硬熔断判定器与评估留痕助手（2026-12-10 T-0121，设计 3B §4.1）：
 * 按序执行：① 同指纹冷却窗（breaker_cooldown）→ ② 因果跳数上限 hop <= 3（breaker_hop_limit）→
 * ③ 同卷/同对象在途互斥（breaker_in_flight，经 queue.taskFactsOf 与待确认单状态核验，零改 modules/queue）。
 */

export const HARD_MAX_CAUSAL_HOPS = 3;
const IN_FLIGHT_QUEUE_STATUSES = new Set(["queued", "running", "waiting"]);

export type BreakerCheckDecision =
  | { allowed: true; hop: number }
  | {
      allowed: false;
      verdict: "skipped_disabled" | "breaker_cooldown" | "breaker_hop_limit" | "breaker_in_flight";
      hop: number;
      detail: string;
    };

export async function evaluateRuleBreakers(
  ctx: CyberneticsContext,
  ex: Executor,
  input: {
    rule: CyberneticsRuleRow;
    fingerprint: string;
    parentHop: number;
    now: Date;
    checkInFlight: () => Promise<{ blocked: true; detail: string } | { blocked: false }>;
  },
): Promise<BreakerCheckDecision> {
  const safeParentHop =
    Number.isInteger(input.parentHop) && input.parentHop >= 0 ? input.parentHop : 0;
  const hop = safeParentHop + 1;

  if (!input.rule.enabled) {
    return {
      allowed: false,
      verdict: "skipped_disabled",
      hop,
      detail: `规则 ${input.rule.id} 当前已停用，跳过自动响应`,
    };
  }

  // 第一道：同指纹冷却窗
  const cooldown = await ctx.deps.repo.findCooldown(ex, input.fingerprint);
  if (cooldown !== undefined && cooldown.expiresAt.getTime() > input.now.getTime()) {
    return {
      allowed: false,
      verdict: "breaker_cooldown",
      hop,
      detail: `命中第一道冷却窗熔断：指纹 ${input.fingerprint} 处于冷却期内（至 ${cooldown.expiresAt.toISOString()}）`,
    };
  }

  // 第二道：因果跳数硬上限（hop <= min(3, rule.maxHops)）
  const maxHops = Math.min(HARD_MAX_CAUSAL_HOPS, input.rule.maxHops);
  if (hop > maxHops) {
    return {
      allowed: false,
      verdict: "breaker_hop_limit",
      hop,
      detail: `命中第二道因果跳数上限熔断：当前第 ${String(hop)} 跳超过硬上限 ${String(maxHops)}`,
    };
  }

  // 第三道：同卷 / 同对象在途互斥
  const inFlight = await input.checkInFlight();
  if (inFlight.blocked) {
    return {
      allowed: false,
      verdict: "breaker_in_flight",
      hop,
      detail: inFlight.detail,
    };
  }

  return { allowed: true, hop };
}

export async function checkProjectDiagnosisInFlight(
  ctx: CyberneticsContext,
  ex: Executor,
  projectId: string,
  caseKey: string,
): Promise<{ blocked: true; detail: string } | { blocked: false }> {
  const latestTaskId = await ctx.deps.repo.findLatestAutoExecutedTaskByProject(ex, projectId);
  if (latestTaskId !== undefined) {
    const facts = await ctx.deps.queue.taskFactsOf(latestTaskId);
    if (facts !== undefined && IN_FLIGHT_QUEUE_STATUSES.has(facts.status)) {
      return {
        blocked: true,
        detail: `命中第三道在途互斥熔断：工程已有控制芯核排障任务 ${latestTaskId} 处于 ${facts.status} 状态`,
      };
    }
  }
  const pendingApproval = await ctx.deps.approvalsRepo.findInFlightCaseApproval(ex, caseKey);
  if (pendingApproval !== undefined) {
    return {
      blocked: true,
      detail: `命中第三道在途互斥熔断：同案卷已有未结待确认单 ${pendingApproval.id}`,
    };
  }
  return { blocked: false };
}

export async function checkGatewayRouteInFlight(
  ctx: CyberneticsContext,
  ex: Executor,
  targetNode: string,
  capability: string,
): Promise<{ blocked: true; detail: string } | { blocked: false }> {
  const existing = await ctx.deps.approvalsRepo.findInFlightGatewayApproval(
    ex,
    targetNode,
    capability,
  );
  if (existing !== undefined) {
    return {
      blocked: true,
      detail: `命中第三道在途互斥熔断：节点 ${targetNode} 能力 ${capability} 已有在途确认单 ${existing.id}`,
    };
  }
  return { blocked: false };
}

export async function armCooldownInTx(
  ctx: CyberneticsContext,
  tx: Tx,
  rule: CyberneticsRuleRow,
  fingerprint: string,
  now: Date,
): Promise<void> {
  if (rule.cooldownSeconds <= 0) return;
  await ctx.deps.repo.upsertCooldown(tx, {
    fingerprint,
    ruleId: rule.id,
    lastTriggeredAt: now,
    expiresAt: new Date(now.getTime() + rule.cooldownSeconds * 1000),
  });
}

export async function recordEvaluationInTx(
  ctx: CyberneticsContext,
  tx: Tx,
  input: {
    eventId: number | null;
    caseKey: string;
    projectId: string | null;
    hostNode: string | null;
    rule: CyberneticsRuleRow;
    causalHop: number;
    fingerprint: string;
    verdict: CyberneticsEvaluationVerdict;
    detail: string;
    taskId?: string | null | undefined;
    approvalId?: string | null | undefined;
    traceId?: string | undefined;
    now: Date;
  },
): Promise<CyberneticsEvaluationRow> {
  const row = await ctx.deps.repo.insertEvaluation(tx, {
    eventId: input.eventId,
    caseKey: input.caseKey,
    projectId: input.projectId,
    hostNode: input.hostNode,
    ruleId: input.rule.id,
    ruleVersion: input.rule.version,
    causalHop: input.causalHop,
    fingerprint: input.fingerprint,
    verdict: input.verdict,
    detail: input.detail,
    taskId: input.taskId ?? null,
    approvalId: input.approvalId ?? null,
    createdAt: input.now,
  });

  await ctx.emit(
    tx,
    EVALUATION_RECORDED,
    {
      evaluationId: row.id,
      caseKey: row.caseKey,
      projectId: row.projectId,
      hostNode: row.hostNode,
      ruleId: row.ruleId,
      ruleVersion: row.ruleVersion,
      causalHop: row.causalHop,
      fingerprint: row.fingerprint,
      verdict: input.verdict,
      detail: row.detail,
      taskId: row.taskId,
      approvalId: row.approvalId,
    },
    {
      subject: row.caseKey,
      traceId: input.traceId,
      occurredAt: input.now.toISOString(),
    },
  );
  return row;
}
