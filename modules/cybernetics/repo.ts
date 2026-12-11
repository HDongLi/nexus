import type { Executor } from "@nexus/db";
import { and, asc, desc, eq, gt, isNotNull, lte, sql, type SQL } from "drizzle-orm";
import {
  cyberneticsCooldowns,
  cyberneticsCursors,
  cyberneticsEvaluations,
  cyberneticsRules,
  cyberneticsRuleVersions,
  type CyberneticsCooldownRow,
  type CyberneticsEvaluationRow,
  type CyberneticsRuleRow,
  type CyberneticsRuleVersionRow,
  type NewCyberneticsEvaluationRow,
  type NewCyberneticsRuleRow,
  type NewCyberneticsRuleVersionRow,
} from "./schema.ts";
import type { CyberneticsEvaluationVerdict } from "./schemas.ts";

/**
 * 控制芯核游标、版本化规则、冷却窗与熔断评估 SQL 仓储（铁律 4；2026-12-10 T-0121，设计 3B §3、§4.1）。
 */

export interface UpdateRulePatch {
  enabled: boolean;
  cooldownSeconds: number;
  requireApproval: boolean;
  description: string;
  config: Record<string, unknown>;
  version: number;
  updatedById: string;
  updatedAt: Date;
}

export interface ListEvaluationsFilter {
  verdict?: CyberneticsEvaluationVerdict | undefined;
  ruleId?: string | undefined;
  caseKey?: string | undefined;
  limit: number;
}

export interface CyberneticsRepo {
  getCursor(ex: Executor, consumer: string): Promise<number>;
  upsertCursor(ex: Executor, consumer: string, lastEventId: number, updatedAt: Date): Promise<void>;

  listRules(ex: Executor): Promise<CyberneticsRuleRow[]>;
  findRuleById(ex: Executor, ruleId: string): Promise<CyberneticsRuleRow | undefined>;
  findRulesByTrigger(ex: Executor, triggerKind: string): Promise<CyberneticsRuleRow[]>;
  insertSeedRuleIfAbsent(
    ex: Executor,
    row: NewCyberneticsRuleRow,
  ): Promise<CyberneticsRuleRow | undefined>;
  updateRule(
    ex: Executor,
    ruleId: string,
    patch: UpdateRulePatch,
  ): Promise<CyberneticsRuleRow | undefined>;

  insertRuleVersionIfAbsent(ex: Executor, row: NewCyberneticsRuleVersionRow): Promise<void>;
  listRuleVersions(ex: Executor, ruleId: string): Promise<CyberneticsRuleVersionRow[]>;

  findCooldown(ex: Executor, fingerprint: string): Promise<CyberneticsCooldownRow | undefined>;
  upsertCooldown(
    ex: Executor,
    input: { fingerprint: string; ruleId: string; lastTriggeredAt: Date; expiresAt: Date },
  ): Promise<void>;
  countActiveCooldowns(ex: Executor, now: Date): Promise<number>;
  pruneExpiredCooldowns(ex: Executor, now: Date): Promise<number>;

  insertEvaluation(
    ex: Executor,
    row: NewCyberneticsEvaluationRow,
  ): Promise<CyberneticsEvaluationRow>;
  listEvaluations(ex: Executor, filter: ListEvaluationsFilter): Promise<CyberneticsEvaluationRow[]>;
  findLatestAutoExecutedTaskByProject(ex: Executor, projectId: string): Promise<string | undefined>;
}

export function createCyberneticsRepo(): CyberneticsRepo {
  return {
    async getCursor(ex, consumer) {
      const rows = await ex
        .select({ lastEventId: cyberneticsCursors.lastEventId })
        .from(cyberneticsCursors)
        .where(eq(cyberneticsCursors.consumer, consumer))
        .limit(1);
      return rows[0]?.lastEventId ?? 0;
    },

    async upsertCursor(ex, consumer, lastEventId, updatedAt) {
      await ex
        .insert(cyberneticsCursors)
        .values({ consumer, lastEventId, updatedAt })
        .onConflictDoUpdate({
          target: cyberneticsCursors.consumer,
          set: {
            lastEventId: sql`greatest(${cyberneticsCursors.lastEventId}, ${lastEventId})`,
            updatedAt,
          },
        });
    },

    async listRules(ex) {
      return ex.select().from(cyberneticsRules).orderBy(asc(cyberneticsRules.id));
    },

    async findRuleById(ex, ruleId) {
      const rows = await ex
        .select()
        .from(cyberneticsRules)
        .where(eq(cyberneticsRules.id, ruleId))
        .limit(1);
      return rows[0];
    },

    async findRulesByTrigger(ex, triggerKind) {
      return ex
        .select()
        .from(cyberneticsRules)
        .where(eq(cyberneticsRules.triggerKind, triggerKind))
        .orderBy(asc(cyberneticsRules.id));
    },

    async insertSeedRuleIfAbsent(ex, row) {
      const rows = await ex
        .insert(cyberneticsRules)
        .values(row)
        .onConflictDoNothing({ target: cyberneticsRules.id })
        .returning();
      return rows[0];
    },

    async updateRule(ex, ruleId, patch) {
      const rows = await ex
        .update(cyberneticsRules)
        .set({
          enabled: patch.enabled,
          cooldownSeconds: patch.cooldownSeconds,
          requireApproval: patch.requireApproval,
          description: patch.description,
          config: patch.config,
          version: patch.version,
          updatedById: patch.updatedById,
          updatedAt: patch.updatedAt,
        })
        .where(eq(cyberneticsRules.id, ruleId))
        .returning();
      return rows[0];
    },

    async insertRuleVersionIfAbsent(ex, row) {
      await ex
        .insert(cyberneticsRuleVersions)
        .values(row)
        .onConflictDoNothing({
          target: [cyberneticsRuleVersions.ruleId, cyberneticsRuleVersions.version],
        });
    },

    async listRuleVersions(ex, ruleId) {
      return ex
        .select()
        .from(cyberneticsRuleVersions)
        .where(eq(cyberneticsRuleVersions.ruleId, ruleId))
        .orderBy(desc(cyberneticsRuleVersions.version));
    },

    async findCooldown(ex, fingerprint) {
      const rows = await ex
        .select()
        .from(cyberneticsCooldowns)
        .where(eq(cyberneticsCooldowns.fingerprint, fingerprint))
        .limit(1);
      return rows[0];
    },

    async upsertCooldown(ex, input) {
      await ex
        .insert(cyberneticsCooldowns)
        .values(input)
        .onConflictDoUpdate({
          target: cyberneticsCooldowns.fingerprint,
          set: {
            ruleId: input.ruleId,
            lastTriggeredAt: input.lastTriggeredAt,
            expiresAt: input.expiresAt,
          },
        });
    },

    async countActiveCooldowns(ex, now) {
      const rows = await ex
        .select({ count: sql<number>`count(*)::int` })
        .from(cyberneticsCooldowns)
        .where(gt(cyberneticsCooldowns.expiresAt, now));
      return rows[0]?.count ?? 0;
    },

    async pruneExpiredCooldowns(ex, now) {
      const rows = await ex
        .delete(cyberneticsCooldowns)
        .where(lte(cyberneticsCooldowns.expiresAt, now))
        .returning();
      return rows.length;
    },

    async insertEvaluation(ex, row) {
      const rows = await ex.insert(cyberneticsEvaluations).values(row).returning();
      return rows[0]!;
    },

    async listEvaluations(ex, filter) {
      const conditions: SQL[] = [];
      if (filter.verdict !== undefined) {
        conditions.push(eq(cyberneticsEvaluations.verdict, filter.verdict));
      }
      if (filter.ruleId !== undefined) {
        conditions.push(eq(cyberneticsEvaluations.ruleId, filter.ruleId));
      }
      if (filter.caseKey !== undefined) {
        conditions.push(eq(cyberneticsEvaluations.caseKey, filter.caseKey));
      }
      const query = ex.select().from(cyberneticsEvaluations);
      const filtered = conditions.length > 0 ? query.where(and(...conditions)) : query;
      return filtered
        .orderBy(desc(cyberneticsEvaluations.createdAt), desc(cyberneticsEvaluations.id))
        .limit(filter.limit);
    },

    async findLatestAutoExecutedTaskByProject(ex, projectId) {
      const rows = await ex
        .select({ taskId: cyberneticsEvaluations.taskId })
        .from(cyberneticsEvaluations)
        .where(
          and(
            eq(cyberneticsEvaluations.projectId, projectId),
            eq(cyberneticsEvaluations.verdict, "auto_executed"),
            isNotNull(cyberneticsEvaluations.taskId),
          ),
        )
        .orderBy(desc(cyberneticsEvaluations.createdAt), desc(cyberneticsEvaluations.id))
        .limit(1);
      return rows[0]?.taskId ?? undefined;
    },
  };
}
