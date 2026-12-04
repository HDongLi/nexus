import { ExecutorError, type Connection } from "@nexus/servers";
import { describe, expect, it } from "vitest";
import {
  AUDIT_WHITELIST,
  AUDIT_SCRIPT,
  LIST_SEPARATOR,
  MEASURE_SCRIPT,
  remoteCommand,
} from "../remote.ts";
import { parseAuditOutput } from "../audit.ts";
import { parseMeasureOutput } from "../measure.ts";
import { createFakeDataServer } from "./fake-data-server.ts";

/**
 * 数据服务器演的是脚本的规矩（十三格的行、nocurrent/finding/unreadable、封顶、白名单）：它回的输出要被平台那两支读法原样读回。
 * 不碰数据库、不起进程。
 */

const TARGET: Connection = { user: "deploy", host: "box-a.example", port: 22 };
const RUN = { timeoutMs: 10_000 };
const P = "0123abcd-1111-2222-3333-444444444444";
const MB = 1024 * 1024;

/** 什么都不做的底座：认不出的命令交回它，记一笔。 */
function base(): {
  executor: {
    configured: boolean;
    run: (
      target: Connection,
      command: readonly string[],
    ) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
  };
  calls: string[][];
} {
  const calls: string[][] = [];
  return {
    calls,
    executor: {
      configured: true,
      async run(_target, command) {
        calls.push([...command]);
        return { stdout: "base", stderr: "", exitCode: 0 };
      },
    },
  };
}

describe("假的数据服务器", () => {
  it("认不出的命令交给底座；本模块的两支按脚本常量认，记下每一条", async () => {
    const underlying = base();
    const fake = createFakeDataServer({ base: underlying.executor as never });
    await fake.executor.run(TARGET, ["true"], RUN);
    await fake.executor.run(TARGET, remoteCommand(MEASURE_SCRIPT, `/srv/apps/${P}/data`, "0"), RUN);
    await fake.executor.run(
      TARGET,
      remoteCommand(AUDIT_SCRIPT, "/srv/apps", "1", "4", "", P, ""),
      RUN,
    );
    expect(underlying.calls).toEqual([["true"]]);
    expect(fake.calls.map((call) => call.script)).toEqual(["measure", "audit"]);
  });

  it("量文件：缺省每条路径都在、文件 4096 字节、目录；摆过的按摆的演回；回的行平台读得回", async () => {
    const fake = createFakeDataServer({
      base: base().executor as never,
      now: () => new Date(1_700_000_000_000),
    });
    fake.location(TARGET.host, P).paths = {
      "data/app.db": { sidecars: { wal: { size: 12, modifiedAt: 1_700_000_001 } } },
      files: { state: "unreadable", reason: "permission" },
      "gone.txt": { state: "missing" },
      "as-dir.db": { isDir: true },
    };
    const ran = await fake.executor.run(
      TARGET,
      remoteCommand(
        MEASURE_SCRIPT,
        `/srv/apps/${P}/data`,
        "5",
        "file",
        "data/app.db",
        "dir",
        "files",
        "file",
        "gone.txt",
        "file",
        "as-dir.db",
        "file",
        "plain.txt",
      ),
      RUN,
    );
    const lines = parseMeasureOutput(ran.stdout, () => undefined);
    expect(ran.exitCode).toBe(0);
    expect(lines.get("0:0")).toEqual({
      group: 0,
      index: 0,
      state: "present",
      isDir: false,
      size: 4096,
      mtime: 1_700_000_000,
      wal: { size: 12, modifiedAt: new Date(1_700_000_001_000).toISOString() },
      shm: null,
      journal: null,
      reason: "",
    });
    expect(lines.get("0:1")).toMatchObject({ state: "unreadable", reason: "permission" });
    expect(lines.get("0:2")).toMatchObject({ state: "missing" });
    expect(lines.get("0:3")).toMatchObject({ state: "present", isDir: true, size: null });
    expect(lines.get("0:4")).toMatchObject({ state: "present", isDir: false, size: 4096 });
    // 每一行恰好十三格。
    for (const line of ran.stdout.replace(/\n$/, "").split("\n"))
      expect(line.split("\t"), line).toHaveLength(13);
  });

  it("审计：白名单里的、代码里的、链接、文件不报；够大的回 finding、超过封顶按封顶；量不到回 unreadable；current 假回 nocurrent", async () => {
    const fake = createFakeDataServer({ base: base().executor as never });
    fake.location(TARGET.host, P).top = [
      { name: "src", sizeBytes: 900 * MB },
      { name: "node_modules", sizeBytes: 900 * MB },
      { name: "models", sizeBytes: 300 * MB },
      { name: "tmp", sizeBytes: 20 * MB },
      { name: "huge", sizeBytes: 5 * 1024 * MB },
      { name: "link", sizeBytes: 900 * MB, symlink: true },
      { name: "README.md", sizeBytes: 900 * MB, file: true },
      { name: "locked", unreadable: true },
    ];
    fake.location(TARGET.host, "11111111-1111-4111-8111-111111111111").current = false;
    const ran = await fake.executor.run(
      TARGET,
      remoteCommand(
        AUDIT_SCRIPT,
        "/srv/apps",
        String(100 * MB),
        String(400 * MB),
        AUDIT_WHITELIST.join(LIST_SEPARATOR),
        P,
        ["src", "README.md"].join(LIST_SEPARATOR),
        "11111111-1111-4111-8111-111111111111",
        "",
      ),
      RUN,
    );
    const lines = parseAuditOutput(ran.stdout, 400 * MB, () => undefined);
    expect(lines).toEqual([
      { group: 0, kind: "finding", name: "models", sizeBytes: 300 * MB },
      { group: 0, kind: "finding", name: "huge", sizeBytes: 400 * MB },
      { group: 0, kind: "unreadable", name: "locked", sizeBytes: 0 },
      { group: 1, kind: "nocurrent", name: "", sizeBytes: 0 },
    ]);
  });

  it("结局可编排：连不上按执行器的契约拒绝（unreachable）、脚本失败是 remote_failed、stdout 给了原样回、times 只管前几次", async () => {
    const fake = createFakeDataServer({ base: base().executor as never });
    const measure = remoteCommand(MEASURE_SCRIPT, "/srv/apps/x/data", "0");
    const audit = remoteCommand(AUDIT_SCRIPT, "/srv/apps", "1", "4", "", P, "");
    fake.script.push(
      { host: TARGET.host, script: "measure", outcome: "unreachable" },
      { host: TARGET.host, script: "audit", outcome: "fail", stderr: "stat: boom at /srv/private" },
      { script: "measure", outcome: "ok", stdout: "raw /srv/leak host-internal\n", times: 1 },
    );
    await expect(fake.executor.run(TARGET, measure, RUN)).rejects.toBeInstanceOf(ExecutorError);
    await expect(fake.executor.run(TARGET, measure, RUN)).rejects.toMatchObject({
      kind: "unreachable",
    });
    await expect(fake.executor.run(TARGET, audit, RUN)).rejects.toMatchObject({
      kind: "remote_failed",
      stderr: "stat: boom at /srv/private",
    });
    const other: Connection = { ...TARGET, host: "box-b.example" };
    expect(await fake.executor.run(other, measure, RUN)).toMatchObject({
      stdout: "raw /srv/leak host-internal\n",
    });
    // times: 1 只管第一次，第二次回到缺省（ok、按世界表演）。
    expect(await fake.executor.run(other, measure, RUN)).toMatchObject({ stdout: "" });
    expect(fake.executor.configured).toBe(true);
  });
});
