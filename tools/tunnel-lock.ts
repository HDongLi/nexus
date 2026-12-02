// 隧道的单实例锁（T-0080，2026-12-03）。
// 同一个 --home 目录下同一时间只跑一个 tunnel.ts：锁是一把操作系统对象——Windows 上是命名管道，POSIX 上是
// 本机套接字——持有者一死它就没了，不留要人去清的残件。谁拿到锁谁连 ssh；没拿到的（任务计划那一条，或守护进程
// 拉起来的那一个）立刻以 ALREADY_RUNNING_EXIT 退出，不连、不等。
// 锁的名字按 home 目录算：同一台机器上不同的检出（正式的、试用的）各锁各的。
// 「隧道在不在」探的就是这把锁：连得上就是有人在跑。server-tasks.ts 的 status 和 serve.ts 都用它。
import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** 第二个实例的退出码：隧道已经在跑。守护进程据此不当失败、不刷日志。 */
export const ALREADY_RUNNING_EXIT = 3;

export interface TunnelLock {
  readonly name: string;
  /** 放手：关掉那个对象。进程整个退出时操作系统也会收走它，所以不调也不会卡住下一个。 */
  release(): Promise<void>;
}

/** 锁的名字：Windows 是 `\\.\pipe\` 下的一根命名管道，别的系统是临时目录里的一个套接字文件；都按 home 目录的散列取名。 */
export function tunnelLockName(home: string): string {
  // Windows 的路径不分大小写：同一个目录写法不同也要认成同一把锁。
  const key = process.platform === "win32" ? resolve(home).toLowerCase() : resolve(home);
  const tag = createHash("sha256").update(key).digest("hex").slice(0, 12);
  return process.platform === "win32"
    ? `\\\\.\\pipe\\nexus2-tunnel-${tag}`
    : join(tmpdir(), `nexus2-tunnel-${tag}.sock`);
}

/** 连得上就是有人持有（持有者一收到连接就把它关掉，不说话）。 */
export function probeLock(name: string): Promise<boolean> {
  return new Promise((done) => {
    const socket = createConnection(name);
    socket.once("connect", () => {
      socket.end();
      done(true);
    });
    socket.once("error", () => done(false));
  });
}

/** 这个目录的隧道此刻在不在跑。 */
export function tunnelRunning(home: string): Promise<boolean> {
  return probeLock(tunnelLockName(home));
}

/** 拿锁：拿得到回它，别人拿着回 undefined。 */
export async function acquireTunnelLock(home: string): Promise<TunnelLock | undefined> {
  const name = tunnelLockName(home);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const server: Server = createServer((socket: Socket) => socket.end());
    const outcome: Promise<true | NodeJS.ErrnoException> = new Promise((done) => {
      server.once("error", (err: NodeJS.ErrnoException) => done(err));
      server.listen(name, () => done(true));
    });
    if ((await outcome) === true) {
      return {
        name,
        release: () => new Promise<void>((done) => server.close(() => done())),
      };
    }
    // POSIX 上持有者被强杀时套接字文件会留下来（Windows 的命名管道随进程消失，不会）：
    // 连得上说明真有人在跑；连不上就是残件——删掉再试一次（只试一次，别和刚拿到锁的人抢）。
    if (process.platform === "win32" || attempt === 1 || (await probeLock(name))) return undefined;
    await rm(name, { force: true });
  }
  return undefined;
}
