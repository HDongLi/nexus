import { ExecutorError, type Executor } from "@nexus/servers";
import { describe, expect, it, vi } from "vitest";
import { readCurrentTarget, runRemote, type RemoteScope } from "./commands.ts";
import { remoteCommand, SCRIPTS } from "./remote.ts";
import type { DeployContext } from "./shared.ts";

/**
 * runRemote 怎么对待执行器的几种拒绝（2026-11-30 真机实弹后加）：远端跑了、非零退出是这条命令的结局，带着退出码
 * 交回调用方；连不上、超时照旧往上抛；被中止的不记日志。不起进程、不开库：执行器和记日志都是桩。
 */

const R = "0123abcd-1111-2222-3333-444444444444";
const P = "87654321-8888-7777-6666-555555555555";
const scope: RemoteScope = {
  releaseId: R,
  projectId: P,
  connection: { user: "deploy", host: "10.0.0.1", port: 22 },
};
const IDS = { releaseId: R, projectId: P };

const refused = (
  kind: ConstructorParameters<typeof ExecutorError>[0]["kind"],
  exitCode: number | null,
  stderr = "",
): ExecutorError => new ExecutorError({ kind, exitCode, stderr, command: [] });

function stage(run: Executor["run"]): { ctx: DeployContext; record: ReturnType<typeof vi.fn> } {
  const record = vi.fn(async () => undefined);
  const executor: Executor = {
    configured: true,
    run,
    upload: async () => undefined,
    download: async () => undefined,
  };
  const ctx = { deps: { executor }, record } as unknown as DeployContext;
  return { ctx, record };
}

describe("runRemote：远端命令的结局怎么交回去", () => {
  it("远端跑了、非零退出：带着退出码和原始报错交回调用方，原始输出记成失败的", async () => {
    const { ctx, record } = stage(async () => {
      throw refused("remote_failed", 4, "nexus-fetch: checksum mismatch");
    });
    const result = await runRemote(
      ctx,
      scope,
      SCRIPTS.fetch,
      ["/d", "/d/in", "abc"],
      1000,
      undefined,
    );
    expect(result).toEqual({ stdout: "", stderr: "nexus-fetch: checksum mismatch", exitCode: 4 });
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(
      IDS,
      { stdout: "", stderr: "nexus-fetch: checksum mismatch", exitCode: 4 },
      true,
    );
  });

  it("没有数字退出码的（输出超限、被平台收掉）：按 1 交回，调用方只问「是不是 0」", async () => {
    const { ctx } = stage(async () => {
      throw refused("remote_failed", null);
    });
    const result = await runRemote(ctx, scope, SCRIPTS.mkdir, ["/d"], 1000, undefined);
    expect(result.exitCode).toBe(1);
  });

  it.each(["unreachable", "timed_out", "auth_rejected"] as const)(
    "%s：不是远端的结局，照旧往上抛，原始报错记成失败的",
    async (kind) => {
      const { ctx, record } = stage(async () => {
        throw refused(
          kind,
          kind === "unreachable" ? 255 : null,
          "ssh: connect to host x: Connection refused",
        );
      });
      await expect(
        runRemote(ctx, scope, SCRIPTS.mkdir, ["/d"], 1000, undefined),
      ).rejects.toMatchObject({ kind });
      expect(record).toHaveBeenCalledTimes(1);
      expect(record.mock.calls[0]?.[2]).toBe(true);
    },
  );

  it("被中止：往上抛，不记（那是关停或总时限，不是这台服务器的事）", async () => {
    const { ctx, record } = stage(async () => {
      throw refused("aborted", null);
    });
    await expect(
      runRemote(ctx, scope, SCRIPTS.mkdir, ["/d"], 1000, undefined),
    ).rejects.toMatchObject({
      kind: "aborted",
    });
    expect(record).not.toHaveBeenCalled();
  });

  it("跑成了：原样交回，原始输出记成没失败的", async () => {
    const ok = { stdout: "unchanged\n", stderr: "", exitCode: 0 };
    const { ctx, record } = stage(async () => ok);
    expect(await runRemote(ctx, scope, SCRIPTS.unit, ["n"], 1000, undefined)).toEqual(ok);
    expect(record).toHaveBeenCalledWith(IDS, ok, false);
  });
});

/** 带 report 和连接超时的上下文（readCurrentTarget 要这几样）。 */
function asking(run: Executor["run"]): { ctx: DeployContext; reported: unknown[][] } {
  const base = stage(run);
  const reported: unknown[][] = [];
  const ctx = {
    ...base.ctx,
    report: (...args: unknown[]) => {
      reported.push(args);
    },
    deps: { ...base.ctx.deps, tuning: { connectTimeoutMs: 7_000 } },
  } as unknown as DeployContext;
  return { ctx, reported };
}

describe("readCurrentTarget：问一次「当前」指向哪（审查 D-02 之后切换那一步的失败处置也用它）", () => {
  it("读到了回相对目标（去掉首尾空白）；命令是只读的 readlink、10 秒那一档的超时由 tuning 给", async () => {
    const seen: Array<[readonly string[], number | undefined]> = [];
    const { ctx } = asking(async (_target, command, options) => {
      seen.push([command, options.timeoutMs]);
      return { stdout: "releases/abc\n", stderr: "", exitCode: 0 };
    });
    expect(await readCurrentTarget(ctx, scope, "/srv/apps/p", undefined, "switch")).toEqual({
      ok: true,
      target: "releases/abc",
    });
    expect(seen).toEqual([[remoteCommand(SCRIPTS.readlink, "/srv/apps/p"), 7_000]]);
  });

  it("链接不在（readlink 回非零，第一次发布没切换过）：读到的是空串，不算问不出来", async () => {
    const { ctx, reported } = asking(async () => ({ stdout: "", stderr: "", exitCode: 1 }));
    expect(await readCurrentTarget(ctx, scope, "/srv/apps/p", undefined, "switch")).toEqual({
      ok: true,
      target: "",
    });
    expect(reported).toHaveLength(0);
  });

  it.each(["unreachable", "timed_out", "aborted"] as const)(
    "%s：问不出来，带着执行器的错回来；报错连同发布编号记进日志（记在调用方点名的那一步下）",
    async (kind) => {
      const { ctx, reported } = asking(async () => {
        throw new ExecutorError({ kind, exitCode: null, stderr: "", command: [] });
      });
      const read = await readCurrentTarget(ctx, scope, "/srv/apps/p", undefined, "switch");
      expect(read.ok).toBe(false);
      expect(read.ok ? undefined : (read.err as ExecutorError).kind).toBe(kind);
      expect(reported).toHaveLength(1);
      expect(reported[0]?.[0]).toBe("switch");
      expect(reported[0]?.[1]).toEqual({ releaseId: R });
      expect(reported[0]?.[2]).toMatchObject({ kind });
    },
  );
});
