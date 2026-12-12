import {
  isOntologyToolMutability,
  type OntologyObjectType,
  type OntologyToolMutability,
} from "@nexus/ontology";
import { randomUUID } from "node:crypto";
import { APPROVAL_CREATED, EVALUATION_RECORDED } from "./events.ts";
import { RULE_ID_CRITICAL_MCP_GUARD } from "./seed.ts";
import type { CyberneticsContext } from "./shared.ts";

/**
 * 全站唯一 MCP 高危工具护栏同步裁决引擎（2026-12-12 T-0137，设计 §5.3）：
 * 严守休谟法则：仅由控制芯核读取规则配置、核验有效批准单、幂等创建待确认单并写审计流；
 * 高频非命中级别（如默认 read_only / reversible_write）零写库毫秒放行。
 */

export const DEFAULT_MCP_TOOL_GRANT_TTL_SECONDS = 3_600;
export const MIN_MCP_TOOL_GRANT_TTL_SECONDS = 60;
export const MAX_MCP_TOOL_GRANT_TTL_SECONDS = 86_400;

export interface ToolGuardrailInput {
  readonly projectId: string;
  readonly tokenId: string;
  readonly tokenPrefix: string;
  readonly serverId: string;
  readonly serverSlug: string;
  readonly sourceScope: "global" | "project";
  readonly toolName: string;
  readonly rawToolName: string;
  readonly mutability: OntologyToolMutability;
  readonly targetObjectTypes: readonly OntologyObjectType[];
  readonly traceId?: string | undefined;
}

export type ToolGuardrailDecision =
  | {
      readonly verdict: "allow";
      readonly ruleId?: string | undefined;
      readonly approvalId?: string | undefined;
    }
  | {
      readonly verdict: "deny";
      readonly ruleId: string;
      readonly reason: string;
    }
  | {
      readonly verdict: "require_approval";
      readonly approvalId: string;
      readonly ruleId: string;
      readonly reason: string;
    };

export interface ParsedGuardrailRuleConfig {
  readonly targetMutabilities: readonly OntologyToolMutability[];
  readonly mode: "require_approval" | "deny" | "allow";
  readonly grantTtlSeconds: number;
}

export function parseGuardrailRuleConfig(
  config: Record<string, unknown>,
  requireApproval: boolean,
): ParsedGuardrailRuleConfig {
  const rawTargets = config.targetMutabilities;
  const targetMutabilities: OntologyToolMutability[] = Array.isArray(rawTargets)
    ? [
        ...new Set(
          rawTargets.filter((v): v is OntologyToolMutability => isOntologyToolMutability(v)),
        ),
      ]
    : ["critical_write"];

  const rawMode = config.mode;
  let mode: "require_approval" | "deny" | "allow";
  if (rawMode === "deny") {
    mode = "deny";
  } else if (rawMode === "allow") {
    mode = "allow";
  } else if (!requireApproval) {
    mode = "deny";
  } else {
    mode = "require_approval";
  }

  const rawTtl = config.grantTtlSeconds;
  const grantTtlSeconds =
    typeof rawTtl === "number" &&
    Number.isInteger(rawTtl) &&
    rawTtl >= MIN_MCP_TOOL_GRANT_TTL_SECONDS &&
    rawTtl <= MAX_MCP_TOOL_GRANT_TTL_SECONDS
      ? rawTtl
      : DEFAULT_MCP_TOOL_GRANT_TTL_SECONDS;

  return { targetMutabilities, mode, grantTtlSeconds };
}

function isApprovedGrantStillActive(
  appliedResult: Record<string, unknown> | null,
  nowMs: number,
): boolean {
  const rawExpires = appliedResult?.expiresAt;
  if (typeof rawExpires !== "string" || rawExpires === "") return true;
  const parsedMs = Date.parse(rawExpires);
  if (!Number.isFinite(parsedMs)) return true;
  return parsedMs >= nowMs;
}

export async function evaluateToolGuardrail(
  ctx: CyberneticsContext,
  input: ToolGuardrailInput,
): Promise<ToolGuardrailDecision> {
  const { db, repo, approvalsRepo, guardrailRepo, eventLog } = ctx.deps;
  const rule = await repo.findRuleById(db, RULE_ID_CRITICAL_MCP_GUARD);
  if (rule === undefined || !rule.enabled) {
    return { verdict: "allow", ...(rule === undefined ? {} : { ruleId: rule.id }) };
  }

  const cfg = parseGuardrailRuleConfig(rule.config ?? {}, rule.requireApproval);
  if (!cfg.targetMutabilities.includes(input.mutability) || cfg.mode === "allow") {
    return { verdict: "allow", ruleId: rule.id };
  }

  const caseKey = `mcp-gateway:${input.projectId}`;
  const fingerprint = `mcp-guardrail:${input.projectId}:${input.toolName}`;
  const now = ctx.now();
  const nowIso = now.toISOString();

  if (cfg.mode === "deny") {
    const reason = `控制芯核护栏已硬阻断高危关键写工具调用（${input.mutability}）。`;
    const detail = `${reason}工具 ${input.toolName}（服务 ${input.serverSlug}，令牌 ${input.tokenPrefix}）`;
    await db.transaction(async (tx) => {
      const ev = await repo.insertEvaluation(tx, {
        eventId: null,
        caseKey,
        projectId: input.projectId,
        hostNode: input.serverSlug,
        ruleId: rule.id,
        ruleVersion: rule.version,
        causalHop: 1,
        fingerprint,
        verdict: "guardrail_denied",
        detail,
        taskId: null,
        approvalId: null,
        createdAt: now,
      });
      await ctx.emit(
        tx,
        EVALUATION_RECORDED,
        {
          evaluationId: ev.id,
          caseKey,
          projectId: input.projectId,
          hostNode: input.serverSlug,
          ruleId: rule.id,
          ruleVersion: rule.version,
          causalHop: 1,
          fingerprint,
          verdict: "guardrail_denied",
          detail,
          taskId: null,
          approvalId: null,
        },
        { subject: input.projectId, traceId: input.traceId, occurredAt: nowIso },
      );
    });
    eventLog.notify();
    return { verdict: "deny", ruleId: rule.id, reason };
  }

  const validSince = new Date(now.getTime() - cfg.grantTtlSeconds * 1000);
  const approved = await guardrailRepo.findValidApprovedMcpToolGrant(
    db,
    input.projectId,
    input.toolName,
    validSince,
  );
  if (approved !== undefined && isApprovedGrantStillActive(approved.appliedResult, now.getTime())) {
    const detail = `命中控制芯核有效批准单 ${approved.id}，放行高危 MCP 工具调用：${input.toolName}`;
    await db.transaction(async (tx) => {
      const ev = await repo.insertEvaluation(tx, {
        eventId: null,
        caseKey,
        projectId: input.projectId,
        hostNode: input.serverSlug,
        ruleId: rule.id,
        ruleVersion: rule.version,
        causalHop: 1,
        fingerprint,
        verdict: "guardrail_allowed",
        detail,
        taskId: null,
        approvalId: approved.id,
        createdAt: now,
      });
      await ctx.emit(
        tx,
        EVALUATION_RECORDED,
        {
          evaluationId: ev.id,
          caseKey,
          projectId: input.projectId,
          hostNode: input.serverSlug,
          ruleId: rule.id,
          ruleVersion: rule.version,
          causalHop: 1,
          fingerprint,
          verdict: "guardrail_allowed",
          detail,
          taskId: null,
          approvalId: approved.id,
        },
        { subject: input.projectId, traceId: input.traceId, occurredAt: nowIso },
      );
    });
    eventLog.notify();
    return { verdict: "allow", ruleId: rule.id, approvalId: approved.id };
  }

  const pendingResult = await db.transaction(async (tx) => {
    const existing = await guardrailRepo.findInFlightMcpToolApproval(
      tx,
      input.projectId,
      input.toolName,
    );
    if (existing !== undefined) {
      return { approvalId: existing.id, created: false };
    }

    const title = `高危 MCP 工具调用放行确认：${input.toolName}`;
    const summary = `令牌 ${input.tokenPrefix} 请求调用 ${input.mutability} 工具 ${input.toolName}（服务 ${input.serverSlug}），批准后同一工程作用域有效 ${String(cfg.grantTtlSeconds)} 秒`;
    const inserted = await approvalsRepo.insertApprovalIfNoConflict(tx, {
      id: randomUUID(),
      caseKey,
      ruleId: rule.id,
      ruleVersion: rule.version,
      actionKind: "allow_critical_mcp_tool",
      targetNode: input.serverSlug,
      capability: input.toolName,
      projectId: input.projectId,
      title,
      summary,
      payload: {
        projectId: input.projectId,
        serverId: input.serverId,
        serverSlug: input.serverSlug,
        toolName: input.toolName,
        rawToolName: input.rawToolName,
        mutability: input.mutability,
        targetObjectTypes: [...input.targetObjectTypes],
        tokenPrefix: input.tokenPrefix,
        grantTtlSeconds: cfg.grantTtlSeconds,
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

    if (inserted === undefined) {
      const raced = await guardrailRepo.findInFlightMcpToolApproval(
        tx,
        input.projectId,
        input.toolName,
      );
      if (raced === undefined) {
        throw new Error("并发创建高危 MCP 工具确认单冲突后未能读回在途记录");
      }
      return { approvalId: raced.id, created: false };
    }

    const detail = `高危 MCP 工具 ${input.toolName}（${input.mutability}）未持有效批准，已建待确认单 ${inserted.id}`;
    const ev = await repo.insertEvaluation(tx, {
      eventId: null,
      caseKey,
      projectId: input.projectId,
      hostNode: input.serverSlug,
      ruleId: rule.id,
      ruleVersion: rule.version,
      causalHop: 1,
      fingerprint,
      verdict: "approval_created",
      detail,
      taskId: null,
      approvalId: inserted.id,
      createdAt: now,
    });

    await ctx.emit(
      tx,
      APPROVAL_CREATED,
      {
        approvalId: inserted.id,
        caseKey,
        ruleId: rule.id,
        ruleVersion: rule.version,
        actionKind: "allow_critical_mcp_tool",
        targetNode: input.serverSlug,
        capability: input.toolName,
        projectId: input.projectId,
        title,
        summary,
        actorId: null,
      },
      { subject: inserted.id, traceId: input.traceId, occurredAt: nowIso },
    );

    await ctx.emit(
      tx,
      EVALUATION_RECORDED,
      {
        evaluationId: ev.id,
        caseKey,
        projectId: input.projectId,
        hostNode: input.serverSlug,
        ruleId: rule.id,
        ruleVersion: rule.version,
        causalHop: 1,
        fingerprint,
        verdict: "approval_created",
        detail,
        taskId: null,
        approvalId: inserted.id,
      },
      { subject: input.projectId, traceId: input.traceId, occurredAt: nowIso },
    );

    return { approvalId: inserted.id, created: true };
  });

  if (pendingResult.created) {
    eventLog.notify();
  }
  return {
    verdict: "require_approval",
    approvalId: pendingResult.approvalId,
    ruleId: rule.id,
    reason: `高危关键写 MCP 工具调用需系统管理员在控制芯核批准（单号 ${pendingResult.approvalId}）。`,
  };
}
