import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, callApi, type Outcome } from "./api.ts";
import { explainTopologyFailure, topologyOutcomeFailureOf } from "./agent-topology-failure.ts";
import type {
  CreateTopologyEdgeInput,
  CreateTopologyNodeInput,
  DispatchTopologyTaskInput,
  FunctionalTopologyNode,
  ProjectTopologyNode,
  TopologyDispatchResult,
  TopologyDrawerTab,
  TopologyEdge,
  TopologyLineage,
  TopologyNode,
  TopologySnapshot,
  TopologySummary,
  UpdateTopologyNodeInput,
} from "./agent-topology.ts";
import type { Explanation } from "./failure.ts";
import { useExpireSession } from "./session.ts";
import { useEndpoint } from "./use-endpoint.ts";

/**
 * 组织拓扑编排画布与两级管理员血缘查询状态钩子（2026-12-11 T-0130，设计 §5.1–§5.4）。
 * - `useTopologyAdminWorkspace` 仅在系统管理员工作台组件内挂载，非系统管理员发出 0 条 admin 请求；
 * - `useProjectTopologyLineage` 仅对所辖工程调用共享读口 `GET .../projects/{projectId}/lineage`，零 403 探测。
 */

function useStickyValue<T>(outcome: Outcome<T> | undefined): T | undefined {
  const lastRef = useRef<T | undefined>(undefined);
  if (outcome?.ok === true) lastRef.current = outcome.data;
  return outcome?.ok === true ? outcome.data : lastRef.current;
}

export function useTopologyAdminWorkspace(initialProjectId?: string) {
  const queryClient = useQueryClient();
  const expire = useExpireSession();

  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<TopologyDrawerTab>("props");
  const [creatingNewNode, setCreatingNewNode] = useState(false);
  const appliedInitialProject = useRef(false);

  const graphQuery = useEndpoint(["agent-topology", "graph"], () =>
    api.GET("/api/v1/agent-topology"),
  );
  const sticky = useStickyValue(graphQuery.data);

  const nodes: readonly TopologyNode[] = sticky?.nodes ?? [];
  const edges: readonly TopologyEdge[] = sticky?.edges ?? [];
  const summary: TopologySummary | undefined = sticky?.summary;

  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.nodeId, n])), [nodes]);
  const nodeNames = useMemo(() => new Map(nodes.map((n) => [n.nodeId, n.name])), [nodes]);
  const projectNodes = useMemo(
    () => nodes.filter((n): n is ProjectTopologyNode => n.kind === "project"),
    [nodes],
  );

  useEffect(() => {
    if (appliedInitialProject.current || initialProjectId === undefined || sticky === undefined) {
      return;
    }
    const targetId = `project:${initialProjectId}`;
    if (nodeById.has(targetId)) {
      appliedInitialProject.current = true;
      setSelectedNodeId(targetId);
      setCreatingNewNode(false);
      setDrawerTab("lineage");
      setDrawerOpen(true);
    }
  }, [initialProjectId, nodeById, sticky]);

  const selectedNode: TopologyNode | undefined =
    selectedNodeId !== null ? nodeById.get(selectedNodeId) : undefined;

  const invalidateTopology = useCallback((): void => {
    void queryClient.invalidateQueries({ queryKey: ["agent-topology"] });
  }, [queryClient]);

  const createNode = useCallback(
    async (
      body: CreateTopologyNodeInput,
    ): Promise<
      { ok: true; node: FunctionalTopologyNode } | { ok: false; failure: Explanation }
    > => {
      const res = await callApi(() => api.POST("/api/v1/agent-topology/nodes", { body }));
      if (!res.ok) {
        if (res.failure.code === "auth_required") expire();
        return { ok: false, failure: explainTopologyFailure(res.failure, res.details, nodeNames) };
      }
      invalidateTopology();
      setCreatingNewNode(false);
      setSelectedNodeId(res.data.node.nodeId);
      return { ok: true, node: res.data.node };
    },
    [expire, invalidateTopology, nodeNames],
  );

  const updateNode = useCallback(
    async (
      nodeId: string,
      body: UpdateTopologyNodeInput,
    ): Promise<
      { ok: true; node: FunctionalTopologyNode } | { ok: false; failure: Explanation }
    > => {
      const res = await callApi(() =>
        api.PATCH("/api/v1/agent-topology/nodes/{nodeId}", { params: { path: { nodeId } }, body }),
      );
      if (!res.ok) {
        if (res.failure.code === "auth_required") expire();
        return { ok: false, failure: explainTopologyFailure(res.failure, res.details, nodeNames) };
      }
      invalidateTopology();
      return { ok: true, node: res.data.node };
    },
    [expire, invalidateTopology, nodeNames],
  );

  const deleteNode = useCallback(
    async (
      nodeId: string,
    ): Promise<{ ok: true; removedEdgeCount: number } | { ok: false; failure: Explanation }> => {
      const res = await callApi(() =>
        api.DELETE("/api/v1/agent-topology/nodes/{nodeId}", { params: { path: { nodeId } } }),
      );
      if (!res.ok) {
        if (res.failure.code === "auth_required") expire();
        return { ok: false, failure: explainTopologyFailure(res.failure, res.details, nodeNames) };
      }
      if (selectedNodeId === nodeId) {
        setSelectedNodeId(null);
        setDrawerOpen(false);
      }
      invalidateTopology();
      return { ok: true, removedEdgeCount: res.data.removedEdgeCount };
    },
    [expire, invalidateTopology, nodeNames, selectedNodeId],
  );

  const createEdge = useCallback(
    async (
      body: CreateTopologyEdgeInput,
    ): Promise<{ ok: true; edge: TopologyEdge } | { ok: false; failure: Explanation }> => {
      const res = await callApi(() => api.POST("/api/v1/agent-topology/edges", { body }));
      if (!res.ok) {
        if (res.failure.code === "auth_required") expire();
        return { ok: false, failure: explainTopologyFailure(res.failure, res.details, nodeNames) };
      }
      invalidateTopology();
      return { ok: true, edge: res.data.edge };
    },
    [expire, invalidateTopology, nodeNames],
  );

  const deleteEdge = useCallback(
    async (edgeId: string): Promise<{ ok: true } | { ok: false; failure: Explanation }> => {
      const res = await callApi(() =>
        api.DELETE("/api/v1/agent-topology/edges/{edgeId}", { params: { path: { edgeId } } }),
      );
      if (!res.ok) {
        if (res.failure.code === "auth_required") expire();
        return { ok: false, failure: explainTopologyFailure(res.failure, res.details, nodeNames) };
      }
      invalidateTopology();
      return { ok: true };
    },
    [expire, invalidateTopology, nodeNames],
  );

  const dispatchTask = useCallback(
    async (
      body: DispatchTopologyTaskInput,
    ): Promise<
      { ok: true; dispatch: TopologyDispatchResult } | { ok: false; failure: Explanation }
    > => {
      const res = await callApi(() => api.POST("/api/v1/agent-topology/dispatch", { body }));
      if (!res.ok) {
        if (res.failure.code === "auth_required") expire();
        return { ok: false, failure: explainTopologyFailure(res.failure, res.details, nodeNames) };
      }
      invalidateTopology();
      void queryClient.invalidateQueries({ queryKey: ["stalker"] });
      void queryClient.invalidateQueries({ queryKey: ["literature"] });
      return { ok: true, dispatch: res.data.dispatch };
    },
    [expire, invalidateTopology, nodeNames, queryClient],
  );

  return {
    snapshot: sticky as TopologySnapshot | undefined,
    nodes,
    edges,
    summary,
    nodeById,
    nodeNames,
    projectNodes,
    pending: graphQuery.isPending && sticky === undefined,
    failure: topologyOutcomeFailureOf(graphQuery.data, nodeNames),
    selectedNodeId,
    selectedNode,
    drawerOpen,
    drawerTab,
    creatingNewNode,
    setDrawerTab,
    openCreateNode: () => {
      setCreatingNewNode(true);
      setDrawerTab("props");
      setDrawerOpen(true);
    },
    openNodeDrawer: (nodeId: string, tab: TopologyDrawerTab = "props") => {
      setSelectedNodeId(nodeId);
      setCreatingNewNode(false);
      setDrawerTab(tab);
      setDrawerOpen(true);
    },
    openDispatchDrawer: (fromNodeId?: string) => {
      if (fromNodeId !== undefined) setSelectedNodeId(fromNodeId);
      setCreatingNewNode(false);
      setDrawerTab("dispatch");
      setDrawerOpen(true);
    },
    closeDrawer: () => {
      setDrawerOpen(false);
      setCreatingNewNode(false);
    },
    createNode,
    updateNode,
    deleteNode,
    createEdge,
    deleteEdge,
    dispatchTask,
    refresh: invalidateTopology,
  };
}

export function useNodeTopologyLineage(nodeId: string | null, enabled: boolean) {
  const query = useEndpoint(
    ["agent-topology", "node-lineage", nodeId ?? ""],
    () =>
      api.GET("/api/v1/agent-topology/nodes/{nodeId}/lineage", {
        params: { path: { nodeId: nodeId ?? "" } },
      }),
    false,
    enabled && nodeId !== null && nodeId !== "",
  );
  const lineage: TopologyLineage | undefined =
    query.data?.ok === true ? query.data.data.lineage : undefined;
  return {
    lineage,
    pending: query.isPending && enabled && nodeId !== null,
    failure: enabled && nodeId !== null ? topologyOutcomeFailureOf(query.data) : null,
  };
}

export function useProjectTopologyLineage(projectId: string | null, enabled: boolean) {
  const query = useEndpoint(
    ["agent-topology", "project-lineage", projectId ?? ""],
    () =>
      api.GET("/api/v1/agent-topology/projects/{projectId}/lineage", {
        params: { path: { projectId: projectId ?? "" } },
      }),
    false,
    enabled && projectId !== null && projectId !== "",
  );
  const lineage: TopologyLineage | undefined =
    query.data?.ok === true ? query.data.data.lineage : undefined;
  return {
    lineage,
    pending: query.isPending && enabled && projectId !== null,
    failure: enabled && projectId !== null ? topologyOutcomeFailureOf(query.data) : null,
    refresh: () => void query.refetch(),
  };
}
