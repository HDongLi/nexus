import { bind, fail, requireUser, type AnyRouteBinding, type AppEnv } from "@nexus/http-kit";
import type { Context } from "hono";
import { BATCH_DISPATCH_MESSAGES, batchDispatchErrorCodes } from "./codes.ts";
import { batchDispatchContract, createBatchDispatchRoute } from "./routes.ts";
import { createBatchDispatchService, type BatchDispatchService } from "./service.ts";
import { resolveBatchDispatchDeps, type BatchDispatchDeps, type Caller } from "./shared.ts";

/**
 * 多工程批量派单模块唯一出口（铁律 3；设计 D3，2026-12-07）。
 * 别的模块和应用只准 import 本文件；依赖方向检查会拦下伸向内部文件的引用。
 */

export interface BatchDispatchModule {
  bindings: readonly AnyRouteBinding[];
  service: BatchDispatchService;
}

export function createBatchDispatchModule(input: BatchDispatchDeps): BatchDispatchModule {
  const resolved = resolveBatchDispatchDeps(input);
  const service = createBatchDispatchService(resolved);

  const caller = (c: Context<AppEnv>): Caller => ({
    ...requireUser(c),
    groupIds: c.get("groupIds") ?? [],
  });
  const traceId = (c: Context<AppEnv>): string => c.get("requestId");

  const bindings: readonly AnyRouteBinding[] = [
    bind(createBatchDispatchRoute, async (c) => {
      const result = await service.dispatch(caller(c), c.req.valid("json"), traceId(c));
      if (result.kind === "invalid") {
        return fail(c, 400, "invalid_request", result.message);
      }
      if (result.kind === "blocked") {
        return fail(
          c,
          422,
          batchDispatchErrorCodes.textBlocked,
          BATCH_DISPATCH_MESSAGES.textBlocked,
          { hits: result.hits },
        );
      }
      return c.json(result.response, 200);
    }),
  ];

  return { bindings, service };
}

export { batchDispatchContract };
export { BATCH_DISPATCH_MESSAGES, batchDispatchErrorCodes } from "./codes.ts";
export type { BatchDispatchErrorCode } from "./codes.ts";
export {
  BATCH_BLOCKED,
  BATCH_DISPATCH_EVENT_NAMES,
  BATCH_SUBMITTED,
  batchBlockedPayload,
  batchSubmittedPayload,
  parseEventPayload,
  payloadSchemas,
} from "./events.ts";
export type {
  BatchBlockedPayload,
  BatchDispatchEventName,
  BatchSubmittedPayload,
} from "./events.ts";
export {
  BATCH_DISPATCH_SOURCE,
  BATCH_MAX_PROJECTS,
  batchDispatchItemSchema,
  batchDispatchRequest,
  batchDispatchResponse,
  batchDispatchSummarySchema,
  batchTaskSummarySchema,
  inspectionHitSchema,
} from "./schemas.ts";
export type {
  BatchDispatchInput,
  BatchDispatchItemShape,
  BatchDispatchResponseShape,
  BatchDispatchSummaryShape,
  BatchTaskSummaryShape,
  InspectionHitShape,
} from "./schemas.ts";
export { createBatchDispatchService } from "./service.ts";
export type { BatchDispatchService, DispatchResult } from "./service.ts";
export {
  DEFAULT_TUNING,
  copyHits,
  mergeBlockedHits,
  resolveBatchDispatchDeps,
  summarizeResults,
  toBatchTaskSummary,
} from "./shared.ts";
export type {
  BatchDispatchDeps,
  BatchDispatchLog,
  BatchDispatchQueuePort,
  BatchDispatchTuning,
  Caller,
  CanSeeProject,
  ResolvedBatchDispatchDeps,
} from "./shared.ts";
