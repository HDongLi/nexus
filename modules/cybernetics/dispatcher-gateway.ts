import type { EventRecord } from "@nexus/event-log";
import { randomUUID } from "node:crypto";
import {
  armCooldownInTx,
  checkGatewayRouteInFlight,
  evaluateRuleBreakers,
  recordEvaluationInTx,
} from "./breakers.ts";
import { APPROVAL_CREATED } from "./events.ts";
import { selectFallbackGatewayCandidate } from "./proposals.ts";
import { CYBERNETICS_CONSUMER_NAME, type CyberneticsContext } from "./shared.ts";

/**
 * 控制芯核 AI 网关健康降级事件自动响应（生成路由切换待确认单）（2026-12-10 T-0121，设计 3B §4.3）。
 */

function asObj(val: unknown): Record<string, unknown> {
  return val !== null && typeof val === "object" ? (val as Record<string, unknown>) : {};
}

function strOf(obj: Record<string, unknown>, key: string): string | undefined {
  const v = obj[key];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function intOf(obj: Record<string, unknown>, key: string): number {
  const v = obj[key];
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : 0;
}

export async function handleGatewayHealthDegraded(
  ctx: CyberneticsContext,
  event: EventRecord,
  targetNode: string,
): Promise<boolean> {
  const { db, repo, approvalsRepo, gateway } = ctx.deps;
  const p = asObj(event.payload);
  const toHealth = strOf(p, "to");
  const now = ctx.now();

  if (toHealth !== "degraded" && toHealth !== "down") {
    await repo.upsertCursor(db, CYBERNETICS_CONSUMER_NAME, event.id, now);
    return false;
  }

  const rules = await repo.findRulesByTrigger(db, "ai-gateway.degraded");
  if (rules.length === 0) {
    await repo.upsertCursor(db, CYBERNETICS_CONSUMER_NAME, event.id, now);
    return false;
  }

  const snapshot = await gateway.getNodeSnapshot(targetNode);
  const caseKey = `gateway:${targetNode}`;
  const parentHop = intOf(p, "causalHop");
  let emitted = false;

  await db.transaction(async (tx) => {
    for (const rule of rules) {
      const candidate = selectFallbackGatewayCandidate(rule, targetNode, snapshot);
      const capability = candidate?.capability ?? snapshot?.defaultCapability ?? "text";
      const fingerprint = `gw-degraded:${targetNode}:${capability}`;

      const decision = await evaluateRuleBreakers(ctx, tx, {
        rule,
        fingerprint,
        parentHop,
        now,
        checkInFlight: () => checkGatewayRouteInFlight(ctx, tx, targetNode, capability),
      });

      if (!decision.allowed) {
        await recordEvaluationInTx(ctx, tx, {
          eventId: event.id,
          caseKey,
          projectId: null,
          hostNode: targetNode,
          rule,
          causalHop: decision.hop,
          fingerprint,
          verdict: decision.verdict,
          detail: decision.detail,
          traceId: event.traceId ?? undefined,
          now,
        });
        emitted = true;
        continue;
      }

      if (candidate === undefined) {
        await recordEvaluationInTx(ctx, tx, {
          eventId: event.id,
          caseKey,
          projectId: null,
          hostNode: targetNode,
          rule,
          causalHop: decision.hop,
          fingerprint,
          verdict: "alert_only",
          detail: `节点 ${targetNode} AI 网关健康恶化（${toHealth}），但当前无可用备选供应商或备选模型，仅记告警`,
          traceId: event.traceId ?? undefined,
          now,
        });
        emitted = true;
        continue;
      }

      const approval = await approvalsRepo.insertApprovalIfNoConflict(tx, {
        id: randomUUID(),
        caseKey,
        ruleId: rule.id,
        ruleVersion: rule.version,
        actionKind: "upsert_ai_gateway_route",
        targetNode,
        capability: candidate.capability,
        projectId: null,
        title: `模型路由切换待确认：${targetNode} / ${candidate.capability} → ${candidate.model}`,
        summary: candidate.summary,
        payload: {
          targetNode,
          capability: candidate.capability,
          providerId: candidate.providerId,
          providerSlug: candidate.providerSlug,
          model: candidate.model,
          params: candidate.params,
          note: `控制芯核健康降级备选切换（${rule.id} v${String(rule.version)}）`.slice(0, 120),
        },
        status: "pending",
        actorId: null,
        decisionNote: null,
        failCount: 0,
        lastError: null,
        appliedResult: null,
        executingAt: null,
        decidedAt: null,
        createdAt: now,
        updatedAt: now,
      });
      if (approval === undefined) {
        await recordEvaluationInTx(ctx, tx, {
          eventId: event.id,
          caseKey,
          projectId: null,
          hostNode: targetNode,
          rule,
          causalHop: decision.hop,
          fingerprint,
          verdict: "breaker_in_flight",
          detail: `命中数据库在途唯一索引互斥：节点 ${targetNode} 能力 ${candidate.capability} 已有待确认单`,
          traceId: event.traceId ?? undefined,
          now,
        });
        emitted = true;
        continue;
      }

      await armCooldownInTx(ctx, tx, rule, fingerprint, now);
      await recordEvaluationInTx(ctx, tx, {
        eventId: event.id,
        caseKey,
        projectId: null,
        hostNode: targetNode,
        rule,
        causalHop: decision.hop,
        fingerprint,
        verdict: "approval_created",
        detail: candidate.summary,
        approvalId: approval.id,
        traceId: event.traceId ?? undefined,
        now,
      });
      await ctx.emit(
        tx,
        APPROVAL_CREATED,
        {
          approvalId: approval.id,
          caseKey,
          ruleId: rule.id,
          ruleVersion: rule.version,
          actionKind: "upsert_ai_gateway_route",
          targetNode,
          capability: candidate.capability,
          projectId: null,
          title: approval.title,
          summary: approval.summary,
          actorId: null,
        },
        {
          subject: approval.id,
          traceId: event.traceId ?? undefined,
          occurredAt: now.toISOString(),
        },
      );
      emitted = true;
    }
    await repo.upsertCursor(tx, CYBERNETICS_CONSUMER_NAME, event.id, now);
  });
  return emitted;
}
