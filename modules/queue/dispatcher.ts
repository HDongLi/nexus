import type { LogThrottle } from "@nexus/timers";
import { guarded } from "@nexus/timers";
import { randomUUID } from "node:crypto";
import { dispatch } from "./dispatch.ts";
import { disposePending } from "./dispose.ts";
import { isOpenStatus, pickNext } from "./order.ts";
import { settle } from "./settle.ts";
import type { QueueContext } from "./shared.ts";

/**
 * 派发器的一拍（设计 05「派发器」；规格 Q-22、Q-44 到 Q-49）。定时器、互斥、叫醒、关停那件东西
 * （createDispatcher）和异常隔离与日志限流（createLogThrottle、guarded）2026-12-03（T-0089，设计 09 裁决 2）
 * 原样搬进了基础包 `@nexus/timers`：数据工单的派工器要同一件东西，本模块改从包里拿，行为不变。
 *
 * 相容于条款 15 的四条理由（规格「写者唯一」一节）：它不占线程，醒一次是一串有限的异步步骤；
 * 定时器的句柄记在模块里（登记），关停钩子清掉它；定时器 unref 不吊住进程；状态全在库里，
 * 进程死了下次启动对账接上。旧系统的两个教训都堵上：定时器有登记，一拍的异常进日志。
 *
 * 定时器只经构造参数 timers 设与清（和会话模块同形状），真实现每个都 unref。
 */

/**
 * 一拍的骨架（设计 05「一拍里步骤的次序」）：有在途任务或待处置沙盒的工程逐个过，工程级隔离。
 * 能碰 git 和进程的只有建沙盒、合入、废弃、清单四样调用，各自只在派发、收尾的合入分支、处置、转等人里出现
 * （规格 Q-46 一拍只读库）。
 */
export async function runTick(ctx: QueueContext, throttle: LogThrottle): Promise<void> {
  const { db, repo, log } = ctx.deps;
  // 随机编号进这一拍的每条日志（规格 Q-49）。
  const tickId = randomUUID();
  const projects = await repo.projectsWithOpenWork(db);
  for (const projectId of projects) {
    try {
      await projectBeat(ctx, throttle, projectId, tickId);
    } catch (err: unknown) {
      log.error({ err, projectId, tickId }, "这个工程的这一拍没有跑完");
    }
  }
}

async function projectBeat(
  ctx: QueueContext,
  throttle: LogThrottle,
  projectId: string,
  tickId: string,
): Promise<void> {
  const { db, repo, log } = ctx.deps;
  const guard = (task: { id: string }, step: "settle" | "dispatch", work: () => Promise<void>) =>
    guarded(log, throttle, { taskId: task.id, tickId, step }, work);
  // ⓪ 处置：每条待处置的任务（不带强制的废弃）。
  let tasks = await repo.listForTick(db, projectId);
  await disposePending(ctx, tasks, throttle, tickId);
  // ① 收尾：每条在跑或等人的任务（按入队先后）。
  for (const task of tasks) {
    if (task.status !== "running" && task.status !== "waiting") continue;
    await guard(task, "settle", () => settle(ctx, task));
  }
  // ② 处置再来一遍（① 里刚收场的，同一拍就收，不等下一拍）。
  tasks = await repo.listForTick(db, projectId);
  await disposePending(ctx, tasks, throttle, tickId);
  // ③ 派发：有在跑的不派；派发在途的那条只读快照看它就绪没；否则取排在最前的那条。
  const open = tasks.filter((task) => isOpenStatus(task.status));
  if (open.some((task) => task.status === "running")) return;
  const inFlight = open.find((task) => task.status === "queued" && task.dispatchStartedAt !== null);
  const target = inFlight ?? pickNext(open.filter((task) => task.status === "queued"));
  if (target === undefined) return;
  await guard(target, "dispatch", () => dispatch(ctx, target, tasks, throttle, tickId));
}
