import {
  createDatabase,
  DataDirLockedError,
  runMigrations,
  UNKNOWN_HOLDER,
  type DatabaseHandle,
} from "@nexus/db";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "./config.ts";

/** 迁移目录：全平台一份、线性、只前进（任务书 §8.2）。 */
export const migrationsFolder = fileURLToPath(new URL("../drizzle/", import.meta.url));

/** 进程内的库落在数据目录的哪一层。只给要看这个目录的脚本用。 */
export function pgliteDataDir(config: Pick<Config, "DATA_DIR">): string {
  return join(config.DATA_DIR, "pgdata");
}

/** 开库的是谁：写进数据目录的占位锁，被拒时按这个角色给建议。不给就只报是谁占着。 */
export const HOLDER_SERVICE = "service";
export const HOLDER_CREATE_USER = "create-user";

/** 占着的人的角色，报错的话里这么叫；没说是不给角色。 */
const ROLE_NAMES: Record<string, string> = {
  [HOLDER_SERVICE]: "服务",
  [HOLDER_CREATE_USER]: "建账号脚本",
};

export interface OpenDatabaseOptions {
  /** 谁在开库：服务给 service，建账号脚本给 create-user。连真库时用不到。 */
  holder?: string | undefined;
}

/**
 * 打开库并迁移到最新。进程启动和建账号的脚本都走这一个函数：
 * 读同一份配置、落同一个数据目录、跑同一份迁移，脚本建出来的账号才一定是进程认得的（规格 I-46）。
 * PGlite 不建父目录之外的祖目录，dataDir 那一层由 @nexus/db 负责。
 *
 * 进程内的库一次只能被一个进程打开，开库之前先拿数据目录的占位锁（2026-12-03 T-0045，审查 D-11）：
 * 原先脚本只看 postmaster.pid，而库一被 new 就开始开、pid 要三四秒后才落盘，「起服务后紧接着建号」正好撞进
 * 这个缝——脚本照样打印 created，服务却认不出这个账号。锁在 new 之前拿，拿不到就把占着的人报出来。
 * 连真库（DATABASE_URL）不落锁，这条路径和原来一样。
 */
export async function openDatabase(
  config: Pick<Config, "DATABASE_URL" | "DATA_DIR">,
  options: OpenDatabaseOptions = {},
): Promise<DatabaseHandle> {
  let database: DatabaseHandle;
  try {
    database = await createDatabase({
      url: config.DATABASE_URL,
      dataDir: pgliteDataDir(config),
      holder: options.holder,
    });
  } catch (err) {
    // 机制在 @nexus/db（只认得出占着的人），怎么说给人听在这里：服务和脚本共用这一句。
    if (err instanceof DataDirLockedError)
      throw new Error(describeDataDirTaken(err, options.holder), { cause: err });
    throw err;
  }
  try {
    await runMigrations(database, migrationsFolder);
  } catch (err) {
    // 迁移没成也要把占位锁放开：进程要是没跟着退出，下一次开库会以为还有人占着。
    await database.close().catch(() => undefined);
    throw err;
  }
  return database;
}

/** 现在怎么办，看两头的角色：脚本撞上服务是「先停服务再建号」，服务撞上脚本是「等它跑完」。 */
function adviceFor(me: string | undefined, holderRole: string): string {
  if (me === HOLDER_CREATE_USER)
    return holderRole === HOLDER_CREATE_USER
      ? "另一个建账号脚本还在跑，等它结束再建号。"
      : "先停服务再建号。";
  if (me === HOLDER_SERVICE)
    return holderRole === HOLDER_CREATE_USER
      ? "等建账号脚本跑完再起服务。"
      : "同一个数据目录一次只能起一个服务，先把它停掉再起。";
  return "先把它停掉再试。";
}

/**
 * 被拒的那句话：谁占着（哪台机器、哪个进程号、那个进程什么时候起的、是服务还是脚本），现在怎么办。
 * 残留也交代到：本机的进程号可能已经被别的程序用掉（锁两分钟没人续命才自己作废），别的机器留下的查不出死活；
 * 两条路都指名那一个文件，不让人去猜该删哪个。
 */
export function describeDataDirTaken(error: DataDirLockedError, me: string | undefined): string {
  const head = me === HOLDER_CREATE_USER ? "库正被另一个进程打开" : "数据目录正被另一个进程打开";
  const file = error.lockFile;
  if (error.status.kind === "unreadable")
    return (
      `${head}，但认不出是谁：${file} 里没有可读的持有者信息（多半是另一个进程刚开始开库）。` +
      `稍等几秒再试；一直是这样，等两分钟锁会自己作废，或者删掉 ${file} 再试。`
    );
  const holder = error.status.holder;
  const role =
    holder.holder === UNKNOWN_HOLDER ? undefined : (ROLE_NAMES[holder.holder] ?? holder.holder);
  const facts = [role, `主机 ${holder.host}`, `进程启动于 ${holder.startedAt}`]
    .filter((part) => part !== undefined)
    .join("，");
  const residue =
    error.status.kind === "elsewhere"
      ? `那台机器上的进程这台机器查不到：确认它已经停了，就删掉 ${file}；两分钟没人续命的锁也会自己作废。`
      : `报出来的进程号其实已经是别的程序时（上次没有正常退出留下的残留），等两分钟再试，没人续命的锁会自己作废；急的话删掉 ${file}。`;
  return `${head}：进程 ${String(holder.pid)}（${facts}）。${adviceFor(me, holder.holder)}${residue}`;
}
