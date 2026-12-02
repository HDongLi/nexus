// 任务计划的状态怎么查、怎么念（T-0070，2026-12-02）。纯函数，单元测试在 server-tasks.test.ts。
// 不解析 schtasks 的表格输出（中文系统上是中文），走任务计划的 COM 接口：状态是枚举，翻成不随语言变的英文名。
// 为什么不用 Get-ScheduledTask：它要先连本机的 CIM 服务，普通账户在这台机器上连不上（一律「拒绝访问」），
// 脚本里再带着 SilentlyContinue，两条任务就都被念成「没有安装」（2026-12-02 真机实弹：服务账户自己查状态被误报）。
// COM 的读取普通账户做得到。names 只收任务名（固定的几个），不收别的输入。
import { TASKS } from "./server-task-xml.ts";

/**
 * 一段 PowerShell：对 names 里的每一条任务打一行「任务名|状态|上一次的结果|上一次启动的时刻」。
 * 没有这一条任务时状态是 NotFound；上一次的结果和时刻读不到就留空。
 * withRunTime 关掉时不取时刻（等一条按需任务跑完只看状态和结果，少一次 COM 调用）。
 */
export function statusScript(names: readonly string[], withRunTime: boolean): string {
  const quoted = names.map((name) => `'${name.split("'").join("''")}'`).join(", ");
  const when = withRunTime
    ? [
        "  $when = ''",
        "  try { $r = $t.LastRunTime; if ($r -and $r.Year -gt 1900) { $when = $r.ToString('yyyy-MM-dd HH:mm:ss') } } catch {}",
      ]
    : ["  $when = ''"];
  return [
    "$states = @{ 0 = 'Unknown'; 1 = 'Disabled'; 2 = 'Queued'; 3 = 'Ready'; 4 = 'Running' }",
    `$names = @(${quoted})`,
    "$svc = New-Object -ComObject Schedule.Service",
    "$svc.Connect()",
    "$folder = $svc.GetFolder('\\')",
    "foreach ($n in $names) {",
    "  $t = $null",
    "  try { $t = $folder.GetTask($n) } catch {}",
    "  if ($null -eq $t) { Write-Output ($n + '|NotFound||'); continue }",
    "  $result = ''",
    "  try { $result = [string]$t.LastTaskResult } catch {}",
    ...when,
    "  Write-Output ($n + '|' + $states[[int]$t.State] + '|' + $result + '|' + $when)",
    "}",
  ].join("\n");
}

/** 两条服务任务的状态脚本。 */
export const STATUS_SCRIPT = statusScript(
  TASKS.map((task) => task.name),
  true,
);

/** 一条任务此刻的状态脚本（等按需任务跑完用）：只看状态和上一次的结果。 */
export function taskStateScript(name: string): string {
  return statusScript([name], false);
}

/** taskStateScript 的输出念成结构；空输出、认不出的行回 undefined（脚本自己没跑起来）。 */
export function parseTaskState(output: string): { state: string; result: string } | undefined {
  const line = output
    .split(/\r?\n/u)
    .map((part) => part.trim())
    .find((part) => part !== "");
  if (line === undefined) return undefined;
  const [name, state, result] = line.split("|");
  if (name === undefined || state === undefined) return undefined;
  return { state, result: result ?? "" };
}

const STATE_TEXT: Record<string, string> = {
  Running: "正在运行",
  Ready: "就绪（没在跑：开机触发器到点会起，或者用 start）",
  Disabled: "已停用",
  Queued: "排队中",
  NotFound: "没有这一条任务计划（还没 install）",
  Unknown: "状态未知",
};

/** 267008 起那几个是任务计划自己的说明码（SCHED_S_*），别的是进程的退出码或者失败码。 */
const RESULT_TEXT: Record<number, string> = {
  0: "正常结束",
  267008: "就绪",
  267009: "正在运行",
  267010: "已停用",
  267011: "还没运行过",
  267012: "没有下一次运行",
  267013: "没有有效的触发器",
  267014: "上一次被叫停",
};

export function describeResult(raw: string): string {
  const code = Number(raw);
  if (raw === "" || !Number.isFinite(code)) return raw === "" ? "没有记录" : raw;
  const known = RESULT_TEXT[code];
  if (known !== undefined) return `${known}（${String(code)}）`;
  const hex = (code >>> 0).toString(16).toUpperCase().padStart(8, "0");
  return code < 0 || code > 65535 ? `失败（${String(code)}，0x${hex}）` : `退出码 ${String(code)}`;
}

export interface StatusText {
  /** 给人看的行，一条任务一行。 */
  lines: string[];
  /** 有任务计划不在（还没 install，或者被删了）。 */
  missing: boolean;
}

/** 把 STATUS_SCRIPT 的输出念给人听。认不出的行原样带上，不吞。 */
export function formatStatus(output: string): StatusText {
  const lines: string[] = [];
  let missing = false;
  for (const raw of output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")) {
    const [name, state, result, when] = raw.split("|");
    if (name === undefined || state === undefined) {
      lines.push(raw);
      continue;
    }
    const stateText = STATE_TEXT[state] ?? state;
    const detail =
      state === "NotFound"
        ? ""
        : `；上一次的结果：${describeResult(result ?? "")}${when ? `；上一次启动：${when}` : ""}`;
    lines.push(`${name}：${stateText}${detail}`);
    if (state === "NotFound") missing = true;
  }
  return { lines, missing };
}

/** 给后端的健康探测的地址：只探回环，后端自己也只听回环。 */
export function healthUrl(port: number): string {
  return `http://127.0.0.1:${String(port)}/api/v1/system/health`;
}
