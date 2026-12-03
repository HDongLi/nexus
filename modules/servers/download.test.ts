import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createFakeExecutor,
  createSshExecutor,
  downloadCommand,
  ExecutorError,
  type Connection,
} from "./index.ts";

/**
 * 执行器的 download（设计 09「模块边界」的只增，2026-12-03 T-0089）：远端命令的拼法是纯函数；
 * 假执行器照真件的契约演；真件不起进程就落定的两种（没配钥匙、来的时候已经中止）。
 */

const TARGET: Connection = { user: "deploy", host: "app.example", port: 22 };
const kindOf = (err: unknown): string => (err instanceof ExecutorError ? err.kind : String(err));

describe("downloadCommand：远端跑的那条命令", () => {
  it("sh -c 'cat -- \"$1\"' nexus-download <远端路径>：路径是 $1，带空格、引号也只是一个参数", () => {
    expect(downloadCommand("/srv/apps/p/data-jobs/j/out.zip")).toEqual([
      "sh",
      "-c",
      'cat -- "$1"',
      "nexus-download",
      "/srv/apps/p/data-jobs/j/out.zip",
    ]);
    expect(downloadCommand("/srv/it's a file.bin")).toEqual([
      "sh",
      "-c",
      'cat -- "$1"',
      "nexus-download",
      "/srv/it's a file.bin",
    ]);
  });
});

describe("假执行器的 download", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "nexus-servers-download-"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("取回：记下主机、远端路径、本地路径、时刻；downloadSource 给了就把那个文件拷过来（字节不变），没给落一个空文件；父目录顺手建出来", async () => {
    const source = join(dir, "source.bin");
    const bytes = Buffer.from([0, 1, 2, 255, 254, 0, 10, 13]);
    await writeFile(source, bytes);
    const at = new Date("2026-12-03T00:00:00.000Z");
    const fake = createFakeExecutor({
      now: () => at,
      downloadSource: (remote) => (remote.endsWith(".bin") ? source : undefined),
    });
    const local = join(dir, "nested", "jobs", "one", "out.bin");
    await fake.executor.download(TARGET, "/srv/out.bin", local, { timeoutMs: 5_000 });
    expect(fake.downloads).toEqual([
      { host: "app.example", remotePath: "/srv/out.bin", localPath: local, at },
    ]);
    expect(await readFile(local)).toEqual(bytes);
    const empty = join(dir, "nested", "jobs", "two", "empty.dat");
    await fake.executor.download(TARGET, "/srv/empty.dat", empty, { timeoutMs: 5_000 });
    expect(await readFile(empty)).toEqual(Buffer.alloc(0));
    // run 的清单里没有它：取文件不算一条命令。
    expect(fake.calls).toEqual([]);
  });

  it("编排连不上、超时、远端命令失败：按同一张分类表拒绝成 ExecutorError，命令是那一条 cat；已经中止的直接 aborted，本地不落文件", async () => {
    const fake = createFakeExecutor({ now: () => new Date() });
    const local = join(dir, "failed.bin");
    fake.script.push({ commandIncludes: "nexus-download", outcome: "unreachable" });
    const unreachable = await fake.executor
      .download(TARGET, "/srv/x", local, { timeoutMs: 5_000 })
      .catch((err: unknown) => err);
    expect(kindOf(unreachable)).toBe("unreachable");
    expect((unreachable as ExecutorError).command).toEqual(downloadCommand("/srv/x"));
    fake.script[0] = { commandIncludes: "nexus-download", outcome: "timeout" };
    expect(
      kindOf(
        await fake.executor
          .download(TARGET, "/srv/x", local, { timeoutMs: 5_000 })
          .catch((err: unknown) => err),
      ),
    ).toBe("timed_out");
    fake.script[0] = {
      commandIncludes: "nexus-download",
      outcome: { kind: "fail", stderr: "cat: /srv/x: No such file or directory" },
    };
    const missing = await fake.executor
      .download(TARGET, "/srv/x", local, { timeoutMs: 5_000 })
      .catch((err: unknown) => err);
    expect(kindOf(missing)).toBe("remote_failed");
    expect((missing as ExecutorError).stderr).toContain("No such file");
    expect(fake.downloads).toHaveLength(3);
    const controller = new AbortController();
    controller.abort();
    const aborted = await fake.executor
      .download(TARGET, "/srv/x", local, { timeoutMs: 5_000, signal: controller.signal })
      .catch((err: unknown) => err);
    expect(kindOf(aborted)).toBe("aborted");
    await expect(readFile(local)).rejects.toThrow();
  });

  it("本地落不了文件（要落的路径被一个文件占着）：unavailable，话里说「写不了要落的文件」，不冒充远端失败", async () => {
    const blocker = join(dir, "blocker");
    await writeFile(blocker, "x");
    const fake = createFakeExecutor({ now: () => new Date() });
    const err = await fake.executor
      .download(TARGET, "/srv/x", join(blocker, "out.bin"), { timeoutMs: 5_000 })
      .catch((error: unknown) => error);
    expect(kindOf(err)).toBe("unavailable");
    expect((err as ExecutorError).message).toContain("写不了要落的文件");
  });
});

describe("真实实现的 download：不起进程就落定的两种", () => {
  it("没配钥匙：unavailable；来的时候已经中止：aborted——可执行文件换成不存在的名字也不该去起它", async () => {
    const base = {
      executable: "nexus-no-such-ssh-xyz",
      preArgs: [],
      knownHostsFile: "/data/ssh/known_hosts",
    } as const;
    const keyless = createSshExecutor(base);
    const err = await keyless
      .download(TARGET, "/srv/x", join(tmpdir(), "nexus-never-written.bin"), { timeoutMs: 5_000 })
      .catch((error: unknown) => error);
    expect(kindOf(err)).toBe("unavailable");
    const keyed = createSshExecutor({ ...base, keyFile: "/keys/deploy" });
    const controller = new AbortController();
    controller.abort();
    const aborted = await keyed
      .download(TARGET, "/srv/x", join(tmpdir(), "nexus-never-written.bin"), {
        timeoutMs: 5_000,
        signal: controller.signal,
      })
      .catch((error: unknown) => error);
    expect(kindOf(aborted)).toBe("aborted");
  });
});
