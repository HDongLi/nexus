import { describe, expect, it } from "vitest";
import {
  BACKUP_PATH_SCRIPT,
  PRUNE_FILES_SCRIPT,
  backupDirOf,
  formatBackupFileName,
  isSafeFileName,
  parseBackupOutput,
  remoteCommand,
  scriptOf,
  selectArtifactsToPrune,
} from "./remote.ts";

describe("远端脚本静态安全断言（规格 BK-07、BK-08）", () => {
  for (const [name, script] of [
    ["BACKUP_PATH_SCRIPT", BACKUP_PATH_SCRIPT],
    ["PRUNE_FILES_SCRIPT", PRUNE_FILES_SCRIPT],
  ] as const) {
    it(`${name}：零 sudo、零模板插值、零 rm -rf`, () => {
      expect(script).not.toMatch(/\bsudo\b/i);
      expect(script).not.toContain("${");
      expect(script).not.toMatch(/\brm\s+-[a-z]*r/i);
    });
  }

  it("BACKUP_PATH_SCRIPT 经位置参数传参、有 EXIT trap 清理临时文件、仅写向 $BACKUP_DIR", () => {
    expect(BACKUP_PATH_SCRIPT).toContain('DATA_ROOT="$1"');
    expect(BACKUP_PATH_SCRIPT).toContain('BACKUP_DIR="$2"');
    expect(BACKUP_PATH_SCRIPT).toContain('KIND="$3"');
    expect(BACKUP_PATH_SCRIPT).toContain('REL="$4"');
    expect(BACKUP_PATH_SCRIPT).toContain('OUT_NAME="$5"');
    expect(BACKUP_PATH_SCRIPT).toContain(
      'trap \'if [ -n "$TMP" ]; then rm -f -- "$TMP"; fi\' EXIT',
    );
    expect(BACKUP_PATH_SCRIPT).toContain('TMP="$BACKUP_DIR/.tmp-$OUT_NAME"');
    expect(BACKUP_PATH_SCRIPT).toContain('mv -f -- "$TMP" "$BACKUP_DIR/$OUT_NAME"');
    expect(BACKUP_PATH_SCRIPT).toContain("sqlite3.connect");
    expect(BACKUP_PATH_SCRIPT).toContain(".backup");
  });

  it("PRUNE_FILES_SCRIPT 校验文件名不含路径分隔符与 .. 后再删除", () => {
    expect(PRUNE_FILES_SCRIPT).toContain('BACKUP_DIR="$1"');
    expect(PRUNE_FILES_SCRIPT).toContain('""|*/*|*..*)');
    expect(PRUNE_FILES_SCRIPT).toContain('rm -f -- "$BACKUP_DIR/$f"');
  });

  it("scriptOf 按脚本常量精确识别，其他命令回 undefined", () => {
    expect(scriptOf(remoteCommand(BACKUP_PATH_SCRIPT, "a", "b", "db", "c", "d"))).toBe("backup");
    expect(scriptOf(remoteCommand(PRUNE_FILES_SCRIPT, "/srv/p/backups", "f1"))).toBe("prune");
    expect(scriptOf(["sh", "-c", "echo hi", "nexus-backup"])).toBeUndefined();
    expect(scriptOf(["sh", "-c", BACKUP_PATH_SCRIPT, "other-arg0"])).toBeUndefined();
  });
});

describe("远端备份目录与文件名纯函数（规格 BK-04、BK-07）", () => {
  const projectId = "11111111-1111-4111-8111-111111111111";

  it("backupDirOf 落在 <appRoot>/<projectId>/backups 并校验输入", () => {
    expect(backupDirOf("/srv/apps", projectId)).toBe(`/srv/apps/${projectId}/backups`);
    expect(() => backupDirOf("/srv/apps/../etc", projectId)).toThrow();
    expect(() => backupDirOf("/srv/apps", "not-a-uuid")).toThrow();
  });

  it("formatBackupFileName 只含安全字符、dir 带 .tar.gz、永不含目录分隔符", () => {
    const at = new Date("2026-12-06T04:33:05.000Z");
    const dbName = formatBackupFileName(
      at,
      "data/app.db",
      "db",
      "abcdef12-3456-4789-8000-000000000000",
    );
    expect(dbName).toBe("20261206-043305-abcdef12-app.db");
    expect(isSafeFileName(dbName)).toBe(true);

    const dirName = formatBackupFileName(
      at,
      "files/pdfs",
      "dir",
      "12345678-0000-4000-8000-000000000000",
    );
    expect(dirName).toBe("20261206-043305-12345678-pdfs.tar.gz");
    expect(isSafeFileName(dirName)).toBe(true);

    const weird = formatBackupFileName(at, "nested/..weird name!.bin", "file", "9999aaaa");
    expect(isSafeFileName(weird)).toBe(true);
    expect(weird).not.toContain("/");
    expect(weird).not.toContain("..");

    expect(isSafeFileName("../escape")).toBe(false);
    expect(isSafeFileName("sub/file.db")).toBe(false);
    expect(isSafeFileName(".hidden")).toBe(false);
    expect(isSafeFileName("")).toBe(false);
  });
});

describe("parseBackupOutput 与保留轮换纯函数（规格 BK-07、BK-08）", () => {
  const hash = "a".repeat(64);

  it("表驱动解析 OK / SKIP / FAIL / 非法输出", () => {
    expect(parseBackupOutput(`OK\t4096\t${hash}\n`)).toEqual({
      kind: "ok",
      sizeBytes: 4096,
      sha256: hash,
    });
    expect(parseBackupOutput(`OK\t0\t${"A".repeat(64)}\n`)).toEqual({
      kind: "ok",
      sizeBytes: 0,
      sha256: hash,
    });
    expect(parseBackupOutput("SKIP\tmissing\n")).toEqual({ kind: "skipped", code: "missing" });
    expect(parseBackupOutput("FAIL\tpermission\n")).toEqual({ kind: "failed", code: "permission" });
    expect(parseBackupOutput("FAIL\tkind_mismatch\n")).toEqual({
      kind: "failed",
      code: "kind_mismatch",
    });

    for (const bad of [
      "",
      "garbage /srv/secret/path",
      `OK\t-1\t${hash}`,
      `OK\t123\tshort`,
      `OK\t123`,
      "FAIL\t/etc/passwd",
    ]) {
      expect(parseBackupOutput(bad), bad).toEqual({ kind: "failed", code: "invalid_output" });
    }
  });

  it("selectArtifactsToPrune 保留最新 keepCount 份，返回其余旧份", () => {
    expect(selectArtifactsToPrune(["n3", "n2", "n1"], 2)).toEqual(["n1"]);
    expect(selectArtifactsToPrune(["n2", "n1"], 2)).toEqual([]);
    expect(selectArtifactsToPrune(["n1"], 2)).toEqual([]);
    expect(selectArtifactsToPrune(["n4", "n3", "n2", "n1"], 1)).toEqual(["n3", "n2", "n1"]);
    expect(selectArtifactsToPrune(["n3", "n2", "n1"], 0)).toEqual(["n2", "n1"]);
  });
});
