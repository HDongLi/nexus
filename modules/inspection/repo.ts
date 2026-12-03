import type { Executor, Tx } from "@nexus/db";
import { eq } from "drizzle-orm";
import { inspectionConfig, type ConfigRow, type NewConfigRow } from "./schema.ts";

/**
 * 本模块唯一写 SQL 的地方（铁律 4）。做成接口是为了能单独换成假的来测用例，也能让读或写故意抛错，
 * 来验「读不出就不写」「写入之后抛错，事件跟着回滚」（规格 IN-12、IN-13）。每个方法都收一个执行者：连接池，或调用方打开的事务。
 *
 * 配置全平台恰一行：主键恒为 1。改配置是行级的（IN-12）：事务里先 `SELECT … FOR UPDATE` 读现状、锁到事务结束，
 * 再一条 upsert 写回——没有行就插整份，有行就只改请求带了的、真变了的列。两个管理员同时各改一键时行锁把两个事务排成先后，
 * 后到的在更新过的行上只改自己那一列，两键都生效，不需要重试。
 */

/** 要写回去的列（只列真变了的；至少一列）。 */
export interface ConfigColumns {
  enabled?: boolean;
  modelEnabled?: boolean;
  modelUrl?: string;
  modelTimeoutMs?: number;
  modelThreshold?: number;
}

export interface InspectionRepo {
  /** 那一行；没有回 undefined（启动那一步没跑过的场合，比如测试直连库——调用方按缺省值算）。 */
  read(ex: Executor): Promise<ConfigRow | undefined>;
  /** 改配置的事务里用：锁住那一行到事务结束（FOR UPDATE）。没有行回 undefined。读不出来就抛：事务作废、回 500。 */
  readForUpdate(tx: Tx): Promise<ConfigRow | undefined>;
  /** 启动补行：`INSERT … ON CONFLICT (id) DO NOTHING`——已经有行就什么都不做。 */
  seed(ex: Executor, row: NewConfigRow): Promise<void>;
  /**
   * 一条语句写回去：没有行就插 merged 那一整份；有行就只改 columns 里的列。updated_at 一并动。回写后的那一行。
   * 只有请求带了、真变了的列会进 SET，所以就算哪一天去掉事务里那次读，也不会把别的键写成缺省。
   */
  write(tx: Tx, merged: NewConfigRow, columns: ConfigColumns): Promise<ConfigRow>;
}

export function createInspectionRepo(): InspectionRepo {
  return {
    async read(ex) {
      const rows = await ex.select().from(inspectionConfig).where(eq(inspectionConfig.id, 1));
      return rows[0];
    },
    async readForUpdate(tx) {
      const rows = await tx
        .select()
        .from(inspectionConfig)
        .where(eq(inspectionConfig.id, 1))
        .for("update");
      return rows[0];
    },
    async seed(ex, row) {
      await ex
        .insert(inspectionConfig)
        .values(row)
        .onConflictDoNothing({ target: inspectionConfig.id });
    },
    async write(tx, merged, columns) {
      const rows = await tx
        .insert(inspectionConfig)
        .values(merged)
        .onConflictDoUpdate({
          target: inspectionConfig.id,
          set: {
            ...(columns.enabled === undefined ? {} : { enabled: columns.enabled }),
            ...(columns.modelEnabled === undefined ? {} : { modelEnabled: columns.modelEnabled }),
            ...(columns.modelUrl === undefined ? {} : { modelUrl: columns.modelUrl }),
            ...(columns.modelTimeoutMs === undefined
              ? {}
              : { modelTimeoutMs: columns.modelTimeoutMs }),
            ...(columns.modelThreshold === undefined
              ? {}
              : { modelThreshold: columns.modelThreshold }),
            updatedAt: merged.updatedAt,
          },
        })
        .returning();
      const written = rows[0];
      if (!written) throw new Error("配置写进去了却读不回来");
      return written;
    },
  };
}
