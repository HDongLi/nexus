import { failureOf as clientFailureOf } from "@nexus/api-client";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, callApi, type Outcome } from "./api.ts";
import type { BackupNameIndex } from "./backup.ts";
import {
  CAPABILITIES_STALE_MS,
  DR_POLL_MS,
  DR_RUNS_LIMIT,
  drRunDetailKey,
  drRunDetailPollInterval,
  drRunsKey,
  drStatusKey,
  drStatusPollInterval,
  explainDrExtensionFailure,
  extensionCapabilitiesKey,
  extractDrRunningRunId,
  uptimeStatusKey,
  type DrRun,
  type DrRunDetail,
  type DrRunList,
  type DrStatus,
  type ExtensionCapabilities,
  type StartDrRunRequest,
  type StartDrRunResponse,
  type UptimeStatus,
} from "./dr-extension.ts";
import { detailsOf, NETWORK_FAILURE, type Explanation } from "./failure.ts";
import { useCurrentUser, useExpireSession } from "./session.ts";
import { useOutcome } from "./use-endpoint.ts";

const fetchCapabilities = (): Promise<Outcome<ExtensionCapabilities>> =>
  callApi(() => api.GET("/api/v1/extensions/capabilities"));

const fetchDrStatus = (): Promise<Outcome<DrStatus>> => callApi(() => api.GET("/api/v1/dr/status"));

const fetchDrRuns = (): Promise<Outcome<DrRunList>> =>
  callApi(() => api.GET("/api/v1/dr/runs", { params: { query: { limit: DR_RUNS_LIMIT } } }));

const fetchDrRunDetail = (runId: string): Promise<Outcome<DrRunDetail>> =>
  callApi(() => api.GET("/api/v1/dr/runs/{runId}", { params: { path: { runId } } }));

const fetchUptimeStatus = (refresh: boolean): Promise<Outcome<UptimeStatus>> =>
  callApi(() =>
    api.GET("/api/v1/extensions/uptime/status", {
      params: { query: refresh ? { refresh: "true" } : {} },
    }),
  );

type StartDrOutcome =
  | { ok: true; data: StartDrRunResponse }
  | {
      ok: false;
      failure: Explanation;
      authRequired: boolean;
      isAlreadyRunning: boolean;
      conflictRunId: string | null;
    };

async function startDrRun(body: StartDrRunRequest = {}): Promise<StartDrOutcome> {
  let result;
  try {
    result = await api.POST("/api/v1/dr/runs", { body });
  } catch {
    return {
      ok: false,
      failure: explainDrExtensionFailure(NETWORK_FAILURE),
      authRequired: false,
      isAlreadyRunning: false,
      conflictRunId: null,
    };
  }
  if (result.data === undefined) {
    const failure = clientFailureOf(result);
    const isAlreadyRunning = failure.code === "dr_already_running";
    return {
      ok: false,
      failure: explainDrExtensionFailure(failure, detailsOf(result)),
      authRequired: failure.code === "auth_required",
      isAlreadyRunning,
      conflictRunId: isAlreadyRunning ? extractDrRunningRunId(result.error) : null,
    };
  }
  return { ok: true, data: result.data };
}

function drFailureOf<T>(outcome: Outcome<T> | undefined): Explanation | null {
  return outcome !== undefined && !outcome.ok
    ? explainDrExtensionFailure(outcome.failure, outcome.details)
    : null;
}

/** 刷新失败时保留上一次成功快照；切账号或换查询目标时自动清零，防止串台。 */
function useRetained<T>(outcome: Outcome<T> | undefined, resetKey: unknown): T | undefined {
  const [retained, setRetained] = useState<T | undefined>(undefined);
  useEffect(() => {
    setRetained(undefined);
  }, [resetKey]);
  useEffect(() => {
    if (outcome?.ok === true) setRetained(outcome.data);
  }, [outcome]);
  return outcome?.ok === true ? outcome.data : retained;
}

/**
 * 定制扩展能力发现钩子（规格 DR-07、DR-19；设计 P6 §4.1，2026-12-07 W5-P6-FE）。
 * 仅在管理员通过 /prod 访问闸后挂载；未启用或拉取中时返回 drEnabled=false / uptimeEnabled=false，
 * 保证零请求发往未挂载的 /api/v1/dr/* 与 /api/v1/extensions/uptime/status。
 */
export function useExtensionCapabilities() {
  const currentUserId = useCurrentUser().data?.id;
  const query = useOutcome(
    [...extensionCapabilitiesKey],
    fetchCapabilities,
    false,
    true,
    CAPABILITIES_STALE_MS,
  );
  const capabilities = useRetained(query.data, currentUserId);
  const refetch = query.refetch;
  const refresh = useCallback((): void => {
    void refetch();
  }, [refetch]);

  return {
    capabilities,
    drEnabled: capabilities?.dr.enabled === true,
    uptimeEnabled: capabilities?.uptime.enabled === true,
    pending: query.isPending && capabilities === undefined,
    failure: drFailureOf(query.data),
    refresh,
  };
}

/**
 * 生产管理台「异地容灾」面板取数、3 秒轮询与手动推云触发钩子（规格 DR-19；设计 P6 §4.2，2026-12-07 W5-P6-FE）。
 * - 仅在 enabled === true 时发出 /api/v1/dr/* 请求；
 * - 刷新失败（含 500）保留上次成功状态与历史快照并常显带 requestId 的 Notice；
 * - 推云运行中每 3 秒轮询状态、历史与当前运行详情，收场后自动停轮；
 * - 409 dr_already_running 自动同步在跑编号并切入轮询。
 */
export function useDrOps(nameIndex: BackupNameIndex, enabled = true) {
  const queryClient = useQueryClient();
  const expire = useExpireSession();
  const currentUserId = useCurrentUser().data?.id;

  const [trackingRunId, setTrackingRunId] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [triggerFailure, setTriggerFailure] = useState<Explanation | null>(null);

  useEffect(() => {
    setTrackingRunId(null);
    setTriggerFailure(null);
  }, [currentUserId]);

  const statusQuery = useOutcome(
    [...drStatusKey],
    fetchDrStatus,
    enabled
      ? trackingRunId !== null
        ? DR_POLL_MS
        : (query) => drStatusPollInterval(query.state.data, null)
      : false,
    enabled,
  );
  const status = useRetained(statusQuery.data, currentUserId);
  const serverRunningRunId = status?.runningRunId ?? null;
  const activeRunId = enabled ? (serverRunningRunId ?? trackingRunId) : null;
  const isRunning = activeRunId !== null;

  const runsQuery = useOutcome(
    [...drRunsKey],
    fetchDrRuns,
    enabled && isRunning ? DR_POLL_MS : false,
    enabled,
  );
  const runs = useRetained(runsQuery.data, currentUserId)?.runs;

  const activeRunQuery = useOutcome(
    activeRunId !== null ? drRunDetailKey(activeRunId) : ["dr-extension", "dr", "runs", "__idle__"],
    () => fetchDrRunDetail(activeRunId ?? ""),
    (query) => drRunDetailPollInterval(query.state.data),
    enabled && activeRunId !== null,
  );

  // 追踪本页手动发起或 409 同步的运行：详情确认进入终态后立即停追并刷新状态与历史。
  const activeRunData = activeRunQuery.data;
  useEffect(() => {
    if (trackingRunId === null || activeRunData === undefined) return;
    const settled =
      (activeRunData.ok &&
        activeRunData.data.run.id === trackingRunId &&
        activeRunData.data.run.status !== "running") ||
      (!activeRunData.ok && activeRunData.failure.status === 404);
    if (!settled) return;
    setTrackingRunId(null);
    void queryClient.invalidateQueries({ queryKey: [...drStatusKey] });
    void queryClient.invalidateQueries({ queryKey: [...drRunsKey] });
  }, [activeRunData, queryClient, trackingRunId]);

  // 监测后端上报的在跑编号由非空转为空（例如其他标签页发起的推送刚刚收场）。
  const prevServerRunningRef = useRef<string | null>(null);
  useEffect(() => {
    const prev = prevServerRunningRef.current;
    prevServerRunningRef.current = serverRunningRunId;
    if (prev !== null && serverRunningRunId === null) {
      void queryClient.invalidateQueries({ queryKey: [...drRunsKey] });
      void queryClient.invalidateQueries({ queryKey: drRunDetailKey(prev) });
    }
  }, [queryClient, serverRunningRunId]);

  const statusRefetch = statusQuery.refetch;
  const runsRefetch = runsQuery.refetch;
  const activeRunRefetch = activeRunQuery.refetch;

  const refresh = useCallback((): void => {
    if (!enabled) return;
    void statusRefetch();
    void runsRefetch();
    if (activeRunId !== null) void activeRunRefetch();
  }, [activeRunId, activeRunRefetch, enabled, runsRefetch, statusRefetch]);

  const triggerRun = useCallback(
    async (options?: StartDrRunRequest): Promise<void> => {
      if (!enabled || starting || isRunning) return;
      setStarting(true);
      setTriggerFailure(null);
      const result = await startDrRun(options);
      setStarting(false);
      if (!result.ok) {
        if (result.authRequired) {
          expire();
          return;
        }
        setTriggerFailure(result.failure);
        if (result.isAlreadyRunning) {
          if (result.conflictRunId !== null) setTrackingRunId(result.conflictRunId);
          void statusRefetch();
          void runsRefetch();
        }
        return;
      }
      const startedRun = result.data.run;
      setTrackingRunId(startedRun.id);
      queryClient.setQueryData<Outcome<DrRunDetail>>(
        drRunDetailKey(startedRun.id),
        (old) => old ?? { ok: true, data: { run: startedRun, items: [] } },
      );
      void queryClient.invalidateQueries({ queryKey: [...drStatusKey] });
      void queryClient.invalidateQueries({ queryKey: [...drRunsKey] });
      void queryClient.invalidateQueries({ queryKey: drRunDetailKey(startedRun.id) });
    },
    [enabled, expire, isRunning, queryClient, runsRefetch, starting, statusRefetch],
  );

  const activeRun: DrRun | null =
    activeRunId !== null
      ? activeRunData?.ok === true
        ? activeRunData.data.run
        : status?.lastRun?.id === activeRunId
          ? status.lastRun
          : null
      : null;

  return {
    status,
    statusPending: enabled && statusQuery.isPending && status === undefined,
    statusFailure: drFailureOf(statusQuery.data),
    runs,
    runsPending: enabled && runsQuery.isPending && runs === undefined,
    runsFailure: drFailureOf(runsQuery.data),
    refreshing: statusQuery.isFetching || runsQuery.isFetching,
    activeRun,
    isRunning,
    busy: starting || isRunning,
    triggerFailure,
    nameIndex,
    triggerRun,
    refresh,
  };
}

export type DrOpsModel = ReturnType<typeof useDrOps>;

/**
 * 展开某次异地容灾推送明细的按需查询钩子（规格 DR-19）：
 * 仅在展开时发起 `GET /api/v1/dr/runs/{runId}`，运行中每 3 秒轮询，收场后自动停轮并保留上次好结果。
 */
export function useDrRunDetail(runId: string, expanded: boolean) {
  const query = useOutcome(
    drRunDetailKey(runId),
    () => fetchDrRunDetail(runId),
    (current) => drRunDetailPollInterval(current.state.data),
    expanded,
  );
  const detail = useRetained(query.data, runId);
  const refetch = query.refetch;
  const retry = useCallback((): void => {
    void refetch();
  }, [refetch]);

  return {
    detail,
    pending: query.isPending && detail === undefined,
    failure: drFailureOf(query.data),
    retry,
  };
}

/**
 * 生产管理台「存活监控」面板取数与手动强制刷新钩子（规格 DR-16、DR-19；设计 P6 §4.3，2026-12-07 W5-P6-FE）。
 * - 仅在 enabled === true 时请求 `/api/v1/extensions/uptime/status`；零后台轮询定时器；
 * - forceRefresh() 发送 `?refresh=true` 绕过服务端新鲜缓存，刷新失败保留上次好快照。
 */
export function useUptimeStatus(enabled = true) {
  const queryClient = useQueryClient();
  const expire = useExpireSession();
  const href = useLocation({ select: (location) => location.href });
  const currentUserId = useCurrentUser().data?.id;
  const [manualRefreshing, setManualRefreshing] = useState(false);

  const query = useOutcome([...uptimeStatusKey], () => fetchUptimeStatus(false), false, enabled);
  const status = useRetained(query.data, currentUserId);
  const refetch = query.refetch;

  const refresh = useCallback((): void => {
    if (!enabled) return;
    void refetch();
  }, [enabled, refetch]);

  const forceRefresh = useCallback(async (): Promise<void> => {
    if (!enabled || manualRefreshing) return;
    setManualRefreshing(true);
    try {
      const outcome = await fetchUptimeStatus(true);
      if (!outcome.ok && outcome.failure.code === "auth_required") {
        expire(href);
        return;
      }
      queryClient.setQueryData<Outcome<UptimeStatus>>([...uptimeStatusKey], outcome);
    } finally {
      setManualRefreshing(false);
    }
  }, [enabled, expire, href, manualRefreshing, queryClient]);

  return {
    status,
    pending: enabled && query.isPending && status === undefined,
    refreshing: query.isFetching || manualRefreshing,
    failure: drFailureOf(query.data),
    refresh,
    forceRefresh,
  };
}

export type UptimeStatusModel = ReturnType<typeof useUptimeStatus>;
