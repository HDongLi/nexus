import type { Executor, Tx } from "@nexus/db";
import { and, asc, desc, eq, sql, type SQL } from "drizzle-orm";
import type { Declaration } from "./declaration.ts";
import { deployBindings, deployReleaseLogs } from "./schema.ts";
import type {
  ReleaseFilter,
  ReleaseRepo,
  ReleaseRow,
  RunningReleaseInput,
  SettleStatus,
} from "./repo-releases.ts";
import { releaseQueries } from "./repo-releases.ts";
import type { Health } from "./schemas.ts";

/**
 * 本模块唯一写 SQL 的地方（铁律 4；发布记录那几句在 repo-releases.ts，闸允许 repo-*.ts 碰 ORM）。做成接口是为了能单独
 * 换成假的来测用例，也能在写入之后故意抛错，来验「事件跟着回滚」（规格 RL-62）。每个方法都收一个执行者：连接池，或调用方打开的事务。
 *
 * 「真变了才写」靠带条件的更新（UPDATE … WHERE … IS DISTINCT FROM … RETURNING）：回 0 行就是没变，
 * 调用方不发事件（规格 RL-25）。在途互斥靠库：发起直接插一行 status = 'running'，撞上两条部分唯一索引
 * 的任何一条就是 deploy_release_in_flight；有在途发布的绑定靠 occupied_binding_id 的引用约束删不掉。
 */

export type BindingRow = typeof deployBindings.$inferSelect;
export type NewBinding = typeof deployBindings.$inferInsert;
export type LogRow = typeof deployReleaseLogs.$inferSelect;

/**
 * 工程的数据接口在哪（设计 09「模块边界」，2026-12-03 T-0089 只增）：这个工程最近一次发成的那条启用中的绑定。
 * 端口取那一版记在绑定上的部署声明；发布记录、绑定都不删，所以绑得出去的数据接口一直认得。
 */
export interface DeployedTarget {
  bindingId: string;
  serverId: string;
  /** 发成那一版的部署声明里的端口；声明里没有可用的端口是 0（调用方按「没有可达的数据接口」处置）。 */
  port: number;
}

export type { ReleaseFilter, ReleaseRow, RunningReleaseInput, SettleStatus };

/** 探测一轮写到一条绑定上的健康。 */
export interface HealthPatch {
  health: Health;
  runningVersion: string;
  unhealthyRounds: number;
  lastHealthyAt: Date | null;
}

export interface BindingRepo {
  // ---- 绑定 ----
  /** 撞 (project_id, server_id) 唯一索引就抛（调用方翻成「已绑」）；工程或服务器不存在被外键拒绝。 */
  insertBinding(tx: Tx, row: NewBinding): Promise<BindingRow>;
  bindingById(ex: Executor, id: string): Promise<BindingRow | undefined>;
  /** 发起的事务里用：锁住绑定行到事务结束（FOR SHARE）。停用是行级更新，排在发起之后就得等发起的事务结束。 */
  lockBindingById(tx: Tx, id: string): Promise<BindingRow | undefined>;
  /** 写健康之前重读一遍并锁到事务结束：探测的那一轮里它被停用、发成了新的一版，这一轮的结果就不再是它的。 */
  lockBindingForCompare(tx: Tx, id: string): Promise<BindingRow | undefined>;
  /** 候选行，按工程、服务器升序；看不看得见由用例在内存里过滤（小表）。 */
  listBindings(
    ex: Executor,
    filter: { projectId?: string | undefined; serverId?: string | undefined },
  ): Promise<BindingRow[]>;
  /** 自动发布开关真变了才写（规格 RL-25）。 */
  setAutoRelease(tx: Tx, id: string, value: boolean, at: Date): Promise<boolean>;
  /**
   * 停用顺手把健康置 disabled、连续不健康的轮数清零、自报的版本清空；恢复把健康置回待探测（unknown）、清掉上次探测的时刻，
   * 下一轮探测再给值（规格 RL-24；审查 D-05 之后，2026-12-01——原先恢复只翻标志，到下一轮之前那一行还写着「已停用」，
   * 发布按钮却已经能点）。没发成过的绑定探不到，恢复时回到 not_deployed（规格 RL-29 的次序：没发成过排在连不上之前）。
   */
  setEnabled(tx: Tx, id: string, enabled: boolean, at: Date): Promise<boolean>;
  /** 直接删。有在途发布的绑定被 occupied_binding_id 的引用约束拒绝（抛错）。回 false 是本来就不在。 */
  deleteBinding(tx: Tx, id: string): Promise<boolean>;
  /** 一个工程里每条启用的绑定写 ahead（最新提交 ≠ 发成的提交）。回写了几条。 */
  setAhead(tx: Tx, projectId: string, head: string): Promise<number>;
  markAutoStarted(tx: Tx, id: string, commit: string): Promise<void>;
  /** 同提交同绑定至多发一次 blocked：这个提交已经记过就回 false。 */
  markAutoBlocked(tx: Tx, id: string, commit: string): Promise<boolean>;
  /** 探测一轮的结果：健康翻转时才挪更新时间。 */
  recordHealth(tx: Tx, id: string, patch: HealthPatch, at: Date): Promise<void>;
  setUnitDigest(tx: Tx, id: string, digest: string): Promise<void>;
  hasEnabledBindings(ex: Executor): Promise<boolean>;
  /**
   * 一个工程启用中的绑定有几条（2026-12-02，删除工程前的一句只读查询，设计 08「模块边界」）。
   * 停用的不数：裁决 2「停用的绑定不挡」。不判可见性——问的人是工程模块。
   */
  /**
   * 这个工程最近一次发成的启用中的绑定（设计 09「模块边界」的 deployedTargetOf，2026-12-03 T-0089 只增）：
   * `WHERE project_id = $1 AND enabled AND deployed_commit <> '' ORDER BY deployed_at DESC, id ASC LIMIT 1`，端口取那一版
   * 记在绑定上的部署声明。只读库、不跑 git、不调执行器；没有这样的绑定回 undefined——这不是错。
   * 次序里的 `id ASC` 是 2026-12-04 T-0097 按 DM-20 补的「发成时刻相同取绑定编号小」——只在理论上出现，只为结果确定；
   * 数据工单派工（DJ-46）和数据地图权威库（DM-20）共用这一把尺子。
   */
  deployedTargetOf(ex: Executor, projectId: string): Promise<DeployedTarget | undefined>;
  countEnabledBindings(ex: Executor, projectId: string): Promise<number>;
  /**
   * 发成的事实写到绑定上（规格 RL-46）：连同健康、自报的版本、那一版的声明、连续不健康的轮数清零。
   * 健康由调用方给：绑定在途被停用的，发成照常记账但健康停在 disabled（规格 RL-24），不然停用的那一轮它亮成健康。
   * 待发布也由调用方给（ahead）：发的是最新提交就是假；回退成功后线上是旧提交，要按默认分支此刻的最新提交算（规格 RL-32）。
   * runningVersion 和 deployedVersion 发成那一刻是同一个值（健康检查读到的），只是各有各的往后：前者探测每一轮改写，
   * 后者是基准、只在这里写（2026-11-30 真机实弹后加，规格 RL-31 勘误）。
   */
  markDeployed(
    tx: Tx,
    bindingId: string,
    patch: {
      releaseId: string;
      commit: string;
      runningVersion: string;
      deployedVersion: string;
      declaration: Declaration;
      health: "healthy" | "disabled";
      ahead: boolean;
    },
    at: Date,
  ): Promise<void>;
  /** 失败收场：绑定只记最近一条发布，发成的提交不动（规格 RL-45）。 */
  markLastRelease(tx: Tx, bindingId: string, releaseId: string, at: Date): Promise<void>;
}

export interface LogRepo {
  /** 序号在事务里取 max + 1（一条发布只有一个写者）；写完顺手裁到至多 keep 行，最早的先挤掉（规格 RL-48）。 */
  appendLog(tx: Tx, releaseId: string, text: string, at: Date, keep: number): Promise<LogRow>;
  listLogs(ex: Executor, releaseId: string, after: number, limit: number): Promise<LogRow[]>;
}

/** 本模块的全部 SQL。调用方只认这一个接口；测试可以整个换成假的。 */
export interface DeployRepo extends BindingRepo, ReleaseRepo, LogRepo {}

const bindingQueries = (): BindingRepo => ({
  async insertBinding(tx, row) {
    const rows = await tx.insert(deployBindings).values(row).returning();
    const inserted = rows[0];
    if (!inserted) throw new Error("绑定写进去了却读不回来");
    return inserted;
  },
  async bindingById(ex, id) {
    const rows = await ex.select().from(deployBindings).where(eq(deployBindings.id, id));
    return rows[0];
  },
  async lockBindingForCompare(tx, id) {
    const rows = await tx
      .select()
      .from(deployBindings)
      .where(eq(deployBindings.id, id))
      .for("update");
    return rows[0];
  },
  async lockBindingById(tx, id) {
    const rows = await tx
      .select()
      .from(deployBindings)
      .where(eq(deployBindings.id, id))
      .for("share");
    return rows[0];
  },
  async listBindings(ex, filter) {
    const conditions: SQL[] = [];
    if (filter.projectId !== undefined)
      conditions.push(eq(deployBindings.projectId, filter.projectId));
    if (filter.serverId !== undefined)
      conditions.push(eq(deployBindings.serverId, filter.serverId));
    return ex
      .select()
      .from(deployBindings)
      .where(conditions.length === 0 ? undefined : and(...conditions))
      .orderBy(deployBindings.projectId, deployBindings.serverId);
  },
  async setAutoRelease(tx, id, value, at) {
    const rows = await tx
      .update(deployBindings)
      .set({ autoRelease: value, updatedAt: at })
      .where(
        and(
          eq(deployBindings.id, id),
          sql`${deployBindings.autoRelease} is distinct from ${value}`,
        ),
      )
      // 无参的 returning：带列选择的 returning 是重载，在两种事务类型的并集上解析不出来（服务器模块实测过）。
      .returning();
    return rows.length > 0;
  },
  async setEnabled(tx, id, enabled, at) {
    const rows = await tx.execute(
      sql`update ${deployBindings} set enabled = ${enabled}, updated_at = ${at}, health = case when not ${enabled} then 'disabled' when ${deployBindings.deployedCommit} = '' then 'not_deployed' else 'unknown' end, health_checked_at = case when ${enabled} then null else ${deployBindings.healthCheckedAt} end, unhealthy_rounds = case when ${enabled} then unhealthy_rounds else 0 end, running_version = case when ${enabled} then running_version else '' end where ${deployBindings.id} = ${id} and ${deployBindings.enabled} is distinct from ${enabled} returning id`,
    );
    return (rows.rows as unknown[]).length > 0;
  },
  async deleteBinding(tx, id) {
    const rows = await tx.delete(deployBindings).where(eq(deployBindings.id, id)).returning();
    return rows.length > 0;
  },
  async setAhead(tx, projectId, head) {
    const result = await tx.execute(
      sql`update ${deployBindings} set ahead = ${deployBindings.deployedCommit} is distinct from ${head} where ${deployBindings.projectId} = ${projectId} and ${deployBindings.enabled} returning id`,
    );
    return (result.rows as unknown[]).length;
  },
  async markAutoStarted(tx, id, commit) {
    await tx.update(deployBindings).set({ autoCommit: commit }).where(eq(deployBindings.id, id));
  },
  async markAutoBlocked(tx, id, commit) {
    const rows = await tx
      .update(deployBindings)
      .set({ autoBlockedCommit: commit })
      .where(
        and(
          eq(deployBindings.id, id),
          sql`${deployBindings.autoBlockedCommit} is distinct from ${commit}`,
        ),
      )
      .returning();
    return rows.length > 0;
  },
  async recordHealth(tx, id, patch, at) {
    await tx.execute(
      sql`update ${deployBindings} set health = ${patch.health}, health_checked_at = ${at}, running_version = ${patch.runningVersion}, unhealthy_rounds = ${patch.unhealthyRounds}, last_healthy_at = ${patch.lastHealthyAt}, updated_at = case when ${deployBindings.health} = ${patch.health} then ${deployBindings.updatedAt} else ${at} end where ${deployBindings.id} = ${id}`,
    );
  },
  async setUnitDigest(tx, id, digest) {
    await tx.update(deployBindings).set({ unitDigest: digest }).where(eq(deployBindings.id, id));
  },
  async hasEnabledBindings(ex) {
    const result = await ex.execute(
      sql`select exists (select 1 from ${deployBindings} where ${deployBindings.enabled}) as has`,
    );
    const has = (result.rows as Array<{ has: unknown }>)[0]?.has;
    return has === true || has === "t" || has === 1;
  },
  async deployedTargetOf(ex, projectId) {
    const rows = await ex
      .select({
        id: deployBindings.id,
        serverId: deployBindings.serverId,
        declaration: deployBindings.deployedDeclaration,
      })
      .from(deployBindings)
      .where(
        and(
          eq(deployBindings.projectId, projectId),
          eq(deployBindings.enabled, true),
          sql`${deployBindings.deployedCommit} <> ''`,
        ),
      )
      // 次序的第二键（id 升序）是 DM-20 的并列取小：同一时刻发成的两条，权威库落在编号小的上（T-0097，2026-12-04）。
      .orderBy(desc(deployBindings.deployedAt), asc(deployBindings.id))
      .limit(1);
    const row = rows[0];
    if (row === undefined) return undefined;
    const port = row.declaration?.port;
    return {
      bindingId: row.id,
      serverId: row.serverId,
      port: typeof port === "number" && Number.isInteger(port) && port > 0 ? port : 0,
    };
  },
  async countEnabledBindings(ex, projectId) {
    const result = await ex.execute(
      sql`select count(*)::int as n from ${deployBindings} where ${deployBindings.projectId} = ${projectId} and ${deployBindings.enabled}`,
    );
    return (result.rows as Array<{ n: number }>)[0]?.n ?? 0;
  },
  async markDeployed(tx, bindingId, patch, at) {
    await tx
      .update(deployBindings)
      .set({
        deployedCommit: patch.commit,
        deployedAt: at,
        health: patch.health,
        healthCheckedAt: at,
        lastHealthyAt: at,
        runningVersion: patch.runningVersion,
        deployedVersion: patch.deployedVersion,
        lastReleaseId: patch.releaseId,
        unhealthyRounds: 0,
        ahead: patch.ahead,
        deployedDeclaration: patch.declaration,
        updatedAt: at,
      })
      .where(eq(deployBindings.id, bindingId));
  },
  async markLastRelease(tx, bindingId, releaseId, at) {
    await tx
      .update(deployBindings)
      .set({ lastReleaseId: releaseId, updatedAt: at })
      .where(eq(deployBindings.id, bindingId));
  },
});

export function createDeployRepo(): DeployRepo {
  return {
    ...bindingQueries(),
    ...releaseQueries(),
    // ---- 日志 ----
    async appendLog(tx, releaseId, text, at, keep) {
      const seqResult = await tx.execute(
        sql`select coalesce(max(${deployReleaseLogs.seq}), 0) + 1 as seq from ${deployReleaseLogs} where ${deployReleaseLogs.releaseId} = ${releaseId}`,
      );
      const seq = Number((seqResult.rows as Array<{ seq: unknown }>)[0]?.seq ?? 1);
      const rows = await tx
        .insert(deployReleaseLogs)
        .values({ releaseId, seq, at, text })
        .returning();
      await tx.execute(
        sql`delete from ${deployReleaseLogs} where ${deployReleaseLogs.releaseId} = ${releaseId} and ${deployReleaseLogs.seq} <= ${seq - keep}`,
      );
      const inserted = rows[0];
      if (!inserted) throw new Error("日志行写进去了却读不回来");
      return inserted;
    },
    async listLogs(ex, releaseId, after, limit) {
      return ex
        .select()
        .from(deployReleaseLogs)
        .where(
          and(eq(deployReleaseLogs.releaseId, releaseId), sql`${deployReleaseLogs.seq} > ${after}`),
        )
        .orderBy(deployReleaseLogs.seq)
        .limit(limit);
    },
  };
}
