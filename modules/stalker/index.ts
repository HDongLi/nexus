import { bind, fail, requireUser, type AnyRouteBinding, type AppEnv } from "@nexus/http-kit";
import type { Context } from "hono";
import { StalkerError, stalkerErrorCodes } from "./codes.ts";
import {
  createStalkerSubitemRoute,
  getStalkerItemRoute,
  getStalkerMarkovMetricsRoute,
  listMyBallStalkerItemsRoute,
  listOverdueStalkerItemsRoute,
  listStalkerItemsRoute,
  recordStalkerStepRoute,
  stalkerContract,
} from "./routes.ts";
import { createStalkerService, type StalkerService } from "./service.ts";
import type { StalkerCaller, StalkerDeps } from "./shared.ts";

/**
 * 在途任务球权计分牌与死线吹哨人模块唯一出口（2026-12-10 T-0120，铁律 3、设计 3A §3）。
 * 静态路径 my-ball、overdue、metrics、steps、items 与 items/{itemId}/subitems 严格排在 items/{itemId} 之前。
 */

export interface StalkerModule {
  bindings: readonly AnyRouteBinding[];
  service: StalkerService;
}

const NOT_FOUND_MESSAGE = "没有这条任务追溯记录";

export function createStalkerModule(deps: StalkerDeps): StalkerModule {
  const service = createStalkerService(deps);

  const callerOf = (c: Context<AppEnv>): StalkerCaller => ({
    ...requireUser(c),
    groupIds: c.get("groupIds") ?? [],
  });

  const guardError = async <T>(
    c: Context<AppEnv>,
    run: () => Promise<T>,
  ): Promise<T | Response> => {
    try {
      return await run();
    } catch (err: unknown) {
      if (err instanceof StalkerError) {
        return fail(c, err.status, err.code, err.message, err.details);
      }
      throw err;
    }
  };

  return {
    service,
    bindings: [
      bind(listMyBallStalkerItemsRoute, async (c) =>
        guardError(c, async () =>
          c.json(await service.listMyBall(callerOf(c), c.req.valid("query")), 200),
        ),
      ),
      bind(listOverdueStalkerItemsRoute, async (c) =>
        guardError(c, async () =>
          c.json(await service.listOverdue(callerOf(c), c.req.valid("query")), 200),
        ),
      ),
      bind(getStalkerMarkovMetricsRoute, async (c) =>
        guardError(c, async () =>
          c.json(await service.getMarkovMetrics(callerOf(c), c.req.valid("query")), 200),
        ),
      ),
      bind(recordStalkerStepRoute, async (c) =>
        guardError(c, async () => {
          const result = await service.recordStep(
            callerOf(c),
            c.req.valid("json"),
            c.get("requestId"),
          );
          return c.json(result, result.deduplicated ? 200 : 201);
        }),
      ),
      bind(listStalkerItemsRoute, async (c) =>
        guardError(c, async () =>
          c.json(await service.listItems(callerOf(c), c.req.valid("query")), 200),
        ),
      ),
      bind(createStalkerSubitemRoute, async (c) =>
        guardError(c, async () => {
          const result = await service.createSubitem(
            callerOf(c),
            c.req.valid("param").itemId,
            c.req.valid("json"),
            c.get("requestId"),
          );
          return c.json(result, result.deduplicated ? 200 : 201);
        }),
      ),
      bind(getStalkerItemRoute, async (c) =>
        guardError(c, async () => {
          const found = await service.getItem(callerOf(c), c.req.valid("param").itemId);
          if (found === undefined) return fail(c, 404, "not_found", NOT_FOUND_MESSAGE);
          return c.json(found, 200);
        }),
      ),
    ],
  };
}

export {
  StalkerError,
  createStalkerSubitemRoute,
  getStalkerItemRoute,
  getStalkerMarkovMetricsRoute,
  listMyBallStalkerItemsRoute,
  listOverdueStalkerItemsRoute,
  listStalkerItemsRoute,
  recordStalkerStepRoute,
  stalkerContract,
  stalkerErrorCodes,
};
export { computeSandboxTaskTag } from "./projector-engine.ts";
export {
  ITEM_OPENED,
  ITEM_OVERDUE,
  ITEM_STEPPED,
  SUBITEM_SETTLED,
  payloadSchemas,
  stalkerEventNames,
} from "./events.ts";
export type {
  ItemOpenedPayload,
  ItemOverduePayload,
  ItemSteppedPayload,
  SubitemSettledPayload,
} from "./events.ts";
export { createStalkerRepo } from "./repo.ts";
export type { StalkerItemPatch, StalkerRepo } from "./repo.ts";
export type { StalkerProjectScope } from "./repo-queries.ts";
export { stalkerCursors, stalkerItems, stalkerSteps } from "./schema.ts";
export type {
  NewStalkerCursorRow,
  NewStalkerItemRow,
  NewStalkerStepRow,
  StalkerCursorRow,
  StalkerItemRow,
  StalkerStepRow,
} from "./schema.ts";
export {
  rowToGuardTuple,
  stalkerItemViewSchema,
  stalkerMarkovMetricsViewSchema,
  stalkerStepViewSchema,
  toStalkerItemView,
  toStalkerStepView,
} from "./schemas.ts";
export type {
  CreateStalkerSubitemInput,
  GetMarkovMetricsQuery,
  GetMarkovMetricsResult,
  GetStalkerItemResult,
  ListMyBallQuery,
  ListOverdueQuery,
  ListStalkerItemsQuery,
  RecordStalkerStepInput,
  StalkerItemView,
  StalkerMarkovMetricsView,
  StalkerStepView,
} from "./schemas.ts";
export { createStalkerService } from "./service.ts";
export type { StalkerService } from "./service.ts";
export type { CreateSubitemResult } from "./subitems.ts";
export { DEFAULT_STALKER_TUNING, STALKER_CONSUMER_NAME } from "./shared.ts";
export type { StalkerCaller, StalkerDeps, StalkerLog, StalkerTuning } from "./shared.ts";
