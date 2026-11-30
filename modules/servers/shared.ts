import type { CurrentUser } from "@nexus/contracts";
import type { Db, Tx } from "@nexus/db";
import type { EventLog, EventRecord } from "@nexus/event-log";
import { createRealTimers, type Timers } from "@nexus/timers";
import type { ZodType } from "zod";
import type { Connection, Executor } from "./executor.ts";
import { payloadSchemas } from "./events.ts";
import {
  createServersRepo,
  type ServerRecord,
  type ServersRepo,
  type VisibilityScope,
} from "./repo.ts";
import { DEFAULT_LIMITS, type Limits } from "./rules.ts";

/**
 * 服务器模块的共享形状：依赖、结果、上下文、时长与上限的初值（设计 06a「文件怎么分」的 shared.ts）。
 * 形状也放在这里，是为了让 service.ts 和各用例文件都不必回头引用对方（模块依赖必须无环）。
 * 环境变量零新增：部署钥匙和执行器的选择是应用层的配置，模块只认构造参数。
 */

/**
 * 调用者：同工程、会话、队列模块的 Caller。组编号由访问闸在认证时放进请求上下文，处理函数组装。
 */
export type Caller = Pick<CurrentUser, "id" | "isAdmin"> & { groupIds: string[] };

/** 可见性判定：从调用者交出范围（规格 RL-15）。清单、按编号读、canSee 三处都只问它。 */
export type Visibility = (caller: Caller) => VisibilityScope;

/** 缺省的可见性：管理员全部；否则没被认领的，或我所在的任何一个组认领的（规格裁决题 7）。 */
export const callerScope: Visibility = (caller) =>
  caller.isAdmin ? { kind: "all" } : { kind: "claimed", groupIds: caller.groupIds };

/** 「这个用户组在不在」（规格 RL-16）。身份模块的唯一公开查询，由组合根接到这里。 */
export type GroupExists = (groupId: string) => Promise<boolean>;

/** 模块要记日志时的最小形状：应用把它的日志器传进来，模块不依赖具体的日志库。 */
export interface ServersLog {
  warn(info: Record<string, unknown>, message: string): void;
  error(info: Record<string, unknown>, message: string): void;
  /** 执行器跑成的原始输出记在这一级（缺省的日志级别下看不到）。缺省实现可以不给。 */
  debug?(info: Record<string, unknown>, message: string): void;
}

/** 时长与上限（设计 06a「配置」）：数值都是初值，没有实测依据，规格「未确定」。 */
export interface ServersTuning {
  /** 验活的间隔：每轮结束后约这么多毫秒之后的下一轮（规格 RL-21，沿用旧值）。 */
  keepaliveMs: number;
  /** 一条命令的超时：验活和验证连接都是它（规格 RL-20）。 */
  commandTimeoutMs: number;
  /** 关停时等在跑的那一轮的封顶。 */
  shutdownWaitMs: number;
  /** 长度的上限：路由那一层按缺省值把关；这里再判一遍，测试拨表用。 */
  limits: Limits;
}

/** 构造参数里可以只换其中几样；上限也可以只换几项，其余取缺省。 */
export type TuningOverride = Partial<Omit<ServersTuning, "limits">> & { limits?: Partial<Limits> };

export const DEFAULT_TUNING: Readonly<ServersTuning> = {
  keepaliveMs: 180_000,
  commandTimeoutMs: 10_000,
  shutdownWaitMs: 2_000,
  limits: DEFAULT_LIMITS,
};

export interface ServersDeps {
  db: Db;
  repo?: ServersRepo;
  eventLog: Pick<EventLog, "emit">;
  /** 「用户组在不在」。身份模块的公开查询，组合根接线；测试换桩（规格 RL-16）。 */
  groupExists: GroupExists;
  /** 执行器（真件或假件），组合根接线。本模块内部只认接口。 */
  executor: Executor;
  /** 可见性判定。缺省 callerScope；测试换成恒假、恒真。发布模块对服务器的可见性只问 service.canSee（规格 RL-08）。 */
  canSee?: Visibility;
  /** 定时器（规格 RL-21）。缺省真 setTimeout（unref）；测试换成拨表就着的假队列。 */
  timers?: Timers;
  /** 日志。执行器的原始输出连同请求号写在这里，不回给调用方（规格 RL-06）。 */
  log?: ServersLog;
  /** 当前时间。由应用或测试传入，模块不直接读系统时钟。 */
  now?: () => Date;
  /** 单调时钟，量验证连接的用时（毫秒）。缺省 performance.now；测试拨表用。 */
  mono?: () => number;
  /** 时长与上限的替换（缺省见 DEFAULT_TUNING）。 */
  tuning?: TuningOverride;
}

/** 拨好缺省值的依赖：各用例文件从这里拿，不各自写 `deps.x ?? 常量`。 */
export interface ResolvedServersDeps extends ServersDeps {
  repo: ServersRepo;
  canSee: Visibility;
  timers: Timers;
  log: ServersLog;
  now: () => Date;
  mono: () => number;
  tuning: ServersTuning;
}

export interface ServersContext {
  deps: ResolvedServersDeps;
  now(): Date;
  /**
   * 发一条事件，和同一个事务里的业务写入一起成、一起败（规格 RL-62）。
   * payload 先过 events.ts 的形状：多一个键当场抛，不让档案、路径、凭据混出去（规格 RL-61）。
   */
  emit(
    tx: Tx,
    type: string,
    subject: string,
    payload: unknown,
    traceId: string | undefined,
  ): Promise<EventRecord>;
  /** 一步失败了：底层原因连同请求号写进日志（规格 RL-06）。 */
  report(step: string, serverId: string, traceId: string | undefined, err: unknown): void;
  /** 执行器的原始输出只进日志：标准输出、标准错误，连同请求号或这一轮的编号（规格 RL-06、RL-61）。 */
  record(
    serverId: string,
    trace: { requestId?: string | undefined; roundId?: string | undefined },
    output: { stdout: string; stderr: string; exitCode: number | null },
    failed: boolean,
  ): void;
}

/** 接口上的一台服务器（规格的 Server，十键），时间已转成带时区的 ISO 8601。 */
export interface ServerView {
  id: string;
  name: string;
  baseUrl: string;
  avatar: string;
  note: string;
  reachability: ServerRecord["reachability"];
  reachabilityCheckedAt: string;
  lastReachableAt: string;
  createdAt: string;
  updatedAt: string;
}

/** 接口上的设置（规格的 ServerSettings，两键）。 */
export interface ServerSettings {
  connection: Connection | null;
  appRoot: string;
}

/**
 * 发布模块要的两样登记的事实（设计 06b 裁决第 9 题，2026-11-30 第二波只增）：服务器的名字和应用根目录。
 * 不进接口；给发布模块发起那一刻记名字、拼远端路径用。
 */
export interface ServerFacts {
  name: string;
  /** 空串是没配。 */
  appRoot: string;
}

export interface CreateServerInput {
  name: string;
  baseUrl?: string | undefined;
  avatar?: string | undefined;
  note?: string | undefined;
}

/** 四样里至少带一个，由路由的形状保证；没带的键保持原值。 */
export interface UpdateServerInput {
  name?: string | undefined;
  baseUrl?: string | undefined;
  avatar?: string | undefined;
  note?: string | undefined;
}

/** 形状不合（只在构造参数把上限调低时才会走到：路由那一层已经按缺省的上限把过关）。field 点名是哪一项。 */
export type Invalid = { kind: "invalid"; field: string };

export type CreateServerResult =
  | { kind: "ok"; server: ServerRecord }
  /** 名字已被占用，不分大小写（规格 RL-11）。 */
  | { kind: "name_taken" }
  | Invalid;

export type UpdateServerResult =
  | { kind: "ok"; server: ServerRecord }
  | { kind: "not_found" }
  | { kind: "name_taken" }
  | Invalid;

export type RemoveServerResult =
  | { kind: "ok" }
  | { kind: "not_found" }
  /** 库的引用约束拒绝的：这台服务器上还有绑定（规格 RL-19）。 */
  | { kind: "has_bindings" };

export type SetSettingsResult =
  | { kind: "ok"; settings: ServerSettings }
  | { kind: "not_found" }
  | Invalid;

export type VerifyResult =
  | { kind: "ok"; latencyMs: number }
  /** 不通：reason 是一句人话（规格 RL-20）。 */
  | { kind: "failed"; reason: string }
  | { kind: "not_found" }
  /** 平台没配部署钥匙，或这台没配连接档案（规格 RL-14、RL-20）。 */
  | { kind: "unconfigured" };

export type GroupServersResult =
  | { kind: "ok"; serverIds: string[] }
  | { kind: "not_found" }
  | { kind: "no_change"; serverIds: string[] }
  /** 请求里有不存在的服务器编号（规格 RL-16）。 */
  | { kind: "unknown_server" };

export function resolveServersDeps(deps: ServersDeps): ResolvedServersDeps {
  return {
    ...deps,
    repo: deps.repo ?? createServersRepo(),
    canSee: deps.canSee ?? callerScope,
    timers: deps.timers ?? createRealTimers(),
    log: deps.log ?? { warn: () => undefined, error: () => undefined },
    now: deps.now ?? ((): Date => new Date()),
    mono: deps.mono ?? ((): number => performance.now()),
    tuning: {
      ...DEFAULT_TUNING,
      ...deps.tuning,
      limits: { ...DEFAULT_LIMITS, ...deps.tuning?.limits },
    },
  };
}

/**
 * 发事件之前先过形状（工程、队列模块同款）：登记里查不到的形状不拦——别处往后加了事件、忘了登记，
 * 不该把业务拦下；登记了的就一个键都不许多（规格 RL-61 的那道闸）。
 */
const PAYLOAD_SCHEMAS: Record<string, ZodType> = payloadSchemas;

export function createServersContext(deps: ResolvedServersDeps): ServersContext {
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
          source: "servers",
          subject,
          payload,
          occurredAt: deps.now().toISOString(),
          ...(traceId === undefined ? {} : { traceId }),
        },
        tx,
      );
    },
    report(step, serverId, traceId, err) {
      deps.log.error({ requestId: traceId, serverId, step, err }, "服务器登记的这一步没有成");
    },
    record(serverId, trace, output, failed) {
      // 请求号和这一轮的编号只带存在的那一个；原始输出原样进日志，不回接口、不进事件（规格 RL-06）。
      const info = {
        serverId,
        ...trace,
        exitCode: output.exitCode,
        stdout: output.stdout,
        stderr: output.stderr,
      };
      if (failed) deps.log.warn(info, "在服务器上跑命令没有成");
      else deps.log.debug?.(info, "在服务器上跑了一条命令");
    },
  };
}

// 「违反唯一约束」「被引用约束拦下」的判定住在 @nexus/db（沿 cause 链找 23505、23001/23503）：
// drizzle 把查询错误包在它自己的错误里，只看最外层会把冲突当成别的故障（2026-11-27 实弹）。这里转出口。
export { isForeignKeyViolation, isUniqueViolation } from "@nexus/db";
