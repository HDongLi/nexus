import { bind, fail, requireUser, type AnyRouteBinding, type AppEnv } from "@nexus/http-kit";
import type { Context } from "hono";
import { feedbackErrorCodes } from "./codes.ts";
import type { ItemRow, PostRow } from "./repo.ts";
import {
  acceptFeedbackRoute,
  addFeedbackNoteRoute,
  createFeedbackRoute,
  getFeedbackCountsRoute,
  listFeedbackRoute,
  listMyFeedbackRoute,
  questionFeedbackRoute,
  rejectFeedbackRoute,
  replyToFeedbackRoute,
  setFeedbackLikeRoute,
} from "./routes.ts";
import { feedbackTypeSchema, postKindSchema, publicPostKindSchema } from "./schemas.ts";
import { createFeedbackService, type FeedbackService } from "./service.ts";
import {
  type Blocked,
  type FeedbackDeps,
  type FeedbackView,
  type Invalid,
  type ManagedOnDev,
  type NotFound,
  type NotPending,
  type RateLimited,
} from "./shared.ts";
import { statusOf } from "./state.ts";

/**
 * 本模块唯一出口（任务书 §5.3）。别的模块和应用只准 import 这一个文件，依赖方向检查会拦下伸进来的手。
 * 处理函数只做三件事：解析入参、调用用例、把结果交回去。看不见和不存在回同一句话、同一个码（规格 FB-05）。
 * 分拣只有管理员：六条 admin 路由被访问闸拦在处理函数之前，这里不再判（规格 FB-01）。
 */

/** 模块交给应用挂载的东西：绑好处理函数的路由、用例。 */
export interface FeedbackModule {
  bindings: readonly AnyRouteBinding[];
  service: FeedbackService;
}

/** 时间线的公共几列：五个键里的四个，createdById 没有是 null（平台写的通知），时间是 ISO 8601。 */
const postFields = (post: PostRow) => ({
  id: post.id,
  createdById: post.createdById ?? null,
  text: post.text,
  at: post.at.toISOString(),
});

/** 分拣侧的时间线一条：kind 四种全有（设计 11「契约」）。 */
export function toPost(post: PostRow) {
  return { ...postFields(post), kind: postKindSchema.parse(post.kind) };
}

/**
 * 用户侧的时间线一条：kind 只有前三个取值（规格 FB-15）。拿 internal 的行走这里会抛——用户侧的两条读路由
 * 在 SQL 里就滤掉了内部备注，这里是第二道闸，不让它因为哪一步改错而漏出去。
 */
export function toPublicPost(post: PostRow) {
  return { ...postFields(post), kind: publicPostKindSchema.parse(post.kind) };
}

/** 意见的公共十四个键；posts 由两个翻法各自补上（差只差这一项，设计 11「契约」、设计 2B §5.2）。 */
const itemFields = (view: FeedbackView) => {
  const row: ItemRow = view.row;
  return {
    id: row.id,
    projectId: row.projectId,
    createdById: row.createdById,
    type: feedbackTypeSchema.parse(row.type),
    text: row.text,
    status: statusOf(row.status),
    taskId: row.taskId ?? "",
    mergeCommit: row.mergeCommit ?? "",
    likeCount: row.likeCount,
    liked: view.liked,
    sourceNode: row.sourceNode ?? null,
    remoteFeedbackId: row.remoteFeedbackId ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
};

/** 一条意见怎么回给分拣面：Feedback 恰好十三个键；taskId、mergeCommit 没有是空串；posts 旧的在前，全有。 */
export function toFeedback(view: FeedbackView) {
  return { ...itemFields(view), posts: view.posts.map(toPost) };
}

/** 一条意见怎么回给用户那一侧：只差 posts 里没有 internal。 */
export function toPublicFeedback(view: FeedbackView) {
  return { ...itemFields(view), posts: view.posts.map(toPublicPost) };
}

export function createFeedbackModule(deps: FeedbackDeps): FeedbackModule {
  const service = createFeedbackService(deps);
  const caller = (c: Context<AppEnv>) => ({ ...requireUser(c), groupIds: c.get("groupIds") ?? [] });
  const traceId = (c: Context<AppEnv>) => c.get("requestId");
  /** 用例的失败翻成 HTTP（设计 11「契约」的失败表）；500 那一支在调用处抛出去，交给应用的错误处理。 */
  const failure = (
    c: Context<AppEnv>,
    result: NotFound | Invalid | RateLimited | NotPending | Blocked | ManagedOnDev,
  ) => {
    if (result.kind === "managed_on_dev") {
      return fail(
        c,
        409,
        feedbackErrorCodes.managedOnDev,
        "该生产节点意见已汇聚至研发中枢统一分拣",
      );
    }
    if (result.kind === "not_found") return fail(c, 404, "not_found", result.message);
    if (result.kind === "invalid") {
      return fail(c, 400, "invalid_request", `正文${result.message}`, { field: result.field });
    }
    if (result.kind === "rate_limited") {
      return fail(c, 429, feedbackErrorCodes.rateLimited, "提得太快了，过一会儿再试", {
        retryAfterSeconds: result.retryAfterSeconds,
      });
    }
    if (result.kind === "not_pending") {
      return fail(
        c,
        409,
        feedbackErrorCodes.notPending,
        "这条意见不在待分拣：可能已经被别人处理过，或者提交人刚留了言",
      );
    }
    return fail(
      c,
      422,
      feedbackErrorCodes.textBlocked,
      "任务说明被拦下了：疑似向外传凭据，没有入队",
      {
        hits: result.hits,
      },
    );
  };

  return {
    service,
    bindings: [
      bind(createFeedbackRoute, async (c) => {
        const result = await service.create(caller(c), c.req.valid("json"), traceId(c));
        return result.kind === "ok"
          ? c.json({ item: toPublicFeedback(result.value) }, 201)
          : failure(c, result);
      }),
      bind(listMyFeedbackRoute, async (c) =>
        c.json({ items: (await service.listMine(caller(c))).map(toPublicFeedback) }, 200),
      ),
      bind(setFeedbackLikeRoute, async (c) => {
        const result = await service.setLike(
          caller(c),
          c.req.valid("param").feedbackId,
          c.req.valid("json").liked,
        );
        return result.kind === "ok" ? c.json(result.value, 200) : failure(c, result);
      }),
      bind(replyToFeedbackRoute, async (c) => {
        const result = await service.reply(
          caller(c),
          c.req.valid("param").feedbackId,
          c.req.valid("json").text,
          traceId(c),
        );
        if (result.kind === "ok") return c.json({ item: toPublicFeedback(result.value) }, 201);
        if (result.kind === "item_queued") {
          return fail(
            c,
            409,
            feedbackErrorCodes.itemQueued,
            "这条意见已经进了队列，不能再追加留言：有新情况请另提一条",
          );
        }
        return failure(c, result);
      }),
      bind(listFeedbackRoute, async (c) => {
        const { items, counts } = await service.list(caller(c), c.req.valid("query"));
        return c.json({ items: items.map(toFeedback), counts }, 200);
      }),
      bind(getFeedbackCountsRoute, async (c) => c.json(await service.counts(), 200)),
      bind(acceptFeedbackRoute, async (c) => {
        const result = await service.accept(
          caller(c),
          c.req.valid("param").feedbackId,
          c.req.valid("json").text,
          traceId(c),
        );
        if (result.kind === "ok") {
          const { view, taskId, hits } = result.value;
          return c.json(
            {
              item: toFeedback(view),
              task: { id: taskId },
              // 脱敏的命中进成功体，只在 created 且有命中时带（同队列入队那条）。
              ...(hits.length > 0 ? { inspection: { hits } } : {}),
            },
            200,
          );
        }
        if (result.kind === "internal_error")
          throw new Error("接受时入队用例回了入参不合（已记日志）");
        return failure(c, result);
      }),
      bind(rejectFeedbackRoute, async (c) => {
        const result = await service.reject(
          caller(c),
          c.req.valid("param").feedbackId,
          c.req.valid("json").text,
          traceId(c),
        );
        return result.kind === "ok"
          ? c.json({ item: toFeedback(result.value) }, 200)
          : failure(c, result);
      }),
      bind(questionFeedbackRoute, async (c) => {
        const result = await service.question(
          caller(c),
          c.req.valid("param").feedbackId,
          c.req.valid("json").text,
          traceId(c),
        );
        return result.kind === "ok"
          ? c.json({ item: toFeedback(result.value) }, 200)
          : failure(c, result);
      }),
      bind(addFeedbackNoteRoute, async (c) => {
        const result = await service.note(
          caller(c),
          c.req.valid("param").feedbackId,
          c.req.valid("json").text,
          traceId(c),
        );
        return result.kind === "ok"
          ? c.json({ item: toFeedback(result.value) }, 200)
          : failure(c, result);
      }),
    ],
  };
}

export { feedbackContract } from "./routes.ts";
export { feedbackErrorCodes } from "./codes.ts";
export {
  ITEM_ACCEPTED,
  ITEM_COMPLETED,
  ITEM_CREATED,
  ITEM_NOTED,
  ITEM_QUESTIONED,
  ITEM_REJECTED,
  ITEM_REPLIED,
  ITEM_RETURNED,
  feedbackEventNames,
  payloadSchemas,
  returnCauseSchema,
} from "./events.ts";
export type { ReturnCause } from "./events.ts";
export { createFeedbackRepo } from "./repo.ts";
export type { FeedbackRepo, ItemPatch, ItemRow, PoolFilter, PostRow } from "./repo.ts";
export { createFeedbackLikesRepo } from "./repo-likes.ts";
export type { FeedbackLikesRepo } from "./repo-likes.ts";
export { createFeedbackService } from "./service.ts";
export {
  TEXT_MAX_CODEPOINTS,
  RATE_WINDOW_MS,
  dedupeKeyOf,
  itemIdOfDedupeKey,
  textProblem,
  trimmedLength,
} from "./schemas.ts";
export {
  feedbackStatusSchema,
  feedbackTypeSchema,
  postKindSchema,
  publicPostKindSchema,
} from "./schemas.ts";
export type { FeedbackStatus, FeedbackType } from "./schemas.ts";
export { ACTORS, ACTIONS, STATUSES, TRANSITIONS, decide } from "./state.ts";
export type { Action, Actor } from "./state.ts";
export { MESSAGES } from "./shared.ts";
// 给集成测试直调用例内部的上下文（2026-12-03 T-0093 审查 D-06 的 M9）：验「发事件之前先过形状」那道闸本身
// ——带多余的键直调 emit 当场抛、同一事务回滚。产品代码只经 createFeedbackModule 走，不走这两个出口。
export { createFeedbackContext, resolveFeedbackDeps } from "./shared.ts";
export type {
  Caller,
  Counts,
  FeedbackDeps,
  FeedbackLog,
  FeedbackView,
  ProdFeedbackCreatedNotice,
  ProdFeedbackRepliedNotice,
  QueuePort,
  SettledFacts,
} from "./shared.ts";
export { createFeedbackBridgePort } from "./bridge-port.ts";
export type {
  FeedbackBridgePort,
  FeedbackWritebackSnapshot,
  IngestForwardedReplyResult,
  PublicWritebackPost,
} from "./bridge-port.ts";
export { createFeedbackBridgeRepo } from "./repo-bridge.ts";
export type { FeedbackBridgeRepo } from "./repo-bridge.ts";
export type { FeedbackService } from "./service.ts";
