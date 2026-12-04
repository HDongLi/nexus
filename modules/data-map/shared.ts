import type { CurrentUser } from "@nexus/contracts";
import type { Db } from "@nexus/db";
import type { BindingShape } from "@nexus/deploy";
import type { GitRunner } from "@nexus/projects";
import type { Connection, Executor, ServerFacts } from "@nexus/servers";
import { createRealTimers, type Timers } from "@nexus/timers";
import { createDataMapRepo, type DataMapRepo } from "./repo.ts";
import type { BackupSummary } from "./schemas.ts";
import { DEFAULT_PATHS_MAX } from "./declaration.ts";

/**
 * 数据地图的共享形状：依赖、上下文、时长与上限的初值（设计 13「文件怎么分」的 shared.ts，2026-12-04 T-0097）。
 * 形状也放在这里，是为了让 service.ts 和各用例文件都不必回头引用对方（模块依赖必须无环）。
 * 环境变量零新增：部署钥匙、执行器、裸仓的根都是应用层的配置，模块只认构造参数。
 *
 * 本模块对别的模块只有「问」和「读」（规格 DM-07）：不写绑定、不改服务器登记、在服务器上只跑不改东西的命令、
 * 不往工程仓库提交；不发事件（规格 DM-04）——没有 events.ts，也不接事件日志。
 */

/** 调用者：同工程、发布、服务器模块的 Caller。组编号由访问闸在认证时放进请求上下文，处理函数组装。 */
export type Caller = Pick<CurrentUser, "id" | "isAdmin"> & { groupIds: string[] };

/** 看得见的工程的一项：编号、短名、显示名（工程模块的 list(caller) 回的行就是这个形状的超集）。 */
export interface VisibleProject {
  id: string;
  slug: string;
  displayName: string;
}

/** 权威库：发布模块的 deployedTargetOf 回的那一处（设计 09）。 */
export interface DeployedTarget {
  bindingId: string;
  serverId: string;
  port: number;
}

/** 备份来源（规格 DM-50）：只订形状。这一片不接实现——组合根不给，每个落点的 backup 是 null。 */
export type BackupSource = (input: {
  projectId: string;
  serverId: string;
  bindingId: string;
}) => Promise<BackupSummary | null>;

/**
 * 时长与上限（设计 13「两个定时轮」「并发」；数值都是初值、没有实测依据，都能从构造参数 tuning 替换）。
 */
export interface DataMapTuning {
  /** 测量轮的节拍：每轮**结束**后约这么多毫秒之后的下一轮；启动后的第一轮也在它之后（规格 DM-31）。 */
  measureRoundMs: number;
  /** 审计轮的节拍（裁决 2：自成一轮，缺省 5 分钟）。 */
  auditRoundMs: number;
  /** 一条量文件的命令的超时（规格 DM-33：初值 10 秒）。 */
  measureTimeoutMs: number;
  /** 一条审计命令的超时：du 要走目录树，比 stat 慢得多，不该拖着测量一起超时。 */
  auditTimeoutMs: number;
  /** 一轮里几台服务器同时量（裁决 4：有界池，缺省 4）。 */
  concurrency: number;
  /** 关停时等在跑的那一轮的封顶（同发布模块）。 */
  shutdownWaitMs: number;
  /** 一个顶层目录多大才算「长出来的」（规格 DM-40：初值 100 MB，按 1024² 算）。 */
  auditThresholdBytes: number;
  /** 一份声明至多多少条路径。 */
  pathsMax: number;
}

const MB = 1024 * 1024;

export const DEFAULT_TUNING: Readonly<DataMapTuning> = {
  measureRoundMs: 60_000,
  auditRoundMs: 5 * 60_000,
  measureTimeoutMs: 10_000,
  auditTimeoutMs: 30_000,
  concurrency: 4,
  shutdownWaitMs: 2_000,
  auditThresholdBytes: 100 * MB,
  pathsMax: DEFAULT_PATHS_MAX,
};

export interface DataMapDeps {
  db: Db;
  repo?: DataMapRepo;
  /** 看得见的工程（工程模块的 service.list(caller)，可见性判定 G-32 在它那边）。测试换桩。 */
  visibleProjects(caller: Caller): Promise<VisibleProject[]>;
  /** 看得见的绑定（发布模块的 service.listBindings(caller, {})）：工程看得见、服务器也看得见才在（RL-27）。 */
  visibleBindings(caller: Caller): Promise<BindingShape[]>;
  /** 全部绑定，不过滤调用者（发布模块的 listAllBindings()）：两个定时轮和发成即量用。 */
  allBindings(): Promise<BindingShape[]>;
  /** 权威库（发布模块的 deployedTargetOf）：这个工程最近一次发成的启用中的绑定；没有回 undefined。 */
  deployedTargetOf(projectId: string): Promise<DeployedTarget | undefined>;
  /** 服务器模块出口上的两样：连接档案、名字和应用根目录。接口一字不改。 */
  servers: {
    connectionOf(serverId: string): Promise<Connection | undefined>;
    factsOf(serverId: string): Promise<ServerFacts | undefined>;
  };
  /** 执行器（真件或假件），和发布模块同一个无状态的实例：以连接档案的登录用户身份跑，零提权。 */
  executor: Executor;
  /** 工程裸仓的 git 执行器，只读：发成那个提交里的数据声明、顶层的名字。 */
  git: GitRunner;
  /** 裸仓库的目录规则（P-19）。工程模块的 projectRepoPath 接进来，规则只写一处。 */
  repoPathOf(projectId: string): string;
  /** 定时器。缺省真 setTimeout（unref）；测试换成拨表就着的假队列。 */
  timers?: Timers;
  /** 日志。执行器和 git 的原始输出连同轮次编号写在这里，不回给调用方（规格 DM-06）。 */
  log?: DataMapLog;
  /** 当前时间。由应用或测试传入，模块不直接读系统时钟。 */
  now?: () => Date;
  /** 时长与上限的替换（缺省见 DEFAULT_TUNING）。 */
  tuning?: Partial<DataMapTuning>;
  /** 备份来源（规格 DM-50）。可省：不给就是 null（页面写「未接入备份」）。 */
  backup?: BackupSource;
}

/** 模块要记日志时的最小形状：应用把它的日志器传进来，模块不依赖具体的日志库。 */
export interface DataMapLog {
  warn(info: Record<string, unknown>, message: string): void;
  error(info: Record<string, unknown>, message: string): void;
  /** 执行器的原始输出记在这一级（缺省的日志级别下看不到）。缺省实现可以不给。 */
  debug?(info: Record<string, unknown>, message: string): void;
}

/** 拨好缺省值的依赖：各用例文件从这里拿，不各自写 `deps.x ?? 常量`。 */
export interface ResolvedDataMapDeps extends DataMapDeps {
  repo: DataMapRepo;
  timers: Timers;
  log: DataMapLog;
  now: () => Date;
  tuning: DataMapTuning;
}

/** 一轮（或发成即量那一次）的上下文：中止用的信号，和进这一轮每条日志的编号。 */
export interface Round {
  signal: AbortSignal;
  roundId: string;
}

export interface DataMapContext {
  deps: ResolvedDataMapDeps;
  now(): Date;
  /**
   * 执行器和 git 的原始输出只进日志（规格 DM-06）：连同轮次编号或请求号写平台的日志器，不进接口。
   * 写进日志的执行器报错不带 command——那是远端命令的全部参数（服务器上的路径）；只带 kind、退出码、原始报错。
   */
  record(
    trace: { roundId: string },
    ids: { serverId?: string; projectId?: string },
    output: { stdout: string; stderr: string; exitCode: number | null },
    failed: boolean,
  ): void;
}

export function resolveDataMapDeps(deps: DataMapDeps): ResolvedDataMapDeps {
  return {
    ...deps,
    repo: deps.repo ?? createDataMapRepo(),
    timers: deps.timers ?? createRealTimers(),
    log: deps.log ?? { warn: () => undefined, error: () => undefined },
    now: deps.now ?? ((): Date => new Date()),
    tuning: { ...DEFAULT_TUNING, ...deps.tuning },
  };
}

export function createDataMapContext(deps: ResolvedDataMapDeps): DataMapContext {
  return {
    deps,
    now: deps.now,
    record(trace, ids, output, failed) {
      const info = {
        ...ids,
        roundId: trace.roundId,
        exitCode: output.exitCode,
        stdout: output.stdout,
        stderr: output.stderr,
      };
      if (failed) deps.log.warn(info, "数据地图在服务器上跑命令没有成");
      else deps.log.debug?.(info, "数据地图在服务器上跑了一条只读命令");
    },
  };
}
