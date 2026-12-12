import type { Executor } from "@nexus/db";
import type { MarkovTransitionSample, StalkerMatrixState, StalkerStatus } from "@nexus/stalker";
import { and, asc, desc, eq, inArray, isNotNull, ne, or, sql, type SQL } from "drizzle-orm";
import { stalkerItems, stalkerSteps, type StalkerItemRow, type StalkerStepRow } from "./schema.ts";

/**
 * 在途任务球权计分牌只读查询仓储拆分（2026-12-10 T-0120，铁律 4 & 铁律 8）。
 * 覆盖 my-ball 待接球过滤、overdue 超期榜、工程在途清单、步进轨迹与 8×8 马尔可夫频次聚合。
 */

export type StalkerProjectScope =
  | { kind: "all" }
  | { kind: "projects"; projectIds: readonly string[] };

export interface MyBallRepoFilter {
  isAdmin: boolean;
  callerId: string;
  editableProjectIds: readonly string[];
  administeredProjectIds: readonly string[];
  projectId?: string | undefined;
  includeExpired: boolean;
  limit: number;
}

export interface ListItemsRepoFilter {
  scope: StalkerProjectScope;
  callerId: string;
  projectId?: string | undefined;
  status?: StalkerStatus | undefined;
  activeOnly: boolean;
  limit: number;
}

export interface ListOverdueRepoFilter {
  scope: StalkerProjectScope;
  callerId: string;
  projectId?: string | undefined;
  limit: number;
}

export interface StalkerQueryMethods {
  queryMyBall(
    ex: Executor,
    filter: MyBallRepoFilter,
  ): Promise<{ items: StalkerItemRow[]; myBallCount: number; overdueCount: number }>;
  queryItems(ex: Executor, filter: ListItemsRepoFilter): Promise<StalkerItemRow[]>;
  queryOverdue(ex: Executor, filter: ListOverdueRepoFilter): Promise<StalkerItemRow[]>;
  listStepsForItem(ex: Executor, itemId: string): Promise<StalkerStepRow[]>;
  aggregateMarkovTransitions(
    ex: Executor,
    scope: StalkerProjectScope,
    projectId?: string,
  ): Promise<MarkovTransitionSample[]>;
  /** 道义违约二分实证计数（与马尔可夫样本同一可见口径，设计 §3.2）。 */
  countBreachKinds(
    ex: Executor,
    scope: StalkerProjectScope,
    projectId?: string,
  ): Promise<{ unacceptedTimeout: number; pledgeBreach: number }>;
}

function buildMyBallConditions(filter: MyBallRepoFilter): {
  base: SQL;
  myBallCond: SQL;
  overdueCond: SQL;
} {
  const baseParts: SQL[] = [eq(stalkerItems.isTerminal, false)];
  if (filter.projectId !== undefined) {
    baseParts.push(eq(stalkerItems.projectId, filter.projectId));
  }
  const base = and(...baseParts)!;

  const submitterReplyCond = and(
    eq(stalkerItems.ballKind, "submitter"),
    eq(stalkerItems.submitterId, filter.callerId),
  )!;

  if (filter.isAdmin) {
    const adminBallBranches: SQL[] = [
      eq(stalkerItems.ballKind, "system_admin"),
      submitterReplyCond,
    ];
    if (filter.administeredProjectIds.length > 0) {
      adminBallBranches.push(
        and(
          eq(stalkerItems.ballKind, "project_admin"),
          inArray(stalkerItems.projectId, [...filter.administeredProjectIds]),
        )!,
      );
    }
    return {
      base,
      myBallCond: and(ne(stalkerItems.status, "expired"), or(...adminBallBranches)!)!,
      overdueCond: eq(stalkerItems.status, "expired"),
    };
  }

  const projectBallBranches: SQL[] = [submitterReplyCond];
  if (filter.editableProjectIds.length > 0) {
    projectBallBranches.push(
      and(
        eq(stalkerItems.ballKind, "project_admin"),
        inArray(stalkerItems.projectId, [...filter.editableProjectIds]),
      )!,
    );
  }
  const overdueBranches: SQL[] = [submitterReplyCond];
  if (filter.editableProjectIds.length > 0) {
    overdueBranches.push(inArray(stalkerItems.projectId, [...filter.editableProjectIds]));
  }

  return {
    base,
    myBallCond: and(ne(stalkerItems.status, "expired"), or(...projectBallBranches)!)!,
    overdueCond: and(eq(stalkerItems.status, "expired"), or(...overdueBranches)!)!,
  };
}

function scopeCondition(scope: StalkerProjectScope, callerId: string): SQL {
  if (scope.kind === "all") return sql`true`;
  const branches: SQL[] = [eq(stalkerItems.submitterId, callerId)];
  if (scope.projectIds.length > 0) {
    branches.push(inArray(stalkerItems.projectId, [...scope.projectIds]));
  }
  return or(...branches)!;
}

export function createStalkerQueryMethods(): StalkerQueryMethods {
  return {
    async queryMyBall(ex, filter) {
      const { base, myBallCond, overdueCond } = buildMyBallConditions(filter);
      const listCond = filter.includeExpired ? or(myBallCond, overdueCond)! : myBallCond;

      const [myBallRows, overdueRows, items] = await Promise.all([
        ex
          .select({ count: sql<number>`count(*)::int` })
          .from(stalkerItems)
          .where(and(base, myBallCond)),
        ex
          .select({ count: sql<number>`count(*)::int` })
          .from(stalkerItems)
          .where(and(base, overdueCond)),
        ex
          .select()
          .from(stalkerItems)
          .where(and(base, listCond))
          .orderBy(
            sql`case when ${stalkerItems.status} = 'expired' then 0 else 1 end`,
            sql`${stalkerItems.deadlineAt} asc nulls last`,
            desc(stalkerItems.updatedAt),
            asc(stalkerItems.id),
          )
          .limit(filter.limit),
      ]);

      return {
        items,
        myBallCount: myBallRows[0]?.count ?? 0,
        overdueCount: overdueRows[0]?.count ?? 0,
      };
    },

    queryItems(ex, filter) {
      const parts: SQL[] = [scopeCondition(filter.scope, filter.callerId)];
      if (filter.projectId !== undefined) {
        parts.push(eq(stalkerItems.projectId, filter.projectId));
      }
      if (filter.status !== undefined) {
        parts.push(eq(stalkerItems.status, filter.status));
      }
      if (filter.activeOnly) {
        parts.push(eq(stalkerItems.isTerminal, false));
      }
      return ex
        .select()
        .from(stalkerItems)
        .where(and(...parts))
        .orderBy(desc(stalkerItems.updatedAt), asc(stalkerItems.id))
        .limit(filter.limit);
    },

    queryOverdue(ex, filter) {
      const parts: SQL[] = [
        eq(stalkerItems.isTerminal, false),
        eq(stalkerItems.matrixState, "expired"),
        scopeCondition(filter.scope, filter.callerId),
      ];
      if (filter.projectId !== undefined) {
        parts.push(eq(stalkerItems.projectId, filter.projectId));
      }
      return ex
        .select()
        .from(stalkerItems)
        .where(and(...parts))
        .orderBy(asc(stalkerItems.breachedAt), asc(stalkerItems.deadlineAt), asc(stalkerItems.id))
        .limit(filter.limit);
    },

    listStepsForItem(ex, itemId) {
      return ex
        .select()
        .from(stalkerSteps)
        .where(eq(stalkerSteps.itemId, itemId))
        .orderBy(asc(stalkerSteps.id));
    },

    async aggregateMarkovTransitions(ex, scope, projectId) {
      if (scope.kind === "projects" && scope.projectIds.length === 0) {
        return [];
      }
      const parts: SQL[] = [isNotNull(stalkerSteps.fromState)];
      if (projectId !== undefined) {
        parts.push(eq(stalkerSteps.projectId, projectId));
      } else if (scope.kind === "projects") {
        parts.push(inArray(stalkerSteps.projectId, [...scope.projectIds]));
      }
      const rows = await ex
        .select({
          fromState: stalkerSteps.fromState,
          toState: stalkerSteps.toState,
          count: sql<number>`count(*)::int`,
        })
        .from(stalkerSteps)
        .where(and(...parts))
        .groupBy(stalkerSteps.fromState, stalkerSteps.toState);

      return rows
        .filter(
          (r): r is { fromState: string; toState: string; count: number } => r.fromState !== null,
        )
        .map((r) => ({
          from: r.fromState as StalkerMatrixState,
          to: r.toState as StalkerMatrixState,
          count: r.count,
        }));
    },

    async countBreachKinds(ex, scope, projectId) {
      if (scope.kind === "projects" && scope.projectIds.length === 0) {
        return { unacceptedTimeout: 0, pledgeBreach: 0 };
      }
      const parts: SQL[] = [isNotNull(stalkerItems.breachKind)];
      if (projectId !== undefined) {
        parts.push(eq(stalkerItems.projectId, projectId));
      } else if (scope.kind === "projects") {
        parts.push(inArray(stalkerItems.projectId, [...scope.projectIds]));
      }
      const rows = await ex
        .select({
          unacceptedTimeout: sql<number>`count(*) filter (where ${stalkerItems.breachKind} = 'unaccepted_timeout')::int`,
          pledgeBreach: sql<number>`count(*) filter (where ${stalkerItems.breachKind} = 'pledge_breach')::int`,
        })
        .from(stalkerItems)
        .where(and(...parts));
      return {
        unacceptedTimeout: rows[0]?.unacceptedTimeout ?? 0,
        pledgeBreach: rows[0]?.pledgeBreach ?? 0,
      };
    },
  };
}
