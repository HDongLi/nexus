import type { Db } from "@nexus/db";
import {
  createDataJobsModule,
  createFakeHandoffExecutor,
  ensureStagingRoots,
  type DataJobsModule,
  type DataJobsRepo,
  type DataJobsTuning,
} from "@nexus/data-jobs";
import type { EventLog } from "@nexus/event-log";
import type { DeployModule } from "@nexus/deploy";
import type { ProjectsModule } from "@nexus/projects";
import type { Executor, ServersModule } from "@nexus/servers";
import { createRealTimers, type Timers } from "@nexus/timers";
import type { Logger } from "pino";
import { join } from "node:path";

/**
 * 数据工单模块的组合根接线（设计 09「模块边界」末段，2026-12-03 T-0089）。照 deploy-module.ts 的先例放在自己的文件里：
 * 这里只有装配，没有业务（主张 P4），compose.ts 只留几行。
 *
 * 对工程模块问三样（canSee、bySlug、list），对发布模块问一样（deployedTargetOf），对服务器模块认出口上的两样加执行器；
 * 这几个模块对 data-jobs 零 import，反向的 import 就成环，所以全在这里接线。
 */

/** 数据工单模块的可替换件（规格 DJ-55、DJ-62 的验收缝）。不给就是真的；集成测试换桩。 */
export interface DataJobsOptions {
  /** 仓储：换成写入之后故意抛错的，验事件跟着回滚（规格 DJ-62）。 */
  repo?: DataJobsRepo;
  /** 执行器。缺省见 wireDataJobs；集成测试换成假的交接执行器套着假执行器。 */
  executor?: Executor;
  /** 定时器：测试换成拨表就着的假队列，一拍、清扫一轮、30 分钟的调用都不真等（规格 DJ-43、DJ-57、DJ-71）。 */
  timers?: Timers;
  /** 时长与上限的替换。 */
  tuning?: Partial<DataJobsTuning>;
  /** 暂存根。不给用配置项 DATA_JOBS_ROOT，再不给是 DATA_DIR 下面的 data-jobs/；集成测试指到临时目录。 */
  stagingRoot?: string;
}

/**
 * 组合根交给这里的东西：composeApp 的入参里本模块要用的那几样（结构对得上，compose.ts 把它的入参原样递进来，不另拼一份——
 * 那个文件贴着 400 行的线，本模块只占它三行，2026-12-03）。
 */
export interface DataJobsWiringInput {
  db: Db;
  log: Logger;
  /** 配置项 DATA_DIR：端到端的假交接目录、参考工程的端口文件落在它下面；DATA_JOBS_ROOT 没配时暂存盘也在它下面。 */
  dataDir: string;
  /** 配置项 DATA_JOBS_ROOT：暂存盘的根目录（启动时已经建出来）。 */
  dataJobsRoot?: string | undefined;
  /** 配置项 SERVERS_EXECUTOR：fake 是仓里的假交接执行器套假执行器，只给端到端和手工走查用。 */
  serversExecutor?: "ssh" | "fake" | undefined;
  now?: () => Date;
  dataJobs?: DataJobsOptions | undefined;
}

/** 端到端里交接目录落真目录的根（SERVERS_EXECUTOR=fake 时）：参考工程也拿它把服务器上的路径换成本机的。 */
export const fakeHandoffRoot = (dataDir: string): string =>
  join(dataDir, "data-jobs", "fake-handoff");
/** 端到端里参考工程端口的那份文件（小抄起好服务后写 `{ "port": … }`；没有这个文件假的交接执行器就演连不上）。 */
export const fakeProjectPortFile = (dataDir: string): string =>
  join(dataDir, "data-jobs", "fake-project.json");

/**
 * 建模块并做启动对账（设计 09「启动对账」「模块边界」末段，2026-12-03 T-0089）：对账排在发布模块对账之后、听端口之前——
 * 在跑的发布先被记成发成，这里领单才看得到那条绑定；对完清扫一轮、约下一轮、叫醒一拍，都不等它们跑完。
 */
export async function wireDataJobs(
  input: DataJobsWiringInput,
  parts: {
    servers: ServersModule;
    projects: ProjectsModule;
    deploy: DeployModule;
    eventLog: EventLog;
  },
): Promise<DataJobsModule> {
  const clock = input.now === undefined ? {} : { now: input.now };
  const fake = input.serversExecutor === "fake";
  const stagingRoot =
    input.dataJobs?.stagingRoot ?? input.dataJobsRoot ?? join(input.dataDir, "data-jobs");
  const jobs = createDataJobsModule({
    db: input.db,
    eventLog: parts.eventLog,
    canSeeProject: (caller, projectId) => parts.projects.service.canSee(caller, projectId),
    bySlug: (slug) => parts.projects.service.bySlug(slug),
    visibleProjects: (caller) => parts.projects.service.list(caller),
    deployedTarget: (projectId) => parts.deploy.service.deployedTargetOf(projectId),
    servers: {
      connectionOf: parts.servers.service.connectionOf,
      factsOf: parts.servers.service.factsOf,
    },
    executor:
      input.dataJobs?.executor ??
      (fake
        ? createFakeHandoffExecutor({
            base: parts.servers.executor,
            stagingRoot,
            handoffRoot: fakeHandoffRoot(input.dataDir),
            portFile: fakeProjectPortFile(input.dataDir),
            ...clock,
          }).executor
        : parts.servers.executor),
    stagingRoot,
    timers: input.dataJobs?.timers ?? createRealTimers(),
    ...(input.dataJobs?.repo === undefined ? {} : { repo: input.dataJobs.repo }),
    ...(input.dataJobs?.tuning === undefined ? {} : { tuning: input.dataJobs.tuning }),
    log: input.log,
    ...clock,
  });
  // 叫醒的那一拍经定时器走（真定时器下一轮事件循环才着）：组合根拿到返回值、把模块记进它的位之后才会跑。
  await jobs.service.reconcileAtBoot();
  return jobs;
}

/**
 * 暂存盘的根目录不在就建出来（jobs/、sessions/ 两个顶层目录）；建不出来就抛，启动到此为止（设计 09「配置」）。
 * 同 ensureProjectsRoot 的理由：目录都建不出来，第一个上传的人才发现，太晚。
 */
export async function ensureDataJobsRoot(root: string): Promise<void> {
  try {
    await ensureStagingRoots(root);
  } catch (err) {
    throw new Error(`数据工单暂存盘的根目录建不出来（DATA_JOBS_ROOT=${root}）`, { cause: err });
  }
}
