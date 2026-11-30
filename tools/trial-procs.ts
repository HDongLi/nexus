// 试用停止器要看的东西（T-0057，2026-11-30）：端口上是谁在听、进程的命令行和父亲是谁、按进程树结束一个进程。
// 停止器的铁律是「只收启动器自己起的」：先按端口找进程，再核对它是不是自己人，核对不过一个都不杀。
// 绝不按「命令行里有 node」这种宽条件杀。Windows 上查命令行和父亲要走 PowerShell 的 CIM 接口（wmic 在新版里没有了）；
// Linux 读 /proc，macOS 用 ps。这里只有「怎么看、怎么收」，不判该不该收（判在 trial-stop.ts）。
import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { createServer } from "node:net";

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** 跑一条命令到结束。没跑起来、超时都回 code 空，不抛：调用方按「没查到」处理。 */
export function run(
  executable: string,
  args: readonly string[],
  options: { timeoutMs?: number } = {},
): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(
      executable,
      [...args],
      { encoding: "utf8", timeout: options.timeoutMs ?? 15_000, windowsHide: true },
      (error, stdout, stderr) => resolve({ code: error ? null : 0, stdout, stderr }),
    );
  });
}

/** 谁在这个端口上听（进程号，去重）。查不到就是空数组。 */
export async function pidsOnPort(port: number): Promise<number[]> {
  if (process.platform === "win32") {
    // netstat 的状态那一列不随系统语言变，标题会变，所以只认结构：TCP、本地地址以 :端口 结尾、对方是 0.0.0.0:0 或 [::]:0 的那一行是在听的。
    const out = await run("netstat", ["-ano", "-p", "TCP"]);
    const pids = new Set<number>();
    for (const line of out.stdout.split("\n")) {
      const tokens = line.trim().split(/\s+/);
      const [proto, local, remote, , pid] = tokens;
      if (proto !== "TCP" || tokens.length !== 5) continue;
      if (!local?.endsWith(`:${String(port)}`)) continue;
      if (remote !== "0.0.0.0:0" && remote !== "[::]:0") continue;
      if (pid !== undefined && /^\d+$/u.test(pid)) pids.add(Number(pid));
    }
    return [...pids];
  }
  if (process.platform === "darwin") {
    const out = await run("lsof", ["-nP", `-iTCP:${String(port)}`, "-sTCP:LISTEN", "-Fp"]);
    return [...new Set([...out.stdout.matchAll(/^p(\d+)$/gmu)].map((m) => Number(m[1])))];
  }
  const out = await run("ss", ["-lptnH", `sport = :${String(port)}`]);
  return [...new Set([...out.stdout.matchAll(/pid=(\d+)/gu)].map((m) => Number(m[1])))];
}

export interface ProcessInfo {
  pid: number;
  parentPid?: number;
  commandLine: string;
}

const POWERSHELL_SCRIPT = (pids: readonly number[]): string =>
  `$o = Get-CimInstance Win32_Process -Filter "${pids.map((p) => `ProcessId=${String(p)}`).join(" OR ")}" | ` +
  "Select-Object ProcessId,ParentProcessId,CommandLine; ConvertTo-Json -Compress -InputObject @($o)";

/** 一批进程的命令行和父亲。已经不在的进程不在结果里。 */
export async function processesInfo(pids: readonly number[]): Promise<Map<number, ProcessInfo>> {
  const wanted = [...new Set(pids)].filter((pid) => pid > 0);
  const found = new Map<number, ProcessInfo>();
  if (wanted.length === 0) return found;
  if (process.platform === "win32") {
    const out = await run("powershell", [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      POWERSHELL_SCRIPT(wanted),
    ]);
    const text = out.stdout.trim();
    if (text === "") return found;
    let rows: unknown;
    try {
      rows = JSON.parse(text) as unknown;
    } catch {
      return found;
    }
    const list = Array.isArray(rows) ? rows : [rows];
    for (const row of list) {
      const r = row as {
        ProcessId?: number;
        ParentProcessId?: number;
        CommandLine?: string | null;
      };
      if (typeof r.ProcessId !== "number") continue;
      found.set(r.ProcessId, {
        pid: r.ProcessId,
        ...(typeof r.ParentProcessId === "number" ? { parentPid: r.ParentProcessId } : {}),
        commandLine: r.CommandLine ?? "",
      });
    }
    return found;
  }
  if (process.platform === "linux") {
    for (const pid of wanted) {
      const [cmdline, status] = await Promise.all([
        readFile(`/proc/${String(pid)}/cmdline`, "utf8").catch(() => undefined),
        readFile(`/proc/${String(pid)}/status`, "utf8").catch(() => undefined),
      ]);
      if (cmdline === undefined) continue;
      const ppid = /^PPid:\s*(\d+)$/mu.exec(status ?? "");
      found.set(pid, {
        pid,
        ...(ppid?.[1] === undefined ? {} : { parentPid: Number(ppid[1]) }),
        commandLine: cmdline.split("\0").join(" "),
      });
    }
    return found;
  }
  const out = await run("ps", ["-o", "pid=,ppid=,command=", "-p", wanted.map(String).join(",")]);
  for (const line of out.stdout.split("\n")) {
    const found2 = /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line);
    if (found2 === null) continue;
    found.set(Number(found2[1]), {
      pid: Number(found2[1]),
      parentPid: Number(found2[2]),
      commandLine: found2[3] ?? "",
    });
  }
  return found;
}

/** 比较路径用：Windows 不分大小写、斜杠两种写法一个意思；别的系统原样。 */
export function normalizePath(text: string): string {
  return process.platform === "win32" ? text.toLowerCase().split("\\").join("/") : text;
}

/** 命令行里是不是点着这个目录里的东西：后面要跟路径分隔符，或者正好到此为止——`…/nexus2` 不许把 `…/nexus2-别的目录` 也认成自己人。 */
function mentionsRoot(commandLine: string, root: string): boolean {
  const text = normalizePath(commandLine);
  return text.includes(`${root}/`) || text.endsWith(root);
}

/**
 * 是不是这个仓自己起的进程（T-0057 停止器的核对）。两条路，对上一条就算：
 * - 命令行里带着本仓的路径（页面服务器的 vite、启动器 tools/dev.ts 自己）；
 * - 父亲是核对过的启动器（tools/dev.ts）。后端是 dev.ts 用相对路径 `src/main.ts` 起的，命令行里没有仓的路径，
 *   只能认父亲。启动器自己要先按命令行核对过，不然进程号被别的程序复用时父亲是谁说明不了什么。
 */
export function isOurs(
  info: ProcessInfo,
  known: ReadonlyMap<number, ProcessInfo>,
  repoRoot: string,
  launcherPid: number,
): boolean {
  const root = normalizePath(repoRoot);
  const launcher = known.get(launcherPid);
  const launcherVerified =
    launcher !== undefined && normalizePath(launcher.commandLine).includes(`${root}/tools/dev.ts`);
  if (mentionsRoot(info.commandLine, root)) return true;
  return launcherVerified && info.parentPid === launcherPid;
}

/** 这个进程号现在是不是本仓的 tools/dev.ts。 */
export function isOurLauncher(
  pid: number,
  known: ReadonlyMap<number, ProcessInfo>,
  repoRoot: string,
): boolean {
  const info = known.get(pid);
  return (
    info !== undefined &&
    normalizePath(info.commandLine).includes(`${normalizePath(repoRoot)}/tools/dev.ts`)
  );
}

/** 按进程树结束：Windows 用 taskkill /T（连子进程一起），别的系统先 SIGTERM，超时再 SIGKILL。 */
export async function killTree(pid: number): Promise<void> {
  if (process.platform === "win32") {
    await run("taskkill", ["/PID", String(pid), "/T", "/F"]);
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  const until = Date.now() + 5_000;
  while (Date.now() < until && (await isAlive(pid))) await sleep(200);
  if (await isAlive(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // 已经不在了。
    }
  }
}

export async function isAlive(pid: number): Promise<boolean> {
  if (process.platform === "linux") {
    try {
      await readdir(`/proc/${String(pid)}`);
      return true;
    } catch {
      return false;
    }
  }
  if (process.platform === "win32") {
    const out = await run("tasklist", ["/FI", `PID eq ${String(pid)}`, "/NH"]);
    return out.stdout.includes(String(pid));
  }
  const out = await run("kill", ["-0", String(pid)]);
  return out.code === 0;
}

/** 这个端口现在能不能听上（能听上就是空的）。和 tools/dev.ts 探端口同一个做法。 */
export function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });
}

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** 等到条件成立；超时抛一句带 timeout 秒数的话。 */
export async function waitUntil(
  what: string,
  condition: () => Promise<boolean>,
  timeoutMs: number,
  intervalMs = 300,
): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await condition()) return;
    await sleep(intervalMs);
  }
  throw new Error(`等了 ${Math.round(timeoutMs / 1000)} 秒，${what}`);
}

/** 一个页面地址回不回 200（只认 200；别的状态码、连不上都算还没好）。 */
export async function respondsOk(url: string): Promise<boolean> {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(3_000) })).status === 200;
  } catch {
    return false;
  }
}
