import { LineBuffer, formatCommand, parseAgentLine } from "./adapter.ts";
import { buildAgentEnv } from "./process.ts";
import type { AssistantRecord } from "./repo.ts";
import type { LaunchedProcess, ResolvedDeps, SessionsLog } from "./shared.ts";

/**
 * 试一下（设计 04b 待裁点 10，2026-12-02 T-0067）：管理员在设置页点一下，就知道这个助手通不通、为什么不通。
 * 照和生产一样的路走：拼环境（buildAgentEnv，不铸凭据）、拉起器、等就绪、发一句、等本轮结束——
 * 但工具全关、不落库、不发事件、不登记进监管器（监管器管的是会话的进程；这里是一次性的探测，到点收进程）。
 *
 * 本卡只接通用线协议这条路：ndjson 的就绪是代理自己报 ready。claude-code 的握手在 T-0068 的适配器里，
 * 那之前对它回「还没接进来」的人话。
 *
 * 上界 30 秒（ADR 0007 式的预算例外：低频、同步语义值得保）。到点收进程。失败不走错误码：200 加 ok 假加一句人话；
 * reason 里不带服务器路径、不带底层报错原文（A-06），原文连同请求号写日志。
 */

/** 单次上界（设计 04b「预算」）。测试拨表靠传更小的数。 */
export const PROBE_TIMEOUT_MS = 30_000;

/** 发给助手的那一句：只要一个字，最省。 */
export const PROBE_TEXT = "只回复一个字：好";

/** 回话至多留这么多码点给页面看（页面上一行）。 */
const REPLY_MAX_CODEPOINTS = 200;

export type ProbeResult =
  | { kind: "ok"; latencyMs: number; reply: string }
  | { kind: "not_found" }
  | { kind: "failed"; reason: string };

/** 不通的三句人话（设计 04b「契约」：失败的理由怎么回）。 */
export const PROBE_REASONS = {
  /** 30 秒内没有就绪：找不到命令，或者起不来。 */
  noReady: "30 秒内没有就绪：找不到命令，或者起不来",
  /** 起不来（拉起器当场报错，或进程没就绪就退了）。 */
  cannotStart: "起不来：找不到命令，或者起不来",
  /** 就绪了、发了一句，等不到本轮结束。 */
  noReply: "等模型的回话超时",
  /** 这种适配器还没有试一下这条路。 */
  unsupported: "这种助手还没接进来，试不了",
} as const;

export interface ProbeDeps {
  launcher: ResolvedDeps["launcher"];
  apiBase: string;
  log: SessionsLog;
  /** 超时；缺省 30 秒。测试拨小。 */
  timeoutMs?: number | undefined;
  /** 平台进程自己的环境（按名字透传从这里取）；缺省 process.env。 */
  platformEnv?: NodeJS.ProcessEnv | undefined;
}

/**
 * 探一次。全过程只读库（读那一条助手），不写库。
 * 进程的三种下场都收掉：自己退出（exit/error 回调）、到点（requestExit + forceKill）、写不进去（按起不来）。
 */
export function probeAssistant(
  deps: ProbeDeps,
  assistant: AssistantRecord,
  requestId: string | undefined,
): Promise<Exclude<ProbeResult, { kind: "not_found" }>> {
  if (assistant.adapter !== "ndjson")
    return Promise.resolve({ kind: "failed", reason: PROBE_REASONS.unsupported });
  const timeoutMs = deps.timeoutMs ?? PROBE_TIMEOUT_MS;
  return new Promise((resolve) => {
    const started = Date.now();
    let proc: LaunchedProcess;
    try {
      proc = deps.launcher({
        command: assistant.command as string[],
        // 不铸凭据、不给会话编号：探测不是会话，交不了回执也不该交（NEXUS_SESSION_CREDENTIAL 留空）。
        env: buildAgentEnv({
          sessionId: "",
          credential: "",
          apiBase: deps.apiBase,
          assistant,
          ...(deps.platformEnv === undefined ? {} : { platformEnv: deps.platformEnv }),
          warn: (info, message) => deps.log.warn({ ...info, requestId }, message),
        }),
        cwd: undefined,
      });
    } catch (err) {
      // 拉起器当场抛错（Windows 的 .cmd 垫片不带 shell 是同步的 EINVAL）：按起不来。原文进日志（A-06）。
      deps.log.warn({ err, assistantId: assistant.id, requestId }, "试一下：拉起器当场报错");
      resolve({ kind: "failed", reason: PROBE_REASONS.cannotStart });
      return;
    }
    let settled = false;
    let ready = false;
    let sent = false;
    const replies: string[] = [];
    const buffer = new LineBuffer();
    const decoder = new TextDecoder();
    const finish = (result: Exclude<ProbeResult, { kind: "not_found" }>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // 到点或已得结果：进程还在就收掉（不等它，探测的路到此为止）。
      void proc.forceKill().catch(() => undefined);
      resolve(result);
    };
    const onLine = (line: string): void => {
      const event = parseAgentLine(line);
      if (event === undefined) return;
      if (event.type === "ready" && !ready) {
        ready = true;
        // 就绪了立刻发那一句；写不进去按起不来。
        try {
          proc.writeLine(formatCommand({ type: "message", text: PROBE_TEXT }));
          sent = true;
        } catch (err) {
          deps.log.warn({ err, assistantId: assistant.id, requestId }, "试一下：那一句没有送进去");
          finish({ kind: "failed", reason: PROBE_REASONS.cannotStart });
        }
        return;
      }
      if (event.type === "text") replies.push(event.text);
      if (event.type === "turn_end" && ready) {
        const reply = [...(replies.join("") || "")].slice(0, REPLY_MAX_CODEPOINTS).join("");
        finish({ kind: "ok", latencyMs: Math.max(0, Date.now() - started), reply });
      }
    };
    proc.stdout?.on("data", (chunk: Uint8Array) => {
      for (const line of buffer.push(decoder.decode(chunk, { stream: true }))) onLine(line);
    });
    proc.stdout?.on("close", () => {
      const last = buffer.flush();
      if (last !== undefined) onLine(last);
    });
    proc.stderr?.resume();
    // 计时器先于退出回调挂上：拉起器可能同步就回调退出（当场拉不起来的桩），finish 里要清它。
    const timer = setTimeout(() => {
      deps.log.warn({ assistantId: assistant.id, requestId, ready, sent }, "试一下：到点了");
      finish({ kind: "failed", reason: ready ? PROBE_REASONS.noReply : PROBE_REASONS.noReady });
    }, timeoutMs);
    timer.unref?.();
    proc.onExit((code, error) => {
      if (settled) return;
      // 没就绪就退了：找不到命令、起不来。就绪之后退出的多半是那一句已经回完（turn_end 先到）——收不到按起不来。
      deps.log.warn(
        { assistantId: assistant.id, requestId, code, message: error?.message },
        ready ? "试一下：就绪之后进程退出了" : "试一下：进程没就绪就退出了",
      );
      finish({ kind: "failed", reason: ready ? PROBE_REASONS.noReply : PROBE_REASONS.cannotStart });
    });
  });
}
