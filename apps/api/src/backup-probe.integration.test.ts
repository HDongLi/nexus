import {
  BACKUP_PATH_SCRIPT,
  PRUNE_FILES_SCRIPT,
  SCRIPT_ARG0,
  parseBackupOutput,
} from "@nexus/backup";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * 真远端脚本探测集成测试（规格 BK-07、BK-08；AGENTS.md 2026-11-30 教训）：
 * 直接用本机 POSIX sh 对临时目录中的真实 SQLite WAL 库、普通文件与目录运行 BACKUP_PATH_SCRIPT
 * 和 PRUNE_FILES_SCRIPT，校验 SQLite integrity_check、SHA-256、失败时 .tmp 清理与旧份保护。
 */

interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

function execCmd(cmd: string, args: readonly string[], cwd?: string): Promise<Ran> {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      [...args],
      { timeout: 30_000, windowsHide: true, encoding: "utf8", ...(cwd ? { cwd } : {}) },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") {
          reject(error);
          return;
        }
        resolve({ code: error ? (error.code as number) : 0, stdout, stderr });
      },
    );
  });
}

async function canRun(cmd: string, args: readonly string[]): Promise<boolean> {
  try {
    const res = await execCmd(cmd, args);
    return res.code === 0;
  } catch {
    return false;
  }
}

const hasTools =
  (await canRun("sh", ["-c", "command -v tar >/dev/null 2>&1"])) &&
  ((await canRun("python3", ["-c", "import sqlite3"])) || (await canRun("sqlite3", ["-version"])));

const posix = (p: string): string => p.split("\\").join("/");

let root = "";

describe.skipIf(!hasTools)("远端热备与修剪真脚本探测（规格 BK-07、BK-08）", () => {
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "nexus-backup-probe-"));
  }, 30_000);

  afterAll(async () => {
    if (root !== "") await rm(root, { recursive: true, force: true }).catch(() => undefined);
  });

  const runScript = (script: string, args: readonly string[]) =>
    execCmd("sh", ["-c", script, SCRIPT_ARG0, ...args], root);

  it("SQLite WAL 在线热备、普通文件与目录 tar.gz：真实 SHA-256 与 PRAGMA integrity_check 均为 ok", async () => {
    const dataRoot = join(root, "proj1", "data");
    const backupDir = join(root, "proj1", "backups");
    await mkdir(join(dataRoot, "db"), { recursive: true });
    await mkdir(join(dataRoot, "uploads", "nested"), { recursive: true });
    await writeFile(join(dataRoot, "config.txt"), "hello-backup-file\n", "utf8");
    await writeFile(join(dataRoot, "uploads", "a.txt"), "alpha", "utf8");
    await writeFile(join(dataRoot, "uploads", "nested", "b.txt"), "beta", "utf8");

    // 建真实 WAL 模式 SQLite 库并保留未 checkpoint 的 WAL 写入，验证在线热备一致性。
    const dbPath = join(dataRoot, "db", "app.db");
    const initDb = await execCmd("python3", [
      "-c",
      `import sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
conn.execute("PRAGMA journal_mode=WAL")
conn.execute("PRAGMA wal_autocheckpoint=0")
conn.execute("CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT)")
conn.execute("INSERT INTO items VALUES (1, 'from-wal-1'), (2, 'from-wal-2')")
conn.commit()
conn.close()`,
      dbPath,
    ]);
    expect(initDb.code, initDb.stderr).toBe(0);

    // 1. SQLite WAL 热备
    const dbOut = "20261206-043300-aaaa1111-app.db";
    const dbRes = await runScript(BACKUP_PATH_SCRIPT, [
      posix(dataRoot),
      posix(backupDir),
      "db",
      "db/app.db",
      dbOut,
    ]);
    expect(dbRes.code, dbRes.stderr).toBe(0);
    const dbParsed = parseBackupOutput(dbRes.stdout);
    expect(dbParsed.kind).toBe("ok");
    if (dbParsed.kind !== "ok") return;

    const backedDbPath = join(backupDir, dbOut);
    const backedDbBytes = await readFile(backedDbPath);
    expect(dbParsed.sizeBytes).toBe(backedDbBytes.length);
    expect(dbParsed.sha256).toBe(createHash("sha256").update(backedDbBytes).digest("hex"));

    const checkDb = await execCmd("python3", [
      "-c",
      `import sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
ic = conn.execute("PRAGMA integrity_check").fetchone()[0]
rows = conn.execute("SELECT id, val FROM items ORDER BY id").fetchall()
conn.close()
assert ic == "ok", f"integrity_check={ic}"
assert rows == [(1, "from-wal-1"), (2, "from-wal-2")], f"rows={rows}"
print("VERIFIED")`,
      backedDbPath,
    ]);
    expect(checkDb.code, checkDb.stderr).toBe(0);
    expect(checkDb.stdout.trim()).toBe("VERIFIED");

    // 2. 普通文件原子复制
    const fileOut = "20261206-043300-bbbb2222-config.txt";
    const fileRes = await runScript(BACKUP_PATH_SCRIPT, [
      posix(dataRoot),
      posix(backupDir),
      "file",
      "config.txt",
      fileOut,
    ]);
    expect(fileRes.code, fileRes.stderr).toBe(0);
    const fileParsed = parseBackupOutput(fileRes.stdout);
    expect(fileParsed.kind).toBe("ok");
    if (fileParsed.kind === "ok") {
      const content = await readFile(join(backupDir, fileOut), "utf8");
      expect(content).toBe("hello-backup-file\n");
      expect(fileParsed.sizeBytes).toBe(Buffer.byteLength(content));
    }

    // 3. 目录原子 tar.gz
    const dirOut = "20261206-043300-cccc3333-uploads.tar.gz";
    const dirRes = await runScript(BACKUP_PATH_SCRIPT, [
      posix(dataRoot),
      posix(backupDir),
      "dir",
      "uploads",
      dirOut,
    ]);
    expect(dirRes.code, dirRes.stderr).toBe(0);
    const dirParsed = parseBackupOutput(dirRes.stdout);
    expect(dirParsed.kind).toBe("ok");
    const extractDir = join(root, "extracted");
    await mkdir(extractDir, { recursive: true });
    const untar = await execCmd("tar", ["-xzf", join(backupDir, dirOut), "-C", extractDir]);
    expect(untar.code, untar.stderr).toBe(0);
    expect(await readFile(join(extractDir, "uploads", "nested", "b.txt"), "utf8")).toBe("beta");

    // 无残留 .tmp-* 文件
    const files = await readdir(backupDir);
    expect(files.filter((f) => f.startsWith(".tmp-"))).toEqual([]);
  }, 60_000);

  it("缺失路径回 SKIP、损坏库失败且 trap 清理 .tmp 且不删旧份；PRUNE_FILES_SCRIPT 仅删合法旧份", async () => {
    const dataRoot = join(root, "proj2", "data");
    const backupDir = join(root, "proj2", "backups");
    await mkdir(dataRoot, { recursive: true });
    await mkdir(backupDir, { recursive: true });
    await writeFile(join(backupDir, "keep-good.db"), "existing-good-backup", "utf8");

    // 缺失路径 -> SKIP missing，且保留既有备份
    const missingRes = await runScript(BACKUP_PATH_SCRIPT, [
      posix(dataRoot),
      posix(backupDir),
      "db",
      "nope/missing.db",
      "20261206-043300-dddd4444-missing.db",
    ]);
    expect(missingRes.code, missingRes.stderr).toBe(0);
    expect(parseBackupOutput(missingRes.stdout)).toEqual({ kind: "skipped", code: "missing" });
    expect((await stat(join(backupDir, "keep-good.db"))).size).toBeGreaterThan(0);

    // 损坏 SQLite 文件 -> 脚本非零退出、trap 清理 .tmp、旧份完好
    await writeFile(join(dataRoot, "broken.db"), "not-a-valid-sqlite-database", "utf8");
    const brokenRes = await runScript(BACKUP_PATH_SCRIPT, [
      posix(dataRoot),
      posix(backupDir),
      "db",
      "broken.db",
      "20261206-043300-eeee5555-broken.db",
    ]);
    expect(brokenRes.code).not.toBe(0);
    const afterBroken = await readdir(backupDir);
    expect(afterBroken).toEqual(["keep-good.db"]);

    // 权限不足（POSIX）-> FAIL permission
    if (process.platform !== "win32") {
      const locked = join(dataRoot, "locked.txt");
      await writeFile(locked, "secret", "utf8");
      await chmod(locked, 0o000);
      try {
        const permRes = await runScript(BACKUP_PATH_SCRIPT, [
          posix(dataRoot),
          posix(backupDir),
          "file",
          "locked.txt",
          "20261206-043300-ffff6666-locked.txt",
        ]);
        expect(permRes.code, permRes.stderr).toBe(0);
        expect(parseBackupOutput(permRes.stdout)).toEqual({ kind: "failed", code: "permission" });
      } finally {
        await chmod(locked, 0o644).catch(() => undefined);
      }
    }

    // 修剪脚本：拒绝路径穿越，只删合法文件名
    await writeFile(join(backupDir, "old-1.db"), "old1", "utf8");
    const badPrune = await runScript(PRUNE_FILES_SCRIPT, [posix(backupDir), "../escape.db"]);
    expect(badPrune.code).toBe(2);
    expect((await readdir(backupDir)).sort()).toEqual(["keep-good.db", "old-1.db"]);

    const okPrune = await runScript(PRUNE_FILES_SCRIPT, [posix(backupDir), "old-1.db"]);
    expect(okPrune.code, okPrune.stderr).toBe(0);
    expect(await readdir(backupDir)).toEqual(["keep-good.db"]);
  }, 60_000);
});
