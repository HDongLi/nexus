import { bind, fail, requireUser, type AnyRouteBinding, type AppEnv } from "@nexus/http-kit";
import type { Context } from "hono";
import { CyberneticsError, cyberneticsErrorCodes } from "./codes.ts";
import {
  approveCyberneticsApprovalRoute,
  createCyberneticsRouteProposalRoute,
  cyberneticsContract,
  getCyberneticsRuleVersionsRoute,
  listCyberneticsApprovalsRoute,
  listCyberneticsEvaluationsRoute,
  listCyberneticsRulesRoute,
  rejectCyberneticsApprovalRoute,
  updateCyberneticsRuleRoute,
} from "./routes.ts";
import { createCyberneticsService, type CyberneticsService } from "./service.ts";
import type { CyberneticsDeps } from "./shared.ts";

/**
 * 去官僚化控制芯核模块唯一出口（铁律 3；2026-12-10 T-0121，设计 3B §4）。
 */

export interface CyberneticsModule {
  bindings: readonly AnyRouteBinding[];
  service: CyberneticsService;
}

export function createCyberneticsModule(deps: CyberneticsDeps): CyberneticsModule {
  const service = createCyberneticsService(deps);
  const traceId = (c: Context<AppEnv>): string => c.get("requestId");
  const notFound = (c: Context<AppEnv>, message: string) => fail(c, 404, "not_found", message);

  const guardError = async <T>(
    c: Context<AppEnv>,
    run: () => Promise<T>,
  ): Promise<T | Response> => {
    try {
      return await run();
    } catch (err: unknown) {
      if (err instanceof CyberneticsError) {
        return fail(c, err.status, err.code, err.message, err.details);
      }
      throw err;
    }
  };

  const bindings: readonly AnyRouteBinding[] = [
    bind(listCyberneticsRulesRoute, async (c) =>
      guardError(c, async () => c.json(await service.listRules(), 200)),
    ),

    bind(getCyberneticsRuleVersionsRoute, async (c) =>
      guardError(c, async () => {
        const { ruleId } = c.req.valid("param");
        const found = await service.getRuleVersions(ruleId);
        if (found === undefined) return notFound(c, "找不到指定的控制芯核规则");
        return c.json(found, 200);
      }),
    ),

    bind(updateCyberneticsRuleRoute, async (c) =>
      guardError(c, async () => {
        const { ruleId } = c.req.valid("param");
        const rule = await service.updateRule(
          requireUser(c),
          ruleId,
          c.req.valid("json"),
          traceId(c),
        );
        if (rule === undefined) return notFound(c, "找不到指定的控制芯核规则");
        return c.json({ rule }, 200);
      }),
    ),

    bind(listCyberneticsEvaluationsRoute, async (c) =>
      guardError(c, async () =>
        c.json({ evaluations: await service.listEvaluations(c.req.valid("query")) }, 200),
      ),
    ),

    bind(listCyberneticsApprovalsRoute, async (c) =>
      guardError(c, async () => c.json(await service.listApprovals(c.req.valid("query")), 200)),
    ),

    bind(createCyberneticsRouteProposalRoute, async (c) =>
      guardError(c, async () =>
        c.json(
          {
            approval: await service.createRouteProposal(
              requireUser(c),
              c.req.valid("json"),
              traceId(c),
            ),
          },
          201,
        ),
      ),
    ),

    bind(approveCyberneticsApprovalRoute, async (c) =>
      guardError(c, async () => {
        const { approvalId } = c.req.valid("param");
        const body = c.req.valid("json") as { note?: string } | undefined;
        const approval = await service.approveApproval(
          requireUser(c),
          approvalId,
          body,
          traceId(c),
        );
        if (approval === undefined) return notFound(c, "找不到指定的待确认单");
        return c.json({ approval }, 200);
      }),
    ),

    bind(rejectCyberneticsApprovalRoute, async (c) =>
      guardError(c, async () => {
        const { approvalId } = c.req.valid("param");
        const body = c.req.valid("json") as { note?: string } | undefined;
        const approval = await service.rejectApproval(requireUser(c), approvalId, body, traceId(c));
        if (approval === undefined) return notFound(c, "找不到指定的待确认单");
        return c.json({ approval }, 200);
      }),
    ),
  ];

  return { bindings, service };
}

export { cyberneticsContract, CyberneticsError, cyberneticsErrorCodes };
export type { CyberneticsErrorCode, CyberneticsErrorStatus } from "./codes.ts";
export {
  APPROVAL_CREATED,
  APPROVAL_DECIDED,
  APPROVAL_FAILED,
  CYBERNETICS_EVENT_NAMES,
  EVALUATION_RECORDED,
  ROUTE_APPLIED,
  RULE_UPDATED,
  parseCyberneticsEventPayload,
  payloadSchemas,
} from "./events.ts";
export type { CyberneticsEventName } from "./events.ts";
export { HARD_MAX_CAUSAL_HOPS } from "./breakers.ts";
export { buildKumaServiceDiagnosisPrompt } from "./dispatcher.ts";
export { createCyberneticsRepo } from "./repo.ts";
export type { CyberneticsRepo, ListEvaluationsFilter, UpdateRulePatch } from "./repo.ts";
export { createCyberneticsApprovalsRepo } from "./repo-approvals.ts";
export type { CyberneticsApprovalsRepo } from "./repo-approvals.ts";
export { createCyberneticsGuardrailRepo } from "./repo-guardrail.ts";
export type { CyberneticsGuardrailRepo } from "./repo-guardrail.ts";
export {
  DEFAULT_MCP_TOOL_GRANT_TTL_SECONDS,
  MAX_MCP_TOOL_GRANT_TTL_SECONDS,
  MIN_MCP_TOOL_GRANT_TTL_SECONDS,
  parseGuardrailRuleConfig,
} from "./guardrail.ts";
export type {
  ParsedGuardrailRuleConfig,
  ToolGuardrailDecision,
  ToolGuardrailInput,
} from "./guardrail.ts";
export {
  cyberneticsApprovals,
  cyberneticsCooldowns,
  cyberneticsCursors,
  cyberneticsEvaluations,
  cyberneticsRules,
  cyberneticsRuleVersions,
} from "./schema.ts";
export type {
  CyberneticsApprovalRow,
  CyberneticsCooldownRow,
  CyberneticsCursorRow,
  CyberneticsEvaluationRow,
  CyberneticsRuleRow,
  CyberneticsRuleVersionRow,
  NewCyberneticsApprovalRow,
  NewCyberneticsEvaluationRow,
  NewCyberneticsRuleRow,
  NewCyberneticsRuleVersionRow,
} from "./schema.ts";
export type {
  ApprovalDecisionInput,
  CreateCyberneticsRouteProposalInput,
  CyberneticsActionKind,
  CyberneticsApprovalStatus,
  CyberneticsApprovalView,
  CyberneticsEvaluationVerdict,
  CyberneticsEvaluationView,
  CyberneticsRouteParams,
  CyberneticsRuleVersionView,
  CyberneticsRuleView,
  ListCyberneticsApprovalsQuery,
  ListCyberneticsEvaluationsQuery,
  UpdateCyberneticsRuleInput,
} from "./schemas.ts";
export {
  BUILTIN_SEED_RULES,
  RULE_ID_CRITICAL_MCP_GUARD,
  RULE_ID_GATEWAY_ROUTE_SWITCH,
  RULE_ID_KUMA_HOST_OFFLINE,
  RULE_ID_KUMA_SERVICE_DOWN,
} from "./seed.ts";
export { createCyberneticsService } from "./service.ts";
export type { CyberneticsService } from "./service.ts";
export {
  CYBERNETICS_CONSUMER_NAME,
  DEFAULT_CYBERNETICS_TUNING,
  ZERO_PROJECT_ID,
} from "./shared.ts";
export type {
  ApplyGatewayRouteOutcome,
  CyberneticsCaller,
  CyberneticsDeps,
  CyberneticsGatewayPort,
  CyberneticsInspection,
  CyberneticsInspectionHit,
  CyberneticsLog,
  CyberneticsQueuePort,
  CyberneticsTuning,
  GatewayNodeProviderItem,
  GatewayNodeRouteItem,
  GatewayNodeSnapshot,
} from "./shared.ts";
