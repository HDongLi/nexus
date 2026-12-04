import {
  AUDIT_SCRIPT,
  AUDIT_WHITELIST,
  LIST_SEPARATOR,
  MEASURE_SCRIPT,
  SCRIPT_ARG0,
  auditOf,
  parseAuditOutput,
  parseMeasureOutput,
  toDataStates,
  type DataPath,
} from "@nexus/data-map";
import { SCRIPTS } from "@nexus/deploy";
import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { capability } from "./testing/deploy-flow.ts";

/**
 * 两支远端脚本拿系统的 POSIX 外壳对着真目录跑（设计 13「验证」；AGENTS.md 2026-11-30 的教训：假件演的是脚本的规矩，
 * 脚本本身要真跑过才算数）。这台机器有 sh、stat、du 才跑，否则跳过（Windows 开发机上有 Git 自带的那几个，会跑）；
 * 权限不够的那条只在类 Unix 上跑（Windows 的 chmod 管不住 sh 的 test）。不连任何服务器、不要数据库。
 */

/** 起得来、三个工具都在才算跑得了：模块加载时问一次（describe.skipIf 要在收集用例时就知道）。 */
function canRun(command: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: 20_000, windowsHide: true }, (error) =>
      resolve(error === null),
    );
  });
}
const hasPosixTools =
  (await canRun("sh", ["-c", "stat -c '%s %Y' . && du -sk ."])) &&
  (await canRun("du", ["-sk", "."]));

const EPOCH = 1_700_000_000;
const EPOCH_ISO = new Date(EPOCH * 1000).toISOString();

/** 跑一支脚本：参数照执行器拼命令的形状（sh -c 脚本、$0、位置参数）。远端的退出码原样带回。 */
function run(
  script: string,
  args: string[],
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      "sh",
      ["-c", script, SCRIPT_ARG0, ...args],
      { timeout: 30_000, windowsHide: true, encoding: "utf8", cwd },
      (error, stdout, stderr) => {
        // 起不来、超时都算没跑成；远端的退出码原样带回。
        if (error && typeof error.code !== "number") {
          reject(error);
          return;
        }
        resolve({ code: error ? (error.code as number) : 0, stdout, stderr });
      },
    );
  });
}

/** 一律给正斜杠：Windows 的临时目录路径交给 sh 也要它认得。 */
const posix = (path: string): string => path.split("\\").join("/");

let root: string;
const dir = (...parts: string[]): string => join(root, ...parts);

async function file(path: string, content: string, mtimeEpoch = EPOCH): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, content, "utf8");
  const at = new Date(mtimeEpoch * 1000);
  await utimes(path, at, at);
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "nexus-data-map-probe-"));
}, 30_000);

afterAll(async () => {
  await rm(root, { recursive: true, force: true }).catch(() => undefined);
});

describe.skipIf(!hasPosixTools)("量文件的脚本（规格 DM-32 到 DM-34）", () => {
  it("两处落点五条路径：库文件带侧车、目录、不在的、声明是文件实际是目录、另一个库文件带回滚日志——十三格的行解析后逐字段对上", async () => {
    // 数据根目录是 one：声明里的路径相对它（data/app.db、files/pdfs、looks-dir.db 都在 one 之下）。
    const one = dir("measure", "one");
    const two = dir("measure", "two");
    await file(join(one, "data", "app.db"), "hello\n");
    await file(join(one, "data", "app.db-wal"), "wal", EPOCH + 1);
    await mkdir(join(one, "files", "pdfs"), { recursive: true });
    await utimes(
      join(one, "files", "pdfs"),
      new Date((EPOCH + 2) * 1000),
      new Date((EPOCH + 2) * 1000),
    );
    await mkdir(join(one, "looks-dir.db"), { recursive: true });
    // 声明里有、父目录从来没建过的（never-made/inner.db）：也是「不在」，不是「量不到」。
    await file(join(two, "notes.sqlite3"), "n".repeat(10));
    await file(join(two, "notes.sqlite3-journal"), "j".repeat(4), EPOCH + 3);

    const paths: DataPath[] = [
      { path: "data/app.db", kind: "file", note: "" },
      { path: "files/pdfs", kind: "dir", note: "" },
      { path: "gone.txt", kind: "file", note: "" },
      { path: "looks-dir.db", kind: "file", note: "" },
      { path: "never-made/inner.db", kind: "file", note: "" },
    ];
    const ran = await run(
      MEASURE_SCRIPT,
      [
        posix(one),
        "5",
        "file",
        "data/app.db",
        "dir",
        "files/pdfs",
        "file",
        "gone.txt",
        "file",
        "looks-dir.db",
        "file",
        "never-made/inner.db",
        posix(two),
        "1",
        "file",
        "notes.sqlite3",
      ],
      root,
    );
    expect(ran.code, ran.stderr).toBe(0);
    const lines = parseMeasureOutput(ran.stdout, () => undefined);
    expect([...lines.keys()].sort()).toEqual(["0:0", "0:1", "0:2", "0:3", "0:4", "1:0"]);
    expect(toDataStates(paths, lines, 0)).toEqual([
      {
        path: "data/app.db",
        kind: "file",
        state: "present",
        isDir: false,
        size: 6,
        modifiedAt: EPOCH_ISO,
        sidecars: {
          wal: { size: 3, modifiedAt: new Date((EPOCH + 1) * 1000).toISOString() },
          shm: null,
          journal: null,
        },
        reason: "",
      },
      {
        path: "files/pdfs",
        kind: "dir",
        state: "present",
        isDir: true,
        size: null,
        modifiedAt: new Date((EPOCH + 2) * 1000).toISOString(),
        sidecars: null,
        reason: "",
      },
      {
        path: "gone.txt",
        kind: "file",
        state: "missing",
        isDir: false,
        size: null,
        modifiedAt: "",
        sidecars: null,
        reason: "",
      },
      {
        path: "looks-dir.db",
        kind: "file",
        state: "present",
        isDir: true,
        size: null,
        modifiedAt: expect.any(String),
        sidecars: { wal: null, shm: null, journal: null },
        reason: "",
      },
      {
        path: "never-made/inner.db",
        kind: "file",
        state: "missing",
        isDir: false,
        size: null,
        modifiedAt: "",
        sidecars: { wal: null, shm: null, journal: null },
        reason: "",
      },
    ]);
    expect(toDataStates([{ path: "notes.sqlite3", kind: "file", note: "" }], lines, 1)).toEqual([
      expect.objectContaining({
        state: "present",
        size: 10,
        sidecars: {
          wal: null,
          shm: null,
          journal: { size: 4, modifiedAt: new Date((EPOCH + 3) * 1000).toISOString() },
        },
      }),
    ]);
  }, 60_000);

  it.skipIf(process.platform === "win32")(
    "一条权限不够（文件不可读）、父目录不可进：unreadable 加 permission；同一落点的另一条照常 present；脚本仍退出 0",
    async () => {
      const spot = dir("measure-perm");
      await file(join(spot, "data", "app.db"), "hello\n");
      await file(join(spot, "data", "locked.db"), "secret\n");
      await mkdir(join(spot, "data", "vault"), { recursive: true });
      await file(join(spot, "data", "vault", "inner.db"), "x\n");
      await chmod(join(spot, "data", "locked.db"), 0o000);
      await chmod(join(spot, "data", "vault"), 0o600);
      // 一个进不去的父目录下的路径：stat 也量不出大小——必须是「量不到」，不能因为大小是空的就当成「不在」。
      const paths: DataPath[] = [
        { path: "data/app.db", kind: "file", note: "" },
        { path: "data/locked.db", kind: "file", note: "" },
        { path: "data/vault/inner.db", kind: "file", note: "" },
      ];
      try {
        const ran = await run(
          MEASURE_SCRIPT,
          [
            posix(spot),
            "3",
            "file",
            "data/app.db",
            "file",
            "data/locked.db",
            "file",
            "data/vault/inner.db",
          ],
          root,
        );
        expect(ran.code, ran.stderr).toBe(0);
        const states = toDataStates(
          paths,
          parseMeasureOutput(ran.stdout, () => undefined),
          0,
        );
        expect(states.map((state) => [state.state, state.reason])).toEqual([
          ["present", ""],
          ["unreadable", "权限不够，量不到"],
          ["unreadable", "权限不够，量不到"],
        ]);
      } finally {
        // 收尾要删得掉：先把权限放回来。
        await chmod(join(spot, "data", "locked.db"), 0o644).catch(() => undefined);
        await chmod(join(spot, "data", "vault"), 0o755).catch(() => undefined);
      }
    },
    60_000,
  );
});

describe.skipIf(!hasPosixTools)("完整性检查的脚本（规格 DM-40、DM-41）", () => {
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
      root,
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
          root,
        );
        expect(ran.code, ran.stderr).toBe(0);
        const mine = auditOf(
          parseAuditOutput(ran.stdout, cap, () => undefined),
          0,
          { checkedAt: "", findings: [], reason: "" },
          "now",
        );
        expect(mine).toEqual({
          checkedAt: "now",
          findings: [{ name: "models", sizeBytes: 100 * 1024 }],
          reason: "有的目录量不到（权限不够）",
        });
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
      const ran = await run(SCRIPTS.prune, [posix(projectDir), "releases/r1"], root);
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
