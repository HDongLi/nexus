import { computeMarkovAbsorptionMetrics } from "@nexus/stalker";
import { StalkerError, stalkerErrorCodes } from "./codes.ts";
import { createStalkerConsumer } from "./consumer.ts";
import { createOverdueScanner } from "./overdue-scanner.ts";
import { executeExplicitRecordStep } from "./projector.ts";
import type { StalkerProjectScope } from "./repo-queries.ts";
import {
  toStalkerItemView,
  toStalkerStepView,
  type CreateStalkerSubitemInput,
  type GetMarkovMetricsQuery,
  type GetMarkovMetricsResult,
  type GetStalkerItemResult,
  type ListMyBallQuery,
  type ListOverdueQuery,
  type ListStalkerItemsQuery,
  type RecordStalkerStepInput,
  type StalkerItemView,
} from "./schemas.ts";
import {
  createStalkerContext,
  resolveStalkerDeps,
  type StalkerCaller,
  type StalkerDeps,
} from "./shared.ts";
import { canSeeItem, createSubitemForCaller, type CreateSubitemResult } from "./subitems.ts";

/**
 * 在途任务球权计分牌与死线吹哨人服务门面（2026-12-10 T-0120，铁律 8：service.ts <= 300 行）。
 * 严守「只做权威球权计分牌与超期吹哨人，绝不当派单邮差」边界。
 */

export interface StalkerService {
  listMyBall(
    caller: StalkerCaller,
    query: ListMyBallQuery,
  ): Promise<{ items: StalkerItemView[]; counts: { myBall: number; overdue: number } }>;
  listItems(
    caller: StalkerCaller,
    query: ListStalkerItemsQuery,
  ): Promise<{ items: StalkerItemView[] }>;
  listOverdue(
    caller: StalkerCaller,
    query: ListOverdueQuery,
  ): Promise<{ items: StalkerItemView[] }>;
  getMarkovMetrics(
    caller: StalkerCaller,
    query: GetMarkovMetricsQuery,
  ): Promise<GetMarkovMetricsResult>;
  getItem(caller: StalkerCaller, itemId: string): Promise<GetStalkerItemResult | undefined>;
  createSubitem(
    caller: StalkerCaller,
    parentItemId: string,
    input: CreateStalkerSubitemInput,
    traceId?: string | undefined,
  ): Promise<CreateSubitemResult>;
  recordStep(
    caller: StalkerCaller,
    input: RecordStalkerStepInput,
    traceId?: string | undefined,
  ): Promise<{ item: StalkerItemView; deduplicated: boolean }>;
  syncNow(): Promise<void>;
  scanOverdueNow(): Promise<number>;
  start(): Promise<void>;
  whenIdle(): Promise<void>;
  shutdown(): Promise<void>;
}

export function createStalkerService(input: StalkerDeps): StalkerService {
  const deps = resolveStalkerDeps(input);
  const ctx = createStalkerContext(deps);
  const consumer = createStalkerConsumer(ctx);
  const overdueScanner = createOverdueScanner(ctx);
  let started = false;
  let stopping = false;

  async function assertOptionalProjectEditable(
    caller: StalkerCaller,
    projectId: string | undefined,
  ): Promise<void> {
    if (projectId === undefined || caller.isAdmin) return;
    if (!(await deps.canEditProject(caller, projectId))) {
      throw new StalkerError(404, "not_found", "没有这个工程");
    }
  }

  async function resolveScope(caller: StalkerCaller): Promise<StalkerProjectScope> {
    if (caller.isAdmin) return { kind: "all" };
    const projectIds = await deps.listEditableProjectIds(caller);
    return { kind: "projects", projectIds };
  }

  return {
    async listMyBall(caller, query) {
      await consumer.catchUp();
      await assertOptionalProjectEditable(caller, query.projectId);
      const editableProjectIds = caller.isAdmin ? [] : await deps.listEditableProjectIds(caller);
      const administeredProjectIds = caller.isAdmin
        ? await deps.listAdministeredProjectIds(caller.id)
        : [];
      const result = await deps.repo.queryMyBall(deps.db, {
        isAdmin: caller.isAdmin,
        callerId: caller.id,
        editableProjectIds,
        administeredProjectIds,
        projectId: query.projectId,
        includeExpired: query.includeExpired ?? true,
        limit: query.limit ?? 50,
      });
      return {
        items: result.items.map(toStalkerItemView),
        counts: { myBall: result.myBallCount, overdue: result.overdueCount },
      };
    },

    async listItems(caller, query) {
      await consumer.catchUp();
      await assertOptionalProjectEditable(caller, query.projectId);
      const scope = await resolveScope(caller);
      const rows = await deps.repo.queryItems(deps.db, {
        scope,
        callerId: caller.id,
        projectId: query.projectId,
        status: query.status,
        activeOnly: query.activeOnly ?? true,
        limit: query.limit ?? 50,
      });
      return { items: rows.map(toStalkerItemView) };
    },

    async listOverdue(caller, query) {
      await consumer.catchUp();
      await assertOptionalProjectEditable(caller, query.projectId);
      const scope = await resolveScope(caller);
      const rows = await deps.repo.queryOverdue(deps.db, {
        scope,
        callerId: caller.id,
        projectId: query.projectId,
        limit: query.limit ?? 50,
      });
      return { items: rows.map(toStalkerItemView) };
    },

    async getMarkovMetrics(caller, query) {
      await consumer.catchUp();
      await assertOptionalProjectEditable(caller, query.projectId);
      const scope = await resolveScope(caller);
      const [samples, breaches] = await Promise.all([
        deps.repo.aggregateMarkovTransitions(deps.db, scope, query.projectId),
        deps.repo.countBreachKinds(deps.db, scope, query.projectId),
      ]);
      const raw = computeMarkovAbsorptionMetrics(samples);
      return {
        metrics: {
          computable: raw.computable,
          reason: raw.reason,
          sampleSize: raw.sampleSize,
          fundamentalMatrix:
            raw.fundamentalMatrix === null ? null : raw.fundamentalMatrix.map((row) => [...row]),
          expectedStepsByState: raw.expectedStepsByState,
          absorptionByState: raw.absorptionByState,
          transitionCounts8x8: raw.transitionCounts8x8.map((row) => [...row]),
        },
        unacceptedTimeoutCount: breaches.unacceptedTimeout,
        pledgeBreachCount: breaches.pledgeBreach,
      };
    },

    async getItem(caller, itemId) {
      await consumer.catchUp();
      const row = await deps.repo.findById(deps.db, itemId);
      if (row === undefined || !(await canSeeItem(ctx, caller, row))) return undefined;
      const [steps, parentRow, children] = await Promise.all([
        deps.repo.listStepsForItem(deps.db, row.id),
        row.parentItemId === null ? undefined : deps.repo.findById(deps.db, row.parentItemId),
        deps.repo.listChildren(deps.db, row.id),
      ]);
      const parentVisible = parentRow !== undefined && (await canSeeItem(ctx, caller, parentRow));
      return {
        item: toStalkerItemView(row),
        steps: steps.map(toStalkerStepView),
        parent: parentRow !== undefined && parentVisible ? toStalkerItemView(parentRow) : null,
        subitems: children.map(toStalkerItemView),
      };
    },

    async createSubitem(caller, parentItemId, input, traceId) {
      await consumer.catchUp();
      return createSubitemForCaller(ctx, caller, parentItemId, input, traceId);
    },

    async recordStep(caller, input, traceId) {
      await consumer.catchUp();
      const existing = await deps.repo.findByCorrelationKey(deps.db, input.correlationKey);
      const effectiveProjectId = existing ? existing.projectId : (input.projectId ?? null);

      if (effectiveProjectId !== null) {
        if (!caller.isAdmin && !(await deps.canEditProject(caller, effectiveProjectId))) {
          throw new StalkerError(404, "not_found", "没有这个工程");
        }
      } else if (existing === undefined) {
        // 2026-12-11 审查 #247 M-2：非系统管理员新建追溯项必须提供具备编辑权的 projectId，禁止向全局注入 projectId: null 项。
        if (!caller.isAdmin) {
          throw new StalkerError(
            403,
            stalkerErrorCodes.forbidden,
            "非系统管理员新建任务追溯步进必须指定具备研发编辑权限的 projectId",
          );
        }
      } else if (!caller.isAdmin && existing.submitterId !== caller.id) {
        throw new StalkerError(404, "not_found", "没有这条任务追溯记录");
      }

      const requiresAuthority =
        (input.direction === "down" && input.toState === "declare") ||
        (existing?.matrixState === "expired" && input.direction === "down");
      if (requiresAuthority && !caller.isAdmin) {
        const isProjAdmin =
          effectiveProjectId !== null && (await deps.isProjectAdmin(effectiveProjectId, caller.id));
        if (!isProjAdmin) {
          throw new StalkerError(
            403,
            stalkerErrorCodes.forbidden,
            "仅系统管理员或本工程管理员有权执行权威宣告收口或违约救援指令",
          );
        }
      }

      const outcome = await executeExplicitRecordStep(ctx, caller.id, input, traceId, {
        isAdmin: caller.isAdmin,
        authorizedProjectId: effectiveProjectId,
      });
      return {
        item: toStalkerItemView(outcome.item),
        deduplicated: outcome.deduplicated,
      };
    },

    async syncNow() {
      await consumer.catchUp();
    },

    async scanOverdueNow() {
      await consumer.catchUp();
      return overdueScanner.scanNow();
    },

    async start() {
      if (started || stopping) return;
      started = true;
      await consumer.catchUp();
      consumer.start();
      overdueScanner.start();
    },

    async whenIdle() {
      await consumer.whenIdle();
      await overdueScanner.whenIdle();
    },

    async shutdown() {
      if (stopping) return;
      stopping = true;
      await overdueScanner.shutdown();
      await consumer.shutdown();
    },
  };
}
