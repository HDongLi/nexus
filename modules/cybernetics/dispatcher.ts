import type { EventRecord } from "@nexus/event-log";
import { randomUUID } from "node:crypto";
import {
  armCooldownInTx,
  checkProjectDiagnosisInFlight,
  evaluateRuleBreakers,
  recordEvaluationInTx,
} from "./breakers.ts";
import { handleGatewayHealthDegraded } from "./dispatcher-gateway.ts";
import { APPROVAL_CREATED } from "./events.ts";
import type { CyberneticsRuleRow } from "./schema.ts";
import { CYBERNETICS_CONSUMER_NAME, type CyberneticsContext } from "./shared.ts";

/**
 * 控制芯核事件响应分派器（2026-12-10 T-0121，设计 3B §4.1..§4.3）：
 * 1. kuma.host.down → 仅记 alert_only 告警系统管理员，绝不派发任何工程代码沙盒；
 * 2. kuma.service.down → 过三道硬熔断后零前置审批调 queue.enqueueInternal（或按规则 requireApproval 建确认单）；
 * 3. face-bridge.gateway.health-changed / ai-gateway.health.changed → 委托 dispatcher-gateway.ts 建路由切换确认单。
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

export function buildKumaServiceDiagnosisPrompt(input: {
  title: string;
  summary: string;
  hostNode: string | null;
  projectSlug: string | null;
  caseKey: string;
  promptSuffix?: string | undefined;
}): string {
  const lines = [
    "[控制芯核生产服务掉线自动排障]",
    `案卷关联键：${input.caseKey}`,
    `故障节点：${input.hostNode ?? "unknown"}${input.projectSlug ? ` · 工程短名：${input.projectSlug}` : ""}`,
    `监控告警：${input.title}`,
    ...(input.summary.trim() !== "" ? [`详情摘要：${input.summary.trim()}`] : []),
    "",
    "排障与安全保活规程（必须严格遵守）：",
    "1. 在当前隔离沙盒分支定位导致该生产服务连续探测无响应的根因，并在沙盒分支提交候选修复 commit（严禁合入主线或直接发布生产环境）。",
    '2. 完成后向 /api/v1/receipts 提交 status="blocked" 且携带结构化 asks（不少于 2 个候选项：预览确认合入并发布 / 继续调整修复方案 / 判定误报并废弃沙盒）的 6 键回执，使队列任务停在 waiting 保活当前沙盒，交由工程管理员在 /dev 预览核验、两步确认合入并执行七步发布。',
  ];
  if (input.promptSuffix !== undefined && input.promptSuffix.trim() !== "") {
    lines.push("", input.promptSuffix.trim());
  }
  return lines.join("\n");
}

async function handleKumaHostDown(
  ctx: CyberneticsContext,
  event: EventRecord,
  rules: readonly CyberneticsRuleRow[],
): Promise<boolean> {
  const { db, repo } = ctx.deps;
  const p = asObj(event.payload);
  const hostNode = strOf(p, "hostNode") ?? null;
  const caseKey =
    strOf(p, "caseKey") ?? strOf(p, "correlationKey") ?? `kuma:host:${hostNode ?? "unknown"}`;
  const parentHop = intOf(p, "causalHop");
  const fingerprint = `kuma-host-down:${hostNode ?? caseKey}`;
  const now = ctx.now();

  let emitted = false;
  await db.transaction(async (tx) => {
    for (const rule of rules) {
      const decision = await evaluateRuleBreakers(ctx, tx, {
        rule,
        fingerprint,
        parentHop,
        now,
        checkInFlight: async () => ({ blocked: false }),
      });
      if (!decision.allowed) {
        await recordEvaluationInTx(ctx, tx, {
          eventId: event.id,
          caseKey,
          projectId: null,
          hostNode,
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
      await armCooldownInTx(ctx, tx, rule, fingerprint, now);
      await recordEvaluationInTx(ctx, tx, {
        eventId: event.id,
        caseKey,
        projectId: null,
        hostNode,
        rule,
        causalHop: decision.hop,
        fingerprint,
        verdict: "alert_only",
        detail:
          "生产服务器整机或跨机监控通道离线，仅归入文献案卷并告警系统管理员，绝不派发工程代码沙盒。",
        traceId: event.traceId ?? undefined,
        now,
      });
      emitted = true;
    }
    await repo.upsertCursor(tx, CYBERNETICS_CONSUMER_NAME, event.id, now);
  });
  return emitted;
}

async function handleKumaServiceDown(
  ctx: CyberneticsContext,
  event: EventRecord,
  rules: readonly CyberneticsRuleRow[],
): Promise<boolean> {
  const { db, repo, approvalsRepo, queue, resolveProjectIdBySlug } = ctx.deps;
  const p = asObj(event.payload);
  const hostNode = strOf(p, "hostNode") ?? null;
  const projectSlug = strOf(p, "projectSlug") ?? null;
  const explicitProjectId = strOf(p, "projectId") ?? null;
  const projectId =
    explicitProjectId ??
    (projectSlug ? ((await resolveProjectIdBySlug(projectSlug)) ?? null) : null);
  const caseKey =
    strOf(p, "caseKey") ??
    strOf(p, "correlationKey") ??
    `kuma:service:${hostNode ?? "unknown"}:${projectSlug ?? "unknown"}`;
  const parentHop = intOf(p, "causalHop");
  const title = strOf(p, "title") ?? "生产服务连续探测掉线";
  const summary = strOf(p, "summary") ?? "";
  const fingerprint = `kuma-svc-down:${projectId ?? projectSlug ?? caseKey}`;
  const now = ctx.now();

  if (projectId === null) {
    let emitted = false;
    await db.transaction(async (tx) => {
      for (const rule of rules) {
        await recordEvaluationInTx(ctx, tx, {
          eventId: event.id,
          caseKey,
          projectId: null,
          hostNode,
          rule,
          causalHop: parentHop + 1,
          fingerprint,
          verdict: "alert_only",
          detail: "单服务掉线未关联已登记研发工程，仅归卷告警，不派发代码沙盒。",
          traceId: event.traceId ?? undefined,
          now,
        });
        emitted = true;
      }
      await repo.upsertCursor(tx, CYBERNETICS_CONSUMER_NAME, event.id, now);
    });
    return emitted;
  }

  let emitted = false;
  for (const rule of rules) {
    const decision = await evaluateRuleBreakers(ctx, db, {
      rule,
      fingerprint,
      parentHop,
      now,
      checkInFlight: () => checkProjectDiagnosisInFlight(ctx, db, projectId, caseKey),
    });

    if (!decision.allowed) {
      await db.transaction(async (tx) => {
        await recordEvaluationInTx(ctx, tx, {
          eventId: event.id,
          caseKey,
          projectId,
          hostNode,
          rule,
          causalHop: decision.hop,
          fingerprint,
          verdict: decision.verdict,
          detail: decision.detail,
          traceId: event.traceId ?? undefined,
          now,
        });
      });
      emitted = true;
      continue;
    }

    const promptSuffix =
      typeof rule.config?.promptSuffix === "string" ? rule.config.promptSuffix : undefined;
    const promptText = buildKumaServiceDiagnosisPrompt({
      title,
      summary,
      hostNode,
      projectSlug,
      caseKey,
      promptSuffix,
    });
    const dedupeKey = `cyber-kuma:${projectId}`.slice(0, 120);

    if (rule.requireApproval) {
      await db.transaction(async (tx) => {
        const approval = await approvalsRepo.insertApproval(tx, {
          id: randomUUID(),
          caseKey,
          ruleId: rule.id,
          ruleVersion: rule.version,
          actionKind: "enqueue_project_diagnosis",
          targetNode: hostNode ?? "dev",
          capability: null,
          projectId,
          title: `待确认排障派单：${title}`,
          summary: `规则 ${rule.id} 已开启人工前置确认，批准后将入队唤醒隔离沙盒排障`,
          payload: { projectId, text: promptText, dedupeKey },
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
        await armCooldownInTx(ctx, tx, rule, fingerprint, now);
        await recordEvaluationInTx(ctx, tx, {
          eventId: event.id,
          caseKey,
          projectId,
          hostNode,
          rule,
          causalHop: decision.hop,
          fingerprint,
          verdict: "approval_created",
          detail: `已按规则配置生成排障待确认单 ${approval.id}`,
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
            actionKind: "enqueue_project_diagnosis",
            targetNode: approval.targetNode,
            capability: null,
            projectId,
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
      });
      emitted = true;
      continue;
    }

    // 严守铁律 7：跨模块入队在独立事务外调用，零共享事务、零 PGlite 嵌套事务死锁
    const enq = await queue.enqueueInternal({
      projectId,
      text: promptText,
      priority: "high",
      source: "cybernetics",
      dedupeKey,
      traceId: event.traceId ?? undefined,
    });

    await db.transaction(async (tx) => {
      if (enq.kind === "created") {
        await armCooldownInTx(ctx, tx, rule, fingerprint, now);
        await recordEvaluationInTx(ctx, tx, {
          eventId: event.id,
          caseKey,
          projectId,
          hostNode,
          rule,
          causalHop: decision.hop,
          fingerprint,
          verdict: "auto_executed",
          detail: `单服务掉线已零审批自动入队唤醒隔离沙盒排障（任务 ${enq.taskId}，要求交 blocked+asks 回执保活沙盒）`,
          taskId: enq.taskId,
          traceId: event.traceId ?? undefined,
          now,
        });
      } else if (enq.kind === "existing") {
        await recordEvaluationInTx(ctx, tx, {
          eventId: event.id,
          caseKey,
          projectId,
          hostNode,
          rule,
          causalHop: decision.hop,
          fingerprint,
          verdict: "breaker_in_flight",
          detail: `命中队列在途唯一键互斥：工程已有排障任务 ${enq.taskId} 在途`,
          taskId: enq.taskId,
          traceId: event.traceId ?? undefined,
          now,
        });
      } else {
        await recordEvaluationInTx(ctx, tx, {
          eventId: event.id,
          caseKey,
          projectId,
          hostNode,
          rule,
          causalHop: decision.hop,
          fingerprint,
          verdict: "alert_only",
          detail: `排障任务入队被拒（${enq.reason}），退化为归卷告警`,
          traceId: event.traceId ?? undefined,
          now,
        });
      }
    });
    emitted = true;
  }

  await repo.upsertCursor(db, CYBERNETICS_CONSUMER_NAME, event.id, now);
  return emitted;
}

export async function dispatchCyberneticsEvent(
  ctx: CyberneticsContext,
  event: EventRecord,
): Promise<boolean> {
  const { db, repo } = ctx.deps;
  if (event.source === "cybernetics") {
    await repo.upsertCursor(db, CYBERNETICS_CONSUMER_NAME, event.id, ctx.now());
    return false;
  }

  if (event.type === "literature.telemetry.ingested") {
    const p = asObj(event.payload);
    const kind = strOf(p, "kind");
    if (kind === "kuma.host.down") {
      const rules = await repo.findRulesByTrigger(db, "kuma.host.down");
      if (rules.length > 0) return handleKumaHostDown(ctx, event, rules);
    } else if (kind === "kuma.service.down") {
      const rules = await repo.findRulesByTrigger(db, "kuma.service.down");
      if (rules.length > 0) return handleKumaServiceDown(ctx, event, rules);
    }
    await repo.upsertCursor(db, CYBERNETICS_CONSUMER_NAME, event.id, ctx.now());
    return false;
  }

  if (event.type === "face-bridge.gateway.health-changed") {
    const nodeId = strOf(asObj(event.payload), "nodeId");
    if (nodeId !== undefined) {
      return handleGatewayHealthDegraded(ctx, event, nodeId);
    }
  }

  if (event.type === "ai-gateway.health.changed") {
    return handleGatewayHealthDegraded(ctx, event, "local");
  }

  await repo.upsertCursor(db, CYBERNETICS_CONSUMER_NAME, event.id, ctx.now());
  return false;
}
