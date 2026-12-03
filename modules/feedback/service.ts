import type { PoolFilter } from "./repo.ts";
import {
  createFeedbackContext,
  resolveFeedbackDeps,
  type FeedbackDeps,
  type FeedbackView,
  type SettledFacts,
  type Counts,
} from "./shared.ts";
import type { CreateInput, CreateResult } from "./items.ts";
import { counts, create, list, listMine } from "./items.ts";
import type { LikeResult } from "./likes.ts";
import { setLike } from "./likes.ts";
import type { ReplyResult } from "./replies.ts";
import { reply } from "./replies.ts";
import { onTaskSettled, reconcileAtBoot } from "./settlement.ts";
import type { AcceptResult, TriageResult } from "./triage.ts";
import { accept, note, question, reject } from "./triage.ts";
import type { Caller } from "./shared.ts";

/**
 * 意见模块的门面（设计 11「文件怎么分」）：四条用户侧的用例、六个分拣侧的、收场的处置、启动对账。
 * 只做分派；业务规则在 items / likes / replies / triage / settlement 里。
 */

export interface FeedbackService {
  /** 提交（规格 FB-09、FB-10）。 */
  create(caller: Caller, input: CreateInput, traceId?: string | undefined): Promise<CreateResult>;
  /** 我的意见（规格 FB-11）。 */
  listMine(caller: Caller): Promise<FeedbackView[]>;
  /** 点赞设成真或假（规格 FB-12）。 */
  setLike(caller: Caller, feedbackId: string, liked: boolean): Promise<LikeResult>;
  /** 追加留言，追问中、完结、已驳回的回到待分拣（规格 FB-13、FB-14）。 */
  reply(
    caller: Caller,
    feedbackId: string,
    text: string,
    traceId?: string | undefined,
  ): Promise<ReplyResult>;
  /** 意见池（规格 FB-31）：管理员；liked 是调用者自己赞没赞；counts 数的是全池。 */
  list(caller: Caller, filter: PoolFilter): Promise<{ items: FeedbackView[]; counts: Counts }>;
  /** 计数（规格 FB-32）。 */
  counts(): Promise<Counts>;
  /** 接受进队列（规格 FB-18、FB-23 到 FB-25）。text 可省，空就用意见的正文。 */
  accept(
    caller: Caller,
    feedbackId: string,
    text: string | undefined,
    traceId?: string | undefined,
  ): Promise<AcceptResult>;
  reject(
    caller: Caller,
    feedbackId: string,
    text: string,
    traceId?: string | undefined,
  ): Promise<TriageResult>;
  question(
    caller: Caller,
    feedbackId: string,
    text: string,
    traceId?: string | undefined,
  ): Promise<TriageResult>;
  note(
    caller: Caller,
    feedbackId: string,
    text: string,
    traceId?: string | undefined,
  ): Promise<TriageResult>;
  /**
   * 任务收场的处置（规格 FB-26 到 FB-28）：组合根把队列的 onSettled 接到这里。三个来路共用的那一个用例。
   */
  onTaskSettled(facts: SettledFacts): Promise<void>;
  /** 启动对账（规格 FB-29）：听端口之前做完。回补上了几条。 */
  reconcileAtBoot(): Promise<{ handled: number }>;
}

export function createFeedbackService(deps: FeedbackDeps): FeedbackService {
  const ctx = createFeedbackContext(resolveFeedbackDeps(deps));
  return {
    create: (caller, input, traceId) => create(ctx, caller, input, traceId),
    listMine: (caller) => listMine(ctx, caller),
    setLike: (caller, feedbackId, liked) => setLike(ctx, caller, feedbackId, liked),
    reply: (caller, feedbackId, text, traceId) => reply(ctx, caller, feedbackId, text, traceId),
    list: (caller, filter) => list(ctx, caller, filter),
    counts: () => counts(ctx),
    accept: (caller, feedbackId, text, traceId) => accept(ctx, caller, feedbackId, text, traceId),
    reject: (caller, feedbackId, text, traceId) => reject(ctx, caller, feedbackId, text, traceId),
    question: (caller, feedbackId, text, traceId) =>
      question(ctx, caller, feedbackId, text, traceId),
    note: (caller, feedbackId, text, traceId) => note(ctx, caller, feedbackId, text, traceId),
    onTaskSettled: (facts) => onTaskSettled(ctx, facts),
    reconcileAtBoot: () => reconcileAtBoot(ctx),
  };
}
