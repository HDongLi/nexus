import type { Executor } from "@nexus/db";
import { and, asc, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { feedbackItems, feedbackPosts } from "./schema.ts";

/**
 * 意见与时间线的 SQL，只住在这里（铁律 4）。做成接口是为了能单独换成假的来测用例，也能在写入之后故意抛错，
 * 来验「事件跟着回滚」（规格 FB-37）。每个方法都收一个执行者：连接池，或调用方打开的事务。
 * 点赞的 SQL 在 repo-likes.ts。改状态只有一个入口 transition（核对现状再写，同队列的记法）。
 */

export type ItemRow = typeof feedbackItems.$inferSelect;
export type NewItem = typeof feedbackItems.$inferInsert;
export type PostRow = typeof feedbackPosts.$inferSelect;
export type NewPost = typeof feedbackPosts.$inferInsert;

/** transition 能改的列。status 给了就是迁到那个状态。 */
export interface ItemPatch {
  status?: string;
  taskId?: string | null;
  mergeCommit?: string | null;
  updatedAt?: Date;
}

export interface PoolFilter {
  projectId?: string | undefined;
  sourceNode?: string | undefined;
  status?: string | undefined;
  type?: string | undefined;
}

export interface FeedbackRepo {
  insertItem(ex: Executor, row: NewItem): Promise<ItemRow>;
  findById(ex: Executor, id: string): Promise<ItemRow | undefined>;
  /** 「我的意见」：按创建时间新的在前。 */
  listMine(ex: Executor, userId: string): Promise<ItemRow[]>;
  /** 意见池：三个筛选各自可省、同时给就同时满足；按创建时间新的在前。 */
  listPool(ex: Executor, filter: PoolFilter): Promise<ItemRow[]>;
  /** 待分拣、追问中各几条：一句 GROUP BY，数的是全池（规格 FB-31、FB-32）。 */
  countOpen(ex: Executor): Promise<{ pending: number; questioned: number }>;
  /** 启动对账用：已进队列且指着任务的意见，按更新时间先后（规格 FB-29）。 */
  listQueued(ex: Executor): Promise<ItemRow[]>;
  /**
   * 唯一的改状态入口：`UPDATE … WHERE id = $1 AND status = $2 RETURNING *`。回 undefined 就是对不上现状
   * （这几毫秒里被别人改了）：调用方重读一次再定。表外的迁移在 state.ts 先挡，这里只管核对。
   */
  transition(
    ex: Executor,
    id: string,
    from: string,
    patch: ItemPatch,
  ): Promise<ItemRow | undefined>;
  /** 只锁行不改：待分拣下的留言不改状态也不改更新时间，但要把「读到的是待分拣」和「插留言」钉成一步。 */
  lockInStatus(ex: Executor, id: string, from: string): Promise<ItemRow | undefined>;
  /**
   * 收场的处置：只动此刻指着这条任务的、已进队列的意见（规格 FB-27）。0 行就是意见此刻指着的不是它。
   */
  settleTask(ex: Executor, taskId: string, patch: ItemPatch): Promise<ItemRow | undefined>;
  insertPost(ex: Executor, row: NewPost): Promise<PostRow>;
  /**
   * 一批意见的时间线，一句 SQL；internal 为假时在 SQL 里就滤掉内部备注（不取回来再滤）。
   * 回的按意见、按序号排好，调用方按 itemId 分组。
   */
  postsOf(
    ex: Executor,
    itemIds: readonly string[],
    options: { internal: boolean },
  ): Promise<PostRow[]>;
}

/** 新的在前：创建时间，其次编号兜底（时钟不动时同一毫秒的靠它分先后，稳定就行）。 */
const newestFirst = [desc(feedbackItems.createdAt), desc(feedbackItems.id)] as const;

export function createFeedbackRepo(): FeedbackRepo {
  return {
    async insertItem(ex, row) {
      const rows = await ex.insert(feedbackItems).values(row).returning();
      const inserted = rows[0];
      if (!inserted) throw new Error("意见写进去了却读不回来");
      return inserted;
    },
    async findById(ex, id) {
      const rows = await ex.select().from(feedbackItems).where(eq(feedbackItems.id, id));
      return rows[0];
    },
    async listMine(ex, userId) {
      return ex
        .select()
        .from(feedbackItems)
        .where(eq(feedbackItems.createdById, userId))
        .orderBy(...newestFirst);
    },
    async listPool(ex, filter) {
      const conditions = [
        filter.projectId === undefined ? undefined : eq(feedbackItems.projectId, filter.projectId),
        filter.sourceNode === undefined
          ? undefined
          : filter.sourceNode === "local"
            ? isNull(feedbackItems.sourceNode)
            : eq(feedbackItems.sourceNode, filter.sourceNode),
        filter.status === undefined ? undefined : eq(feedbackItems.status, filter.status),
        filter.type === undefined ? undefined : eq(feedbackItems.type, filter.type),
      ].filter((condition) => condition !== undefined);
      return ex
        .select()
        .from(feedbackItems)
        .where(and(...conditions))
        .orderBy(...newestFirst);
    },
    async countOpen(ex) {
      const rows = await ex
        .select({ status: feedbackItems.status, count: sql<number>`count(*)::int` })
        .from(feedbackItems)
        .where(inArray(feedbackItems.status, ["pending", "questioned"]))
        .groupBy(feedbackItems.status);
      const picked = Object.fromEntries(rows.map((row) => [row.status, row.count]));
      return {
        pending: picked["pending"] ?? 0,
        questioned: picked["questioned"] ?? 0,
      };
    },
    async listQueued(ex) {
      return ex
        .select()
        .from(feedbackItems)
        .where(and(eq(feedbackItems.status, "queued"), sql`${feedbackItems.taskId} is not null`))
        .orderBy(asc(feedbackItems.updatedAt), asc(feedbackItems.id));
    },
    async transition(ex, id, from, patch) {
      const rows = await ex
        .update(feedbackItems)
        .set(patch)
        .where(and(eq(feedbackItems.id, id), eq(feedbackItems.status, from)))
        .returning();
      return rows[0];
    },
    async lockInStatus(ex, id, from) {
      // SET id = id：什么都不改，只借 UPDATE 的行锁把「核对现状」和后面插留言钉在一起。
      const rows = await ex
        .update(feedbackItems)
        .set({ id: sql`${feedbackItems.id}` })
        .where(and(eq(feedbackItems.id, id), eq(feedbackItems.status, from)))
        .returning();
      return rows[0];
    },
    async settleTask(ex, taskId, patch) {
      const rows = await ex
        .update(feedbackItems)
        .set(patch)
        .where(and(eq(feedbackItems.status, "queued"), eq(feedbackItems.taskId, taskId)))
        .returning();
      return rows[0];
    },
    async insertPost(ex, row) {
      const rows = await ex.insert(feedbackPosts).values(row).returning();
      const inserted = rows[0];
      if (!inserted) throw new Error("时间线写进去了却读不回来");
      return inserted;
    },
    async postsOf(ex, itemIds, options) {
      if (itemIds.length === 0) return [];
      const conditions = [inArray(feedbackPosts.itemId, [...itemIds])];
      if (!options.internal) conditions.push(ne(feedbackPosts.kind, "internal"));
      return ex
        .select()
        .from(feedbackPosts)
        .where(and(...conditions))
        .orderBy(asc(feedbackPosts.itemId), asc(feedbackPosts.seq));
    },
  };
}
