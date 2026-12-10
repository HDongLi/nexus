import type { Executor } from "@nexus/db";
import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { sandboxes, sessions } from "./schema.ts";

/**
 * 沙盒面的 SQL（迁移 0005、0006；规格 A-44…A-48、A-56…A-59）。
 *
 * 自 repo.ts 原样挪出（2026-11-29，第 5 片加盖）：repo.ts 394 行贴着铁律 8 的上限，队列的两条只读查询
 * 要往里加三个读，加不进去。设计 04 的本意就是单独一个文件，当时架构闸只认 repo.ts/schema.ts 的字面才并回去；
 * 现在闸的字面放宽到 repo-*.ts（设计 05「编排者裁决」第 6 条）。接口上仍是一个 SessionsRepo——
 * repo.ts 的接口继承本文件的 SandboxRepo，调用方、测试里的假仓储（都从真仓储展开）都不用改。
 */

export type SandboxRow = Omit<typeof sandboxes.$inferSelect, "sourceSessionId"> & {
  sourceSessionId?: string | null | undefined;
};
export type NewSandbox = typeof sandboxes.$inferInsert;

/** 沙盒的记账字段（ahead、behind、dirty、state 不在库：清单按 A-48 现算）。 */
export interface SandboxPatch {
  mergeCommit?: string | null;
  mergedAt?: Date | null;
  discardedAt?: Date | null;
  lastConflictAt?: Date | null;
  /** 合入的人（2026-11-29 第 5 片加盖，迁移 0006）：人合的是本人，平台合的是 null。 */
  mergedById?: string | null;
}

// 沙盒面的九个读写的约定：insertSandbox 撞「在役不重名」按唯一约束的错失败（调用方认它，A-46）；
// findActiveByTask 分幂等回 200 与已合入占名 409（A-46）；清单回没废弃的（A-47）；
// countRunningSandboxes 数在役 = 没合入没废弃（A-45）；updateSandbox 改记账字段；清残按工程枚举（A-59）；
// countActive 总览与配额同口径，冲突数是库内近似（撞过冲突未收场，设计 04 裁决 5）；
// countSessionsInStatuses 按状态数一个工程的会话、不分种类（2026-12-02 删除工程前的一句只读查询，设计 08）。
export interface SandboxRepo {
  insertSandbox(ex: Executor, row: NewSandbox): Promise<SandboxRow>;
  findSandboxById(ex: Executor, id: string): Promise<SandboxRow | undefined>;
  findActiveByTask(ex: Executor, projectId: string, task: string): Promise<SandboxRow | undefined>;
  listActiveOfProject(ex: Executor, projectId: string): Promise<SandboxRow[]>;
  countRunningSandboxes(ex: Executor, projectId: string): Promise<number>;
  updateSandbox(ex: Executor, id: string, patch: SandboxPatch): Promise<void>;
  listProjectsWithSandboxes(ex: Executor): Promise<string[]>;
  countActiveSandboxes(ex: Executor, projectId: string): Promise<number>;
  countSandboxesWithConflictMark(ex: Executor, projectId: string): Promise<number>;
  /**
   * 一个工程里状态在这几样里的会话有几个，主会话、聊天位、沙盒会话都算，收起的也算
   * （删除工程前问「有没有没结束的会话」，工程规格 P-40 的 b）。只读库；可见性由问的人判。
   */
  countSessionsInStatuses(ex: Executor, projectId: string, statuses: string[]): Promise<number>;
}

export function createSandboxRepo(): SandboxRepo {
  const repo: SandboxRepo = {
    async insertSandbox(ex, row) {
      const rows = await ex.insert(sandboxes).values(row).returning();
      const inserted = rows[0];
      if (!inserted) throw new Error("沙盒写进去了却读不回来");
      return inserted;
    },
    async findSandboxById(ex, id) {
      const rows = await ex.select().from(sandboxes).where(eq(sandboxes.id, id));
      return rows[0];
    },
    async findActiveByTask(ex, projectId, task) {
      const rows = await ex
        .select()
        .from(sandboxes)
        .where(
          and(
            eq(sandboxes.projectId, projectId),
            eq(sandboxes.task, task),
            isNull(sandboxes.discardedAt),
          ),
        );
      return rows[0];
    },
    async listActiveOfProject(ex, projectId) {
      return ex
        .select()
        .from(sandboxes)
        .where(and(eq(sandboxes.projectId, projectId), isNull(sandboxes.discardedAt)))
        .orderBy(asc(sandboxes.createdAt), asc(sandboxes.id));
    },
    async countRunningSandboxes(ex, projectId) {
      const rows = await ex
        .select({ count: sql<number>`count(*)::int` })
        .from(sandboxes)
        .where(
          and(
            eq(sandboxes.projectId, projectId),
            isNull(sandboxes.discardedAt),
            isNull(sandboxes.mergedAt),
          ),
        );
      return rows[0]?.count ?? 0;
    },
    async updateSandbox(ex, id, patch) {
      if (Object.keys(patch).length === 0) return;
      await ex.update(sandboxes).set(patch).where(eq(sandboxes.id, id));
    },
    async listProjectsWithSandboxes(ex) {
      const rows = await ex
        .selectDistinct({ projectId: sandboxes.projectId })
        .from(sandboxes)
        .orderBy(asc(sandboxes.projectId));
      return rows.map((row) => row.projectId);
    },
    // 在役（A-45 配额、A-08 总览同一口径）：一个实现两个名字。
    countActiveSandboxes(ex, projectId) {
      return this.countRunningSandboxes(ex, projectId);
    },
    async countSandboxesWithConflictMark(ex, projectId) {
      const rows = await ex
        .select({ count: sql<number>`count(*)::int` })
        .from(sandboxes)
        .where(
          and(
            eq(sandboxes.projectId, projectId),
            isNotNull(sandboxes.lastConflictAt),
            isNull(sandboxes.discardedAt),
            isNull(sandboxes.mergedAt),
          ),
        );
      return rows[0]?.count ?? 0;
    },
    async countSessionsInStatuses(ex, projectId, statuses) {
      // 住在沙盒面这个文件只因为 repo.ts 贴着行数上限（设计 08「文件怎么分」）；查的是会话表。
      const rows = await ex
        .select({ count: sql<number>`count(*)::int` })
        .from(sessions)
        .where(and(eq(sessions.projectId, projectId), inArray(sessions.status, statuses)));
      return rows[0]?.count ?? 0;
    },
  };
  return repo;
}
