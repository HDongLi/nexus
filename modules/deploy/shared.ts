import type { CurrentUser } from "@nexus/contracts";
import type { Db, Tx } from "@nexus/db";
import type { EventLog, EventRecord } from "@nexus/event-log";
import type { GitRunner } from "@nexus/projects";
import { ExecutorError, type Executor, type ServersService } from "@nexus/servers";
import { createRealTimers, type Timers } from "@nexus/timers";
import { appendFile, mkdir, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { ZodType } from "zod";
import { STEPS, type StepName, payloadSchemas } from "./events.ts";
import { scriptOf } from "./remote.ts";
import { createDeployRepo, type DeployRepo } from "./repo.ts";
import { LIMITS } from "./schemas.ts";

/**
 * 发布模块的共享形状：依赖、上下文、时长与上限的初值（设计 06b「文件怎么分」的 shared.ts）。
 * 形状也放在这里，是为了让 service.ts 和各用例文件都不必回头引用对方（模块依赖必须无环）。
 * 环境变量零新增：部署钥匙、执行器、裸仓的根都是应用层的配置，模块只认构造参数。
 */

/**
 * 调用者：同工程、会话、队列、服务器模块的 Caller。组编号由访问闸在认证时放进请求上下文，处理函数组装。
 */
export type Caller = Pick<CurrentUser, "id" | "isAdmin"> & { groupIds: string[] };

/**
 * 对服务器模块只认出口上这几样的类型（设计 06b「模块边界」）：canSee、connectionOf，加第二波只增的 factsOf，
 * 和 06a 已经写好的 recordReachability（探测顺带验活）。本模块不 import 它的内部文件、不读它的表。
 */
export type ServerAccess = Pick<
  ServersService,
  "canSee" | "connectionOf" | "factsOf" | "recordReachability"
>;

/** 模块要记日志时的最小形状：应用把它的日志器传进来，模块不依赖具体的日志库。 */
export interface DeployLog {
  warn(info: Record<string, unknown>, message: string): void;
  error(info: Record<string, unknown>, message: string): void;
  /** 事件性的信息。缺省实现可以不给：不记也不影响行为。 */
  info?(info: Record<string, unknown>, message: string): void;
  /** 执行器的原始输出记在这一级（缺省的日志级别下看不到）。缺省实现可以不给。 */
  debug?(info: Record<string, unknown>, message: string): void;
}

/**
 * 时长（规格 RL-50 的表和「未确定」的几个初值；设计 06b「七步」）：数值都是初值，没有实测依据，
 * 都能从构造参数 tuning 替换——测试拨表、换桩靠这个。
 */
export interface DeployTuning {
  /** 探测的节拍：每轮**结束**后约这么多毫秒之后的下一轮；启动后的第一轮也在它之后（规格 RL-28）。 */
  probeMs: number;
  /** 预检那一条 true、启动对账那一条 readlink 的超时（规格 RL-35、RL-52）。 */
  connectTimeoutMs: number;
  /** 一轮探测里那一条状态命令的超时：一台服务器上所有可探的绑定一次问完，给的余量按绑定数算。 */
  statusTimeoutMs: number;
  /** 七步各自的时限（规格 RL-50）：取码 120 秒、构建 600 秒、迁移 600 秒、切换 30 秒、重启 120 秒、健康检查 60 秒；
   * 收尾设计稿没给（「—」），这里给 60 秒，删几个目录用不了这么久。 */
  stepTimeoutMs: Record<StepName, number>;
  /** 迁移那一步里 list 至多用这么多，apply 拿这一步剩余的时间（设计 06b「七步」）。 */
  migrateListMs: number;
  /** 一次发布从头到尾的总时限（规格 RL-50）。 */
  totalMs: number;
  /** 关停时等在跑的发布收手的封顶（规格 RL-51）。 */
  shutdownWaitMs: number;
}

export const DEFAULT_TUNING: Readonly<DeployTuning> = {
  probeMs: 60_000,
  connectTimeoutMs: 10_000,
  statusTimeoutMs: 30_000,
  stepTimeoutMs: {
    fetch: 120_000,
    build: 600_000,
    migrate: 600_000,
    switch: 30_000,
    restart: 120_000,
    health: 60_000,
    cleanup: 60_000,
  },
  migrateListMs: 60_000,
  totalMs: 20 * 60_000,
  shutdownWaitMs: 2_000,
};

export interface DeployDeps {
  db: Db;
  repo?: DeployRepo;
  eventLog: Pick<EventLog, "emit">;
  /** 看不看得见一个工程（规格 G-32）。工程模块的 service.canSee 接进来；测试换桩。 */
  canSeeProject(caller: Caller, projectId: string): Promise<boolean>;
  /** 服务器模块出口上的几样，组合根接线。 */
  servers: ServerAccess;
  /** 执行器（真件或假件）：验活、验证连接、七步共用那一个无状态的实例。 */
  executor: Executor;
  /** 工程裸仓的 git 执行器，只读（规格 RL-54）：最新提交、声明、迁移的预告、导出包。 */
  git: GitRunner;
  /** 裸仓库的目录规则（P-19）。工程模块的 projectRepoPath 接进来，规则只写一处。 */
  repoPathOf(projectId: string): string;
  /**
   * 这个工程有几条在跑的数据工单（规格 RL-35、RL-38；设计 09「模块边界」，2026-12-03 T-0089）：预检多问的一句只读查询。
   * 数据工单模块的 service.runningCount 经组合根接进来（同 P-40 问队列的做法；反过来 import 就成环）。
   * 不给就等于没问（第 6 片既有的用例没接桩时原样全绿）。抛了就往上抛：问不出来不许说「能发」。
   */
  runningDataJobs?: ((projectId: string) => Promise<number>) | undefined;
  /** 平台数据目录（配置项 DATA_DIR）：中转包和原始输出的日志文件落在它下面的 deploy/。 */
  dataDir: string;
  /** 定时器（规格 RL-28、RL-50）。缺省真 setTimeout（unref）；测试换成拨表就着的假队列。 */
  timers?: Timers;
  /** 日志。执行器的原始输出连同发布编号或请求号写在这里，不回给调用方（规格 RL-06）。 */
  log?: DeployLog;
  /** 当前时间。由应用或测试传入，模块不直接读系统时钟。 */
  now?: () => Date;
  /** 时长的替换（缺省见 DEFAULT_TUNING）：七步的时限可以只换其中几步。 */
  tuning?: Partial<Omit<DeployTuning, "stepTimeoutMs">> & {
    stepTimeoutMs?: Partial<Record<StepName, number>>;
  };
  /**
   * 发成那一刻的回调（2026-12-04 T-0097，设计 13 裁决 3；只增、可省）：在发成的事务提交**之后**调用——正常发成和
   * 启动对账判成 recovered 的两条路都经它——不等待，抛错只记日志，发布的成败不看它（同会话模块 onMerged 的接法）。
   * 组合根把数据地图模块的「发成即量」接进来（规格 DM-31、DM-64 的「15 秒内」要它）；不接时数据地图等下一轮。
   */
  onReleaseSucceeded?(input: {
    releaseId: string;
    bindingId: string;
    projectId: string;
    serverId: string;
    commit: string;
  }): void;
}

/** 拨好缺省值的依赖：各用例文件从这里拿，不各自写 `deps.x ?? 常量`。 */
export interface ResolvedDeployDeps extends DeployDeps {
  repo: DeployRepo;
  timers: Timers;
  log: DeployLog;
  now: () => Date;
  tuning: DeployTuning;
}

export interface DeployContext {
  deps: ResolvedDeployDeps;
  now(): Date;
  /**
   * 发一条事件，和同一个事务里的业务写入一起成、一起败（规格 RL-62）。
   * payload 先过 events.ts 的形状：多一个键当场抛，不让档案、路径、原始输出混出去（规格 RL-61）。
   */
  emit(
    tx: Tx,
    type: string,
    subject: string,
    payload: unknown,
    traceId: string | undefined,
  ): Promise<EventRecord>;
  /**
   * 一步失败了：底层原因连同请求号或发布编号写进日志（规格 RL-06）。执行器的错不带远端命令的参数，
   * 只带脚本名和参数个数（审查 D-07 之后，见 loggableError）。
   */
  report(
    step: string,
    ids: { requestId?: string | undefined; releaseId?: string | undefined },
    err: unknown,
  ): void;
  /**
   * 执行器的原始输出只进日志、不进接口也不进事件（规格 RL-06、RL-49）：写平台的日志器，
   * 连同发布编号追加到 <DATA_DIR>/deploy/raw/<工程编号>/<发布编号>.log，一次发布一个文件（规格 RL-59）。
   */
  record(
    ids: { releaseId: string; projectId: string },
    output: { stdout: string; stderr: string; exitCode: number | null },
    failed: boolean,
  ): Promise<void>;
}

export function resolveDeployDeps(deps: DeployDeps): ResolvedDeployDeps {
  return {
    ...deps,
    repo: deps.repo ?? createDeployRepo(),
    timers: deps.timers ?? createRealTimers(),
    log: deps.log ?? { warn: () => undefined, error: () => undefined },
    now: deps.now ?? ((): Date => new Date()),
    tuning: {
      ...DEFAULT_TUNING,
      ...deps.tuning,
      stepTimeoutMs: { ...DEFAULT_TUNING.stepTimeoutMs, ...deps.tuning?.stepTimeoutMs },
    },
  };
}

/**
 * 发事件之前先过形状（工程、队列、服务器模块同款）：登记里查不到的形状不拦——别处往后加了事件、忘了登记，
 * 不该把业务拦下；登记了的就一个键都不许多（规格 RL-61 的那道闸）。
 */
const PAYLOAD_SCHEMAS: Record<string, ZodType> = payloadSchemas;

export function createDeployContext(deps: ResolvedDeployDeps): DeployContext {
  return {
    deps,
    now: deps.now,
    // 写成 async：形状不对时拒绝，而不是同步抛。调用方一律 await，两种写法到了那里都一样。
    async emit(tx, type, subject, payload, traceId) {
      const schema = PAYLOAD_SCHEMAS[type];
      if (schema !== undefined && !schema.safeParse(payload).success) {
        throw new Error(
          `事件 ${type} 的 payload 不合形状：${JSON.stringify(Object.keys(payload as object))}`,
        );
      }
      return deps.eventLog.emit(
        {
          type,
          source: "deploy",
          subject,
          payload,
          occurredAt: deps.now().toISOString(),
          ...(traceId === undefined ? {} : { traceId }),
        },
        tx,
      );
    },
    report(step, ids, err) {
      deps.log.error({ ...ids, step, err: loggableError(err) }, "发布的这一步没有成");
    },
    async record({ releaseId, projectId }, output, failed) {
      const info = {
        projectId,
        releaseId,
        exitCode: output.exitCode,
        stdout: output.stdout,
        stderr: output.stderr,
      };
      if (failed) deps.log.warn(info, "在服务器上跑命令没有成");
      else deps.log.debug?.(info, "在服务器上跑了一条命令");
      const entry = `[${deps.now().toISOString()}] exit=${String(output.exitCode)} failed=${String(failed)}\n--- stdout ---\n${output.stdout}\n--- stderr ---\n${output.stderr}\n`;
      await appendRaw(deps.dataDir, projectId, releaseId, entry);
    },
  };
}

/**
 * 写进平台日志的报错（审查 D-07，2026-12-01）：执行器的错不带 command——那是远端命令的全部参数（服务器上的发布目录、
 * 声明里的构建命令），模块卡「不做什么」的末条不许它进任何日志行；这一栏换成是哪一支脚本（scriptOf）和几个参数。
 * kind、退出码、原始报错、那一句 message 照记（规格 RL-06：原始输出只进平台日志）。别的错原样交出去——
 * git 的报错只有这一处记（deploy-steps 有用例钉着它带着发布编号进日志）。
 */
export function loggableError(err: unknown): unknown {
  if (!(err instanceof ExecutorError)) return err;
  const script = scriptOf(err.command);
  // 本模块的命令是 [sh 或 bash, -c, 脚本, nexus-deploy, 参数…]：前四个不算参数。
  return {
    kind: err.kind,
    exitCode: err.exitCode,
    stderr: err.stderr,
    message: err.message,
    ...(script === undefined ? {} : { script }),
    args: script === undefined ? err.command.length : err.command.length - 4,
  };
}

// ---- 原始输出的日志文件（规格 RL-49、RL-59）：每条发布一个文件，按工程轮换，留最近 LIMITS.rawKeep 次 ----

const rawProjectDir = (dataDir: string, projectId: string): string =>
  join(dataDir, "deploy", "raw", projectId);

async function appendRaw(
  dataDir: string,
  projectId: string,
  releaseId: string,
  entry: string,
): Promise<void> {
  const dir = rawProjectDir(dataDir, projectId);
  await mkdir(dir, { recursive: true });
  await appendFile(join(dir, `${releaseId}.log`), entry, "utf8");
}

/** 一个工程的原始输出目录只留 keepIds 那几次发布的文件；别的删掉。目录不在不算错。 */
export async function pruneRaw(
  dataDir: string,
  projectId: string,
  keepIds: readonly string[],
): Promise<void> {
  const dir = rawProjectDir(dataDir, projectId);
  const keep = new Set(keepIds.map((id) => `${id}.log`));
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name.endsWith(".log") && !keep.has(name))
      await unlink(join(dir, name)).catch(() => undefined);
  }
}

/**
 * 一条发布收场时轮换它那个工程的原始输出（规格 RL-59「每条绑定至多留最近 10 次」，设计 06b「七步」的留痕一段）。
 * 轮换失败只记日志：发布的结果已经落了，不该被几个日志文件拖累。
 */
export async function pruneReleaseLogs(ctx: DeployContext, projectId: string): Promise<void> {
  try {
    const keep = await ctx.deps.repo.recentReleaseIdsPerServer(
      ctx.deps.db,
      projectId,
      LIMITS.rawKeep,
    );
    await pruneRaw(ctx.deps.dataDir, projectId, keep);
  } catch (err) {
    ctx.deps.log.warn({ err, projectId }, "原始输出的日志没有轮换");
  }
}

/**
 * 平台启动时清一遍（设计 06b「七步」的留痕一段）：数据目录下每个有原始输出的工程，
 * 留它每台服务器最近 LIMITS.rawKeep 次发布的文件。keepOf 回一个工程要留的那几次发布的编号。
 */
export async function pruneAllRaw(
  dataDir: string,
  keepOf: (projectId: string) => Promise<string[]>,
): Promise<void> {
  const root = join(dataDir, "deploy", "raw");
  let projects: string[];
  try {
    projects = await readdir(root);
  } catch {
    return;
  }
  for (const projectId of projects) {
    // 读不出留哪几次（库一时连不上）就跳过这个工程：宁可多留几个文件，不可把它们全删了。
    let keep: string[];
    try {
      keep = await keepOf(projectId);
    } catch {
      continue;
    }
    await pruneRaw(dataDir, projectId, keep);
  }
}

/** 七项都还没轮到：建发布记录时 steps 那一列的初值。 */
export function pendingSteps(): Array<{
  name: StepName;
  status: "pending";
  startedAt: null;
  finishedAt: null;
  reason: string;
}> {
  return STEPS.map((name) => ({
    name,
    status: "pending",
    startedAt: null,
    finishedAt: null,
    reason: "",
  }));
}

export { LIMITS };
