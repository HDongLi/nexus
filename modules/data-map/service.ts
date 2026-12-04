import { readMap } from "./read.ts";
import type { Rounds } from "./rounds.ts";
import type { Caller, DataMapContext } from "./shared.ts";
import type { DataMapShape } from "./schemas.ts";

/**
 * 门面，只做分派（设计 13「文件怎么分」的 service.ts，2026-12-04 T-0097）：路由处理函数、组合根、发成的回调都只认它。
 * 业务在 read.ts（读路径）和 rounds.ts（两个定时轮、发成即量）；这一行到 300 行是上限，超了就拆，不调限额。
 */

export interface DataMapService {
  /**
   * 读数据地图（规格 DM-05、DM-30）：只读库。给了 projectId 只回那一个工程；看不见和不存在都回 not_found，
   * 同一个 404 由路由给。聚合每次读都拼，不缓存。
   */
  read(
    caller: Caller,
    projectId?: string | undefined,
  ): Promise<DataMapShape | { kind: "not_found" }>;
  /**
   * 让下一轮测量立刻开始（规格 DM-36）：只踢测量轮——没在跑就现在开跑，在跑的话 runRound 回的是在跑那一轮的 Promise、
   * 不再排第二轮；请求立刻回 202、不等结果。审计按自己的节拍来（裁决 2）。
   */
  refresh(): Promise<void>;
  /**
   * 发成即量（规格 DM-31、DM-64；设计 13 裁决 3）：发布模块在发成的事务提交之后调，不等待。这里对那一条绑定量一次、
   * 审计一次，再叫两个定时器重估。关停之后不接。抛错只记日志、不往外抛。
   */
  onReleaseSucceeded(input: {
    releaseId: string;
    bindingId: string;
    projectId: string;
    serverId: string;
    commit: string;
  }): Promise<void>;
  /** 启动后看一眼要不要约两个定时器的第一轮。 */
  start(): Promise<void>;
  /** 关停：清两个定时器、中止在跑的轮和发成即量，至多等 shutdownWaitMs，不改任何落点的状态。 */
  shutdown(): Promise<void>;
  /** 没有在跑的轮、没有在跑的发成即量时兑现。测试用它等，不睡固定时长。 */
  whenIdle(): Promise<void>;
  state(): {
    measuring: boolean;
    measureScheduled: boolean;
    auditing: boolean;
    auditScheduled: boolean;
  };
}

export function createDataService(ctx: DataMapContext, rounds: Rounds): DataMapService {
  return {
    read: (caller, projectId) => readMap(ctx, caller, projectId),
    // 一轮在跑时 runRound 回的是那一轮的 Promise：连点两次也只多一轮（规格 DM-36）。
    refresh: async () => {
      void rounds.measure.runRound();
    },
    onReleaseSucceeded: (input) => rounds.onReleaseSucceeded(input),
    start: async () => {
      await rounds.measure.sync();
      await rounds.audit.sync();
    },
    shutdown: () => rounds.shutdown(),
    async whenIdle() {
      await rounds.measure.whenIdle();
      await rounds.audit.whenIdle();
      await rounds.whenSettled();
    },
    state: () => ({
      measuring: rounds.measure.state().running,
      measureScheduled: rounds.measure.state().scheduled,
      auditing: rounds.audit.state().running,
      auditScheduled: rounds.audit.state().scheduled,
    }),
  };
}
