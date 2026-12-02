// 守护进程盯着隧道那一段循环的测试（T-0080，2026-12-03）。用 Node 自带的测试器，同 serve.test.ts：
//   node --test "tools/serve-tunnel.test.ts"
// 起真进程：tunnel.ts 换成一个假脚本（真的去拿同一把锁，拿到了就活着、定时自己退；没拿到以 3 退出）。
// 盖住：锁被别人占着时不拉、同一状态只记一行；锁空出来后一拍之内拉起；脚本自己退了按退避再拉；
// stop 连它一起收、收完锁是空的。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { startTunnelKeeper } from "./serve-tunnel.ts";
import { acquireTunnelLock, tunnelRunning } from "./tunnel-lock.ts";

const LOCK_MODULE = pathToFileURL(join(import.meta.dirname, "tunnel-lock.ts")).href;

/** 假的 tunnel.ts：和真件同一个契约——先拿锁，没拿到以 3 退出；拿到了在 <home>/starts 里记一行，活够 FAKE_TUNNEL_LIFE_MS 就退。 */
const FAKE_TUNNEL = [
  `import { acquireTunnelLock, ALREADY_RUNNING_EXIT } from ${JSON.stringify(LOCK_MODULE)};`,
  'import { appendFileSync } from "node:fs";',
  'const home = process.argv[process.argv.indexOf("--home") + 1];',
  "const lock = await acquireTunnelLock(home);",
  "if (!lock) process.exit(ALREADY_RUNNING_EXIT);",
  'appendFileSync(home + "/starts", "start\\n");',
  'const life = Number(process.env.FAKE_TUNNEL_LIFE_MS ?? "60000");',
  "setTimeout(() => process.exit(0), life);",
  "setInterval(() => {}, 1000);",
].join("\n");

async function waitFor(
  what: string,
  check: () => Promise<boolean>,
  ms: number,
  evidence: () => string,
): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`${what}：等了 ${String(ms)} 毫秒没等到\n${evidence()}`);
}

const starts = async (home: string): Promise<number> =>
  (await readFile(join(home, "starts"), "utf8").catch(() => "")).split("\n").filter(Boolean).length;

async function setup(): Promise<{ home: string; tool: string; said: string[] }> {
  const home = await mkdtemp(join(tmpdir(), "nexus2-keeper-"));
  const tool = join(home, "fake-tunnel.ts");
  await writeFile(tool, FAKE_TUNNEL, "utf8");
  return { home, tool, said: [] };
}

test("锁被别人占着：不拉、同一状态只记一行；锁空出来后一拍之内拉起；stop 连它一起收", async () => {
  const { home, tool, said } = await setup();
  const other = await acquireTunnelLock(home);
  assert.ok(other);
  let keeper: ReturnType<typeof startTunnelKeeper> | undefined;
  try {
    keeper = startTunnelKeeper({
      home,
      tool,
      logFile: join(home, "serve.log"),
      say: (line) => said.push(line),
      probeMs: 300,
    });
    await new Promise((resolve) => setTimeout(resolve, 1300));
    assert.equal(await starts(home), 0, "锁被占着时不该拉");
    assert.equal(said.filter((line) => line.includes("另一个进程在跑")).length, 1, said.join("\n"));
    await other.release();
    await waitFor(
      "锁空出来后拉起",
      async () => (await starts(home)) === 1,
      4_000,
      () => said.join("\n"),
    );
    assert.equal(await tunnelRunning(home), true, "拉起来的那个应当拿着锁");
    await keeper.stop();
    assert.equal(await tunnelRunning(home), false, "stop 之后假脚本连锁一起没了");
    assert.equal(await starts(home), 1, "stop 之后不该再拉");
  } finally {
    await keeper?.stop();
    await other.release().catch(() => undefined);
    await rm(home, { recursive: true, force: true });
  }
});

test("脚本自己退了：按退避再拉（5 秒后），日志说出退出码和几秒后再拉", async () => {
  const { home, tool, said } = await setup();
  process.env.FAKE_TUNNEL_LIFE_MS = "400";
  let keeper: ReturnType<typeof startTunnelKeeper> | undefined;
  try {
    keeper = startTunnelKeeper({
      home,
      tool,
      logFile: join(home, "serve.log"),
      say: (line) => said.push(line),
      probeMs: 200,
    });
    await waitFor(
      "第一次拉起并退出后 5 秒退避再拉",
      async () => (await starts(home)) === 2,
      12_000,
      () => said.join("\n"),
    );
    assert.match(said.join("\n"), /隧道退出：退出码 0，跑了 \d+ 秒，5 秒后再拉/u);
    await keeper.stop();
  } finally {
    delete process.env.FAKE_TUNNEL_LIFE_MS;
    await keeper?.stop();
    await rm(home, { recursive: true, force: true });
  }
});

test("别的进程先拿到了锁（假脚本以 3 退出）：不当失败、同一状态只记一行、不打退避那套", async () => {
  const { home, tool, said } = await setup();
  let keeper: ReturnType<typeof startTunnelKeeper> | undefined;
  let other: Awaited<ReturnType<typeof acquireTunnelLock>> | undefined;
  try {
    // 两拍之间把锁抢走：keeper 第一次探到空、去拉脚本时锁已经在别人手里，脚本以 3 退出。
    keeper = startTunnelKeeper({
      home,
      tool,
      logFile: join(home, "serve.log"),
      say: (line) => said.push(line),
      probeMs: 1000,
    });
    other = await acquireTunnelLock(home);
    await waitFor(
      "记下「被先拿到」",
      async () => said.some((line) => line.includes("先拿到了锁")),
      6_000,
      () => said.join("\n"),
    );
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(said.filter((line) => line.includes("先拿到了锁")).length, 1, said.join("\n"));
    assert.equal(said.filter((line) => line.includes("隧道退出")).length, 0, said.join("\n"));
    await other?.release();
    other = undefined;
    await waitFor(
      "别人放手后拉起",
      async () => (await starts(home)) === 1,
      6_000,
      () => said.join("\n"),
    );
    await keeper.stop();
  } finally {
    await keeper?.stop();
    await other?.release().catch(() => undefined);
    await rm(home, { recursive: true, force: true });
  }
});

test("假脚本自己确实守约：拿不到锁以 3 退出（上面三条的前提）", async () => {
  const { home, tool } = await setup();
  const other = await acquireTunnelLock(home);
  assert.ok(other);
  try {
    const second = spawnSync(process.execPath, [tool, "--home", home], {
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(second.status, 3, second.stderr);
    assert.equal(await starts(home), 0, "没拿到锁的不该记「起来了」");
  } finally {
    await other.release();
    await rm(home, { recursive: true, force: true });
  }
});
