import { randomUUID } from "node:crypto";
import { ITEM_CREATED } from "./events.ts";
import type { PoolFilter, PostRow } from "./repo.ts";
import { textProblem, type FeedbackType } from "./schemas.ts";
import {
  MESSAGES,
  type Caller,
  type Counts,
  type FeedbackContext,
  type FeedbackView,
  type Invalid,
  type NotFound,
  type Ok,
  type RateLimited,
} from "./shared.ts";

/**
 * 提交、我的意见、意见池清单、计数（设计 11「行为」的「提交」「读」两节；规格 FB-09 到 FB-11、FB-31、FB-32）。
 * 三处读都不判工程在不在：工程删了，意见照旧在池里、在提交人的「我的意见」里（题 7）。
 * 只读库，不去问队列（读清单时事实查询的调用数必须是 0，规格 FB-31）。
 */

export interface CreateInput {
  projectId: string;
  type: FeedbackType;
  text: string;
}

export type CreateResult = Ok<FeedbackView> | NotFound | Invalid | RateLimited;

/** 提交（规格 FB-09、FB-10）：过了形状之后依次——看不看得见 → 正文 → 限频 → 一个事务。 */
export async function create(
  ctx: FeedbackContext,
  caller: Caller,
  input: CreateInput,
  traceId: string | undefined,
): Promise<CreateResult> {
  const { db } = ctx.deps;
  // 不存在的工程也是假（工程模块的判定里「不存在算看不见」）：和点赞那条同一句，分不出是哪一种。
  if (!(await ctx.deps.canSeeProject(caller, input.projectId))) {
    return { kind: "not_found", message: MESSAGES.noProject };
  }
  // 去掉首尾空白后 1 到 2000 个码点；存去掉首尾空白后的值，不截、不改。
  const text = input.text.trim();
  const problem = textProblem(text);
  if (problem !== undefined) return { kind: "invalid", field: "text", message: problem };
  // 限频：前面的检查都过了才查，查的时候当场记下时刻（设计 11「限频」）。
  const rate = ctx.rate.take(caller.id);
  if (!rate.ok) return { kind: "rate_limited", retryAfterSeconds: rate.retryAfterSeconds };
  const now = ctx.now();
  // 正文只存一处（规格 FB-10）：提交不往时间线里写留言。
  const row = await db.transaction(async (tx) => {
    const inserted = await ctx.deps.repo.insertItem(tx, {
      id: randomUUID(),
      projectId: input.projectId,
      createdById: caller.id,
      type: input.type,
      text,
      status: "pending",
      taskId: null,
      mergeCommit: null,
      likeCount: 0,
      createdAt: now,
      updatedAt: now,
    });
    await ctx.emit(
      tx,
      ITEM_CREATED,
      inserted.id,
      {
        itemId: inserted.id,
        projectId: input.projectId,
        type: input.type,
        actorId: caller.id,
      },
      traceId,
    );
    return inserted;
  });
  if (ctx.deps.onProdFeedbackCreated !== undefined) {
    const projectSlug = (await ctx.deps.slugOf(input.projectId).catch(() => undefined)) ?? "";
    await ctx.notifyProdCreated({
      itemId: row.id,
      projectId: row.projectId,
      projectSlug,
      type: input.type,
      text: row.text,
      createdById: caller.id,
      authorUsername: caller.username,
      authorDisplayName: caller.displayName,
      createdAt: row.createdAt.toISOString(),
    });
  }
  return { kind: "ok", value: { row, posts: [], liked: false } };
}

/** 一批意见各自的时间线（一句 SQL 批量取）和「这个人赞没赞」。 */
export async function loadViews(
  ctx: FeedbackContext,
  rows: readonly FeedbackView["row"][],
  options: { userId: string | undefined; internal: boolean },
): Promise<FeedbackView[]> {
  const { db } = ctx.deps;
  const ids = rows.map((row) => row.id);
  const posts = await ctx.deps.repo.postsOf(db, ids, { internal: options.internal });
  const liked = new Set(
    options.userId === undefined ? [] : await ctx.deps.likesRepo.likedOf(db, ids, options.userId),
  );
  const byItem = new Map<string, PostRow[]>();
  for (const post of posts) {
    const list = byItem.get(post.itemId);
    if (list === undefined) byItem.set(post.itemId, [post]);
    else list.push(post);
  }
  return rows.map((row) => ({ row, posts: byItem.get(row.id) ?? [], liked: liked.has(row.id) }));
}

/** 一条意见连时间线；不在回 undefined。 */
export async function viewOf(
  ctx: FeedbackContext,
  id: string,
  options: { userId: string | undefined; internal: boolean },
): Promise<FeedbackView | undefined> {
  const row = await ctx.deps.repo.findById(ctx.deps.db, id);
  if (row === undefined) return undefined;
  const [view] = await loadViews(ctx, [row], options);
  return view;
}

/** 我的意见（规格 FB-11）：只回他提交的，新的在前，时间线里没有内部备注。只读库。 */
export async function listMine(ctx: FeedbackContext, caller: Caller): Promise<FeedbackView[]> {
  const rows = await ctx.deps.repo.listMine(ctx.deps.db, caller.id);
  return loadViews(ctx, rows, { userId: caller.id, internal: false });
}

/**
 * 意见池（规格 FB-31）：全部意见，新的在前，三个筛选同时给就同时满足；时间线全有；counts 数的是全池。
 * liked 是调用者自己赞没赞（规格「几样形状」；2026-12-03 T-0093 审查 D-01：分拣侧原先传的是空，管理员赞过也回假）。
 */
export async function list(
  ctx: FeedbackContext,
  caller: Caller,
  filter: PoolFilter,
): Promise<{ items: FeedbackView[]; counts: Counts }> {
  const rows = await ctx.deps.repo.listPool(ctx.deps.db, filter);
  const items = await loadViews(ctx, rows, { userId: caller.id, internal: true });
  const counts = await ctx.deps.repo.countOpen(ctx.deps.db);
  return { items, counts };
}

/** 计数（规格 FB-32）：待分拣几条、追问中几条（在等提交人回话的）。 */
export async function counts(ctx: FeedbackContext): Promise<Counts> {
  return ctx.deps.repo.countOpen(ctx.deps.db);
}
