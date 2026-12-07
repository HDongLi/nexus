import { toTask, type EnqueueResult, type TaskRow } from "@nexus/queue";
import { AppTasksError, appTasksErrorCodes } from "./codes.ts";
import { TASK_SUBMITTED } from "./events.ts";
import {
  secondsUntilNextUtcDay,
  secondsUntilNextUtcMinute,
  utcDayOf,
  utcMinuteOf,
} from "./limits.ts";
import type {
  AppTaskReceiptShape,
  SubmitAppTaskInput,
  SubmitAppTaskResponseShape,
} from "./schemas.ts";
import type { AppTasksContext } from "./shared.ts";
import { appTaskSource } from "./tokens.ts";

/**
 * 托管应用任务投递用例（AT-12、AT-13、AT-14、AT-17，设计 P4，2026-12-07）。
 * 1. 事务 1：单行 FOR UPDATE 原子核验并预占分钟/日计数（刷新 lastUsedAt）；
 * 2. 事务外直调 queue.enqueueInternal（守住铁律 7：跨模块不共享事务）；
 * 3. created 发审计事件并返回 201 最小 6 键回执；existing/blocked/invalid/异常均退还当日计数、保留分钟计数。
 */

export interface AuthenticatedAppTaskToken {
  id: string;
  projectId: string;
  name: string;
}

export interface SubmitAppTaskResult {
  status: 200 | 201;
  body: SubmitAppTaskResponseShape;
}

/** 经队列出口 toTask 归一后再投影最小 6 键回执，不回显 text/createdById/reason/sandboxId（AT-13）。 */
export function toReceipt(row: TaskRow): AppTaskReceiptShape {
  const task = toTask(row);
  return {
    id: task.id,
    projectId: task.projectId,
    status: task.status,
    priority: task.priority,
    dedupeKey: task.dedupeKey,
    createdAt: task.createdAt,
  };
}

async function tryRefundDaily(
  ctx: AppTasksContext,
  tokenId: string,
  dayKey: string,
  traceId: string | undefined,
): Promise<void> {
  try {
    await ctx.deps.repo.refundDailyCount(ctx.deps.db, tokenId, dayKey);
  } catch (err: unknown) {
    ctx.deps.log.error({ err, tokenId, dayKey, traceId }, "退还应用投递令牌当日计数失败");
  }
}

export async function submitAppTask(
  ctx: AppTasksContext,
  auth: AuthenticatedAppTaskToken,
  input: SubmitAppTaskInput,
  traceId: string | undefined,
): Promise<SubmitAppTaskResult> {
  const { db, repo } = ctx.deps;

  const dayKey = await db.transaction(async (tx) => {
    const row = await repo.findByIdForUpdate(tx, auth.id);
    if (row === undefined) {
      throw new AppTasksError(401, appTasksErrorCodes.tokenInvalid, "应用投递令牌缺失或无效");
    }
    const now = ctx.now();
    const minuteKey = utcMinuteOf(now);
    const dayKeyNow = utcDayOf(now);
    const minUsed = row.minuteWindow === minuteKey ? row.minuteCount : 0;
    const dayUsed = row.dailyWindow === dayKeyNow ? row.dailyCount : 0;

    if (row.rateLimitPerMinute !== null && minUsed >= row.rateLimitPerMinute) {
      const retryAfterSeconds = secondsUntilNextUtcMinute(now);
      throw new AppTasksError(
        429,
        appTasksErrorCodes.rateLimited,
        "应用投递令牌已达到每分钟请求上限，请稍后再试",
        { window: "minute", limit: row.rateLimitPerMinute, used: minUsed, retryAfterSeconds },
        retryAfterSeconds,
      );
    }
    if (row.dailyLimit !== null && dayUsed >= row.dailyLimit) {
      const retryAfterSeconds = secondsUntilNextUtcDay(now);
      throw new AppTasksError(
        429,
        appTasksErrorCodes.rateLimited,
        "应用投递令牌已达到当日新建任务上限，请明日再试",
        { window: "day", limit: row.dailyLimit, used: dayUsed, retryAfterSeconds },
        retryAfterSeconds,
      );
    }

    await repo.recordUsage(tx, auth.id, {
      minuteWindow: minuteKey,
      minuteCount: minUsed + 1,
      dailyWindow: dayKeyNow,
      dailyCount: dayUsed + 1,
      lastUsedAt: now,
    });
    return dayKeyNow;
  });

  let enqueued: EnqueueResult;
  try {
    enqueued = await ctx.deps.queue.enqueueInternal({
      projectId: auth.projectId,
      text: input.text,
      priority: input.priority ?? "low",
      source: appTaskSource(auth.id),
      ...(input.dedupeKey === undefined ? {} : { dedupeKey: input.dedupeKey }),
      traceId,
    });
  } catch (err: unknown) {
    await tryRefundDaily(ctx, auth.id, dayKey, traceId);
    throw err;
  }

  if (enqueued.kind === "created") {
    const receipt = toReceipt(enqueued.task);
    const inspectionRedacted = enqueued.hits.length > 0;
    try {
      await ctx.emit(
        undefined,
        TASK_SUBMITTED,
        {
          taskId: receipt.id,
          projectId: receipt.projectId,
          tokenId: auth.id,
          priority: receipt.priority,
          dedupeKey: receipt.dedupeKey,
          inspectionRedacted,
        },
        { subject: receipt.id, traceId },
      );
    } catch (err: unknown) {
      ctx.deps.log.error(
        { err, taskId: receipt.id, tokenId: auth.id, traceId },
        "记录应用任务投递审计事件失败",
      );
    }
    return {
      status: 201,
      body: {
        task: receipt,
        deduplicated: false,
        ...(inspectionRedacted ? { inspection: { hits: enqueued.hits } } : {}),
      },
    };
  }

  if (enqueued.kind === "existing") {
    await tryRefundDaily(ctx, auth.id, dayKey, traceId);
    return { status: 200, body: { task: toReceipt(enqueued.task), deduplicated: true } };
  }

  await tryRefundDaily(ctx, auth.id, dayKey, traceId);
  if (enqueued.kind === "blocked") {
    throw new AppTasksError(
      422,
      appTasksErrorCodes.textBlocked,
      "安检拦下了这段任务说明：疑似向外传凭据",
      { hits: enqueued.hits },
    );
  }
  ctx.deps.log.error(
    { tokenId: auth.id, reason: enqueued.reason, traceId },
    "应用投递任务入队参数未通过队列校验",
  );
  throw new AppTasksError(400, "invalid_request", enqueued.reason);
}
