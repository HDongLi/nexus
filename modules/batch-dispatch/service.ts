import type { Priority } from "@nexus/queue";
import { randomUUID } from "node:crypto";
import { BATCH_DISPATCH_MESSAGES, batchDispatchErrorCodes } from "./codes.ts";
import {
  BATCH_BLOCKED,
  BATCH_SUBMITTED,
  parseEventPayload,
  type BatchDispatchEventName,
} from "./events.ts";
import {
  BATCH_DISPATCH_SOURCE,
  type BatchDispatchInput,
  type BatchDispatchItemShape,
  type BatchDispatchResponseShape,
  type InspectionHitShape,
} from "./schemas.ts";
import {
  copyHits,
  mergeBlockedHits,
  summarizeResults,
  toBatchTaskSummary,
  type Caller,
  type ResolvedBatchDispatchDeps,
} from "./shared.ts";

/**
 * 多工程批量派单用例门面（BD-05..BD-10，设计 D3，2026-12-07；严守 service.ts ≤ 300 行）。
 * 按输入顺序逐工程独立判可见性与独立调用 queue.enqueueInternal，跨工程绝不共享事务（铁律 7），
 * 单工程故障隔离继续后续工程；全部被安检拦截回 blocked（422），其余情形回 ok（200）。
 */

export type DispatchResult =
  | { kind: "ok"; response: BatchDispatchResponseShape }
  | { kind: "blocked"; hits: InspectionHitShape[] }
  | { kind: "invalid"; message: string };

export interface BatchDispatchService {
  dispatch(
    caller: Caller,
    input: BatchDispatchInput,
    traceId?: string | undefined,
  ): Promise<DispatchResult>;
}

export function createBatchDispatchService(deps: ResolvedBatchDispatchDeps): BatchDispatchService {
  const emitSafe = async (
    type: BatchDispatchEventName,
    batchId: string,
    payload: unknown,
    traceId: string | undefined,
  ): Promise<void> => {
    const validated = parseEventPayload(type, payload);
    try {
      await deps.eventLog.emit({
        type,
        source: BATCH_DISPATCH_SOURCE,
        subject: batchId,
        payload: validated,
        occurredAt: deps.now().toISOString(),
        ...(traceId === undefined ? {} : { traceId }),
      });
    } catch (err: unknown) {
      // 审计写入偶发失败只记日志，不推翻已对各工程落库的 200 结果（BD-10）。
      deps.log.error(
        { requestId: traceId, batchId, eventType: type, err },
        "记录批量派单审计事件失败",
      );
    }
  };

  return {
    async dispatch(caller, input, traceId) {
      if (input.projectIds.length < 1) {
        return { kind: "invalid", message: "至少选择一个目标工程" };
      }
      if (input.projectIds.length > deps.tuning.maxProjects) {
        return {
          kind: "invalid",
          message: `单次最多同时派发 ${String(deps.tuning.maxProjects)} 个工程`,
        };
      }

      const batchId = randomUUID();
      const priority: Priority = input.priority ?? "low";
      const dedupeKey = input.dedupeKey ?? "";
      const results: BatchDispatchItemShape[] = [];

      for (const projectId of input.projectIds) {
        try {
          const visible = await deps.canSeeProject(caller, projectId);
          if (!visible) {
            results.push({
              projectId,
              outcome: "not_found",
              code: "not_found",
              message: BATCH_DISPATCH_MESSAGES.notFound,
            });
            continue;
          }

          const enqueued = await deps.queue.enqueueInternal({
            projectId,
            text: input.text,
            priority,
            source: BATCH_DISPATCH_SOURCE,
            ...(input.dedupeKey === undefined ? {} : { dedupeKey: input.dedupeKey }),
            createdById: caller.id,
            traceId,
          });

          if (enqueued.kind === "created") {
            const hits = copyHits(enqueued.hits);
            results.push({
              projectId,
              outcome: "created",
              task: toBatchTaskSummary(enqueued.task),
              ...(hits.length > 0 ? { inspection: { hits } } : {}),
            });
            continue;
          }
          if (enqueued.kind === "existing") {
            results.push({
              projectId,
              outcome: "deduplicated",
              task: toBatchTaskSummary(enqueued.task),
            });
            continue;
          }
          if (enqueued.kind === "blocked") {
            results.push({
              projectId,
              outcome: "blocked",
              code: batchDispatchErrorCodes.textBlocked,
              message: BATCH_DISPATCH_MESSAGES.textBlocked,
              hits: copyHits(enqueued.hits),
            });
            continue;
          }

          deps.log.warn(
            { requestId: traceId, batchId, projectId, reason: enqueued.reason },
            "批量派单单工程参数未通过队列校验",
          );
          results.push({
            projectId,
            outcome: "failed",
            code: "invalid_request",
            message: BATCH_DISPATCH_MESSAGES.invalidItem,
          });
        } catch (err: unknown) {
          deps.log.error({ requestId: traceId, batchId, projectId, err }, "批量派单单工程入队异常");
          results.push({
            projectId,
            outcome: "failed",
            code: "internal_error",
            message: BATCH_DISPATCH_MESSAGES.failedItem,
          });
        }
      }

      const summary = summarizeResults(results);
      if (summary.blocked === summary.requested) {
        const hits = mergeBlockedHits(results);
        await emitSafe(
          BATCH_BLOCKED,
          batchId,
          {
            batchId,
            actorId: caller.id,
            priority,
            requestedCount: summary.requested,
            hits,
          },
          traceId,
        );
        return { kind: "blocked", hits };
      }

      const inspectionRedacted = results.some(
        (item) =>
          item.outcome === "created" &&
          item.inspection !== undefined &&
          item.inspection.hits.length > 0,
      );

      await emitSafe(
        BATCH_SUBMITTED,
        batchId,
        {
          batchId,
          actorId: caller.id,
          priority,
          dedupeKey,
          requestedCount: summary.requested,
          createdCount: summary.created,
          deduplicatedCount: summary.deduplicated,
          blockedCount: summary.blocked,
          notFoundCount: summary.notFound,
          failedCount: summary.failed,
          inspectionRedacted,
        },
        traceId,
      );

      return {
        kind: "ok",
        response: {
          batchId,
          priority,
          dedupeKey,
          summary,
          results,
        },
      };
    },
  };
}
