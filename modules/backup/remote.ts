import { dataRootOf, projectDirOf } from "@nexus/deploy";

/**
 * 备份模块远端常量脚本与路径/输出纯函数（规格 BK-07、BK-08；设计 P3「远端热备脚本」）。
 * 零 sudo、零模板插值拼接路径、所有参数经位置参数 "$1".."$5" 传入；
 * 临时文件一律写 <backupDir>/.tmp-<outName> 并挂 EXIT trap 清理，失败绝不留半成品。
 */

export { dataRootOf, projectDirOf };

export const BACKUP_DIR_NAME = "backups";
export const SCRIPT_ARG0 = "nexus-backup";

/** 远端备份归档目录：`<appRoot>/<projectId>/backups`（与 data/、releases/ 并列，发布轮换不碰它）。 */
export function backupDirOf(appRoot: string, projectId: string): string {
  return `${projectDirOf(appRoot, projectId)}/${BACKUP_DIR_NAME}`;
}

/** 仅允许安全的文件基名：以字母数字开头，只含 [A-Za-z0-9._-]，绝不含路径分隔符或 ..。 */
const SAFE_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

export function isSafeFileName(name: string): boolean {
  return SAFE_FILE_NAME.test(name) && !name.includes("..");
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatStamp(at: Date): string {
  return (
    `${String(at.getUTCFullYear())}${pad2(at.getUTCMonth() + 1)}${pad2(at.getUTCDate())}` +
    `-${pad2(at.getUTCHours())}${pad2(at.getUTCMinutes())}${pad2(at.getUTCSeconds())}`
  );
}

/**
 * 生成安全的备份产物文件名（仅 basename，规格 BK-04、设计 P3）：
 * `<YYYYMMDD-HHMMSS>-<8位唯一后缀>-<安全基名>[.tar.gz]`，只含 [A-Za-z0-9._-]。
 */
export function formatBackupFileName(
  at: Date,
  declaredPath: string,
  targetKind: "db" | "file" | "dir",
  uniqueId: string,
): string {
  const rawBase = declaredPath.split("/").filter(Boolean).at(-1) ?? "data";
  let cleaned = rawBase
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/\.{2,}/g, "_")
    .replace(/^[._-]+/, "");
  if (cleaned === "") cleaned = "data";
  if (cleaned.length > 64) cleaned = cleaned.slice(0, 64);
  const tag = uniqueId.replace(/[^A-Za-z0-9]/g, "").slice(0, 8) || "00000000";
  const suffix = targetKind === "dir" ? ".tar.gz" : "";
  const candidate = `${formatStamp(at)}-${tag}-${cleaned}${suffix}`;
  return isSafeFileName(candidate) ? candidate : `${formatStamp(at)}-${tag}-data${suffix}`;
}

/**
 * 远端单路径热备脚本（规格 BK-07）：
 * 位置参数：$1=dataRoot $2=backupDir $3=targetKind(db|file|dir) $4=declaredPath $5=outFileName
 * 成功打印 `OK\t<bytes>\t<sha256>`；路径确实不存在打印 `SKIP\tmissing`；
 * 权限/类型/工具缺失等可控错误打印 `FAIL\t<code>`；底层命令失败非零退出且 trap 清理临时文件。
 */
export const BACKUP_PATH_SCRIPT = String.raw`set -eu
DATA_ROOT="$1"
BACKUP_DIR="$2"
KIND="$3"
REL="$4"
OUT_NAME="$5"
SRC="$DATA_ROOT/$REL"
TMP=""
trap 'if [ -n "$TMP" ]; then rm -f -- "$TMP"; fi' EXIT

nexus_enterable() {
  d=$(dirname -- "$1")
  while [ ! -e "$d" ]; do
    parent=$(dirname -- "$d")
    if [ "$parent" = "$d" ]; then break; fi
    d="$parent"
  done
  [ ! -d "$d" ] || [ -x "$d" ]
}

case "$OUT_NAME" in
  ""|*/*|*..*|*"'"*)
    printf 'FAIL\tinvalid_name\n'
    exit 0
    ;;
esac

if [ ! -e "$SRC" ]; then
  if nexus_enterable "$SRC"; then
    printf 'SKIP\tmissing\n'
    exit 0
  else
    printf 'FAIL\tpermission\n'
    exit 0
  fi
fi

if [ ! -r "$SRC" ] || ! nexus_enterable "$SRC"; then
  printf 'FAIL\tpermission\n'
  exit 0
fi

if [ "$KIND" = "dir" ]; then
  if [ ! -d "$SRC" ]; then
    printf 'FAIL\tkind_mismatch\n'
    exit 0
  fi
  if [ ! -x "$SRC" ]; then
    printf 'FAIL\tpermission\n'
    exit 0
  fi
else
  if [ -d "$SRC" ]; then
    printf 'FAIL\tkind_mismatch\n'
    exit 0
  fi
fi

mkdir -p -- "$BACKUP_DIR"
TMP="$BACKUP_DIR/.tmp-$OUT_NAME"
rm -f -- "$TMP"

case "$KIND" in
  db)
    if command -v python3 >/dev/null 2>&1; then
      python3 -c 'import sqlite3, sys
s = sqlite3.connect(sys.argv[1], timeout=30.0)
d = sqlite3.connect(sys.argv[2])
try:
    s.backup(d)
finally:
    d.close()
    s.close()
' "$SRC" "$TMP"
    elif command -v sqlite3 >/dev/null 2>&1; then
      case "$TMP" in
        *"'"*)
          printf 'FAIL\tinvalid_name\n'
          exit 0
          ;;
      esac
      sqlite3 "$SRC" ".backup '$TMP'"
    else
      printf 'FAIL\tno_sqlite_tool\n'
      exit 0
    fi
    ;;
  file)
    cp -p -- "$SRC" "$TMP"
    ;;
  dir)
    tar -C "$(dirname -- "$SRC")" -czf "$TMP" -- "$(basename -- "$SRC")"
    ;;
  *)
    printf 'FAIL\tinvalid_kind\n'
    exit 0
    ;;
esac

SIZE=$(stat -Lc %s -- "$TMP" 2>/dev/null || stat -Lf %z -- "$TMP" 2>/dev/null || wc -c < "$TMP" | tr -d '[:space:]')
if command -v sha256sum >/dev/null 2>&1; then
  HASH=$(sha256sum -- "$TMP" | cut -d' ' -f1)
elif command -v shasum >/dev/null 2>&1; then
  HASH=$(shasum -a 256 -- "$TMP" | cut -d' ' -f1)
elif command -v python3 >/dev/null 2>&1; then
  HASH=$(python3 -c 'import hashlib, sys
h = hashlib.sha256()
with open(sys.argv[1], "rb") as f:
    for chunk in iter(lambda: f.read(65536), b""):
        h.update(chunk)
print(h.hexdigest())
' "$TMP")
else
  printf 'FAIL\tno_hash_tool\n'
  exit 0
fi

if [ -z "$SIZE" ] || [ -z "$HASH" ]; then
  printf 'FAIL\tverify_failed\n'
  exit 0
fi

mv -f -- "$TMP" "$BACKUP_DIR/$OUT_NAME"
TMP=""
printf 'OK\t%s\t%s\n' "$SIZE" "$HASH"`;

/**
 * 远端旧份修剪脚本（规格 BK-08）：
 * 位置参数：$1=backupDir，$2..$N=仅 basename 的待删文件名；仅在数据库已落 retained 后调用。
 */
export const PRUNE_FILES_SCRIPT = String.raw`set -eu
BACKUP_DIR="$1"
shift
for f in "$@"; do
  case "$f" in
    ""|*/*|*..*)
      printf 'ERR\tinvalid_name\n' >&2
      exit 2
      ;;
  esac
  rm -f -- "$BACKUP_DIR/$f"
done
printf 'OK\t%s\n' "$#"`;

export function remoteCommand(script: string, ...args: string[]): string[] {
  return ["sh", "-c", script, SCRIPT_ARG0, ...args];
}

export function scriptOf(command: readonly string[]): "backup" | "prune" | undefined {
  if (command[1] !== "-c" || command[3] !== SCRIPT_ARG0) return undefined;
  if (command[2] === BACKUP_PATH_SCRIPT) return "backup";
  if (command[2] === PRUNE_FILES_SCRIPT) return "prune";
  return undefined;
}

export type ParsedBackupOutput =
  | { kind: "ok"; sizeBytes: number; sha256: string }
  | { kind: "skipped"; code: "missing" }
  | { kind: "failed"; code: string };

const SHA256_RE = /^[0-9a-f]{64}$/i;
const DIGITS_RE = /^\d+$/;

/** 解析 BACKUP_PATH_SCRIPT 的标准输出；不合规输出一律归为 invalid_output（不外泄原文）。 */
export function parseBackupOutput(stdout: string): ParsedBackupOutput {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const last = lines.at(-1);
  if (last === undefined) return { kind: "failed", code: "invalid_output" };
  const parts = last.split("\t");
  if (parts[0] === "OK" && parts.length === 3) {
    const rawSize = parts[1] ?? "";
    const rawHash = parts[2] ?? "";
    if (!DIGITS_RE.test(rawSize) || !SHA256_RE.test(rawHash)) {
      return { kind: "failed", code: "invalid_output" };
    }
    const sizeBytes = Number(rawSize);
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
      return { kind: "failed", code: "invalid_output" };
    }
    return { kind: "ok", sizeBytes, sha256: rawHash.toLowerCase() };
  }
  if (parts[0] === "SKIP" && parts[1] === "missing") {
    return { kind: "skipped", code: "missing" };
  }
  if (parts[0] === "FAIL" && parts[1] !== undefined && /^[a-z0-9_]+$/.test(parts[1])) {
    return { kind: "failed", code: parts[1] };
  }
  return { kind: "failed", code: "invalid_output" };
}

/** 按新到旧列表选出超出保留份数 keepCount 的待修剪产物（纯函数，规格 BK-08）。 */
export function selectArtifactsToPrune<T>(
  retainedNewestFirst: readonly T[],
  keepCount: number,
): T[] {
  const limit = Math.max(1, Math.floor(keepCount));
  return retainedNewestFirst.slice(limit);
}
