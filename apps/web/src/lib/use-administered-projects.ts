import type { QueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { api, callApi, type Outcome } from "./api.ts";
import type { AdministeredProjectsList } from "./project-acl.ts";
import { useCurrentUser } from "./session.ts";
import { useOutcome } from "./use-endpoint.ts";

export const administeredProjectsKey: readonly string[] = ["projects", "administered"];

const EMPTY_PROJECT_IDS: readonly string[] = [];

const fetchAdministeredProjects = (): Promise<Outcome<AdministeredProjectsList>> =>
  callApi(() => api.GET("/api/v1/projects/administered"));

/**
 * 轻量工程管理员身份感知钩子（2026-12-10 T-0116，设计 2A §8.1.1）：
 * 已登录状态下查询 `GET /api/v1/projects/administered`（user 级，all/dev/prod 三面挂载），
 * 供侧栏、`/dev`、`/projects/$projectId`、`/apps` 与 `/prod` 判定入口显隐，全站零探测性 403 请求。
 */
export function useAdministeredProjects() {
  const me = useCurrentUser();
  const userId = me.data?.id ?? "";
  const enabled = me.data !== undefined;

  const query = useOutcome(
    [...administeredProjectsKey, userId],
    fetchAdministeredProjects,
    undefined,
    enabled,
    30_000,
  );

  const projectIds = query.data?.ok === true ? query.data.data.projectIds : EMPTY_PROJECT_IDS;
  const idSet = useMemo(() => new Set(projectIds), [projectIds]);

  const isProjectAdminOf = useCallback(
    (projectId: string | null | undefined): boolean =>
      projectId !== null && projectId !== undefined && projectId !== "" && idSet.has(projectId),
    [idSet],
  );

  const refetch = query.refetch;
  const refresh = useCallback((): void => {
    void refetch();
  }, [refetch]);

  return {
    projectIds,
    isProjectAdminOf,
    hasAnyAdministeredProject: projectIds.length > 0,
    loading: me.isPending || (enabled && query.isPending),
    loaded: enabled && query.data !== undefined,
    refresh,
  };
}

/**
 * 新建工程同事务自动晋升当前用户为该工程管理员（E1-S4）：
 * 本地立即并入缓存并标记失效，使侧栏 `/prod` 与页头「协作与权限」无需整页刷新即时出现。
 */
export function recordAdministeredProjectCreated(
  queryClient: QueryClient,
  userId: string | undefined,
  projectId: string,
): void {
  if (userId !== undefined && userId !== "") {
    queryClient.setQueryData<Outcome<AdministeredProjectsList>>(
      [...administeredProjectsKey, userId],
      (old) => {
        if (old === undefined || !old.ok) {
          return { ok: true, data: { projectIds: [projectId] } };
        }
        if (old.data.projectIds.includes(projectId)) return old;
        return {
          ok: true,
          data: { projectIds: [...old.data.projectIds, projectId].sort() },
        };
      },
    );
  }
  void queryClient.invalidateQueries({ queryKey: [...administeredProjectsKey] });
}
