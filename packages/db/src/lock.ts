// 数据目录的占位锁（2026-12-03 T-0045，审查 D-11）。
//
// 进程内的库把库文件放在一个目录里，一次只能被一个进程打开：两个进程各开各的，脚本照样打印「created」，
// 服务却永远认不出这个账号（2026-12-03 实弹：真服务起进程后一到两秒起建账号脚本，脚本建成，服务登录回 401）。
// 库一被 new 就开始开，它自己的 postmaster.pid 要三四秒后才落盘，光看那个文件有一段窗口。
// 所以开库之前先在这里落一把锁：独占方式（wx）建一个文件，放在库目录旁边，里面记着谁在占着——
// 进程号、主机名、那个进程什么时候起的、是服务还是脚本。关库时删。做法同 tools/gates/lock.ts 那把重闸的锁。
//
// 持有者死了要认得出来，不然强杀一次（Windows 上关掉窗口就是这样）就永远开不了库：
// - 同一台机器上：那个进程号已经不在了，就是死了（信号 0 只做存在性检查，不发任何东西）。
// - 进程号可能被别的程序用掉，锁也可能是另一台机器留下的（数据目录被挪过机器）：这两样都查不出来，
//   所以持有者活着时定时给文件续命，太久没续命的一样当死了。
// 清掉死锁再重新拿。几个进程同时清：只清「内容还是我刚读到的那份」的文件，清不掉的回去重新拿，wx 只让一个拿到。
import { randomUUID } from "node:crypto";
import { open, readFile, stat, unlink, utimes, type FileHandle } from "node:fs/promises";
import { hostname } from "node:os";

/** 锁文件里记的持有者。 */
export interface LockHolder {
  /** 这一次占用的凭据：放手时只删凭据还是自己的那把锁。 */
  token: string;
  pid: number;
  host: string;
  /** 谁在开这个库：service、create-user，没说是谁就是 UNKNOWN_HOLDER。报错的话按它叫出角色来。 */
  holder: string;
  /** 持有者这个进程什么时候起的（ISO，世界时）：拿它核对「这个进程号现在是不是已经是别的程序」。 */
  startedAt: string;
}

/** 拿不到锁时锁的样子，报错的话从这里来。 */
export type LockStatus =
  /** 本机上一个还活着的进程拿着。 */
  | { kind: "held"; holder: LockHolder }
  /** 另一台机器上的进程拿着：这台机器查不到它还在不在。 */
  | { kind: "elsewhere"; holder: LockHolder }
  /** 锁文件在，里面却没有一份完整的持有者信息。 */
  | { kind: "unreadable" };

export class DataDirLockedError extends Error {
  readonly lockFile: string;
  readonly status: LockStatus;
  constructor(lockFile: string, status: LockStatus) {
    super(
      status.kind === "unreadable"
        ? `data directory is locked, but ${lockFile} has no readable holder`
        : `data directory is locked by pid ${String(status.holder.pid)} on ${status.holder.host}`,
    );
    this.name = "DataDirLockedError";
    this.lockFile = lockFile;
    this.status = status;
  }
}

export interface DataDirLock {
  readonly file: string;
  /** 放手：删掉自己那把锁。进程整个退出时没走到这一步的，下一个开库的按「持有者已经不在了」接管。 */
  release(): Promise<void>;
}

/** 没说自己是谁的开库者（比如一段临时程序）：锁里照记进程号、主机和时间，只是没有角色。 */
export const UNKNOWN_HOLDER = "unknown";

/** 库目录旁边的那个文件：`<库目录>.lock`。不放进库目录里，库目录里的东西都是库自己的。 */
export function dataDirLockFile(dataDir: string): string {
  return `${dataDir}.lock`;
}

/** 持有者每 20 秒给锁文件续一次命（改它的修改时间）。 */
const REFRESH_MS = 20_000;
/** 超过这么久没续命就当持有者死了。数同 tools/gates/lock.ts：活着却两分钟没续上，它也干不了活了。 */
const STALE_MS = 120_000;
/** 刚建的锁文件有一瞬间还是空的（建文件、写内容是两步）：读到空的先等这么久再说。 */
const SETTLE_MS = 500;
const SETTLE_POLL_MS = 25;
/** 清死锁最多重来几次。每次都撞上「刚清掉又被别人拿了」的话，第三次之后把当时的现状报出去。 */
const TAKEOVER_ATTEMPTS = 3;

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // 查得到但没权限问（系统进程）也算活着；只有「没有这个进程」才算死了。
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** 锁文件里的持有者；文件不在、读不出、内容不全都回 undefined。 */
async function readHolder(file: string): Promise<LockHolder | undefined> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const h = parsed as Partial<LockHolder>;
    if (
      typeof h.token !== "string" ||
      typeof h.pid !== "number" ||
      typeof h.host !== "string" ||
      typeof h.holder !== "string" ||
      typeof h.startedAt !== "string"
    )
      return undefined;
    return {
      token: h.token,
      pid: h.pid,
      host: h.host,
      holder: h.holder,
      startedAt: h.startedAt,
    };
  } catch {
    return undefined;
  }
}

async function exists(file: string): Promise<boolean> {
  return stat(file).then(
    () => true,
    () => false,
  );
}

/** 读持有者；文件还是空的就等一等（另一个进程正在建它、还没写完）。文件已经不在了就不用等。 */
async function readHolderSettled(file: string): Promise<LockHolder | undefined> {
  const deadline = Date.now() + SETTLE_MS;
  for (;;) {
    const holder = await readHolder(file);
    if (holder !== undefined) return holder;
    if (!(await exists(file)) || Date.now() >= deadline) return undefined;
    await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
  }
}

/** 距上一次续命过了多久；读不到修改时间就当很久。 */
async function ageOf(file: string): Promise<number> {
  try {
    return Date.now() - (await stat(file)).mtimeMs;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** 独占建锁文件并写进持有者。已经有人在拿着回 false；别的错（目录不在、没权限）照实抛，不吞成「拿不到」。 */
async function tryCreate(file: string, holder: LockHolder): Promise<boolean> {
  let handle: FileHandle;
  try {
    handle = await open(file, "wx");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
  try {
    await handle.writeFile(`${JSON.stringify(holder)}\n`, "utf8");
  } catch (err) {
    // 文件建出来了内容没写进去：别留一个空壳挡住下一个人。
    await handle.close();
    await unlink(file).catch(() => undefined);
    throw err;
  }
  await handle.close();
  return true;
}

interface Verdict {
  /** 能不能清掉它重新拿。 */
  takeover: boolean;
  status: LockStatus;
  /** 读到的持有者；读不出是 undefined。 */
  holder: LockHolder | undefined;
}

/** 盘上这把锁还算不算有人拿着。 */
async function inspect(file: string, mine: LockHolder): Promise<Verdict> {
  const holder = await readHolderSettled(file);
  if (holder === undefined) {
    // 持有者刚好放手（文件已经不在了）就重新拿；在的、读不出的，太久没动过才当残件清掉。
    const present = await exists(file);
    return {
      takeover: !present || (await ageOf(file)) > STALE_MS,
      status: { kind: "unreadable" },
      holder: undefined,
    };
  }
  const sameHost = holder.host === mine.host;
  const dead = sameHost ? !isAlive(holder.pid) : false;
  return {
    // 另一台机器的查不出死活，只看续命；本机的死了就清，没死也看续命（进程号可能已经被别的程序用掉）。
    takeover: dead || (await ageOf(file)) > STALE_MS,
    status: sameHost ? { kind: "held", holder } : { kind: "elsewhere", holder },
    holder,
  };
}

/** 清掉死锁。只清内容还是刚才判死的那一份的文件：这中间被人清掉又重新拿了的话，不碰人家的。 */
async function removeIfUnchanged(file: string, dead: LockHolder | undefined): Promise<void> {
  const current = await readHolder(file);
  if (dead === undefined ? current === undefined : current?.token === dead.token)
    await unlink(file).catch(() => undefined);
}

/**
 * 拿数据目录的占位锁。拿到了回它，调用方在关库时 release。
 * 拿不到就抛 DataDirLockedError，里面是占着的人；不等——服务和脚本都该马上知道是谁占着。
 */
export async function acquireDataDirLock(dataDir: string, holder: string): Promise<DataDirLock> {
  const file = dataDirLockFile(dataDir);
  const mine: LockHolder = {
    token: randomUUID(),
    pid: process.pid,
    host: hostname(),
    holder,
    startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
  };
  for (let round = 0; ; round += 1) {
    if (await tryCreate(file, mine)) {
      const refresh = setInterval(() => {
        utimes(file, new Date(), new Date()).catch(() => undefined);
      }, REFRESH_MS);
      refresh.unref();
      return {
        file,
        release: async () => {
          clearInterval(refresh);
          // 只放开自己的锁：万一文件已经被别人接管，不动它。
          const current = await readHolder(file);
          if (current?.token === mine.token) await unlink(file).catch(() => undefined);
        },
      };
    }
    const verdict = await inspect(file, mine);
    if (!verdict.takeover || round >= TAKEOVER_ATTEMPTS)
      throw new DataDirLockedError(file, verdict.status);
    await removeIfUnchanged(file, verdict.holder);
  }
}
