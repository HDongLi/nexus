// 真起 tunnel.ts 的测试（T-0076，2026-12-02）：几条常驻互不影响、叫停一起收、退出后不留子进程。
// 用 Node 自带的测试器，同 trial.test.ts：
//   node --test "tools/tunnel-run.test.ts"
// 拼命令和校验的纯函数测试在 tunnel.test.ts；这里起真进程。从 tunnel.test.ts 拆出来（2026-12-02）：两个加起来过 400 行。
//
// 怎么在没有 ssh 的机器上起「几条 ssh」：tunnel.ts 起进程只走 child_process.spawn("ssh", …)，所以用 --import
// 给子进程预加载一个补丁，把 spawn("ssh") 改成起一个 node（有真的进程号、真的会退出、真的能被按进程树结束），
// 按参数里的 -R / -L 决定它怎么活。每条假 ssh 往 starts 文件追加一行「哪一条 第几次 进程号」，退出后拿进程号核对「一个都不剩」。
// 「叫停」那一条只在类 Unix 上跑：Windows 上 Node 给子进程发信号等于直接结束它，子进程里的处理器收不到，
// 「叫停 → ssh 自己退 → 不留子进程」这条链在 Windows 上要走同一个控制台的 Ctrl+C，那只能在真机上验
// （README「放到服务器上」第 7 步，2026-12-02 真机上过了）。本机是 Windows、持续集成是 Linux：那条在后者上钉死，
// 起停之外的逻辑（补丁、互不影响、日志）在两条平台上都跑，不留给持续集成第一次发现。
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { startSupervisor } from "./server-supervisor.ts";
import { isAlive, killTree, sleep } from "./trial-procs.ts";

const minimal = {
  port: 4260,
  publicOrigin: "https://nexus.example.com",
  dataDir: "data",
  projectsRoot: "projects",
  logDir: "logs",
};

function tunnelOf(extra: Record<string, unknown> = {}) {
  return {
    user: "edge",
    host: "gate.example.com",
    port: 22,
    remotePort: 18210,
    keyFile: "tunnel/id_ed25519",
    knownHostsFile: "tunnel/known_hosts",
    ...extra,
  };
}

const TUNNEL_SCRIPT = join(import.meta.dirname, "tunnel.ts");

/** 假 ssh 的脚本：-R 那条一直活着；-L 那条第一次起来就退（退避 5 秒后由常驻那一层拉回来，之后一直活着）。 */
const FAKE_SSH = `
const fs = require("node:fs");
// node -e 模式下 argv 里没有脚本路径，ssh 的参数从下标 1 起。
const args = process.argv.slice(1);
const dir = process.env.FAKE_SSH_DIR;
const which = args.includes("-R") ? "reverse" : "forward-" + args[args.indexOf("-L") + 1].split(":")[1];
const counter = dir + "/" + which;
const attempt = (fs.existsSync(counter) ? Number(fs.readFileSync(counter, "utf8")) : 0) + 1;
fs.writeFileSync(counter, String(attempt));
// 标签和进程号一次追加写成一行（2026-12-03）。原来分两个文件各追加一行、测试按行号配对：三条假 ssh 几乎同时起，
// 两个文件的行序会错位，「反向隧道」于是对上一条第一次起来就该退出的转发的进程号——持续集成 #102 实弹
// （文档提交红在这一条：「reverse 1 该活着」）。一次 O_APPEND 写一小行不会被打断，行内自带进程号就没有配对这回事。
fs.appendFileSync(dir + "/starts", which + " " + attempt + " " + String(process.pid) + "\\n");
if (which !== "reverse" && attempt <= 1) process.exit(255);
setInterval(() => {}, 1000);
`;

/**
 * 补丁：spawn("ssh") → spawn(node, [-e, 假 ssh 的脚本, --, …原参数])。别的 spawn 原样放行。
 * 中间那个 "--" 不能省：ssh 的参数（-N、-o、-i、-L）都以 - 开头，不隔开的话 node 把它们当成自己的选项
 * （「bad option: -N」，2026-12-02 实弹：假 ssh 一启动就退，看着像 ssh 起不来）。
 */
const SPAWN_PATCH = `
const cp = require("node:child_process");
const real = cp.spawn;
cp.spawn = function (command, args, options) {
  if (command !== "ssh") return real.apply(this, arguments);
  return real.call(this, process.execPath, ["-e", process.env.FAKE_SSH_CODE, "--", ...args], {
    ...options,
    env: { ...process.env, FAKE_SSH_DIR: process.env.FAKE_SSH_DIR },
  });
};
`;

async function waitFor(
  what: string,
  check: () => Promise<boolean>,
  ms = 15_000,
  evidence: () => string = () => "",
): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  // 等不到时把守护进程说过的话一并报出来：没起来的话原因就在这里，不用再去复现一遍。
  assert.fail(`${what}：等了 ${String(ms)} 毫秒没等到\n${evidence()}`);
}

/** starts 文件里的一行：哪一条（反向隧道或某条转发）、第几次、进程号。 */
interface Started {
  label: string;
  pid: number;
}

/** 读 starts 文件；文件还没生成就当空。 */
async function readStarts(dir: string): Promise<Started[]> {
  const text = await readFile(join(dir, "starts"), "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [which, attempt, pid] = line.split(" ");
      return { label: `${which ?? ""} ${attempt ?? ""}`, pid: Number(pid ?? 0) };
    });
}

/** 起一个带假 ssh 的 tunnel.ts，等两条转发各断一次、退避 5 秒后被拉回来。回守护进程和它 home 的目录。 */
async function startTunnelWithFakeSsh(): Promise<{
  dir: string;
  daemon: ChildProcess;
  logFile: string;
}> {
  const dir = await mkdtemp(join(tmpdir(), "nexus2-tunnel-"));
  await writeFile(
    join(dir, "server.json"),
    JSON.stringify({
      ...minimal,
      tunnel: tunnelOf({
        forwards: [
          { listenPort: 12022, targetHost: "inner.lan", targetPort: 22 },
          { listenPort: 13080, targetHost: "10.0.0.5", targetPort: 8080 },
        ],
      }),
    }),
    "utf8",
  );
  const patch = join(dir, "patch.cjs");
  await writeFile(patch, SPAWN_PATCH, "utf8");
  // --import 在 Windows 上只认 file:// 地址，不认「C:\…」这种绝对路径（ERR_UNSUPPORTED_ESM_URL_SCHEME）；
  // Linux 上两种都认。两边的路径都转成地址，本机和持续集成跑的是同一条。
  const daemon = spawn(
    process.execPath,
    ["--import", pathToFileURL(patch).href, TUNNEL_SCRIPT, "--home", dir],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, FAKE_SSH_DIR: dir, FAKE_SSH_CODE: FAKE_SSH },
    },
  );
  // 守护进程说的话收着：没起来时（补丁写错、--import 不认）超时的报错里带着原因。
  let heard = "";
  daemon.stderr?.on("data", (chunk: Buffer) => (heard += chunk.toString("utf8")));
  const logFile = join(dir, "logs", "tunnel.log");
  // 真的退避：第一次断了等 5 秒才重拉，所以这一条至少要 5 秒（本机测 6 秒出头）。
  try {
    await waitFor(
      "两条转发各断一次、被拉回来第二次",
      async () => {
        const started = await readStarts(dir);
        return (
          started.some((one) => one.label === "forward-12022 2") &&
          started.some((one) => one.label === "forward-13080 2")
        );
      },
      20_000,
      () => `守护进程说：\n${heard}`,
    );
  } catch (err) {
    // 等不到就把起了一半的连树收掉，别把守护进程和假 ssh 留给下一轮。
    await killTree(daemon.pid ?? 0);
    await rm(dir, { recursive: true, force: true });
    throw err;
  }
  return { dir, daemon, logFile };
}

/** 到此为止日志该有的样子：两条转发各断了一次（退出行带端口号），反向隧道只连过一次。 */
async function assertIndependence(dir: string, logFile: string): Promise<void> {
  const log = await readFile(logFile, "utf8");
  assert.match(log, /隧道启动：/u);
  assert.match(log, /转发 12022：本机 127\.0\.0\.1:12022 → 经边缘到 inner\.lan:22/u);
  assert.match(log, /转发 13080：本机 127\.0\.0\.1:13080 → 经边缘到 10\.0\.0\.5:8080/u);
  assert.equal((log.match(/转发 12022：ssh 退出：退出码 255/gu) ?? []).length, 1);
  assert.equal((log.match(/转发 13080：ssh 退出：退出码 255/gu) ?? []).length, 1);
  // 不带「转发」前缀的分隔线是反向隧道的：邻居各断了一回，它一次都没被重拉。
  const reverseStarts = log.match(/^\S+ ===== 第 \d+ 次连 ssh =====$/gmu) ?? [];
  assert.equal(reverseStarts.length, 1, `反向隧道被连了 ${String(reverseStarts.length)} 次`);
  assert.deepEqual((await readStarts(dir)).map((one) => one.label).sort(), [
    "forward-12022 1",
    "forward-12022 2",
    "forward-13080 1",
    "forward-13080 2",
    "reverse 1",
  ]);
}

test("真起 tunnel.ts：一条转发断了只重拉它自己，反向隧道和另一条不受影响；日志每行标出是哪一条", async () => {
  const { dir, daemon, logFile } = await startTunnelWithFakeSsh();
  try {
    await assertIndependence(dir, logFile);
    // 三条常驻此刻各有一个活的 ssh：反向隧道（第 1 次起来的那个）和两条转发（第 2 次起来的那一个）。
    // 只查这三个，不反过来断言「第一次起来的那两个已经不在」：它们退出这件事日志里已经有「ssh 退出：退出码 255」；
    // 而 Windows 上进程号会被很快回收再分给别的进程，整批测试并行跑时机器在不停地起进程，
    // 拿一个五秒前退出的进程号去查，可能查到一个刚拿到同一个号的新进程（2026-12-02 实弹：单跑三次绿、整批跑红一回，多出活的 1 个）。
    const started = await readStarts(dir);
    assert.equal(started.length, 5);
    // 两条转发谁先起不保证（两个常驻几乎同时开始），所以只认「每条标签都在」、按标签找进程号，不钉顺序。
    assert.deepEqual(started.map((one) => one.label).sort(), [
      "forward-12022 1",
      "forward-12022 2",
      "forward-13080 1",
      "forward-13080 2",
      "reverse 1",
    ]);
    const living = ["reverse 1", "forward-12022 2", "forward-13080 2"];
    for (const label of living) {
      const pid = started.find((one) => one.label === label)?.pid ?? 0;
      assert.equal(await isAlive(pid), true, `${label}（进程 ${String(pid)}）该活着`);
    }
  } finally {
    await killTree(daemon.pid ?? 0);
    await rm(dir, { recursive: true, force: true });
  }
});

test(
  "真起 tunnel.ts：收到停止信号，反向隧道和所有转发一起停，退出码 0，一个子进程都不留",
  { skip: process.platform === "win32" ? "Windows 上子进程收不到信号，这条链在真机上验" : false },
  async () => {
    const { dir, daemon, logFile } = await startTunnelWithFakeSsh();
    try {
      await assertIndependence(dir, logFile);
      const pids = (await readStarts(dir)).map((one) => one.pid);
      const closed = new Promise<number | null>((resolve) =>
        daemon.once("close", (code) => resolve(code)),
      );
      daemon.kill("SIGTERM");
      assert.equal(await closed, 0);
      for (const pid of pids) assert.equal(await isAlive(pid), false, `进程 ${String(pid)} 还活着`);
      const after = await readFile(logFile, "utf8");
      assert.match(after, /收到 SIGTERM，正在断隧道/u);
      assert.match(after, /隧道已断，tunnel 退出/u);
    } finally {
      await killTree(daemon.pid ?? 0);
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test("真起 tunnel.ts：--print 打三行，什么都不连", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nexus2-tunnel-print-"));
  try {
    await writeFile(
      join(dir, "server.json"),
      JSON.stringify({
        ...minimal,
        tunnel: tunnelOf({
          forwards: [
            { listenPort: 12022, targetHost: "inner.lan", targetPort: 22 },
            { listenPort: 13080, targetHost: "10.0.0.5", targetPort: 8080 },
          ],
        }),
      }),
      "utf8",
    );
    const ran = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
      const child = spawn(process.execPath, [TUNNEL_SCRIPT, "--home", dir, "--print"], {
        stdio: ["ignore", "pipe", "inherit"],
      });
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
      child.on("close", (code) => resolve({ code, stdout }));
    });
    assert.equal(ran.code, 0);
    const lines = ran.stdout.trimEnd().split("\n");
    assert.equal(lines.length, 3);
    assert.match(lines[0] ?? "", / -R 127\.0\.0\.1:18210:127\.0\.0\.1:4260 /u);
    assert.match(lines[1] ?? "", / -L 127\.0\.0\.1:12022:inner\.lan:22 /u);
    assert.match(lines[2] ?? "", / -L 127\.0\.0\.1:13080:10\.0\.0\.5:8080 /u);
    // 什么都不连：没有 tunnel.log 落盘。
    await assert.rejects(readFile(join(dir, "logs", "tunnel.log")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- 常驻各管各的（复用 startSupervisor 的前提）----

test("常驻各管各的：两条隧道各一个实例，一条反复断、另一条不受影响，叫停时一起收", async () => {
  // 反向隧道和每条转发各自一个常驻实例（同一个 ssh -N 那种进程）。这里起两条真进程：
  // 「转发」那条秒退、按退避重拉；「反向隧道」那条一直活着，中间一次都没被重拉。
  let reverse: ChildProcess | undefined;
  let reverseStarts = 0;
  let forwardStarts = 0;
  const waits: number[] = [];
  const flapping = startSupervisor({
    start: () => {
      forwardStarts += 1;
      return spawn(process.execPath, ["-e", "process.exit(255)"], { stdio: "ignore" });
    },
    retryWait: async (ms) => {
      waits.push(ms);
      // 断了三次之后一起叫停：反向隧道那一条要被连着收掉。
      if (waits.length >= 3) {
        flapping.stop();
        steady.stop();
      }
    },
  });
  const steady = startSupervisor({
    start: () => {
      reverseStarts += 1;
      reverse = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
      });
      return reverse;
    },
    // Windows 上子进程收不到信号：等 200 毫秒没退，按进程树结束。
    stopGraceMs: 200,
    retryWait: async () => undefined,
  });
  while (reverse === undefined) await sleep(20);
  const pid = reverse.pid ?? 0;
  assert.ok(pid > 0);
  await Promise.all([flapping.done, steady.done]);
  // 断的那条起了三次（第一次加两次重拉；第三次退出后的等待里被叫停，不再有第四次），退避 5、10、20 秒照它自己的账算；
  // 活的那条从头到尾就是同一个进程，没因为邻居断了被重拉。
  assert.equal(forwardStarts, 3);
  assert.deepEqual(waits, [5000, 10000, 20000]);
  assert.equal(reverseStarts, 1);
  assert.equal(await isAlive(pid), false);
});

test("单实例（T-0080）：同一个目录再起一个 tunnel.ts，它立刻以退出码 3 退出——不连 ssh、不往 tunnel.log 里写", async () => {
  const { dir, daemon, logFile } = await startTunnelWithFakeSsh();
  try {
    const logBefore = await readFile(logFile, "utf8");
    const startsBefore = await readFile(join(dir, "starts"), "utf8");
    const patch = join(dir, "patch.cjs");
    const second = spawn(
      process.execPath,
      ["--import", pathToFileURL(patch).href, TUNNEL_SCRIPT, "--home", dir],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, FAKE_SSH_DIR: dir, FAKE_SSH_CODE: FAKE_SSH },
      },
    );
    let heard = "";
    second.stderr?.on("data", (chunk: Buffer) => (heard += chunk.toString("utf8")));
    const timer = setTimeout(() => second.kill(), 15_000);
    const code = await new Promise<number | null>((resolve) => second.once("exit", resolve));
    clearTimeout(timer);
    assert.equal(code, 3, `第二个实例说：\n${heard}`);
    assert.match(heard, /隧道已经在跑/u);
    assert.equal(await readFile(logFile, "utf8"), logBefore, "没拿到锁的不该往 tunnel.log 里写");
    assert.equal(await readFile(join(dir, "starts"), "utf8"), startsBefore, "没拿到锁的不该连 ssh");
  } finally {
    await killTree(daemon.pid ?? 0);
    await rm(dir, { recursive: true, force: true });
  }
});
