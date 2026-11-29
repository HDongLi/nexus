import { describe, expect, it } from "vitest";
import {
  ExecutorError,
  classifyFailure,
  joinRemoteCommand,
  quoteForRemoteShell,
  reasonFor,
} from "./executor.ts";

/**
 * 执行器的纯函数那一半（设计 06a「执行器的接缝」的两张表）：怎么认出是哪一种不通、远端加引号。
 * 真实实现起系统 ssh 的那一半在 apps/api 的 servers-executor 集成测试里；这里不起进程。
 */

describe("classifyFailure（设计 06a「怎么认出是哪一种不通」）", () => {
  it.each([
    ["超时", 255, "ssh: connect to host a port 22: Connection refused", true, "timed_out"],
    ["退出码 0", 0, "", false, "ok"],
    [
      "解析不出主机",
      255,
      "ssh: Could not resolve hostname nohost.example: Name or service not known",
      false,
      "host_unknown",
    ],
    ["主机密钥变了", 255, "Host key verification failed.", false, "host_key_mismatch"],
    [
      "认不过钥匙 Permission denied",
      255,
      "deploy@h: Permission denied (publickey).",
      false,
      "auth_rejected",
    ],
    [
      "认不过钥匙 No more authentication methods",
      255,
      "deploy@h: Permission denied (publickey).\nNo more authentication methods available.",
      false,
      "auth_rejected",
    ],
    ["认不过钥匙 Load key", 255, 'Load key "/srv/key": Permission denied', false, "auth_rejected"],
    [
      "认不过钥匙 UNPROTECTED PRIVATE KEY",
      255,
      "WARNING: UNPROTECTED PRIVATE KEY FILE!",
      false,
      "auth_rejected",
    ],
    [
      "连不上 Connection refused",
      255,
      "ssh: connect to host a port 22: Connection refused",
      false,
      "unreachable",
    ],
    [
      "连不上 Connection timed out",
      255,
      "ssh: connect to host a port 22: Connection timed out",
      false,
      "unreachable",
    ],
    [
      "连不上 Connection reset",
      255,
      "ssh_dispatch_run_fatal: Connection reset by peer",
      false,
      "unreachable",
    ],
    [
      "连不上 No route to host",
      255,
      "ssh: connect to host a port 22: No route to host",
      false,
      "unreachable",
    ],
    [
      "连不上 Network is unreachable",
      255,
      "ssh: connect to host a port 22: Network is unreachable",
      false,
      "unreachable",
    ],
    ["连不上 Connection closed", 255, "Connection closed by a port 22", false, "unreachable"],
    [
      "连不上 connect to host（别的措辞）",
      255,
      "ssh: connect to host a port 22: Operation timed out",
      false,
      "unreachable",
    ],
    ["都对不上的其余情形", 255, "client_loop: send disconnect: Broken pipe", false, "unreachable"],
    ["别的非零退出码", 1, "bash: true: command not found", false, "remote_failed"],
    ["别的非零退出码 127", 127, "", false, "remote_failed"],
    ["没能起进程", null, "spawn ssh ENOENT", false, "unavailable"],
    ["超时优先于其余", 0, "", true, "timed_out"],
    ["超时优先于标准错误", 255, "Host key verification failed.", true, "timed_out"],
  ] as const)("%s → %s", (_label, exitCode, stderr, timedOut, kind) => {
    expect(classifyFailure(exitCode, stderr, timedOut)).toBe(kind);
  });

  it("自上往下，第一条对上的算数：同一份标准错误里既有解析不出又有认不过钥匙", () => {
    expect(classifyFailure(255, "Could not resolve hostname a: Permission denied", false)).toBe(
      "host_unknown",
    );
    expect(classifyFailure(255, "Host key verification failed.\nPermission denied", false)).toBe(
      "host_key_mismatch",
    );
    // 认不过钥匙的三句都排在「连不上」之前。
    expect(classifyFailure(255, "Load key x\nConnection closed", false)).toBe("auth_rejected");
  });
});

describe("回给人的一句（reason）", () => {
  it("七种不通各有一句人话；超时那句带着时长", () => {
    expect(reasonFor("timed_out", 10_000)).toBe("10 秒内没有回应");
    expect(reasonFor("host_unknown", 10_000)).toContain("解析不出");
    expect(reasonFor("host_key_mismatch", 10_000)).toContain("主机身份");
    expect(reasonFor("auth_rejected", 10_000)).toContain("钥匙");
    expect(reasonFor("unreachable", 10_000)).toBe("连不上这台服务器");
    expect(reasonFor("remote_failed", 10_000)).toContain("没有跑成");
    expect(reasonFor("timed_out", 3_000)).toBe("3 秒内没有回应");
  });

  it("没有一句带原始报错或路径", () => {
    for (const kind of [
      "timed_out",
      "host_unknown",
      "host_key_mismatch",
      "auth_rejected",
      "unreachable",
      "remote_failed",
    ] as const) {
      expect(reasonFor(kind, 10_000), kind).not.toMatch(/\/|ssh|key/i);
    }
  });
});

describe("远端加引号（quoteForRemoteShell）", () => {
  it.each([
    ["true", "true"],
    ["--version", "--version"],
    ["/srv/app/bin/run", "/srv/app/bin/run"],
    ["a=b,c:d", "a=b,c:d"],
    ["", "''"],
    ["a b", "'a b'"],
    ["it's", "'it'\"'\"'s'"],
    ["$HOME", "'$HOME'"],
    ["`id`", "'`id`'"],
    ["a;b", "'a;b'"],
    ["中文", "'中文'"],
    ["line\nbreak", "'line\nbreak'"],
  ])("%j → %s", (arg, quoted) => {
    expect(quoteForRemoteShell(arg)).toBe(quoted);
  });

  it("参数数组用空格连起来交给远端的 shell；带空格的参数到那边不散", () => {
    expect(joinRemoteCommand(["echo", "a b", "it's", "$HOME"])).toBe(
      "echo 'a b' 'it'\"'\"'s' '$HOME'",
    );
    expect(joinRemoteCommand(["true"])).toBe("true");
  });
});

describe("ExecutorError", () => {
  it("失败一律拒绝成它：kind、退出码、标准错误、命令四样都在，不带别的错误类型", () => {
    const err = new ExecutorError({
      kind: "auth_rejected",
      exitCode: 255,
      stderr: "Permission denied",
      command: ["true"],
    });
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("ExecutorError");
    expect(err.kind).toBe("auth_rejected");
    expect(err.exitCode).toBe(255);
    expect(err.stderr).toBe("Permission denied");
    expect(err.command).toEqual(["true"]);
    expect(err.message).toContain("auth_rejected");
  });

  it("超时和没能起进程的退出码是 null", () => {
    expect(
      new ExecutorError({ kind: "timed_out", exitCode: null, stderr: "", command: [] }).exitCode,
    ).toBeNull();
  });
});
