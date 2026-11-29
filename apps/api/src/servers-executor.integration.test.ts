import {
  buildSshArgs,
  createSshExecutor,
  ExecutorError,
  type SshExecutorOptions,
} from "@nexus/servers";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
      `UserKnownHostsFile=${KEY_OPTIONS.knownHostsFile}`,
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

  it("buildSshArgs 是纯函数：和上一条起出来的一致，主机名永远在 -- 之后", () => {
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
      "UserKnownHostsFile=/data/ssh/known_hosts",
      "-p",
      "2222",
      "-l",
      "deploy",
      "--",
      "ok.example",
      "true",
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
): ReturnType<typeof createSshExecutor> =>
  createSshExecutor({
    ...KEY_OPTIONS,
    keyFile: join(dir, "deploy-key"),
    executable: process.execPath,
    preArgs: ["-e", script, "--"],
    ...(onTimeout === undefined ? {} : { onTimeout }),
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
