import { JobRow } from "./job-row.tsx";
import type { Explanation } from "../../lib/failure.ts";
import type { DataJob, DataJobAction } from "../../lib/data-jobs.ts";

/**
 * 数据页的一张清单（设计 09「页面」的两块：在途的、最近收场的），2026-12-04 T-0090。
 * 清单按工单编号做键：五秒一轮的轮询重画时，行上「正在处理」等状态留得住（同队列页 TaskList）。
 */
export interface JobListProps {
  /** 给读屏软件的清单名。 */
  label: string;
  jobs: readonly DataJob[];
  /** 正在处理动作的那几条，按工单编号记（审查 D-03：两行同时在途时各灰各的）。 */
  pendingIds: ReadonlySet<string>;
  /** 各行上一次动作失败的说明，按工单编号记。 */
  failures: Readonly<Record<string, Explanation>>;
  /** 重试被拒过「暂存已清理」的那几条，按工单编号记。 */
  stagingGone: ReadonlySet<string>;
  onAction: (job: DataJob, action: DataJobAction) => void;
}

export function JobList({
  label,
  jobs,
  pendingIds,
  failures,
  stagingGone,
  onAction,
}: JobListProps) {
  return (
    <ul className="space-y-3" aria-label={label}>
      {jobs.map((job) => (
        <li key={job.id}>
          <JobRow
            job={job}
            pending={pendingIds.has(job.id)}
            failure={failures[job.id]}
            stagingGone={stagingGone.has(job.id)}
            onAction={onAction}
          />
        </li>
      ))}
    </ul>
  );
}
