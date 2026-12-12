import type { paths } from "@nexus/api-client";

/**
 * 组织拓扑模块生成的 OpenAPI 契约派生类型（2026-12-11 T-0130，铁律 2）。
 * 单独抽为底层零内部依赖文件，确保 `agent-topology*.ts` 内部依赖图严格单向无环。
 */

type GetTopologyOk = NonNullable<
  paths["/api/v1/agent-topology"]["get"]["responses"][200]
>["content"]["application/json"];
type CreateNodeBody = NonNullable<
  paths["/api/v1/agent-topology/nodes"]["post"]["requestBody"]
>["content"]["application/json"];
type UpdateNodeBody = NonNullable<
  paths["/api/v1/agent-topology/nodes/{nodeId}"]["patch"]["requestBody"]
>["content"]["application/json"];
type CreateEdgeBody = NonNullable<
  paths["/api/v1/agent-topology/edges"]["post"]["requestBody"]
>["content"]["application/json"];
type GetLineageOk = NonNullable<
  paths["/api/v1/agent-topology/nodes/{nodeId}/lineage"]["get"]["responses"][200]
>["content"]["application/json"];
type DispatchBody = NonNullable<
  paths["/api/v1/agent-topology/dispatch"]["post"]["requestBody"]
>["content"]["application/json"];
type DispatchOk = NonNullable<
  paths["/api/v1/agent-topology/dispatch"]["post"]["responses"][201]
>["content"]["application/json"];

export type TopologySnapshot = GetTopologyOk;
export type TopologyNode = TopologySnapshot["nodes"][number];
export type FunctionalTopologyNode = Extract<TopologyNode, { kind: "functional" }>;
export type ProjectTopologyNode = Extract<TopologyNode, { kind: "project" }>;
export type FunctionalRole = FunctionalTopologyNode["functionalRole"];
export type TopologyEdge = TopologySnapshot["edges"][number];
export type TopologyEdgeKind = TopologyEdge["edgeKind"];
export type TopologySummary = TopologySnapshot["summary"];
export type TopologyLineage = GetLineageOk["lineage"];
export type TopologyLineageAncestor = TopologyLineage["ancestors"][number];
export type TopologyPeerCollaborator = TopologyLineage["peerCollaborators"][number];
export type CreateTopologyNodeInput = CreateNodeBody;
export type UpdateTopologyNodeInput = UpdateNodeBody;
export type CreateTopologyEdgeInput = CreateEdgeBody;
export type DispatchTopologyTaskInput = DispatchBody;
export type TopologyDispatchResult = DispatchOk["dispatch"];
export type TopologyDispatchDirection = TopologyDispatchResult["direction"];
export type TopologyDrawerTab = "props" | "edges" | "lineage" | "dispatch";
