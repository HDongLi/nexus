import type { QueueDeps, QueueRepo, QueueSessions, QueueTuning } from "@nexus/queue";
import type { Timers } from "@nexus/timers";

/**
 * 队列模块的可替换件（规格 Q-45、Q-55 的验收缝）。2026-12-03（T-0095）从 compose.ts 原样搬出：安检模块接进来之后那个文件
 * 过了 400 行（铁律 8 的办法是拆，不是调大限额），照 deploy-module.ts 里 DeployOptions 的先例住到接线文件里。不给就是真的；集成测试换桩。
 */
export interface QueueOptions {
  /** 仓储：换成写入之后故意抛错的，验事件跟着回滚（规格 Q-55）。 */
  repo?: QueueRepo;
  /** 定时器：测试换成拨表就着的假队列，一拍不真等（规格 Q-45）。 */
  timers?: Timers;
  /** 时长与上限的替换：就绪窗、空闲时限、拍内等就绪这些时限类的要求才拨（设计 05「验证」）。 */
  tuning?: Partial<QueueTuning>;
  /**
   * 给队列用的那几样会话用例再包一层：收到真的那份，回要用的那份。集成测试让某一条任务的读取抛错，
   * 验一拍里一条任务的异常不拖死别的（规格 Q-49 的「仓储读取抛错」）。不给就是不包。
   */
  wrapSessions?: (real: QueueSessions) => QueueSessions;
  /** 任务收场的回调（T-0093，设计 11）：缺省接到意见模块；测试换成记数的、抛错的桩，给 null 是不接。 */
  onSettled?: NonNullable<QueueDeps["onSettled"]> | null;
}
