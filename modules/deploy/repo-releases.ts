import type { Executor, Tx } from "@nexus/db";
import { and, desc, eq, sql, type SQL } from "drizzle-orm";
import { STEPS, type StepName } from "./events.ts";
import { deployBindings, deployReleases, type StoredStep } from "./schema.ts";
import type { FailureKind, ReleaseStatus, Trigger } from "./schemas.ts";

/**
 * 仓储里发布记录的那一半（和 repo.ts 合起来才是本模块唯一写 SQL 的地方，铁律 4；拆开是为了每个文件不超 400 行）。
 * 方法收一个执行者：连接池，或调用方打开的事务。在途互斥靠库：发起直接插一行 status = 'running'，
 * 撞上两条部分唯一索引的任何一条就是 deploy_release_in_flight；有在途发布的绑定靠 occupied_binding_id 的引用约束删不掉。
 * 这里不回头 import repo.ts（模块依赖必须无环）：共用的事实只有 schema.ts 和几个类型文件。
 * 写绑定表的那两句（发成记账、失败后记最近一条）在 repo.ts 那一半。
 */

export type ReleaseRow = typeof deployReleases.$inferSelect;

export interface ReleaseFilter {
  projectId?: string | undefined;
  serverId?: string | undefined;
  status?: ReleaseStatus | undefined;
}

/** 发起那一刻要落的发布记录（七项 pending 的 steps 由调用方按 STEPS 排好）。 */
export interface RunningReleaseInput {
  id: string;
  projectId: string;
  serverId: string;
  serverName: string;
  bindingId: string;
  commit: string;
  trigger: Trigger;
  createdById: string | null;
  startedAt: Date;
  steps: StoredStep[];
  /** 迁移的预告；算不出是 null（JSON 的 null）。 */
  pendingMigrations: string[] | null;
}

export type SettleStatus = "succeeded" | "failed" | "interrupted";

export interface ReleaseRepo {
  // ---- 发布记录 ----
  /**
   * 发起的落库（规格 RL-36「核对现状再写」）：INSERT … SELECT … WHERE EXISTS（绑定还在且启用）。
   * 回 undefined 是 0 行：绑定不在，或在而不启用。撞两条部分唯一索引就抛（调用方翻成在途）。
   */
  insertRunning(tx: Tx, row: RunningReleaseInput): Promise<ReleaseRow | undefined>;
  releaseById(ex: Executor, id: string): Promise<ReleaseRow | undefined>;
  /** 发起时间新的在前；给了游标就从它之后接着读（游标是末尾那条的编号）。 */
  listReleases(
    ex: Executor,
    filter: ReleaseFilter & { cursor?: string | undefined; limit: number },
  ): Promise<ReleaseRow[]>;
  hasRunning(ex: Executor, key: { projectId: string } | { serverId: string }): Promise<boolean>;
  /**
   * 一个工程没结束的发布（status 是 running）有几次（2026-12-02，删除工程前的一句只读查询，设计 08「模块边界」）。
   * 停用的绑定上也可能有：停用之后发布照常跑完（规格 RL-24），它占着那条绑定（RL-37）。不判可见性。
   */
  countRunningReleases(ex: Executor, projectId: string): Promise<number>;
  /** 启动对账用：全部在途的，按发起先后。 */
  listRunning(ex: Executor): Promise<ReleaseRow[]>;
  /** 这台服务器上这个工程最近一条成功的发布；给了 notCommit 就要提交不等于它的。 */
  latestSucceeded(
    ex: Executor,
    key: { projectId: string; serverId: string; notCommit?: string | undefined },
  ): Promise<ReleaseRow | undefined>;
  /** 一步开始：steps[i] 置 running、step 指到它。只在发布还在跑时写。 */
  startStep(tx: Tx, releaseId: string, step: StepName, at: Date): Promise<ReleaseRow | undefined>;
  /** 一步结束：同一条更新改 steps[i] 的结局、结束时刻、原因。只在发布还在跑、正停在的这一步时写。 */
  finishStep(
    tx: Tx,
    releaseId: string,
    step: StepName,
    status: "passed" | "failed" | "skipped",
    reason: string,
    at: Date,
  ): Promise<ReleaseRow | undefined>;
  /** 收尾一步：发成之后才走，这时发布记录已经不是在跑——只改 steps 的最后一项和 step。 */
  recordCleanup(
    tx: Tx,
    releaseId: string,
    status: "passed" | "failed",
    reason: string,
    at: Date,
  ): Promise<void>;
  /**
   * 收场：状态、完成时刻、原因、相对线上是怎么收场的（failureKind，成功的给空串），占用绑定的位一并放开。
   * 只在还在跑时写。
   */
  settle(
    tx: Tx,
    releaseId: string,
    patch: {
      status: SettleStatus;
      reason: string;
      switchedBack: boolean;
      failureKind: FailureKind;
    },
    at: Date,
  ): Promise<ReleaseRow | undefined>;
  /** 原始输出的日志文件留哪几次发布（规格 RL-59）：一个工程里每台服务器各自最近的 limit 次发布。 */
  recentReleaseIdsPerServer(ex: Executor, projectId: string, limit: number): Promise<string[]>;
}

function filterConditions(filter: ReleaseFilter): SQL[] {
  const conditions: SQL[] = [];
  if (filter.projectId !== undefined)
    conditions.push(eq(deployReleases.projectId, filter.projectId));
  if (filter.serverId !== undefined) conditions.push(eq(deployReleases.serverId, filter.serverId));
  if (filter.status !== undefined) conditions.push(eq(deployReleases.status, filter.status));
  return conditions;
}

/** 七项里改一项：jsonb_set 的下标是这一步在 STEPS 里的位置（发布记录上存的名字是文字，表里只有那七步）。 */
const stepPath = (step: string): string => `{${String(STEPS.indexOf(step as StepName))}}`;

/** 把一条发布记录的那一列 steps 改一项（只用于还在跑的发布）。 */
async function patchStep(
  tx: Tx,
  releaseId: string,
  state: StoredStep,
  extra: { running: boolean; expectStep: StepName | undefined },
): Promise<ReleaseRow | undefined> {
  const conditions: SQL[] = [eq(deployReleases.id, releaseId)];
  if (extra.running) conditions.push(eq(deployReleases.status, "running"));
  if (extra.expectStep !== undefined) conditions.push(eq(deployReleases.step, extra.expectStep));
  const rows = await tx
    .update(deployReleases)
    .set({
      step: state.name,
      steps: sql`jsonb_set(${deployReleases.steps}, ${stepPath(state.name)}::text[], ${JSON.stringify(state)}::jsonb, false)`,
    })
    .where(and(...conditions))
    .returning();
  return rows[0];
}

export function releaseQueries(): ReleaseRepo {
  return {
    async insertRunning(tx, row) {
      // 一条语句核对现状再写：绑定不在、或在而不启用就是 0 行。参数都显式标类型：select 列表里的裸参数库猜不出类型。
      // 只让它回编号：裸 SQL 回来的列名是下划线形，不过 drizzle 的改名；行再按编号读一遍，调用方拿到的才是正常的记录
      // （2026-11-30 实弹：returning * 回来的 startedAt 是 undefined）。
      const result = await tx.execute(sql`
        insert into ${deployReleases} ("id", "project_id", "server_id", "server_name", "binding_id", "occupied_binding_id", "commit", "trigger", "status", "step", "reason", "switched_back", "failure_kind", "created_by_id", "started_at", "finished_at", "steps", "pending_migrations")
        select ${row.id}::uuid, ${row.projectId}::uuid, ${row.serverId}::uuid, ${row.serverName}::text,
               ${row.bindingId}::uuid, ${row.bindingId}::uuid, ${row.commit}::text, ${row.trigger}::text,
               'running', 'fetch', '', false, '', ${row.createdById}::uuid, ${row.startedAt}::timestamptz, null,
               ${JSON.stringify(row.steps)}::jsonb,
               ${row.pendingMigrations === null ? null : JSON.stringify(row.pendingMigrations)}::jsonb
        where exists (select 1 from ${deployBindings} where ${deployBindings.id} = ${row.bindingId}::uuid and ${deployBindings.enabled})
        returning id`);
      const inserted = (result.rows as unknown as Array<{ id: string }>)[0];
      if (inserted === undefined) return undefined;
      const rows = await tx
        .select()
        .from(deployReleases)
        .where(eq(deployReleases.id, inserted.id))
        .limit(1);
      return rows[0];
    },
    async releaseById(ex, id) {
      const rows = await ex.select().from(deployReleases).where(eq(deployReleases.id, id));
      return rows[0];
    },
    async listReleases(ex, filter) {
      const conditions = filterConditions(filter);
      if (filter.cursor !== undefined) {
        // 行比较：发起时间和编号都不晚于游标那一条的才算「在它之后」。
        conditions.push(
          sql`(${deployReleases.startedAt}, ${deployReleases.id}) < (select ${deployReleases.startedAt}, ${deployReleases.id} from ${deployReleases} where ${deployReleases.id} = ${filter.cursor})`,
        );
      }
      return ex
        .select()
        .from(deployReleases)
        .where(conditions.length === 0 ? undefined : and(...conditions))
        .orderBy(desc(deployReleases.startedAt), desc(deployReleases.id))
        .limit(filter.limit);
    },
    async hasRunning(ex, key) {
      const condition =
        "projectId" in key
          ? sql`${deployReleases.projectId} = ${key.projectId}`
          : sql`${deployReleases.serverId} = ${key.serverId}`;
      const result = await ex.execute(
        sql`select exists (select 1 from ${deployReleases} where ${condition} and ${deployReleases.status} = 'running') as has`,
      );
      const has = (result.rows as Array<{ has: unknown }>)[0]?.has;
      return has === true || has === "t" || has === 1;
    },
    async countRunningReleases(ex, projectId) {
      const result = await ex.execute(
        sql`select count(*)::int as n from ${deployReleases} where ${deployReleases.projectId} = ${projectId} and ${deployReleases.status} = 'running'`,
      );
      return (result.rows as Array<{ n: number }>)[0]?.n ?? 0;
    },
    async listRunning(ex) {
      return ex
        .select()
        .from(deployReleases)
        .where(eq(deployReleases.status, "running"))
        .orderBy(deployReleases.startedAt, deployReleases.id);
    },
    async latestSucceeded(ex, key) {
      const conditions: SQL[] = [
        eq(deployReleases.projectId, key.projectId),
        eq(deployReleases.serverId, key.serverId),
        eq(deployReleases.status, "succeeded"),
      ];
      if (key.notCommit !== undefined)
        conditions.push(sql`${deployReleases.commit} <> ${key.notCommit}`);
      const rows = await ex
        .select()
        .from(deployReleases)
        .where(and(...conditions))
        .orderBy(desc(deployReleases.startedAt), desc(deployReleases.id))
        .limit(1);
      return rows[0];
    },
    async startStep(tx, releaseId, step, at) {
      return patchStep(
        tx,
        releaseId,
        {
          name: step,
          status: "running",
          startedAt: at.toISOString(),
          finishedAt: null,
          reason: "",
        },
        { running: true, expectStep: undefined },
      );
    },
    async finishStep(tx, releaseId, step, status, reason, at) {
      const rows = await tx
        .select({ steps: deployReleases.steps })
        .from(deployReleases)
        .where(and(eq(deployReleases.id, releaseId), eq(deployReleases.status, "running")))
        .for("update");
      const current = rows[0]?.steps.find((item) => item.name === step);
      if (current === undefined) return undefined;
      return patchStep(
        tx,
        releaseId,
        { ...current, status, finishedAt: at.toISOString(), reason },
        { running: true, expectStep: step },
      );
    },
    async recordCleanup(tx, releaseId, status, reason, at) {
      await patchStep(
        tx,
        releaseId,
        {
          name: "cleanup",
          status,
          startedAt: at.toISOString(),
          finishedAt: at.toISOString(),
          reason,
        },
        { running: false, expectStep: undefined },
      );
    },
    async settle(tx, releaseId, patch, at) {
      const rows = await tx
        .update(deployReleases)
        .set({
          status: patch.status,
          reason: patch.reason,
          switchedBack: patch.switchedBack,
          failureKind: patch.failureKind,
          finishedAt: at,
          occupiedBindingId: null,
        })
        .where(and(eq(deployReleases.id, releaseId), eq(deployReleases.status, "running")))
        .returning();
      return rows[0];
    },
    async recentReleaseIdsPerServer(ex, projectId, limit) {
      // 一台服务器一组，组内按发起先后排名，取前 limit 名：窗口函数一条语句说完。
      const result = await ex.execute(sql`
        select ranked.id from (
          select ${deployReleases.id} as id,
                 row_number() over (
                   partition by ${deployReleases.serverId}
                   order by ${deployReleases.startedAt} desc, ${deployReleases.id} desc
                 ) as position
          from ${deployReleases}
          where ${deployReleases.projectId} = ${projectId}
        ) ranked
        where ranked.position <= ${limit}`);
      return (result.rows as Array<{ id: string }>).map((row) => row.id);
    },
  };
}
