import type { Outcome } from "./api.ts";
import {
  dataJobsKeys,
  upsertJob,
  type DataJobAction,
  type DataJobActionOk,
  type DataJobList,
} from "./data-jobs.ts";
import { explainFailure, type Explanation } from "./failure.ts";

/**
 * 在途的动作按工单编号记（2026-12-04 T-0090 审查 D-03）。原先只记一个编号：甲在途时去点乙，乙一收场甲的「正在处理」
 * 跟着没了、按钮恢复能点，甲自己的请求还没回来——再点一下，自己的成功被自己的红字盖住。现在各记各的：
 * 一条收场只拿掉它自己，别的那几行照旧灰着；同一条在途时再进来回 false，调用方就不发第二个请求。
 * 不碰 React，钩子每回增减之后把 ids() 交给页面状态去画。
 */
export class PendingJobs {
  readonly #ids = new Set<string>();

  /** 进在途。已经在途回 false。 */
  enter(jobId: string): boolean {
    if (this.#ids.has(jobId)) return false;
    this.#ids.add(jobId);
    return true;
  }

  /** 出在途：只拿掉自己这一条。 */
  leave(jobId: string): void {
    this.#ids.delete(jobId);
  }

  /** 此刻在途的几条（一份拷贝，交给页面状态）。 */
  ids(): ReadonlySet<string> {
    return new Set(this.#ids);
  }
}

/**
 * 数据页一个动作（取消、重试）的编排，不碰 React（2026-12-04 T-0090 审查 D-04）。
 * 拆出来的原因：仓里的单元测试不起 DOM（vitest 是 node 环境，没有装页面测试库），钩子本身跑不起来，
 * 审查实测「动作之后的两次重取」各去掉一处都没有用例红。编排放在这里、把结果记进页面状态由钩子用回调交回来，
 * 单元用例就能用替身的接口和缓存把两次重取钉住。行为和拆之前一字不变。
 */
export interface JobActionDeps {
  projectId: string;
  /** 调取消、重试那两个接口（钩子里是 callApi 包着生成的客户端；单元用例给替身）。 */
  call: (jobId: string, action: DataJobAction) => Promise<Outcome<DataJobActionOk>>;
  /** 查询缓存的两样：写带回的那条、重取（钩子里交 queryClient 本身；单元用例给替身）。 */
  cache: {
    setQueryData: (
      key: string[],
      update: (old: Outcome<DataJobList> | undefined) => Outcome<DataJobList> | undefined,
    ) => unknown;
    invalidateQueries: (filters: { queryKey: string[] }) => unknown;
  };
  /** 会话没了（401）：送回登录。 */
  expire: () => void;
  /** 这一条的动作收场了（成功、失败都算）：钩子把它从在途集合里拿掉。 */
  onSettled: (jobId: string) => void;
  /** 动作失败：钩子记进行级失败，常显在那一行下面（规格 DJ-79）。 */
  onFailed: (jobId: string, explanation: Explanation) => void;
  /** 重试被拒 data_jobs_staging_gone：钩子给这一行加锁（规格 DJ-78）。 */
  onStagingGone: (jobId: string) => void;
}

/**
 * 发一次动作。失败交回翻好的话（401 送回登录），成功先把回应里的那条写进缓存。
 * 失败一律再重取一次（设计 09「页面」的「失败」：原因常显在那一行下面，带着重取一次把页面带到现状）；
 * 成功也重取：一条工单收场之后要从「在途的」挪到「最近收场的」，真实的次序由这一次重取来定。
 * data_jobs_staging_gone 只加锁、不记行级失败（审查 D-02，口径 ⑦）：这是一个定下来的状态（这条工单从此重试不了），
 * 不是一次刚出的错；按钮旁常显的那一句就是规格 DJ-78 的原话，再记一条红条等于同一句话说两遍、还一直红着。
 */
export async function runJobAction(
  deps: JobActionDeps,
  jobId: string,
  action: DataJobAction,
): Promise<void> {
  const result = await deps.call(jobId, action);
  deps.onSettled(jobId);
  const key = dataJobsKeys.list(deps.projectId);
  if (!result.ok) {
    if (result.failure.code === "auth_required") {
      deps.expire();
      return;
    }
    // 页面没法预先知道暂存在不在（DataJob 的十五个键里没有这一样，裁决 8）：点了被拒之后才知道。
    if (result.failure.code === "data_jobs_staging_gone") deps.onStagingGone(jobId);
    else deps.onFailed(jobId, explainFailure(result.failure, result.details));
    deps.cache.invalidateQueries({ queryKey: key });
    return;
  }
  const written = result.data.dataJob;
  deps.cache.setQueryData(key, (old) =>
    old !== undefined && old.ok
      ? { ok: true, data: { dataJobs: upsertJob(old.data.dataJobs, written) } }
      : old,
  );
  deps.cache.invalidateQueries({ queryKey: key });
}
