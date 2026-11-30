import { createFakeClockTimers } from "@nexus/timers";
import { describe, expect, it } from "vitest";
import { FAKE_STDERR, createFakeExecutor, ExecutorError } from "./index.ts";

/**
 * 假执行器记下传的文件（设计 06b「执行器往下加的三样」第 1 样的假件，2026-11-30）。不碰数据库、不起进程。
 */

const TARGET = { user: "deploy", host: "10.0.0.1", port: 22 };
const COMMAND = ["sh", "-c", 'cat > "$1"', "nexus-upload", "/srv/apps/p/r.tar.incoming"];

describe("upload", () => {
  it("每次记进 uploads 四样：主机、本地路径、远端路径、时刻；calls 不多出来（调用数仍只数 run）", async () => {
    const { clock, timers } = createFakeClockTimers();
    const fake = createFakeExecutor({ now: clock.now, timers });
    clock.tick(1_000);
    await fake.executor.upload(TARGET, "C:/tmp/r.tar", COMMAND[4] as string, { timeoutMs: 5_000 });
    expect(fake.uploads).toEqual([
      { host: "10.0.0.1", localPath: "C:/tmp/r.tar", remotePath: COMMAND[4], at: clock.now() },
    ]);
    expect(fake.calls).toEqual([]);
  });

  it("结局和 run 同一张表：脚本点名的连不上、失败；挂起到超时；来的时候已中止", async () => {
    const { clock, timers } = createFakeClockTimers();
    const fake = createFakeExecutor({ now: clock.now, timers });
    const caught = (promise: Promise<unknown>): Promise<ExecutorError> =>
      promise.catch((err: unknown) => err as ExecutorError) as Promise<ExecutorError>;

    fake.script.push({ commandIncludes: "nexus-upload", outcome: "unreachable" });
    const down = await caught(
      fake.executor.upload(TARGET, "a", COMMAND[4] as string, { timeoutMs: 5_000 }),
    );
    expect(down).toBeInstanceOf(ExecutorError);
    expect(down.kind).toBe("unreachable");
    expect(down.command).toEqual(COMMAND);
    expect(down.stderr).toBe(FAKE_STDERR.unreachable(TARGET));

    fake.script.length = 0;
    fake.script.push({
      commandIncludes: "nexus-upload",
      outcome: { kind: "fail", stderr: "disk full" },
    });
    const failed = await caught(
      fake.executor.upload(TARGET, "a", COMMAND[4] as string, { timeoutMs: 5_000 }),
    );
    expect(failed.kind).toBe("remote_failed");
    expect(failed.stderr).toBe("disk full");

    // 没命中脚本、主机名也普通的：通。
    fake.script.length = 0;
    await expect(
      fake.executor.upload(TARGET, "a", COMMAND[4] as string, { timeoutMs: 5_000 }),
    ).resolves.toBeUndefined();

    // 挂起：拨到时限才按超时拒绝（用注入的定时器计时）。
    fake.script.push({ commandIncludes: "nexus-upload", outcome: "hang" });
    const hanging = caught(
      fake.executor.upload(TARGET, "a", COMMAND[4] as string, { timeoutMs: 5_000 }),
    );
    expect(timers.pendingCount(), "挂着一只到时限的定时器").toBe(1);
    clock.tick(5_000);
    expect((await hanging).kind).toBe("timed_out");
    expect(timers.pendingCount()).toBe(0);

    const controller = new AbortController();
    controller.abort();
    const aborted = await caught(
      fake.executor.upload(TARGET, "a", COMMAND[4] as string, {
        timeoutMs: 5_000,
        signal: controller.signal,
      }),
    );
    expect(aborted.kind).toBe("aborted");
    // 每一次都记了，包括没成的那几次。
    expect(fake.uploads.length).toBe(5);
  });
});
