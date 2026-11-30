// 试用启动器的起服务、空跑、重置口令（T-0057，2026-11-30）。停止在 trial-stop.ts。
// 起服务复用 tools/dev.ts：它没有出口（import 它就等于跑它），所以当子进程起，从它的标准输出里认页面地址；
// 找端口、同时收两个进程、Ctrl+C 的规矩都还是它的，这里不重写一份。
import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { createInterface } from "node:readline";
import { createAdmin, embeddedDbInUse } from "./trial-admin.ts";
import { resolveDataDir, resolveProjectsRoot } from "./trial-cli.ts";
import {
  chooseMode,
  defaultAssistants,
  demoKeyFile,
  deployKeyInHome,
  launchEnv,
  localNotesInHome,
} from "./trial-mode.ts";
import { banner, browserCommand, firstRunSentence, parseDevLine } from "./trial-output.ts";
import { pidsOnPort, respondsOk, waitUntil } from "./trial-procs.ts";
import { randomPassword } from "./trial-password.ts";
import {
  isFirstRun,
  markStopped,
  readRecord,
  recordFile,
  seedDone,
  writeRecord,
  type TrialRecord,
} from "./trial-record.ts";
import { seedDemo } from "./trial-seed.ts";

export const ADMIN_USERNAME = "admin";
/** 等 dev.ts 打印出地址的时限：第一次起要编译页面，给足。 */
const ADDRESS_TIMEOUT_MS = 120_000;

async function fileExists(file: string): Promise<boolean> {
  return access(file).then(
    () => true,
    () => false,
  );
}

/** 依赖没装（根上没有 node_modules）就先装。装不上说清楚要什么。 */
function ensureDependencies(root: string): void {
  if (existsSync(join(root, "node_modules"))) return;
  console.log("\n  第一次运行：正在安装依赖（pnpm install --frozen-lockfile），要等几分钟……\n");
  const ran = spawnSync("pnpm", ["install", "--frozen-lockfile"], {
    cwd: root,
    stdio: "inherit",
    shell: true,
  });
  if (ran.status !== 0) {
    throw new Error(
      `依赖没装上（退出码 ${String(ran.status)}）。这台电脑要有 Node 24.12 以上和 pnpm 12；装好以后再双击一次。`,
    );
  }
}

/** 读记录；读不出来就说清楚怎么办，回 undefined。 */
export async function loadRecord(dataDir: string): Promise<TrialRecord | undefined> {
  const record = await readRecord(dataDir);
  if (record.ok) return record.value;
  console.error(`数据目录里的 ${recordFile(dataDir)} 读不出来：${record.reason}。`);
  console.error(
    "把它改名或删掉再启动：管理员账号和演示数据不会因此重复建（同名的已经有了就不重建）。",
  );
  return undefined;
}

/** 用户目录 .nexus2/README.txt 若存在，原样打印（给配置机器的人放本机说明用；这个文件不进仓）。 */
async function printLocalNotes(file: string): Promise<void> {
  if (!(await fileExists(file))) return;
  const text = await readFile(file, "utf8");
  console.log(`\n----- ${file} -----`);
  console.log(text.replace(/\n$/u, ""));
  console.log("--------------------\n");
}

/** 演示模式的钥匙：数据目录里那把随机的内容。平台只查文件在、读得到，不读内容。 */
async function ensureDemoKey(file: string): Promise<void> {
  if (await fileExists(file)) return;
  await writeFile(file, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
}

/**
 * 打开浏览器：打不开不算失败，地址已经在窗口里。
 * TRIAL_OPEN_BROWSER=0 时不打开（2026-11-30 加：自动化验证在这台有人用的桌面上跑，不该一次弹出四个标签页）。
 */
function openBrowser(url: string): void {
  if (process.env.TRIAL_OPEN_BROWSER === "0") return;
  const [command, args] = browserCommand(process.platform, url);
  execFile(command, args, { windowsHide: true }, () => undefined);
}

/** 两个地址（后端、页面）从 dev.ts 的输出里来；它退出得太早就永远等不到了。 */
function watchOutput(
  child: ChildProcess & { stdout: Readable; stderr: Readable },
  exited: Promise<number | null>,
): { found: Partial<Record<"api" | "web", string>>; ready: Promise<void> } {
  const found: Partial<Record<"api" | "web", string>> = {};
  let settle: () => void = () => undefined;
  const ready = new Promise<void>((resolve) => (settle = resolve));
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    const address = parseDevLine(line);
    if (address === undefined) return;
    found[address.kind] = address.url.href;
    if (found.api !== undefined && found.web !== undefined) settle();
  });
  child.stdout.pipe(process.stdout);
  child.stderr.pipe(process.stderr);
  // 它先退出了：不再等地址。
  void exited.then(() => settle());
  let timer: NodeJS.Timeout | undefined;
  void Promise.race([
    ready,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ADDRESS_TIMEOUT_MS);
    }),
  ]).then(() => clearTimeout(timer));
  return { found, ready };
}

export async function startTrial(root: string): Promise<number> {
  ensureDependencies(root);
  const dataDir = resolveDataDir(process.env, root);
  await mkdir(dataDir, { recursive: true });
  let current = await loadRecord(dataDir);
  if (current === undefined) return 1;

  const home = homedir();
  const choice = chooseMode({
    keyExists: await fileExists(deployKeyInHome(home)),
    homeDir: home,
    env: process.env,
    dataDir,
  });
  console.log(`\n  ${choice.note}`);
  if (choice.mode === "demo")
    console.log("  演示模式在这台电脑上要建得了符号链接才发得成（Windows 要打开「开发者模式」）。");
  if (process.env.ASSISTANTS === undefined)
    console.log("  助手：内置的演示助手，只会把你的话原样回一遍；换成真的助手见试用指引。");
  await printLocalNotes(localNotesInHome(home));

  // 首次启动的自动准备：建第一个管理员。这时服务还没起，库是空的，正好能建（服务在跑时不能建号）。
  let password: string | undefined;
  if (isFirstRun(current)) {
    if (await embeddedDbInUse(dataDir)) {
      console.error(
        `库正被别的进程打开（${join(dataDir, "pgdata", "postmaster.pid")} 还在）。先双击 stop.bat；` +
          "服务确实没在跑的话，这是上次没有正常退出的残留，删掉这个文件再试。",
      );
      return 1;
    }
    password = randomPassword();
    const created = await createAdmin(root, dataDir, password, ADMIN_USERNAME);
    if (!created.ok && !created.taken) {
      console.error(`\n  建管理员没成：${created.reason}`);
      return 1;
    }
    current = {
      ...current,
      admin: { username: ADMIN_USERNAME, createdAt: new Date().toISOString() },
    };
    await writeRecord(dataDir, current);
    if (created.ok) console.log(`\n  ${firstRunSentence(password, ADMIN_USERNAME)}\n`);
    else {
      console.log(
        `\n  ${ADMIN_USERNAME} 这个账号已经在了（记录文件是后来补上的）：口令没法重设。忘了口令，先停服务，再运行 start.bat --reset-password。\n`,
      );
      password = undefined;
    }
  } else {
    console.log(
      `  管理员 ${current.admin?.username ?? ADMIN_USERNAME} 早在 ${(current.admin?.createdAt ?? "").slice(0, 10)} 建好了，口令不再显示。` +
        "忘了口令：先双击 stop.bat，再运行 start.bat --reset-password。",
    );
    if (current.seed !== undefined && !current.seed.ok)
      console.log(`  上一次灌演示数据有一步没成（${current.seed.failed.join("、")}）。`);
  }

  const env = launchEnv(process.env, choice, {
    dataDir,
    assistants: defaultAssistants(
      process.execPath,
      join(root, "modules", "sessions", "testing", "fake-assistant.ts"),
    ),
  });
  if (choice.mode === "demo") await ensureDemoKey(demoKeyFile(dataDir));

  console.log("\n  正在起服务……\n");
  const dev = spawn(process.execPath, [join(root, "tools", "dev.ts")], {
    cwd: root,
    env,
    stdio: ["inherit", "pipe", "pipe"],
  });
  if (dev.stdout === null || dev.stderr === null) throw new Error("起不了 dev.ts：拿不到它的输出");
  const exited = new Promise<number | null>((resolve) => dev.on("close", (code) => resolve(code)));
  const { found, ready } = watchOutput(dev, exited);
  // Ctrl+C 在同一个控制台里两个进程都收得到，dev.ts 自己会收掉它的两个；这里记一笔，好把退出码当成正常停。
  // Windows 上不转发：转发 SIGINT 就是直接结束 dev.ts，它的两个进程会变成没人管的。
  // 类 Unix 上只发给本进程的信号（kill <进程号>）到不了 dev.ts，转发一下；它自己从终端收到过也不怕再来一个。
  let interrupted = false;
  const onSignal = (signal: NodeJS.Signals): void => {
    interrupted = true;
    if (process.platform !== "win32") dev.kill(signal);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  await ready;
  if (found.api === undefined || found.web === undefined) {
    if (dev.exitCode === null)
      console.error(
        `\n  等了 ${Math.round(ADDRESS_TIMEOUT_MS / 1000)} 秒，tools/dev.ts 还没打出地址。服务在跑，按 Ctrl+C 停掉再来一次。`,
      );
    const code = await exited;
    console.error(`\n  服务没能起来（退出码 ${String(code)}）。原因在上面的日志里。`);
    return 1;
  }
  const apiUrl = new URL(found.api);
  const webUrl = new URL(found.web);
  try {
    await waitUntil(`页面 ${webUrl.href} 才回 200`, () => respondsOk(webUrl.href), 60_000);
  } catch (err) {
    console.error(
      `  ${err instanceof Error ? err.message : String(err)}。服务在跑，浏览器里可能还打不开。`,
    );
  }

  // 记下这一轮的现场：端口、两个进程号、启动器的进程号、启动时刻。停止器靠它。
  const [apiPid = 0] = await pidsOnPort(Number(apiUrl.port));
  const [webPid = 0] = await pidsOnPort(Number(webUrl.port));
  current = {
    ...current,
    running: {
      apiPort: Number(apiUrl.port),
      webPort: Number(webUrl.port),
      apiPid,
      webPid,
      launcherPid: dev.pid ?? 0,
      startedAt: new Date().toISOString(),
    },
  };
  await writeRecord(dataDir, current);
  process.stdout.write(
    banner(webUrl.href, [
      `账号 ${ADMIN_USERNAME}${password !== undefined ? "（口令见上面那一行「第一次用」）" : ""}`,
      "",
      "关掉这个窗口，或者按 Ctrl+C，服务一起停。",
    ]),
  );

  // 演示数据只在首次启动灌一次，服务起来之后经接口做。灌不成不挡启动。
  if (!seedDone(current)) {
    console.log("  正在灌演示数据（两个用户组、一个演示工程）……");
    const seeded =
      password === undefined
        ? {
            ok: false,
            project: undefined,
            steps: [{ name: "用 admin 登录", ok: false, detail: "口令未知，没法登录" }],
          }
        : await seedDemo({
            apiOrigin: apiUrl.origin,
            username: ADMIN_USERNAME,
            password,
            projectsRoot: resolveProjectsRoot(process.env, dataDir, root),
          });
    password = undefined;
    for (const step of seeded.steps)
      console.log(
        step.ok ? `    · ${step.name}：${step.detail}` : `    × ${step.name} 没成：${step.detail}`,
      );
    if (!seeded.ok)
      console.log("  演示数据有一步没成（上面打 × 的）。不影响别的：这些在页面上都能手工做。");
    current = {
      ...current,
      seed: {
        at: new Date().toISOString(),
        ok: seeded.ok,
        failed: seeded.steps.filter((step) => !step.ok).map((step) => step.name),
      },
    };
    await writeRecord(dataDir, current);
  }
  openBrowser(webUrl.href);

  const code = await exited;
  const latest = await readRecord(dataDir);
  // 被停止器停的：记录里有它留下的记号（2026-11-30 实弹加）。没有记号又不是 Ctrl+C，就是自己倒的，退出码照实报。
  const stoppedByStopper = latest.ok && latest.value.running?.stopRequested === true;
  if (latest.ok) await writeRecord(dataDir, markStopped(latest.value, new Date().toISOString()));
  console.log(
    stoppedByStopper
      ? "\n  服务已经停了（是 stop.bat 停的）。再要用，双击 start.bat。\n"
      : interrupted || code === 0
        ? "\n  服务已经停了。再要用，双击 start.bat。\n"
        : `\n  服务停了（退出码 ${String(code)}）。再要用，双击 start.bat。\n`,
  );
  return stoppedByStopper || interrupted || code === 0 ? 0 : 1;
}
