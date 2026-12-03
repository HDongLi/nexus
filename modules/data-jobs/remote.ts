/**
 * 在服务器上调工程的四支脚本、交接路径的拼法（设计 09「派工那一跳」，2026-12-03 T-0089；规格 DJ-46、DJ-68 到 DJ-73）。
 * 全是常量和纯函数，本模块和假的交接执行器共用：假件按常量认命令，单元测试按常量断言「没有写操作」。
 *
 * 每条命令都是 `[sh 或 bash, "-c", <常量脚本>, "nexus-datajob", <参数…>]`：nexus-datajob 是 `$0`，参数是 `"$1"`、`"$2"`…，
 * 执行器再给每个参数按远端 shell 的规则加引号（服务器模块的 quoteForRemoteShell）。
 * 脚本里没有一处把参数拼进源码；`rm -rf` 只出现在删除那一支、没有 `sudo`、参数只经 `"$n"`。
 *
 * CALL_SCRIPT 用 bash 起：第三级回退的 /dev/tcp 是 bash 的内建，dash 没有；信创环境（麒麟加鲲鹏）缺省未必有 curl，
 * bash 一定有（设计 09 裁决 3，同探健康那支）。其余三支是 POSIX sh。
 * 脚本用 String.raw 写：反斜杠原样留给远端的 shell；里面不出现 `${`，免得被模板插值。
 * 平台调工程的两个请求头的名字和值只出现在 CALL_SCRIPT 这一支常量里（规格 DJ-72）：参考工程 testing/project-server.ts
 * 按契约独立写它认的那两个头，不从这里抄。
 */
import { REQUEST_DIR, REQUEST_FILE, isReservedName } from "./staging.ts";

/** 工程编号、工单编号都是编号的形状，纯函数先校验再用。 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** 应用根目录：`/` 开头，只许字母数字和 `._-/`，不含 `..`（服务器模块已收窄过，这里再判一遍；同发布模块）。 */
const APP_ROOT = /^\/(?:[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)?$/;

/**
 * 交接目录：`<应用根目录>/<工程编号>/data-jobs/<工单编号>/`，和发布目录（`releases/`、「当前」）并排——
 * 发布的收尾脚本只动 `releases/` 下的东西，碰不到它。远端路径只由应用根目录、两个编号拼成。纯函数：编号不合成式就抛。
 */
export function handoffDirOf(appRoot: string, projectId: string, jobId: string): string {
  if (!APP_ROOT.test(appRoot) || appRoot.includes("..")) {
    throw new Error("应用根目录不合成式");
  }
  if (!UUID.test(projectId)) throw new Error("工程编号不合成式");
  if (!UUID.test(jobId)) throw new Error("工单编号不合成式");
  const projectDir = appRoot === "/" ? `/${projectId}` : `${appRoot}/${projectId}`;
  return `${projectDir}/data-jobs/${jobId}`;
}

/**
 * 交接目录里的一个文件：`<交接目录>/<文件名>`。文件名是净化过的（不含分隔符），这里再防一道；
 * 平台保留的 .nexus 是子目录的名字，上传的文件不叫它（2026-12-03 审查 D-01）。
 */
export function handoffFileOf(handoffDir: string, filename: string): string {
  if (
    filename === "" ||
    /[\\/]/.test(filename) ||
    filename === "." ||
    filename === ".." ||
    isReservedName(filename)
  ) {
    throw new Error("文件名不合成式");
  }
  return `${handoffDir}/${filename}`;
}

/**
 * 服务器上请求体文件的位置：`<交接目录>/.nexus/request.json`——工单目录下平台自己的子目录，和上传的文件不在同一层
 * （本地暂存盘同形，见 staging.ts 的 requestFile）。清交接目录（REMOVE_SCRIPT）连它一起清。
 */
export function handoffRequestFileOf(handoffDir: string): string {
  return `${handoffDir}/${REQUEST_DIR}/${REQUEST_FILE}`;
}

/** 服务器上请求体文件所在的子目录：`<交接目录>/.nexus/`。 */
export function handoffRequestDirOf(handoffDir: string): string {
  return `${handoffDir}/${REQUEST_DIR}`;
}

/** 备目录：第一个参数是交接目录（导出时它就是 out_path 的父目录）；第二个参数可省，是请求体文件的子目录。 */
export const MKDIR_SCRIPT = String.raw`set -e
mkdir -p -- "$1"
[ "$#" -lt 2 ] || mkdir -p -- "$2"`;

/**
 * 向回环上的工程数据接口发一次 POST。参数：端口、路径（/api/ingest 或 /api/export）、请求体文件、这一次的秒数上限。
 * 正文在前（只留前 4 KiB）、状态码在最后一行（同探健康的读法）。
 * 拿到任何状态码退出 0，连不上退出 3，工具自己超时退出 4，三级工具都没有退出 5。
 * 三级回退（裁决 3）：有 curl 用 curl，没有用 wget，再没有用 bash 的 /dev/tcp 手发。请求体一律从文件进
 * （`--data-binary @文件`、`--post-file=文件`、`cat` 进套接字），业务参数不上服务器上的进程列表。
 * wget 这一级把超时和连不上都报成 4，分不开：按连不上（3）落定，兜底的是执行器自己的时限。
 * bash 那一级读回应的那一支先起（后台、落进请求体文件旁边的 .response 文件），再发请求头和请求体（2026-12-03 审查 D-08）：
 * 工程没读完请求体就回话并断开（没接入的 404、认不得请求头的 401）时，往已经关掉的连接里写请求体会失败，可回应已经由
 * 后台那一支收下了——原先「发完再读」在 Windows 的 bash 上稳定拿不到状态码、被报成连不上。
 */
export const CALL_SCRIPT = String.raw`port="$1"
path="$2"
body_file="$3"
limit="$4"
url="http://127.0.0.1:$port$path"
emit() {
  head -c 4096
  printf '\n%s\n' "$1"
}
[ -f "$body_file" ] || exit 3
if command -v curl >/dev/null 2>&1; then
  out=$(curl -s -m "$limit" -X POST -H 'Content-Type: application/json' -H 'X-Nexus-User: nexus-queue' -H 'X-Nexus-Role: admin' --data-binary "@$body_file" -w '\n%{http_code}' "$url" 2>/dev/null)
  rc=$?
  case "$rc" in
    0) code=$(printf '%s\n' "$out" | tail -n 1); printf '%s\n' "$out" | sed '$d' | emit "$code"; exit 0 ;;
    28) exit 4 ;;
    *) exit 3 ;;
  esac
elif command -v wget >/dev/null 2>&1; then
  headers="$body_file.headers"
  body="$body_file.body"
  wget -S -T "$limit" -O "$body" --post-file="$body_file" --header='Content-Type: application/json' --header='X-Nexus-User: nexus-queue' --header='X-Nexus-Role: admin' "$url" 2>"$headers"
  rc=$?
  code=$(sed -n 's/^  HTTP\/[^ ]* \([0-9][0-9][0-9]\).*/\1/p' "$headers" | tail -n 1)
  if [ "$rc" -eq 0 ] || [ -n "$code" ]; then emit "$code" <"$body"; rm -f -- "$body" "$headers"; exit 0; fi
  rm -f -- "$body" "$headers"
  exit 3
else
  raw=$(bash -c 'exec 3<>"/dev/tcp/127.0.0.1/$1" || exit 1; cat <&3 > "$3.response" 2>/dev/null & reader=$!; printf "POST %s HTTP/1.0\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nX-Nexus-User: nexus-queue\r\nX-Nexus-Role: admin\r\nContent-Length: %s\r\nConnection: close\r\n\r\n" "$2" "$(wc -c < "$3")" >&3 || exit 1; cat -- "$3" >&3 2>/dev/null || :; wait "$reader" 2>/dev/null || :; cat -- "$3.response"; rm -f -- "$3.response"' probe "$port" "$path" "$body_file") || exit 3
  code=$(printf '%s\n' "$raw" | sed -n '1s/^HTTP\/[^ ]* \([0-9][0-9][0-9]\).*/\1/p')
  [ -n "$code" ] || exit 3
  printf '%s\n' "$raw" | sed '1,/^[[:space:]]*$/d' | emit "$code"
  exit 0
fi`;

/** 文件在且非空退出 0；不在退出 3；空文件退出 4。参数：交接路径。 */
export const STAT_SCRIPT = String.raw`[ -f "$1" ] || exit 3
[ -s "$1" ] || exit 4
exit 0`;

/** 清交接目录：`rm -rf -- "$1"`。参数：交接目录（handoffDirOf 拼出来的）。 */
export const REMOVE_SCRIPT = String.raw`rm -rf -- "$1"`;

/** 四支脚本，按名字（假件和测试按它认命令）。 */
export const SCRIPTS = {
  mkdir: MKDIR_SCRIPT,
  call: CALL_SCRIPT,
  stat: STAT_SCRIPT,
  remove: REMOVE_SCRIPT,
} as const;
export type ScriptName = keyof typeof SCRIPTS;

/** 哪一支用 bash 起（/dev/tcp 是 bash 的内建）。 */
const BASH_SCRIPTS: ReadonlySet<string> = new Set([SCRIPTS.call]);

/** 拼一条远端命令：`[sh 或 bash, -c, 脚本, nexus-datajob, 参数…]`。 */
export function remoteCommand(script: string, ...args: string[]): string[] {
  return [BASH_SCRIPTS.has(script) ? "bash" : "sh", "-c", script, "nexus-datajob", ...args];
}

/** 一条命令是不是本模块的脚本、是哪一支；不是回 undefined。按脚本原文的同一性认。 */
export function scriptOf(command: readonly string[]): ScriptName | undefined {
  if (command[1] !== "-c" || command[3] !== "nexus-datajob") return undefined;
  const script = command[2];
  if (script === undefined) return undefined;
  return (Object.keys(SCRIPTS) as ScriptName[]).find((name) => SCRIPTS[name] === script);
}

/** 两个接口的路径（规格「乙、平台调工程」）。 */
export const INGEST_PATH = "/api/ingest";
export const EXPORT_PATH = "/api/export";

/** 导入的请求体恰好两个键（规格 DJ-68）。 */
export function ingestRequestBody(stagedPath: string, filename: string): string {
  return JSON.stringify({ staged_path: stagedPath, filename });
}

/** 导出的请求体：两个平台键加业务参数并排放在同一个对象里（规格 DJ-69）。params 已在入队时剥掉 out_path、filename，这里再防一道。 */
export function exportRequestBody(
  outPath: string,
  filename: string,
  params: Record<string, unknown> | null,
): string {
  const { out_path: _ignoredPath, filename: _ignoredName, ...rest } = params ?? {};
  return JSON.stringify({ out_path: outPath, filename, ...rest });
}
