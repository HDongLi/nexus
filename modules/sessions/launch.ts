import { createHash, randomBytes, randomUUID } from "node:crypto";
import { adapterAssistantOf, findAdapter } from "./adapters.ts";
import { LineBuffer, StderrRing, type AgentParser, type ParserContext } from "./adapter.ts";
import { applyAgentEvent } from "./agent-events.ts";
import type { AgentHandle, AgentStore, LaunchInput, PublishFn } from "./agent-store.ts";
import { buildAgentEnv, resolveLaunchCommand } from "./process.ts";
import {
  CREDENTIAL_BYTES,
  type LaunchedProcess,
  type ResolvedDeps,
  type SessionsContext,
  START_TIMEOUT_MS,
  STOP_GRACE_MS,
} from "./shared.ts";
import type { Timers } from "@nexus/timers";

/**
 * 拉起那一段（2026-12-02 T-0068 从 supervisor.ts 拆出，只因为铁律 8 的行数上限；设计 04b「适配器的接缝」点名了这个文件）。
 * 监管器的其余一生（收尾、停、投递、关停）还在 supervisor.ts，这里经 parts 回调它们。
 *
 * 适配器进来之后这一段多了五处：先 prepare 再拉起（命令行由适配器按会话种类拼）；拉起后先写握手；
 * 一行输出交给适配器的解析器、回几个事件落几件；续接在拉起时决定的适配器不再收标准输入上的 resume；
 * 续不上（resume_failed）换标识重起一次（规格 A-20 勘误，设计 04b 待裁点 3）。
 * 入参的形状 `LaunchInput` 住在 agent-store.ts（句柄要存着它；本文件依赖那边，反向引用会成环）。
 */

export type LaunchOutcome = "launched" | "already" | "failed";

export interface LauncherParts {
  deps: ResolvedDeps;
  ctx: SessionsContext;
  store: AgentStore;
  publish: PublishFn;
  timers: Timers;
  log: (level: "warn" | "error", info: Record<string, unknown>, message: string) => void;
  registry: Map<string, AgentHandle>;
  /** 正在拉起的会话：登记要在第一个 await 之前占位，两个并发启动才只起一个进程（A-12）。 */
  reserving: Set<string>;
  /** 收尾序列（在 supervisor.ts）：进程退出的那一次走它。 */
  finalize(handle: AgentHandle, exitCode: number | null): Promise<void>;
}

/**
 * 进程的输出怎么接（监管器和试一下共用）：标准输出按行交给 onLine；要看标准错误的留进环形缓冲
 * （设计 04b「退出之前的话」），不看的消费掉——不消费，话多的代理会把自己堵死在管道缓冲上。
 */
export function tapProcess(
  proc: LaunchedProcess,
  input: { wantsStderr: boolean; onLine(line: string): void },
): StderrRing | undefined {
  const buffer = new LineBuffer();
  const decoder = new TextDecoder();
  proc.stdout?.on("data", (chunk: Uint8Array) => {
    // TextDecoder 开流模式解码：四字节字符跨块也不会被拆坏（A-34 一字不差）。
    for (const line of buffer.push(decoder.decode(chunk, { stream: true }))) input.onLine(line);
  });
  proc.stdout?.on("close", () => {
    // 残尾：很多助手不打收尾换行。
    const last = buffer.flush();
    if (last !== undefined) input.onLine(last);
  });
  const ring = input.wantsStderr ? new StderrRing() : undefined;
  if (ring !== undefined && proc.stderr !== null) {
    const stderrDecoder = new TextDecoder();
    proc.stderr.on("data", (chunk: Uint8Array) =>
      ring.push(stderrDecoder.decode(chunk, { stream: true })),
    );
  } else {
    proc.stderr?.resume();
  }
  return ring;
}

export function createAgentLauncher(parts: LauncherParts): {
  launch(input: LaunchInput): Promise<LaunchOutcome>;
  launchInner(input: LaunchInput): Promise<LaunchOutcome>;
} {
  const { deps, ctx, store, publish, timers, log, registry, reserving, finalize } = parts;
  const info = deps.log.info;

  /** 一个 handle 的内部收场（续不上重起时旧进程用）：不写 stopped、不发事件、不收检出。 */
  const retire = (handle: AgentHandle): void => {
    handle.finalized = true;
    if (handle.readyTimer !== undefined) timers.clear(handle.readyTimer);
    store.clearReminders(handle);
    registry.delete(handle.sessionId);
    handle.doneResolve();
  };

  /**
   * 续不上原来的对话（规格 A-20 勘误、设计 04b 待裁点 3）：记一条说明，换标识重起一次，只重试一次。
   * 旧进程按内部重试收场——它一条消息都没处理过，检出还是干净的，沿用；状态不翻 stopped、不发 stopped 事件，
   * 对外面看这是一次启动。
   */
  async function restartAfterResumeFailure(handle: AgentHandle): Promise<void> {
    if (handle.finalized) return;
    await store.appendSystemEntry(handle.sessionId, "接不上原来的对话，从这里重新开始。");
    // 不是续接的启动、已经重起过一次、或者这几毫秒里有人请了退：说明记下了就够了，剩下的交给进程自己退出。
    if (!handle.resumeRequested || handle.retriedResume || handle.exitReason !== undefined) return;
    // 2026-12-10 T-0113：发消息自动唤醒（A-23）排进 handle.pending 的待投递消息在换号重起时转交给新句柄，不丢首条唤醒消息。
    const pending = handle.pending.splice(0);
    retire(handle);
    void handle.proc.forceKill();
    await deps.repo.deleteCredentialsOfSession(deps.db, handle.sessionId);
    const contextId = randomUUID();
    await deps.repo.updateSession(deps.db, handle.sessionId, { contextId });
    const fresh = await deps.repo.findSessionById(deps.db, handle.sessionId);
    if (fresh === undefined) return;
    log(
      "warn",
      { sessionId: handle.sessionId, assistant: handle.assistantId },
      "续不上原来的对话，换了标识重起一次",
    );
    const outcome = await launch({ ...handle.launchInput, session: fresh, restarted: true });
    const next = outcome === "launched" ? registry.get(handle.sessionId) : undefined;
    if (next !== undefined && !next.finalized && pending.length > 0) {
      if (next.ready) {
        next.chain = next.chain.then(async () => {
          for (const item of pending) await store.deliver(next, item);
        });
      } else {
        next.pending.push(...pending);
      }
    }
  }

  async function launchInner(input: LaunchInput): Promise<LaunchOutcome> {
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
    const adapter = findAdapter(assistant.adapter);
    if (adapter === undefined) {
      log(
        "error",
        { sessionId: session.id, requestId: traceId, adapter: assistant.adapter },
        "这种助手没有登记适配器，拉不起来",
      );
      return "failed";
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

    // 有历史就续接（A-20）。标识只在重置和续不上时换新（A-19），平台不读任何助手的私有文件。
    // 续接在拉起时决定的适配器（resumeAtLaunch）由 prepare 写进命令行，这里只算「要不要续、续哪个」。
    const hasHistory = session.lastSeq > 0;
    const resumeId =
      hasHistory && assistant.resume !== false && input.restarted !== true
        ? session.contextId
        : undefined;

    let proc: LaunchedProcess;
    let parser: AgentParser;
    try {
      const adapterAssistant = adapterAssistantOf(assistant);
      const kind = session.kind as "main" | "chat" | "sandbox";
      const targetCwd = workspaceDir ?? cwd;
      const prepared = adapter.prepare({
        assistant: adapterAssistant,
        kind,
        contextId: session.contextId,
        resume: resumeId,
      }).command;
      const parserContext: ParserContext = {
        cwd: targetCwd,
        projectsRoot: deps.projectsRoot,
        dataDir: deps.dataDir,
      };
      if (info !== undefined) parserContext.log = (i, m) => info.call(deps.log, i, m);
      parser = adapter.createParser(parserContext);
      if (adapter.connect !== undefined) {
        // 2026-12-10 T-0113 §2.1：常驻服务型适配器（OpenHands）走进程内免代理协议桥，零 OS 子进程开销。
        proc = adapter.connect({
          assistant: adapterAssistant,
          kind,
          projectId: session.projectId,
          contextId: session.contextId,
          resume: resumeId,
          cwd: targetCwd,
          sessionEnv: {
            sessionId: session.id,
            credential,
            apiBase: deps.apiBase ?? "",
          },
          openhands: deps.openhands,
          ...(deps.resolveProjectCapabilities === undefined
            ? {}
            : { resolveProjectCapabilities: deps.resolveProjectCapabilities }),
          warn: (infoOfEnv, message) =>
            deps.log.warn({ sessionId: session.id, ...infoOfEnv }, message),
        });
      } else {
        // 启动器当场报错（A-14）：不留进程。Windows 上 bare 名字先经 PATH 和 PATHEXT 解析（待裁点 13）。
        proc = deps.launcher({
          command: await resolveLaunchCommand(prepared),
          env: buildAgentEnv({
            sessionId: session.id,
            credential,
            apiBase: deps.apiBase ?? "",
            assistant,
            warn: (infoOfEnv, message) => deps.log.warn(infoOfEnv, message),
          }),
          // 说会话站在自己的检出里；沙盒会话站在任务工作树里（只有 cwd，进程退出不摘树）。
          cwd: targetCwd,
        });
      }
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
      assistantId: assistant.id,
      adapter,
      proc,
      stderr: undefined,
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
      resumeRequested: resumeId !== undefined,
      retriedResume: input.restarted === true,
      stopCutTurn: false,
      chain: Promise.resolve(),
      done,
      doneResolve,
      launchInput: input,
    };
    registry.set(session.id, handle);

    const dispatch = (line: string): void => {
      if (handle.finalized) return;
      for (const event of parser(line)) {
        if (event.type === "resume_failed") {
          handle.chain = handle.chain
            .then(() => restartAfterResumeFailure(handle))
            .catch((err: unknown) => {
              log("error", { sessionId: session.id, err }, "续不上之后的重起没有做成");
            });
          continue;
        }
        applyAgentEvent({ deps, ctx, store, publish, timers, log, handle, event });
      }
    };
    handle.stderr = tapProcess(proc, { wantsStderr: adapter.wantsStderr, onLine: dispatch });
    handle.readyTimer = timers.set(() => {
      if (handle.finalized) return;
      // 60 秒没就绪：结束进程（A-14）。原因钉成 start_timeout，退出事件走 finalize。
      handle.exitReason = "start_timeout";
      void proc.forceKill();
    }, START_TIMEOUT_MS);
    proc.onExit((code, error) => {
      // 拉不起来的那一次（error 事件、没有 exit）：底层原因进日志，按「进程退出了、退出码 null」收场。
      if (error !== undefined)
        log("warn", { sessionId: session.id, requestId: traceId, err: error }, "代理进程拉不起来");
      handle.chain = handle.chain.then(() => finalize(handle, code));
      void handle.chain;
    });

    const write = (line: string, what: string): void => {
      try {
        proc.writeLine(line);
      } catch (err: unknown) {
        log("warn", { sessionId: session.id, err }, what);
      }
    };
    // 拉起后先写握手（Claude Code：control_request initialize，它的回应就是就绪）。
    for (const line of adapter.handshake()) write(line, "握手没有送进去");
    // 续接：在拉起时决定的适配器已经由 prepare 写进命令行；其余的照旧走标准输入（A-20）。
    // 助手声明不支持续接的，每次启动记一条系统条目。
    if (resumeId !== undefined && !adapter.resumeAtLaunch) {
      const line = adapter.formatCommand({ type: "resume", contextId: resumeId });
      if (line !== undefined) write(line, "续接命令没有送进去");
    } else if (hasHistory && assistant.resume === false) {
      void (handle.chain = handle.chain.then(async () => {
        await store.appendSystemEntry(
          handle.sessionId,
          "这个助手不支持续接：代理看不到之前的对话。",
        );
      }));
    }
    return "launched";
  }

  async function launch(input: LaunchInput): Promise<LaunchOutcome> {
    if (reserving.has(input.session.id)) return "already";
    reserving.add(input.session.id);
    try {
      return await launchInner(input);
    } finally {
      reserving.delete(input.session.id);
    }
  }

  return { launch, launchInner };
}
