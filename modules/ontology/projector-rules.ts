import type { EventRecord } from "@nexus/event-log";
import { asObj, makePlan, type OntologyProjectionPlan } from "./projector-plan.ts";
import { planCapabilitiesAndTopologyProjection } from "./projector-rules-capabilities.ts";
import { planCoreProjection } from "./projector-rules-core.ts";

/**
 * 上游 EventLog 领域事件到客观本体延续体与 O2O 关系图的纯函数投影分发入口（2026-12-12 T-0134，设计 §2.2.2）。
 * 全链路无环：projector-rules -> {projector-rules-core, projector-rules-capabilities} -> projector-plan。
 */

export type {
  OntologyProjectionPlan,
  PlaceholderObjectCommand,
  RetireEndpointEdgesCommand,
  SyncGlobalBindingsCommand,
  UpsertEdgeCommand,
  UpsertObjectCommand,
} from "./projector-plan.ts";

export function planOntologyProjection(
  event: Pick<EventRecord, "type" | "source" | "subject" | "payload">,
): OntologyProjectionPlan {
  if (event.source === "ontology" || event.type.startsWith("ontology.")) {
    return makePlan(true);
  }
  const plan = makePlan(false);
  const p = asObj(event.payload);
  return (
    planCoreProjection(plan, event, p) ?? planCapabilitiesAndTopologyProjection(plan, event.type, p)
  );
}
