// 任务计划的状态怎么查、怎么念（T-0070，2026-12-02）。纯函数，单元测试在 server-tasks.test.ts。
// 不解析 schtasks 的表格输出（中文系统上是中文），走 PowerShell：任务的状态是枚举，回的是英文名，不随语言变。
import { TASKS } from "./server-task-xml.ts";

/** 每条任务一行：任务名|状态|上一次的结果|上一次启动的时刻。没有这一条任务时状态是 NotFound。 */
export const STATUS_SCRIPT = [
  `$names = @(${TASKS.map((task) => `'${task.name}'`).join(", ")})`,
  "foreach ($n in $names) {",
  "  $t = Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue",
  "  if ($null -eq $t) { Write-Output ($n + '|NotFound||'); continue }",
  "  $i = $t | Get-ScheduledTaskInfo",
  "  $when = ''",
  "  if ($i.LastRunTime) { $when = $i.LastRunTime.ToString('yyyy-MM-dd HH:mm:ss') }",
  "  Write-Output ($n + '|' + $t.State + '|' + $i.LastTaskResult + '|' + $when)",
  "}",
].join("\n");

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
