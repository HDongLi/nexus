import type { Db, Tx } from "@nexus/db";
import type { EventLog, EventRecord } from "@nexus/event-log";
import type { SessionsService } from "@nexus/sessions";
import { createRealTimers, type Timers } from "@nexus/timers";
import type { ZodType } from "zod";
import { payloadSchemas } from "./events.ts";
import { createInspectionRepo, type InspectionRepo } from "./repo.ts";

/**
 * 安检模块的共享形状：依赖、上下文、时长与上限的初值（设计 12「文件怎么分」的 shared.ts，2026-12-03 T-0095）。
 * 形状放在这里，是为了让 service.ts 和各用例文件都不必回头引用对方（模块依赖必须无环）。
 * 环境变量零新增：凭据是应用层的配置（INSPECTION_MODEL_CREDENTIAL），模块只认构造参数，收进内存之后不进库、日志、事件、响应。
 */

/** 模块要记日志时的最小形状：应用把它的日志器传进来，模块不依赖具体的日志库。请求头里有凭据，本模块不把请求头写进日志。 */
export interface InspectionLog {
  warn(info: Record<string, unknown>, message: string): void;
  error(info: Record<string, unknown>, message: string): void;
  /** 事件性的信息（探活被拒、排队满了、会话已经不在了）。缺省实现可以不给：不记也不影响行为。 */
  info?(info: Record<string, unknown>, message: string): void;
}

/**
 * 时长与上限（设计 12「行为」；数值都是初值，没有实测依据，规格「未确定」），都能从构造参数 tuning 替换——测试拨表靠这个。
 */
export interface InspectionTuning {
  /** 探活的节拍：每轮**结束**之后约这么多毫秒之后的下一轮（规格 IN-16，初值 60 秒）。启动后的第一轮不等。 */
  probeIntervalMs: number;
  /** 一次探活至多等这么久（旧值 2 秒）。 */
  probeTimeoutMs: number;
  /** 同一个原因的「没答上」事件至多这么久一条（规格 IN-26，初值 60 秒）。 */
  unansweredEventMs: number;
  /** 同时在途的问一次至多几条：本机的小模型一次答一题，多了只是互相等。 */
  maxInFlight: number;
  /** 等着轮到的至多几条；排满了再来的丢掉。排着的不占定时器。 */
  maxQueued: number;
  /** 超过这么多码点的文本不问模型层（规格 IN-23，旧值 6000）。 */
  reviewMaxCodepoints: number;
  /** 回应体至多这么多字节，超了按没答上（设计 12「问答协议」：64 KiB）。 */
  replyMaxBytes: number;
  /** 关停时等在途的调用收手的封顶。 */
  shutdownWaitMs: number;
  /** 「排队满了」的警告一分钟内只记第一行（照 Q-49 的限流口径）。 */
  dropWarnMs: number;
}

/** 缺省值（规格的初值和旧值；单元测试钉着这张表，规格 IN-09「缺省值写在代码里」）。 */
export const DEFAULT_TUNING: Readonly<InspectionTuning> = {
  probeIntervalMs: 60_000,
  probeTimeoutMs: 2_000,
  unansweredEventMs: 60_000,
  maxInFlight: 2,
  maxQueued: 16,
  reviewMaxCodepoints: 6_000,
  replyMaxBytes: 64 * 1024,
  shutdownWaitMs: 2_000,
  dropWarnMs: 60_000,
};

/** 对会话模块只认出口上的一样（IN-37）：给一个会话追加一条系统条目。 */
export type SessionNotices = Pick<SessionsService, "appendSystemEntry">;

export interface InspectionDeps {
  db: Db;
  repo?: InspectionRepo;
  /** emit 发自己的四个事件；list 读最近记录（自己发的三个加会话模块的 message.redacted，经事件日志的公开读接口）。 */
  eventLog: Pick<EventLog, "emit" | "list">;
  /**
   * 模型层的凭据（配置项 INSPECTION_MODEL_CREDENTIAL）：只在内存里。只剩空白的当没配（应用层已经归一）。
   * 表里、接口上、事件里、日志里都没有它——状态里只回「配没配」。
   */
  credential?: string | undefined;
  /** 会话模块出口上的用例（组合根接线；在会话模块之后才装好，所以多半是一个闭包对象）。 */
  sessions: SessionNotices;
  /** 定时器。缺省真 setTimeout（unref）；测试换成拨表就着的假队列。 */
  timers?: Timers;
  log?: InspectionLog;
  /** 当前时间。由应用或测试传入，模块不直接读系统时钟。 */
  now?: () => Date;
  /** 时长与上限的替换（缺省见 DEFAULT_TUNING）。 */
  tuning?: Partial<InspectionTuning>;
}

/** 拨好缺省值的依赖：各用例文件从这里拿，不各自写 `deps.x ?? 常量`。 */
export interface ResolvedInspectionDeps extends InspectionDeps {
  repo: InspectionRepo;
  timers: Timers;
  log: InspectionLog;
  now: () => Date;
  tuning: InspectionTuning;
}

/** 模块的上下文：拨好缺省值的依赖加发事件的那一句。 */
export interface InspectionContext {
  deps: ResolvedInspectionDeps;
  now(): Date;
  /**
   * 发一条事件，没有 subject（配置和自检是全平台的事，模型层的两条在载荷里带了会话和工程）。
   * 给了事务就和事务里的业务写入一起成、一起败（规格 IN-13、IN-30）；单独发的给 undefined。
   * payload 先过 events.ts 的形状：多一个键、少一个键，都当场抛，不让正文、样例、凭据混出去（IN-29）。
   */
  emit(
    tx: Tx | undefined,
    type: string,
    payload: unknown,
    traceId: string | undefined,
  ): Promise<EventRecord>;
}

export function resolveInspectionDeps(deps: InspectionDeps): ResolvedInspectionDeps {
  return {
    ...deps,
    repo: deps.repo ?? createInspectionRepo(),
    timers: deps.timers ?? createRealTimers(),
    log: deps.log ?? { warn: () => undefined, error: () => undefined },
    now: deps.now ?? ((): Date => new Date()),
    tuning: { ...DEFAULT_TUNING, ...deps.tuning },
  };
}

/**
 * 发事件之前先过形状（工程、会话、发布模块同款）：登记里查不到的形状不拦——别处往后加了事件、忘了登记，
 * 不该把业务拦下；登记了的就一个键都不许多（规格 IN-29 的那道闸）。
 */
const PAYLOAD_SCHEMAS: Record<string, ZodType> = payloadSchemas;

export function createInspectionContext(deps: ResolvedInspectionDeps): InspectionContext {
  return {
    deps,
    now: deps.now,
    // 写成 async：形状不对时拒绝，而不是同步抛。调用方一律 await，两种写法到了那里都一样。
    async emit(tx, type, payload, traceId) {
      const schema = PAYLOAD_SCHEMAS[type];
      if (schema !== undefined && !schema.safeParse(payload).success) {
        throw new Error(
          `事件 ${type} 的 payload 不合形状：${JSON.stringify(Object.keys(payload as object))}`,
        );
      }
      return deps.eventLog.emit(
        {
          type,
          source: "inspection",
          payload,
          occurredAt: deps.now().toISOString(),
          ...(traceId === undefined ? {} : { traceId }),
        },
        tx,
      );
    },
  };
}
