import type { Executor, Tx } from "@nexus/db";
import { and, asc, desc, eq, inArray, notInArray, sql } from "drizzle-orm";
import { createSessionQueries, type SessionRepo } from "./repo-sessions.ts";
import { dataJobs, type JobRow, type JobStatus, type NewJob } from "./schema.ts";

/**
 * 本模块写工单表 SQL 的唯一地方（铁律 4；分片会话那几句在 repo-sessions.ts，闸允许 repo-*.ts 碰 ORM）。
 * 做成接口是为了能单独换成假的来测用例，也能在写入之后故意抛错，来验「事件跟着回滚」（规格 DJ-62）。
 * 每个方法都收一个执行者：连接池，或调用方打开的事务。
 *
 * 每次改状态都是一条带条件的 UPDATE … WHERE id = $1 AND status IN (…)（设计 09「状态机」；Q-13 的同一条）：
 * 对不上现状就回 undefined，调用方照「别人刚改了」回 409（规格 DJ-41）。没有先查后写。
 */

/** 收场的三种。 */
export const SETTLED_STATUSES: readonly JobStatus[] = ["done", "failed", "canceled"];
/** 在途的三种。 */
export const OPEN_STATUSES: readonly JobStatus[] = ["receiving", "queued", "running"];

export interface JobPatch {
  status?: JobStatus;
  size?: number;
  reason?: string;
  lastActorId?: string | null;
  attempt?: number;
  serverId?: string | null;
  serverName?: string;
  startedAt?: Date | null;
  finishedAt?: Date | null;
}

export interface ClaimPatch {
  startedAt: Date;
  serverId: string;
  serverName: string;
}

export interface JobRepo {
  /** 插一行；seq 由库发。 */
  insert(ex: Executor, row: NewJob): Promise<JobRow>;
  byId(ex: Executor, id: string): Promise<JobRow | undefined>;
  /** 兼容面的整数编号换行（规格 DJ-66）。 */
  bySeq(ex: Executor, seq: number): Promise<JobRow | undefined>;
  /**
   * 页面一族的清单（规格 DJ-24）：在途的全部在前（排队按序号、其后在跑的、再其后收件中的），其后已收场的 limit 条、新的在前。
   * limit 给 0 只有在途的。
   */
  listForProject(ex: Executor, projectId: string, settledLimit: number): Promise<JobRow[]>;
  /** 兼容面的清单（规格 DJ-23）：先按看得见的工程滤，再按序号新的在前截 limit 条。一句 SQL。 */
  listVisible(ex: Executor, projectIds: readonly string[], limit: number): Promise<JobRow[]>;
  /** 全平台在跑的几条（一拍里数并发）。 */
  countRunning(ex: Executor): Promise<number>;
  /** 给发布预检的只读查询（规格 DJ-76）：这个工程在跑的几条——只数在跑的，不看排队和收件中的。 */
  runningCountFor(ex: Executor, projectId: string): Promise<number>;
  hasQueued(ex: Executor): Promise<boolean>;
  /** 派工的先后：按序号取第一条排队的（规格 DJ-45）；exclude 是这一拍里已经出过错、要跳过的那几条（规格 DJ-53）。 */
  firstQueued(ex: Executor, exclude?: readonly string[]): Promise<JobRow | undefined>;
  /** 领单：核对还是排队才置在跑、记开始时刻和服务器。回 undefined 是别人刚改了。 */
  claim(tx: Tx, id: string, patch: ClaimPatch): Promise<JobRow | undefined>;
  /** 收件进度：核对还是收件中才写 size。回假是这条已经不是收件中了（被取消、被对账）。 */
  setProgress(ex: Executor, id: string, size: number): Promise<boolean>;
  /** 一次带条件的更新：还是 from 之一才改。回更新后的行，对不上回 undefined。 */
  transition(
    tx: Tx,
    id: string,
    from: readonly JobStatus[],
    patch: JobPatch,
  ): Promise<JobRow | undefined>;
  /** 按状态列出来（启动对账用），按序号。 */
  listByStatus(ex: Executor, statuses: readonly JobStatus[]): Promise<JobRow[]>;
  /** 清扫：收场不晚于 cutoff 的（规格 DJ-57 的「满 24 小时」），按序号。 */
  listSettledBefore(ex: Executor, cutoff: Date): Promise<JobRow[]>;
  /** 清扫：已收场的多于 keep 时，按序号从旧的删起删到 keep；回删掉的行的编号。keep 是非负整数。 */
  deleteSettledBeyond(ex: Executor, keep: number): Promise<string[]>;
  /** 按编号删行（清扫的第二、三行）。 */
  deleteByIds(tx: Tx, ids: readonly string[]): Promise<void>;
}

/** 本模块的全部 SQL。调用方只认这一个接口；测试可以整个换成假的。 */
export interface DataJobsRepo extends JobRepo, SessionRepo {}

/** 一条带条件的更新：WHERE id = $1 AND status IN (from) … RETURNING。无参的 returning：带列选择的 returning 是重载，在两种事务类型的并集上解析不出来（服务器模块实测过）。 */
async function updated(
  tx: Tx,
  id: string,
  from: readonly JobStatus[],
  patch: JobPatch,
): Promise<JobRow | undefined> {
  const rows = await tx
    .update(dataJobs)
    .set(patch)
    .where(and(eq(dataJobs.id, id), inArray(dataJobs.status, [...from])))
    .returning();
  return rows[0];
}

const jobQueries = (): JobRepo => ({
  async insert(ex, row) {
    const rows = await ex.insert(dataJobs).values(row).returning();
    const inserted = rows[0];
    if (!inserted) throw new Error("工单写进去了却读不回来");
    return inserted;
  },
  async byId(ex, id) {
    const rows = await ex.select().from(dataJobs).where(eq(dataJobs.id, id));
    return rows[0];
  },
  async bySeq(ex, seq) {
    const rows = await ex.select().from(dataJobs).where(eq(dataJobs.seq, seq));
    return rows[0];
  },
  async listForProject(ex, projectId, settledLimit) {
    // 在途的次序：排队（按序号）、在跑、收件中。CASE 给每种状态一个档位。
    const rank = sql`case ${dataJobs.status} when 'queued' then 0 when 'running' then 1 else 2 end`;
    const open = await ex
      .select()
      .from(dataJobs)
      .where(and(eq(dataJobs.projectId, projectId), inArray(dataJobs.status, [...OPEN_STATUSES])))
      .orderBy(rank, asc(dataJobs.seq));
    if (settledLimit <= 0) return open;
    const settled = await ex
      .select()
      .from(dataJobs)
      .where(
        and(eq(dataJobs.projectId, projectId), inArray(dataJobs.status, [...SETTLED_STATUSES])),
      )
      .orderBy(desc(dataJobs.seq))
      .limit(settledLimit);
    return [...open, ...settled];
  },
  async listVisible(ex, projectIds, limit) {
    if (projectIds.length === 0 || limit <= 0) return [];
    return ex
      .select()
      .from(dataJobs)
      .where(inArray(dataJobs.projectId, [...projectIds]))
      .orderBy(desc(dataJobs.seq))
      .limit(limit);
  },
  async countRunning(ex) {
    const result = await ex.execute(
      sql`select count(*)::int as n from ${dataJobs} where ${dataJobs.status} = 'running'`,
    );
    return (result.rows as Array<{ n: number }>)[0]?.n ?? 0;
  },
  async runningCountFor(ex, projectId) {
    const result = await ex.execute(
      sql`select count(*)::int as n from ${dataJobs} where ${dataJobs.projectId} = ${projectId} and ${dataJobs.status} = 'running'`,
    );
    return (result.rows as Array<{ n: number }>)[0]?.n ?? 0;
  },
  async hasQueued(ex) {
    const result = await ex.execute(
      sql`select exists (select 1 from ${dataJobs} where ${dataJobs.status} = 'queued') as has`,
    );
    const has = (result.rows as Array<{ has: unknown }>)[0]?.has;
    return has === true || has === "t" || has === 1;
  },
  async firstQueued(ex, exclude = []) {
    const rows = await ex
      .select()
      .from(dataJobs)
      .where(
        exclude.length === 0
          ? eq(dataJobs.status, "queued")
          : and(eq(dataJobs.status, "queued"), notInArray(dataJobs.id, [...exclude])),
      )
      .orderBy(asc(dataJobs.seq))
      .limit(1);
    return rows[0];
  },
  async claim(tx, id, patch) {
    return updated(tx, id, ["queued"], {
      status: "running",
      startedAt: patch.startedAt,
      serverId: patch.serverId,
      serverName: patch.serverName,
    });
  },
  async setProgress(ex, id, size) {
    // 写成一句 SQL：带列选择的 returning 是重载，在两种执行者的并集上解析不出来（服务器模块实测过）。
    // SET 那一栏的列名不带表名（Postgres 拒绝 `"表"."列"`，2026-12-03 集成测试实弹）。
    const result = await ex.execute(
      sql`update ${dataJobs} set ${sql.identifier("size")} = ${size} where ${dataJobs.id} = ${id} and ${dataJobs.status} = 'receiving' returning ${dataJobs.id}`,
    );
    return (result.rows as unknown[]).length > 0;
  },
  transition(tx, id, from, patch) {
    return updated(tx, id, from, patch);
  },
  async listByStatus(ex, statuses) {
    return ex
      .select()
      .from(dataJobs)
      .where(inArray(dataJobs.status, [...statuses]))
      .orderBy(asc(dataJobs.seq));
  },
  async listSettledBefore(ex, cutoff) {
    return ex
      .select()
      .from(dataJobs)
      .where(
        and(
          inArray(dataJobs.status, [...SETTLED_STATUSES]),
          sql`${dataJobs.finishedAt} <= ${cutoff}`,
        ),
      )
      .orderBy(asc(dataJobs.seq));
  },
  async deleteSettledBeyond(ex, keep) {
    // 一句：删掉「已收场的、按序号新的在前跳过 keep 条」之后的那一些，回它们的编号。keep 来自调参，是整数，直接写进语句。
    if (!Number.isInteger(keep) || keep < 0) throw new Error("keep 要是非负整数");
    const result = await ex.execute(
      sql`with gone as (delete from ${dataJobs} where ${dataJobs.id} in (select ${dataJobs.id} from ${dataJobs} where ${dataJobs.status} in ('done', 'failed', 'canceled') order by ${dataJobs.seq} desc offset ${sql.raw(String(keep))}) returning ${dataJobs.id}) select id from gone`,
    );
    return (result.rows as Array<{ id: string }>).map((row) => row.id);
  },
  async deleteByIds(tx, ids) {
    if (ids.length === 0) return;
    await tx.delete(dataJobs).where(inArray(dataJobs.id, [...ids]));
  },
});

export type { SessionRepo };

export function createDataJobsRepo(): DataJobsRepo {
  return { ...jobQueries(), ...createSessionQueries() };
}
