import { adapterAssistantOf, findAdapter } from "./adapters.ts";
import type { AgentEvent, AgentParser, ParserContext, StderrRing } from "./adapter.ts";
import { tapProcess } from "./launch.ts";
import { parseLoopbackServerUrl } from "./openhands-bridge.ts";
import { buildAgentEnv, resolveLaunchCommand } from "./process.ts";
import type { AssistantRecord } from "./repo.ts";
import type {
  LaunchedProcess,
  OpenhandsRuntimeConfig,
  ResolvedDeps,
  SessionsLog,
} from "./shared.ts";

/**
 * 试一下（设计 04b 待裁点 10，2026-12-02 T-0067）：管理员在设置页点一下，就知道这个助手通不通、为什么不通。
 * 照和生产一样的路走：适配器拼命令行（工具全关）、拼环境（buildAgentEnv，不铸凭据）、拉起器、握手、等就绪、
 * 发一句、等本轮结束——但不落库、不发事件、不登记进监管器（监管器管的是会话的进程；这里是一次性的探测，到点收进程）。
 *
 * 2026-12-02 T-0068：走适配器，claude-code 也接上了（通用线协议的 ndjson 适配器和它同一条路）。这一轮报了
 * 「代理报错」的（认证不通、模型接口出错）回「代理连不上模型：…」，不把报错当回话。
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

/** 不通的人话（设计 04b「契约」+ 2026-12-10 T-0113 设计 1A §1.2）。 */
export const PROBE_REASONS = {
  /** 30 秒内没有就绪：找不到命令，或者起不来。 */
  noReady: "30 秒内没有就绪：找不到命令，或者起不来",
  /** 起不来（拉起器当场报错，或进程没就绪就退了）。 */
  cannotStart: "起不来：找不到命令，或者起不来",
  /** OpenHands 未配置常驻回环地址（§1.2）。 */
  openhandsUnconfigured: "起不来：平台未配置 OpenHands 常驻服务地址",
  /** OpenHands 回环连接拒绝或建会话返回非 2xx（§1.2）。 */
  openhandsUnreachable: "起不来：OpenHands 常驻服务不可达或拒绝请求",
  /** 就绪了、发了一句，等不到本轮结束。 */
  noReply: "等模型的回话超时",
  /** 就绪了、这一轮报了错（没登录、连不上接口）：后面跟适配器给的那一句。 */
  modelError: "代理连不上模型",
  /** 助手表上写着一种没有登记的适配器（规则层只认登记过的三种，这里只是兜底）。 */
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
  /** 常驻 OpenHands 服务运行时配置（2026-12-10 T-0113 §1.2）。 */
  openhands?: OpenhandsRuntimeConfig | undefined;
  projectsRoot?: string | undefined;
  dataDir?: string | undefined;
}

const clip = (text: string): string => [...text].slice(0, REPLY_MAX_CODEPOINTS).join("");

/**
 * 探一次。全过程只读库（读那一条助手），不写库。
 * 进程的三种下场都收掉：自己退出（exit/error 回调）、到点（forceKill）、写不进去（按起不来）。
 */
export function probeAssistant(
  deps: ProbeDeps,
  assistant: AssistantRecord,
  requestId: string | undefined,
): Promise<Exclude<ProbeResult, { kind: "not_found" }>> {
  const adapter = findAdapter(assistant.adapter);
  if (adapter === undefined)
    return Promise.resolve({ kind: "failed", reason: PROBE_REASONS.unsupported });
  const isOpenhands = assistant.adapter === "openhands";
  if (isOpenhands && parseLoopbackServerUrl(deps.openhands?.serverUrl) === undefined) {
    return Promise.resolve({ kind: "failed", reason: PROBE_REASONS.openhandsUnconfigured });
  }
  const cannotStartReason = isOpenhands
    ? PROBE_REASONS.openhandsUnreachable
    : PROBE_REASONS.cannotStart;
  const timeoutMs = deps.timeoutMs ?? PROBE_TIMEOUT_MS;
  const info = deps.log.info;
  return new Promise((resolve) => {
    const started = Date.now();
    type Outcome = Exclude<ProbeResult, { kind: "not_found" }>;
    let settled = false;
    let ready = false;
    let sent = false;
    /** 这一轮里适配器报的「代理报错」：有就按连不上模型收场。 */
    let failure: string | undefined;
    const replies: string[] = [];
    let proc: LaunchedProcess | undefined;
    let parser: AgentParser | undefined;
    let ring: StderrRing | undefined;
    const finish = (result: Outcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // 不通时把它标准错误的末尾留给排障（要看标准错误的适配器才有）。
      const tail = ring?.text() ?? "";
      if (result.kind === "failed" && tail !== "")
        deps.log.warn(
          { assistantId: assistant.id, requestId, stderr: tail },
          "试一下：标准错误的末尾",
        );
      // 到点或已得结果：进程还在就收掉（不等它，探测的路到此为止）。
      if (proc !== undefined) void proc.forceKill().catch(() => undefined);
      resolve(result);
    };
    const onEvent = (event: AgentEvent): void => {
      if (event.type === "ready" && !ready) {
        ready = true;
        // 就绪了立刻发那一句；写不进去按起不来。
        const line = adapter.formatCommand({ type: "message", text: PROBE_TEXT });
        try {
          if (line === undefined || proc === undefined) throw new Error("这种适配器不认消息命令");
          proc.writeLine(line);
          sent = true;
        } catch (err) {
          deps.log.warn({ err, assistantId: assistant.id, requestId }, "试一下：那一句没有送进去");
          finish({ kind: "failed", reason: cannotStartReason });
        }
        return;
      }
      if (event.type === "text") replies.push(event.text);
      if (event.type === "notice" && event.error === true) failure = event.text;
      if (event.type === "turn_end" && ready) {
        if (failure !== undefined) {
          const detail = clip(failure.replace(/^代理报错：/, "").split(/\r?\n/)[0] ?? "");
          finish({
            kind: "failed",
            reason: `${PROBE_REASONS.modelError}：${detail}`,
          });
          return;
        }
        finish({
          kind: "ok",
          latencyMs: Math.max(0, Date.now() - started),
          reply: clip(replies.join("")),
        });
      }
    };
    // 计时器先于一切挂上：拉起、解析都可能花时间，上界要盖住全过程。
    const timer = setTimeout(() => {
      deps.log.warn({ assistantId: assistant.id, requestId, ready, sent }, "试一下：到点了");
      finish({ kind: "failed", reason: ready ? PROBE_REASONS.noReply : PROBE_REASONS.noReady });
    }, timeoutMs);
    timer.unref?.();
    void (async () => {
      try {
        const adapterAssistant = adapterAssistantOf(assistant);
        const prepared = adapter.prepare({
          assistant: adapterAssistant,
          kind: "probe",
          contextId: undefined,
          resume: undefined,
        });
        const parserContext: ParserContext = {
          projectsRoot: deps.projectsRoot,
          dataDir: deps.dataDir,
        };
        if (info !== undefined) parserContext.log = (i, m) => info.call(deps.log, i, m);
        parser = adapter.createParser(parserContext);
        if (adapter.connect !== undefined) {
          proc = adapter.connect({
            assistant: adapterAssistant,
            kind: "probe",
            contextId: undefined,
            resume: undefined,
            cwd: undefined,
            sessionEnv: { sessionId: "", credential: "", apiBase: deps.apiBase },
            openhands: deps.openhands,
            ...(deps.platformEnv === undefined ? {} : { platformEnv: deps.platformEnv }),
            warn: (infoOfEnv, message) => deps.log.warn({ ...infoOfEnv, requestId }, message),
          });
        } else {
          proc = deps.launcher({
            command: await resolveLaunchCommand(prepared.command),
            // 不铸凭据、不给会话编号：探测不是会话，交不了回执也不该交（NEXUS_SESSION_CREDENTIAL 留空）。
            env: buildAgentEnv({
              sessionId: "",
              credential: "",
              apiBase: deps.apiBase,
              assistant,
              ...(deps.platformEnv === undefined ? {} : { platformEnv: deps.platformEnv }),
              warn: (infoOfEnv, message) => deps.log.warn({ ...infoOfEnv, requestId }, message),
            }),
            cwd: undefined,
          });
        }
      } catch (err) {
        // 拉起器当场抛错（Windows 的 .cmd 垫片不带 shell 是同步的 EINVAL）：按起不来。原文进日志（A-06）。
        deps.log.warn({ err, assistantId: assistant.id, requestId }, "试一下：拉起器当场报错");
        finish({ kind: "failed", reason: cannotStartReason });
        return;
      }
      const launched = proc;
      ring = tapProcess(launched, {
        wantsStderr: adapter.wantsStderr,
        onLine: (line) => {
          if (settled) return;
          for (const event of parser?.(line) ?? []) {
            onEvent(event);
            if (settled) break;
          }
        },
      });
      launched.onExit((code, error) => {
        if (settled) return;
        // 没就绪就退了：找不到命令、起不来。就绪之后退出的多半是那一句已经回完（turn_end 先到）——收不到按起不来。
        deps.log.warn(
          { assistantId: assistant.id, requestId, code, message: error?.message },
          ready ? "试一下：就绪之后进程退出了" : "试一下：进程没就绪就退出了",
        );
        finish({
          kind: "failed",
          reason: ready ? PROBE_REASONS.noReply : cannotStartReason,
        });
      });
      // 握手（Claude Code：initialize；通用线协议与 OpenHands 没有）。
      for (const line of adapter.handshake()) {
        try {
          launched.writeLine(line);
        } catch (err) {
          deps.log.warn({ err, assistantId: assistant.id, requestId }, "试一下：握手没有送进去");
          finish({ kind: "failed", reason: cannotStartReason });
          break;
        }
      }
    })();
  });
}
