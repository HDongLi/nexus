import type { CurrentUser } from "@nexus/contracts";
import type { Db, Tx } from "@nexus/db";
import type { EventLog, EventRecord } from "@nexus/event-log";
import { createRealTimers, type Timers } from "@nexus/timers";
import { parseCyberneticsEventPayload, type CyberneticsEventName } from "./events.ts";
import { createCyberneticsRepo, type CyberneticsRepo } from "./repo.ts";
import { createCyberneticsApprovalsRepo, type CyberneticsApprovalsRepo } from "./repo-approvals.ts";
import { createCyberneticsGuardrailRepo, type CyberneticsGuardrailRepo } from "./repo-guardrail.ts";
import type {
  CyberneticsApprovalRow,
  CyberneticsEvaluationRow,
  CyberneticsRuleRow,
  CyberneticsRuleVersionRow,
} from "./schema.ts";
import type {
  CyberneticsActionKind,
  CyberneticsApprovalStatus,
  CyberneticsApprovalView,
  CyberneticsEvaluationVerdict,
  CyberneticsEvaluationView,
  CyberneticsRouteParams,
  CyberneticsRuleVersionView,
  CyberneticsRuleView,
} from "./schemas.ts";

/**
 * 控制芯核窄依赖端口、共享上下文与视图转换器（2026-12-10 T-0121，设计 3B §4、§6.1）。
 * 本模块仅依赖基础包，所有对 queue、face-bridge、ai-gateway、projects 与 inspection 的交互
 * 均通过此处定义的窄端口由组合根无环注入。
 */

export const CYBERNETICS_CONSUMER_NAME = "cybernetics-main" as const;
export const ZERO_PROJECT_ID = "00000000-0000-4000-8000-000000000000" as const;

export type CyberneticsCaller = CurrentUser;

export interface CyberneticsLog {
  info?(info: Record<string, unknown>, message: string): void;
  warn(info: Record<string, unknown>, message: string): void;
  error(info: Record<string, unknown>, message: string): void;
}

export interface CyberneticsInspectionHit {
  type: string;
  count: number;
}

export type CyberneticsInspection = (
  text: string,
  direction: "in" | "out",
  projectId: string,
) => {
  verdict: "passed" | "redacted" | "blocked";
  text: string;
  hits: readonly CyberneticsInspectionHit[];
};

export interface CyberneticsQueuePort {
  enqueueInternal(input: {
    projectId: string;
    text: string;
    priority: "low" | "normal" | "high";
    source: string;
    dedupeKey?: string | undefined;
    createdById?: string | undefined;
    traceId?: string | undefined;
  }): Promise<
    | { kind: "created"; taskId: string }
    | { kind: "existing"; taskId: string }
    | { kind: "blocked"; reason: string }
    | { kind: "invalid"; reason: string }
  >;
  taskFactsOf(
    taskId: string,
  ): Promise<{ id: string; projectId: string; status: string } | undefined>;
}

export interface GatewayNodeProviderItem {
  id: string;
  slug: string;
  name: string;
  models: readonly string[];
}

export interface GatewayNodeRouteItem {
  capability: string;
  model: string;
  providerId: string | null;
  providerSlug: string | null;
  params: CyberneticsRouteParams;
  note: string;
  updatedAt: string;
}

export interface GatewayNodeSnapshot {
  nodeId: string;
  overallHealth: string;
  okProviders: number;
  totalProviders: number;
  defaultCapability: string;
  strictModels: boolean;
  providers: readonly GatewayNodeProviderItem[];
  routes: readonly GatewayNodeRouteItem[];
}

export type ApplyGatewayRouteOutcome =
  | { kind: "ok"; nodeId: string; route: GatewayNodeRouteItem }
  | { kind: "rejected"; status: 422; message: string }
  | { kind: "unreachable"; status: 502; message: string };

export interface CyberneticsGatewayPort {
  getNodeSnapshot(targetNode: string): Promise<GatewayNodeSnapshot | undefined>;
  applyRoute(input: {
    approvalId: string;
    actorId: string;
    targetNode: string;
    capability: string;
    providerId: string | null;
    providerSlug?: string | null | undefined;
    model: string;
    params?: CyberneticsRouteParams | undefined;
    note: string;
    traceId?: string | undefined;
  }): Promise<ApplyGatewayRouteOutcome>;
}

export interface CyberneticsTuning {
  pollIntervalMs: number;
  batchLimit: number;
}

export const DEFAULT_CYBERNETICS_TUNING: CyberneticsTuning = {
  pollIntervalMs: 2_000,
  batchLimit: 100,
};

export interface CyberneticsDeps {
  db: Db;
  eventLog: Pick<EventLog, "emit" | "listAfter" | "subscribe" | "notify">;
  queue: CyberneticsQueuePort;
  gateway: CyberneticsGatewayPort;
  resolveProjectIdBySlug: (slug: string) => Promise<string | undefined>;
  inspect?: CyberneticsInspection | undefined;
  repo?: CyberneticsRepo | undefined;
  approvalsRepo?: CyberneticsApprovalsRepo | undefined;
  guardrailRepo?: CyberneticsGuardrailRepo | undefined;
  timers?: Timers | undefined;
  now?: (() => Date) | undefined;
  log?: CyberneticsLog | undefined;
  tuning?: Partial<CyberneticsTuning> | undefined;
}

export interface ResolvedCyberneticsDeps {
  db: Db;
  eventLog: Pick<EventLog, "emit" | "listAfter" | "subscribe" | "notify">;
  queue: CyberneticsQueuePort;
  gateway: CyberneticsGatewayPort;
  resolveProjectIdBySlug: (slug: string) => Promise<string | undefined>;
  inspect: CyberneticsInspection;
  repo: CyberneticsRepo;
  approvalsRepo: CyberneticsApprovalsRepo;
  guardrailRepo: CyberneticsGuardrailRepo;
  timers: Timers;
  now: () => Date;
  log: CyberneticsLog;
  tuning: CyberneticsTuning;
}

export interface CyberneticsContext {
  deps: ResolvedCyberneticsDeps;
  now(): Date;
  emit(
    tx: Tx | undefined,
    type: CyberneticsEventName,
    payload: unknown,
    meta?: {
      subject?: string | undefined;
      traceId?: string | undefined;
      occurredAt?: string | undefined;
    },
  ): Promise<EventRecord>;
}

const passthroughInspect: CyberneticsInspection = (text) => ({
  verdict: "passed",
  text,
  hits: [],
});

const silentLog: CyberneticsLog = { warn: () => undefined, error: () => undefined };

export function createCyberneticsContext(input: CyberneticsDeps): CyberneticsContext {
  const deps: ResolvedCyberneticsDeps = {
    db: input.db,
    eventLog: input.eventLog,
    queue: input.queue,
    gateway: input.gateway,
    resolveProjectIdBySlug: input.resolveProjectIdBySlug,
    inspect: input.inspect ?? passthroughInspect,
    repo: input.repo ?? createCyberneticsRepo(),
    approvalsRepo: input.approvalsRepo ?? createCyberneticsApprovalsRepo(),
    guardrailRepo: input.guardrailRepo ?? createCyberneticsGuardrailRepo(),
    timers: input.timers ?? createRealTimers(),
    now: input.now ?? ((): Date => new Date()),
    log: input.log ?? silentLog,
    tuning: { ...DEFAULT_CYBERNETICS_TUNING, ...input.tuning },
  };
  return {
    deps,
    now: deps.now,
    async emit(tx, type, payload, meta) {
      const validated = parseCyberneticsEventPayload(type, payload);
      return deps.eventLog.emit(
        {
          type,
          source: "cybernetics",
          payload: validated,
          occurredAt: meta?.occurredAt ?? deps.now().toISOString(),
          ...(meta?.subject === undefined ? {} : { subject: meta.subject }),
          ...(meta?.traceId === undefined ? {} : { traceId: meta.traceId }),
        },
        tx,
      );
    },
  };
}

export function toCyberneticsRuleView(row: CyberneticsRuleRow): CyberneticsRuleView {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    enabled: row.enabled,
    triggerKind: row.triggerKind,
    actionKind: row.actionKind as CyberneticsActionKind,
    requireApproval: row.requireApproval,
    approvalLocked: row.actionKind === "upsert_ai_gateway_route",
    cooldownSeconds: row.cooldownSeconds,
    maxHops: row.maxHops,
    config: row.config ?? {},
    version: row.version,
    updatedById: row.updatedById,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toCyberneticsRuleVersionView(
  row: CyberneticsRuleVersionRow,
): CyberneticsRuleVersionView {
  return {
    ruleId: row.ruleId,
    version: row.version,
    snapshot: row.snapshot ?? {},
    actorId: row.actorId,
    createdAt: row.createdAt.toISOString(),
  };
}

export function toCyberneticsEvaluationView(
  row: CyberneticsEvaluationRow,
): CyberneticsEvaluationView {
  return {
    id: row.id,
    eventId: row.eventId,
    caseKey: row.caseKey,
    projectId: row.projectId,
    hostNode: row.hostNode,
    ruleId: row.ruleId,
    ruleVersion: row.ruleVersion,
    causalHop: row.causalHop,
    fingerprint: row.fingerprint,
    verdict: row.verdict as CyberneticsEvaluationVerdict,
    detail: row.detail,
    taskId: row.taskId,
    approvalId: row.approvalId,
    createdAt: row.createdAt.toISOString(),
  };
}

export function toCyberneticsApprovalView(row: CyberneticsApprovalRow): CyberneticsApprovalView {
  return {
    id: row.id,
    caseKey: row.caseKey,
    ruleId: row.ruleId,
    ruleVersion: row.ruleVersion,
    actionKind: row.actionKind as CyberneticsActionKind,
    targetNode: row.targetNode,
    capability: row.capability,
    projectId: row.projectId,
    title: row.title,
    summary: row.summary,
    payload: row.payload ?? {},
    status: row.status as CyberneticsApprovalStatus,
    actorId: row.actorId,
    decisionNote: row.decisionNote,
    failCount: row.failCount,
    lastError: row.lastError,
    appliedResult: row.appliedResult ?? null,
    executingAt: row.executingAt ? row.executingAt.toISOString() : null,
    decidedAt: row.decidedAt ? row.decidedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
