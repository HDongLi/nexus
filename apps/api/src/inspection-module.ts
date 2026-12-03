import type { Db } from "@nexus/db";
import type { EventLog } from "@nexus/event-log";
import {
  createInspectionModule,
  type InspectionDeps,
  type InspectionModule,
  type InspectionRepo,
  type InspectionTuning,
} from "@nexus/inspection";
import type { SessionsService } from "@nexus/sessions";
import type { Logger } from "pino";

/**
 * 安检模块的组合根接线（设计 12「组合根怎么接」，2026-12-03 T-0095）。照 deploy-module.ts 的先例住在这里：compose.ts 贴着 400 行上限。
 * 这里只有装配，没有业务（主张 P4）。
 *
 * 先后次序有一处绕：会话模块要拿安检的检查件，安检的事后问要调会话模块的用例（给会话追加系统条目）。办法是既有的
 * 「稍后才装好的闭包」（compose.ts 里 projects 的删除前查询、onMerged 都是）：安检先建，sessions 那一样给一个闭包对象，
 * 它只在启动之后才被调到。
 */

/** 安检模块的可替换件（规格 IN-12、IN-16、IN-27 的验收缝）。不给就是真的；集成测试换桩。 */
export interface InspectionOptions {
  /** 仓储：换成读的时候抛错、写入之后抛错的（验「读不出就不写」和「事件跟着回滚」）。 */
  repo?: InspectionRepo;
  /** 定时器：测试换成拨表就着的假队列，探活的节拍和问一次的超时不真等。 */
  timers?: InspectionDeps["timers"];
  /** 时长与上限的替换：探活节拍、没答上事件的间隔、在途与排队的上限这些才拨。 */
  tuning?: Partial<InspectionTuning>;
}

export interface InspectionWiringInput {
  db: Db;
  log: Logger;
  now?: () => Date;
  /** 配置项 INSPECTION_MODEL_CREDENTIAL：只剩空白的已经当成没配。只在内存里，不进库、日志、事件、响应。 */
  credential: string | undefined;
  inspection?: InspectionOptions | undefined;
}

/** 对会话模块只认出口上的一样（IN-37）：给一个会话追加一条系统条目。 */
export type InspectionSessions = Pick<SessionsService, "appendSystemEntry">;

export function wireInspection(
  input: InspectionWiringInput,
  parts: { eventLog: Pick<EventLog, "emit" | "list">; sessions: InspectionSessions },
): InspectionModule {
  const clock = input.now === undefined ? {} : { now: input.now };
  const options = input.inspection;
  return createInspectionModule({
    db: input.db,
    eventLog: parts.eventLog,
    log: input.log,
    ...clock,
    credential: input.credential,
    sessions: parts.sessions,
    ...(options?.repo === undefined ? {} : { repo: options.repo }),
    ...(options?.timers === undefined ? {} : { timers: options.timers }),
    ...(options?.tuning === undefined ? {} : { tuning: options.tuning }),
  });
}
