import { createDatabase, runMigrations, type DatabaseHandle } from "@nexus/db";
import { spawn, type ChildProcess } from "node:child_process";
import { access, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrationsFolder } from "../database.ts";
import { boot, identityEvents, userRows } from "./kit.ts";

/**
 * 给建账号脚本的集成测试用的：真的起一个进程跑脚本，口令走管道，库落在临时目录里；
 * 脚本退出之后，这边再打开同一个库，看它到底写没写。
 * 起进程慢（空库上头一次约 3 秒，之后约 1.5 秒），所以用例按「成功的」和「被拒的」分成两个文件并行跑。
 */

/** apps/api 的目录：脚本约定在这里运行。 */
export const API_DIR = join(import.meta.dirname, "../..");
/**
 * 每个用例都要起一两个真进程，测试进程这一边再开一次库也要一秒多。vitest 默认的 5 秒不够。
 * 120 秒（2026-11-29 第 4 片收口实弹）：单个建号子进程空载实测 4.25 秒（冷 node + 转译 + 库自举 +
 * 迁移 + argon2）；起三个再加一次开库的用例（重名那条）空载约 17 秒，全套 39 文件并行自满载时
 * 放大三四倍，60 秒的上限被撑破过（集成 236/237，单跑绿）。上限按工作量定，用例等的语义不变。
 */
export const SPAWNING = 120_000;
export const PASSWORD = "first-admin-pw";

export interface ScriptRun {
  code: number | null;
  stdout: string;
  stderr: string;
  /** 进程收到的参数（不含 node 自己）。 */
  argv: string[];
}

/**
 * 跑一次脚本。stdin 给 null 表示管道一打开就关上，也就是标准输入是空的。
 * 环境变量里和这件事无关的项一律抹掉，开发者本机的设置不渗进测试。
 */
export function runCreateUser(
  args: string[],
  stdin: string | null,
  dataDir: string,
  extraEnv: Record<string, string> = {},
): Promise<ScriptRun> {
  const script = join("src", "scripts", "create-user.ts");
  const env: NodeJS.ProcessEnv = { ...process.env, DATA_DIR: dataDir, ...extraEnv };
  for (const name of ["DATABASE_URL", "PUBLIC_ORIGIN", "PASSWORD_MIN_LENGTH", "NODE_ENV"]) {
    if (!(name in extraEnv)) delete env[name];
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: API_DIR,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr, argv: [script, ...args] }));
    if (stdin === null) child.stdin.end();
    else child.stdin.end(stdin);
  });
}

export interface DataDirs {
  /** 一个新的临时目录，交给一次脚本运行当数据目录。 */
  fresh(): Promise<string>;
  /** 把开出来的目录全删掉。用例文件的 afterAll 里调。 */
  removeAll(): Promise<void>;
}

export function dataDirs(): DataDirs {
  const created: string[] = [];
  return {
    async fresh() {
      const dir = await mkdtemp(join(tmpdir(), "nexus-create-user-"));
      created.push(dir);
      return dir;
    },
    async removeAll() {
      for (const dir of created)
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

/**
 * 目录下（递归）内容含这段文字的文件。按字节找：库文件和预写日志是二进制的，不能当文本读。
 * 用来证「口令没有落盘」：脚本跑完之后整个数据目录扫一遍，一处都不许有。
 */
export async function filesContaining(dir: string, text: string): Promise<string[]> {
  const needle = Buffer.from(text, "utf8");
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
  const contents = await Promise.all(files.map((file) => readFile(file)));
  return files.filter((_, index) => contents[index]?.includes(needle) === true);
}

/** 打开脚本落在那个目录里的库，装一个应用，好拿真路由验账号能不能用。调用方负责 close。 */
export async function openCreated(
  dataDir: string,
): Promise<{ database: DatabaseHandle; api: Awaited<ReturnType<typeof boot>> }> {
  const database = await createDatabase({ dataDir: join(dataDir, "pgdata") });
  await runMigrations(database, migrationsFolder);
  const api = await boot({ db: database.db });
  return { database, api };
}

export async function fileExists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

/** 库自己的 pid 文件：进程内的库开着的时候在，PGlite 写、PGlite 删。只用来断言「库落盘了没有」。 */
export function pidFile(dataDir: string): string {
  return join(dataDir, "pgdata", "postmaster.pid");
}

/**
 * 数据目录的占位锁（2026-12-03 T-0045，实现在 packages/db/src/lock.ts）：开库之前先建、关库时删，
 * 文件里记着谁在占着。用例直接读写它——「别的机器留下的」「建账号脚本正占着」这类现场自己造，
 * 比起真进程快，也不靠掐时间。
 */
export function dataDirLockFile(dataDir: string): string {
  return join(dataDir, "pgdata.lock");
}

export interface LockRecord {
  token: string;
  pid: number;
  host: string;
  holder: string;
  startedAt: string;
}

/** 盘上那份占位锁写的什么；没有这个文件回 undefined。 */
export async function readLock(dataDir: string): Promise<LockRecord | undefined> {
  let text: string;
  try {
    text = await readFile(dataDirLockFile(dataDir), "utf8");
  } catch {
    return undefined;
  }
  return JSON.parse(text) as LockRecord;
}

/** 照持有者落下来的样子手写一份占位锁。 */
export async function writeLock(dataDir: string, record: LockRecord): Promise<void> {
  await writeFile(dataDirLockFile(dataDir), `${JSON.stringify(record)}\n`);
}

export interface ApiRun {
  child: ChildProcess;
  pid: number;
  /** 到此刻为止标准输出的每一行（启动日志是 JSON，一行一条）。 */
  lines(): string[];
  stderr(): string;
  /** 进程退出了就是退出码，还没退出是 undefined。 */
  exitCode(): number | null | undefined;
  /** 进程退出时兑现成退出码。 */
  closed: Promise<number | null>;
}

/** 起一个真的后端进程（同 `node src/main.ts`）。环境变量里和这件事无关的项抹掉，开发者本机的设置不渗进来。 */
export function startApi(dataDir: string, extraEnv: Record<string, string> = {}): ApiRun {
  const env: NodeJS.ProcessEnv = { ...process.env, DATA_DIR: dataDir, ...extraEnv };
  for (const name of ["DATABASE_URL", "PUBLIC_ORIGIN", "PASSWORD_MIN_LENGTH", "NODE_ENV"]) {
    if (!(name in extraEnv)) delete env[name];
  }
  const child = spawn(process.execPath, ["src/main.ts"], {
    cwd: API_DIR,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  let code: number | null | undefined;
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    out += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    err += chunk;
  });
  return {
    child,
    pid: child.pid ?? 0,
    lines: () => out.split(/\r?\n/).filter(Boolean),
    stderr: () => err,
    exitCode: () => code,
    closed: new Promise((resolve) =>
      child.on("close", (exitedWith) => {
        code = exitedWith;
        resolve(exitedWith);
      }),
    ),
  };
}

/** 等后端打出 listening。它要是先退出了，或者等太久，把它说过的最后几行一起报出来（证据先行）。 */
export async function untilListening(run: ApiRun): Promise<number> {
  const deadline = performance.now() + 40_000;
  const evidence = (): string => `${run.lines().slice(-8).join("\n")}\n${run.stderr()}`;
  const line = (): string | undefined =>
    run.lines().find((entry) => entry.includes('"msg":"listening"'));
  while (line() === undefined) {
    if (run.exitCode() !== undefined)
      throw new Error(`后端没起来就退出了（${String(run.exitCode())}）：\n${evidence()}`);
    if (performance.now() > deadline) throw new Error(`等不到后端起来：\n${evidence()}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return (JSON.parse(line() ?? "{}") as { port?: number }).port ?? 0;
}

/** 停掉后端并等它退出。Windows 上这一下就是强行结束，后端走不了收尾。 */
export async function stopApi(run: ApiRun): Promise<void> {
  if (run.exitCode() === undefined) run.child.kill();
  await run.closed;
}

/** 强行结束后端：哪个系统上都不走收尾，和服务被任务管理器结束、控制台窗口被关掉一样。 */
export async function hardKillApi(run: ApiRun): Promise<void> {
  if (run.exitCode() === undefined) run.child.kill("SIGKILL");
  await run.closed;
}

/** 库里有多少账号、多少条建号事件。 */
export async function counts(dataDir: string): Promise<{ users: number; created: number }> {
  const { database } = await openCreated(dataDir);
  try {
    return {
      users: (await userRows(database.db)).length,
      created: (await identityEvents(database.db, "identity.user.created")).length,
    };
  } finally {
    await database.close();
  }
}
