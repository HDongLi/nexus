import type { Db } from "@nexus/db";
import {
  createDataMapModule,
  createFakeDataServer,
  type DataMapDeps,
  type DataMapModule,
  type DataMapRepo,
} from "@nexus/data-map";
import type { DeployModule } from "@nexus/deploy";
import { projectRepoPath, type ProjectsModule } from "@nexus/projects";
import type { Executor, ServersModule } from "@nexus/servers";
import { createRealTimers, type Timers } from "@nexus/timers";
import type { Logger } from "pino";
import { join } from "node:path";

/**
 * 数据地图模块的组合根接线（设计 13「模块边界」末段，2026-12-04 T-0097）。照 deploy-module.ts 的先例：这里只有装配，没有业务（主张 P4）。
 *
 * 模块对工程、发布、服务器三个模块只问出口上的只读判定（设计 13「模块边界」的表）：可见的工程和绑定各是它们自己的清单，
 * 权威库是发布模块的 deployedTargetOf，全部绑定是 listAllBindings；连接档案、名字和应用根目录是服务器模块的 factsOf、connectionOf。
 * 这三个模块对数据地图零 import；数据地图不发事件、不接事件日志（规格 DM-04、DM-07）。
 */

/** 数据地图的可替换件（规格 DM-30、DM-31、DM-36、DM-50 的验收缝）。不给就是真的；集成测试换桩。 */
export interface DataMapOptions {
  /** 执行器。缺省见 wireDataMap；集成测试换成数据服务器套着假执行器、计数的桩、没配钥匙的桩。 */
  executor?: Executor;
  /** 仓储：换成写入之后故意抛错的。 */
  repo?: DataMapRepo;
  /** 定时器：测试换成拨表就着的假队列，两个定时轮不真等（规格 DM-31、DM-36）。 */
  timers?: Timers;
  /** 时长的替换：两个节拍、两个超时、并发、审计阈值、声明的条数上限。 */
  tuning?: DataMapDeps["tuning"];
  /** 备份来源：换成「没接上」的桩或 null、回固定几样的桩、抛错的桩（规格 DM-50）。组合根默认接备份模块，传 null 模拟未接入。 */
  backup?: DataMapDeps["backup"] | null;
}

export interface DataMapWiringInput {
  db: Db;
  log: Logger;
  /** 配置项 PROJECTS_ROOT、DATA_DIR。 */
  projectsRoot: string;
  dataDir: string;
  /** 配置项 SERVERS_EXECUTOR：fake 是仓里的假执行器套数据服务器，只给端到端和手工走查用。 */
  serversExecutor: "ssh" | "fake" | undefined;
  /** 工程模块的 git 执行器：数据地图跟着用同一个（测试换了桩，三处一起换）。 */
  git: DataMapDeps["git"];
  now?: () => Date;
  dataMap?: DataMapOptions;
}

/**
 * 执行器缺省是服务器模块那一个实例（同一个无状态的件）；端到端的场合套上仓里的数据服务器：
 * 它认得出本模块的两支脚本，认不出的交给底下的假执行器（同发布模块假服务器的接法）。
 */
export function wireDataMap(
  input: DataMapWiringInput,
  parts: { servers: ServersModule; projects: ProjectsModule; deploy: DeployModule },
): DataMapModule {
  const clock = input.now === undefined ? {} : { now: input.now };
  const fake = input.serversExecutor === "fake";
  return createDataMapModule({
    db: input.db,
    // 可见性只问工程、发布、服务器模块的公开判定（规格 DM-05）：本模块不判可见性、不读用户组的表。
    visibleProjects: (caller) => parts.projects.service.list(caller),
    visibleBindings: (caller) => parts.deploy.service.listBindings(caller, {}),
    allBindings: () => parts.deploy.service.listAllBindings(),
    deployedTargetOf: (projectId) => parts.deploy.service.deployedTargetOf(projectId),
    servers: {
      connectionOf: parts.servers.service.connectionOf,
      factsOf: parts.servers.service.factsOf,
    },
    executor:
      input.dataMap?.executor ??
      (fake
        ? createFakeDataServer({
            base: parts.servers.executor,
            worldFile: join(input.dataDir, "data-map", "fake-data.json"),
            ...clock,
          }).executor
        : parts.servers.executor),
    git: input.git,
    repoPathOf: (projectId) => projectRepoPath(input.projectsRoot, projectId),
    timers: input.dataMap?.timers ?? createRealTimers(),
    ...(input.dataMap?.repo === undefined ? {} : { repo: input.dataMap.repo }),
    ...(input.dataMap?.tuning === undefined ? {} : { tuning: input.dataMap.tuning }),
    ...(input.dataMap?.backup === undefined || input.dataMap?.backup === null
      ? {}
      : { backup: input.dataMap.backup }),
    log: input.log,
    ...clock,
  });
}
