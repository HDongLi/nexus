import type { Executor } from "@nexus/db";
import { asc, lte, sql } from "drizzle-orm";
import { dataJobSessions, type NewSession, type SessionRow } from "./schema.ts";

/**
 * 分片会话表的四句 SQL（设计 09「分片会话」，2026-12-03 T-0089；规格 DJ-12、DJ-21）。
 * 和 repo.ts 一样做成接口；闸认 repo-*.ts 碰 ORM。已收到的字节不在表里：盘上的数据文件是真相（规格 DJ-14）。
 */

export interface SessionRepo {
  insertSession(ex: Executor, row: NewSession): Promise<SessionRow>;
  sessionById(ex: Executor, id: string): Promise<SessionRow | undefined>;
  /** 开、探测、追加、收口尝试都写最近活动时刻（规格 DJ-21）。会话不在就什么也不写。 */
  touchSession(ex: Executor, id: string, at: Date): Promise<void>;
  /** 收口、放弃、过期清扫删行。回假是本来就不在。 */
  deleteSession(ex: Executor, id: string): Promise<boolean>;
  /** 最近活动不晚于 cutoff 的会话（满 interval 算过期，规格 DJ-21 的「满 12 小时」），按最近活动时刻升序。 */
  listSessionsIdleSince(ex: Executor, cutoff: Date): Promise<SessionRow[]>;
}

export function createSessionQueries(): SessionRepo {
  return {
    async insertSession(ex, row) {
      const rows = await ex.insert(dataJobSessions).values(row).returning();
      const inserted = rows[0];
      if (!inserted) throw new Error("分片会话写进去了却读不回来");
      return inserted;
    },
    async sessionById(ex, id) {
      const rows = await ex
        .select()
        .from(dataJobSessions)
        .where(sql`${dataJobSessions.id} = ${id}`);
      return rows[0];
    },
    async touchSession(ex, id, at) {
      // SET 那一栏不能写带表名的列（Postgres 拒绝 `"表"."列"`，2026-12-03 集成测试实弹）：列名单独写成标识符。
      await ex.execute(
        sql`update ${dataJobSessions} set ${sql.identifier("last_active_at")} = ${at} where ${dataJobSessions.id} = ${id}`,
      );
    },
    async deleteSession(ex, id) {
      // 一句 SQL、只回编号：带列选择的 returning 是重载，在两种执行者的并集上解析不出来。
      const result = await ex.execute(
        sql`delete from ${dataJobSessions} where ${dataJobSessions.id} = ${id} returning ${dataJobSessions.id}`,
      );
      return (result.rows as unknown[]).length > 0;
    },
    async listSessionsIdleSince(ex, cutoff) {
      return ex
        .select()
        .from(dataJobSessions)
        .where(lte(dataJobSessions.lastActiveAt, cutoff))
        .orderBy(asc(dataJobSessions.lastActiveAt));
    },
  };
}
