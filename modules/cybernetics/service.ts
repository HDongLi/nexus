import { approvePendingApproval, rejectPendingApproval } from "./approvals.ts";
import { createCyberneticsConsumer } from "./consumer.ts";
import {
  evaluateToolGuardrail,
  type ToolGuardrailDecision,
  type ToolGuardrailInput,
} from "./guardrail.ts";
import { createManualRouteProposal } from "./proposals.ts";
import type {
  ApprovalDecisionInput,
  CreateCyberneticsRouteProposalInput,
  CyberneticsApprovalView,
  CyberneticsEvaluationView,
  CyberneticsRuleVersionView,
  CyberneticsRuleView,
  ListCyberneticsApprovalsQuery,
  ListCyberneticsEvaluationsQuery,
  UpdateCyberneticsRuleInput,
} from "./schemas.ts";
import { seedRulesAtBoot, updateRuleWithVersion } from "./seed.ts";
import {
  createCyberneticsContext,
  toCyberneticsApprovalView,
  toCyberneticsEvaluationView,
  toCyberneticsRuleVersionView,
  toCyberneticsRuleView,
  type CyberneticsCaller,
  type CyberneticsDeps,
} from "./shared.ts";

/**
 * 去官僚化控制芯核薄门面服务（铁律 8：service.ts ≤ 300 行；2026-12-10 T-0121，设计 3B §4）。
 */

export interface CyberneticsService {
  start(): Promise<void>;
  syncNow(): Promise<void>;
  catchUp(): Promise<void>;
  whenIdle(): Promise<void>;
  shutdown(): Promise<void>;

  listRules(): Promise<{ rules: CyberneticsRuleView[]; activeCooldownCount: number }>;
  getRuleVersions(
    ruleId: string,
  ): Promise<{ ruleId: string; versions: CyberneticsRuleVersionView[] } | undefined>;
  updateRule(
    caller: CyberneticsCaller,
    ruleId: string,
    input: UpdateCyberneticsRuleInput,
    traceId?: string | undefined,
  ): Promise<CyberneticsRuleView | undefined>;

  listEvaluations(query: ListCyberneticsEvaluationsQuery): Promise<CyberneticsEvaluationView[]>;

  listApprovals(
    query: ListCyberneticsApprovalsQuery,
  ): Promise<{ approvals: CyberneticsApprovalView[]; pendingCount: number }>;
  createRouteProposal(
    caller: CyberneticsCaller,
    input: CreateCyberneticsRouteProposalInput,
    traceId?: string | undefined,
  ): Promise<CyberneticsApprovalView>;
  approveApproval(
    caller: CyberneticsCaller,
    approvalId: string,
    input?: ApprovalDecisionInput | undefined,
    traceId?: string | undefined,
  ): Promise<CyberneticsApprovalView | undefined>;
  rejectApproval(
    caller: CyberneticsCaller,
    approvalId: string,
    input?: ApprovalDecisionInput | undefined,
    traceId?: string | undefined,
  ): Promise<CyberneticsApprovalView | undefined>;

  evaluateToolGuardrail(input: ToolGuardrailInput): Promise<ToolGuardrailDecision>;
}

export function createCyberneticsService(input: CyberneticsDeps): CyberneticsService {
  const ctx = createCyberneticsContext(input);
  const consumer = createCyberneticsConsumer(ctx);
  const { db, repo, approvalsRepo } = ctx.deps;

  return {
    async start() {
      await seedRulesAtBoot(ctx);
      consumer.start();
      await consumer.catchUp();
    },

    async syncNow() {
      await consumer.catchUp();
    },

    async catchUp() {
      await consumer.catchUp();
    },

    async whenIdle() {
      await consumer.whenIdle();
    },

    async shutdown() {
      await consumer.shutdown();
    },

    async listRules() {
      await consumer.catchUp();
      const [rows, activeCooldownCount] = await Promise.all([
        repo.listRules(db),
        repo.countActiveCooldowns(db, ctx.now()),
      ]);
      return {
        rules: rows.map(toCyberneticsRuleView),
        activeCooldownCount,
      };
    },

    async getRuleVersions(ruleId) {
      const rule = await repo.findRuleById(db, ruleId);
      if (rule === undefined) return undefined;
      const versions = await repo.listRuleVersions(db, ruleId);
      return {
        ruleId,
        versions: versions.map(toCyberneticsRuleVersionView),
      };
    },

    updateRule: (caller, ruleId, patch, traceId) =>
      updateRuleWithVersion(ctx, caller, ruleId, patch, traceId),

    async listEvaluations(query) {
      await consumer.catchUp();
      const rows = await repo.listEvaluations(db, {
        verdict: query.verdict,
        ruleId: query.ruleId,
        caseKey: query.caseKey,
        limit: query.limit ?? 50,
      });
      return rows.map(toCyberneticsEvaluationView);
    },

    async listApprovals(query) {
      await consumer.catchUp();
      const [rows, pendingCount] = await Promise.all([
        approvalsRepo.listApprovals(db, {
          status: query.status,
          limit: query.limit ?? 50,
        }),
        approvalsRepo.countInFlightApprovals(db),
      ]);
      return {
        approvals: rows.map(toCyberneticsApprovalView),
        pendingCount,
      };
    },

    createRouteProposal: (caller, proposal, traceId) =>
      createManualRouteProposal(ctx, caller, proposal, traceId),

    approveApproval: (caller, approvalId, body, traceId) =>
      approvePendingApproval(ctx, caller, approvalId, body, traceId),

    rejectApproval: (caller, approvalId, body, traceId) =>
      rejectPendingApproval(ctx, caller, approvalId, body, traceId),

    evaluateToolGuardrail: (guardrailInput) => evaluateToolGuardrail(ctx, guardrailInput),
  };
}
