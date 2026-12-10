import type { Db } from "@nexus/db";
import type { EventLog } from "@nexus/event-log";
import {
  createProjectDocsModule,
  type Caller,
  type Files,
  type ProjectDocsModule,
  type ProjectDocsRepo,
  type ProjectDocsTuning,
} from "@nexus/project-docs";
import type { ProjectsModule } from "@nexus/projects";
import { createRealTimers, type Timers } from "@nexus/timers";
import type { Logger } from "pino";

/**
 * 工程文档模块的组合根接线（设计 10「组合根怎么接」，2026-12-03 T-0091）。从 compose.ts 搬出来是为了那个文件不超 400 行；
 * 这里只有装配，没有业务（主张 P4）。对工程模块只问 canSee（规格 PD-42）：两个模块互不 import，接线只在这里。
 */

/** 工程文档模块的可替换件（规格 PD-42、PD-45 的验收缝）。不给就是真的；集成测试换桩。 */
export interface ProjectDocsOptions {
  /** 仓储：换成写入之后故意抛错的，验事件跟着回滚（规格 PD-45）。 */
  repo?: ProjectDocsRepo;
  /** 定时器：测试换成拨表就着的假队列，清扫一轮不真等 60 分钟（规格 PD-39）。 */
  timers?: Timers;
  /** 上限和时长的替换：一片的上限、文本的上限、条目上限这些拨小的用例靠它。 */
  tuning?: Partial<ProjectDocsTuning>;
  /** 可见性判定：换成恒假的桩（规格 PD-42）。缺省接工程模块的 service.canSee。 */
  canSeeProject?: (caller: Caller, projectId: string) => Promise<boolean>;
  /** 文件系统那一层：换成在某个操作上报带路径的错的桩（规格 PD-04）。缺省是真的 fs。 */
  files?: Files;
  /**
   * 事件日志：换成写入之后故意抛错的，验「盘上改完了、事件写不进去就回滚、只回 500」（规格 PD-45）。
   * 删除、改名这些场合在库里只有事件一样写入、仓储不参与，这一场只能从事件这一头下手。缺省是应用共用的那一份。
   */
  eventLog?: EventLog;
}

/**
 * 和 ComposeInput 结构相同的那几样：这里不 import compose.ts（它 import 本文件；只做类型引用的伸手也算环，arch 闸会拦）。
 * compose.ts 把整份 input 交进来，结构对得上就收。
 */
export interface ProjectDocsWiringInput {
  db: Db;
  log: Logger;
  /** 配置项 PROJECT_DOCS_ROOT，启动时已经建好。键名和 ComposeInput 的一样。 */
  projectDocsRoot: string;
  now?: (() => Date) | undefined;
  projectDocs?: ProjectDocsOptions | undefined;
}

export function wireProjectDocs(
  input: ProjectDocsWiringInput,
  parts: { projects: ProjectsModule; eventLog: EventLog },
): ProjectDocsModule {
  const clock = input.now === undefined ? {} : { now: input.now };
  const options = input.projectDocs ?? {};
  return createProjectDocsModule({
    db: input.db,
    eventLog: options.eventLog ?? parts.eventLog,
    root: input.projectDocsRoot,
    canSeeProject:
      options.canSeeProject ??
      ((caller, projectId) => parts.projects.service.canEdit(caller, projectId)),
    timers: options.timers ?? createRealTimers(),
    ...(options.repo === undefined ? {} : { repo: options.repo }),
    ...(options.tuning === undefined ? {} : { tuning: options.tuning }),
    ...(options.files === undefined ? {} : { files: options.files }),
    log: input.log,
    ...clock,
  });
}
