import { createDispatcher, guarded, createLogThrottle, type Dispatcher } from "@nexus/timers";
import { randomUUID } from "node:crypto";
import type { TimerHandle } from "@nexus/timers";
import { type Claimed, runJob } from "./call.ts";
import { JOB_FAILED, JOB_STARTED } from "./events.ts";
import type { JobRow } from "./schema.ts";
import { NO_TARGET_SENTENCES, type NoTargetReason } from "./sentences.ts";
import type { DataJobsContext } from "./shared.ts";

/**
 * 派工器（设计 09「派工那一跳」，2026-12-03 T-0089；规格 DJ-43 到 DJ-45、DJ-53 到 DJ-55）。规格里的「工人」在代码里的样子：
 * 队列那件按需醒来的定时器（createDispatcher，现在住在 @nexus/timers）加一张在途调用的登记表。
 *
 * 每一拍只做两样：数在跑的、领单——领到在跑的数够 concurrency 为止（全平台一个数，不分工程）。
 * 一拍里除了领单只读库（规格 DJ-44、DJ-25）：数在跑的、取排队的、领单三句 SQL；取目标那几句在领单的事务里；
 * 不碰暂存、不调执行器（③ 起都在事务之后）。领到的才起一条 flight。
 *
 * 不留线程（规格 DJ-54、任务书 §11 条款 15）：等工程回应期间只是一条挂着的 ssh 子进程和一个 Promise；
 * 定时器只经构造参数 timers 设与清，句柄记在这里，真实现 unref。在途调用登记表的形状照发布模块的 runner.ts：
 * 关停先置 stopping、清派工器的定时器、中止每条在跑的命令，至多等 shutdownWaitMs；flight 看到 stopping 直接返回、
 * 不写任何状态（规格 DJ-55）——在途那条停在排队或在跑，留给启动对账。
 */

export interface Handoff {
  /** 叫醒一拍（收齐、收口、导出入队、重试、启动对账之后）。关停之后不再叫得醒。 */
  wake(): void;
  /** 直接连跑一拍并等它跑完（测试直接调）。 */
  tick(): Promise<void>;
  /** 没有在跑的一拍、没有在途的工单时兑现。 */
  whenIdle(): Promise<void>;
  /** 关停：清定时器、不再派新的、中止在途的调用，至多等 shutdownWaitMs。不改任何工单的状态。 */
  shutdown(): Promise<void>;
  state(): { inFlight: number; stopping: boolean; scheduled: boolean; running: boolean };
}

interface Flight {
  flight: Promise<void>;
  abort: AbortController;
}

interface ResolvedTarget {
  serverId: string;
  serverName: string;
  port: number;
}

/** 工程的数据接口在哪：发布绑定 → 服务器的连接档案和应用根目录。有一样取不到就是「没有可达的数据接口」，各一句人话。 */
async function resolveTarget(
  ctx: DataJobsContext,
  projectId: string,
): Promise<ResolvedTarget | { reason: NoTargetReason }> {
  const { executor, deployedTarget, servers } = ctx.deps;
  if (!executor.configured) return { reason: "noKey" };
  const target = await deployedTarget(projectId);
  if (target === undefined) return { reason: "neverDeployed" };
  const connection = await servers.connectionOf(target.serverId);
  if (connection === undefined) return { reason: "noConnection" };
  const facts = await servers.factsOf(target.serverId);
  if (facts === undefined) return { reason: "serverGone" };
  if (facts.appRoot === "") return { reason: "noAppRoot" };
  if (target.port <= 0) return { reason: "noPort" };
  return { serverId: target.serverId, serverName: facts.name, port: target.port };
}

/**
 * 领单（规格 DJ-45、DJ-46）：一个事务——核对还是排队才置在跑、记开始时刻和服务器，发 started；
 * 取不到目标就在同一个事务里置失败（unreachable），不碰执行器。回 lost 是别人刚改了（两个派工器实例抢同一条）。
 *
 * 取目标那几句（发布模块、服务器模块的只读查询）在开事务之前读（2026-12-03 实现定下，偏离设计稿的「在领单的事务里」）：
 * 它们走各自模块自己的连接，进程内的库只有一条连接，放在事务里会和事务互相等死（集成测试第一次跑实弹）；
 * 发布模块发起时也是先读 factsOf 再开事务。这几毫秒里绑定被停用也不碍领单：UPDATE 仍带状态条件；
 * 跑步骤时以领单记下的那台为准，发布绑定变了就不派到别的服务器上去（call.ts，2026-12-03 审查 D-07）。
 */
async function claim(ctx: DataJobsContext, job: JobRow): Promise<Claimed | "failed" | "lost"> {
  const target = await resolveTarget(ctx, job.projectId);
  return ctx.deps.db.transaction(async (tx) => {
    const { repo } = ctx.deps;
    if ("reason" in target) {
      const row = await repo.transition(tx, job.id, ["queued"], {
        status: "failed",
        reason: NO_TARGET_SENTENCES[target.reason],
        finishedAt: ctx.now(),
      });
      if (row !== undefined) {
        await ctx.emit(
          tx,
          JOB_FAILED,
          row.id,
          { dataJobId: row.id, projectId: row.projectId, kind: row.kind, cause: "unreachable" },
          undefined,
        );
      }
      return row === undefined ? "lost" : "failed";
    }
    const row = await repo.claim(tx, job.id, {
      startedAt: ctx.now(),
      serverId: target.serverId,
      serverName: target.serverName,
    });
    if (row === undefined) return "lost";
    await ctx.emit(
      tx,
      JOB_STARTED,
      row.id,
      { dataJobId: row.id, projectId: row.projectId, kind: row.kind, attempt: row.attempt },
      undefined,
    );
    return { serverId: target.serverId, serverName: target.serverName };
  });
}

export function createHandoff(ctx: DataJobsContext): Handoff {
  const { db, repo, timers, tuning, log } = ctx.deps;
  const flights = new Map<string, Flight>();
  let stopping = false;
  const throttle = createLogThrottle();

  /** 领到的才起一条 flight：登记、起状态机，收场时销账。抛了只记日志（状态停在在跑，启动对账接手）。 */
  function start(job: JobRow, claimed: Claimed): void {
    if (stopping || flights.has(job.id)) return;
    const abort = new AbortController();
    const entry: Flight = { flight: Promise.resolve(), abort };
    entry.flight = runJob(ctx, job, { signal: abort.signal, stopping: () => stopping }, claimed)
      .catch((err: unknown) => {
        log.error({ err, dataJobId: job.id }, "这条工单的步骤没有跑完");
      })
      .finally(() => {
        flights.delete(job.id);
      });
    flights.set(job.id, entry);
  }

  /** 一拍（设计 09「一条工单的步骤」的 ①）。 */
  async function tick(): Promise<void> {
    if (stopping) return;
    const tickId = randomUUID();
    let running: number;
    try {
      running = await repo.countRunning(db);
    } catch (err: unknown) {
      log.error({ err, tickId }, "数不出在跑的工单，这一拍跳过");
      return;
    }
    // 这一拍里领单出了错的那几条：跳过它们接着取下一条，下一拍它们重来（规格 DJ-53，同队列一拍里一条任务的异常不拖死别的）。
    const skipped: string[] = [];
    while (running < tuning.concurrency && !stopping) {
      let next: JobRow | undefined;
      try {
        next = await repo.firstQueued(db, skipped);
      } catch (err: unknown) {
        log.error({ err, tickId }, "取不出排队的工单，这一拍跳过");
        return;
      }
      if (next === undefined) return;
      // 每条工单的领单包一层 guarded：出错的只记日志（带工单编号），不往上抛。
      const info = { taskId: next.id, tickId, step: "claim", dataJobId: next.id };
      const outcome = await guarded(log, throttle, info, () => claim(ctx, next));
      if (outcome === undefined) {
        skipped.push(next.id);
        continue;
      }
      // 领单没对上（lost）的这一拍也不再取它：取排队的和领单的两句哪天对不上（比如取的那句多取了收件中的），
      // 这一条每轮都被取出来、又领不到，一拍就空转不结束（2026-12-03 审查 D-04 的改坏 M16 实弹）。
      if (outcome === "lost") {
        skipped.push(next.id);
        continue;
      }
      if (outcome === "failed") continue;
      running += 1;
      start(next, outcome);
    }
  }

  const dispatcher: Dispatcher = createDispatcher({
    runTick: tick,
    hasOpenWork: () => repo.hasQueued(db),
    timers,
    tickMs: tuning.tickMs,
    shutdownWaitMs: tuning.shutdownWaitMs,
    log,
  });

  return {
    wake: () => dispatcher.wake(),
    tick: () => dispatcher.runTick(),
    async whenIdle() {
      await dispatcher.whenIdle();
      for (;;) {
        const current = [...flights.values()];
        if (current.length === 0) return;
        await Promise.all(current.map((entry) => entry.flight));
      }
    },
    async shutdown() {
      stopping = true;
      await dispatcher.shutdown();
      // 先叫状态机收手（它们看到 stopping 就返回），再收命令（执行器收掉进程、拒绝成 aborted）。
      const pending = [...flights.values()];
      for (const entry of pending) entry.abort.abort();
      if (pending.length === 0) return;
      await new Promise<void>((resolve) => {
        let handle: TimerHandle | undefined;
        const done = (): void => {
          if (handle !== undefined) timers.clear(handle);
          resolve();
        };
        handle = timers.set(done, tuning.shutdownWaitMs);
        void Promise.all(pending.map((entry) => entry.flight)).then(done, done);
      });
    },
    state: () => ({
      inFlight: flights.size,
      stopping,
      scheduled: dispatcher.state().scheduled,
      running: dispatcher.state().running,
    }),
  };
}
