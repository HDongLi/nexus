import type { Db } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";

/**
 * 意见三张表和事件表的直读（2026-12-03 T-0093）。从 feedback-stage.ts 拆出来只因为铁律 8 的行数上限；
 * 那边原样再转出口，用例照旧只 import feedback-stage.ts。只有集成测试和量测会 import 它。
 */

// ---- 直读表与事件 ----

export interface ItemRow {
  id: string;
  project_id: string;
  created_by_id: string;
  type: string;
  text: string;
  status: string;
  task_id: string | null;
  merge_commit: string | null;
  like_count: number;
  created_at: string;
  updated_at: string;
}

const ITEM_COLUMNS = sql`id, project_id, created_by_id, type, text, status, task_id, merge_commit, like_count, created_at, updated_at`;

export async function itemRow(db: Db, id: string): Promise<ItemRow | undefined> {
  const rows = await db.execute(sql`select ${ITEM_COLUMNS} from feedback_items where id = ${id}`);
  return (rows.rows as unknown as ItemRow[])[0];
}

/** 全部意见，按创建先后（表里读出来的次序，不经清单的排序）。 */
export async function itemRows(db: Db, projectId?: string): Promise<ItemRow[]> {
  const rows =
    projectId === undefined
      ? await db.execute(sql`select ${ITEM_COLUMNS} from feedback_items order by created_at, id`)
      : await db.execute(
          sql`select ${ITEM_COLUMNS} from feedback_items where project_id = ${projectId} order by created_at, id`,
        );
  return rows.rows as unknown as ItemRow[];
}

export async function itemCount(db: Db): Promise<number> {
  const rows = await db.execute(sql`select count(*)::int as n from feedback_items`);
  return (rows.rows as unknown as Array<{ n: number }>)[0]?.n ?? 0;
}

export interface PostRow {
  id: string;
  item_id: string;
  seq: number;
  kind: string;
  created_by_id: string | null;
  text: string;
  at: string;
}

const POST_COLUMNS = sql`id, item_id, seq::int as seq, kind, created_by_id, text, at`;

export async function postRows(db: Db, itemId?: string): Promise<PostRow[]> {
  const rows =
    itemId === undefined
      ? await db.execute(sql`select ${POST_COLUMNS} from feedback_posts order by item_id, seq`)
      : await db.execute(
          sql`select ${POST_COLUMNS} from feedback_posts where item_id = ${itemId} order by seq`,
        );
  return rows.rows as unknown as PostRow[];
}

export async function likeRows(
  db: Db,
  itemId?: string,
): Promise<Array<{ item_id: string; user_id: string }>> {
  const rows =
    itemId === undefined
      ? await db.execute(sql`select item_id, user_id from feedback_likes order by item_id, user_id`)
      : await db.execute(
          sql`select item_id, user_id from feedback_likes where item_id = ${itemId} order by user_id`,
        );
  return rows.rows as unknown as Array<{ item_id: string; user_id: string }>;
}

export interface EventRow {
  type: string;
  source: string;
  subject: string | null;
  payload: Record<string, unknown>;
  trace_id: string | null;
}

const eventColumns = sql`type, source, subject, payload, trace_id`;

/** 意见模块发的事件，按写入的先后；可以按类型、按对象过滤。 */
export async function feedbackEvents(db: Db, type?: string, subject?: string): Promise<EventRow[]> {
  const conditions: SQL[] = [sql`source = 'feedback'`];
  if (type !== undefined) conditions.push(sql`type = ${type}`);
  if (subject !== undefined) conditions.push(sql`subject = ${subject}`);
  const rows = await db.execute(
    sql`select ${eventColumns} from events where ${sql.join(conditions, sql` and `)} order by id`,
  );
  return rows.rows as unknown as EventRow[];
}

export async function feedbackEventCount(db: Db): Promise<number> {
  const rows = await db.execute(
    sql`select count(*)::int as n from events where source = 'feedback'`,
  );
  return (rows.rows as unknown as Array<{ n: number }>)[0]?.n ?? 0;
}

/** 清掉意见的三张表和它的事件（「计数是全池的」那类用例要从干净的数据起）。队列的任务不动。 */
export async function clearFeedback(db: Db): Promise<void> {
  await db.execute(sql`delete from feedback_likes`);
  await db.execute(sql`delete from feedback_posts`);
  await db.execute(sql`delete from feedback_items`);
  await db.execute(sql`delete from events where source = 'feedback'`);
}

export function ghostId(): string {
  return randomUUID();
}
