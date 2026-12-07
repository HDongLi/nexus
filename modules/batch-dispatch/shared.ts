import type { CurrentUser } from "@nexus/contracts";
import type { EventLog } from "@nexus/event-log";
import { toTask, type EnqueueInternalInput, type EnqueueResult, type TaskRow } from "@nexus/queue";
import {
  BATCH_MAX_PROJECTS,
  type BatchDispatchItemShape,
  type BatchDispatchSummaryShape,
  type BatchTaskSummaryShape,
  type InspectionHitShape,
} from "./schemas.ts";

/**
 * 多工程批量派单模块共享依赖、默认调参与纯投影/汇总函数（设计 D3，2026-12-07）。
 * 零数据库表、零 SQL：本模块不依赖 @nexus/db 或 drizzle-orm。
 */

/** 调用者：形状同工程、队列模块的 Caller，由组合根与路由处理函数组装传入。 */
export type Caller = Pick<CurrentUser, "id" | "isAdmin"> & { groupIds: string[] };

export type CanSeeProject = (caller: Caller, projectId: string) => Promise<boolean>;

export interface BatchDispatchQueuePort {
  enqueueInternal(input: EnqueueInternalInput): Promise<EnqueueResult>;
}

export interface BatchDispatchLog {
  warn(info: Record<string, unknown>, message: string): void;
  error(info: Record<string, unknown>, message: string): void;
}

export interface BatchDispatchTuning {
  /** 单次请求允许的目标工程上限（缺省 20；测试中可收窄为更小正整数，不能放宽超过 20）。 */
  maxProjects: number;
}

export const DEFAULT_TUNING: Readonly<BatchDispatchTuning> = {
  maxProjects: BATCH_MAX_PROJECTS,
};

export interface BatchDispatchDeps {
  eventLog: Pick<EventLog, "emit">;
  canSeeProject: CanSeeProject;
  queue: BatchDispatchQueuePort;
  log?: BatchDispatchLog;
  now?: () => Date;
  tuning?: Partial<BatchDispatchTuning>;
}

export interface ResolvedBatchDispatchDeps {
  eventLog: Pick<EventLog, "emit">;
  canSeeProject: CanSeeProject;
  queue: BatchDispatchQueuePort;
  log: BatchDispatchLog;
  now: () => Date;
  tuning: BatchDispatchTuning;
}

export function resolveBatchDispatchDeps(deps: BatchDispatchDeps): ResolvedBatchDispatchDeps {
  const rawMax = deps.tuning?.maxProjects;
  const maxProjects =
    rawMax !== undefined && Number.isInteger(rawMax) && rawMax >= 1 && rawMax <= BATCH_MAX_PROJECTS
      ? rawMax
      : DEFAULT_TUNING.maxProjects;
  return {
    eventLog: deps.eventLog,
    canSeeProject: deps.canSeeProject,
    queue: deps.queue,
    log: deps.log ?? { warn: () => undefined, error: () => undefined },
    now: deps.now ?? ((): Date => new Date()),
    tuning: { maxProjects },
  };
}

/** 经 @nexus/queue 出口 toTask 归一后再投影严格 7 键回执，绝不回显 20,000 码点 text 正文（BD-04）。 */
export function toBatchTaskSummary(row: TaskRow): BatchTaskSummaryShape {
  const task = toTask(row);
  return {
    id: task.id,
    projectId: task.projectId,
    status: task.status,
    priority: task.priority,
    source: task.source,
    dedupeKey: task.dedupeKey,
    createdAt: task.createdAt,
  };
}

/** 复制命中条目并仅保留 type/count 两键，防止自定义检查件桩附带多余字段混入响应或事件。 */
export function copyHits(hits: readonly InspectionHitShape[]): InspectionHitShape[] {
  return hits.map((hit) => ({ type: hit.type, count: hit.count }));
}

/**
 * 汇总全量安检拦截时的去重命中清单（BD-08）：
 * 同一份任务正文发往多个工程时，单工程内同名类型累加，跨工程按类型取最大值而非叠加，
 * 避免 10 个工程把 1 处凭据命中放大成 10 次并泄露目标工程数；同时保留各工程可能命中的不同规则类型。
 */
export function mergeBlockedHits(results: readonly BatchDispatchItemShape[]): InspectionHitShape[] {
  const merged = new Map<string, number>();
  for (const item of results) {
    if (item.outcome !== "blocked") continue;
    const perItem = new Map<string, number>();
    for (const hit of item.hits) {
      perItem.set(hit.type, (perItem.get(hit.type) ?? 0) + hit.count);
    }
    for (const [type, count] of perItem) {
      const prev = merged.get(type);
      if (prev === undefined || count > prev) merged.set(type, count);
    }
  }
  return [...merged.entries()].map(([type, count]) => ({ type, count }));
}

/** 统计逐项结果计数，恒满足 created + deduplicated + blocked + notFound + failed === requested。 */
export function summarizeResults(
  results: readonly BatchDispatchItemShape[],
): BatchDispatchSummaryShape {
  let created = 0;
  let deduplicated = 0;
  let blocked = 0;
  let notFound = 0;
  let failed = 0;
  for (const item of results) {
    switch (item.outcome) {
      case "created":
        created += 1;
        break;
      case "deduplicated":
        deduplicated += 1;
        break;
      case "blocked":
        blocked += 1;
        break;
      case "not_found":
        notFound += 1;
        break;
      case "failed":
        failed += 1;
        break;
    }
  }
  return {
    requested: results.length,
    created,
    deduplicated,
    blocked,
    notFound,
    failed,
  };
}
