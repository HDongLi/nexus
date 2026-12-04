import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { api, callApi } from "./api.ts";
import { PendingJobs, runJobAction } from "./data-jobs-action.ts";
import { dataJobsKeys, POLL_MS, type DataJob, type DataJobAction } from "./data-jobs.ts";
import type { Explanation } from "./failure.ts";
import { useExpireSession } from "./session.ts";
import { useEndpoint } from "./use-endpoint.ts";

/**
 * 数据页的取数与动作（设计 09「页面」，规格 DJ-77 到 DJ-80，2026-12-04 T-0090）：
 * 清单走生成的客户端、5 秒一轮总在取；取消、重试各点一下，成功把带回的那条直接写进清单（不等下一轮），
 * 失败原因交回翻好的 Explanation，由行常显在它下面（规格 DJ-79）。发请求、写缓存、重取的编排在 data-jobs-action.ts
 * （不碰 React，有单元用例钉着两次重取——审查 D-04）；这里只管把结果记进页面的状态。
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
  /**
   * 在途的动作按工单编号记成集合（审查 D-03；原先只记一个编号，两行同时在途时另一行收场就把这一行的灰也给撤了）。
   * 判定和记账在 PendingJobs 里同步做、不靠重画；pendingIds 是它每回增减之后的镜像，行按自己的编号判灰。
   */
  const [pending] = useState(() => new PendingJobs());
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [failures, setFailures] = useState<Readonly<Record<string, Explanation>>>({});
  /** 重试被拒过 data_jobs_staging_gone 的那几条（规格 DJ-78）：从此「重试」点不动，旁边常显一句。 */
  const [stagingGone, setStagingGone] = useState<ReadonlySet<string>>(() => new Set());

  /** 重取一次：把页面带到现状（状态对不上时别人或派工器刚改了这条工单）。 */
  const refresh = useCallback((): void => {
    void queryClient.invalidateQueries({ queryKey: dataJobsKeys.list(projectId) });
  }, [projectId, queryClient]);

  /** 一个动作：这条已经在途就直接回、不发第二个请求；收场时只拿掉它自己，别的那几行照旧灰着。 */
  const act = useCallback(
    async (job: DataJob, action: DataJobAction): Promise<void> => {
      if (!pending.enter(job.id)) return;
      setPendingIds(pending.ids());
      setFailures((current) => {
        if (current[job.id] === undefined) return current;
        const next = { ...current };
        delete next[job.id];
        return next;
      });
      await runJobAction(
        {
          projectId,
          cache: queryClient,
          expire,
          call: async (jobId, verb) =>
            callApi(() =>
              api.POST(
                verb === "cancel"
                  ? "/api/v1/data-jobs/{dataJobId}/cancel"
                  : "/api/v1/data-jobs/{dataJobId}/retry",
                { params: { path: { dataJobId: jobId } } },
              ),
            ),
          onSettled: (jobId) => {
            pending.leave(jobId);
            setPendingIds(pending.ids());
          },
          onFailed: (jobId, explanation) =>
            setFailures((current) => ({ ...current, [jobId]: explanation })),
          onStagingGone: (jobId) => setStagingGone((current) => new Set(current).add(jobId)),
        },
        job.id,
        action,
      );
    },
    [expire, pending, projectId, queryClient],
  );

  return { list, pendingIds, failures, stagingGone, act, refresh };
}

/** 这个钩子交出来的东西（组件按它声明 props，不各自再调钩子）。 */
export type DataJobsModel = ReturnType<typeof useDataJobs>;
