import type { Executor } from "@nexus/db";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { ItemRow, NewItem, NewPost, PostRow } from "./repo.ts";
import { feedbackItems, feedbackPosts } from "./schema.ts";

/**
 * 意见模块跨面桥接窄 SQL 仓储（2026-12-10 T-0117，设计 2B §4.3）。
 * 独立放在 repo-bridge.ts（符合架构闸 repo-* 约束）：
 * - 按部分唯一索引幂等落库跨面上报意见与追加留言；
 * - 提取公开结论（仅限 answer / notice，SQL 层彻底隔离 internal 内部备注）；
 * - 在源 Prod 侧幂等回写状态、merge_commit 与公开帖子（created_by_id = null）。
 */

export interface FeedbackBridgeRepo {
  insertRemoteItemIfAbsent(ex: Executor, row: NewItem): Promise<ItemRow | undefined>;
  findByRemoteSource(
    ex: Executor,
    sourceNode: string,
    remoteFeedbackId: string,
  ): Promise<ItemRow | undefined>;
  findById(ex: Executor, id: string): Promise<ItemRow | undefined>;
  insertRemotePostIfAbsent(ex: Executor, row: NewPost): Promise<PostRow | undefined>;
  reopenFromRemoteReply(ex: Executor, itemId: string, updatedAt: Date): Promise<void>;
  listPublicWritebackPosts(ex: Executor, itemId: string): Promise<PostRow[]>;
  updateProdItemStatus(
    ex: Executor,
    itemId: string,
    patch: { status: string; mergeCommit: string | null; updatedAt: Date },
  ): Promise<boolean>;
}

export function createFeedbackBridgeRepo(): FeedbackBridgeRepo {
  return {
    async insertRemoteItemIfAbsent(ex, row) {
      const rows = await ex
        .insert(feedbackItems)
        .values(row)
        .onConflictDoNothing({
          target: [feedbackItems.sourceNode, feedbackItems.remoteFeedbackId],
          where: sql`${feedbackItems.sourceNode} is not null and ${feedbackItems.remoteFeedbackId} is not null`,
        })
        .returning();
      return rows[0];
    },

    async findByRemoteSource(ex, sourceNode, remoteFeedbackId) {
      const rows = await ex
        .select()
        .from(feedbackItems)
        .where(
          and(
            eq(feedbackItems.sourceNode, sourceNode),
            eq(feedbackItems.remoteFeedbackId, remoteFeedbackId),
          ),
        );
      return rows[0];
    },

    async findById(ex, id) {
      const rows = await ex.select().from(feedbackItems).where(eq(feedbackItems.id, id));
      return rows[0];
    },

    async insertRemotePostIfAbsent(ex, row) {
      const rows = await ex
        .insert(feedbackPosts)
        .values(row)
        .onConflictDoNothing({
          target: [feedbackPosts.itemId, feedbackPosts.remotePostId],
          where: sql`${feedbackPosts.remotePostId} is not null`,
        })
        .returning();
      return rows[0];
    },

    async reopenFromRemoteReply(ex, itemId, updatedAt) {
      await ex
        .update(feedbackItems)
        .set({
          status: "pending",
          taskId: null,
          mergeCommit: null,
          updatedAt,
        })
        .where(eq(feedbackItems.id, itemId));
    },

    async listPublicWritebackPosts(ex, itemId) {
      // 严守私密备注隔离红线：仅提取 answer 与 notice，internal 在 SQL 层直接排除。
      return ex
        .select()
        .from(feedbackPosts)
        .where(
          and(eq(feedbackPosts.itemId, itemId), inArray(feedbackPosts.kind, ["answer", "notice"])),
        )
        .orderBy(asc(feedbackPosts.seq));
    },

    async updateProdItemStatus(ex, itemId, patch) {
      const rows = await ex
        .update(feedbackItems)
        .set({
          status: patch.status,
          mergeCommit: patch.mergeCommit,
          updatedAt: patch.updatedAt,
        })
        .where(eq(feedbackItems.id, itemId))
        .returning();
      return rows.length > 0;
    },
  };
}
