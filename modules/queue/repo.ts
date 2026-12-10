import type { Executor } from "@nexus/db";
import { and, asc, desc, eq, inArray, notInArray, or, sql, type SQL } from "drizzle-orm";
import { queueTasks } from "./schema.ts";

/**
 * 本模块唯一写 SQL 的地方（铁律 4）。做成接口是为了能单独换成假的来测用例，也能在写入之后故意抛错，
 * 来验「事件跟着回滚」（规格 Q-55）。每个方法都收一个执行者：连接池，或调用方打开的事务。
 * 队列表只有队列模块一个写者，改状态只有一个入口 transition（规格 Q-13、Q-44）。
 */

export type TaskRow = Omit<typeof queueTasks.$inferSelect, "sourceSessionId"> & {
  sourceSessionId?: string | null | undefined;
};
export type NewTask = typeof queueTasks.$inferInsert;

/** transition 能改的列。status 给了就是迁到那个状态；不给是状态不动的记账。 */
export interface TaskPatch {
  status?: string;
  reason?: string;
  attempt?: number;
  pinnedAt?: Date | null;
  sandboxId?: string | null;
  mergeCommit?: string | null;
  dispatchedAt?: Date | null;
  finishedAt?: Date | null;
  dispatchStartedAt?: Date | null;
  dispatchFailures?: number;
  idleSince?: Date | null;
  receiptSeq?: number;
  conflictRounds?: number;
  mergeFailures?: number;
  waitingSeq?: number | null;
  /** 触发等人的那份回执的序号；进等人时每次都写（受阻是序号，其余是空），回到在跑、重试清空（2026-11-30 T-0043）。 */
  waitingReceiptSeq?: number | null;
  disposeSandboxId?: string | null;
  disposedAt?: Date | null;
}

/** 没收场的三种状态：在途。 */
const OPEN_STATUSES = ["queued", "running", "waiting"] as const;

/** 「还有没处置完的活」：在途的任务，或已收场而沙盒还没处置完的任务。派发器靠它决定约不约下一拍。 */
function openWorkCondition(): SQL {
  return or(
    inArray(queueTasks.status, [...OPEN_STATUSES]),
    and(sql`${queueTasks.disposeSandboxId} is not null`, sql`${queueTasks.disposedAt} is null`),
  )!;
}

export interface QueueRepo {
  insert(ex: Executor, row: NewTask): Promise<TaskRow>;
  findById(ex: Executor, id: string): Promise<TaskRow | undefined>;
  /** 同一个工程里没收场的、判重键相同的那条（插入撞上唯一索引之后找赢家用，规格 Q-12）。 */
  findOpenByDedupeKey(
    ex: Executor,
    projectId: string,
    dedupeKey: string,
  ): Promise<TaskRow | undefined>;
  /** 一个工程的在途任务，按入队先后。 */
  listOpenOfProject(ex: Executor, projectId: string): Promise<TaskRow[]>;
  /**
   * 一个工程没收场的任务（排队、在跑、等人）有几条（2026-12-02，删除工程前的一句只读查询，设计 08 待裁点 3；
   * 工程规格 P-40 的 d）。只数状态是这三种的，不看沙盒处置——收了场而沙盒待处置的任务由在役的沙盒那一句挡。
   */
  countOpenOfProject(ex: Executor, projectId: string): Promise<number>;
  /** 一个工程最近收场的若干条，新的在前（清单不翻页，规格「路由与总则」）。 */
  listClosedOfProject(ex: Executor, projectId: string, limit: number): Promise<TaskRow[]>;
  /** 派发器一拍要的行：在途的，加已收场而沙盒还没处置完的；按入队先后（设计 05「派发器」）。 */
  listForTick(ex: Executor, projectId: string): Promise<TaskRow[]>;
  /** 启动对账用：状态在这几样里的全部任务（规格 Q-48）。 */
  listInStatus(ex: Executor, statuses: string[]): Promise<TaskRow[]>;
  /** 有在途任务或待处置沙盒的工程（一条 SQL，一拍的第一个读数）。 */
  projectsWithOpenWork(ex: Executor): Promise<string[]>;
  hasOpenWork(ex: Executor): Promise<boolean>;
  /**
   * 唯一的改状态入口（规格 Q-13 核对现状再写）：`UPDATE … WHERE id = $1 AND status = $2 RETURNING *`。
   * 回 undefined 就是对不上现状（输了竞争，或者这几毫秒里被人改了）：调用方重读一次再定——
   * HTTP 的动作回 409，派发器跳过这一拍。表外迁移在用例层先挡（transitions.ts），这里只管核对。
   */
  transition(
    ex: Executor,
    id: string,
    from: string,
    patch: TaskPatch,
  ): Promise<TaskRow | undefined>;
}

export function createQueueRepo(): QueueRepo {
  // 「按入队先后」和 order.ts 的比较函数同一档：入队时刻，其次库记的入队次序（同一毫秒里的先后，2026-12-03 T-0044），
  // 最后编号兜底。SQL 取行的次序和纯函数排的次序一致：派发器按这个次序逐条收尾（设计 05「一拍里步骤的次序」）。
  const byAge = [
    asc(queueTasks.createdAt),
    asc(queueTasks.enqueueSeq),
    asc(queueTasks.id),
  ] as const;
  return {
    async insert(ex, row) {
      const rows = await ex.insert(queueTasks).values(row).returning();
      const inserted = rows[0];
      if (!inserted) throw new Error("任务写进去了却读不回来");
      return inserted;
    },
    async findById(ex, id) {
      const rows = await ex.select().from(queueTasks).where(eq(queueTasks.id, id));
      return rows[0];
    },
    async findOpenByDedupeKey(ex, projectId, dedupeKey) {
      const rows = await ex
        .select()
        .from(queueTasks)
        .where(
          and(
            eq(queueTasks.projectId, projectId),
            eq(queueTasks.dedupeKey, dedupeKey),
            inArray(queueTasks.status, [...OPEN_STATUSES]),
          ),
        )
        .orderBy(...byAge);
      return rows[0];
    },
    async listOpenOfProject(ex, projectId) {
      return ex
        .select()
        .from(queueTasks)
        .where(
          and(eq(queueTasks.projectId, projectId), inArray(queueTasks.status, [...OPEN_STATUSES])),
        )
        .orderBy(...byAge);
    },
    async countOpenOfProject(ex, projectId) {
      const rows = await ex
        .select({ count: sql<number>`count(*)::int` })
        .from(queueTasks)
        .where(
          and(eq(queueTasks.projectId, projectId), inArray(queueTasks.status, [...OPEN_STATUSES])),
        );
      return rows[0]?.count ?? 0;
    },
    async listClosedOfProject(ex, projectId, limit) {
      // 已收场 = 状态不在途的三种里；收场一律写 finishedAt，按它新的在前。
      return ex
        .select()
        .from(queueTasks)
        .where(
          and(
            eq(queueTasks.projectId, projectId),
            notInArray(queueTasks.status, [...OPEN_STATUSES]),
          ),
        )
        .orderBy(desc(queueTasks.finishedAt), desc(queueTasks.id))
        .limit(limit);
    },
    async listForTick(ex, projectId) {
      return ex
        .select()
        .from(queueTasks)
        .where(and(eq(queueTasks.projectId, projectId), openWorkCondition()))
        .orderBy(...byAge);
    },
    async listInStatus(ex, statuses) {
      if (statuses.length === 0) return [];
      return ex
        .select()
        .from(queueTasks)
        .where(inArray(queueTasks.status, statuses))
        .orderBy(...byAge);
    },
    async projectsWithOpenWork(ex) {
      const rows = await ex
        .selectDistinct({ projectId: queueTasks.projectId })
        .from(queueTasks)
        .where(openWorkCondition())
        .orderBy(asc(queueTasks.projectId));
      return rows.map((row) => row.projectId);
    },
    async hasOpenWork(ex) {
      // exists 不扫行，空队列也是一条便宜的读数（规格 Q-46：一拍只读库，空队列一条）。
      const result = await ex.execute(
        sql`select exists (select 1 from ${queueTasks} where ${openWorkCondition()}) as has`,
      );
      const has = (result.rows as Array<{ has: unknown }>)[0]?.has;
      return has === true || has === "t" || has === 1;
    },
    async transition(ex, id, from, patch) {
      const rows = await ex
        .update(queueTasks)
        .set(patch)
        .where(and(eq(queueTasks.id, id), eq(queueTasks.status, from)))
        .returning();
      return rows[0];
    },
  };
}
