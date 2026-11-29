import {
  platformCaller,
  type ExitReason,
  type ReceiptRow,
  type SandboxSnapshot,
} from "@nexus/sessions";
import { TASK_RESUMED, TASK_WAITING } from "./events.ts";
import type { TaskRow } from "./repo.ts";
import type { QueueContext } from "./shared.ts";

/**
 * 收尾状态机里「转给人」和「回到在跑」的半边（设计 05「完成检测与收尾」，规格 Q-25、Q-28 到 Q-33）。
 * 和 settle.ts 分开只因为铁律 8 的行数上限：回执的处理（合入、冲突、报失败、收场）在那边，
 * 这里是几种转等人的写法、等人的任务怎么回到在跑、没有新回执时看它停了没与空了多久。只读库，
 * 只有空闲满时限转等人前看一眼改动（listSandboxes）碰 git（规格 Q-46）。
 */

/** 写进 reason 的人话。文案不固定，页面不解析；集成测试按关键词对（规格各条的「reason 含」）。 */
export const REASONS = {
  mergedByPerson: "沙盒由人合入",
  sandboxDiscarded: "沙盒已经被废弃，活没有做完",
  merged: "已合入默认分支",
  noChanges: "代理报告做完，分支上没有改动",
  blocked: "代理要人裁决",
  failedReported: "代理报告失败",
  exited: "代理自己退出了，活没有做完",
  stopped: "会话被停掉了，活没有做完",
  restart: "平台重启时这个任务正在做",
  notUp: "代理没有起来，活没有做完",
} as const;

export const conflictRound = (round: number): string =>
  `合入撞上冲突（第 ${String(round)} 轮），已让代理解冲突`;
export const conflictExhausted = (rounds: number): string => `冲突 ${String(rounds)} 轮未解`;
export const mergeFailed = (count: number): string =>
  `合入失败（第 ${String(count)} 次），下一拍重试`;
export const mergeFailedExhausted = (count: number): string => `合入连续失败 ${String(count)} 次`;
const idleNoChanges = (idleMs: number): string =>
  `空闲 ${String(Math.round(idleMs / 60_000))} 分钟没有交回执，分支上没有改动`;
const idleWithChanges = "代理停下后没有交回执，分支上有改动";

/** 会话停了的原因 → 等人的 cause 与人话（规格 Q-29、Q-30；启动超时按「被停」记、原因写明代理没有起来）。 */
export function stoppedCause(reason: ExitReason | null): WaitingSpec {
  if (reason === "exited") return { cause: "exited", reason: REASONS.exited };
  if (reason === "platform_restart") return { cause: "restart", reason: REASONS.restart };
  if (reason === "start_timeout") return { cause: "stopped", reason: REASONS.notUp };
  return { cause: "stopped", reason: REASONS.stopped };
}

/** 一句回话之前（不晚于它）交来的最后一份回执的序号：游标定在那句回话之后（规格 Q-33）。 */
export function cursorBeforeReply(
  receipts: readonly Pick<ReceiptRow, "seq" | "at">[],
  replyAt: Date,
): number | undefined {
  let cursor: number | undefined;
  for (const receipt of receipts) {
    if (receipt.at.getTime() <= replyAt.getTime()) cursor = receipt.seq;
  }
  return cursor;
}

/**
 * 转等人时带的东西。受阻那一回必带触发它的回执序号（2026-11-30 T-0043，审查 D-03：任务行上也记下它，
 * 页面按它只取那一份回执来列要裁决的事）。别的原因带不带回执都行——冲突满轮、合入连续失败那两样的事件里
 * 带着那份 done 回执的序号，可它不是「要人裁决的事」，不进任务行。
 */
export type WaitingSpec =
  | {
      cause: "blocked";
      reason: string;
      receiptSeq: number;
      conflictRounds?: number;
      mergeFailures?: number;
    }
  | {
      cause: "stalled" | "exited" | "stopped" | "restart" | "conflict";
      reason: string;
      /** 有回执才带（规格 Q-53 的事件表）。 */
      receiptSeq?: number;
      conflictRounds?: number;
      mergeFailures?: number;
    };

/**
 * 转等人（设计 05：转等人时记两样）：waiting_seq 是会话此刻的 lastSeq，事件里的 receiptSeq 是触发它的那份回执。
 * 2026-11-30 起记第三样 waiting_receipt_seq（T-0043）：每次进等人都写——受阻是那份回执的序号，别的原因是空。
 * 回到在跑的几条路清掉空闲计时。回 undefined 是对不上现状（这一拍里被人改了），调用方跳过。
 */
export async function toWaiting(
  ctx: QueueContext,
  task: TaskRow,
  snap: SandboxSnapshot,
  spec: WaitingSpec,
): Promise<TaskRow | undefined> {
  return ctx.deps.db.transaction(async (tx) => {
    const row = await ctx.transition(tx, task, {
      status: "waiting",
      reason: spec.reason,
      waitingSeq: snap.session?.lastSeq ?? 0,
      idleSince: null,
      waitingReceiptSeq: spec.cause === "blocked" ? spec.receiptSeq : null,
      ...(spec.receiptSeq === undefined ? {} : { receiptSeq: spec.receiptSeq }),
      ...(spec.conflictRounds === undefined ? {} : { conflictRounds: spec.conflictRounds }),
      ...(spec.mergeFailures === undefined ? {} : { mergeFailures: spec.mergeFailures }),
    });
    if (row === undefined) return undefined;
    await ctx.emit(
      tx,
      TASK_WAITING,
      task.id,
      {
        taskId: task.id,
        projectId: task.projectId,
        sandboxId: task.sandboxId ?? "",
        cause: spec.cause,
        ...(spec.receiptSeq === undefined ? {} : { receiptSeq: spec.receiptSeq }),
      },
      undefined,
    );
    return row;
  });
}

/**
 * 等人的任务回到在跑（规格 Q-32）：会话里有一条真人条目晚于 waiting_seq、其后有代理的条目才算。
 * 游标定在那句回话之后，接着按上面的行处理新回执；回到在跑就重新数（轮数、合入失败数清零，2026-11-29 设计定下）。
 * 触发等人的回执序号一并清空（2026-11-30 T-0043）：这一行不再是「等人」，页面不再列那份裁决。
 * 不满足回 undefined：这一拍什么都不动。
 */
export async function resumeOnReply(
  ctx: QueueContext,
  task: TaskRow,
  snap: SandboxSnapshot,
  now: Date,
): Promise<TaskRow | undefined> {
  const session = snap.session;
  const reply = session?.lastHumanEntry ?? null;
  if (
    session === undefined ||
    reply === null ||
    task.waitingSeq === null ||
    reply.seq <= task.waitingSeq ||
    session.lastAgentEntrySeq <= reply.seq
  ) {
    return undefined;
  }
  const receipts = await ctx.deps.sessions.sessionReceipts(
    snap.sandbox.sessionId,
    task.receiptSeq,
    ctx.deps.tuning.receiptBatch,
  );
  const cursor = cursorBeforeReply(receipts, reply.at) ?? task.receiptSeq;
  return ctx.deps.db.transaction(async (tx) => {
    const row = await ctx.transition(tx, task, {
      status: "running",
      reason: "",
      receiptSeq: cursor,
      idleSince: now,
      conflictRounds: 0,
      mergeFailures: 0,
      waitingSeq: null,
      waitingReceiptSeq: null,
    });
    if (row === undefined) return undefined;
    await ctx.emit(
      tx,
      TASK_RESUMED,
      task.id,
      {
        taskId: task.id,
        projectId: task.projectId,
        cause: "message",
        actorId: reply.senderId,
      },
      undefined,
    );
    return row;
  });
}

/**
 * 没有新回执（设计 05 那张表的最后两行）：会话停了转等人（规格 Q-29、Q-30）；
 * 没停就数空闲，满了转等人，原因按分支上有没有改动分开写（规格 Q-28）。
 * 空闲的起算：派发完成时置成派发时刻，看到在处理就清空，看到从在处理变不在处理就置成现在。
 */
export async function onNoReceipt(
  ctx: QueueContext,
  task: TaskRow,
  snap: SandboxSnapshot,
  now: Date,
): Promise<void> {
  const session = snap.session;
  if (session === undefined || session.status === "stopped") {
    await toWaiting(ctx, task, snap, stoppedCause(session?.lastExitReason ?? null));
    return;
  }
  if (session.working) {
    if (task.idleSince !== null) {
      await ctx.deps.db.transaction((tx) => ctx.transition(tx, task, { idleSince: null }));
    }
    return;
  }
  if (task.idleSince === null) {
    await ctx.deps.db.transaction((tx) => ctx.transition(tx, task, { idleSince: now }));
    return;
  }
  if (now.getTime() - task.idleSince.getTime() < ctx.deps.tuning.idleMs) return;
  // 满了：这一拍唯一的 git——看一眼分支上有没有改动。
  const views = await ctx.deps.sessions.listSandboxes(platformCaller(), task.projectId);
  const view = views?.find((candidate) => candidate.row.id === task.sandboxId);
  const changed = view !== undefined && ((view.ahead ?? 0) > 0 || view.dirty);
  await toWaiting(ctx, task, snap, {
    cause: "stalled",
    reason: changed ? idleWithChanges : idleNoChanges(ctx.deps.tuning.idleMs),
  });
}
