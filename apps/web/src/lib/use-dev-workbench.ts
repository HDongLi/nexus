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
import {
  fetchReceiptPage,
  hasRuling,
  receiptOfSeq,
  receiptRefetch,
  upsertTask,
  type EnqueueResult,
  type QueueTaskList,
  type ReceiptPage,
} from "./queue.ts";
import type { Receipt } from "./receipt-inbox.ts";
import type { Sandbox, SandboxList } from "./sessions.ts";
import { useEndpoint, useOutcome, useOutcomes } from "./use-endpoint.ts";
import { feedbackCountsKey } from "./use-feedback.ts";
import { useReceiptInbox } from "./use-receipt-inbox.ts";
import { useSessionList } from "./use-session-list.ts";

/** 开发者工作台（`/dev`）数据编排钩子（2026-12-07 DW-08..DW-15；2026-12-10 T-0114 设计 1B §1.2、§6）。 */

const FAST_POLL_MS = 5_000;
const SLOW_POLL_MS = 15_000;

export interface StickySource<T> {
  data: T | null;
  failure: Explanation | null;
  loading: boolean;
  fetching: boolean;
  refetch: () => void;
}

function useStickyOutcome<T>(query: UseQueryResult<Outcome<T>>, scopeKey: string): StickySource<T> {
  const [cached, setCached] = useState<{ key: string; data: T } | null>(null);
  const outcome = query.data;
  useEffect(() => {
    if (outcome?.ok === true) setCached({ key: scopeKey, data: outcome.data });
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

  const projectsQuery = useEndpoint(
    ["projects", "list"],
    () => api.GET("/api/v1/projects"),
    FAST_POLL_MS,
  );
  const overviewQuery = useEndpoint(
    ["sessions", "overview"],
    () => api.GET("/api/v1/overview"),
    FAST_POLL_MS,
  );
  const bindingsQuery = useOutcome(bindingsKey, fetchBindings, FAST_POLL_MS);
  const dataMapQuery = useEndpoint(
    ["data-map"],
    () => api.GET("/api/v1/data-map"),
    DATA_MAP_POLL_MS,
  );
  const receipts = useReceiptInbox();
  const refreshReceipts = receipts.refresh;

  useEffect(() => {
    const timer = window.setInterval(refreshReceipts, FAST_POLL_MS);
    return () => window.clearInterval(timer);
  }, [refreshReceipts]);

  const projects = useStickyOutcome(projectsQuery, "global");
  const overview = useStickyOutcome(overviewQuery, "global");
  const bindings = useStickyOutcome(bindingsQuery, "global");
  const dataMap = useStickyOutcome(dataMapQuery, "global");

  const visibleProjects = projects.data?.projects ?? [];
  const selectedId = resolveSelectedProjectId(visibleProjects, requestedProjectId);
  const focusId = selectedId ?? "";
  const hasFocus = selectedId !== null;

  const focusParams = { params: { path: { projectId: focusId } } };
  const detailQuery = useEndpoint(
    ["projects", "detail", focusId],
    () => api.GET("/api/v1/projects/{projectId}", focusParams),
    undefined,
    hasFocus,
  );
  const sessionsQuery = useEndpoint(
    ["sessions", "list", focusId],
    () => api.GET("/api/v1/projects/{projectId}/sessions", focusParams),
    FAST_POLL_MS,
    hasFocus,
  );
  const queueQuery = useEndpoint(
    ["queue", "tasks", focusId],
    () => api.GET("/api/v1/projects/{projectId}/queue/tasks", focusParams),
    FAST_POLL_MS,
    hasFocus,
  );
  const sandboxesQuery = useEndpoint(
    ["sandboxes", "list", focusId],
    () => api.GET("/api/v1/projects/{projectId}/sandboxes", focusParams),
    FAST_POLL_MS,
    hasFocus,
  );
  const dataJobsQuery = useEndpoint(
    dataJobsKeys.list(focusId),
    () => api.GET("/api/v1/projects/{projectId}/data-jobs", focusParams),
    SLOW_POLL_MS,
    hasFocus,
  );

  const detail = useStickyOutcome(detailQuery, focusId);
  const sessions = useStickyOutcome(sessionsQuery, focusId);
  const queue = useStickyOutcome(queueQuery, focusId);
  const sandboxes = useStickyOutcome(sandboxesQuery, focusId);
  const dataJobs = useStickyOutcome(dataJobsQuery, focusId);
  const { writeSession, dropSession } = useSessionList(focusId);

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
  const projectAllReceipts = useMemo(
    () =>
      selectedId === null ? [] : projectReceiptsOf(selectedId, receipts.user, receipts.platform),
    [selectedId, receipts.user, receipts.platform],
  );
  const selectedReceipts = useMemo(() => projectAllReceipts.slice(0, 5), [projectAllReceipts]);

  const missingRulingSeqs = useMemo(() => {
    if (selectedId === null || queue.data === null) return [];
    const known = new Set(projectAllReceipts.map((r) => r.receipt.seq));
    const seqs: number[] = [];
    for (const task of queue.data.tasks) {
      if (hasRuling(task) && !known.has(task.waitingReceiptSeq)) seqs.push(task.waitingReceiptSeq);
    }
    return [...new Set(seqs)];
  }, [selectedId, queue.data, projectAllReceipts]);

  const rulingResults = useOutcomes<ReceiptPage>(
    missingRulingSeqs.map((seq) => ({
      key: ["receipt", focusId, String(seq)],
      fetch: () => fetchReceiptPage(focusId, seq - 1),
      refetch: receiptRefetch,
    })),
  );
  const rulingReceipts = useMemo(() => {
    const map = new Map<number, Receipt>();
    missingRulingSeqs.forEach((seq, idx) => {
      const outcome = rulingResults[idx]?.data;
      const found = outcome?.ok === true ? receiptOfSeq(seq, outcome.data) : undefined;
      if (found !== undefined) map.set(seq, found);
    });
    return map;
  }, [missingRulingSeqs, rulingResults]);

  const refreshFocused = useCallback((): void => {
    refreshReceipts();
    overview.refetch();
    bindings.refetch();
    if (selectedId !== null) {
      detail.refetch();
      sessions.refetch();
      queue.refetch();
      sandboxes.refetch();
      dataJobs.refetch();
    }
  }, [
    refreshReceipts,
    overview,
    bindings,
    selectedId,
    detail,
    sessions,
    queue,
    sandboxes,
    dataJobs,
  ]);

  const refreshAll = useCallback((): void => {
    projects.refetch();
    dataMap.refetch();
    if (isAdmin) void queryClient.invalidateQueries({ queryKey: feedbackCountsKey });
    refreshFocused();
  }, [projects, dataMap, isAdmin, queryClient, refreshFocused]);

  const recordCreatedProject = useCallback(
    (project: Project): void => {
      queryClient.setQueryData<Outcome<ProjectList>>(["projects", "list"], (old) => {
        if (old === undefined || !old.ok) return { ok: true, data: { projects: [project] } };
        const rest = old.data.projects.filter((item) => item.id !== project.id);
        return { ok: true, data: { projects: [project, ...rest] } };
      });
      for (const queryKey of [["sessions", "overview"], bindingsKey, ["data-map"]] as const) {
        void queryClient.invalidateQueries({ queryKey });
      }
    },
    [queryClient],
  );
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
  const recordCreatedSandbox = useCallback(
    (projectId: string, sandbox: Sandbox): void => {
      const key = ["sandboxes", "list", projectId];
      queryClient.setQueryData<Outcome<SandboxList>>(key, (old) => {
        if (old === undefined || !old.ok) return old;
        const rest = old.data.sandboxes.filter((b) => b.id !== sandbox.id);
        return { ok: true, data: { quota: old.data.quota, sandboxes: [sandbox, ...rest] } };
      });
      for (const queryKey of [key, ["sessions", "list", projectId], ["sessions", "overview"]]) {
        void queryClient.invalidateQueries({ queryKey });
      }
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
    projectAllReceipts,
    rulingReceipts,
    detail,
    sessions,
    queue,
    sandboxes,
    dataJobs,
    writeSession,
    dropSession,
    refreshFocused,
    refreshAll,
    recordCreatedProject,
    recordEnqueuedTask,
    recordCreatedSandbox,
  };
}
