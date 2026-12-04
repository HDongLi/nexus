import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { api, callApi, type Outcome } from "./api.ts";
import {
  dataJobsKeys,
  POLL_MS,
  upsertJob,
  type DataJob,
  type DataJobAction,
  type DataJobList,
} from "./data-jobs.ts";
import { explainFailure, type Explanation } from "./failure.ts";
import { useExpireSession } from "./session.ts";
import { useEndpoint } from "./use-endpoint.ts";

/**
 * 数据页的取数与动作（设计 09「页面」，规格 DJ-77 到 DJ-80，2026-12-04 T-0090）：
 * 清单走生成的客户端、5 秒一轮总在取；取消、重试各点一下，成功把带回的那条直接写进清单（不等下一轮），
 * 失败原因交回翻好的 Explanation，由行常显在它下面（规格 DJ-79）。
 * 行下的失败和「暂存已清理」按工单编号记在页面这一层，不记在行里：一条工单从「在途的」挪到「最近收场的」时
 * 那一行的元素是另一个，记在行里的状态会跟着丢（同队列页 rowFailures 的做法）。
 */
export function useDataJobs(projectId: string) {
  const queryClient = useQueryClient();
  const expire = useExpireSession();
  const list = useEndpoint(
    dataJobsKeys.list(projectId),
    () =>
      api.GET("/api/v1/projects/{projectId}/data-jobs", {
        params: { path: { projectId } },
      }),
    POLL_MS,
  );
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [failures, setFailures] = useState<Readonly<Record<string, Explanation>>>({});
  /** 重试被拒过 data_jobs_staging_gone 的那几条（规格 DJ-78）：从此「重试」点不动，旁边常显一句。 */
  const [stagingGone, setStagingGone] = useState<ReadonlySet<string>>(() => new Set());

  /** 重取一次：把页面带到现状（状态对不上时别人或派工器刚改了这条工单）。 */
  const refresh = useCallback((): void => {
    void queryClient.invalidateQueries({ queryKey: dataJobsKeys.list(projectId) });
  }, [projectId, queryClient]);

  /**
   * 一个动作：失败交回翻好的话（401 送回登录），成功先把回应里的那条写进缓存。
   * 失败一律再重取一次（设计 09「页面」的「失败」：原因常显在那一行下面，带着重取一次把页面带到现状）；
   * 成功也重取：一条工单收场之后要从「在途的」挪到「最近收场的」，真实的次序由这一次重取来定。
   */
  const act = useCallback(
    async (job: DataJob, action: DataJobAction): Promise<void> => {
      setPendingId(job.id);
      setFailures((current) => {
        if (current[job.id] === undefined) return current;
        const next = { ...current };
        delete next[job.id];
        return next;
      });
      const path =
        action === "cancel"
          ? "/api/v1/data-jobs/{dataJobId}/cancel"
          : "/api/v1/data-jobs/{dataJobId}/retry";
      const result = await callApi(() =>
        api.POST(path, { params: { path: { dataJobId: job.id } } }),
      );
      setPendingId(null);
      if (!result.ok) {
        if (result.failure.code === "auth_required") {
          expire();
          return;
        }
        setFailures((current) => ({
          ...current,
          [job.id]: explainFailure(result.failure, result.details),
        }));
        // 页面没法预先知道暂存在不在（DataJob 的十五个键里没有这一样，裁决 8）：点了被拒之后才知道。
        if (result.failure.code === "data_jobs_staging_gone")
          setStagingGone((current) => new Set(current).add(job.id));
        refresh();
        return;
      }
      const written = result.data.dataJob;
      queryClient.setQueryData<Outcome<DataJobList>>(dataJobsKeys.list(projectId), (old) =>
        old !== undefined && old.ok
          ? { ok: true, data: { dataJobs: upsertJob(old.data.dataJobs, written) } }
          : old,
      );
      refresh();
    },
    [expire, projectId, queryClient, refresh],
  );

  return { list, pendingId, failures, stagingGone, act, refresh };
}

/** 这个钩子交出来的东西（组件按它声明 props，不各自再调钩子）。 */
export type DataJobsModel = ReturnType<typeof useDataJobs>;
