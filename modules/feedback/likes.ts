import { MESSAGES, type Caller, type FeedbackContext, type NotFound, type Ok } from "./shared.ts";

/**
 * 点赞的两个方向（规格 FB-12、FB-38；设计 11「点赞」）：按请求里的值落下去，重放结果不变。
 * 不改更新时间、不进时间线、不发事件。设成已是的样子什么都不发生（值没变的写不发事件）。
 */

export type LikeResult = Ok<{ likeCount: number; liked: boolean }> | NotFound;

export async function setLike(
  ctx: FeedbackContext,
  caller: Caller,
  feedbackId: string,
  liked: boolean,
): Promise<LikeResult> {
  const { db } = ctx.deps;
  const item = await ctx.deps.repo.findById(db, feedbackId);
  // 意见不在，或调用者看不见它指着的工程（管理员看得见全部在役的）：同一句 404，分不出是哪一种。
  if (item === undefined || !(await ctx.deps.canSeeProject(caller, item.projectId))) {
    return { kind: "not_found", message: MESSAGES.noItem };
  }
  // 赞表和赞数在同一个事务里改；真并发那一半靠主键（insert 回「没插进去」就不加）。
  const likeCount = await db.transaction(async (tx) => {
    const changed = liked
      ? await ctx.deps.likesRepo.insert(tx, item.id, caller.id, ctx.now())
      : await ctx.deps.likesRepo.remove(tx, item.id, caller.id);
    if (changed) return ctx.deps.likesRepo.bump(tx, item.id, liked ? 1 : -1);
    const fresh = await ctx.deps.repo.findById(tx, item.id);
    return fresh?.likeCount ?? item.likeCount;
  });
  return { kind: "ok", value: { likeCount, liked } };
}
