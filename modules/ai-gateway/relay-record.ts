import { RELAY_COMPLETED, type UsageSource } from "./events.ts";
import { truncateCodepoints, utcDayOf } from "./rules.ts";
import type { AiGatewayContext } from "./shared.ts";

/**
 * 中继用量记账与同事务事件发出（GW-46，2026-12-06）。
 * 拆出供 relay.ts 与 relay-stream.ts 共用，保持单文件远低于 400 行上限（铁律 8）。
 */

export interface RelayUsageEntry {
  appSlug: string;
  path: string;
  capability: string;
  model: string;
  providerSlug: string;
  stream: boolean;
  status: number;
  latencyMs: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  usageSource: UsageSource;
  note: string;
  requestId: string;
}

export async function recordRelayUsageTx(
  ctx: AiGatewayContext,
  entry: RelayUsageEntry,
): Promise<void> {
  const { db, usageRepo, log } = ctx.deps;
  const occurredAt = ctx.now();
  const usageDay = utcDayOf(occurredAt);
  const note = truncateCodepoints(entry.note, 120);
  try {
    await db.transaction(async (tx) => {
      const saved = await usageRepo.insertRecord(tx, {
        occurredAt,
        usageDay,
        appSlug: entry.appSlug,
        path: entry.path,
        capability: entry.capability,
        model: entry.model,
        providerSlug: entry.providerSlug,
        stream: entry.stream,
        status: entry.status,
        latencyMs: entry.latencyMs,
        promptTokens: entry.promptTokens,
        completionTokens: entry.completionTokens,
        totalTokens: entry.totalTokens,
        usageSource: entry.usageSource,
        note,
        requestId: entry.requestId,
      });
      await ctx.emit(
        tx,
        RELAY_COMPLETED,
        {
          recordId: saved.id,
          path: entry.path,
          capability: entry.capability,
          model: entry.model,
          providerSlug: entry.providerSlug,
          stream: entry.stream,
          status: entry.status,
          latencyMs: entry.latencyMs,
          promptTokens: entry.promptTokens,
          completionTokens: entry.completionTokens,
          totalTokens: entry.totalTokens,
          usageSource: entry.usageSource,
          note,
        },
        { subject: entry.appSlug, traceId: entry.requestId },
      );
    });
  } catch (err: unknown) {
    log.error(
      {
        err,
        requestId: entry.requestId,
        appSlug: entry.appSlug,
        path: entry.path,
        status: entry.status,
        promptTokens: entry.promptTokens,
        completionTokens: entry.completionTokens,
        totalTokens: entry.totalTokens,
      },
      "记录 AI 网关用量账本与事件失败",
    );
  }
}
