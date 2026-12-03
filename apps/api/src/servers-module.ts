import type {
  Executor,
  GroupExists,
  ServersRepo,
  TuningOverride,
  Visibility,
} from "@nexus/servers";
import type { Timers } from "@nexus/timers";

/**
 * 服务器模块的可替换件（规格 RL-08、RL-09、RL-20、RL-21、RL-62 的验收缝）。2026-12-03（T-0095）从 compose.ts 原样搬出：
 * 安检模块接进来之后那个文件过了 400 行（铁律 8 的办法是拆，不是调大限额），照 deploy-module.ts 里 DeployOptions 的先例
 * 住到接线文件里。不给就是真的；集成测试换桩。
 */
export interface ServersOptions {
  /** 执行器：换成仓里的假执行器、会抛错的桩（规格 RL-20、RL-21）。 */
  executor?: Executor;
  /** 仓储：换成写入之后故意抛错的，验事件跟着回滚（规格 RL-62）。 */
  repo?: ServersRepo;
  /** 定时器：测试换成拨表就着的假队列，验活一轮不真等 180 秒（规格 RL-21）。 */
  timers?: Timers;
  /** 可见性判定：换成恒假、恒真的桩（规格 RL-08、RL-15 的验收）。 */
  canSee?: Visibility;
  /** 「用户组在不在」的查询：换成恒假、恒真的桩（规格 RL-09、RL-16 的验收）。 */
  groupExists?: GroupExists;
  /** 时长与上限的替换（就绪窗那一类的要求才拨，设计 06a「配置」）。 */
  tuning?: TuningOverride;
}
