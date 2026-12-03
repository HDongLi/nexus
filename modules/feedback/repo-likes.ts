import type { Executor } from "@nexus/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { feedbackItems, feedbackLikes } from "./schema.ts";

/**
 * 点赞的 SQL（设计 11「表」的 SQL 要点，规格 FB-12）。拆出自己的文件只因为铁律 8 的行数上限；同样是这个模块唯一写 SQL 的地方之一。
 *
 * 赞数记在意见行上（like_count），和点赞表在同一个事务里改：赞表是意见模块的，写者只有它一个。
 * 真并发那一半（同一人并发两次 liked 真，赞数是 1）靠主键：INSERT … ON CONFLICT DO NOTHING 回 0 行就不加。
 * 进程内的库把请求串行化了，验不出，记进模块卡（A-10 的同一条口径）。
 * returning 一律不带列选择：带列的 returning 是重载，在两种事务类型的并集上解析不出来（发布模块实测过）。
 */

export interface FeedbackLikesRepo {
  /** liked 真：插一行；已经赞过就不插，回有没有插进去。 */
  insert(ex: Executor, itemId: string, userId: string, at: Date): Promise<boolean>;
  /** liked 假：删一行，回有没有删到。 */
  remove(ex: Executor, itemId: string, userId: string): Promise<boolean>;
  /** 赞数加一或减一，回改完的值。 */
  bump(ex: Executor, itemId: string, delta: 1 | -1): Promise<number>;
  /** 这些意见里这个账号赞过的（「我自己赞没赞」）。 */
  likedOf(ex: Executor, itemIds: readonly string[], userId: string): Promise<string[]>;
}

export function createFeedbackLikesRepo(): FeedbackLikesRepo {
  return {
    async insert(ex, itemId, userId, at) {
      const rows = await ex
        .insert(feedbackLikes)
        .values({ itemId, userId, createdAt: at })
        .onConflictDoNothing()
        .returning();
      return rows.length > 0;
    },
    async remove(ex, itemId, userId) {
      const rows = await ex
        .delete(feedbackLikes)
        .where(and(eq(feedbackLikes.itemId, itemId), eq(feedbackLikes.userId, userId)))
        .returning();
      return rows.length > 0;
    },
    async bump(ex, itemId, delta) {
      const rows = await ex
        .update(feedbackItems)
        .set({ likeCount: sql<number>`${feedbackItems.likeCount} + ${delta}` })
        .where(eq(feedbackItems.id, itemId))
        .returning();
      const row = rows[0];
      if (row === undefined) throw new Error("意见不在了，改不了赞数");
      return row.likeCount;
    },
    async likedOf(ex, itemIds, userId) {
      if (itemIds.length === 0) return [];
      const rows = await ex
        .select({ itemId: feedbackLikes.itemId })
        .from(feedbackLikes)
        .where(and(inArray(feedbackLikes.itemId, [...itemIds]), eq(feedbackLikes.userId, userId)));
      return rows.map((row) => row.itemId);
    },
  };
}
