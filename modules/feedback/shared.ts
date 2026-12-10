import type { CurrentUser } from "@nexus/contracts";
import type { Db, Tx } from "@nexus/db";
import type { EventLog, EventRecord } from "@nexus/event-log";
import type { QueueService, QueueSettledFacts } from "@nexus/queue";
import type { InspectionHit } from "@nexus/sessions";
import type { ZodType } from "zod";
import { payloadSchemas } from "./events.ts";
import { createRateLimiter, type RateLimiter } from "./rate-limit.ts";
import { createFeedbackLikesRepo, type FeedbackLikesRepo } from "./repo-likes.ts";
import { createFeedbackRepo, type FeedbackRepo, type ItemRow, type PostRow } from "./repo.ts";
import { RATE_WINDOW_MS } from "./schemas.ts";

/**
 * 意见模块的共享形状：调用者、依赖、上下文（emit）、初值（设计 11「文件怎么分」）。
 * 依赖只有一个方向（设计 11「模块边界」）：feedback → queue → sessions → projects，另依赖 event-log、http-kit、contracts、db。
 * 对工程模块零 import（运行时经组合根给函数）；对队列模块只 import 出口的类型，实例经组合根给；队列不 import 意见，所以无环。
 * 环境变量零新增：限频的窗口是模块常量（规格的初值），构造参数能替换——测试拨表靠这个。
 */

/**
 * 调用者：形状同工程、队列模块的 Caller。组编号由访问闸在认证时放进请求上下文，处理函数组装给模块；
 * 意见对身份模块零运行时调用（规格 FB-07）。
 */
export type Caller = Pick<CurrentUser, "id" | "isAdmin"> & {
  groupIds: string[];
  /** HTTP 路由上由 requireUser 一并带入，供跨面出站入列附带提交人用户名与显示名（2026-12-10 T-0117）。 */
  username?: string | undefined;
  displayName?: string | undefined;
};

/**
 * 意见 → 队列单向（ADR 0006 的第一种关系）：只认队列出口上这几样的类型——入队用例、只读的事实查询，
 * 外加清孤儿用的两样（2026-12-03 T-0093 审查的观察 a、b）：某来源还在排队的任务、平台取消一条排队中的。
 */
export type QueuePort = Pick<
  QueueService,
  "enqueueInternal" | "taskFactsOf" | "queuedOfSource" | "cancelQueued"
>;

/** 收场的回调带的形状：队列出口导出的事实，收场的那三种（设计 11「模块边界」）。 */
export type SettledFacts = QueueSettledFacts;

/** 模块要记日志时的最小形状：应用把它的日志器传进来，模块不依赖具体的日志库。 */
export interface FeedbackLog {
  warn(info: Record<string, unknown>, message: string): void;
  error(info: Record<string, unknown>, message: string): void;
}

/**
 * 404 的三句话（设计 11「契约」的失败表）。「看不见」和「不存在」在同一条路由上逐字相同（规格 FB-05）：
 * 提交和点赞那两条不告诉人工程在不在；只有「接受时工程已经删了」句子不同——那时意见本身是在的，说清楚是工程没了。
 */
export const MESSAGES = {
  noItem: "没有这条意见",
  noProject: "没有这个工程",
  projectDeleted: "这条意见的工程已经删除，接受不了：可以驳回，或先放着",
} as const;

/** 一条意见连它的时间线和「调用者自己赞没赞」，用例之间递的是这个；翻成接口形状在 index.ts。 */
export interface FeedbackView {
  row: ItemRow;
  posts: PostRow[];
  liked: boolean;
}

export interface Counts {
  pending: number;
  questioned: number;
}

/** 用例的几种回话；处理函数按它挑状态码和码（设计 11「契约」的失败表）。 */
export type Ok<T> = { kind: "ok"; value: T };
export type NotFound = { kind: "not_found"; message: string };
export type Invalid = { kind: "invalid"; field: string; message: string };
export type RateLimited = { kind: "rate_limited"; retryAfterSeconds: number };
export type NotPending = { kind: "not_pending" };
export type ItemQueued = { kind: "item_queued" };
export type ManagedOnDev = { kind: "managed_on_dev" };
export type Blocked = { kind: "blocked"; hits: readonly InspectionHit[] };
/** 入队用例说入参不合：文本已经校验过，出现即接线错误——记错误日志、回 500（设计 11「接受进队列」第 5 步）。 */
export type WiringError = { kind: "internal_error" };

export interface ProdFeedbackCreatedNotice {
  itemId: string;
  projectId: string;
  projectSlug: string;
  type: "bug" | "idea" | "question";
  text: string;
  createdById: string;
  authorUsername?: string | undefined;
  authorDisplayName?: string | undefined;
  createdAt: string;
}

export interface ProdFeedbackRepliedNotice {
  itemId: string;
  postId: string;
  createdById: string;
  authorUsername?: string | undefined;
  authorDisplayName?: string | undefined;
  text: string;
  at: string;
}

export interface FeedbackDeps {
  db: Db;
  /** 意见与时间线的仓储；缺省真的。测试换成写入之后故意抛错的（规格 FB-37）。 */
  repo?: FeedbackRepo;
  /** 点赞的仓储；缺省真的。 */
  likesRepo?: FeedbackLikesRepo;
  eventLog: Pick<EventLog, "emit">;
  /** 看不看得见一个工程（规格 FB-05）。工程模块的 service.canSee 接进来；测试换桩。 */
  canSeeProject(caller: Caller, projectId: string): Promise<boolean>;
  /** 工程短名（裁决 5）：接受的答复里写「进了哪个工程的队列」。工程模块的 service.slugOf 接进来。 */
  slugOf(projectId: string): Promise<string | undefined>;
  /** 队列出口的入队用例、事实查询和取消没有意见指着的任务那两样，组合根接线；测试换成计数的桩。 */
  queue: QueuePort;
  /** 日志。 */
  log?: FeedbackLog;
  /** 当前时间。由应用或测试传入，模块不直接读系统时钟。 */
  now?: () => Date;
  /** 限频窗口的替换（缺省 60 秒，规格 FB-09 的初值）。 */
  rateWindowMs?: number;
  /** 启用跨面桥的 Prod 面防脑裂守卫：reject/question/note 统一回 409 feedback_managed_on_dev（2026-12-10 T-0117）。 */
  managedOnDev?: boolean | undefined;
  /** Prod 新建意见提交后的跨面发件箱入列钩子（异常仅记日志绝不打断主请求）。 */
  onProdFeedbackCreated?: ((notice: ProdFeedbackCreatedNotice) => void | Promise<void>) | undefined;
  /** Prod 追加留言提交后的跨面发件箱入列钩子（异常仅记日志绝不打断主请求）。 */
  onProdFeedbackReplied?: ((notice: ProdFeedbackRepliedNotice) => void | Promise<void>) | undefined;
  /** Dev 上带 sourceNode 的跨面意见发生公开状态或公开帖变更后的回写通知钩子。 */
  onDevRemoteFeedbackChanged?: ((itemId: string) => void | Promise<void>) | undefined;
}

/** 拨好缺省值的依赖：各用例文件从这里拿，不各自写 `deps.x ?? 常量`。 */
export interface ResolvedFeedbackDeps extends FeedbackDeps {
  repo: FeedbackRepo;
  likesRepo: FeedbackLikesRepo;
  log: FeedbackLog;
  now: () => Date;
  rateWindowMs: number;
}

export interface FeedbackContext {
  deps: ResolvedFeedbackDeps;
  now(): Date;
  /**
   * 发一条事件，和同一个事务里的业务写入一起成、一起败（规格 FB-36、FB-37）。
   * payload 先过 events.ts 的形状：多一个键当场抛，不让正文、路径混出去（规格 FB-36）。
   */
  emit(
    tx: Tx,
    type: string,
    subject: string,
    payload: unknown,
    traceId: string | undefined,
  ): Promise<EventRecord>;
  /** 限频：提交和追加留言共用一个窗口（规格 FB-09）。 */
  rate: RateLimiter;
  notifyProdCreated(notice: ProdFeedbackCreatedNotice): Promise<void>;
  notifyProdReplied(notice: ProdFeedbackRepliedNotice): Promise<void>;
  notifyDevRemoteChanged(
    row: Pick<ItemRow, "id" | "sourceNode" | "remoteFeedbackId">,
  ): Promise<void>;
}

export function resolveFeedbackDeps(deps: FeedbackDeps): ResolvedFeedbackDeps {
  return {
    ...deps,
    repo: deps.repo ?? createFeedbackRepo(),
    likesRepo: deps.likesRepo ?? createFeedbackLikesRepo(),
    log: deps.log ?? { warn: () => undefined, error: () => undefined },
    now: deps.now ?? ((): Date => new Date()),
    rateWindowMs: deps.rateWindowMs ?? RATE_WINDOW_MS,
  };
}

/**
 * 发事件之前先过形状（工程、队列模块同款）：登记里查不到的形状不拦——别处往后加了事件、忘了登记，
 * 不该把业务拦下；登记了的就一个键都不许多（规格 FB-36 的那道闸）。
 */
const PAYLOAD_SCHEMAS: Record<string, ZodType> = payloadSchemas;

export function createFeedbackContext(deps: ResolvedFeedbackDeps): FeedbackContext {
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
          source: "feedback",
          subject,
          payload,
          occurredAt: deps.now().toISOString(),
          ...(traceId === undefined ? {} : { traceId }),
        },
        tx,
      );
    },
    rate: createRateLimiter({ now: deps.now, windowMs: deps.rateWindowMs }),
    async notifyProdCreated(notice) {
      if (deps.onProdFeedbackCreated === undefined) return;
      try {
        await deps.onProdFeedbackCreated(notice);
      } catch (err: unknown) {
        deps.log.warn({ err, itemId: notice.itemId }, "跨面新建意见入列发件箱失败");
      }
    },
    async notifyProdReplied(notice) {
      if (deps.onProdFeedbackReplied === undefined) return;
      try {
        await deps.onProdFeedbackReplied(notice);
      } catch (err: unknown) {
        deps.log.warn(
          { err, itemId: notice.itemId, postId: notice.postId },
          "跨面意见追加留言入列发件箱失败",
        );
      }
    },
    async notifyDevRemoteChanged(row) {
      if (
        deps.onDevRemoteFeedbackChanged === undefined ||
        row.sourceNode === null ||
        row.remoteFeedbackId === null
      ) {
        return;
      }
      try {
        await deps.onDevRemoteFeedbackChanged(row.id);
      } catch (err: unknown) {
        deps.log.warn(
          { err, itemId: row.id, sourceNode: row.sourceNode },
          "跨面意见结论回写入列发件箱失败",
        );
      }
    },
  };
}
