import {
  buildSshArgs,
  createSshExecutor,
  DEFAULT_MAX_BUFFER,
  ExecutorError,
  type SshExecutorOptions,
} from "@nexus/servers";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eventuallyDead } from "./testing/projects.ts";

/**
 * 真实执行器（设计 06a「验证」的最后一行）：不需要装着 ssh——可执行文件换成 node
 * （git 执行器验「一直挂起」的同款办法）。每个用例起真进程，显式给超时；应用的 warn、error 摊进断言。
 */

const TARGET = { user: "deploy", host: "ok.example", port: 2222 };
const KEY_OPTIONS = { keyFile: "/keys/deploy", knownHostsFile: "/data/ssh/known_hosts" } as const;

/**
 * 顶替 ssh 的那段脚本：`node -e <脚本> -- <ssh 的参数>`，node 把 -- 之后的参数原样给 process.argv。
 * 按 -- 之后的主机名演 ssh 的几种结局（标准错误是 OpenSSH 的英文固定串）；
 * 主机名以 argv. 开头时把自己的参数原样写成一行 JSON，给「起出来的命令行逐个参数对」用。
 */
const SCRIPT = `
const args = process.argv.slice(1);
const host = args[args.indexOf("--") + 1];
const say = (code, text) => { process.stderr.write(text); process.exit(code); };
if (host.startsWith("argv.")) { process.stdout.write(JSON.stringify(args)); process.exit(0); }
if (host.startsWith("nohost.")) say(255, "ssh: Could not resolve hostname " + host + ": Name or service not known\\n");
if (host.startsWith("badkey.")) say(255, "deploy@" + host + ": Permission denied (publickey).\\n");
if (host.startsWith("down.")) say(255, "ssh: connect to host " + host + " port 2222: Connection refused\\n");
if (host.startsWith("changed.")) say(255, "Host key verification failed.\\n");
if (host.startsWith("fail.")) say(1, "bash: true: command not found\\n");
process.stdout.write("ok\\n");
`;
const HANG = "setTimeout(() => {}, 60000)";

let dir: string;

beforeAll(async () => {
  // 造一个真的钥匙文件，内容不是钥匙：真实实现只把它的位置交给子进程，不读它。这个文件不碰库。
  dir = await mkdtemp(join(tmpdir(), "nexus-servers-executor-"));
  await writeFile(join(dir, "deploy-key"), "not-a-key\n", "utf8");
}, 30_000);

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const reason = (err: unknown): string => (err instanceof ExecutorError ? err.message : String(err));

describe("起出来的命令行（设计 06a 的参数表）", () => {
  it("逐个参数对：-F none 排第一，-i 钥匙文件，IdentitiesOnly、BatchMode、accept-new、专用 known_hosts，-p、-l，-- 之后才是主机名和加引号的命令", async () => {
    const executor = keyed();
    const output = await executor.run(
      { ...TARGET, host: "argv.example" },
      ["echo", "a b", "it's", "$HOME"],
      { timeoutMs: 15_000 },
    );
    // node -e 下 process.argv 就是 -- 之后的参数：这里拿到的是 ssh 会收到的全部参数。
    const args = JSON.parse(output.stdout) as string[];
    expect(args).toEqual([
      "-F",
      "none",
      "-i",
      join(dir, "deploy-key"),
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=accept-new",
      "-o",
      `UserKnownHostsFile="${KEY_OPTIONS.knownHostsFile}"`,
      "-p",
      "2222",
      "-l",
      "deploy",
      "--",
      "argv.example",
      "echo 'a b' 'it'\"'\"'s' '$HOME'",
    ]);
    expect(args[args.indexOf("--") + 1]).toBe("argv.example");
  }, 30_000);

  it("buildSshArgs 是纯函数：参数表同上一条；UserKnownHostsFile 的值用双引号括起来，带空格的数据目录算一个文件（审查 D-06）", () => {
    // ssh 的这一项按空白分隔、可以给多个文件：不括引号，带空格的路径会被当成两个文件（2026-11-30）。
    expect(buildSshArgs(KEY_OPTIONS, TARGET, ["true"])).toEqual([
      "-F",
      "none",
      "-i",
      "/keys/deploy",
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=accept-new",
      "-o",
      'UserKnownHostsFile="/data/ssh/known_hosts"',
      "-p",
      "2222",
      "-l",
      "deploy",
      "--",
      "ok.example",
      "true",
    ]);
    // 带空格的数据目录：整个路径在一对双引号里，是 -o 后面的一个参数。
    const spaced = buildSshArgs(
      { keyFile: "/keys/deploy", knownHostsFile: "/data dir/ssh/known_hosts" },
      TARGET,
      ["true"],
    );
    expect(spaced.filter((arg) => arg.includes("UserKnownHostsFile"))).toEqual([
      'UserKnownHostsFile="/data dir/ssh/known_hosts"',
    ]);
  });
});

/**
 * 带真钥匙文件位置、顶替 ssh 的执行器：可执行文件换成 node，跑 script 这段来演 ssh。
 * 钥匙文件在 beforeAll 里造，所以用时才建，不在收集用例时建。
 */
const keyed = (
  script: string = SCRIPT,
  onTimeout?: SshExecutorOptions["onTimeout"],
  maxBuffer?: number,
): ReturnType<typeof createSshExecutor> =>
  createSshExecutor({
    ...KEY_OPTIONS,
    keyFile: join(dir, "deploy-key"),
    executable: process.execPath,
    preArgs: ["-e", script, "--"],
    ...(onTimeout === undefined ? {} : { onTimeout }),
    ...(maxBuffer === undefined ? {} : { maxBuffer }),
  });

describe("按表分类（设计 06a「怎么认出是哪一种不通」）", () => {
  it.each([
    ["ok.example", "ok"],
    ["nohost.example", "host_unknown"],
    ["badkey.example", "auth_rejected"],
    ["down.example", "unreachable"],
    ["changed.example", "host_key_mismatch"],
    ["fail.example", "remote_failed"],
  ] as const)("%s → %s", async (host, kind) => {
    const attempt = keyed().run({ ...TARGET, host }, ["true"], { timeoutMs: 15_000 });
    if (kind === "ok") {
      await expect(attempt).resolves.toMatchObject({ exitCode: 0 });
      return;
    }
    const err = await attempt.catch((error: unknown) => error);
    expect(err, reason(err)).toBeInstanceOf(ExecutorError);
    expect((err as ExecutorError).kind).toBe(kind);
    expect((err as ExecutorError).command).toEqual(["true"]);
    expect([255, 1]).toContain((err as ExecutorError).exitCode);
  });
});

describe("超时、中止、起不来", () => {
  it("一直挂起的命令加 300 毫秒的超时：按超时拒绝，超时回调带着进程号（进程已收）", async () => {
    let pid: number | undefined;
    const executor = keyed(HANG, (info) => {
      pid = info.pid;
    });
    const started = performance.now();
    const err = await executor
      .run(TARGET, ["true"], { timeoutMs: 300 })
      .catch((error: unknown) => error);
    expect(performance.now() - started, "300 毫秒上下就落定").toBeLessThan(10_000);
    expect(err).toBeInstanceOf(ExecutorError);
    expect((err as ExecutorError).kind).toBe("timed_out");
    expect((err as ExecutorError).exitCode).toBeNull();
    expect(pid, "超时回调带着进程号").toBeTypeOf("number");
    await eventuallyDead(pid as number);
  }, 30_000);

  it("中止：被中止时收掉进程、拒绝成 aborted", async () => {
    const executor = keyed(HANG);
    const controller = new AbortController();
    const attempt = executor.run(TARGET, ["true"], {
      timeoutMs: 60_000,
      signal: controller.signal,
    });
    controller.abort();
    const err = await attempt.catch((error: unknown) => error);
    expect(err).toBeInstanceOf(ExecutorError);
    expect((err as ExecutorError).kind).toBe("aborted");
    // 来的时候已经中止的：不起进程，直接拒绝。
    const again = await executor
      .run(TARGET, ["true"], { timeoutMs: 60_000, signal: controller.signal })
      .catch((error: unknown) => error);
    expect((again as ExecutorError).kind).toBe("aborted");
  }, 30_000);

  it("找不到可执行文件：unavailable，错误的话里点名它", async () => {
    const executor = createSshExecutor({
      ...KEY_OPTIONS,
      keyFile: join(dir, "deploy-key"),
      executable: "nexus-no-such-ssh-xyz",
      preArgs: [],
    });
    const err = await executor
      .run(TARGET, ["true"], { timeoutMs: 15_000 })
      .catch((error: unknown) => error);
    expect(err).toBeInstanceOf(ExecutorError);
    expect((err as ExecutorError).kind).toBe("unavailable");
    expect(reason(err)).toContain("nexus-no-such-ssh-xyz");
  }, 30_000);
});

/**
 * 刷输出的脚本（审查 D-02，2026-11-30）：往标准输出写满 size 字节再按主机名收尾——big. 以 0 退出；
 * hang. 不退出，挂到被收（「进程还没退就超限」的那种）。一块一块顺着写回调写，不在内存里攒；
 * 自己的进程号写进 pidTo，给「进程已收」用。
 */
const FLOOD = (size: number, pidTo: string): string => `
const fs = require("node:fs");
const host = process.argv[process.argv.indexOf("--") + 1];
fs.writeFileSync(${JSON.stringify(pidTo)}, String(process.pid));
const chunk = "x".repeat(65536);
const total = ${size};
let written = 0;
function pump() {
  if (written >= total) {
    if (host.startsWith("hang.")) setTimeout(() => {}, 60000);
    else process.exit(0);
    return;
  }
  const n = Math.min(chunk.length, total - written);
  written += n;
  process.stdout.write(chunk.slice(0, n), pump);
}
pump();
`;

describe("输出上限（审查 D-02，2026-11-30）", () => {
  it("缺省 64 MiB；退出码 0、标准输出 2 MiB（Node 缺省的 1 MiB 装不下）：落成 ok，标准输出一个字节不少", async () => {
    expect(DEFAULT_MAX_BUFFER).toBe(64 * 1024 * 1024);
    const size = 2 * 1024 * 1024;
    const pidTo = join(dir, "flood-big.pid");
    const output = await keyed(FLOOD(size, pidTo)).run(
      { ...TARGET, host: "big.example" },
      ["true"],
      { timeoutMs: 15_000 },
    );
    expect(output.exitCode).toBe(0);
    expect(output.stdout.length).toBe(size);
    await eventuallyDead(Number(await readFile(pidTo, "utf8")));
  }, 30_000);

  it("输出超过上限：remote_failed，不是 unavailable、不是 timed_out，话里写明上限，找不到可执行文件那句不说", async () => {
    let timedOut = 0;
    const pidTo = join(dir, "flood-over.pid");
    const err = await keyed(
      FLOOD(256 * 1024, pidTo),
      () => {
        timedOut += 1;
      },
      4096,
    )
      .run({ ...TARGET, host: "big.example" }, ["true"], { timeoutMs: 15_000 })
      .catch((error: unknown) => error);
    expect(err).toBeInstanceOf(ExecutorError);
    expect((err as ExecutorError).kind).toBe("remote_failed");
    expect((err as ExecutorError).exitCode).toBeNull();
    expect(reason(err)).toContain("输出超过上限（4096 字节）");
    expect(reason(err)).not.toContain("找不到可执行文件");
    expect(timedOut).toBe(0);
    await eventuallyDead(Number(await readFile(pidTo, "utf8")));
  }, 30_000);

  it("进程还没退就超限的（刷完输出不退出）：也是 remote_failed，不冒充超时——超时回调不叫，进程已收", async () => {
    let timedOut = 0;
    const pidTo = join(dir, "flood-hang.pid");
    const err = await keyed(
      FLOOD(256 * 1024, pidTo),
      () => {
        timedOut += 1;
      },
      4096,
    )
      .run({ ...TARGET, host: "hang.example" }, ["true"], { timeoutMs: 60_000 })
      .catch((error: unknown) => error);
    expect(err).toBeInstanceOf(ExecutorError);
    expect((err as ExecutorError).kind).toBe("remote_failed");
    expect(timedOut).toBe(0);
    await eventuallyDead(Number(await readFile(pidTo, "utf8")));
  }, 30_000);
});

describe("平台没配部署钥匙", () => {
  it("configured 是假；run 一律拒绝成 unavailable，不起进程", async () => {
    const executor = createSshExecutor({ ...KEY_OPTIONS, keyFile: undefined });
    expect(executor.configured).toBe(false);
    const err = await executor
      .run(TARGET, ["true"], { timeoutMs: 15_000 })
      .catch((error: unknown) => error);
    expect((err as ExecutorError).kind).toBe("unavailable");
    expect(reason(err)).toContain("DEPLOY_KEY_FILE");
  });
});

/**
 * 传文件（设计 06b「执行器往下加的三样」第 1 样，2026-11-30）：同一条 ssh 连接上的 `cat > "$1"`，
 * 文件内容经子进程的标准输入流进去。顶替 ssh 的脚本把收到的标准输入和参数各写进一个文件，回来对。
 */
const UPLOAD_SCRIPT = (bytesTo: string, argsTo: string): string => `
const chunks = [];
process.stdin.on("data", (chunk) => chunks.push(chunk));
process.stdin.on("end", () => {
  require("node:fs").writeFileSync(${JSON.stringify(bytesTo)}, Buffer.concat(chunks));
  require("node:fs").writeFileSync(${JSON.stringify(argsTo)}, JSON.stringify(process.argv.slice(1)));
});
`;
const REMOTE = "/srv/apps/p1/releases/r1.tar.incoming";
const UPLOAD_COMMAND = ["sh", "-c", 'cat > "$1"', "nexus-upload", REMOTE];

describe("传文件", () => {
  it('命令行逐个参数对（选项和 run 一字不差，命令固定是 cat > "$1"）；标准输入里的字节等于文件的内容', async () => {
    // 比管道缓冲大得多：整份读进内存再写不会卡，流着写才经得起这条。
    const payload = Buffer.alloc(300_000);
    for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 31 + 7) % 256;
    const localPath = join(dir, "payload.tar");
    const bytesTo = join(dir, "received.bin");
    const argsTo = join(dir, "received-args.json");
    await writeFile(localPath, payload);
    const executor = keyed(UPLOAD_SCRIPT(bytesTo, argsTo));
    await executor.upload({ ...TARGET, host: "argv.example" }, localPath, REMOTE, {
      timeoutMs: 15_000,
    });
    expect(JSON.parse(await readFile(argsTo, "utf8"))).toEqual([
      ...buildSshArgs(
        { keyFile: join(dir, "deploy-key"), knownHostsFile: KEY_OPTIONS.knownHostsFile },
        { ...TARGET, host: "argv.example" },
        UPLOAD_COMMAND,
      ),
    ]);
    expect(await readFile(bytesTo)).toEqual(payload);
  }, 30_000);

  it("结局沿用 run 的分类表：连不上拒绝成 unreachable，错误里带着那条上传命令", async () => {
    const localPath = join(dir, "payload.tar");
    const err = await keyed()
      .upload({ ...TARGET, host: "down.example" }, localPath, REMOTE, { timeoutMs: 15_000 })
      .catch((error: unknown) => error);
    expect(err).toBeInstanceOf(ExecutorError);
    expect((err as ExecutorError).kind).toBe("unreachable");
    expect((err as ExecutorError).command).toEqual(UPLOAD_COMMAND);
  }, 30_000);

  it("超时：按 timed_out 拒绝，超时回调带着进程号（进程已收）", async () => {
    let pid: number | undefined;
    const executor = keyed(HANG, (info) => {
      pid = info.pid;
    });
    const localPath = join(dir, "payload.tar");
    const err = await executor
      .upload(TARGET, localPath, REMOTE, { timeoutMs: 300 })
      .catch((error: unknown) => error);
    expect((err as ExecutorError).kind).toBe("timed_out");
    expect(pid, "超时回调带着进程号").toBeTypeOf("number");
    await eventuallyDead(pid as number);
  }, 30_000);

  it("读不了要传的文件：拒绝成 unavailable（平台这边的问题），话里点名，不冒充超时", async () => {
    let timedOut = 0;
    const executor = keyed(HANG, () => {
      timedOut += 1;
    });
    const err = await executor
      .upload(TARGET, join(dir, "not-there.tar"), REMOTE, { timeoutMs: 60_000 })
      .catch((error: unknown) => error);
    expect(err).toBeInstanceOf(ExecutorError);
    expect((err as ExecutorError).kind).toBe("unavailable");
    expect(reason(err)).toContain("读不了");
    expect(timedOut).toBe(0);
  }, 30_000);
});
