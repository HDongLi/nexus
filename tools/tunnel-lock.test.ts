// 隧道单实例锁的测试（T-0080，2026-12-03）。用 Node 自带的测试器，同 serve.test.ts：
//   node --test "tools/tunnel-lock.test.ts"
// 盖住：互斥（第二个拿不到）、放手后拿得到、不同的目录各锁各的、持有者被强杀后锁自动消失（Windows 的命名管道
// 随进程消失；POSIX 上留下的套接字文件认得出是残件、删得掉）、探测。拿锁、放手、强杀都起真进程。
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { acquireTunnelLock, probeLock, tunnelLockName, tunnelRunning } from "./tunnel-lock.ts";

const LOCK_MODULE = pathToFileURL(join(import.meta.dirname, "tunnel-lock.ts")).href;

async function waitFor(what: string, check: () => Promise<boolean>, ms = 10_000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`${what}：等了 ${String(ms)} 毫秒没等到`);
}

/** 起一个真进程把锁拿着不放，等它说「拿到了」。 */
async function holder(home: string): Promise<ChildProcess> {
  const code = [
    `import { acquireTunnelLock } from ${JSON.stringify(LOCK_MODULE)};`,
    "const lock = await acquireTunnelLock(process.argv[1]);",
    "if (!lock) process.exit(9);",
    'console.log("held");',
    "setInterval(() => {}, 1000);",
  ].join("\n");
  const child = spawn(process.execPath, ["--input-type=module", "-e", code, "--", home], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise<void>((resolve, reject) => {
    child.stdout!.once("data", (chunk: Buffer) =>
      chunk.toString("utf8").includes("held") ? resolve() : reject(new Error("没拿到")),
    );
    child.once("exit", (code) => reject(new Error(`持有者退出了：${String(code)}`)));
  });
  return child;
}

test("锁的名字：Windows 是命名管道、别的系统是临时目录里的套接字，同一个目录写法不同也是同一把", () => {
  const name = tunnelLockName(join(tmpdir(), "nexus2-lock-a"));
  if (process.platform === "win32") {
    assert.match(name, /^\\\\\.\\pipe\\nexus2-tunnel-[0-9a-f]{12}$/u);
    assert.equal(name, tunnelLockName(join(tmpdir(), "NEXUS2-LOCK-A")));
  } else {
    assert.match(name, /nexus2-tunnel-[0-9a-f]{12}\.sock$/u);
    assert.equal(name, tunnelLockName(`${join(tmpdir(), "nexus2-lock-a")}/`));
  }
  assert.notEqual(name, tunnelLockName(join(tmpdir(), "nexus2-lock-b")));
});

test("互斥：第一个拿着时第二个拿不到、探得到；放手后探不到、拿得到", async () => {
  const home = await mkdtemp(join(tmpdir(), "nexus2-lock-"));
  try {
    const first = await acquireTunnelLock(home);
    assert.ok(first);
    assert.equal(await tunnelRunning(home), true);
    assert.equal(await probeLock(first.name), true);
    assert.equal(await acquireTunnelLock(home), undefined);
    assert.equal(await acquireTunnelLock(home), undefined);
    await first.release();
    assert.equal(await tunnelRunning(home), false);
    const again = await acquireTunnelLock(home);
    assert.ok(again);
    await again.release();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("不同的目录各锁各的", async () => {
  const a = await mkdtemp(join(tmpdir(), "nexus2-lock-"));
  const b = await mkdtemp(join(tmpdir(), "nexus2-lock-"));
  try {
    const lockA = await acquireTunnelLock(a);
    const lockB = await acquireTunnelLock(b);
    assert.ok(lockA && lockB);
    assert.equal(await tunnelRunning(a), true);
    assert.equal(await tunnelRunning(b), true);
    await lockA.release();
    assert.equal(await tunnelRunning(a), false);
    assert.equal(await tunnelRunning(b), true);
    await lockB.release();
  } finally {
    await rm(a, { recursive: true, force: true });
    await rm(b, { recursive: true, force: true });
  }
});

test("持有者被强杀：锁自动消失，下一个拿得到（不靠谁去清残件）", async () => {
  const home = await mkdtemp(join(tmpdir(), "nexus2-lock-"));
  let child: ChildProcess | undefined;
  try {
    child = await holder(home);
    assert.equal(await tunnelRunning(home), true);
    assert.equal(await acquireTunnelLock(home), undefined);
    // 硬杀（不给它收尾的机会）：Windows 上按进程树结束，POSIX 上 SIGKILL。
    if (process.platform === "win32") {
      const { killTree } = await import("./trial-procs.ts");
      await killTree(child.pid ?? 0);
    } else {
      child.kill("SIGKILL");
    }
    await waitFor("持有者死后锁消失", async () => !(await tunnelRunning(home)), 8_000);
    const next = await acquireTunnelLock(home);
    assert.ok(next, "持有者死了之后应当拿得到");
    await next.release();
  } finally {
    if (child?.pid !== undefined) child.kill();
    await rm(home, { recursive: true, force: true });
  }
});
