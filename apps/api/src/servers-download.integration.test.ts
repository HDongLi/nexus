import { createSshExecutor, downloadCommand, ExecutorError } from "@nexus/servers";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eventuallyDead } from "./testing/projects.ts";

/**
 * 真实执行器的 download（设计 09「模块边界」的只增，2026-12-03 T-0089）：同 servers-executor.integration.test.ts 的办法——
 * 可执行文件换成 node，`node -e <脚本> -- <ssh 的参数>`。那个文件贴着 400 行，这一样单开一个文件。
 * 每个用例起真进程，显式给超时。
 */

const TARGET = { user: "deploy", host: "app.example", port: 2222 };

/**
 * 顶替 ssh 的那段脚本：按 -- 之后的主机名演几种结局。
 *   argv. 开头   把自己的参数原样写成一行 JSON（验远端命令行逐个参数）
 *   bytes. 开头  标准输出写一段带零字节的二进制，标准错误写一句警告（只进错误信息，不许进文件）
 *   missing. 开头 演文件不在：cat 的那句英文，退出 1
 *   down. 开头   连不上（ssh 的退出码 255）
 *   hang. 开头   挂住
 */
const SCRIPT = `
const args = process.argv.slice(1);
const host = args[args.indexOf("--") + 1];
const say = (code, text) => { process.stderr.write(text); process.exit(code); };
if (host.startsWith("argv.")) { process.stdout.write(JSON.stringify(args)); process.exit(0); }
if (host.startsWith("bytes.")) {
  process.stderr.write("Warning: something on stderr\\n");
  process.stdout.write(Buffer.from([0, 1, 2, 3, 255, 254, 0, 10, 13, 65, 66]));
  process.exit(0);
}
if (host.startsWith("missing.")) say(1, "cat: /srv/apps/out.zip: No such file or directory\\n");
if (host.startsWith("down.")) say(255, "ssh: connect to host " + host + " port 2222: Connection refused\\n");
if (host.startsWith("hang.")) { setTimeout(() => {}, 60000); }
`;
const HANG = "setTimeout(() => {}, 60000)";

let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "nexus-servers-download-"));
  // 造一个真的钥匙文件，内容不是钥匙：真实实现只把它的位置交给子进程。
  await writeFile(join(dir, "deploy-key"), "not-a-key\\n", "utf8");
}, 30_000);

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** 带钥匙文件位置、顶替 ssh 的执行器。 */
const keyed = (
  script: string = SCRIPT,
  onTimeout?: Parameters<typeof createSshExecutor>[0]["onTimeout"],
) =>
  createSshExecutor({
    keyFile: join(dir, "deploy-key"),
    knownHostsFile: "/data/ssh/known_hosts",
    executable: process.execPath,
    preArgs: ["-e", script, "--"],
    ...(onTimeout === undefined ? {} : { onTimeout }),
  });

describe("取回一个文件", () => {
  it("远端命令行：ssh 的参数照旧，-- 之后是主机名和加引号的 cat 命令；带空格的远端路径加引号后还是一个参数", async () => {
    const executor = keyed();
    const local = join(dir, "argv.bin");
    await executor.download({ ...TARGET, host: "argv.example" }, "/srv/it's a file.bin", local, {
      timeoutMs: 15_000,
    });
    const args = JSON.parse(await readFile(local, "utf8")) as string[];
    expect(args.slice(0, 2)).toEqual(["-F", "none"]);
    expect(args[args.indexOf("--") + 1]).toBe("argv.example");
    expect(args[args.indexOf("--") + 2]).toBe(
      "sh -c 'cat -- \"$1\"' nexus-download '/srv/it'\"'\"'s a file.bin'",
    );
    expect(downloadCommand("/srv/it's a file.bin")[0]).toBe("sh");
  }, 30_000);

  it("标准输出逐字节落进本地文件（零字节也在），标准错误只进错误信息；连不上是 unreachable，文件不在是 remote_failed，都不留半个文件", async () => {
    const executor = keyed();
    const local = join(dir, "out.bin");
    await executor.download({ ...TARGET, host: "bytes.example" }, "/srv/apps/out.zip", local, {
      timeoutMs: 15_000,
    });
    expect(await readFile(local)).toEqual(Buffer.from([0, 1, 2, 3, 255, 254, 0, 10, 13, 65, 66]));

    const down = await executor
      .download({ ...TARGET, host: "down.example" }, "/srv/apps/out.zip", local, {
        timeoutMs: 15_000,
      })
      .catch((err: unknown) => err);
    expect(down).toBeInstanceOf(ExecutorError);
    expect((down as ExecutorError).kind).toBe("unreachable");
    expect((down as ExecutorError).command).toEqual(downloadCommand("/srv/apps/out.zip"));
    await expect(readFile(local)).rejects.toThrow();

    const missing = await executor
      .download({ ...TARGET, host: "missing.example" }, "/srv/apps/out.zip", local, {
        timeoutMs: 15_000,
      })
      .catch((err: unknown) => err);
    expect(missing).toBeInstanceOf(ExecutorError);
    expect((missing as ExecutorError).kind).toBe("remote_failed");
    expect((missing as ExecutorError).stderr).toContain("No such file");
    expect((missing as ExecutorError).exitCode).toBe(1);
    await expect(readFile(local)).rejects.toThrow();
  }, 30_000);

  it("一直挂住加 300 毫秒的超时：按超时拒绝，超时回调带着进程号（进程已收）；来的时候已经中止的不起进程", async () => {
    let pid: number | undefined;
    const executor = keyed(HANG, (info) => {
      pid = info.pid;
    });
    const local = join(dir, "hang.bin");
    const started = performance.now();
    const err = await executor
      .download(TARGET, "/srv/x", local, { timeoutMs: 300 })
      .catch((error: unknown) => error);
    expect(performance.now() - started, "300 毫秒上下就落定").toBeLessThan(10_000);
    expect(err).toBeInstanceOf(ExecutorError);
    expect((err as ExecutorError).kind).toBe("timed_out");
    expect((err as ExecutorError).exitCode).toBeNull();
    expect(pid, "超时回调带着进程号").toBeTypeOf("number");
    await eventuallyDead(pid as number);
    await expect(readFile(local)).rejects.toThrow();

    const hanging = keyed(HANG);
    const controller = new AbortController();
    controller.abort();
    const aborted = await hanging
      .download(TARGET, "/srv/x", local, { timeoutMs: 60_000, signal: controller.signal })
      .catch((error: unknown) => error);
    expect((aborted as ExecutorError).kind).toBe("aborted");
  }, 30_000);
});
