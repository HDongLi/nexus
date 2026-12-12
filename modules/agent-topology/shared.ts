import type { Db, Tx } from "@nexus/db";
import type { EventLog } from "@nexus/event-log";
import type { StalkerBallKind, StalkerStatus } from "@nexus/stalker";
import {
  AGENT_TOPOLOGY_SOURCE,
  payloadSchemas,
  type AgentTopologyEventName,
  type AgentTopologyEventPayloadMap,
} from "./events.ts";
import { createAgentTopologyRepo, type AgentTopologyRepo } from "./repo.ts";
import type { AgentTopologyEdgeRow, AgentTopologyNodeRow } from "./schema.ts";
import {
  FUNCTIONAL_ROLES,
  swimlaneForFunctionalRole,
  type DispatchPriority,
  type FunctionalRole,
  type FunctionalTopologyNodeView,
  type TopologyEdgeKind,
  type TopologyEdgeView,
} from "./schemas.ts";

/**
 * 组织拓扑模块外部只读/入队端口定义、上下文与基础行视图映射（2026-12-11 T-0129，铁律 3 & 7、设计 §1.2）。
 */

export const ZERO_PROJECT_ID = "00000000-0000-0000-0000-000000000000";

export interface AgentTopologyCaller {
  id: string;
  isAdmin: boolean;
  groupIds: string[];
}

export interface AgentTopologyInspectionHit {
  readonly type: string;
  readonly count: number;
}

export interface AgentTopologyInspectionResult {
  readonly text: string;
  readonly hits: readonly AgentTopologyInspectionHit[];
  readonly verdict: "passed" | "redacted" | "blocked";
}

export type AgentTopologyInspection = (
  text: string,
  direction: "in" | "out",
  projectId: string,
) => AgentTopologyInspectionResult;

export interface TopologyProjectFact {
  readonly id: string;
  readonly slug: string;
  readonly displayName: string;
  readonly avatar: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface AgentTopologyProjectsPort {
  listAllProjects(): Promise<readonly TopologyProjectFact[]>;
  projectExists(projectId: string): Promise<boolean>;
  isProjectAdmin(projectId: string, userId: string): Promise<boolean>;
  canEditProject(caller: AgentTopologyCaller, projectId: string): Promise<boolean>;
}

export interface AgentTopologyPortalPort {
  listProjectCategories(): Promise<ReadonlyMap<string, string>>;
}

export interface AgentTopologyEnqueueRequest {
  readonly projectId: string;
  readonly text: string;
  readonly priority: DispatchPriority;
  readonly source: "agent-topology";
  readonly dedupeKey?: string | undefined;
  readonly createdById: string;
  readonly traceId?: string | undefined;
}

export type AgentTopologyEnqueueOutcome =
  | {
      readonly kind: "created";
      readonly taskId: string;
      readonly text: string;
      readonly hits: readonly AgentTopologyInspectionHit[];
    }
  | { readonly kind: "existing"; readonly taskId: string; readonly text: string }
  | { readonly kind: "blocked"; readonly hits: readonly AgentTopologyInspectionHit[] }
  | { readonly kind: "invalid"; readonly reason: string };

export interface AgentTopologyQueuePort {
  countOpenTasks(projectId: string): Promise<number>;
  enqueueInternal(req: AgentTopologyEnqueueRequest): Promise<AgentTopologyEnqueueOutcome>;
}

export interface TopologyStalkerItemFact {
  readonly projectId: string | null;
  readonly status: StalkerStatus;
  readonly ballKind: StalkerBallKind;
  readonly isTerminal: boolean;
}

export interface AgentTopologyStalkerPort {
  listActiveItems(): Promise<readonly TopologyStalkerItemFact[]>;
}

export interface AgentTopologyLog {
  warn(obj: Record<string, unknown>, msg?: string): void;
  error(obj: Record<string, unknown>, msg?: string): void;
}

export interface AgentTopologyDeps {
  readonly db: Db;
  readonly eventLog: Pick<EventLog, "emit" | "notify">;
  readonly projects: AgentTopologyProjectsPort;
  readonly portal: AgentTopologyPortalPort;
  readonly queue: AgentTopologyQueuePort;
  readonly stalker: AgentTopologyStalkerPort;
  readonly inspect: AgentTopologyInspection;
  readonly repo?: AgentTopologyRepo | undefined;
  readonly now?: (() => Date) | undefined;
  readonly log?: AgentTopologyLog | undefined;
}

export interface ResolvedAgentTopologyDeps {
  readonly db: Db;
  readonly eventLog: Pick<EventLog, "emit" | "notify">;
  readonly projects: AgentTopologyProjectsPort;
  readonly portal: AgentTopologyPortalPort;
  readonly queue: AgentTopologyQueuePort;
  readonly stalker: AgentTopologyStalkerPort;
  readonly inspect: AgentTopologyInspection;
  readonly repo: AgentTopologyRepo;
  readonly now: () => Date;
  readonly log: AgentTopologyLog;
}

export interface AgentTopologyContext {
  readonly deps: ResolvedAgentTopologyDeps;
  readonly now: () => Date;
  emit<K extends AgentTopologyEventName>(
    tx: Tx | undefined,
    type: K,
    payload: AgentTopologyEventPayloadMap[K],
    meta?: { subject?: string | undefined; traceId?: string | undefined; occurredAt?: string },
  ): Promise<void>;
}

const noopLog: AgentTopologyLog = {
  warn: () => undefined,
  error: () => undefined,
};

export function resolveAgentTopologyDeps(input: AgentTopologyDeps): ResolvedAgentTopologyDeps {
  return {
    db: input.db,
    eventLog: input.eventLog,
    projects: input.projects,
    portal: input.portal,
    queue: input.queue,
    stalker: input.stalker,
    inspect: input.inspect,
    repo: input.repo ?? createAgentTopologyRepo(),
    now: input.now ?? (() => new Date()),
    log: input.log ?? noopLog,
  };
}

export function createAgentTopologyContext(deps: ResolvedAgentTopologyDeps): AgentTopologyContext {
  return {
    deps,
    now: deps.now,
    async emit(tx, type, payload, meta) {
      const checked = payloadSchemas[type].parse(payload);
      await deps.eventLog.emit(
        {
          type,
          source: AGENT_TOPOLOGY_SOURCE,
          ...(meta?.subject === undefined ? {} : { subject: meta.subject }),
          payload: checked,
          occurredAt: meta?.occurredAt ?? deps.now().toISOString(),
          ...(meta?.traceId === undefined ? {} : { traceId: meta.traceId }),
        },
        tx,
      );
    },
  };
}

function asFunctionalRole(raw: string): FunctionalRole {
  return (FUNCTIONAL_ROLES as readonly string[]).includes(raw) ? (raw as FunctionalRole) : "triage";
}

function asEdgeKind(raw: string): TopologyEdgeKind {
  return raw === "collaborates" ? "collaborates" : "supervises";
}

export function toFunctionalNodeView(
  row: AgentTopologyNodeRow,
  level: number,
): FunctionalTopologyNodeView {
  const role = asFunctionalRole(row.functionalRole);
  return {
    nodeId: row.id,
    kind: "functional",
    name: row.name,
    functionalRole: role,
    swimlane: swimlaneForFunctionalRole(role),
    domainCategory: row.domainCategory,
    charterPrompt: row.charterPrompt,
    inheritedSkills: Array.isArray(row.inheritedSkills) ? [...row.inheritedSkills] : [],
    hostProjectId: row.hostProjectId,
    responseSlaSeconds: row.responseSlaSeconds ?? null,
    enabled: row.enabled,
    sortOrder: row.sortOrder,
    level,
    createdById: row.createdById,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toEdgeView(row: AgentTopologyEdgeRow): TopologyEdgeView {
  return {
    id: row.id,
    fromNodeId: row.fromNodeId,
    toNodeId: row.toNodeId,
    edgeKind: asEdgeKind(row.edgeKind),
    label: row.label,
    createdById: row.createdById,
    createdAt: row.createdAt.toISOString(),
  };
}
