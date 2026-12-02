// 服务器形态在 Windows 上要看的进程和要跑的系统命令（T-0070，2026-12-02）。
// 判定只认和系统语言无关的东西：退出码、SID、命令行里的路径。中文 Windows 上 schtasks 的话是中文，
// 照原样转给人看，程序自己不解析它。按进程树结束复用试用停止器的 killTree（trial-procs.ts）。
import { execFile, spawn } from "node:child_process";
import { join } from "node:path";
import { normalizePath } from "./trial-procs.ts";

export interface Ran {
  /** 真实的退出码：成功 0；失败是它的退出码；命令根本没跑起来（找不到、超时）是 null。 */
  code: number | null;
  stdout: string;
  stderr: string;
}

/** 跑一条命令到结束。不经 shell：schtasks 的 /Create 这类参数不会被改写。 */
export function run(
  executable: string,
  args: readonly string[],
  options: { timeoutMs?: number } = {},
): Promise<Ran> {
  return new Promise((resolve) => {
    execFile(
      executable,
      [...args],
      { encoding: "utf8", timeout: options.timeoutMs ?? 30_000, windowsHide: true },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : null;
        resolve({ code, stdout, stderr });
      },
    );
  });
}

/** System32 下的程序写全路径：Git Bash 这类环境会把自带的同名工具排在前面（本机 2026-12-02 实测 whoami）。 */
export function system32(name: string): string {
  // SystemRoot 在 Windows 上总是有；真没有的话，只剩缺省的安装位置可以猜。
  return join(process.env.SystemRoot ?? "C:\\Windows", "System32", name);
}

/** Windows 自带的 PowerShell 5.1，也写全路径。 */
export function powershellExe(): string {
  return system32(join("WindowsPowerShell", "v1.0", "powershell.exe"));
}

/** 一条要跑的命令：可执行文件、参数，和要写进它标准输入的东西（口令这一类不进参数的）。 */
export interface RunPlan {
  /** 给人看的：这是哪一条路。 */
  label: string;
  executable: string;
  args: string[];
  stdin?: string;
  /** 到这个时间还没退出就结束它，按没跑完算（退出码 null）。不给就一直等。 */
  timeoutMs?: number;
}

/** 跑一条 RunPlan 到结束。标准输入写完就关；超时的和根本没起来的，退出码都是 null，原因在 stderr 里。
 *  spawnImpl 给单元测试换成假的：好断言「参数里没有口令、口令只出现在标准输入里」。 */
export function runPlan(plan: RunPlan, spawnImpl: typeof spawn = spawn): Promise<Ran> {
  return new Promise((resolve) => {
    const child = spawnImpl(plan.executable, plan.args, {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let ended = false;
    const finish = (code: number | null): void => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    const timer = setTimeout(() => {
      stderr += `\n（${String(Math.round((plan.timeoutMs ?? 0) / 1000))} 秒内没有跑完，已结束它）`;
      child.kill();
      // kill 之后 close 会来，finish 在那里兑现。
    }, plan.timeoutMs ?? 2_147_483_647);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => (stdout += chunk));
    child.stderr?.on("data", (chunk: string) => (stderr += chunk));
    child.on("error", (err: NodeJS.ErrnoException) => {
      stderr += `\n（没跑起来：${err.message}）`;
      ended = true;
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr });
    });
    child.on("close", (code) => finish(code));
    // 子进程不读就退出的话，写这一下会报 EPIPE：接住，不算这一条路的错（它的结果看退出码和输出）。
    child.stdin?.on("error", () => undefined);
    // 口令只经过这条管道：写完就关，子进程读到换行和 EOF。
    child.stdin?.end(plan.stdin ?? "");
  });
}

/** 高完整性级别（提了权的管理员）和 SYSTEM 的 SID。 */
const ELEVATED_SIDS = ["S-1-16-12288", "S-1-16-16384"];

/**
 * 这一个进程是不是管理员。Windows 上看 whoami /groups 的完整性级别：输出是 CSV，SID 那一列不随系统语言变；
 * 管理员组那一行在没提权的账户上是「只用于拒绝」，不能拿它判。
 */
export async function isElevated(): Promise<boolean> {
  if (process.platform !== "win32") return process.geteuid?.() === 0;
  const ran = await run(system32("whoami.exe"), ["/groups", "/fo", "csv", "/nh"]);
  return ran.code === 0 && ELEVATED_SIDS.some((sid) => ran.stdout.includes(`"${sid}"`));
}

export interface FoundProcess {
  pid: number;
  commandLine: string;
}

const LIST_SCRIPT = (names: readonly string[]): string =>
  `$o = Get-CimInstance Win32_Process -Filter "${names.map((n) => `Name='${String(n)}'`).join(" OR ")}" | ` +
  "Select-Object ProcessId,CommandLine; ConvertTo-Json -Compress -InputObject @($o)";

/**
 * 名字在 names 里的全部进程，带命令行（Windows 专用，别的系统回空数组）。查一次要起一个 PowerShell，
 * 所以调用方查一次拿着结果自己过滤（withNeedle），不要一个记号查一次。
 */
export async function listProcesses(names: readonly string[]): Promise<FoundProcess[]> {
  if (process.platform !== "win32") return [];
  const ran = await run(powershellExe(), [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    LIST_SCRIPT(names),
  ]);
  const text = ran.stdout.trim();
  if (text === "") return [];
  let rows: unknown;
  try {
    rows = JSON.parse(text) as unknown;
  } catch {
    return [];
  }
  const found: FoundProcess[] = [];
  for (const row of Array.isArray(rows) ? rows : [rows]) {
    const r = row as { ProcessId?: number; CommandLine?: string | null };
    if (typeof r.ProcessId !== "number") continue;
    found.push({ pid: r.ProcessId, commandLine: r.CommandLine ?? "" });
  }
  return found;
}

/**
 * 命令行里带着 needle 的那些。比较不分大小写、斜杠两种写法一个意思（normalizePath）：命令行里的路径怎么写
 * 由起它的那一方定。记号后面必须是空白、引号或者结尾：`…\serve.ts.bak` 不算带着 `…\serve.ts`。
 */
export function withNeedle(list: readonly FoundProcess[], needle: string): FoundProcess[] {
  const escaped = normalizePath(needle).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`${escaped}(?=[\\s"]|$)`, "u");
  return list.filter((found) => pattern.test(normalizePath(found.commandLine)));
}

/**
 * 这一套部署起的进程的记号：两个脚本、后端入口，都是「这个代码检出」的路径；隧道是 ssh，认它命令行里
 * 本 home 下的 known_hosts 文件。全是别处没有的路径，所以照记号找出来的只会是自己人。
 */
export function needlesFor(root: string, knownHostsFile: string | undefined): string[] {
  const mine = [
    join(root, "tools", "serve.ts"),
    join(root, "apps", "api", "src", "main.ts"),
    join(root, "tools", "tunnel.ts"),
  ];
  return knownHostsFile === undefined ? mine : [...mine, knownHostsFile];
}
