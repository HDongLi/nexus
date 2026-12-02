import { createHash, randomUUID, randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { LineBuffer, formatCommand, parseAgentLine } from "./adapter.ts";
import { buildAgentEnv } from "./process.ts";
import { createAgentStore, type AgentHandle } from "./agent-store.ts";
import { applyAgentEvent } from "./agent-events.ts";
import type { AssistantRecord, SessionRow } from "./repo.ts";
import { reconcileSessionsAtBoot } from "./reconcile.ts";
import { SESSION_STOPPED } from "./events.ts";
import {
  createSessionsContext,
  CREDENTIAL_BYTES,
  START_TIMEOUT_MS,
  STOP_GRACE_MS,
  type LaunchCause,
  type LaunchedProcess,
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
 */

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
    if (handle.working) {
      await store.appendSystemEntry(handle.sessionId, "进程退出了，它正在处理的那一轮没有做完。");
    }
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

  async function launchInner(input: {
    session: SessionRow;
    assistant: AssistantRecord;
    /** 2026-11-29 第 5 片加盖：动因加 queue，操作者可以没有（平台自己带起的）——形状同 Supervisor.launch。 */
    cause: LaunchCause;
    actorId: string | undefined;
    traceId: string | undefined;
    workspaceDir: string | undefined;
    cwd?: string | undefined;
  }): Promise<"launched" | "already" | "failed"> {
    const { session, assistant, cause, actorId, traceId, workspaceDir, cwd } = input;
    // 收尾中的旧进程先等它落定（停止是异步序列，登记要等它出册才许新进程进来），防两个进程抢一个会话。
    const existing = registry.get(session.id);
    if (existing !== undefined) {
      if (!existing.finalized && existing.exitReason === undefined) return "already";
      await Promise.race([
        existing.done,
        new Promise((resolve) => {
          const timer = setTimeout(resolve, STOP_GRACE_MS + 5_000);
          timer.unref();
        }),
      ]);
    }
    // 凭据：32 字节随机数、base64url，库里只存 SHA-256（A-25、设计 04「进程」）。
    const credential = randomBytes(CREDENTIAL_BYTES).toString("base64url");
    const tokenHash = createHash("sha256").update(credential).digest("hex");
    const at = ctx.now();
    await deps.repo.insertCredential(deps.db, {
      id: randomUUID(),
      sessionId: session.id,
      tokenHash,
      createdAt: at,
    });
    await deps.repo.updateSession(deps.db, session.id, {
      status: "starting",
      working: false,
      assistant: assistant.id,
      lastActivityAt: at,
    });

    let proc: LaunchedProcess;
    try {
      proc = deps.launcher({
        command: assistant.command as string[],
        env: buildAgentEnv({
          sessionId: session.id,
          credential,
          apiBase: deps.apiBase ?? "",
          assistant,
          warn: (info, message) => deps.log.warn(info, message),
        }),
        // 说会话站在自己的检出里；沙盒会话站在任务工作树里（只有 cwd，进程退出不摘树）。
        cwd: workspaceDir ?? cwd,
      });
    } catch (err) {
      // 启动器当场报错：不留进程（A-14）。凭据行删掉、状态回 stopped；底层原因进日志（A-06）。
      await deps.repo.deleteCredentialsOfSession(deps.db, session.id);
      await deps.repo.updateSession(deps.db, session.id, { status: "stopped" });
      log("error", { sessionId: session.id, requestId: traceId, err }, "代理进程拉不起来");
      return "failed";
    }

    let doneResolve: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      doneResolve = resolve;
    });
    const handle: AgentHandle = {
      sessionId: session.id,
      projectId: session.projectId,
      kind: session.kind,
      proc,
      buffer: new LineBuffer(),
      decoder: new TextDecoder(),
      readyTimer: undefined,
      reminders: new Map(),
      pending: [],
      ready: false,
      working: false,
      finalized: false,
      cause,
      actorId,
      traceId,
      exitReason: undefined,
      stopActorId: undefined,
      stopTraceId: undefined,
      workspaceDir,
      chain: Promise.resolve(),
      done,
      doneResolve,
    };
    registry.set(session.id, handle);
    handle.readyTimer = timers.set(() => {
      if (handle.finalized) return;
      // 60 秒没就绪：结束进程（A-14）。原因钉成 start_timeout，退出事件走 finalize。
      handle.exitReason = "start_timeout";
      void proc.forceKill();
    }, START_TIMEOUT_MS);
    proc.onExit((code) => {
      handle.chain = handle.chain.then(() => finalize(handle, code));
      void handle.chain;
    });
    proc.stdout?.on("data", (chunk: Uint8Array) => {
      // TextDecoder 开流模式解码：四字节字符跨块也不会被拆坏（A-34 一字不差）。
      const text = handle.decoder.decode(chunk, { stream: true });
      for (const line of handle.buffer.push(text)) {
        applyAgentEvent({
          deps,
          ctx,
          store,
          publish,
          timers,
          log,
          handle,
          event: parseAgentLine(line),
        });
      }
    });
    proc.stdout?.on("close", () => {
      // 残尾：很多助手不打收尾换行。
      const last = handle.buffer.flush();
      if (last !== undefined)
        applyAgentEvent({
          deps,
          ctx,
          store,
          publish,
          timers,
          log,
          handle,
          event: parseAgentLine(last),
        });
    });
    // stderr 接住扔掉：不消费它，代理话多时会把自己堵死。要看的输出走 stdout 的线协议。
    proc.stderr?.resume();

    // 有历史就续接（A-20）：助手声明不支持的，记一条系统条目；支持的把上下文标识递过去。
    // 标识只在重置时换新（A-19），平台不读任何助手的私有文件。
    if (session.lastSeq > 0 && assistant.resume === false) {
      void (handle.chain = handle.chain.then(async () => {
        await store.appendSystemEntry(
          handle.sessionId,
          "这个助手不支持续接：代理看不到之前的对话。",
        );
      }));
    } else if (session.lastSeq > 0) {
      try {
        proc.writeLine(formatCommand({ type: "resume", contextId: session.contextId }));
      } catch (err: unknown) {
        log("warn", { sessionId: session.id, err }, "续接命令没有送进去");
      }
    }
    return "launched";
  }

  return {
    /** 在跑（或拉起中）且没有收尾在途的，才算「在」：停止点过头的会话，业务上当作不在（A-23 的缝）。 */
    isLive: (sessionId) => {
      const handle = handleOf(sessionId);
      return handle !== undefined && !handle.finalized && handle.exitReason === undefined;
    },
    isWorking: (sessionId) => handleOf(sessionId)?.working === true,

    async launch({ session, assistant, cause, actorId, traceId, workspaceDir, cwd }) {
      if (reserving.has(session.id)) return "already";
      reserving.add(session.id);
      try {
        return await launchInner({
          session,
          assistant,
          cause,
          actorId,
          traceId,
          workspaceDir,
          ...(cwd === undefined ? {} : { cwd }),
        });
      } finally {
        reserving.delete(session.id);
      }
    },

    requestStop({ sessionId, reason, actorId, traceId, graceMs }) {
      const handle = handleOf(sessionId);
      if (handle === undefined || handle.finalized) return false;
      handle.exitReason = reason;
      handle.stopActorId = actorId;
      handle.stopTraceId = traceId;
      handle.proc.requestExit();
      timers.set(() => {
        if (!handle.finalized) void handle.proc.forceKill();
      }, graceMs ?? STOP_GRACE_MS);
      return true;
    },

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
      try {
        handle.proc.writeLine(formatCommand({ type: "interrupt" }));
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
