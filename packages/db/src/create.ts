import { PGlite } from "@electric-sql/pglite";
import { mkdirSync } from "node:fs";
import { drizzle as drizzlePglite, type PgliteDatabase } from "drizzle-orm/pglite";
import { drizzle as drizzlePostgres, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { UNKNOWN_HOLDER, acquireDataDirLock } from "./lock.ts";

/**
 * 两种驱动，一个入口。
 * - 给了 url：连真 Postgres。生产、彩排、发布前的复跑都用它。
 * - 没给 url：起一个进程内的 PGlite。开发和日常测试用它，本机不用装数据库（任务书 §4.1）。
 */
export type DatabaseHandle =
  | { kind: "postgres"; db: NodePgDatabase; close(): Promise<void> }
  | { kind: "pglite"; db: PgliteDatabase; close(): Promise<void> };

export interface DatabaseOptions {
  url?: string | undefined;
  /** PGlite 把库文件放在这个目录。不给就是纯内存库，进程退出即消失。 */
  dataDir?: string | undefined;
  poolSize?: number | undefined;
  /**
   * 谁在开这个落在盘上的库（service、create-user……）：写进数据目录的占位锁，被拒的人照它知道是谁占着。
   * 不给就只记进程号、主机和时间。连真库、纯内存库都不落锁，用不到它。
   */
  holder?: string | undefined;
}

export async function createDatabase(options: DatabaseOptions = {}): Promise<DatabaseHandle> {
  if (options.url) {
    const pool = new Pool({ connectionString: options.url, max: options.poolSize ?? 10 });
    // 连不上就现在失败，不要等到第一个请求（证据先行：启动日志里就有原因）。
    await pool.query("select 1");
    return {
      kind: "postgres",
      db: drizzlePostgres(pool),
      close: () => pool.end(),
    };
  }
  if (options.dataDir) {
    // PGlite 自己建目录时不建父目录，父目录不在就当场失败（2026-11-26 首次启动实测）。
    mkdirSync(options.dataDir, { recursive: true });
  }
  if (!options.dataDir) {
    const memory = new PGlite();
    return { kind: "pglite", db: drizzlePglite(memory), close: () => memory.close() };
  }
  // 落在盘上的库一次只能被一个进程打开，而 PGlite 一被 new 就开始开库：占位锁必须在 new 之前拿到，
  // 关库时才放开（2026-12-03 T-0045，审查 D-11）。拿不到这里就抛 DataDirLockedError。
  const lock = await acquireDataDirLock(options.dataDir, options.holder ?? UNKNOWN_HOLDER);
  let client: PGlite;
  try {
    client = new PGlite(options.dataDir);
  } catch (err) {
    await lock.release();
    throw err;
  }
  return {
    kind: "pglite",
    db: drizzlePglite(client),
    close: async () => {
      try {
        await client.close();
      } finally {
        await lock.release();
      }
    },
  };
}
