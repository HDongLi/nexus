/**
 * 远端命令的形状（设计 06b「远端命令的形状」，2026-11-30）：远端路径、十一支脚本的常量、命令的拼法。
 * 全是常量和纯函数，本模块和假服务器共用：假服务器按常量认命令，测试按常量断言「没有写操作」。
 *
 * 每条命令都是 `[sh 或 bash, "-c", <常量脚本>, "nexus-deploy", <参数…>]`：nexus-deploy 是 `$0`，参数是 `"$1"`、`"$2"`…，
 * 执行器再给每个参数按远端 shell 的规则加引号（服务器模块的 quoteForRemoteShell）。
 * 脚本里没有一处把参数拼进源码，所以声明里的命令、应用根目录都进不了 shell 的语法位。
 * 单元测试钉住每一支：rm -rf 只出现在收尾和丢弃两支、没有 sudo、参数只经 "$n"、没有表里没说的写操作。
 *
 * 探健康的两支（STATUS、HEALTH）用 bash 起：第三级回退的 /dev/tcp 是 bash 的内建，dash 没有；
 * 信创环境（麒麟加鲲鹏）缺省未必有 curl，bash 一定有（裁决第 3 题）。其余九支是 POSIX sh。
 * 脚本用 String.raw 写：反斜杠原样留给远端的 shell；里面不出现 `${`，免得被当成模板插值。
 */

/** 工程编号、发布编号都是编号的形状，纯函数先校验再用。 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** 应用根目录：`/` 开头，只许字母数字和 `._-/`，不含 `..`（服务器模块已收窄过，这里再判一遍）。 */
const APP_ROOT = /^\/(?:[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)?$/;

/**
 * 数据根目录在工程目录里的那一段（设计 13「数据根目录」，2026-12-04 T-0097）：和 `releases` 并列的一层 `data`。
 * 发布换了它不换；声明的数据路径相对它解析（规格 DM-14）。式子只写在这一处：取码一步建它、服务单元把它交给应用、
 * 数据地图模块量它，三处都从 `dataRootOf` 拿。
 */
export const DATA_DIR_NAME = "data";

/** 数据根目录：`<appRoot>/<projectId>/data`。应用根目录和工程编号先过 projectDirOf 的校验。 */
export function dataRootOf(appRoot: string, projectId: string): string {
  return `${projectDirOf(appRoot, projectId)}/${DATA_DIR_NAME}`;
}

/** 远端路径只由三样拼成：应用根目录、工程编号、发布编号（都在本机校验过，到了服务器上不再拼别的）。 */
export interface RemotePaths {
  /** `<appRoot>/<projectId>` */
  projectDir: string;
  /** `<appRoot>/<projectId>/data`：数据根目录，发布目录之外（设计 13）。 */
  dataRoot: string;
  /** `<appRoot>/<projectId>/releases/<releaseId>/`：发布目录，建好后不再改。 */
  releaseDir: string;
  /** 上传的中转包：解开核对后删。 */
  incomingPath: string;
  /** 「当前」链接的全路径。 */
  currentLink: string;
  /** 「当前」的相对目标：`releases/<releaseId>`。 */
  currentTarget: string;
  /** 用户级的服务单元在服务器上的位置；$HOME 在服务器上解析。 */
  unitFile: string;
  unitName: string;
}

/** 服务器上用户级单元的目录（裁决第 2 题：用户级、零提权、要 linger）。 */
export const USER_UNIT_DIR = "$HOME/.config/systemd/user";

export function projectDirOf(appRoot: string, projectId: string): string {
  if (!APP_ROOT.test(appRoot) || appRoot.includes("..")) {
    throw new Error("应用根目录不合成式");
  }
  if (!UUID.test(projectId)) throw new Error("工程编号不合成式");
  return appRoot === "/" ? `/${projectId}` : `${appRoot}/${projectId}`;
}

export function unitNameOf(projectId: string): string {
  return `nexus-app-${projectId.replace(/[^A-Za-z0-9]/g, "").slice(0, 8)}.service`;
}

export function remotePaths(appRoot: string, projectId: string, releaseId: string): RemotePaths {
  const projectDir = projectDirOf(appRoot, projectId);
  if (!UUID.test(releaseId)) throw new Error("发布编号不合成式");
  const unitName = unitNameOf(projectId);
  return {
    projectDir,
    dataRoot: dataRootOf(appRoot, projectId),
    releaseDir: `${projectDir}/releases/${releaseId}`,
    incomingPath: `${projectDir}/releases/${releaseId}.incoming`,
    currentLink: `${projectDir}/current`,
    currentTarget: `releases/${releaseId}`,
    unitFile: `${USER_UNIT_DIR}/${unitName}`,
    unitName,
  };
}

/** ssh 的非交互会话里没有这个变量，用户级的 systemctl 连不上它自己的总线：三条 systemctl 前面都带这一句。 */
const XDG = 'export XDG_RUNTIME_DIR="/run/user/$(id -u)"';

export const MKDIR_SCRIPT = String.raw`set -e
mkdir -p -- "$1"`;

/** 核对中转包的散列、解到发布目录、确认声明文件在、删中转包。参数：发布目录、中转包、期望的散列。 */
export const FETCH_SCRIPT = String.raw`set -e
[ -f "$2" ] || { echo "nexus-fetch: package missing" >&2; exit 3; }
echo "$3  $2" | sha256sum -c - >/dev/null 2>&1 || { echo "nexus-fetch: checksum mismatch" >&2; exit 4; }
mkdir -p -- "$1"
tar -xf "$2" -C "$1"
[ -f "$1/nexus.deploy.json" ] || { echo "nexus-fetch: declaration not in package" >&2; exit 5; }
rm -f -- "$2"`;

/** 进一个目录执行一条命令（构建、列出迁移、执行迁移共用）。参数：目录、命令。命令是数据，经 "$2" 交给 sh -c。 */
export const STEP_SCRIPT = String.raw`cd -- "$1" && exec sh -c "$2"`;

/**
 * 切换：新建一个临时链接，再把它一次改名成 current。碰「当前」的只有最后那一次改名。参数：工程目录、相对目标。
 * ln 之前先删掉残留的 current.next（审查 06b 的观察，2026-12-01）：平台死在 ln 和 mv 两步之间会留下它，
 * 而 POSIX 上 ln -s 目标已存在就拒绝——不删的话这一台以后每一次切换都失败，回退也失败，直到有人上机删掉它。
 */
export const SWITCH_SCRIPT = String.raw`set -e
rm -f -- "$1/current.next"
ln -s -- "$2" "$1/current.next"
mv -T -- "$1/current.next" "$1/current"`;

/** 切换之前失败时删掉这次的发布目录（连同可能剩下的中转包）。参数：发布目录。 */
export const DISCARD_SCRIPT = String.raw`rm -rf -- "$1"
rm -f -- "$1.incoming"`;

/**
 * 探一次健康路径：先回响应的正文，最后一行是状态码（没人应答回 000）。三级回退：curl、wget、bash 的 /dev/tcp，
 * 三级的次序一样；读的人取最后一行当状态码、其余当正文。两个参数是函数自己的：端口、健康路径。
 * 2026-11-30 真机实弹：原先注释写「第一行是状态码」、读的人也取第一行，可 curl 的 -w 是接在正文后面写的——
 * 健康接口一有正文，取到的第一行就是正文，58 秒内永远判不成，真机上的发布全败在健康检查这一步
 * （假服务器不走这段脚本，本机和持续集成都绿）。
 */
export const PROBE_PRELUDE = String.raw`nexus_probe() {
  url="http://127.0.0.1:$1$2"
  if command -v curl >/dev/null 2>&1; then
    curl -s -m 2 -w '\n%{http_code}' "$url" 2>/dev/null
    return 0
  fi
  if command -v wget >/dev/null 2>&1; then
    if body=$(wget -q -T 2 -O - "$url" 2>/dev/null); then printf '%s\n200\n' "$body"; return 0; fi
    code=$(wget -S -T 2 -O /dev/null "$url" 2>&1 | sed -n 's/^  HTTP\/[^ ]* \([0-9][0-9][0-9]\).*/\1/p' | tail -n 1)
    [ -n "$code" ] || code=000
    printf '%s\n' "$code"
    return 0
  fi
  raw=$(bash -c 'exec 3<>"/dev/tcp/127.0.0.1/$1" || exit 1; printf "GET %s HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n" "$2" >&3; cat <&3' probe "$1" "$2") || raw=
  printf '%s\n' "$raw" | sed '1,/^[[:space:]]*$/d'
  code=$(printf '%s\n' "$raw" | sed -n '1s/^HTTP\/[^ ]* \([0-9][0-9][0-9]\).*/\1/p')
  [ -n "$code" ] || code=000
  printf '%s\n' "$code"
}
# 健康响应里自报的版本：JSON 顶层键 version 的字符串值（一段 sed；嵌套对象里也有 version 时取到的未必是顶层）。
nexus_version() {
  sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1
}`;

/** XDG 那一句带 `$(id -u)`：写在 String.raw 的源码里先用占位符占着，拼成品时再换上去。 */
const XDG_PLACEHOLDER = "@@XDG@@";

/**
 * 把一段文本写进用户级的单元目录：已有一模一样的就不动，回 unchanged；不同才换、daemon-reload、enable，回 written。
 * 参数：单元名、单元全文。$(cat …) 会去掉末尾的换行，所以单元全文不带末尾的换行。
 * 先把已有的读进变量再比较、不写成嵌套引号：静态检查「参数只经 "$n"」认得出嵌套引号里的引号状态，脚本也更直白。
 */
const UNIT_SOURCE = String.raw`set -e
@@XDG@@
dir="$HOME/.config/systemd/user"
mkdir -p -- "$dir"
existing=
[ -f "$dir/$1" ] && existing=$(cat -- "$dir/$1")
if [ "$existing" = "$2" ]; then echo unchanged; exit 0; fi
printf '%s\n' "$2" >"$dir/$1.nexus-tmp"
mv -f -- "$dir/$1.nexus-tmp" "$dir/$1"
systemctl --user daemon-reload
systemctl --user enable -- "$1"
echo written`;

/** 重启这个工程的服务。参数：单元名。 */
const RESTART_SOURCE = String.raw`set -e
@@XDG@@
systemctl --user restart -- "$1"`;

/**
 * 探测一轮：对这台服务器上每条可探的绑定问 `systemctl --user is-active`、`is-enabled`，探健康路径，
 * 每行回 `序号、活性、自启、状态码、版本`（制表符隔开）。参数：每个绑定一组三个——单元名、端口、健康路径。
 * 活性、自启问不出来（连不上用户级的总线）时那两格是空的。
 */
const STATUS_SOURCE = String.raw`PROBE_PRELUDE
@@XDG@@
n=0
while [ "$#" -ge 3 ]; do
  active=$(systemctl --user is-active -- "$1" 2>/dev/null)
  enabled=$(systemctl --user is-enabled -- "$1" 2>/dev/null)
  out=$(nexus_probe "$2" "$3")
  code=$(printf '%s\n' "$out" | tail -n 1)
  version=$(printf '%s\n' "$out" | sed '$d' | nexus_version)
  printf '%s\t%s\t%s\t%s\t%s\n' "$n" "$active" "$enabled" "$code" "$version"
  n=$((n + 1))
  shift 3
done`;

/**
 * 健康检查（裁决第 3 题）：服务器上一条命令，每 2 秒探一次，回 200 就退出并打印第几秒和版本（制表符隔开），
 * 到 58 秒还不回退出非零；执行器的 60 秒超时兜底。参数：端口、健康路径。
 */
const HEALTH_SOURCE = String.raw`PROBE_PRELUDE
start=$(date +%s)
while :; do
  out=$(nexus_probe "$1" "$2")
  code=$(printf '%s\n' "$out" | tail -n 1)
  if [ "$code" = "200" ]; then
    version=$(printf '%s\n' "$out" | sed '$d' | nexus_version)
    printf '%s\t%s\n' "$(( $(date +%s) - start ))" "$version"
    exit 0
  fi
  [ "$(( $(date +%s) - start ))" -ge 58 ] && exit 1
  sleep 2
done`;

/**
 * 收尾：留「当前」和平台点名的那一个发布目录，releases/ 下其余的都删掉（半成品、剩下的中转包）；每删一个回一行 removed。
 * 参数：工程目录、要点名的那一个的相对目标（`releases/<编号>`；没有上一版就给空串）。
 * 原先留的是「按修改时间最新的另一个」——被打断那次留下的半成品可能比上一次发成的那一版新，于是真正的上一版被删掉，
 * 之后回退说「上一版的目录不在了」（审查 D-03，2026-12-01 改成由平台点名：这条绑定最近一条发成的发布）。
 * 只删目录和 .incoming：别的文件不是平台放的，不动。
 */
export const PRUNE_SCRIPT = String.raw`set -e
cd -- "$1/releases"
current=$(readlink -- "$1/current") || current=
current=$(basename -- "$current")
previous=$(basename -- "$2")
keep=" $current $previous "
for d in *; do
  if [ ! -d "$d" ]; then
    case "$d" in *.incoming) ;; *) continue ;; esac
  fi
  case "$keep" in *" $d "*) continue ;; esac
  rm -rf -- "$d"
  echo "removed $d"
done`;

/** 启动对账用的一条只读命令：读「当前」指向哪（相对目标 `releases/<编号>`）。参数：工程目录。 */
export const READLINK_SCRIPT = String.raw`readlink -- "$1/current"`;

const assemble = (source: string): string =>
  source.replaceAll("PROBE_PRELUDE", PROBE_PRELUDE).replaceAll(XDG_PLACEHOLDER, XDG);

export const UNIT_SCRIPT = assemble(UNIT_SOURCE);
export const RESTART_SCRIPT = assemble(RESTART_SOURCE);
export const STATUS_SCRIPT = assemble(STATUS_SOURCE);
export const HEALTH_SCRIPT = assemble(HEALTH_SOURCE);

/** 十一支脚本，按名字（假服务器和测试按它认命令）。 */
export const SCRIPTS = {
  mkdir: MKDIR_SCRIPT,
  fetch: FETCH_SCRIPT,
  step: STEP_SCRIPT,
  switch: SWITCH_SCRIPT,
  discard: DISCARD_SCRIPT,
  unit: UNIT_SCRIPT,
  restart: RESTART_SCRIPT,
  status: STATUS_SCRIPT,
  health: HEALTH_SCRIPT,
  prune: PRUNE_SCRIPT,
  readlink: READLINK_SCRIPT,
} as const;
export type ScriptName = keyof typeof SCRIPTS;

/** 哪两支用 bash 起（/dev/tcp 是 bash 的内建）。 */
const BASH_SCRIPTS: ReadonlySet<string> = new Set([SCRIPTS.status, SCRIPTS.health]);

/** 拼一条远端命令：`[sh 或 bash, -c, 脚本, nexus-deploy, 参数…]`。 */
export function remoteCommand(script: string, ...args: string[]): string[] {
  return [BASH_SCRIPTS.has(script) ? "bash" : "sh", "-c", script, "nexus-deploy", ...args];
}

/** 一条命令是不是本模块的脚本、是哪一支；不是回 undefined。按脚本原文的同一性认。 */
export function scriptOf(command: readonly string[]): ScriptName | undefined {
  if (command[1] !== "-c" || command[3] !== "nexus-deploy") return undefined;
  const script = command[2];
  if (script === undefined) return undefined;
  return (Object.keys(SCRIPTS) as ScriptName[]).find((name) => SCRIPTS[name] === script);
}
