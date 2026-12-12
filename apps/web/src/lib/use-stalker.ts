import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, callApi, type Outcome } from "./api.ts";
import { faceModeQuery } from "./face-mode.ts";
import type { Explanation } from "./failure.ts";
import { displayNameOf, type Project } from "./projects.ts";
import { useCurrentUser, useExpireSession } from "./session.ts";
import {
  STALKER_POLL_MS,
  type CreateStalkerSubitemBody,
  type StalkerBreachCounts,
  type StalkerItem,
  type StalkerMarkovMetrics,
  type StalkerMyBallCounts,
  type StalkerStep,
  type StalkerViewTab,
} from "./stalker.ts";
import { useEndpoint, useOutcome } from "./use-endpoint.ts";
import { explainWave3Failure, outcomeFailureOf } from "./wave3-failure.ts";

/**
 * 「待我接球」侧栏徽标与主页面数据钩子（2026-12-11 T-0122，2026-12-12 T-0138 扩充违约二分计数与父子子单树）。
 * 侧栏徽标强制等待 faceModeQuery 落定且不为 "prod" 才启用，确保生产面 0 条研发治理请求。
 */

export const stalkerNavCountsKey: readonly string[] = ["stalker", "nav-my-ball"];
const STALKER_PAGE_POLL_MS = 10_000;

function useStickyValue<T>(outcome: Outcome<T> | undefined): T | undefined {
  const lastRef = useRef<T | undefined>(undefined);
  if (outcome?.ok === true) lastRef.current = outcome.data;
  return outcome?.ok === true ? outcome.data : lastRef.current;
}

export function useStalkerNavCounts() {
  const faceQuery = useQuery(faceModeQuery);
  const me = useCurrentUser();
  const userId = me.data?.id ?? "";
  const enabled = faceQuery.data !== undefined && faceQuery.data !== "prod" && userId !== "";

  return useOutcome(
    [...stalkerNavCountsKey, userId],
    () => callApi(() => api.GET("/api/v1/stalker/my-ball", { params: { query: { limit: 1 } } })),
    STALKER_POLL_MS,
    enabled,
  );
}

export function useStalkerPage() {
  const queryClient = useQueryClient();
  const me = useCurrentUser();
  const expire = useExpireSession();
  const userId = me.data?.id ?? "";
  const isSystemAdmin = me.data?.isAdmin === true;

  const [tab, setTab] = useState<StalkerViewTab>("my-ball");
  const [projectId, setProjectId] = useState("");
  const [activeOnly, setActiveOnly] = useState(true);
  const [drawerItemId, setDrawerItemId] = useState<string | null>(null);

  const projectQueryParam = projectId === "" ? {} : { projectId };

  const myBallQuery = useEndpoint(
    ["stalker", "my-ball", userId, projectId],
    () => api.GET("/api/v1/stalker/my-ball", { params: { query: projectQueryParam } }),
    STALKER_PAGE_POLL_MS,
    userId !== "",
  );

  const overdueQuery = useEndpoint(
    ["stalker", "overdue", userId, projectId],
    () => api.GET("/api/v1/stalker/overdue", { params: { query: projectQueryParam } }),
    STALKER_PAGE_POLL_MS,
    userId !== "" && tab === "overdue",
  );

  const itemsQuery = useEndpoint(
    ["stalker", "items", userId, projectId, activeOnly ? "active" : "all"],
    () =>
      api.GET("/api/v1/stalker/items", {
        params: { query: { ...projectQueryParam, activeOnly } },
      }),
    STALKER_PAGE_POLL_MS,
    userId !== "" && tab === "items",
  );

  const metricsQuery = useEndpoint(
    ["stalker", "metrics", userId, projectId],
    () => api.GET("/api/v1/stalker/metrics", { params: { query: projectQueryParam } }),
    STALKER_POLL_MS,
    userId !== "",
  );

  const projectsQuery = useEndpoint(["projects", "list"], () => api.GET("/api/v1/projects"));

  const detailQuery = useEndpoint(
    ["stalker", "detail", drawerItemId ?? ""],
    () =>
      api.GET("/api/v1/stalker/items/{itemId}", {
        params: { path: { itemId: drawerItemId ?? "" } },
      }),
    false,
    drawerItemId !== null,
  );

  useEffect(() => {
    if (projectId !== "" || userId === "" || myBallQuery.data?.ok !== true) return;
    const latest = myBallQuery.data.data;
    queryClient.setQueryData([...stalkerNavCountsKey, userId], {
      ok: true,
      data: { items: latest.items.slice(0, 1), counts: latest.counts },
    });
  }, [myBallQuery.data, projectId, queryClient, userId]);

  const myBallSticky = useStickyValue(myBallQuery.data);
  const overdueSticky = useStickyValue(overdueQuery.data);
  const itemsSticky = useStickyValue(itemsQuery.data);
  const metricsSticky = useStickyValue(metricsQuery.data);

  const projects: readonly Project[] =
    projectsQuery.data?.ok === true ? projectsQuery.data.data.projects : [];
  const projectNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) map.set(p.id, displayNameOf(p));
    return map;
  }, [projects]);

  const counts: StalkerMyBallCounts | undefined = myBallSticky?.counts;
  const currentItems: readonly StalkerItem[] | undefined =
    tab === "my-ball"
      ? myBallSticky?.items
      : tab === "overdue"
        ? overdueSticky?.items
        : itemsSticky?.items;

  const currentPending =
    tab === "my-ball"
      ? myBallQuery.isPending && myBallSticky === undefined
      : tab === "overdue"
        ? overdueQuery.isPending && overdueSticky === undefined
        : itemsQuery.isPending && itemsSticky === undefined;

  const currentFailure =
    tab === "my-ball"
      ? outcomeFailureOf(myBallQuery.data)
      : tab === "overdue"
        ? outcomeFailureOf(overdueQuery.data)
        : outcomeFailureOf(itemsQuery.data);

  const metrics: StalkerMarkovMetrics | undefined = metricsSticky?.metrics;
  const breachCounts: StalkerBreachCounts | undefined =
    metricsSticky !== undefined &&
    typeof metricsSticky.unacceptedTimeoutCount === "number" &&
    typeof metricsSticky.pledgeBreachCount === "number"
      ? {
          unacceptedTimeoutCount: metricsSticky.unacceptedTimeoutCount,
          pledgeBreachCount: metricsSticky.pledgeBreachCount,
        }
      : undefined;

  const detailData = detailQuery.data?.ok === true ? detailQuery.data.data : undefined;
  const detailItem: StalkerItem | undefined = detailData?.item;
  const detailSteps: readonly StalkerStep[] = detailData?.steps ?? [];
  const detailParent: StalkerItem | null = detailData?.parent ?? null;
  const detailSubitems: readonly StalkerItem[] = detailData?.subitems ?? [];

  const createSubitem = useCallback(
    async (
      parentItemId: string,
      body: CreateStalkerSubitemBody,
    ): Promise<
      { ok: true; item: StalkerItem; parent: StalkerItem } | { ok: false; failure: Explanation }
    > => {
      const res = await callApi(() =>
        api.POST("/api/v1/stalker/items/{itemId}/subitems", {
          params: { path: { itemId: parentItemId } },
          body,
        }),
      );
      if (!res.ok) {
        if (res.failure.code === "auth_required") expire();
        return { ok: false, failure: explainWave3Failure(res.failure, res.details) };
      }
      await queryClient.invalidateQueries({ queryKey: ["stalker"] });
      return { ok: true, item: res.data.item, parent: res.data.parent };
    },
    [expire, queryClient],
  );

  const settleSubitem = useCallback(
    async (subitem: StalkerItem): Promise<{ ok: true } | { ok: false; failure: Explanation }> => {
      const stamp = `${subitem.id}:${String(Date.now())}`;
      if (subitem.matrixState === "query" || subitem.matrixState === "pledge") {
        const rep = await callApi(() =>
          api.POST("/api/v1/stalker/steps", {
            body: {
              correlationKey: subitem.correlationKey,
              ...(subitem.projectId === null ? {} : { projectId: subitem.projectId }),
              toState: "report",
              direction: "peer",
              summary: "子事务答复已提交客观事实汇报",
              idempotencyKey: `ui-settle-report:${stamp}`,
            },
          }),
        );
        if (!rep.ok) {
          if (rep.failure.code === "auth_required") expire();
          return { ok: false, failure: explainWave3Failure(rep.failure, rep.details) };
        }
      }
      const res = await callApi(() =>
        api.POST("/api/v1/stalker/steps", {
          body: {
            correlationKey: subitem.correlationKey,
            ...(subitem.projectId === null ? {} : { projectId: subitem.projectId }),
            toState: "declare",
            direction: "down",
            resolution: "completed",
            summary: "子单已核验办结并宣告封存",
            idempotencyKey: `ui-settle-declare:${stamp}`,
          },
        }),
      );
      if (!res.ok) {
        if (res.failure.code === "auth_required") expire();
        return { ok: false, failure: explainWave3Failure(res.failure, res.details) };
      }
      await queryClient.invalidateQueries({ queryKey: ["stalker"] });
      return { ok: true };
    },
    [expire, queryClient],
  );

  const refresh = useCallback((): void => {
    void queryClient.invalidateQueries({ queryKey: ["stalker"] });
    void queryClient.invalidateQueries({ queryKey: ["projects", "list"] });
  }, [queryClient]);

  return {
    isSystemAdmin,
    tab,
    setTab,
    projectId,
    setProjectId,
    activeOnly,
    setActiveOnly,
    projects,
    projectNames,
    counts,
    items: currentItems,
    pending: currentPending,
    listFailure: currentFailure,
    metrics,
    breachCounts,
    metricsPending: metricsQuery.isPending && metricsSticky === undefined,
    metricsFailure: outcomeFailureOf(metricsQuery.data),
    drawerItemId,
    openDrawer: (id: string) => setDrawerItemId(id),
    closeDrawer: () => setDrawerItemId(null),
    detailItem,
    detailSteps,
    detailParent,
    detailSubitems,
    detailPending: detailQuery.isPending,
    detailFailure: drawerItemId === null ? null : outcomeFailureOf(detailQuery.data),
    createSubitem,
    settleSubitem,
    refresh,
  };
}

export type StalkerPageModel = ReturnType<typeof useStalkerPage>;
