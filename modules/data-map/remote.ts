import { DATA_DIR_NAME, dataRootOf, projectDirOf } from "@nexus/deploy";

/**
 * 数据地图在服务器上跑的两支只读脚本、数据根目录的拼法、命令的拼法（设计 13「量服务器上的文件」「数据根目录」，2026-12-04 T-0097）。
 * 全是常量和纯函数，本模块和假的数据服务器共用：假件按常量认命令、照脚本的规矩演回应，测试按常量断言「没有写操作」。
 *
 * 每条命令都是 `["sh", "-c", <常量脚本>, "nexus-data-map", <参数…>]`：nexus-data-map 是 `$0`，参数是 `"$1"`、`"$2"`…，
 * 执行器再给每个参数按远端 shell 的规则加引号（同发布模块「远端命令的形状」）。脚本里没有一处把参数拼进源码，
 * 声明的路径进不了 shell 的语法位（规格 DM-33）。工具只用 POSIX 一定会有的 stat、du、grep、cut、tr、basename、dirname
 * （`stat -L -c`、`du -k` GNU 和 BusyBox 都认），不做探健康那样的三级回退（裁决 7）。全程零提权、不写服务器上的任何东西。
 * 脚本用 String.raw 写：反斜杠原样留给远端的 shell；里面不出现 `${`（模板插值），参数的拆分交给 cut、basename。
 */

export { DATA_DIR_NAME, dataRootOf, projectDirOf };

/**
 * 量文件（规格 DM-32 到 DM-34）。参数：每个落点一组——数据根目录、条数，随后每条两个：kind、相对路径。
 * 每条路径回一行十三格（制表符隔开）：
 *   组号  条号  状态  是不是目录  字节  修改时刻  预写日志大小  预写日志时刻  共享内存大小  共享内存时刻  回滚日志大小  回滚日志时刻  原因
 * 状态三值：present、missing、unreadable（量不到：权限不够、命令出错——和「不存在」是两回事）。
 * 判法（2026-12-04 拿真脚本对真目录跑出来的，探测测试 data-map-probe）：
 *   在（test -e）但读不了（test -r）、或在但最近的在的祖先目录进不去 → unreadable + permission（stat 只要父目录可进就量得出大小，
 *   所以「大小量得出」不等于「读得了」，不能拿 stat 成不成判在不在）；
 *   不在：祖先目录进得去才是 missing，进不去分不出「不在」和「量不到」→ unreadable + permission（父目录自己不在就往上找最近的在的那一层；
 *   最近的在的祖先不是目录——上一级是个普通文件——这条路径不可能在，也是 missing，2026-12-04 审查 D-03）；
 *   在、读得了但 stat 没回 → unreadable + other。认的是 test 的结果，不认 stat 的报错原文：那句话随服务器的语言变。
 * 目录只报它自己的修改时刻，不递归量体积（字节那格是空）；名字像库文件的另看三个侧车，在就给大小和时刻，不在是空格。
 * 大小和时刻量的是链接指向的目标（`stat -L`，2026-12-04 审查 D-01）：GNU 的 stat 不带 -L 量的是链接自己——大小是目标路径那串字符的
 * 长度、时刻是建链接的那一刻；把库文件挪到别的卷、原地留一个链接是常见的运维做法，这种落点上的「多大、多久前改过」会一直是错的。
 * 同一支脚本里 test -e、test -r、-d 都跟链接，只有 stat 要明说。侧车和主文件走同两个函数。
 * 某条路径不在、量不到都是结果，脚本照常退出 0；脚本自己没跑成才非零。
 */
export const MEASURE_SCRIPT = String.raw`nexus_row() {
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$@"
}
nexus_size() {
  stat -L -c '%s %Y' "$1" 2>/dev/null | cut -d' ' -f 1
}
nexus_mtime() {
  stat -L -c '%s %Y' "$1" 2>/dev/null | cut -d' ' -f 2
}
nexus_enterable() {
  d=$(dirname "$1")
  while [ ! -e "$d" ]; do d=$(dirname "$d"); done
  [ ! -d "$d" ] || [ -x "$d" ]
}
g=0
while [ "$#" -ge 2 ]; do
  root="$1"; count="$2"; shift 2
  i=0
  while [ "$i" -lt "$count" ]; do
    kind="$1"; rel="$2"; shift 2
    p="$root/$rel"
    if [ ! -e "$p" ]; then
      if nexus_enterable "$p"; then
        nexus_row "$g" "$i" missing "" "" "" "" "" "" "" "" "" ""
      else
        nexus_row "$g" "$i" unreadable "" "" "" "" "" "" "" "" "" permission
      fi
    elif [ ! -r "$p" ] || ! nexus_enterable "$p"; then
      nexus_row "$g" "$i" unreadable "" "" "" "" "" "" "" "" "" permission
    elif [ -z "$(nexus_size "$p")" ] || [ -z "$(nexus_mtime "$p")" ]; then
      nexus_row "$g" "$i" unreadable "" "" "" "" "" "" "" "" "" other
    else
      size=$(nexus_size "$p")
      mtime=$(nexus_mtime "$p")
      if [ -d "$p" ]; then isdir=dir; size=""; else isdir=file; fi
      wal=""; walat=""; shm=""; shmat=""; journal=""; journalat=""
      case "$rel" in
        *.db|*.sqlite|*.sqlite3|*.db3)
          wal=$(nexus_size "$p-wal"); walat=$(nexus_mtime "$p-wal")
          shm=$(nexus_size "$p-shm"); shmat=$(nexus_mtime "$p-shm")
          journal=$(nexus_size "$p-journal"); journalat=$(nexus_mtime "$p-journal")
          ;;
      esac
      nexus_row "$g" "$i" present "$isdir" "$size" "$mtime" "$wal" "$walat" "$shm" "$shmat" "$journal" "$journalat" ""
    fi
    i=$((i + 1))
  done
  g=$((g + 1))
done`;

/**
 * 完整性检查（规格 DM-40 到 DM-42）：看正在跑的发布目录（「当前」指向的那个）的顶层。
 * 参数：应用根目录、阈值字节、封顶字节、白名单（LIST_SEPARATOR 隔开），随后每个落点一组——工程编号、代码里的名字（同法隔开）。
 * 对每个落点：「当前」不在回一行 `组号 nocurrent`；在就看顶层：是目录、不是符号链接、名字不在白名单、也不在代码里的名字里的，
 * du -sk 一次，超过封顶按封顶记、达到阈值才回一行 `组号 finding 名字 字节`；单个目录量不到回一行 `组号 unreadable 名字`；
 * 名字带控制字符（制表符、换行……）的目录不量、回一行名字空着的 `组号 unreadable`（2026-12-04 审查 D-02：这种名字进了
 * finding 那一行会把行搅乱，平台上整行读不懂、那个目录悄悄不见了）。
 * 不跟随符号链接：顶层是链接的跳过，du 自己也不跟。量的是服务器上的发布目录，不量仓库（规格裁决题 6）。
 * 清单用一个字节的分隔符传、脚本里换成行再逐行比（设计 13 写的是换行隔开）：带换行的参数在 Windows 的 MSYS 外壳上会被拆成
 * 几个参数（2026-12-04 实弹），Linux 的 ssh 不拆，但真脚本要在开发机上也对得上真目录跑得通，就用 \037（名字里本来不许有控制字符）。
 */
export const AUDIT_SCRIPT = String.raw`nexus_listed() {
  printf '%s' "$2" | tr '\037' '\n' | grep -Fxq -- "$1"
}
app="$1"; threshold="$2"; cap="$3"; whitelist="$4"; shift 4
n=0
while [ "$#" -ge 2 ]; do
  pid="$1"; names="$2"; shift 2
  cur="$app/$pid/current"
  if [ ! -e "$cur" ]; then
    printf '%s\tnocurrent\n' "$n"
  elif [ ! -r "$cur" ] || [ ! -x "$cur" ]; then
    printf '%s\tunreadable\t\n' "$n"
  else
    for e in "$cur"/* "$cur"/.*; do
      name=$(basename "$e")
      case "$name" in "."|"..") continue ;; esac
      [ -L "$e" ] && continue
      [ -d "$e" ] || continue
      if [ "$(printf '%s' "$name" | tr -d '[:cntrl:]')" != "$name" ]; then
        printf '%s\tunreadable\t\n' "$n"
        continue
      fi
      if nexus_listed "$name" "$whitelist"; then continue; fi
      if nexus_listed "$name" "$names"; then continue; fi
      if kb=$(du -sk "$e" 2>/dev/null); then
        kb=$(printf '%s\n' "$kb" | cut -f 1)
        bytes=$((kb * 1024))
        [ "$bytes" -gt "$cap" ] && bytes="$cap"
        [ "$bytes" -ge "$threshold" ] && printf '%s\tfinding\t%s\t%s\n' "$n" "$name" "$bytes"
      else
        printf '%s\tunreadable\t%s\n' "$n" "$name"
      fi
    done
  fi
  n=$((n + 1))
done`;

/** 审计命令里两张清单（白名单、代码里的名字）各项之间的分隔符：一个字节的「单元分隔符」，脚本里换成行再比。 */
export const LIST_SEPARATOR = "\u001f";

/**
 * 白名单（规格 DM-41 的十二个名字，初值）：都是代码和工具自己的产物（版本库、依赖、构建产物、缓存），审计时不算长出来的东西。
 * 由平台当参数交给脚本；补名字只改这一处常量。
 */
export const AUDIT_WHITELIST: readonly string[] = [
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  "dist",
  "build",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".idea",
  ".vscode",
];

/** 封顶是阈值的四倍（规格 DM-41 勘误：du 量到一半停不了，封顶的是记下的结果）。 */
export const AUDIT_CAP_MULTIPLIER = 4;

/** 远端命令里 `$0` 的名字：执行器看到的命令是 [sh, -c, 脚本, nexus-data-map, 参数…]。 */
export const SCRIPT_ARG0 = "nexus-data-map";

/** 拼一条远端命令：`[sh, -c, 脚本, nexus-data-map, 参数…]`（两支都是 POSIX sh）。 */
export function remoteCommand(script: string, ...args: string[]): string[] {
  return ["sh", "-c", script, SCRIPT_ARG0, ...args];
}

/** 一条命令是不是本模块的脚本、是哪一支；不是回 undefined。按脚本原文的同一性认（同发布模块 scriptOf）。 */
export function scriptOf(command: readonly string[]): "measure" | "audit" | undefined {
  if (command[1] !== "-c" || command[3] !== SCRIPT_ARG0) return undefined;
  if (command[2] === MEASURE_SCRIPT) return "measure";
  if (command[2] === AUDIT_SCRIPT) return "audit";
  return undefined;
}
