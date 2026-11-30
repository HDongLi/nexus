import { ExecutorError } from "@nexus/servers";
import { describe, expect, it } from "vitest";
import { remoteCommand, SCRIPTS } from "./remote.ts";
import {
  createDeployContext,
  loggableError,
  type DeployContext,
  type DeployLog,
} from "./shared.ts";

/**
 * 一步失败时写进平台日志的报错（审查 D-07，2026-12-01）：执行器的错不带远端命令的参数——服务器上的发布目录、
 * 声明里的构建命令（模块卡「不做什么」的末条），只带是哪一支脚本和几个参数；别的错原样交出去。不碰数据库、不起进程。
 */

const R = "0123abcd-1111-2222-3333-444444444444";
const P = "87654321-8888-7777-6666-555555555555";
const APP_ROOT = "/srv/zq-secret-apps";
const RELEASE_DIR = `${APP_ROOT}/${P}/releases/${R}`;
const BUILD = "npm run build";

function refused(
  kind: ConstructorParameters<typeof ExecutorError>[0]["kind"],
  command: readonly string[],
  exitCode: number | null = 255,
): ExecutorError {
  return new ExecutorError({ kind, exitCode, stderr: "", command });
}

/** 只装了日志器的上下文：report 只用到它。 */
function logged(): {
  ctx: DeployContext;
  lines: Array<{ info: Record<string, unknown>; message: string }>;
} {
  const lines: Array<{ info: Record<string, unknown>; message: string }> = [];
  const log: DeployLog = {
    warn: () => undefined,
    error: (info, message) => {
      lines.push({ info, message });
    },
  };
  const ctx = createDeployContext({ log } as unknown as Parameters<typeof createDeployContext>[0]);
  return { ctx, lines };
}

describe("执行器拒绝时，平台日志里不带远端命令的参数", () => {
  it("只剩是哪一支脚本和几个参数：没有 command，没有应用根目录、发布目录、构建命令", () => {
    const err = refused("unreachable", remoteCommand(SCRIPTS.step, RELEASE_DIR, BUILD));
    const { ctx, lines } = logged();
    ctx.report("build", { releaseId: R }, err);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.message).toBe("发布的这一步没有成");
    expect(lines[0]?.info).toMatchObject({ releaseId: R, step: "build" });
    const written = lines[0]?.info.err as Record<string, unknown>;
    expect(written).toEqual({
      kind: "unreachable",
      exitCode: 255,
      stderr: "",
      message: err.message,
      script: "step",
      args: 2,
    });
    const text = JSON.stringify(lines[0]);
    for (const secret of [APP_ROOT, RELEASE_DIR, BUILD, '"command"']) {
      expect(text, secret).not.toContain(secret);
    }
  });

  it("不是本模块的命令（没有脚本名）：只记几个参数；别的错原样交出去（git 的报错只有这一处记）", () => {
    expect(loggableError(refused("auth_rejected", ["true"]))).toMatchObject({ args: 1 });
    expect(loggableError(refused("auth_rejected", ["true"]))).not.toHaveProperty("script");
    const other = new Error("zq-git-down");
    expect(loggableError(other)).toBe(other);
  });

  it("命令的四个固定位置不算参数：只有脚本时是 0，带几个参数就是几", () => {
    expect(loggableError(refused("remote_failed", remoteCommand(SCRIPTS.mkdir), 1))).toMatchObject({
      script: "mkdir",
      args: 0,
    });
    expect(
      loggableError(refused("timed_out", remoteCommand(SCRIPTS.readlink, APP_ROOT), null)),
    ).toMatchObject({ script: "readlink", args: 1, exitCode: null });
    expect(
      loggableError(refused("remote_failed", remoteCommand(SCRIPTS.health, "8080", "/api/health"))),
    ).toMatchObject({ script: "health", args: 2 });
  });
});
