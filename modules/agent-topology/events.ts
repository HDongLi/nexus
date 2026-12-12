import { stalkerActorDirectionSchema, stalkerMatrixStateSchema } from "@nexus/stalker";
import { z } from "zod";
import {
  TOPOLOGY_MAX_EDGE_HOPS,
  functionalRoleSchema,
  responseSlaSecondsSchema,
  topologyEdgeKindSchema,
} from "./schemas.ts";

/**
 * 组织拓扑模块 6 类领域事件契约（2026-12-11 T-0129，设计 §4.2，source: "agent-topology"）。
 * 事件名全部匹配 packages/contracts/src/events.ts 三段式正则。
 */

export const AGENT_TOPOLOGY_SOURCE = "agent-topology" as const;

export const NODE_CREATED = "agent-topology.node.created" as const;
export const NODE_UPDATED = "agent-topology.node.updated" as const;
export const NODE_DELETED = "agent-topology.node.deleted" as const;
export const EDGE_CREATED = "agent-topology.edge.created" as const;
export const EDGE_DELETED = "agent-topology.edge.deleted" as const;
export const TASK_DISPATCHED = "agent-topology.task.dispatched" as const;

export const agentTopologyEventNames = [
  NODE_CREATED,
  NODE_UPDATED,
  NODE_DELETED,
  EDGE_CREATED,
  EDGE_DELETED,
  TASK_DISPATCHED,
] as const;
export type AgentTopologyEventName = (typeof agentTopologyEventNames)[number];

const uuid = z.string().uuid();
const datetime = z.iso.datetime();

export const nodeCreatedPayload = z.strictObject({
  nodeId: z.string().min(1),
  name: z.string().min(1),
  functionalRole: functionalRoleSchema,
  domainCategory: z.string(),
  hostProjectId: uuid.nullable(),
  responseSlaSeconds: responseSlaSecondsSchema.nullable(),
  enabled: z.boolean(),
  actorId: uuid,
});
export type NodeCreatedPayload = z.output<typeof nodeCreatedPayload>;

export const nodeUpdatedPayload = z.strictObject({
  nodeId: z.string().min(1),
  name: z.string().min(1),
  functionalRole: functionalRoleSchema,
  domainCategory: z.string(),
  hostProjectId: uuid.nullable(),
  responseSlaSeconds: responseSlaSecondsSchema.nullable(),
  enabled: z.boolean(),
  actorId: uuid,
});
export type NodeUpdatedPayload = z.output<typeof nodeUpdatedPayload>;

export const nodeDeletedPayload = z.strictObject({
  nodeId: z.string().min(1),
  name: z.string().min(1),
  removedEdgeCount: z.number().int().min(0),
  actorId: uuid,
});
export type NodeDeletedPayload = z.output<typeof nodeDeletedPayload>;

export const edgeCreatedPayload = z.strictObject({
  edgeId: uuid,
  fromNodeId: z.string().min(1),
  toNodeId: z.string().min(1),
  edgeKind: topologyEdgeKindSchema,
  actorId: uuid,
});
export type EdgeCreatedPayload = z.output<typeof edgeCreatedPayload>;

export const edgeDeletedPayload = z.strictObject({
  edgeId: uuid,
  fromNodeId: z.string().min(1),
  toNodeId: z.string().min(1),
  edgeKind: topologyEdgeKindSchema,
  actorId: uuid,
});
export type EdgeDeletedPayload = z.output<typeof edgeDeletedPayload>;

export const taskDispatchedPayload = z.strictObject({
  dispatchId: uuid,
  taskId: uuid,
  caseKey: z.string().min(1),
  projectId: uuid,
  fromNodeId: z.string().min(1),
  toNodeId: z.string().min(1),
  edgeId: uuid,
  edgeKind: topologyEdgeKindSchema,
  direction: stalkerActorDirectionSchema,
  speechAct: stalkerMatrixStateSchema,
  hop: z.number().int().min(1).max(TOPOLOGY_MAX_EDGE_HOPS),
  responseSlaSeconds: responseSlaSecondsSchema.nullable(),
  deadlineMinutes: z.number().int().min(1),
  deadlineAt: datetime,
  deduplicated: z.boolean(),
  actorId: uuid,
  title: z.string().min(1),
  summary: z.string(),
});
export type TaskDispatchedPayload = z.output<typeof taskDispatchedPayload>;

export const payloadSchemas = {
  [NODE_CREATED]: nodeCreatedPayload,
  [NODE_UPDATED]: nodeUpdatedPayload,
  [NODE_DELETED]: nodeDeletedPayload,
  [EDGE_CREATED]: edgeCreatedPayload,
  [EDGE_DELETED]: edgeDeletedPayload,
  [TASK_DISPATCHED]: taskDispatchedPayload,
} as const;

export interface AgentTopologyEventPayloadMap {
  [NODE_CREATED]: NodeCreatedPayload;
  [NODE_UPDATED]: NodeUpdatedPayload;
  [NODE_DELETED]: NodeDeletedPayload;
  [EDGE_CREATED]: EdgeCreatedPayload;
  [EDGE_DELETED]: EdgeDeletedPayload;
  [TASK_DISPATCHED]: TaskDispatchedPayload;
}
