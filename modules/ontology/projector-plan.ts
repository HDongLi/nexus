import {
  tryFormatOntologyUri,
  type OntologyLifecycleState,
  type OntologyObjectType,
  type OntologyRelation,
} from "@nexus/ontology";

/**
 * 客观本体投影指令数据结构与纯解析辅助函数（2026-12-12 T-0134，设计 §2.2.2）。
 * 作为投影规则的纯叶子文件，零内部依赖，保证模块内部有向无环（no-circular）。
 */

export interface PlaceholderObjectCommand {
  readonly uri: string;
  readonly objectType: OntologyObjectType;
  readonly objectId: string;
  readonly projectId: string | null;
  readonly defaultTitle: string;
  readonly defaultSubtitle: string;
  readonly defaultAttributes: Record<string, unknown>;
  readonly snapshotSummary: string;
}

export interface UpsertObjectCommand {
  readonly uri: string;
  readonly objectType: OntologyObjectType;
  readonly objectId: string;
  readonly projectId?: string | null | undefined;
  readonly title?: string | undefined;
  readonly fallbackTitle: string;
  readonly subtitle?: string | undefined;
  readonly fallbackSubtitle?: string | undefined;
  readonly lifecycleState: OntologyLifecycleState;
  readonly defaultAttributes?: Record<string, unknown> | undefined;
  readonly attributesPatch: Record<string, unknown>;
  readonly snapshotSummary: string;
}

export interface UpsertEdgeCommand {
  readonly fromUri: string;
  readonly relation: OntologyRelation;
  readonly toUri: string;
  readonly lifecycleState: OntologyLifecycleState;
  readonly projectId?: string | null | undefined;
  readonly attributesPatch?: Record<string, unknown> | undefined;
}

export interface RetireEndpointEdgesCommand {
  readonly uri: string;
  readonly direction: "both" | "incoming" | "outgoing";
  readonly relation?: OntologyRelation | undefined;
  readonly exceptPeerUris?: readonly string[] | undefined;
  readonly alsoByProjectId?: string | undefined;
}

export interface SyncGlobalBindingsCommand {
  readonly projectId: string;
  readonly projectUri: string;
  readonly activeGlobalToolUris: readonly string[];
}

export interface OntologyProjectionPlan {
  readonly skipped: boolean;
  readonly placeholders: PlaceholderObjectCommand[];
  readonly objects: UpsertObjectCommand[];
  readonly edges: UpsertEdgeCommand[];
  readonly retireEdges: RetireEndpointEdgesCommand[];
  readonly syncGlobalBindings: SyncGlobalBindingsCommand[];
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export type Obj = Record<string, unknown>;

export const asObj = (v: unknown): Obj => (v !== null && typeof v === "object" ? (v as Obj) : {});
export const strOf = (o: Obj, k: string): string | undefined =>
  typeof o[k] === "string" && (o[k] as string).length > 0 ? (o[k] as string) : undefined;
export const uuidOf = (o: Obj, k: string): string | undefined => {
  const s = strOf(o, k);
  return s !== undefined && UUID_RE.test(s) ? s : undefined;
};
export const changeToStr = (changes: Obj, k: string): string | undefined =>
  strOf(asObj(changes[k]), "to");
export const changeToBool = (changes: Obj, k: string): boolean | undefined => {
  const c = asObj(changes[k]);
  return typeof c.to === "boolean" ? c.to : undefined;
};
export const shortId = (id: string): string => id.slice(0, 8);

export function makePlan(skipped = false): OntologyProjectionPlan {
  return {
    skipped,
    placeholders: [],
    objects: [],
    edges: [],
    retireEdges: [],
    syncGlobalBindings: [],
  };
}

export function addProjectPlaceholder(
  plan: OntologyProjectionPlan,
  projectId: string,
  slug?: string,
): string | null {
  const uri = tryFormatOntologyUri("project", projectId);
  if (uri === null) return null;
  plan.placeholders.push({
    uri,
    objectType: "project",
    objectId: projectId,
    projectId,
    defaultTitle: slug ?? `工程 ${shortId(projectId)}`,
    defaultSubtitle: slug ?? "",
    defaultAttributes: slug ? { slug } : {},
    snapshotSummary: "由关联事件登记工程延续体占位",
  });
  return uri;
}

export function addHostPlaceholder(plan: OntologyProjectionPlan, hostId: string): string | null {
  const uri = tryFormatOntologyUri("host", hostId);
  if (uri === null) return null;
  plan.placeholders.push({
    uri,
    objectType: "host",
    objectId: hostId,
    projectId: null,
    defaultTitle: UUID_RE.test(hostId) ? `主机 ${shortId(hostId)}` : hostId,
    defaultSubtitle: "主机",
    defaultAttributes: { reachability: "unknown" },
    snapshotSummary: "由关联事件登记主机延续体占位",
  });
  return uri;
}
