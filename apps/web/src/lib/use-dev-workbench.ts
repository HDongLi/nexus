import { useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type Outcome } from "./api.ts";
import { dataJobsKeys } from "./data-jobs.ts";
import { DATA_MAP_POLL_MS } from "./data-map.ts";
import { bindingsKey, fetchBindings } from "./deploy.ts";
import {
  buildWorkbenchProjects,
  projectReceiptsOf,
  resolveSelectedProjectId,
  summarizeWorkbench,
  unreadReceiptsByProject,
} from "./dev-workbench.ts";
import { explainFailure, type Explanation } from "./failure.ts";
import type { Project, ProjectList } from "./projects.ts";
import { upsertTask, type EnqueueResult, type QueueTaskList } from "./queue.ts";
import { useEndpoint, useOutcome } from "./use-endpoint.ts";
import { feedbackCountsKey } from "./use-feedback.ts";
import { useReceiptInbox } from "./use-receipt-inbox.ts";

/**
 * 开发者工作台（`/dev`）的数据编排钩子（Phase 2A D1，DW-08、DW-13、DW-14、DW-15，2026-12-07）：
 * - 全局态势 4 源 + 全局单实例回执收件箱，全部复用既有查询缓存键；
 * - 单工程聚焦 4 源严格受 enabled: selectedId !== null 约束，切换工程时旧工程轮询立即停止（零 N+1）；
 * - 每个数据源独立保留 lastGood 快照，轮询失败仅在该区块常显错误与请求号，不清空已有数据。
 */

const FAST_POLL_MS = 5_000;
const SLOW_POLL_MS = 15_000;

export interface StickySource<T> {
  /** 本轮成功取新数据，本轮失败沿用最近一次同 scope 的成功快照（DW-13）。 */
  data: T | null;
  /** 本轮失败的中文说明与请求号；成功或首次加载中为 null。 */
  failure: Explanation | null;
  /** 既没有可用快照也没有失败，正在首轮加载。 */
  loading: boolean;
  /** 后台是否正在取数。 */
  fetching: boolean;
  refetch: () => void;
}

function useStickyOutcome<T>(query: UseQueryResult<Outcome<T>>, scopeKey: string): StickySource<T> {
  const [cached, setCached] = useState<{ key: string; data: T } | null>(null);
  const outcome = query.data;

  useEffect(() => {
    if (outcome?.ok === true) {
      setCached({ key: scopeKey, data: outcome.data });
    }
  }, [outcome, scopeKey]);

  const lastGood = cached !== null && cached.key === scopeKey ? cached.data : null;
  const data = outcome?.ok === true ? outcome.data : lastGood;
  const failure =
    outcome !== undefined && !outcome.ok ? explainFailure(outcome.failure, outcome.details) : null;
  const loading = data === null && failure === null;
  const refetchFn = query.refetch;
  const refetch = useCallback((): void => {
    void refetchFn();
  }, [refetchFn]);

  return useMemo(
    () => ({ data, failure, loading, fetching: query.isFetching, refetch }),
    [data, failure, loading, query.isFetching, refetch],
  );
}

export function useDevWorkbench(requestedProjectId: string | undefined, isAdmin: boolean) {
  const queryClient = useQueryClient();

  // ---- 全局态势源（与选中工程无关，全部复用既有缓存键）----
  const projectsQuery = useEndpoint(["projects", "list"], () => api.GET("/api/v1/projects"));
  const overviewQuery = useEndpoint(
    ["sessions", "overview"],
    () => api.GET("/api/v1/overview"),
    FAST_POLL_MS,
  );
  const bindingsQuery = useOutcome(bindingsKey, fetchBindings, SLOW_POLL_MS);
  const dataMapQuery = useEndpoint(
    ["data-map"],
    () => api.GET("/api/v1/data-map"),
    DATA_MAP_POLL_MS,
  );
  const receipts = useReceiptInbox();

  const projects = useStickyOutcome(projectsQuery, "global");
  const overview = useStickyOutcome(overviewQuery, "global");
  const bindings = useStickyOutcome(bindingsQuery, "global");
  const dataMap = useStickyOutcome(dataMapQuery, "global");

  const visibleProjects = projects.data?.projects ?? [];
  const selectedId = resolveSelectedProjectId(visibleProjects, requestedProjectId);
  const focusId = selectedId ?? "";
  const hasFocus = selectedId !== null;

  // ---- 单工程聚焦源（仅对当前选中的 1 个工程开启，彻底杜绝 N+1，DW-08）----
  const detailQuery = useEndpoint(
    ["projects", "detail", focusId],
    () => api.GET("/api/v1/projects/{projectId}", { params: { path: { projectId: focusId } } }),
    undefined,
    hasFocus,
  );
  const queueQuery = useEndpoint(
    ["queue", "tasks", focusId],
    () =>
      api.GET("/api/v1/projects/{projectId}/queue/tasks", {
        params: { path: { projectId: focusId } },
      }),
    FAST_POLL_MS,
    hasFocus,
  );
  const sandboxesQuery = useEndpoint(
    ["sandboxes", "list", focusId],
    () =>
      api.GET("/api/v1/projects/{projectId}/sandboxes", {
        params: { path: { projectId: focusId } },
      }),
    FAST_POLL_MS,
    hasFocus,
  );
  const dataJobsQuery = useEndpoint(
    dataJobsKeys.list(focusId),
    () =>
      api.GET("/api/v1/projects/{projectId}/data-jobs", {
        params: { path: { projectId: focusId } },
      }),
    SLOW_POLL_MS,
    hasFocus,
  );

  const detail = useStickyOutcome(detailQuery, focusId);
  const queue = useStickyOutcome(queueQuery, focusId);
  const sandboxes = useStickyOutcome(sandboxesQuery, focusId);
  const dataJobs = useStickyOutcome(dataJobsQuery, focusId);

  const unreadByProject = useMemo(
    () => unreadReceiptsByProject(receipts.user, receipts.platform),
    [receipts.user, receipts.platform],
  );

  const rows = useMemo(
    () =>
      buildWorkbenchProjects({
        projects: visibleProjects,
        overview: overview.data?.projects,
        bindings: bindings.data?.bindings,
        dataMap: dataMap.data?.projects,
        unreadByProject,
      }),
    [visibleProjects, overview.data, bindings.data, dataMap.data, unreadByProject],
  );

  const summary = useMemo(() => summarizeWorkbench(rows), [rows]);

  const selectedRow = useMemo(
    () => rows.find((row) => row.project.id === selectedId) ?? null,
    [rows, selectedId],
  );

  const selectedReceipts = useMemo(
    () =>
      selectedId === null ? [] : projectReceiptsOf(selectedId, receipts.user, receipts.platform, 5),
    [selectedId, receipts.user, receipts.platform],
  );

  /** 页头手动刷新：一并重取全局态势与当前选中工程聚焦源（DW-14）；非管理员不触碰意见计数键。 */
  const refreshAll = useCallback((): void => {
    projects.refetch();
    overview.refetch();
    bindings.refetch();
    dataMap.refetch();
    receipts.refresh();
    if (isAdmin) {
      void queryClient.invalidateQueries({ queryKey: feedbackCountsKey });
    }
    if (selectedId !== null) {
      detail.refetch();
      queue.refetch();
      sandboxes.refetch();
      dataJobs.refetch();
    }
  }, [
    projects,
    overview,
    bindings,
    dataMap,
    receipts,
    isAdmin,
    queryClient,
    selectedId,
    detail,
    queue,
    sandboxes,
    dataJobs,
  ]);

  /** 页头新建工程成功后写入共享工程清单缓存，不等二次拉取即可选中（DW-15）。 */
  const recordCreatedProject = useCallback(
    (project: Project): void => {
      queryClient.setQueryData<Outcome<ProjectList>>(["projects", "list"], (old) => {
        if (old === undefined || !old.ok) return { ok: true, data: { projects: [project] } };
        const rest = old.data.projects.filter((item) => item.id !== project.id);
        return { ok: true, data: { projects: [project, ...rest] } };
      });
      void queryClient.invalidateQueries({ queryKey: ["sessions", "overview"] });
      void queryClient.invalidateQueries({ queryKey: bindingsKey });
      void queryClient.invalidateQueries({ queryKey: ["data-map"] });
    },
    [queryClient],
  );

  /** 快速入队成功后立即把新任务写回共享队列缓存并触发一次轻刷新（DW-10）。 */
  const recordEnqueuedTask = useCallback(
    (projectId: string, result: EnqueueResult): void => {
      const key = ["queue", "tasks", projectId];
      queryClient.setQueryData<Outcome<QueueTaskList>>(key, (old) =>
        old === undefined || !old.ok
          ? { ok: true, data: { tasks: [result.task] } }
          : { ok: true, data: { tasks: upsertTask(old.data.tasks, result.task) } },
      );
      void queryClient.invalidateQueries({ queryKey: key });
    },
    [queryClient],
  );

  return {
    projects,
    overview,
    bindings,
    dataMap,
    receipts,
    rows,
    summary,
    selectedId,
    selectedRow,
    selectedReceipts,
    detail,
    queue,
    sandboxes,
    dataJobs,
    refreshAll,
    recordCreatedProject,
    recordEnqueuedTask,
  };
}

export type DevWorkbenchModel = ReturnType<typeof useDevWorkbench>;
