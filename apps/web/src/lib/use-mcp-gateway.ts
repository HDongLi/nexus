import type { CallResult } from "@nexus/api-client";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { api, callApi, type Outcome } from "./api.ts";
import type { Explanation } from "./failure.ts";
import {
  explainMcpGatewayFailure,
  type CreateGlobalServerBody,
  type CreateProjectServerBody,
  type CreateSkillBody,
  type CreateTokenBody,
  type IssuedMcpGatewayToken,
  type SetProjectBindingsBody,
  type UpdateGlobalServerBody,
  type UpdateProjectServerBody,
  type UpdateSkillBody,
} from "./mcp-gateway.ts";
import type { Project } from "./projects.ts";
import { useExpireSession } from "./session.ts";
import { useEndpoint } from "./use-endpoint.ts";

/**
 * 能力网关查询与变更钩子（2026-12-11 T-0128，设计 §7.1–§7.2；严守单文件 ≤ 300 行）：
 * - 仅在已通过两级管理员守卫后挂载，普通用户 0 条网关请求；
 * - 非系统管理员的工程选择器严格裁剪至 administeredProjectIds，避免跨工程 403 请求。
 */

function outcomeError<T>(outcome: Outcome<T> | undefined): Explanation | null {
  if (outcome === undefined || outcome.ok) return null;
  return explainMcpGatewayFailure(outcome.failure, outcome.details);
}

const CATALOG_KEYS = [
  ["mcp-gateway", "catalog"],
  ["mcp-gateway", "project"],
] as const;

export function useMcpGateway(input: {
  isSystemAdmin: boolean;
  administeredProjectIds: readonly string[];
  requestedProjectId: string | undefined;
}) {
  const { isSystemAdmin, administeredProjectIds, requestedProjectId } = input;
  const queryClient = useQueryClient();
  const expire = useExpireSession();

  const projectsQuery = useEndpoint(["projects", "list"], () => api.GET("/api/v1/projects"));
  const catalogQuery = useEndpoint(["mcp-gateway", "catalog"], () =>
    api.GET("/api/v1/mcp-gateway/catalog"),
  );

  const administeredSet = useMemo(() => new Set(administeredProjectIds), [administeredProjectIds]);
  const allProjects: readonly Project[] =
    projectsQuery.data?.ok === true ? projectsQuery.data.data.projects : [];

  const manageableProjects = useMemo(
    () => (isSystemAdmin ? allProjects : allProjects.filter((p) => administeredSet.has(p.id))),
    [administeredSet, allProjects, isSystemAdmin],
  );

  const selectedProject: Project | null = useMemo(() => {
    if (manageableProjects.length === 0) return null;
    if (requestedProjectId !== undefined) {
      const hit = manageableProjects.find((p) => p.id === requestedProjectId);
      if (hit !== undefined) return hit;
    }
    return manageableProjects[0] ?? null;
  }, [manageableProjects, requestedProjectId]);

  const pid = selectedProject?.id ?? null;

  const projectCapQuery = useEndpoint(
    ["mcp-gateway", "project", pid ?? ""],
    () =>
      api.GET("/api/v1/mcp-gateway/projects/{projectId}", {
        params: { path: { projectId: pid ?? "" } },
      }),
    false,
    pid !== null,
  );

  const tokensQuery = useEndpoint(
    ["mcp-gateway", "tokens", pid ?? ""],
    () =>
      api.GET("/api/v1/mcp-gateway/projects/{projectId}/tokens", {
        params: { path: { projectId: pid ?? "" } },
      }),
    false,
    pid !== null,
  );

  const runMutation = useCallback(
    async <T>(
      call: () => Promise<CallResult & { data?: T }>,
      keys: readonly (readonly string[])[],
    ): Promise<{ ok: true; data: T } | { ok: false; failure: Explanation }> => {
      const outcome = await callApi(call);
      if (!outcome.ok) {
        if (outcome.failure.code === "auth_required") expire();
        return { ok: false, failure: explainMcpGatewayFailure(outcome.failure, outcome.details) };
      }
      await Promise.all(keys.map((key) => queryClient.invalidateQueries({ queryKey: [...key] })));
      return { ok: true, data: outcome.data };
    },
    [expire, queryClient],
  );

  const runSimple = useCallback(
    async <T>(
      call: () => Promise<CallResult & { data?: T }>,
      keys: readonly (readonly string[])[],
    ): Promise<Explanation | null> => {
      const res = await runMutation(call, keys);
      return res.ok ? null : res.failure;
    },
    [runMutation],
  );

  const setBindings = useCallback(
    async (projectId: string, body: SetProjectBindingsBody): Promise<Explanation | null> => {
      const outcome = await callApi(() =>
        api.PUT("/api/v1/mcp-gateway/projects/{projectId}/bindings", {
          params: { path: { projectId } },
          body,
        }),
      );
      if (!outcome.ok) {
        if (outcome.failure.code === "auth_required") expire();
        return explainMcpGatewayFailure(outcome.failure, outcome.details);
      }
      queryClient.setQueryData(["mcp-gateway", "project", projectId], {
        ok: true,
        data: outcome.data,
      });
      return null;
    },
    [expire, queryClient],
  );

  const refreshAll = useCallback((): void => {
    void queryClient.invalidateQueries({ queryKey: ["mcp-gateway"] });
    void queryClient.invalidateQueries({ queryKey: ["projects", "list"] });
  }, [queryClient]);

  const projKey = (projectId: string) => [["mcp-gateway", "project", projectId]] as const;
  const tokKey = (projectId: string) => [["mcp-gateway", "tokens", projectId]] as const;

  return {
    projectsLoading: projectsQuery.isPending,
    projectsLoaded: projectsQuery.data !== undefined,
    projectsFailure: outcomeError(projectsQuery.data),
    manageableProjects,
    selectedProject,
    selectedProjectId: pid,
    catalogLoading: catalogQuery.isPending,
    catalogFailure: outcomeError(catalogQuery.data),
    catalogSkills: catalogQuery.data?.ok === true ? catalogQuery.data.data.skills : [],
    catalogServers: catalogQuery.data?.ok === true ? catalogQuery.data.data.servers : [],
    capabilitiesLoading: pid !== null && projectCapQuery.isPending,
    capabilitiesFailure: pid === null ? null : outcomeError(projectCapQuery.data),
    capabilities:
      pid !== null && projectCapQuery.data?.ok === true ? projectCapQuery.data.data : undefined,
    tokensLoading: pid !== null && tokensQuery.isPending,
    tokensFailure: pid === null ? null : outcomeError(tokensQuery.data),
    tokens: pid !== null && tokensQuery.data?.ok === true ? tokensQuery.data.data.tokens : [],
    refreshAll,
    setBindings,
    createProjectSkill: (projectId: string, body: CreateSkillBody) =>
      runSimple(
        () =>
          api.POST("/api/v1/mcp-gateway/projects/{projectId}/skills", {
            params: { path: { projectId } },
            body,
          }),
        projKey(projectId),
      ),
    updateProjectSkill: (projectId: string, skillId: string, body: UpdateSkillBody) =>
      runSimple(
        () =>
          api.PATCH("/api/v1/mcp-gateway/projects/{projectId}/skills/{skillId}", {
            params: { path: { projectId, skillId } },
            body,
          }),
        projKey(projectId),
      ),
    deleteProjectSkill: (projectId: string, skillId: string) =>
      runSimple(
        () =>
          api.DELETE("/api/v1/mcp-gateway/projects/{projectId}/skills/{skillId}", {
            params: { path: { projectId, skillId } },
          }),
        projKey(projectId),
      ),
    createProjectServer: (projectId: string, body: CreateProjectServerBody) =>
      runSimple(
        () =>
          api.POST("/api/v1/mcp-gateway/projects/{projectId}/servers", {
            params: { path: { projectId } },
            body,
          }),
        projKey(projectId),
      ),
    updateProjectServer: (projectId: string, serverId: string, body: UpdateProjectServerBody) =>
      runSimple(
        () =>
          api.PATCH("/api/v1/mcp-gateway/projects/{projectId}/servers/{serverId}", {
            params: { path: { projectId, serverId } },
            body,
          }),
        projKey(projectId),
      ),
    deleteProjectServer: (projectId: string, serverId: string) =>
      runSimple(
        () =>
          api.DELETE("/api/v1/mcp-gateway/projects/{projectId}/servers/{serverId}", {
            params: { path: { projectId, serverId } },
          }),
        projKey(projectId),
      ),
    issueToken: (
      projectId: string,
      body: CreateTokenBody,
    ): Promise<{ ok: true; data: IssuedMcpGatewayToken } | { ok: false; failure: Explanation }> =>
      runMutation(
        () =>
          api.POST("/api/v1/mcp-gateway/projects/{projectId}/tokens", {
            params: { path: { projectId } },
            body,
          }),
        tokKey(projectId),
      ),
    revokeToken: (projectId: string, tokenId: string) =>
      runSimple(
        () =>
          api.DELETE("/api/v1/mcp-gateway/projects/{projectId}/tokens/{tokenId}", {
            params: { path: { projectId, tokenId } },
          }),
        tokKey(projectId),
      ),
    createGlobalSkill: (body: CreateSkillBody) =>
      runSimple(() => api.POST("/api/v1/mcp-gateway/catalog/skills", { body }), CATALOG_KEYS),
    updateGlobalSkill: (skillId: string, body: UpdateSkillBody) =>
      runSimple(
        () =>
          api.PATCH("/api/v1/mcp-gateway/catalog/skills/{skillId}", {
            params: { path: { skillId } },
            body,
          }),
        CATALOG_KEYS,
      ),
    deleteGlobalSkill: (skillId: string) =>
      runSimple(
        () =>
          api.DELETE("/api/v1/mcp-gateway/catalog/skills/{skillId}", {
            params: { path: { skillId } },
          }),
        CATALOG_KEYS,
      ),
    createGlobalServer: (body: CreateGlobalServerBody) =>
      runSimple(() => api.POST("/api/v1/mcp-gateway/catalog/servers", { body }), CATALOG_KEYS),
    updateGlobalServer: (serverId: string, body: UpdateGlobalServerBody) =>
      runSimple(
        () =>
          api.PATCH("/api/v1/mcp-gateway/catalog/servers/{serverId}", {
            params: { path: { serverId } },
            body,
          }),
        CATALOG_KEYS,
      ),
    deleteGlobalServer: (serverId: string) =>
      runSimple(
        () =>
          api.DELETE("/api/v1/mcp-gateway/catalog/servers/{serverId}", {
            params: { path: { serverId } },
          }),
        CATALOG_KEYS,
      ),
  };
}

export type McpGatewayModel = ReturnType<typeof useMcpGateway>;
