import { rm } from "node:fs/promises";
import { createAgentStore, type AgentHandle } from "./agent-store.ts";
import { reconcileSessionsAtBoot } from "./reconcile.ts";
import { SESSION_STOPPED } from "./events.ts";
import { createAgentLauncher } from "./launch.ts";
import {
  createSessionsContext,
  STOP_GRACE_MS,
  type ResolvedDeps,
  type SessionsContext,
  type StreamMessage,
  type Supervisor,
} from "./shared.ts";
import type { TimerHandle, Timers } from "@nexus/timers";

/**
 * 进程监管器（设计 04「进程」）。代理进程是平台的孩子：随会话起、随请求或关停结束。它不是后台
 * 工作线程，是请求触发的、有登记可查、关停钩子逐个收掉的孩子（铁律 15 的相容理由）：定时器全部
 * 登记在监管器里，关停时逐个清掉，进程退出后不留任何会再醒来的东西。
 *
 * 2026-12-02 T-0068：拉起那一段（含续不上重起）拆到了 launch.ts，只因为铁律 8 的行数上限。
 */

/**
 * 停止之前先打断时，等它把这一轮收掉再请退（设计 04b「停止」）：实测打断 6 毫秒回、结果行 9 毫秒到，
 * 300 毫秒绰绰有余；过了这个点不等，照旧请退、宽限、强杀。
 */
export const INTERRUPT_SETTLE_MS = 300;

/** 退出之前的话：标准错误第一行至多这么多个码点进系统条目（设计 04b）。 */
const LAST_WORDS_MAX_CODEPOINTS = 200;

export function createSupervisor(deps: ResolvedDeps): Supervisor {
  const ctx: SessionsContext = createSessionsContext(deps);
  const registry = new Map<string, AgentHandle>();
  /** 正在拉起的会话：登记要在第一个 await 之前占位，两个并发启动才只起一个进程（A-12）。 */
  const reserving = new Set<string>();
  const listeners = new Map<string, Set<(message: StreamMessage) => void>>();
  const allTimers = new Set<TimerHandle>();
  const timers: Timers = {
    set(callback, delayMs) {
      const handle = deps.timers.set(callback, delayMs);
      allTimers.add(handle);
      return handle;
    },
    clear(handle) {
      allTimers.delete(handle);
      deps.timers.clear(handle);
    },
  };
  const log = (level: "warn" | "error", info: Record<string, unknown>, message: string) =>
    deps.log[level](info, message);
  const store = createAgentStore(deps, ctx, publish, timers);

  function handleOf(sessionId: string): AgentHandle | undefined {
    return registry.get(sessionId);
  }

  function publish(sessionId: string, message: StreamMessage): void {
    for (const listener of listeners.get(sessionId) ?? []) listener(message);
  }

  /**
   * 退出之前的话（设计 04b，2026-12-02 T-0068）：进程没就绪就自己退出的，标准错误里有排障要用的那一句
   * （缺旗标、没登录、找不到会话）。全文连同会话编号进日志；另记一条系统条目——先过检查件（出方向），
   * 判了拦截就不记、判了脱敏记脱敏版；再去掉 PROJECTS_ROOT、DATA_DIR 两个值（A-06）。就绪之后退出的不记。
   * 设计说取第一行；这里取最后一个非空行（实现时定的）：它平常只有一行，两样相同；多行时致命的那句在末尾
   * （前头是「不认识的模型名」这类不致命的诊断，实测记录 C 的标准错误）。
   */
  async function lastWords(handle: AgentHandle, reason: string): Promise<void> {
    const tail = handle.stderr?.text() ?? "";
    if (tail === "") return;
    log("warn", { sessionId: handle.sessionId, reason, stderr: tail }, "代理没就绪就退出了");
    const lastLine =
      tail
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l !== "")
        .at(-1) ?? "";
    const line = [...lastLine].slice(0, LAST_WORDS_MAX_CODEPOINTS).join("");
    if (line === "") return;
    const inspection = deps.inspect(line, "out", handle.projectId);
    if (inspection.verdict === "blocked") return;
    let text = inspection.text;
    for (const path of [deps.projectsRoot, deps.dataDir])
      if (path !== "") text = text.split(path).join("");
    text = text.trim();
    if (text === "") return;
    await store.appendSystemEntry(
      handle.sessionId,
      `${reason === "start_timeout" ? "代理迟迟没有就绪" : "代理没有就绪就退出了"}。它说的最后一句话：${text}`,
    );
  }

  async function finalize(handle: AgentHandle, exitCode: number | null): Promise<void> {
    if (handle.finalized) return;
    handle.finalized = true;
    if (handle.readyTimer !== undefined) timers.clear(handle.readyTimer);
    store.clearReminders(handle);
    const reason = handle.exitReason ?? "exited";
    const at = ctx.now();
    if (reason === "start_timeout") {
      await store.appendSystemEntry(handle.sessionId, "代理迟迟没有就绪，平台结束了这次启动。");
    }
    if (handle.working && !handle.stopCutTurn) {
      await store.appendSystemEntry(handle.sessionId, "进程退出了，它正在处理的那一轮没有做完。");
    }
    if (
      !handle.ready &&
      handle.stderr !== undefined &&
      (reason === "exited" || reason === "start_timeout")
    )
      await lastWords(handle, reason);
    await deps.repo.updateSession(deps.db, handle.sessionId, {
      status: "stopped",
      working: false,
      lastExitAt: at,
      lastExitCode: exitCode,
      lastExitReason: reason,
    });
    // 凭据随进程结束作废（A-25）：作废即删行，查无此散列就是 401。
    await deps.repo.deleteCredentialsOfSession(deps.db, handle.sessionId);
    await ctx.emit(
      undefined,
      SESSION_STOPPED,
      handle.sessionId,
      {
        sessionId: handle.sessionId,
        projectId: handle.projectId,
        reason,
        exitCode,
        ...(handle.stopActorId === undefined ? {} : { actorId: handle.stopActorId }),
      },
      handle.stopTraceId,
    );
    const session = await deps.repo.findSessionById(deps.db, handle.sessionId);
    if (session !== undefined) publish(handle.sessionId, { kind: "status", session });
    // 说会话的检出收回（A-15：会话停了就收回）。收不干净记警告，不算失败。
    // 收回排在出册与「落定」之前：紧跟着的重启要先抽一份新检出，旧目录必须先走完（2026-11-29 实弹：
    // 停止后的立即重启撞上这把删，tar 在被删的目录里解包，spawn ENOENT）。
    if (handle.workspaceDir !== undefined) {
      await rm(handle.workspaceDir, { recursive: true, force: true }).catch((err: unknown) => {
        log("warn", { sessionId: handle.sessionId, err }, "工作目录没有收掉");
      });
    }
    registry.delete(handle.sessionId);
    handle.doneResolve();
  }

  const launcher = createAgentLauncher({
    deps,
    ctx,
    store,
    publish,
    timers,
    log,
    registry,
    reserving,
    finalize,
  });

  function requestStop(input: Parameters<Supervisor["requestStop"]>[0]): boolean {
    const handle = handleOf(input.sessionId);
    if (handle === undefined || handle.finalized) return false;
    handle.exitReason = input.reason;
    handle.stopActorId = input.actorId;
    handle.stopTraceId = input.traceId;
    const exit = (): void => {
      if (handle.finalized) return;
      handle.proc.requestExit();
      timers.set(() => {
        if (!handle.finalized) void handle.proc.forceKill();
      }, input.graceMs ?? STOP_GRACE_MS);
    };
    // 停止之前先打断（设计 04b「停止」，只有声明了 interruptBeforeStop 的适配器）：在途的模型请求当场取消，
    // 省下的是真钱；这一轮是被停掉的，轨迹里照实说一句。通用线协议的停止序列一个字节不变。
    const interrupt =
      handle.adapter.interruptBeforeStop === true && handle.ready && handle.working
        ? handle.adapter.interruptLine()
        : undefined;
    if (interrupt !== undefined) {
      try {
        handle.proc.writeLine(interrupt);
        handle.stopCutTurn = true;
        void (handle.chain = handle.chain.then(async () => {
          await store.appendSystemEntry(
            handle.sessionId,
            "会话被停掉，它正在处理的那一轮被打断了，没有做完。",
          );
        }));
        timers.set(exit, INTERRUPT_SETTLE_MS);
      } catch {
        exit();
      }
      return true;
    }
    exit();
    return true;
  }

  return {
    /** 在跑（或拉起中）且没有收尾在途的，才算「在」：停止点过头的会话，业务上当作不在（A-23 的缝）。 */
    isLive: (sessionId) => {
      const handle = handleOf(sessionId);
      return handle !== undefined && !handle.finalized && handle.exitReason === undefined;
    },
    isWorking: (sessionId) => handleOf(sessionId)?.working === true,
    launch: (input) => launcher.launch(input),

    requestStop,

    enqueueDelivery(sessionId, item) {
      const handle = handleOf(sessionId);
      // 收尾中的进程不再收件：队列随进程走，消息的未送达由调用方记账（A-23）。
      if (handle === undefined || handle.finalized) return;
      if (handle.ready) {
        // ready 已过（进程起来得比调用方排队的脚步快）：现在就投，别让条目在队列里等到天荒地老。
        void (handle.chain = handle.chain.then(async () => {
          await store.deliver(handle, item);
        }));
        return;
      }
      handle.pending.push(item);
    },

    async deliverNow(sessionId, item) {
      const handle = handleOf(sessionId);
      if (handle === undefined || handle.finalized || !handle.ready) return false;
      return store.deliver(handle, item);
    },

    sendInterrupt(sessionId) {
      const handle = handleOf(sessionId);
      if (handle === undefined || handle.finalized) return false;
      const line = handle.adapter.interruptLine();
      // 做不到只停一轮的适配器：结束进程来达成，状态会是 stopped（规格 A-18）。
      if (line === undefined) return requestStop({ sessionId, reason: "person" });
      try {
        handle.proc.writeLine(line);
        return true;
      } catch {
        return false;
      }
    },

    subscribe(sessionId, listener) {
      let set = listeners.get(sessionId);
      if (set === undefined) {
        set = new Set();
        listeners.set(sessionId, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) listeners.delete(sessionId);
      };
    },

    publishEntry(sessionId, entry) {
      publish(sessionId, { kind: "entry", entry });
    },

    publishStatus(sessionId, session) {
      publish(sessionId, { kind: "status", session });
    },

    async stopAll() {
      const handles = [...registry.values()];
      if (handles.length === 0) return;
      for (const handle of handles) {
        if (handle.finalized) continue;
        handle.exitReason ??= "platform";
        handle.proc.requestExit();
        timers.set(() => {
          if (!handle.finalized) void handle.proc.forceKill();
        }, STOP_GRACE_MS);
      }
      // 等全部落定再回：强杀兜底之后退出事件一定会来；再封个顶，坏桩不吊死关停。
      await Promise.race([
        Promise.all(handles.map((handle) => handle.done)),
        new Promise((resolve) => setTimeout(resolve, STOP_GRACE_MS * 2 + 1_000).unref()),
      ]);
    },

    async awaitExit(sessionId, timeoutMs) {
      const handle = handleOf(sessionId);
      // 「落定」只认出册：finalized 在收尾序列的开头就置真，工作目录的收回排在它之后，
      // 此时按 finalized 放行，紧跟着的重启抽好的新检出会被旧收尾删掉（2026-11-29 CI 实弹：
      // Linux 上稳定复现 spawn tar ENOENT｜目录存在：false，Windows 上时序宽撞不上）。
      // done 在 rm 与出册之后才兑现，等它才安全。
      if (handle === undefined) return true;
      const outcome = await Promise.race([
        handle.done.then(() => true),
        new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), timeoutMs);
          timer.unref();
        }),
      ]);
      return outcome;
    },

    dispose() {
      for (const timer of allTimers) deps.timers.clear(timer);
      allTimers.clear();
    },

    reconcileAtBoot() {
      // 对账的条目不广播：这个时刻还没有任何流开着（服务刚要起来）。
      return reconcileSessionsAtBoot(deps, ctx, () => undefined);
    },
  };
}
