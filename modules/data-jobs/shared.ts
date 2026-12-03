import type { CurrentUser } from "@nexus/contracts";
import type { Db, Tx } from "@nexus/db";
import type { EventLog, EventRecord } from "@nexus/event-log";
import type { Executor, ServersService } from "@nexus/servers";
import { createRealTimers, type Timers } from "@nexus/timers";
import type { ZodType } from "zod";
import { payloadSchemas } from "./events.ts";
import { createDataJobsRepo, type DataJobsRepo } from "./repo.ts";
import { errorFacts } from "./sentences.ts";

/**
 * 数据工单模块的共享形状：依赖、上下文、时长与上限的缺省（设计 09「文件怎么分」的 shared.ts、「配置」，2026-12-03 T-0089）。
 * 形状也放在这里，是为了让 service.ts 和各用例文件都不必回头引用对方（模块依赖必须无环）。
 * 环境变量零新增：暂存根、执行器、发布模块的只读查询都是应用层的配置，模块只认构造参数。
 */

/** 调用者：同工程、队列、发布模块的 Caller。组编号由访问闸在认证时放进请求上下文，处理函数组装。 */
export type Caller = Pick<CurrentUser, "id" | "isAdmin"> & { groupIds: string[] };

/**
 * 对服务器模块只认出口上这几样的类型（设计 09「模块边界」）：connectionOf、factsOf，加本片要它加的 download（已在 Executor 上）。
 * 本模块不 import 它的内部文件、不读它的表。
 */
export type ServerAccess = Pick<ServersService, "connectionOf" | "factsOf">;

/** 模块要记日志时的最小形状：应用把它的日志器传进来，模块不依赖具体的日志库。 */
export interface DataJobsLog {
  warn(info: Record<string, unknown>, message: string): void;
  error(info: Record<string, unknown>, message: string): void;
  /** 事件性的信息、工程的原文这类缺省级别下看不到的。缺省实现可以不给：不记也不影响行为。 */
  info?(info: Record<string, unknown>, message: string): void;
  debug?(info: Record<string, unknown>, message: string): void;
}

/**
 * 时长与上限（设计 09「配置」的表；数值都是初值，没有实测依据，规格「未确定」）。构造参数都能替换——测试拨表、换桩靠这个。
 */
export interface DataJobsTuning {
  /** 有排队的工单时一拍多久（规格 DJ-43）。 */
  tickMs: number;
  /** 全平台同时 in 跑的工单数（规格 DJ-43）。 */
  concurrency: number;
  /** 一次调工程至多等多久（规格 DJ-71）。 */
  callTimeoutMs: number;
  /** 一次传文件（送、取）至多等多久。 */
  transferTimeoutMs: number;
  /** 建目录、送请求体、看成品、清交接目录各一步的时限。 */
  stepTimeoutMs: number;
  /** 一片的上限（规格 DJ-16）。 */
  chunkMaxBytes: number;
  /** 收件进度多久落一次库（规格 DJ-09）。 */
  progressFlushMs: number;
  /** 分片会话多久没活动算过期（规格 DJ-21）。 */
  sessionIdleMs: number;
  /** 收场的工单留多久（规格 DJ-57、DJ-34）。 */
  settledTtlMs: number;
  /** 收场的至多留几条（规格 DJ-57）。 */
  settledKeep: number;
  /** 清扫多久一轮（规格 DJ-21、DJ-57）。 */
  sweepIntervalMs: number;
  /** 关停时等在途的调用多久（任务书 §11 条款 15 的 10 秒之内，留余量给别的模块）。 */
  shutdownWaitMs: number;
  /** 页面清单已收场那一段的缺省和上限（规格 DJ-24）。 */
  settledLimit: number;
  settledLimitMax: number;
  /** 兼容面清单的缺省条数（规格 DJ-24）。 */
  compatLimit: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export const DEFAULT_TUNING: Readonly<DataJobsTuning> = {
  tickMs: 1_000,
  concurrency: 1,
  callTimeoutMs: 30 * MINUTE,
  transferTimeoutMs: 10 * MINUTE,
  stepTimeoutMs: 30_000,
  chunkMaxBytes: 1024 * 1024,
  progressFlushMs: 5_000,
  sessionIdleMs: 12 * HOUR,
  settledTtlMs: 24 * HOUR,
  settledKeep: 500,
  sweepIntervalMs: 60 * MINUTE,
  shutdownWaitMs: 2_000,
  settledLimit: 50,
  settledLimitMax: 200,
  compatLimit: 100,
};

/** 导出业务参数的上限（规格 DJ-28）。 */
export const PARAMS_MAX_BYTES = 16 * 1024;

export interface DataJobsDeps {
  db: Db;
  repo?: DataJobsRepo;
  eventLog: Pick<EventLog, "emit">;
  /** 看不看得见一个工程（规格 DJ-04、DJ-59，G-32）。工程模块的 service.canSee 接进来；测试换桩。 */
  canSeeProject(caller: Caller, projectId: string): Promise<boolean>;
  /** 短名换工程（规格 DJ-66）：工程模块的 service.bySlug 接进来。只读库、不判可见性。 */
  bySlug(slug: string): Promise<{ id: string } | undefined>;
  /** 调用者看得见的工程的全集（规格 DJ-22、DJ-23）：工程模块的 service.list 接进来，兼容面不指定工程时先滤后截；短名给清单条目的 app。 */
  visibleProjects(caller: Caller): Promise<ReadonlyArray<{ id: string; slug: string }>>;
  /** 这个工程最近一次发成的启用中的绑定（规格 DJ-46）：发布模块的 service.deployedTargetOf 接进来；本模块不读绑定表。 */
  deployedTarget(projectId: string): Promise<DeployedTarget | undefined>;
  /** 服务器模块出口上的两样，组合根接线。 */
  servers: ServerAccess;
  /** 执行器（真件或假件）：送文件、取成品、四支脚本共用那一个无状态的实例。 */
  executor: Executor;
  /** 暂存盘的根目录（配置项 DATA_JOBS_ROOT）。启动时已经建出来；集成测试指到临时目录。 */
  stagingRoot: string;
  /** 定时器（规格 DJ-43、DJ-57）。缺省真 setTimeout（unref）；测试换成拨表就着的假队列。 */
  timers?: Timers;
  /** 日志。工程的原文连同工单编号写在这里，不回给调用方（规格 DJ-05、DJ-51）。 */
  log?: DataJobsLog;
  /** 当前时间。由应用或测试传入，模块不直接读系统时钟。 */
  now?: () => Date;
  /** 时长与上限的替换（缺省见 DEFAULT_TUNING）。 */
  tuning?: Partial<DataJobsTuning>;
}

/** 发布模块回的「工程的数据接口在哪」那三样（同 @nexus/deploy 的 DeployedTarget 形状；这里只认类型，不 import 它）。 */
export interface DeployedTarget {
  bindingId: string;
  serverId: string;
  port: number;
}

/** 拨好缺省值的依赖：各用例文件从这里拿，不各自写 `deps.x ?? 常量`。 */
export interface ResolvedDataJobsDeps extends DataJobsDeps {
  repo: DataJobsRepo;
  timers: Timers;
  log: DataJobsLog;
  now: () => Date;
  tuning: DataJobsTuning;
}

export interface DataJobsContext {
  deps: ResolvedDataJobsDeps;
  now(): Date;
  /**
   * 发一条事件，和同一个事务里的业务写入一起成、一起败（规格 DJ-62）。
   * payload 先过 events.ts 的形状：多一个键当场抛，不让路径、工程的原文、业务参数混出去（规格 DJ-61）。
   */
  emit(
    tx: Tx,
    type: string,
    subject: string,
    payload: unknown,
    traceId: string | undefined,
  ): Promise<EventRecord>;
  /** 一条工单的一步出了执行器之外、或没有专门一句的错时，底层原因的 code、syscall、类名连同工单编号写进日志（规格 DJ-05）。 */
  report(dataJobId: string, err: unknown): void;
  /**
   * 叫醒派工器一拍（规格 DJ-10、DJ-19、DJ-26、DJ-40）。派工器要这个上下文来跑一拍，装成之后由 index.ts 把它换上；
   * 换上之前是空操作——那时还没有任何工单，叫不叫都一样。
   */
  wake(): void;
}

export function resolveDataJobsDeps(deps: DataJobsDeps): ResolvedDataJobsDeps {
  return {
    ...deps,
    repo: deps.repo ?? createDataJobsRepo(),
    timers: deps.timers ?? createRealTimers(),
    log: deps.log ?? { warn: () => undefined, error: () => undefined },
    now: deps.now ?? ((): Date => new Date()),
    tuning: { ...DEFAULT_TUNING, ...deps.tuning },
  };
}

/**
 * 发事件之前先过形状（工程、队列、发布模块同款）：登记里查不到的形状不拦——别处往后加了事件、忘了登记，
 * 不该把业务拦下；登记了的就一个键都不许多（规格 DJ-61 的那道闸）。
 */
const PAYLOAD_SCHEMAS: Record<string, ZodType> = payloadSchemas;

export function createDataJobsContext(deps: ResolvedDataJobsDeps): DataJobsContext {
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
          source: "data-jobs",
          subject,
          payload,
          occurredAt: deps.now().toISOString(),
          ...(traceId === undefined ? {} : { traceId }),
        },
        tx,
      );
    },
    report(dataJobId, err) {
      // 只记 code、syscall、类名：原始错误里有暂存盘上的路径（2026-12-04 审查复核新出的问题 2，口径同 D-09）。
      deps.log.error({ ...errorFacts(err), dataJobId }, "这条工单的一步没有成");
    },
    wake: () => undefined,
  };
}

/** 一个时间列怎么回给调用方：没有是 null，有是带时区的 ISO 8601。 */
export function isoOrNull(value: Date | null): string | null {
  return value === null ? null : value.toISOString();
}
