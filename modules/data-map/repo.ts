import type { Executor, Tx } from "@nexus/db";
import { deployBindings } from "@nexus/deploy";
import { eq, inArray, sql } from "drizzle-orm";
import { dataMapLocations, dataMapRounds, type LocationRow } from "./schema.ts";
import type { AuditShape, DataStateShape, DeclarationShape } from "./schemas.ts";
import { PENDING_REASON } from "./sentences.ts";

/**
 * 本模块唯一写 SQL 的地方（铁律 4）。做成接口是为了能单独换成假的来测用例。每个方法都收一个执行者：连接池，或调用方打开的事务。
 *
 * 写法只有两种，都走 `INSERT … ON CONFLICT (binding_id) DO UPDATE`（设计 13「表」：一条绑定一行、没有历史）：
 *   测量成了——paths、measured_at、declaration、problem 整个换掉，audit 不碰；
 *   测量没成——只换 problem（和 declaration），上一轮的 paths、measured_at 留着（规格 DM-35）；从没有过行的，paths 空、measured_at 空。
 *   审计——只换 audit（里头的 findings、checkedAt 由调用方按「上一轮的留着不清」拼好，规格 DM-44 勘误），别的列不碰。
 * 测量轮和审计轮、发成即量会同时对一条绑定写行：各写各的列，后写的赢，两份都是对的（设计 13「遗留」：不为此加锁）。
 */

/** 一处落点测量一轮要写的事实；measured 只在量成了的那一轮给。 */
export interface LocationWrite {
  bindingId: string;
  projectId: string;
  serverId: string;
  deployedCommit: string;
  declaration: DeclarationShape;
  problem: string;
  measured?: { paths: DataStateShape[]; measuredAt: Date } | undefined;
}

export interface AuditWrite {
  bindingId: string;
  projectId: string;
  serverId: string;
  deployedCommit: string;
  audit: AuditShape;
}

export interface DataMapRepo {
  /** 这些绑定的落点行（读路径和审计写之前读上一轮用）；没有行的绑定不在清单里。 */
  locationsOf(ex: Executor, bindingIds: readonly string[]): Promise<LocationRow[]>;
  /** 最近一轮测量开始的时刻；一轮都没跑过回 null。 */
  roundStartedAt(ex: Executor): Promise<Date | null>;
  /** 每轮开始写一次：只有一行（id 恒为 1）。 */
  markRoundStarted(ex: Executor, at: Date): Promise<void>;
  /** 有发成过的绑定吗（停用的也算）：两个定时轮约不约看它。 */
  hasDeployedBindings(ex: Executor): Promise<boolean>;
  /** 测量一轮的结果：一台服务器上的落点一次写完。 */
  recordMeasured(tx: Tx, rows: readonly LocationWrite[], at: Date): Promise<void>;
  /** 审计一轮的结果：一台服务器上的落点一次写完，只动 audit。 */
  recordAudited(tx: Tx, rows: readonly AuditWrite[], at: Date): Promise<void>;
}

const EMPTY_AUDIT: AuditShape = { checkedAt: "", findings: [], reason: "" };
const EMPTY_PATHS: DataStateShape[] = [];

/** 从没有过行的落点上的声明（设计 13 裁决 5）：发成过、还没有量到，借 unreadable 那一句。 */
const pendingDeclaration = (commit: string): DeclarationShape => ({
  source: "unreadable",
  commit,
  paths: [],
  reason: PENDING_REASON,
});

function createLocationRepo(): Pick<
  DataMapRepo,
  "locationsOf" | "roundStartedAt" | "markRoundStarted" | "hasDeployedBindings"
> {
  return {
    async locationsOf(ex, bindingIds) {
      if (bindingIds.length === 0) return [];
      return ex
        .select()
        .from(dataMapLocations)
        .where(inArray(dataMapLocations.bindingId, [...bindingIds]));
    },
    async roundStartedAt(ex) {
      const rows = await ex
        .select({ startedAt: dataMapRounds.startedAt })
        .from(dataMapRounds)
        .where(eq(dataMapRounds.id, 1));
      return rows[0]?.startedAt ?? null;
    },
    async markRoundStarted(ex, at) {
      await ex
        .insert(dataMapRounds)
        .values({ id: 1, startedAt: at })
        .onConflictDoUpdate({ target: dataMapRounds.id, set: { startedAt: at } });
    },
    async hasDeployedBindings(ex) {
      const result = await ex.execute(
        sql`select exists (select 1 from ${deployBindings} where ${deployBindings.deployedCommit} <> '') as has`,
      );
      const has = (result.rows as Array<{ has: unknown }>)[0]?.has;
      return has === true || has === "t" || has === 1;
    },
  };
}

export function createDataMapRepo(): DataMapRepo {
  return {
    ...createLocationRepo(),
    async recordMeasured(tx, rows, at) {
      const measured = rows.filter((row) => row.measured !== undefined);
      const unmeasured = rows.filter((row) => row.measured === undefined);
      if (measured.length > 0) {
        await tx
          .insert(dataMapLocations)
          .values(
            measured.map((row) => ({
              bindingId: row.bindingId,
              projectId: row.projectId,
              serverId: row.serverId,
              deployedCommit: row.deployedCommit,
              declaration: row.declaration,
              problem: row.problem,
              measuredAt: row.measured?.measuredAt ?? null,
              paths: row.measured?.paths ?? EMPTY_PATHS,
              audit: EMPTY_AUDIT,
              updatedAt: at,
            })),
          )
          .onConflictDoUpdate({
            target: dataMapLocations.bindingId,
            set: {
              deployedCommit: sql`excluded.deployed_commit`,
              declaration: sql`excluded.declaration`,
              problem: sql`excluded.problem`,
              measuredAt: sql`excluded.measured_at`,
              paths: sql`excluded.paths`,
              updatedAt: sql`excluded.updated_at`,
            },
          });
      }
      if (unmeasured.length > 0) {
        await tx
          .insert(dataMapLocations)
          .values(
            unmeasured.map((row) => ({
              bindingId: row.bindingId,
              projectId: row.projectId,
              serverId: row.serverId,
              deployedCommit: row.deployedCommit,
              declaration: row.declaration,
              problem: row.problem,
              measuredAt: null,
              paths: EMPTY_PATHS,
              audit: EMPTY_AUDIT,
              updatedAt: at,
            })),
          )
          // 量不到的那一轮：paths 和 measured_at 不在 set 里——上一轮的留着不动（规格 DM-35）。
          .onConflictDoUpdate({
            target: dataMapLocations.bindingId,
            set: {
              deployedCommit: sql`excluded.deployed_commit`,
              declaration: sql`excluded.declaration`,
              problem: sql`excluded.problem`,
              updatedAt: sql`excluded.updated_at`,
            },
          });
      }
    },
    async recordAudited(tx, rows, at) {
      if (rows.length === 0) return;
      await tx
        .insert(dataMapLocations)
        .values(
          rows.map((row) => ({
            bindingId: row.bindingId,
            projectId: row.projectId,
            serverId: row.serverId,
            deployedCommit: row.deployedCommit,
            declaration: pendingDeclaration(row.deployedCommit),
            problem: "",
            measuredAt: null,
            paths: EMPTY_PATHS,
            audit: row.audit,
            updatedAt: at,
          })),
        )
        // 只动 audit：测量那一列各写各的（规格 DM-44 勘误：findings、checkedAt 由调用方拼好上一轮的）。
        .onConflictDoUpdate({
          target: dataMapLocations.bindingId,
          set: { audit: sql`excluded.audit`, updatedAt: sql`excluded.updated_at` },
        });
    },
  };
}
