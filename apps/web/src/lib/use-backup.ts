import { failureOf as clientFailureOf } from "@nexus/api-client";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, callApi, type Outcome } from "./api.ts";
import {
  BACKUP_POLL_MS,
  BACKUP_RUNS_LIMIT,
  backupRunDetailKey,
  backupRunsKey,
  backupStatusKey,
  buildBackupNameIndex,
  explainBackupFailure,
  extractRunningRunId,
  runDetailPollInterval,
  statusPollInterval,
  type BackupRun,
  type BackupRunDetail,
  type BackupRunList,
  type BackupStatus,
  type StartBackupResponse,
} from "./backup.ts";
import type { DataMapResponse } from "./data-map.ts";
import { detailsOf, NETWORK_FAILURE, type Explanation } from "./failure.ts";
import type { ProdAdminApp } from "./portal.ts";
import { useCurrentUser, useExpireSession } from "./session.ts";
import { useOutcome } from "./use-endpoint.ts";

const fetchBackupStatus = (): Promise<Outcome<BackupStatus>> =>
  callApi(() => api.GET("/api/v1/backups/status"));

const fetchBackupRuns = (): Promise<Outcome<BackupRunList>> =>
  callApi(() =>
    api.GET("/api/v1/backups/runs", {
      params: { query: { limit: BACKUP_RUNS_LIMIT } },
    }),
  );

const fetchBackupRunDetail = (runId: string): Promise<Outcome<BackupRunDetail>> =>
  callApi(() =>
    api.GET("/api/v1/backups/runs/{runId}", {
      params: { path: { runId } },
    }),
  );

const fetchDataMap = (): Promise<Outcome<DataMapResponse>> =>
  callApi(() => api.GET("/api/v1/data-map"));

type StartBackupOutcome =
  | { ok: true; data: StartBackupResponse }
  | {
      ok: false;
      failure: Explanation;
      authRequired: boolean;
      isConflict: boolean;
      conflictRunId: string | null;
    };

async function startBackupAll(): Promise<StartBackupOutcome> {
  let result;
  try {
    result = await api.POST("/api/v1/backups/run", {
      body: { scope: "all" },
    });
  } catch {
    return {
      ok: false,
      failure: explainBackupFailure(NETWORK_FAILURE),
      authRequired: false,
      isConflict: false,
      conflictRunId: null,
    };
  }
  if (result.data === undefined) {
    const failure = clientFailureOf(result);
    const details = detailsOf(result);
    const isConflict = failure.code === "backup_already_running";
    return {
      ok: false,
      failure: explainBackupFailure(failure, details),
      authRequired: failure.code === "auth_required",
      isConflict,
      conflictRunId: isConflict ? extractRunningRunId(result.error) : null,
    };
  }
  return { ok: true, data: result.data };
}

function backupFailureOf<T>(outcome: Outcome<T> | undefined): Explanation | null {
  return outcome !== undefined && !outcome.ok
    ? explainBackupFailure(outcome.failure, outcome.details)
    : null;
}

/**
 * 生产管理台「备份运维」面板取数、轮询与触发钩子（规格 BK-18；设计 P3「界面设计」，2026-12-07 W2-P3-FE）。
 * - 刷新失败（含 500）保留最近一次成功状态与历史记录并常显带 requestId 的 Notice；
 * - 备份运行中时每 3 秒轮询 `/api/v1/backups/status`、运行历史与当前运行详情，收场后自动停轮并刷新 `/data-map` 缓存；
 * - 仅在管理员通过 `/prod` 访问闸后挂载，保证非管理员零请求。
 */
export function useBackupOps(apps?: readonly ProdAdminApp[]) {
  const queryClient = useQueryClient();
  const expire = useExpireSession();
  const me = useCurrentUser();
  const currentUserId = me.data?.id;

  const [retainedStatus, setRetainedStatus] = useState<BackupStatus | undefined>(undefined);
  const [retainedRuns, setRetainedRuns] = useState<BackupRun[] | undefined>(undefined);
  const [trackingRunId, setTrackingRunId] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [triggerFailure, setTriggerFailure] = useState<Explanation | null>(null);

  useEffect(() => {
    setRetainedStatus(undefined);
    setRetainedRuns(undefined);
    setTrackingRunId(null);
    setTriggerFailure(null);
  }, [currentUserId]);

  const statusQuery = useOutcome(
    [...backupStatusKey],
    fetchBackupStatus,
    trackingRunId !== null ? BACKUP_POLL_MS : (query) => statusPollInterval(query.state.data, null),
  );

  const statusData = statusQuery.data;
  useEffect(() => {
    if (statusData?.ok === true) {
      setRetainedStatus(statusData.data);
    }
  }, [statusData]);

  const status = statusData?.ok === true ? statusData.data : retainedStatus;
  const serverRunningRunId = status?.runningRunId ?? null;
  const activeRunId = serverRunningRunId ?? trackingRunId;
  const isRunning = activeRunId !== null;

  const runsQuery = useOutcome(
    [...backupRunsKey],
    fetchBackupRuns,
    isRunning ? BACKUP_POLL_MS : false,
  );

  const runsData = runsQuery.data;
  useEffect(() => {
    if (runsData?.ok === true) {
      setRetainedRuns(runsData.data.runs);
    }
  }, [runsData]);

  const runs = runsData?.ok === true ? runsData.data.runs : retainedRuns;

  const activeRunQuery = useOutcome(
    activeRunId !== null ? backupRunDetailKey(activeRunId) : ["backup", "runs", "__idle__"],
    () => fetchBackupRunDetail(activeRunId ?? ""),
    (query) => runDetailPollInterval(query.state.data),
    activeRunId !== null,
  );

  // 名称索引：合并已加载的 portal 应用清单与只读 data-map 快照，避免在 prod 模式下触碰被屏蔽的 /api/v1/servers。
  const dataMapQuery = useOutcome(["data-map"], fetchDataMap, false, true, 30_000);
  const dataMapSnapshot = dataMapQuery.data?.ok === true ? dataMapQuery.data.data : undefined;
  const nameIndex = useMemo(
    () => buildBackupNameIndex(apps, dataMapSnapshot),
    [apps, dataMapSnapshot],
  );

  // 追踪手动发起的运行：一旦详情接口确认其已进入终态，立即停追并刷新状态、历史与数据地图缓存。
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
    void queryClient.invalidateQueries({ queryKey: [...backupStatusKey] });
    void queryClient.invalidateQueries({ queryKey: [...backupRunsKey] });
    void queryClient.invalidateQueries({ queryKey: ["data-map"] });
  }, [activeRunData, queryClient, trackingRunId]);

  // 监测后端上报的在跑编号由非空转为空（例如定时任务或其他标签页发起的备份刚刚收场）。
  const prevServerRunningRef = useRef<string | null>(null);
  useEffect(() => {
    const prev = prevServerRunningRef.current;
    prevServerRunningRef.current = serverRunningRunId;
    if (prev !== null && serverRunningRunId === null) {
      void queryClient.invalidateQueries({ queryKey: [...backupRunsKey] });
      void queryClient.invalidateQueries({ queryKey: backupRunDetailKey(prev) });
      void queryClient.invalidateQueries({ queryKey: ["data-map"] });
    }
  }, [queryClient, serverRunningRunId]);

  const statusRefetch = statusQuery.refetch;
  const runsRefetch = runsQuery.refetch;
  const dataMapRefetch = dataMapQuery.refetch;
  const activeRunRefetch = activeRunQuery.refetch;

  const refresh = useCallback((): void => {
    void statusRefetch();
    void runsRefetch();
    void dataMapRefetch();
    if (activeRunId !== null) void activeRunRefetch();
  }, [activeRunId, activeRunRefetch, dataMapRefetch, runsRefetch, statusRefetch]);

  const triggerAll = useCallback(async (): Promise<void> => {
    if (starting || isRunning) return;
    setStarting(true);
    setTriggerFailure(null);
    const result = await startBackupAll();
    setStarting(false);
    if (!result.ok) {
      if (result.authRequired) {
        expire();
        return;
      }
      setTriggerFailure(result.failure);
      // 409 冲突时立即同步一次状态与历史，使真实在跑任务立即切入轮询态。
      if (result.isConflict) {
        void statusRefetch();
        void runsRefetch();
      }
      return;
    }
    const startedId = result.data.run.id;
    setTrackingRunId(startedId);
    void queryClient.invalidateQueries({ queryKey: [...backupStatusKey] });
    void queryClient.invalidateQueries({ queryKey: [...backupRunsKey] });
    void queryClient.invalidateQueries({ queryKey: backupRunDetailKey(startedId) });
  }, [expire, isRunning, queryClient, runsRefetch, starting, statusRefetch]);

  const activeRun =
    activeRunId !== null && activeRunData?.ok === true ? activeRunData.data.run : null;

  return {
    status,
    statusPending: statusQuery.isPending && status === undefined,
    statusFailure: backupFailureOf(statusData),
    runs,
    runsPending: runsQuery.isPending && runs === undefined,
    runsFailure: backupFailureOf(runsData),
    refreshing: statusQuery.isFetching || runsQuery.isFetching,
    activeRun,
    isRunning,
    busy: starting || isRunning,
    triggerFailure,
    nameIndex,
    triggerAll,
    refresh,
  };
}

export type BackupOpsModel = ReturnType<typeof useBackupOps>;

/**
 * 展开某次备份运行明细的按需查询钩子（规格 BK-18）：
 * 仅在展开时发起 `GET /api/v1/backups/runs/{runId}`，运行中每 3 秒轮询，收场后自动停轮并保留上次好结果。
 */
export function useBackupRunDetail(runId: string, expanded: boolean) {
  const [retained, setRetained] = useState<BackupRunDetail | undefined>(undefined);

  useEffect(() => {
    setRetained(undefined);
  }, [runId]);

  const query = useOutcome(
    backupRunDetailKey(runId),
    () => fetchBackupRunDetail(runId),
    (current) => runDetailPollInterval(current.state.data),
    expanded,
  );

  const queryData = query.data;
  useEffect(() => {
    if (queryData?.ok === true) {
      setRetained(queryData.data);
    }
  }, [queryData]);

  const detail = queryData?.ok === true ? queryData.data : retained;
  const refetch = query.refetch;
  const retry = useCallback((): void => {
    void refetch();
  }, [refetch]);

  return {
    detail,
    pending: query.isPending && detail === undefined,
    failure: backupFailureOf(queryData),
    retry,
  };
}
