import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { api, callApi, type Outcome } from "./api.ts";
import type { Explanation } from "./failure.ts";
import type { ProjectAccessUpdateResult } from "./project-acl.ts";
import { explainPortalFailure } from "./portal-entry-draft.ts";
import {
  portalAppsKey,
  prodAdminAppsKey,
  readAsUserPreview,
  writeAsUserPreview,
  type AppEntryConfig,
  type PortalApp,
  type PortalAppList,
  type ProdAdminApp,
  type ProdAdminAppList,
  type ResetPortalEntryResult,
  type UpsertPortalEntryResult,
} from "./portal.ts";
import { useCurrentUser, useExpireSession } from "./session.ts";
import { useOutcome } from "./use-endpoint.ts";

const fetchPortalApps = (): Promise<Outcome<PortalAppList>> =>
  callApi(() => api.GET("/api/v1/portal/apps"));

const fetchProdAdminApps = (): Promise<Outcome<ProdAdminAppList>> =>
  callApi(() => api.GET("/api/v1/portal/admin/apps"));

const putPortalAppEntry = (
  projectId: string,
  body: AppEntryConfig,
): Promise<Outcome<UpsertPortalEntryResult>> =>
  callApi(() =>
    api.PUT("/api/v1/portal/admin/apps/{projectId}", {
      params: { path: { projectId } },
      body,
    }),
  );

const deletePortalAppEntry = (projectId: string): Promise<Outcome<ResetPortalEntryResult>> =>
  callApi(() =>
    api.DELETE("/api/v1/portal/admin/apps/{projectId}", {
      params: { path: { projectId } },
    }),
  );

function failureOf<T>(outcome: Outcome<T> | undefined): Explanation | null {
  return outcome !== undefined && !outcome.ok
    ? explainPortalFailure(outcome.failure, outcome.details)
    : null;
}

/**
 * 应用大厅页 `/apps` 的取数与预览状态钩子（AP-13；2026-12-07 W2-P2-FE）。
 * 刷新失败时保留最近一次成功拿到的应用列表并常显 Notice（带 requestId），不把故障画成空态；
 * 管理员可在页头切换同源 nx_as_user=1 预览标记。
 */
export function usePortalAppsPage() {
  const me = useCurrentUser();
  const currentUserId = me.data?.id;
  const isAdmin = me.data?.isAdmin ?? false;

  const query = useOutcome([...portalAppsKey], fetchPortalApps);
  const [retainedApps, setRetainedApps] = useState<PortalApp[] | undefined>(undefined);
  const [asUserPreview, setAsUserPreview] = useState<boolean>(() => readAsUserPreview());

  // 切换账号时清掉上一个人留下的保留列表，并重新同步当前 cookie 标记。
  useEffect(() => {
    setRetainedApps(undefined);
    setAsUserPreview(readAsUserPreview());
  }, [currentUserId]);

  const queryData = query.data;
  useEffect(() => {
    if (queryData?.ok === true) {
      setRetainedApps(queryData.data.apps);
    }
  }, [queryData]);

  const apps = queryData?.ok === true ? queryData.data.apps : retainedApps;

  const toggleAsUserPreview = useCallback((next: boolean): void => {
    writeAsUserPreview(next);
    setAsUserPreview(next);
  }, []);

  const refetch = query.refetch;
  const refresh = useCallback((): void => {
    void refetch();
  }, [refetch]);

  return {
    isAdmin,
    apps,
    pending: query.isPending && apps === undefined,
    refreshing: query.isFetching,
    listFailure: failureOf(queryData),
    asUserPreview: isAdmin && asUserPreview,
    toggleAsUserPreview,
    refresh,
  };
}

export type PortalAppsPageModel = ReturnType<typeof usePortalAppsPage>;

export type PortalMutationResult = { ok: true } | { ok: false; failure: Explanation };

/**
 * 生产管理台 `/prod` 的取数与入口变更钩子（AP-14；2026-12-07 W2-P2-FE）。
 * 仅在管理员通过页面访问闸后挂载，确保非管理员访问 `/prod` 时发出零条管理请求。
 */
export function useProdAdminApps() {
  const queryClient = useQueryClient();
  const expire = useExpireSession();
  const me = useCurrentUser();
  const currentUserId = me.data?.id;

  const query = useOutcome([...prodAdminAppsKey], fetchProdAdminApps);
  const [retainedApps, setRetainedApps] = useState<ProdAdminApp[] | undefined>(undefined);

  useEffect(() => {
    setRetainedApps(undefined);
  }, [currentUserId]);

  const queryData = query.data;
  useEffect(() => {
    if (queryData?.ok === true) {
      setRetainedApps(queryData.data.apps);
    }
  }, [queryData]);

  const apps = queryData?.ok === true ? queryData.data.apps : retainedApps;

  const saveEntry = useCallback(
    async (projectId: string, config: AppEntryConfig): Promise<PortalMutationResult> => {
      const outcome = await putPortalAppEntry(projectId, config);
      if (!outcome.ok) {
        if (outcome.failure.code === "auth_required") {
          expire();
        }
        return { ok: false, failure: explainPortalFailure(outcome.failure, outcome.details) };
      }
      const { entry, resolvedEntryUrl } = outcome.data;
      setRetainedApps((current) =>
        current?.map((item) =>
          item.projectId === projectId ? { ...item, entry, resolvedEntryUrl } : item,
        ),
      );
      queryClient.setQueryData<Outcome<ProdAdminAppList>>([...prodAdminAppsKey], (old) =>
        old === undefined || !old.ok
          ? old
          : {
              ok: true,
              data: {
                apps: old.data.apps.map((item) =>
                  item.projectId === projectId ? { ...item, entry, resolvedEntryUrl } : item,
                ),
              },
            },
      );
      void queryClient.invalidateQueries({ queryKey: [...prodAdminAppsKey] });
      void queryClient.invalidateQueries({ queryKey: [...portalAppsKey] });
      return { ok: true };
    },
    [expire, queryClient],
  );

  const resetEntry = useCallback(
    async (projectId: string): Promise<PortalMutationResult> => {
      const outcome = await deletePortalAppEntry(projectId);
      if (!outcome.ok) {
        if (outcome.failure.code === "auth_required") {
          expire();
        }
        return { ok: false, failure: explainPortalFailure(outcome.failure, outcome.details) };
      }
      await queryClient.invalidateQueries({ queryKey: [...prodAdminAppsKey] });
      void queryClient.invalidateQueries({ queryKey: [...portalAppsKey] });
      return { ok: true };
    },
    [expire, queryClient],
  );

  const syncProjectAccess = useCallback(
    (projectId: string, updated: ProjectAccessUpdateResult): void => {
      const groupCount = updated.groupIds.length;
      const directUserCount = updated.userIds.length;
      const patchRow = (item: ProdAdminApp): ProdAdminApp =>
        item.projectId !== projectId
          ? item
          : {
              ...item,
              groupCount,
              directUserCount,
              zeroGroupWarning: item.deployed && groupCount === 0 && directUserCount === 0,
            };

      setRetainedApps((current) => current?.map(patchRow));
      queryClient.setQueryData<Outcome<ProdAdminAppList>>([...prodAdminAppsKey], (old) =>
        old === undefined || !old.ok
          ? old
          : { ok: true, data: { apps: old.data.apps.map(patchRow) } },
      );
      void queryClient.invalidateQueries({ queryKey: [...prodAdminAppsKey] });
      void queryClient.invalidateQueries({ queryKey: [...portalAppsKey] });
      void queryClient.invalidateQueries({ queryKey: ["projects", "access", projectId] });
    },
    [queryClient],
  );

  const refetch = query.refetch;
  const refresh = useCallback((): void => {
    void refetch();
  }, [refetch]);

  return {
    apps,
    pending: query.isPending && apps === undefined,
    refreshing: query.isFetching,
    listFailure: failureOf(queryData),
    saveEntry,
    resetEntry,
    syncProjectAccess,
    refresh,
  };
}

export type ProdAdminAppsModel = ReturnType<typeof useProdAdminApps>;
