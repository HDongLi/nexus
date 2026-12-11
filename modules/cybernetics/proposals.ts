import { randomUUID } from "node:crypto";
import { CyberneticsError, cyberneticsErrorCodes } from "./codes.ts";
import { APPROVAL_CREATED } from "./events.ts";
import type { CyberneticsRuleRow } from "./schema.ts";
import type {
  CreateCyberneticsRouteProposalInput,
  CyberneticsApprovalView,
  CyberneticsRouteParams,
} from "./schemas.ts";
import { RULE_ID_GATEWAY_ROUTE_SWITCH } from "./seed.ts";
import {
  ZERO_PROJECT_ID,
  toCyberneticsApprovalView,
  type CyberneticsCaller,
  type CyberneticsContext,
  type GatewayNodeSnapshot,
} from "./shared.ts";

/**
 * 控制芯核 AI 网关备选路由候选挑选与主动拟定建单用例（2026-12-10 T-0121，设计 3B §4.3）。
 */

export interface FallbackRouteCandidate {
  capability: string;
  providerId: string | null;
  providerSlug: string | null;
  model: string;
  params: CyberneticsRouteParams;
  summary: string;
}

export function selectFallbackGatewayCandidate(
  rule: CyberneticsRuleRow,
  targetNode: string,
  snapshot: GatewayNodeSnapshot | undefined,
): FallbackRouteCandidate | undefined {
  const cfg = rule.config ?? {};
  if (Array.isArray(cfg.fallbackRoutes)) {
    for (const item of cfg.fallbackRoutes) {
      if (item === null || typeof item !== "object") continue;
      const entry = item as Record<string, unknown>;
      const matchNode =
        entry.targetNode === undefined ||
        entry.targetNode === "*" ||
        entry.targetNode === targetNode;
      if (
        matchNode &&
        typeof entry.capability === "string" &&
        entry.capability.length > 0 &&
        typeof entry.model === "string" &&
        entry.model.length > 0
      ) {
        return {
          capability: entry.capability,
          providerId: typeof entry.providerId === "string" ? entry.providerId : null,
          providerSlug: typeof entry.providerSlug === "string" ? entry.providerSlug : null,
          model: entry.model,
          params: {},
          summary: `按规则预设回退策略建议将节点 ${targetNode} 能力 ${entry.capability} 切换至备选模型 ${entry.model}`,
        };
      }
    }
  }

  if (snapshot === undefined || snapshot.providers.length === 0) return undefined;
  const preferred = snapshot.defaultCapability || "text";
  const capability =
    snapshot.routes.find((r) => r.capability === preferred)?.capability ??
    snapshot.routes[0]?.capability ??
    preferred;
  const current = snapshot.routes.find((r) => r.capability === capability);

  // 优先挑不同供应商下的可用模型
  for (const provider of snapshot.providers) {
    if (provider.id !== current?.providerId && provider.models.length > 0) {
      const model = provider.models[0]!;
      return {
        capability,
        providerId: provider.id,
        providerSlug: provider.slug,
        model,
        params: current?.params ?? {},
        summary: `节点 ${targetNode} AI 网关健康恶化（${snapshot.overallHealth}），建议将能力 ${capability} 从 ${current?.model ?? "未配置"} 切换至备选供应商 ${provider.slug} 模型 ${model}`,
      };
    }
  }

  // 次选同供应商或其他供应商下的不同模型
  for (const provider of snapshot.providers) {
    for (const model of provider.models) {
      if (model !== current?.model) {
        return {
          capability,
          providerId: provider.id,
          providerSlug: provider.slug,
          model,
          params: current?.params ?? {},
          summary: `节点 ${targetNode} AI 网关健康恶化（${snapshot.overallHealth}），建议将能力 ${capability} 切换至备选模型 ${provider.slug}/${model}`,
        };
      }
    }
  }
  return undefined;
}

export function sanitizeCyberneticsTextForWrite(
  ctx: CyberneticsContext,
  raw: string,
  fieldLabel: string,
): string {
  const checked = ctx.deps.inspect(raw.trim(), "in", ZERO_PROJECT_ID);
  if (checked.verdict === "blocked") {
    throw new CyberneticsError(
      422,
      cyberneticsErrorCodes.textBlocked,
      `安检拦截了${fieldLabel}：包含禁止写入的高危凭据内容`,
      { hits: checked.hits },
    );
  }
  return checked.text;
}

export async function createManualRouteProposal(
  ctx: CyberneticsContext,
  caller: CyberneticsCaller,
  input: CreateCyberneticsRouteProposalInput,
  traceId: string | undefined,
): Promise<CyberneticsApprovalView> {
  const { db, repo, approvalsRepo, eventLog } = ctx.deps;
  const targetNode = input.targetNode.trim();
  const capability = input.capability.trim().toLowerCase();
  const model = input.model.trim();
  const safeSummary = sanitizeCyberneticsTextForWrite(ctx, input.summary, "路由切换说明");
  const safeNote =
    input.note !== undefined
      ? sanitizeCyberneticsTextForWrite(ctx, input.note, "路由备注").slice(0, 120)
      : `控制芯核路由切换（${targetNode}/${capability}）`.slice(0, 120);

  const existingInFlight = await approvalsRepo.findInFlightGatewayApproval(
    db,
    targetNode,
    capability,
  );
  if (existingInFlight !== undefined) {
    throw new CyberneticsError(
      409,
      cyberneticsErrorCodes.approvalInFlight,
      `节点 ${targetNode} 的能力 ${capability} 已存在在途待确认单，请先完成批准或驳回`,
      { existingApprovalId: existingInFlight.id },
    );
  }

  const rule = await repo.findRuleById(db, RULE_ID_GATEWAY_ROUTE_SWITCH);
  const ruleId = rule?.id ?? RULE_ID_GATEWAY_ROUTE_SWITCH;
  const ruleVersion = rule?.version ?? 1;
  const caseKey = `gateway:${targetNode}`;
  const title = `模型路由切换待确认：${targetNode} / ${capability} → ${model}`;
  const now = ctx.now();
  const nowIso = now.toISOString();

  const created = await db.transaction(async (tx) => {
    const row = await approvalsRepo.insertApprovalIfNoConflict(tx, {
      id: randomUUID(),
      caseKey,
      ruleId,
      ruleVersion,
      actionKind: "upsert_ai_gateway_route",
      targetNode,
      capability,
      projectId: null,
      title,
      summary: safeSummary,
      payload: {
        targetNode,
        capability,
        providerId: input.providerId,
        providerSlug: input.providerSlug?.trim() ?? null,
        model,
        params: input.params ?? {},
        note: safeNote,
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
    if (row === undefined) return undefined;

    await ctx.emit(
      tx,
      APPROVAL_CREATED,
      {
        approvalId: row.id,
        caseKey: row.caseKey,
        ruleId: row.ruleId,
        ruleVersion: row.ruleVersion,
        actionKind: "upsert_ai_gateway_route",
        targetNode: row.targetNode,
        capability: row.capability,
        projectId: null,
        title: row.title,
        summary: row.summary,
        actorId: caller.id,
      },
      { subject: row.id, traceId, occurredAt: nowIso },
    );
    return row;
  });

  if (created === undefined) {
    throw new CyberneticsError(
      409,
      cyberneticsErrorCodes.approvalInFlight,
      `节点 ${targetNode} 的能力 ${capability} 已存在在途待确认单，请先完成批准或驳回`,
    );
  }

  eventLog.notify();
  return toCyberneticsApprovalView(created);
}
