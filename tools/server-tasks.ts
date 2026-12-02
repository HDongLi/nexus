// Windows 上没有 systemd，用任务计划让两个常驻脚本开机自启、倒了重拉（T-0070，2026-12-02）：
//   node tools/server-tasks.ts <install|uninstall|start|stop|status|deps> --home <目录> [--user <服务账户>] [--logon s4u|password]
// install 把 infra/windows 的三个模板填好写到 <目录>\tasks，再注册：两条常驻的服务，加一条按需的「装依赖」。要管理员，不是就明说。
// 登录类型两种（编排者 2026-12-02 真机实测后定）：S4U 不存口令，缺省；password 存口令，口令读文件、经标准输入
// 送进去，走哪条路、为什么在 server-task-register.ts。S4U 被拒时只提示，工具本身不改用户权利（那是管理员的单独步骤）。
// 装依赖（deps）为什么不直接 pnpm install：SSH 登录的会话里普通账户读不了自己建的目录联接，任务计划的会话里读得了
// （2026-12-02 真机实测）。所以叫 nexus2-install 那条任务以服务账户的身份跑一遍，等它跑完；不用管理员。
// stop 先 /End，等几秒，还剩着后端或隧道的进程就按进程树结束。为什么这么做：/End 结束的是任务计划自己起的
// 那一个进程（serve.ts、tunnel.ts）；Windows 上父亲被结束不会自动带走儿子。万一留下一个后端，它占着端口，
// 下一次起就监听失败（PORT_ATTEMPTS=1）；万一下留一条 ssh，边缘那头的落点端口被它占着，新隧道绑定不上、
// 永远连不上（ExitOnForwardFailure）。只认本检出的路径和本 home 下的文件，不按「命令行里有 node」宽杀
// （同试用停止器的铁律）。填模板、认参数、念状态都在 server-task-*.ts（带单元测试）；这里只有流程。
import { access, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { loadServerConfig } from "./server-config.ts";
import { tunnelStatusLine } from "./serve-tunnel.ts";
import { tunnelRunning } from "./tunnel-lock.ts";
import { exitCodeFromLog, INSTALL_LOG } from "./server-deps-locate.ts";
import {
  PASSWORD_HINT,
  registerPlans,
  readPasswordFile,
  redact,
  S4U_HINT,
  STOP_NEEDS_ADMIN,
} from "./server-task-register.ts";
import {
  ALL_TASKS,
  DEMAND_TASKS,
  fillTemplate,
  parseTasksArgs,
  qualifiedUser,
  TASKS,
  TASKS_USAGE,
  taskXmlPath,
  TEMPLATE_DIR,
  toUtf16WithBom,
  type LogonType,
} from "./server-task-xml.ts";
import {
  formatStatus,
  healthUrl,
  parseTaskState,
  STATUS_SCRIPT,
  taskStateScript,
} from "./server-task-status.ts";
import {
  isElevated,
  listProcesses,
  needlesFor,
  powershellExe,
  run,
  runPlan,
  system32,
  withNeedle,
  type FoundProcess,
  type Ran,
} from "./server-procs.ts";
import { killTree, sleep } from "./trial-procs.ts";

const ROOT = join(import.meta.dirname, "..");
/** 要看的进程名：两个脚本是 node，隧道是 ssh。 */
const PROCESS_NAMES = ["node.exe", "ssh.exe"];
/** /End 之后等这么久，等它们自己消失。 */
const STOP_WAIT_MS = 10_000;
/** 等装依赖跑完的上限：冷缓存要下载，几分钟；超了就让人去看 install.log。 */
const DEPS_TIMEOUT_MS = 30 * 60_000;
/** 装依赖那条任务叫了却一直没动，连着这么多次就当它起不来，不再干等。 */
const DEPS_IDLE_POLLS = 3;

function schtasks(args: readonly string[]): Promise<Ran> {
  return run(system32("schtasks.exe"), args);
}

/** 系统命令说的话照原话转给人看（中文系统上是中文），程序自己不解析它。回它是不是成了。secret 是万一混进输出要抹掉的。 */
function show(ran: Ran, what: string, secret?: string): boolean {
  const said = redact(`${ran.stdout.trim()}\n${ran.stderr.trim()}`.trim(), secret);
  console.log(
    said === "" ? `${what}：没有输出，退出码 ${String(ran.code)}` : said.replace(/^/gmu, "  "),
  );
  return ran.code === 0;
}

async function remaining(needles: readonly string[]): Promise<FoundProcess[]> {
  const all = await listProcesses(PROCESS_NAMES);
  const found = new Map<number, FoundProcess>();
  for (const needle of needles) for (const one of withNeedle(all, needle)) found.set(one.pid, one);
  return [...found.values()];
}

async function install(home: string, user: string, logon: LogonType): Promise<number> {
  if (!(await isElevated())) {
    console.error(
      "请用管理员身份运行：给服务账户注册任务计划要管理员权限（开一个「以管理员身份运行」的终端再跑）。",
    );
    return 1;
  }
  if (
    !(await access(home).then(
      () => true,
      () => false,
    ))
  ) {
    console.error(`目录不在：${home}。先照 README 把目录摆好。`);
    return 1;
  }
  // 口令只在这里离开文件、进内存；下面的输出一律经 redact。
  const password = logon === "Password" ? await readPasswordFile(home, user) : undefined;
  if (password !== undefined && !password.ok) {
    console.error(password.reason);
    return 1;
  }
  const secret = password !== undefined && password.ok ? password.password : undefined;
  const values = {
    user: qualifiedUser(user, process.env.COMPUTERNAME ?? hostname()),
    node: process.execPath,
    app: ROOT,
    home,
    logon,
  };
  await mkdir(join(home, "tasks"), { recursive: true });
  const xmlTexts = new Map<string, string>();
  for (const task of ALL_TASKS) {
    const template = await readFile(join(TEMPLATE_DIR, task.template), "utf8");
    const xmlText = fillTemplate(template, values);
    const file = taskXmlPath(home, task.id);
    await writeFile(file, toUtf16WithBom(xmlText));
    xmlTexts.set(task.id, xmlText);
    console.log(`写好 ${file}`);
  }
  const how = logon === "S4U" ? "S4U，不存口令" : "Password，存口令";
  console.log(`任务以 ${values.user} 运行（登录类型 ${how}），用 ${values.node}`);
  let failed = 0;
  for (const task of ALL_TASKS) {
    const xmlText = xmlTexts.get(task.id) ?? "";
    const plan = registerPlans({
      name: task.name,
      xmlFile: taskXmlPath(home, task.id),
      xmlText,
      user: values.user,
      password: secret,
      schtasks: system32("schtasks.exe"),
      powershell: powershellExe(),
    })[0];
    if (plan === undefined) {
      failed += 1;
      continue;
    }
    const ran = await runPlan(plan);
    // 它说的话里要是混进了口令（按理不会），show 会抹掉再打。
    const ok = show(
      ran,
      `${plan.label} 注册 ${task.name} 没成（退出码 ${String(ran.code)}）`,
      secret,
    );
    if (ok) console.log(`已注册任务计划 ${task.name}（${plan.label}）`);
    else {
      failed += 1;
      console.log(logon === "S4U" ? S4U_HINT : PASSWORD_HINT);
    }
  }
  if (failed > 0) return 1;
  console.log(`下一步：node tools\\server-tasks.ts start --home ${home}`);
  return 0;
}

async function stopTasks(home: string): Promise<number> {
  const loaded = await loadServerConfig(home);
  const knownHostsFile = loaded.ok ? loaded.config.tunnel?.knownHostsFile : undefined;
  const needles = needlesFor(ROOT, knownHostsFile);
  let ended = 0;
  for (const task of TASKS) {
    if (show(await schtasks(["/End", "/TN", task.name]), `结束 ${task.name}`)) ended += 1;
  }
  // 没在跑的时候 /End 也回一句报错（「任务没有运行」），照原样打印，不算失败：下面只看进程还在不在。
  // 核对要管理员：普通账户查不了别的进程的命令行，查不到就说不了「都停了」，明说这一段没做。
  if (!(await isElevated())) {
    console.log(STOP_NEEDS_ADMIN);
    return ended > 0 ? 0 : 1;
  }
  let left = await remaining(needles);
  const until = Date.now() + STOP_WAIT_MS;
  while (left.length > 0 && Date.now() < until) {
    await sleep(500);
    left = await remaining(needles);
  }
  if (left.length === 0) {
    console.log("两条任务都停了，后端和隧道的进程都不在了。");
    return 0;
  }
  console.log(
    `等了 ${String(STOP_WAIT_MS / 1000)} 秒还剩 ${String(left.length)} 个，按进程树结束（连它们起的子进程一起）：`,
  );
  for (const one of left) {
    console.log(`  进程 ${String(one.pid)}：${one.commandLine.slice(0, 120)}`);
    await killTree(one.pid);
  }
  await sleep(2_000);
  left = await remaining(needles);
  if (left.length > 0) {
    const pids = left.map((one) => String(one.pid)).join("、");
    console.log(`还有 ${String(left.length)} 个没结束掉（进程 ${pids}），到任务管理器里看一眼。`);
    return 1;
  }
  console.log("都结束了。");
  return 0;
}

async function uninstall(home: string): Promise<number> {
  if (!(await isElevated())) {
    console.error("请用管理员身份运行：删除别人注册的任务计划要管理员权限。");
    return 1;
  }
  const stopped = await stopTasks(home);
  let failed = 0;
  for (const task of ALL_TASKS) {
    if (show(await schtasks(["/Delete", "/TN", task.name, "/F"]), `删除 ${task.name}`))
      console.log(`已删除任务计划 ${task.name}`);
    else failed += 1;
  }
  return failed > 0 ? 1 : stopped;
}

async function startTasks(): Promise<number> {
  let failed = 0;
  for (const task of TASKS) {
    if (show(await schtasks(["/Run", "/TN", task.name]), `运行 ${task.name}`))
      console.log(`已叫 ${task.name} 起来（几秒后用 status 看）`);
    else failed += 1;
  }
  return failed > 0 ? 1 : 0;
}

async function probe(port: number): Promise<boolean> {
  const url = healthUrl(port);
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(3_000) });
    const body = (await response.text()).slice(0, 200);
    console.log(`后端健康探测 ${url} → ${String(response.status)} ${body}`);
    return response.ok;
  } catch (err) {
    console.log(
      `后端健康探测 ${url} → 连不上（${err instanceof Error ? err.message : String(err)}）`,
    );
    return false;
  }
}

/** 一条任务此刻的状态（走 COM，普通账户也查得了）；脚本没跑起来回 undefined。 */
async function taskState(name: string): Promise<{ state: string; result: string } | undefined> {
  const ran = await run(powershellExe(), [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    taskStateScript(name),
  ]);
  return ran.code === 0 ? parseTaskState(ran.stdout) : undefined;
}

/** 日志文件上次被写的时刻；文件不在回 0。 */
async function modifiedAt(file: string): Promise<number> {
  return stat(file).then(
    (info) => info.mtimeMs,
    () => 0,
  );
}

/**
 * 装依赖：叫 nexus2-install 跑一遍，等它把 install.log 写完（最后一行 EXIT=<码>），把末尾打给人看。
 * 不用管理员：任务以服务账户的身份跑，谁都能叫它。它自己的退出码就是这里的退出码。
 * 「叫了没动」的判法：任务不在「正在运行」、日志也没被重写——连着几次都这样就是没起来（多半是存的口令不对了）。
 */
async function deps(home: string): Promise<number> {
  const name = DEMAND_TASKS[0]?.name ?? "nexus2-install";
  const loaded = await loadServerConfig(home);
  const logFile = join(loaded.ok ? loaded.config.logDir : join(home, "logs"), INSTALL_LOG);
  const before = await modifiedAt(logFile);
  const first = await taskState(name);
  if (first === undefined) {
    console.error("查不了任务计划的状态：PowerShell 没跑起来？");
    return 1;
  }
  if (first.state === "NotFound") {
    console.error(`没有任务计划 ${name}：先 install（要管理员）`);
    return 1;
  }
  if (first.state === "Running") console.log(`${name} 正在跑，等它`);
  else if (!(await show(await schtasks(["/Run", "/TN", name]), `叫 ${name} 跑没成`))) return 1;
  const until = Date.now() + DEPS_TIMEOUT_MS;
  let idle = 0;
  let state = first.state;
  while (Date.now() < until) {
    await sleep(2_000);
    const now = await taskState(name);
    if (now === undefined) continue;
    state = now.state;
    const running = now.state === "Running" || now.state === "Queued";
    const touched = (await modifiedAt(logFile)) > before;
    if (running) {
      idle = 0;
      continue;
    }
    if (!touched) {
      idle += 1;
      if (idle >= DEPS_IDLE_POLLS) {
        console.log(
          `叫了 ${name} 它却没动：多半是任务计划里存的服务账户口令不对了——改过口令的话，重新 install 一次（要管理员）。`,
        );
        return 1;
      }
      continue;
    }
    const text = await readFile(logFile, "utf8").catch(() => "");
    const code = exitCodeFromLog(text);
    const lines = text.trimEnd().split(/\r?\n/u);
    console.log(`--- ${logFile}（末 ${String(Math.min(lines.length, 15))} 行）`);
    for (const line of lines.slice(-15)) console.log(`  ${line}`);
    if (code === undefined) {
      console.log("日志里没有收尾行：它可能还在写，或者起不来。整份日志在上面这个文件里。");
      return 1;
    }
    return code === 0 ? 0 : 1;
  }
  console.log(
    `等了 ${String(DEPS_TIMEOUT_MS / 60_000)} 分钟还没完（状态 ${state}）：看 ${logFile}`,
  );
  return 1;
}

/** 两条任务的状态，再探一下后端。退出码：有任务不在或者后端不通都不是 0，脚本里好判。 */
async function status(home: string): Promise<number> {
  const ran = await run(powershellExe(), [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    STATUS_SCRIPT,
  ]);
  if (ran.code !== 0) {
    show(ran, "查任务计划");
    return 1;
  }
  const shown = formatStatus(ran.stdout);
  for (const line of shown.lines) console.log(line);
  const loaded = await loadServerConfig(home);
  if (!loaded.ok) {
    console.log(`server.json 读不出来，探不了后端：${loaded.problems.join("；")}`);
    return 1;
  }
  const healthy = await probe(loaded.config.port);
  // 隧道在不在探的是锁（T-0080）：任务计划那一条起没起不要紧，守护进程会拉；真没在跑才算不健康。
  const tunnelDown =
    loaded.config.tunnel !== undefined && !(await tunnelRunning(loaded.config.home));
  if (loaded.config.tunnel !== undefined) console.log(await tunnelStatusLine(loaded.config.home));
  return shown.missing || !healthy || tunnelDown ? 1 : 0;
}

async function main(): Promise<number> {
  if (process.platform !== "win32") {
    console.error("这一条只管 Windows 的任务计划：别的系统上用别的办法常驻。");
    return 1;
  }
  const parsed = parseTasksArgs(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(`${parsed.reason}\n${TASKS_USAGE}`);
    return 2;
  }
  switch (parsed.command) {
    case "install":
      return install(parsed.home, parsed.user ?? "", parsed.logon ?? "S4U");
    case "uninstall":
      return uninstall(parsed.home);
    case "start":
      return startTasks();
    case "stop":
      return stopTasks(parsed.home);
    case "status":
      return status(parsed.home);
    case "deps":
      return deps(parsed.home);
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`\n  没成：${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  },
);
