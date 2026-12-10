import type { DataJobsModule } from "@nexus/data-jobs";
import type { Db } from "@nexus/db";
import {
  createDeployModule,
  createFakeFiles,
  createFakeServerExecutor,
  type DeployDeps,
  type DeployModule,
  type DeployRepo,
} from "@nexus/deploy";
import type { EventLog } from "@nexus/event-log";
import { projectRepoPath, type ProjectsModule } from "@nexus/projects";
import { type Executor, type ServersModule } from "@nexus/servers";
import { createRealTimers, type Timers } from "@nexus/timers";
import type { Logger } from "pino";
import { join } from "node:path";

/**
 * 发布模块的组合根接线（设计 06b「文件怎么分」末段，2026-11-30 T-0052）。从 compose.ts 搬出来是为了那个文件不超 400 行；
 * 这里只有装配，没有业务（主张 P4）。
 */

/** 发布模块的可替换件（规格 RL-27、RL-62 的验收缝）。不给就是真的；集成测试换桩。 */
export interface DeployOptions {
  /** 执行器。缺省见 wireDeploy；集成测试换成假服务器套着假执行器、计数的桩。 */
  executor?: Executor;
  /** 仓储：换成写入之后故意抛错的，验事件跟着回滚（规格 RL-62）。 */
  repo?: DeployRepo;
  /** 定时器：测试换成拨表就着的假队列，探测一轮、一步的挂起都不真等（规格 RL-28、RL-50）。 */
  timers?: Timers;
  /** 时长的替换：七步的时限、探测的节拍、总时限这些时限类的要求才拨。 */
  tuning?: DeployDeps["tuning"];
  /**
   * 发成那一刻的回调（2026-12-04 T-0097，设计 13 裁决 3）：组合根把数据地图的「发成即量」接进来；集成测试换成记数的、抛错的桩。
   * null 是不接（模块那一头是可省的字段）。
   */
  onReleaseSucceeded?: DeployDeps["onReleaseSucceeded"] | null;
}

export interface DeployWiringInput {
  db: Db;
  log: Logger;
  /** 配置项 PROJECTS_ROOT、DATA_DIR。 */
  projectsRoot: string;
  dataDir: string;
  /** 配置项 SERVERS_EXECUTOR：fake 是仓里的假执行器套假服务器，只给端到端和手工走查用。 */
  serversExecutor: "ssh" | "fake" | undefined;
  /** 工程模块的 git 执行器：发布模块跟着用同一个（测试换了桩，两边一起换）。 */
  git: DeployDeps["git"];
  now?: () => Date;
  deploy?: DeployOptions;
}

/**
 * 发布模块对服务器模块只认出口上的几样（canSee、connectionOf、factsOf、recordReachability），对工程模块只问 canSee；
 * 裸仓的 git 执行器和仓库路径由这里接进来（只读）。执行器缺省是服务器模块那一个实例（同一个无状态的件）；
 * 端到端的场合套上仓里的假服务器：它认得出发布模块的命令，认不出的交给底下的假执行器。
 */
export function wireDeploy(
  input: DeployWiringInput,
  parts: {
    servers: ServersModule;
    projects: ProjectsModule;
    eventLog: EventLog;
    /** 取数据工单模块（规格 RL-35、RL-38，2026-12-03 T-0089）：它排在发布模块之后才装好，预检要问的「几条在跑」是闭包（同工程模块删除检查的接法）。 */
    dataJobsOf: () => Pick<DataJobsModule, "service"> | undefined;
  },
): DeployModule {
  const clock = input.now === undefined ? {} : { now: input.now };
  const fake = input.serversExecutor === "fake";
  return createDeployModule({
    db: input.db,
    eventLog: parts.eventLog,
    canSeeProject: (caller, projectId) => parts.projects.service.canEdit(caller, projectId),
    servers: {
      canSee: parts.servers.service.canSee,
      connectionOf: parts.servers.service.connectionOf,
      factsOf: parts.servers.service.factsOf,
      recordReachability: parts.servers.service.recordReachability,
    },
    executor:
      input.deploy?.executor ??
      (fake
        ? createFakeServerExecutor({
            base: parts.servers.executor,
            files: createFakeFiles(join(input.dataDir, "deploy", "fake-servers")),
            scriptFile: join(input.dataDir, "deploy", "fake-script.json"),
            ...clock,
          }).executor
        : parts.servers.executor),
    git: input.git,
    runningDataJobs: (projectId) => {
      // 问不出来不能说「没有在跑」：数据工单模块没装好时宁可这一句抛错（500）。
      const jobs = parts.dataJobsOf();
      if (jobs === undefined) throw new Error("数据工单模块还没装好，问不出有没有在跑的工单");
      return jobs.service.runningCount(projectId);
    },
    repoPathOf: (projectId) => projectRepoPath(input.projectsRoot, projectId),
    dataDir: input.dataDir,
    timers: input.deploy?.timers ?? createRealTimers(),
    ...(input.deploy?.repo === undefined ? {} : { repo: input.deploy.repo }),
    ...(input.deploy?.tuning === undefined ? {} : { tuning: input.deploy.tuning }),
    // 回调是「叫醒」：数据地图对发成的那条绑定量一次，不等待（设计 13 裁决 3）。不给或给了 null 就不接，数据地图等下一轮。
    ...(input.deploy?.onReleaseSucceeded
      ? { onReleaseSucceeded: input.deploy.onReleaseSucceeded }
      : {}),
    log: input.log,
    ...clock,
  });
}
