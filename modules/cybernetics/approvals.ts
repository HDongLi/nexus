import { CyberneticsError, cyberneticsErrorCodes } from "./codes.ts";
import { APPROVAL_DECIDED, APPROVAL_FAILED, ROUTE_APPLIED } from "./events.ts";
import {
  DEFAULT_MCP_TOOL_GRANT_TTL_SECONDS,
  MAX_MCP_TOOL_GRANT_TTL_SECONDS,
  MIN_MCP_TOOL_GRANT_TTL_SECONDS,
} from "./guardrail.ts";
import { sanitizeCyberneticsTextForWrite } from "./proposals.ts";
import type {
  ApprovalDecisionInput,
  CyberneticsApprovalView,
  CyberneticsRouteParams,
} from "./schemas.ts";
import {
  ZERO_PROJECT_ID,
  toCyberneticsApprovalView,
  type CyberneticsCaller,
  type CyberneticsContext,
} from "./shared.ts";

/**
 * 控制芯核待确认单两阶段原子 CAS（pending → executing → approved / pending）与驳回执行器
 * （2026-12-10 T-0121，设计 3B §4.3）。
 */

function sanitizeOutboundError(ctx: CyberneticsContext, raw: string): string {
  const checked = ctx.deps.inspect(raw.trim(), "out", ZERO_PROJECT_ID);
  const safe =
    checked.verdict === "blocked" ? "远端返回内容含敏感信息已被安检脱敏拦截" : checked.text;
  return safe.slice(0, 300) || "跨面下发失败";
}

async function revertFailedExecution(
  ctx: CyberneticsContext,
  approvalId: string,
  actorId: string,
  safeReason: string,
  traceId: string | undefined,
): Promise<void> {
  const { db, approvalsRepo, eventLog } = ctx.deps;
  const now = ctx.now();
  const nowIso = now.toISOString();
  await db.transaction(async (tx) => {
    const reverted = await approvalsRepo.revertApprovalToPending(tx, approvalId, {
      lastError: safeReason,
      now,
    });
    if (reverted !== undefined) {
      await ctx.emit(
        tx,
        APPROVAL_FAILED,
        {
          approvalId: reverted.id,
          caseKey: reverted.caseKey,
          ruleId: reverted.ruleId,
          ruleVersion: reverted.ruleVersion,
          targetNode: reverted.targetNode,
          capability: reverted.capability,
          actorId,
          failCount: Math.max(1, reverted.failCount),
          reason: safeReason,
        },
        { subject: reverted.id, traceId, occurredAt: nowIso },
      );
    }
  });
  eventLog.notify();
}

export async function approvePendingApproval(
  ctx: CyberneticsContext,
  caller: CyberneticsCaller,
  approvalId: string,
  input: ApprovalDecisionInput | undefined,
  traceId: string | undefined,
): Promise<CyberneticsApprovalView | undefined> {
  const { db, approvalsRepo, gateway, queue, eventLog } = ctx.deps;
  const existing = await approvalsRepo.findApprovalById(db, approvalId);
  if (existing === undefined) return undefined;

  const decisionNote =
    input?.note !== undefined && input.note.trim() !== ""
      ? sanitizeCyberneticsTextForWrite(ctx, input.note, "审批备注")
      : null;

  // 阶段 1：原子抢占锁 pending → executing，杜绝并发双击或多管理员同点重复跨机下发
  const claimTime = ctx.now();
  const claimed = await approvalsRepo.claimApprovalForExecution(
    db,
    approvalId,
    caller.id,
    claimTime,
  );
  if (claimed === undefined) {
    throw new CyberneticsError(
      409,
      cyberneticsErrorCodes.approvalNotPending,
      "该确认单已不在待确认状态（正在执行或已裁决），不可重复批准",
    );
  }

  // 阶段 2：无数据库事务持有状态下执行跨面签名下发或本机调用（任何未预期异常必先退回 pending 防卡死在 executing）
  if (claimed.actionKind === "enqueue_project_diagnosis") {
    const projectId = claimed.projectId ?? (claimed.payload.projectId as string | undefined);
    const promptText = String(claimed.payload.text ?? claimed.summary);
    const dedupeKey =
      typeof claimed.payload.dedupeKey === "string" ? claimed.payload.dedupeKey : undefined;
    if (!projectId) {
      const safeReason = "缺少关联工程编号，无法派发排障任务";
      await revertFailedExecution(ctx, claimed.id, caller.id, safeReason, traceId);
      throw new CyberneticsError(422, cyberneticsErrorCodes.routeRejected, safeReason);
    }
    let enq: Awaited<ReturnType<typeof queue.enqueueInternal>>;
    try {
      enq = await queue.enqueueInternal({
        projectId,
        text: promptText,
        priority: "high",
        source: "cybernetics",
        dedupeKey,
        createdById: caller.id,
        traceId,
      });
    } catch (err: unknown) {
      const rawMsg = err instanceof Error ? err.message : "派发排障任务发生未预期异常";
      await revertFailedExecution(
        ctx,
        claimed.id,
        caller.id,
        sanitizeOutboundError(ctx, rawMsg),
        traceId,
      );
      throw err;
    }
    if (enq.kind === "blocked" || enq.kind === "invalid") {
      const safeReason = sanitizeOutboundError(ctx, enq.reason);
      await revertFailedExecution(ctx, claimed.id, caller.id, safeReason, traceId);
      throw new CyberneticsError(422, cyberneticsErrorCodes.routeRejected, safeReason);
    }
    const doneNow = ctx.now();
    const doneIso = doneNow.toISOString();
    const approvedDiag = await db.transaction(async (tx) => {
      const row = await approvalsRepo.markApprovalApproved(tx, claimed.id, {
        actorId: caller.id,
        decisionNote,
        appliedResult: { taskId: enq.taskId, deduplicated: enq.kind === "existing" },
        now: doneNow,
      });
      await ctx.emit(
        tx,
        APPROVAL_DECIDED,
        {
          approvalId: claimed.id,
          caseKey: claimed.caseKey,
          ruleId: claimed.ruleId,
          ruleVersion: claimed.ruleVersion,
          targetNode: claimed.targetNode,
          capability: claimed.capability,
          decision: "approved",
          actorId: caller.id,
        },
        { subject: claimed.id, traceId, occurredAt: doneIso },
      );
      return row;
    });
    eventLog.notify();
    return toCyberneticsApprovalView(approvedDiag ?? claimed);
  }

  if (claimed.actionKind === "allow_critical_mcp_tool") {
    const rawTtl = claimed.payload.grantTtlSeconds;
    const grantTtlSeconds =
      typeof rawTtl === "number" &&
      Number.isInteger(rawTtl) &&
      rawTtl >= MIN_MCP_TOOL_GRANT_TTL_SECONDS &&
      rawTtl <= MAX_MCP_TOOL_GRANT_TTL_SECONDS
        ? rawTtl
        : DEFAULT_MCP_TOOL_GRANT_TTL_SECONDS;
    const doneNow = ctx.now();
    const doneIso = doneNow.toISOString();
    const expiresAt = new Date(doneNow.getTime() + grantTtlSeconds * 1000).toISOString();
    const approvedTool = await db.transaction(async (tx) => {
      const row = await approvalsRepo.markApprovalApproved(tx, claimed.id, {
        actorId: caller.id,
        decisionNote,
        appliedResult: {
          kind: "mcp_tool_grant",
          projectId: claimed.projectId,
          serverSlug: claimed.targetNode,
          toolName: claimed.capability,
          grantTtlSeconds,
          expiresAt,
        },
        now: doneNow,
      });
      await ctx.emit(
        tx,
        APPROVAL_DECIDED,
        {
          approvalId: claimed.id,
          caseKey: claimed.caseKey,
          ruleId: claimed.ruleId,
          ruleVersion: claimed.ruleVersion,
          targetNode: claimed.targetNode,
          capability: claimed.capability,
          decision: "approved",
          actorId: caller.id,
        },
        { subject: claimed.id, traceId, occurredAt: doneIso },
      );
      return row;
    });
    eventLog.notify();
    return toCyberneticsApprovalView(approvedTool ?? claimed);
  }

  const p = claimed.payload;
  const capability = String(claimed.capability ?? p.capability ?? "text");
  const providerId = typeof p.providerId === "string" ? p.providerId : null;
  const providerSlug = typeof p.providerSlug === "string" ? p.providerSlug : null;
  const model = String(p.model ?? "");
  const params =
    p.params !== null && typeof p.params === "object"
      ? (p.params as CyberneticsRouteParams)
      : undefined;
  const routeNote = (
    decisionNote ??
    (typeof p.note === "string" && p.note !== ""
      ? p.note
      : `控制芯核批准切换 (${claimed.id.slice(0, 8)})`)
  ).slice(0, 120);

  let outcome: Awaited<ReturnType<typeof gateway.applyRoute>>;
  try {
    outcome = await gateway.applyRoute({
      approvalId: claimed.id,
      actorId: caller.id,
      targetNode: claimed.targetNode,
      capability,
      providerId,
      providerSlug,
      model,
      params,
      note: routeNote,
      traceId,
    });
  } catch (err: unknown) {
    const rawMsg = err instanceof Error ? err.message : "跨面路由下发发生未预期异常";
    await revertFailedExecution(
      ctx,
      claimed.id,
      caller.id,
      sanitizeOutboundError(ctx, rawMsg),
      traceId,
    );
    throw err;
  }

  // 阶段 3（失败分支）：安全退回 pending 并记脱敏 lastError，允许网络恢复后重试或人工驳回
  if (outcome.kind !== "ok") {
    const safeReason = sanitizeOutboundError(ctx, outcome.message);
    await revertFailedExecution(ctx, claimed.id, caller.id, safeReason, traceId);
    const code =
      outcome.kind === "rejected"
        ? cyberneticsErrorCodes.routeRejected
        : cyberneticsErrorCodes.dispatchFailed;
    throw new CyberneticsError(outcome.status, code, safeReason);
  }

  // 阶段 3（成功分支）：单事务落锤 approved + 发射 cybernetics.approval.decided (L3) & cybernetics.route.applied (L4)
  const doneNow = ctx.now();
  const doneIso = doneNow.toISOString();
  const approvedRow = await db.transaction(async (tx) => {
    const row = await approvalsRepo.markApprovalApproved(tx, claimed.id, {
      actorId: caller.id,
      decisionNote,
      appliedResult: { nodeId: outcome.nodeId, route: outcome.route },
      now: doneNow,
    });

    await ctx.emit(
      tx,
      APPROVAL_DECIDED,
      {
        approvalId: claimed.id,
        caseKey: claimed.caseKey,
        ruleId: claimed.ruleId,
        ruleVersion: claimed.ruleVersion,
        targetNode: claimed.targetNode,
        capability,
        decision: "approved",
        actorId: caller.id,
      },
      { subject: claimed.id, traceId, occurredAt: doneIso },
    );

    await ctx.emit(
      tx,
      ROUTE_APPLIED,
      {
        approvalId: claimed.id,
        caseKey: claimed.caseKey,
        ruleId: claimed.ruleId,
        ruleVersion: claimed.ruleVersion,
        targetNode: claimed.targetNode,
        capability,
        providerId: outcome.route.providerId,
        model: outcome.route.model,
        actorId: caller.id,
        title: `模型路由切换已生效：${claimed.targetNode} / ${capability} → ${outcome.route.model}`,
        summary: `系统管理员批准确认单后已在节点 ${outcome.nodeId} 生效核销`,
      },
      { subject: claimed.id, traceId, occurredAt: doneIso },
    );
    return row;
  });

  eventLog.notify();
  return toCyberneticsApprovalView(approvedRow ?? claimed);
}

export async function rejectPendingApproval(
  ctx: CyberneticsContext,
  caller: CyberneticsCaller,
  approvalId: string,
  input: ApprovalDecisionInput | undefined,
  traceId: string | undefined,
): Promise<CyberneticsApprovalView | undefined> {
  const { db, approvalsRepo, eventLog } = ctx.deps;
  const existing = await approvalsRepo.findApprovalById(db, approvalId);
  if (existing === undefined) return undefined;

  const decisionNote =
    input?.note !== undefined && input.note.trim() !== ""
      ? sanitizeCyberneticsTextForWrite(ctx, input.note, "驳回备注")
      : null;

  const now = ctx.now();
  const nowIso = now.toISOString();
  const rejected = await db.transaction(async (tx) => {
    const row = await approvalsRepo.rejectPendingApproval(tx, approvalId, {
      actorId: caller.id,
      decisionNote,
      now,
    });
    if (row === undefined) return undefined;
    await ctx.emit(
      tx,
      APPROVAL_DECIDED,
      {
        approvalId: row.id,
        caseKey: row.caseKey,
        ruleId: row.ruleId,
        ruleVersion: row.ruleVersion,
        targetNode: row.targetNode,
        capability: row.capability,
        decision: "rejected",
        actorId: caller.id,
      },
      { subject: row.id, traceId, occurredAt: nowIso },
    );
    return row;
  });

  if (rejected === undefined) {
    throw new CyberneticsError(
      409,
      cyberneticsErrorCodes.approvalNotPending,
      "该确认单已不在待确认状态，不可驳回",
    );
  }
  eventLog.notify();
  return toCyberneticsApprovalView(rejected);
}
