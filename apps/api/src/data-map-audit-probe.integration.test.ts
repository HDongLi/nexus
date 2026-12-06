import {
  AUDIT_SCRIPT,
  AUDIT_WHITELIST,
  LIST_SEPARATOR,
  auditOf,
  parseAuditOutput,
} from "@nexus/data-map";
import { SCRIPTS } from "@nexus/deploy";
import { chmod, mkdir, readdir, readFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { capability } from "./testing/deploy-flow.ts";
import { file, hasPosixTools, posix, probeDir, run } from "./testing/data-map-probe-kit.ts";

/**
 * 完整性检查的远端脚本、发布模块的收尾脚本拿系统的 POSIX 外壳对着真目录跑（设计 13「验证」；AGENTS.md 2026-11-30 的教训：
 * 假件演的是脚本的规矩，脚本本身要真跑过才算数）。这台机器有 sh、stat、du 才跑，否则跳过（Windows 开发机上有 Git 自带的那几个，会跑）；
 * 权限不够的那条只在类 Unix 上跑（Windows 的 chmod 管不住 sh 的 test）。不连任何服务器、不要数据库。
 * 量文件的脚本在 data-map-probe（2026-12-04 审查 D-01、D-03 各补一条之后那个文件过了 400 行，拆成两个）。
 */

const probe = probeDir("nexus-data-map-audit-probe-");
const dir = probe.dir;

describe.skipIf(!hasPosixTools)("完整性检查的脚本（规格 DM-40、DM-41）", () => {
  beforeAll(() => probe.make(), 30_000);
  afterAll(() => probe.drop());

  it("发布目录顶层：代码里的 src、白名单里的 node_modules、超过封顶的 models、过线的 logs、不够的 tmp、一个文件、一个指向大目录的链接——只报 models 和 logs；另一处「当前」不在回 nocurrent", async () => {
    const app = dir("audit", "apps");
    const current = join(app, "p-1", "current");
    // models 300 KB（超过封顶）、logs 100 KB（过线、没到封顶）、src 和 node_modules 各 100 KB（代码里的、白名单里的）、tmp 2 KB（不够线）。
    for (const name of ["src", "node_modules", "logs", "tmp"]) {
      await file(
        join(current, name, "blob.bin"),
        name === "tmp" ? "t".repeat(2_000) : "x".repeat(100_000),
      );
    }
    await file(join(current, "models", "blob.bin"), "x".repeat(300_000));
    await file(join(current, "notes.txt"), "n".repeat(100_000));
    let linked = true;
    try {
      await symlink(join(current, "models"), join(current, "big-link"), "dir");
    } catch {
      linked = false;
    }
    const threshold = 64 * 1024;
    const cap = threshold * 4;
    const ran = await run(
      AUDIT_SCRIPT,
      [
        posix(app),
        String(threshold),
        String(cap),
        AUDIT_WHITELIST.join(LIST_SEPARATOR),
        "p-1",
        ["README.md", "src"].join(LIST_SEPARATOR),
        "p-2",
        ["README.md"].join(LIST_SEPARATOR),
      ],
      dir(),
    );
    expect(ran.code, ran.stderr).toBe(0);
    const lines = parseAuditOutput(ran.stdout, cap, () => undefined);
    const mine = auditOf(lines, 0, { checkedAt: "", findings: [], reason: "" }, "now");
    expect(mine.reason).toBe("");
    expect(mine.findings.map((finding) => finding.name)).toEqual(["models", "logs"]);
    expect(mine.findings[0]?.sizeBytes, "超过封顶按封顶记").toBe(cap);
    const logs = mine.findings[1]?.sizeBytes ?? 0;
    expect(logs, "没到封顶的照 du 量的记").toBeGreaterThan(100_000);
    expect(logs).toBeLessThanOrEqual(cap);
    // 链接建得了的机器上：这一组只有 models、logs 两行——指向大目录的链接没被报（不跟随符号链接）。
    if (linked) expect(lines.filter((line) => line.group === 0)).toHaveLength(2);
    expect(
      auditOf(
        lines,
        1,
        { checkedAt: "before", findings: [{ name: "old", sizeBytes: 1 }], reason: "" },
        "now",
      ),
    ).toEqual({
      checkedAt: "before",
      findings: [{ name: "old", sizeBytes: 1 }],
      reason: "发布目录不在了，完整性检查没有做",
    });
  }, 60_000);

  it.skipIf(process.platform === "win32")(
    "顶层目录的名字带制表符（Windows 建不出这样的名字，跳过）：不量、回一行名字空着的 unreadable，不进发现；别的大目录照常报（审查 D-02）",
    async () => {
      const app = dir("audit-ctl", "apps");
      const current = join(app, "p-1", "current");
      await file(join(current, "models", "blob.bin"), "x".repeat(100_000));
      await mkdir(join(current, "a\tb"), { recursive: true });
      await file(join(current, "a\tb", "blob.bin"), "y".repeat(300_000));
      const threshold = 64 * 1024;
      const cap = threshold * 4;
      const ran = await run(
        AUDIT_SCRIPT,
        [
          posix(app),
          String(threshold),
          String(cap),
          AUDIT_WHITELIST.join(LIST_SEPARATOR),
          "p-1",
          "README.md",
        ],
        dir(),
      );
      expect(ran.code, ran.stderr).toBe(0);
      // 名字进了行里会把行搅乱：回的那一行名字是空的，一行都读得出、一行都不丢。
      const dropped: string[] = [];
      const lines = parseAuditOutput(ran.stdout, cap, (line) => dropped.push(line));
      expect(dropped).toEqual([]);
      expect(lines).toHaveLength(2);
      expect(lines.map((line) => line.kind).sort()).toEqual(["finding", "unreadable"]);
      expect(lines.find((line) => line.kind === "unreadable")?.name).toBe("");
      const mine = auditOf(lines, 0, { checkedAt: "", findings: [], reason: "" }, "now");
      expect(mine.checkedAt).toBe("now");
      expect(mine.reason).toBe("有的目录量不到（权限不够，或名字带控制字符）");
      expect(mine.findings.map((finding) => finding.name)).toEqual(["models"]);
      // ext4 等文件系统 du -sk 会把目录本身 4 KiB 块算进去（106496 vs 102400），同首条用例口径量区间（2026-12-06 Linux CI 实弹）。
      const modelsBytes = mine.findings[0]?.sizeBytes ?? 0;
      expect(modelsBytes).toBeGreaterThanOrEqual(100_000);
      expect(modelsBytes).toBeLessThanOrEqual(cap);
    },
    60_000,
  );

  it.skipIf(process.platform === "win32")(
    "一个顶层目录量不到（不可读）：回一行 unreadable、不进发现；别的照常",
    async () => {
      const app = dir("audit-perm", "apps");
      const current = join(app, "p-1", "current");
      await file(join(current, "models", "blob.bin"), "x".repeat(100_000));
      await mkdir(join(current, "sealed"), { recursive: true });
      await chmod(join(current, "sealed"), 0o000);
      const threshold = 64 * 1024;
      const cap = threshold * 4;
      try {
        const ran = await run(
          AUDIT_SCRIPT,
          [
            posix(app),
            String(threshold),
            String(cap),
            AUDIT_WHITELIST.join(LIST_SEPARATOR),
            "p-1",
            "README.md",
          ],
          dir(),
        );
        expect(ran.code, ran.stderr).toBe(0);
        const mine = auditOf(
          parseAuditOutput(ran.stdout, cap, () => undefined),
          0,
          { checkedAt: "", findings: [], reason: "" },
          "now",
        );
        expect(mine.checkedAt).toBe("now");
        expect(mine.reason).toBe("有的目录量不到（权限不够，或名字带控制字符）");
        expect(mine.findings.map((finding) => finding.name)).toEqual(["models"]);
        // 同上：du -sk 含目录元数据块，Linux ext4 上 100 KB 文件所在目录报 104 KiB（106496 字节）。
        const modelsBytes = mine.findings[0]?.sizeBytes ?? 0;
        expect(modelsBytes).toBeGreaterThanOrEqual(100_000);
        expect(modelsBytes).toBeLessThanOrEqual(cap);
      } finally {
        await chmod(join(current, "sealed"), 0o755).catch(() => undefined);
      }
    },
    60_000,
  );
});

describe.skipIf(!(hasPosixTools && capability.canSymlink))(
  "收尾脚本不碰数据根目录（规格 DM-14；发布模块的收尾脚本拿真 sh 跑；建不了符号链接的机器跳过）",
  () => {
    beforeAll(() => probe.make(), 30_000);
    afterAll(() => probe.drop());

    it("发布目录 r1、r2（当前指 r2）、半成品 r3，数据根目录里应用写了一个文件：收尾留 r2 和点名的 r1、删 r3 和剩下的中转包；data 下那个文件一个字节没动", async () => {
      const projectDir = dir("prune", "apps", "p-1");
      const releases = join(projectDir, "releases");
      for (const name of ["r1", "r2", "r3"]) await file(join(releases, name, "f"), name);
      await file(join(releases, "r5.incoming"), "tar");
      await file(
        join(projectDir, "data", "kept.txt"),
        "written by the app after the first release\n",
      );
      await symlink("releases/r2", join(projectDir, "current"), "dir");
      const ran = await run(SCRIPTS.prune, [posix(projectDir), "releases/r1"], dir());
      expect(ran.code, ran.stderr).toBe(0);
      expect(ran.stdout.trim().split("\n").sort()).toEqual(["removed r3", "removed r5.incoming"]);
      expect((await readdir(releases)).sort()).toEqual(["r1", "r2"]);
      expect(await readFile(join(projectDir, "data", "kept.txt"), "utf8")).toBe(
        "written by the app after the first release\n",
      );
      expect((await readdir(projectDir)).sort()).toEqual(["current", "data", "releases"]);
    }, 60_000);
  },
);
