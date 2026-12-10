import type { CurrentUser } from "@nexus/contracts";
import type { Db, Executor, Tx } from "@nexus/db";
import type { EventLog, EventRecord } from "@nexus/event-log";
import type { Inspection, SessionsService } from "@nexus/sessions";
import { ruleInspection } from "@nexus/sessions";
import { createRealTimers, type Timers } from "@nexus/timers";
import type { ZodType } from "zod";
import { payloadSchemas } from "./events.ts";
import { createQueueRepo, type QueueRepo, type TaskPatch, type TaskRow } from "./repo.ts";
import type { TaskStatus } from "./schemas.ts";
import { assertTransition, statusOf } from "./transitions.ts";

/**
 * 队列模块的共享形状：依赖、上下文、时长与上限的初值、任务名的生成（设计 05「文件怎么分」）。
 * 时长与长度类是模块常量（规格的初值，设计 05「配置」），构造参数都能替换——测试拨表、换桩靠这个。
 * 环境变量零新增：沙盒配额是会话模块的配置，队列只从 createSandbox 的结果里读「配额满了」。
 */

/**
 * 调用者：形状同工程、会话模块的 Caller（设计 05「模块边界」）。组编号由访问闸在认证时放进请求上下文，
 * 处理函数组装给模块；队列对身份模块零运行时调用。
 */
export type Caller = Pick<CurrentUser, "id" | "isAdmin"> & { groupIds: string[] };

/**
 * 队列 → 会话单向（ADR 0006 的第一种关系）：运行时只调会话模块出口上的这几样，全以「平台自己」这个
 * 没有账号的调用方走。队列只认 SessionsService 上它用到的这几个方法的类型，不依赖会话模块的内部文件。
 */
export type QueueSessions = Pick<
  SessionsService,
  | "createSandbox"
  | "sendMessage"
  | "stopSession"
  | "mergeSandbox"
  | "discardSandbox"
  | "listSandboxes"
  | "sandboxSnapshot"
  | "sessionReceipts"
  | "isTalkSessionOfProject"
>;

/** 模块要记日志时的最小形状：应用把它的日志器传进来，模块不依赖具体的日志库。 */
export interface QueueLog {
  warn(info: Record<string, unknown>, message: string): void;
  error(info: Record<string, unknown>, message: string): void;
}

/**
 * 事实（2026-12-03 T-0093，设计 11「模块边界」）：一条任务此刻的样子里，别的模块在收场时要认的几样。
 * 只读查询 taskFactsOf 回的是它，收场的回调 onSettled 带的也是它（status 只会是后三种）。
 * 字符串没有是空串（同接口上 Task 的记法）；reason 是队列写的一句人话——平台写的常量或常量拼的，不带路径。
 */
export interface QueueTaskFacts {
  taskId: string;
  projectId: string;
  /** 六种状态；收场的回调只会带 done、failed、canceled。 */
  status: TaskStatus;
  /** 没有是空串。 */
  mergeCommit: string;
  /** 队列写的一句人话，没有是空串。 */
  reason: string;
  source: string;
  /** 判重键没有是空串。 */
  dedupeKey: string;
}

/** 收场的那三种：onSettled 只在这些时候调。 */
export type QueueSettledFacts = QueueTaskFacts & { status: "done" | "failed" | "canceled" };

/**
 * 还在排队的任务的事实（2026-12-03 T-0093 复核，编排者定）：七样之外多带尝试次数——只读查询 queuedOfSource 回的是它，
 * 调用方靠它认出人在队列页重试过的任务（attempt 大于 1），清扫没有来路的任务时不碰。别的出口不带这一样。
 */
export type QueueQueuedFacts = QueueTaskFacts & { attempt: number };

/**
 * 时长与上限（设计 05「配置」的表；数值都是初值，没有实测依据，规格「未确定」）。
 */
export interface QueueTuning {
  /** 一拍：定时器间隔（规格 Q-34、Q-45）。 */
  tickMs: number;
  /** 空闲多久转等人（规格 Q-28）。 */
  idleMs: number;
  /** 冲突满几轮转等人（规格 Q-27）。 */
  conflictRounds: number;
  /** 连续几次没派成置失败（规格 Q-21）。 */
  dispatchFailuresMax: number;
  /** 合入连续失败几次转等人（规格 Q-24）。 */
  mergeFailuresMax: number;
  /** 关停时等在跑的那一拍的封顶（规格 Q-47）。 */
  shutdownWaitMs: number;
  /** 就绪窗：60 秒同会话模块的启动超时；余量是等监管器把退出落库（规格 Q-21）。 */
  readyWindowMs: number;
  readyGraceMs: number;
  /** 派发第一拍里拍内等就绪的上限与读快照的间隔：真时间（设计 05「派发」，编排者裁决 8）。 */
  readyWaitMs: number;
  readyPollMs: number;
  /** 清单里已收场的条数；收尾每批读多少份回执（设计 05「配置」）。 */
  closedLimit: number;
  receiptBatch: number;
}

export const DEFAULT_TUNING: Readonly<QueueTuning> = {
  tickMs: 10_000,
  idleMs: 15 * 60_000,
  conflictRounds: 5,
  dispatchFailuresMax: 3,
  mergeFailuresMax: 3,
  shutdownWaitMs: 10_000,
  readyWindowMs: 60_000,
  readyGraceMs: 5_000,
  readyWaitMs: 5_000,
  readyPollMs: 200,
  closedLimit: 50,
  receiptBatch: 50,
};

export interface QueueDeps {
  db: Db;
  repo?: QueueRepo;
  eventLog: Pick<EventLog, "emit">;
  /** 看不看得见一个工程（规格 Q-05、Q-52）。工程模块的 service.canSee 接进来；测试换桩。 */
  canSeeProject(caller: Caller, projectId: string): Promise<boolean>;
  /** 会话模块的用例，组合根接线。 */
  sessions: QueueSessions;
  /** 检查件（规格 Q-09）：和会话模块同一件。缺省规则层。 */
  inspect?: Inspection;
  /** 定时器（规格 Q-45）。缺省真 setTimeout（unref）；测试换成拨表就着的假队列。 */
  timers?: Timers;
  /** 日志。底层原因写在这里，不回给调用方（规格 Q-06）。 */
  log?: QueueLog;
  /** 当前时间。由应用或测试传入，模块不直接读系统时钟。 */
  now?: () => Date;
  /** 时长与上限的替换（缺省见 DEFAULT_TUNING）。 */
  tuning?: Partial<QueueTuning>;
  /**
   * 任务收场的事务提交之后的回调（2026-12-03 T-0093，设计 11「模块边界」；规格 FB-29 的题 2）。可省：不接时队列的行为一字不变。
   * 组合根把意见模块的处置接进来——队列不 import 意见，所以无环。队列**等**它落定（裁决 2，和 onMerged 的「不等待」不同：
   * 意见那一头只是两句 SQL 加一条事件，等它换来收场的那一拍跑完意见已经变了）；同步抛和异步拒绝都只记一行错误日志（带任务编号），
   * 收场本身不受影响。只在五处收场之后调：完成（合入、没有改动、人在会话页合入）、失败（代理报失败、连续没有派成）、取消。
   */
  onSettled?: (facts: QueueSettledFacts) => void | Promise<void>;
}

/** 拨好缺省值的依赖：各用例文件从这里拿，不各自写 `deps.x ?? 常量`。 */
export interface ResolvedQueueDeps extends QueueDeps {
  repo: QueueRepo;
  inspect: Inspection;
  timers: Timers;
  log: QueueLog;
  now: () => Date;
  tuning: QueueTuning;
}

export interface QueueContext {
  deps: ResolvedQueueDeps;
  now(): Date;
  /**
   * 发一条事件，和同一个事务里的业务写入一起成、一起败（规格 Q-55）。
   * payload 先过 events.ts 的形状：多一个键当场抛，不让正文、路径、凭据混出去（规格 Q-54）。
   */
  emit(
    tx: Tx,
    type: string,
    subject: string,
    payload: unknown,
    traceId: string | undefined,
  ): Promise<EventRecord>;
  /**
   * 唯一的改状态入口（规格 Q-13）：表外迁移先在这里挡（代码写错了就抛），再交仓储核对现状再写。
   * 回 undefined 是对不上现状——HTTP 的动作回 409，派发器跳过这一拍。
   */
  transition(ex: Executor, task: TaskRow, patch: TaskPatch): Promise<TaskRow | undefined>;
  /**
   * 收场之后叫一声接了回调的模块（2026-12-03 T-0093，设计 11「回调在哪调、怎么调」）。调用方一律在收场的事务
   * 提交之后 await 它：那时表里已经是收场后的状态，回调里读表读得到。没接回调就直接返回；接了就调，
   * 两种错都在这里接住、只记日志，收场不受影响。
   */
  notifySettled(task: TaskRow): Promise<void>;
}

export function resolveQueueDeps(deps: QueueDeps): ResolvedQueueDeps {
  return {
    ...deps,
    repo: deps.repo ?? createQueueRepo(),
    inspect: deps.inspect ?? ruleInspection,
    timers: deps.timers ?? createRealTimers(),
    log: deps.log ?? { warn: () => undefined, error: () => undefined },
    now: deps.now ?? ((): Date => new Date()),
    tuning: { ...DEFAULT_TUNING, ...deps.tuning },
  };
}

/**
 * 发事件之前先过形状（工程、身份、会话模块同款）：登记里查不到的形状不拦——别处往后加了事件、忘了登记，
 * 不该把业务拦下；登记了的就一个键都不许多（规格 Q-54 的那道闸）。
 */
const PAYLOAD_SCHEMAS: Record<string, ZodType> = payloadSchemas;

export function createQueueContext(deps: ResolvedQueueDeps): QueueContext {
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
          source: "queue",
          subject,
          payload,
          occurredAt: deps.now().toISOString(),
          ...(traceId === undefined ? {} : { traceId }),
        },
        tx,
      );
    },
    async transition(ex, task, patch) {
      assertTransition(statusOf(task.status), statusOf(patch.status ?? task.status));
      return deps.repo.transition(ex, task.id, task.status, patch);
    },
    async notifySettled(task) {
      if (deps.onSettled === undefined) return;
      const facts = toTaskFacts(task);
      const { status } = facts;
      // 调用方只在收场之后调它；这里再认一次，把类型收窄成收场的三种（不在途的才叫得出去）。
      if (status !== "done" && status !== "failed" && status !== "canceled") return;
      try {
        await deps.onSettled({ ...facts, status });
      } catch (err: unknown) {
        // 回调是别的模块的事：它没跑完只记日志，任务照样收了场（规格 FB-29）。漏掉的由那一头的启动对账补。
        deps.log.error({ err, taskId: task.id }, "任务收场的回调没有跑完");
      }
    },
  };
}

/** 一行任务翻成事实：只读查询 taskFactsOf 和收场的回调共用同一份翻法。 */
export function toTaskFacts(row: TaskRow): QueueTaskFacts {
  return {
    taskId: row.id,
    projectId: row.projectId,
    status: statusOf(row.status),
    mergeCommit: row.mergeCommit ?? "",
    reason: row.reason,
    source: row.source,
    dedupeKey: row.dedupeKey ?? "",
  };
}

/** 一行还在排队的任务翻成事实，多带尝试次数：只读查询 queuedOfSource 用。 */
export function toQueuedFacts(row: TaskRow): QueueQueuedFacts {
  return { ...toTaskFacts(row), attempt: row.attempt };
}

/**
 * 任务沙盒的名字（设计 05「派发」的备名）：`task-<任务编号的前 12 位十六进制>-<尝试次数>`，
 * 最长 21 个字符，合会话模块的任务名规则；人工重试换了尝试次数，新沙盒不会撞上留在场上的旧沙盒。
 * 名字只给人认，不用于认领——哪个沙盒是队列的，只看队列自己的任务记录指着谁（规格 Q-19）。
 */
export function taskName(taskId: string, attempt: number): string {
  return `task-${taskId.replaceAll("-", "").slice(0, 12)}-${String(attempt)}`;
}

/** 一个时间列怎么回给调用方：没有是 null，有是带时区的 ISO 8601。 */
export function isoOrNull(value: Date | null): string | null {
  return value === null ? null : value.toISOString();
}
