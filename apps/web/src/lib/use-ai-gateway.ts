import type { CallResult } from "@nexus/api-client";
import { useQueryClient, type Query } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AI_GATEWAY_POLL_MS,
  type AiGatewayConfig,
  type AiGatewayHealth,
  type AiGatewayUsageRecord,
  type CreateAiGatewayAppBody,
  type CreateAiGatewayProviderBody,
  type DiscoverModelsBody,
  type ProbeRouteBody,
  type UpdateAiGatewayAppBody,
  type UpdateAiGatewayConfigBody,
  type UpdateAiGatewayProviderBody,
  type UpsertAiGatewayRouteBody,
  type UsageDaysOption,
} from "./ai-gateway.ts";
import { api, callApi, type Outcome } from "./api.ts";
import { explainFailure, type Explanation } from "./failure.ts";
import { useExpireSession } from "./session.ts";
import { useEndpoint, useOutcome } from "./use-endpoint.ts";

/**
 * AI 网关管理页的数据获取、轮询与写动作（设计 P5「前端文件拆分」，2026-12-07 W2-P5-FE）。
 * 刷新遇 500/网络失败时保留已有视图数据并常显带请求号的 Notice，不退回「加载中…」（规格 GW-55）。
 */

export const aiGatewayHealthKey: string[] = ["ai-gateway", "health"];
export const aiGatewayConfigKey: string[] = ["ai-gateway", "config"];
export const aiGatewayProvidersKey: string[] = ["ai-gateway", "providers"];
export const aiGatewayRoutesKey: string[] = ["ai-gateway", "routes"];
export const aiGatewayAppsKey: string[] = ["ai-gateway", "apps"];
const projectsListKey: string[] = ["projects", "list"];
const TOPO_KEYS = [
  aiGatewayConfigKey,
  aiGatewayProvidersKey,
  aiGatewayRoutesKey,
  aiGatewayHealthKey,
] as const;
const PROVIDER_KEYS = [aiGatewayProvidersKey, aiGatewayHealthKey] as const;

export interface FetchNotice {
  explanation: Explanation;
  requestId?: string;
}

function fetchNoticeOf<T>(outcome: Outcome<T> | undefined): FetchNotice | null {
  if (outcome === undefined || outcome.ok) return null;
  const explanation = explainFailure(outcome.failure, outcome.details);
  const requestId =
    outcome.failure.status > 0 && outcome.failure.requestId !== "unknown"
      ? outcome.failure.requestId
      : explanation.requestId;
  return requestId === undefined ? { explanation } : { explanation, requestId };
}

/** 保留最近一次成功回包，刷新失败时继续显示旧视图并同时暴露失败提示。 */
function useSticky<T>(outcome: Outcome<T> | undefined): {
  data: T | undefined;
  failure: FetchNotice | null;
} {
  const lastGood = useRef<T | undefined>(undefined);
  if (outcome?.ok === true) lastGood.current = outcome.data;
  return {
    data: outcome?.ok === true ? outcome.data : lastGood.current,
    failure: fetchNoticeOf(outcome),
  };
}

function useAuthedSend() {
  const expire = useExpireSession();
  const queryClient = useQueryClient();
  const send = useCallback(
    async <T>(
      call: () => Promise<CallResult & { data?: T }>,
      invalidateKeys: readonly (readonly string[])[] = [],
    ): Promise<Outcome<T> | null> => {
      const result = await callApi(call);
      if (!result.ok && result.failure.code === "auth_required") {
        expire();
        return null;
      }
      if (result.ok) {
        for (const queryKey of invalidateKeys) void queryClient.invalidateQueries({ queryKey });
      }
      return result;
    },
    [expire, queryClient],
  );
  return { send, queryClient };
}

const fetchHealth = () => callApi(() => api.GET("/api/v1/ai-gateway/health"));

/** 侧栏 60 秒轮询健康快照；仅由管理员挂载的 AiGatewayNavBadge 调用（规格 GW-52）。 */
export function useAiGatewayHealth(
  refetchInterval:
    | number
    | false
    | ((query: Query<Outcome<{ health: AiGatewayHealth }>>) => number | false) = AI_GATEWAY_POLL_MS,
) {
  return useOutcome(aiGatewayHealthKey, fetchHealth, refetchInterval);
}

/** 管理页主状态：总配置、供应商、路由与健康快照（仅管理员页面挂载）。 */
export function useAiGatewayPage() {
  const { send, queryClient } = useAuthedSend();

  const healthQuery = useAiGatewayHealth((q) => {
    const h = q.state.data?.ok === true ? q.state.data.data.health : undefined;
    return h !== undefined && h.overall === "unknown" ? 2000 : 15_000;
  });
  const configQuery = useEndpoint(aiGatewayConfigKey, () => api.GET("/api/v1/ai-gateway/config"));
  const providersQuery = useEndpoint(aiGatewayProvidersKey, () =>
    api.GET("/api/v1/ai-gateway/providers"),
  );
  const routesQuery = useEndpoint(aiGatewayRoutesKey, () => api.GET("/api/v1/ai-gateway/routes"));

  const health = useSticky(healthQuery.data);
  const config = useSticky(configQuery.data);
  const providers = useSticky(providersQuery.data);
  const routes = useSticky(routesQuery.data);

  const patchConfig = useCallback(
    async (body: UpdateAiGatewayConfigBody) => {
      const res = await send(() => api.PATCH("/api/v1/ai-gateway/config", { body }), TOPO_KEYS);
      if (res?.ok === true) {
        const next: Outcome<{ config: AiGatewayConfig }> = { ok: true, data: res.data };
        queryClient.setQueryData<Outcome<{ config: AiGatewayConfig }>>(aiGatewayConfigKey, next);
      }
      return res;
    },
    [queryClient, send],
  );
  const createProvider = useCallback(
    (body: CreateAiGatewayProviderBody) =>
      send(() => api.POST("/api/v1/ai-gateway/providers", { body }), PROVIDER_KEYS),
    [send],
  );
  const updateProvider = useCallback(
    (providerId: string, body: UpdateAiGatewayProviderBody) =>
      send(
        () =>
          api.PATCH("/api/v1/ai-gateway/providers/{providerId}", {
            params: { path: { providerId } },
            body,
          }),
        [aiGatewayProvidersKey, aiGatewayRoutesKey, aiGatewayHealthKey],
      ),
    [send],
  );
  const deleteProvider = useCallback(
    (providerId: string) =>
      send(
        () =>
          api.DELETE("/api/v1/ai-gateway/providers/{providerId}", {
            params: { path: { providerId } },
          }),
        PROVIDER_KEYS,
      ),
    [send],
  );
  const discoverModels = useCallback(
    (body: DiscoverModelsBody) =>
      send(() => api.POST("/api/v1/ai-gateway/providers/discover-models", { body })),
    [send],
  );
  const upsertRoute = useCallback(
    (capability: string, body: UpsertAiGatewayRouteBody) =>
      send(
        () =>
          api.PUT("/api/v1/ai-gateway/routes/{capability}", {
            params: { path: { capability } },
            body,
          }),
        TOPO_KEYS,
      ),
    [send],
  );
  const deleteRoute = useCallback(
    (capability: string) =>
      send(
        () =>
          api.DELETE("/api/v1/ai-gateway/routes/{capability}", {
            params: { path: { capability } },
          }),
        TOPO_KEYS,
      ),
    [send],
  );
  const probeRoute = useCallback(
    (body: ProbeRouteBody) => send(() => api.POST("/api/v1/ai-gateway/routes/probe", { body })),
    [send],
  );
  const refreshAll = useCallback(
    () => void queryClient.invalidateQueries({ queryKey: ["ai-gateway"] }),
    [queryClient],
  );

  return {
    health: health.data?.health,
    healthPending: healthQuery.isPending,
    healthFailure: health.failure,
    config: config.data?.config,
    configPending: configQuery.isPending,
    configFailure: config.failure,
    providers: providers.data?.providers,
    providersPending: providersQuery.isPending,
    providersFailure: providers.failure,
    routesData: routes.data,
    routesPending: routesQuery.isPending,
    routesFailure: routes.failure,
    patchConfig,
    createProvider,
    updateProvider,
    deleteProvider,
    discoverModels,
    upsertRoute,
    deleteRoute,
    probeRoute,
    refreshAll,
  };
}

export type AiGatewayPageModel = ReturnType<typeof useAiGatewayPage>;

export interface UsageFilters {
  days: UsageDaysOption;
  appSlug: string;
  capability: string;
  outcome: "" | "ok" | "error";
}

const RECORDS_PAGE_LIMIT = 20;

function recordsQueryOf(filters: UsageFilters, beforeId?: number) {
  return {
    limit: RECORDS_PAGE_LIMIT,
    ...(beforeId === undefined ? {} : { beforeId }),
    ...(filters.appSlug === "" ? {} : { appSlug: filters.appSlug }),
    ...(filters.capability === "" ? {} : { capability: filters.capability }),
    ...(filters.outcome === "" ? {} : { outcome: filters.outcome }),
  };
}

/** 「应用与用量」页签状态：应用令牌、工程候选、用量汇总与游标分页近期明细。 */
export function useAiGatewayAppsUsage() {
  const { send } = useAuthedSend();
  const [filters, setFilters] = useState<UsageFilters>({
    days: 7,
    appSlug: "",
    capability: "",
    outcome: "",
  });

  const appsQuery = useEndpoint(aiGatewayAppsKey, () => api.GET("/api/v1/ai-gateway/apps"));
  const projectsQuery = useEndpoint(projectsListKey, () => api.GET("/api/v1/projects"));

  const usageQuery = useEndpoint(
    ["ai-gateway", "usage", String(filters.days), filters.appSlug, filters.capability],
    () =>
      api.GET("/api/v1/ai-gateway/usage", {
        params: {
          query: {
            days: filters.days,
            ...(filters.appSlug === "" ? {} : { appSlug: filters.appSlug }),
            ...(filters.capability === "" ? {} : { capability: filters.capability }),
          },
        },
      }),
  );

  const recordsQuery = useEndpoint(
    ["ai-gateway", "usage-records", filters.appSlug, filters.capability, filters.outcome],
    () =>
      api.GET("/api/v1/ai-gateway/usage/records", {
        params: { query: recordsQueryOf(filters) },
      }),
  );

  const apps = useSticky(appsQuery.data);
  const usage = useSticky(usageQuery.data);
  const firstPage = useSticky(recordsQuery.data);

  const [extraRecords, setExtraRecords] = useState<AiGatewayUsageRecord[]>([]);
  const [extraCursor, setExtraCursor] = useState<{
    nextBeforeId: number | null;
    hasMore: boolean;
  } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreFailure, setMoreFailure] = useState<FetchNotice | null>(null);

  useEffect(() => {
    setExtraRecords([]);
    setExtraCursor(null);
    setMoreFailure(null);
  }, [filters.appSlug, filters.capability, filters.outcome, recordsQuery.dataUpdatedAt]);

  const nextBeforeId =
    extraCursor !== null ? extraCursor.nextBeforeId : (firstPage.data?.nextBeforeId ?? null);
  const hasMore = extraCursor !== null ? extraCursor.hasMore : (firstPage.data?.hasMore ?? false);

  const loadMore = useCallback(async () => {
    if (loadingMore || !hasMore || nextBeforeId === null) return;
    setLoadingMore(true);
    setMoreFailure(null);
    const res = await send(() =>
      api.GET("/api/v1/ai-gateway/usage/records", {
        params: { query: recordsQueryOf(filters, nextBeforeId) },
      }),
    );
    setLoadingMore(false);
    if (res === null) return;
    if (!res.ok) {
      setMoreFailure(fetchNoticeOf(res));
      return;
    }
    setExtraRecords((prev) => {
      const seen = new Set(prev.map((r) => r.id));
      return [...prev, ...res.data.records.filter((r) => !seen.has(r.id))];
    });
    setExtraCursor({ nextBeforeId: res.data.nextBeforeId, hasMore: res.data.hasMore });
  }, [filters, hasMore, loadingMore, nextBeforeId, send]);

  const records = useMemo(() => {
    const head = firstPage.data?.records ?? [];
    if (extraRecords.length === 0) return head;
    const seen = new Set(head.map((r) => r.id));
    return [...head, ...extraRecords.filter((r) => !seen.has(r.id))];
  }, [firstPage.data, extraRecords]);

  const createApp = useCallback(
    (body: CreateAiGatewayAppBody) =>
      send(() => api.POST("/api/v1/ai-gateway/apps", { body }), [aiGatewayAppsKey]),
    [send],
  );
  const updateApp = useCallback(
    (appId: string, body: UpdateAiGatewayAppBody) =>
      send(
        () => api.PATCH("/api/v1/ai-gateway/apps/{appId}", { params: { path: { appId } }, body }),
        [aiGatewayAppsKey],
      ),
    [send],
  );
  const rotateAppToken = useCallback(
    (appId: string) =>
      send(
        () => api.POST("/api/v1/ai-gateway/apps/{appId}/rotate", { params: { path: { appId } } }),
        [aiGatewayAppsKey],
      ),
    [send],
  );
  const revokeApp = useCallback(
    (appId: string) =>
      send(
        () => api.DELETE("/api/v1/ai-gateway/apps/{appId}", { params: { path: { appId } } }),
        [aiGatewayAppsKey],
      ),
    [send],
  );

  return {
    filters,
    setFilters,
    apps: apps.data?.apps,
    appsPending: appsQuery.isPending,
    appsFailure: apps.failure,
    projects: projectsQuery.data?.ok === true ? projectsQuery.data.data.projects : undefined,
    usage: usage.data,
    usagePending: usageQuery.isPending,
    usageFailure: usage.failure,
    records,
    recordsLoaded: firstPage.data !== undefined,
    recordsPending: recordsQuery.isPending,
    recordsFailure: firstPage.failure,
    hasMore,
    loadingMore,
    moreFailure,
    loadMore,
    createApp,
    updateApp,
    rotateAppToken,
    revokeApp,
  };
}

export type AiGatewayAppsUsageModel = ReturnType<typeof useAiGatewayAppsUsage>;
