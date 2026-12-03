import type { Executor, Tx } from "@nexus/db";
import { and, desc, eq, lte, ne } from "drizzle-orm";
import {
  projectDocsUploads,
  type NewUploadRow,
  type UploadRow,
  type UploadStatus,
} from "./schema.ts";

/**
 * 上传记录的 SQL（本模块唯一写 SQL 的地方，铁律 4；设计 10「表」的仓储，2026-12-03 T-0091）。
 * 方法收一个执行者：连接池，或调用方打开的事务。每次改状态都是**一条带条件的 UPDATE … WHERE id = $1 AND status = 'uploading'**
 * （核对现状再写，Q-13 的同一条）：回 undefined 是「别人刚改了」，调用方照「这条上传已经结束」回 404（设计 10 裁决 2）。
 * 做成接口是为了能单独换成假的来测用例（写入之后故意抛错，验事件跟着回滚，规格 PD-45）。
 */

export type SettledStatus = Exclude<UploadStatus, "uploading">;

export interface ProjectDocsRepo {
  insert(tx: Tx, row: NewUploadRow): Promise<UploadRow>;
  findById(ex: Executor, id: string): Promise<UploadRow | undefined>;
  /** 这个路径最新的一条记录，按 seq 倒序取一条（规格 PD-14）。 */
  latestOnPath(ex: Executor, projectId: string, path: string): Promise<UploadRow | undefined>;
  /** 同一路径上还在上传中的记录全部置已取消（规格 PD-13、PD-15）。回改到几行。 */
  cancelUploadingOnPath(
    tx: Tx,
    projectId: string,
    path: string,
    reason: string,
    at: Date,
  ): Promise<number>;
  /** 追加一片成功：记活动时刻、已收字节。只在还上传中时写；回 false 是别的请求刚结束了它。 */
  touch(ex: Executor, id: string, receivedBytes: number, at: Date): Promise<boolean>;
  /**
   * 续传（规格 PD-14）：原是失败的改回上传中、清原因、收场时刻清掉；原是上传中的只记活动时刻。申报长度不动。
   * 只认这两种状态，别的不动（回 undefined）。
   */
  reopen(ex: Executor, id: string, at: Date): Promise<UploadRow | undefined>;
  /** 收场：改状态、原因、收场时刻；给了已收字节一并记。只在还上传中时写。 */
  settle(
    ex: Executor,
    id: string,
    patch: { status: SettledStatus; reason: string; receivedBytes?: number | undefined },
    at: Date,
  ): Promise<UploadRow | undefined>;
  /** 清扫（规格 PD-39）：上传中、活动时刻不晚于 before 的置失败。回改到几行。 */
  failIdle(ex: Executor, before: Date, reason: string, at: Date): Promise<number>;
  /** 清扫（规格 PD-40）：收场时刻不晚于 before 的已收场记录删行。回删了几行。 */
  deleteSettledBefore(ex: Executor, before: Date): Promise<number>;
}

export function createProjectDocsRepo(): ProjectDocsRepo {
  return {
    async insert(tx, row) {
      const rows = await tx.insert(projectDocsUploads).values(row).returning();
      const inserted = rows[0];
      if (!inserted) throw new Error("上传记录写进去了却读不回来");
      return inserted;
    },
    async findById(ex, id) {
      const rows = await ex.select().from(projectDocsUploads).where(eq(projectDocsUploads.id, id));
      return rows[0];
    },
    async latestOnPath(ex, projectId, path) {
      const rows = await ex
        .select()
        .from(projectDocsUploads)
        .where(and(eq(projectDocsUploads.projectId, projectId), eq(projectDocsUploads.path, path)))
        .orderBy(desc(projectDocsUploads.seq))
        .limit(1);
      return rows[0];
    },
    async cancelUploadingOnPath(tx, projectId, path, reason, at) {
      const rows = await tx
        .update(projectDocsUploads)
        .set({ status: "canceled", reason, finishedAt: at })
        .where(
          and(
            eq(projectDocsUploads.projectId, projectId),
            eq(projectDocsUploads.path, path),
            eq(projectDocsUploads.status, "uploading"),
          ),
        )
        .returning();
      return rows.length;
    },
    async touch(ex, id, receivedBytes, at) {
      const rows = await ex
        .update(projectDocsUploads)
        .set({ lastActiveAt: at, receivedBytes })
        .where(and(eq(projectDocsUploads.id, id), eq(projectDocsUploads.status, "uploading")))
        .returning();
      return rows.length === 1;
    },
    async reopen(ex, id, at) {
      // 先按「还在上传中」记活动时刻；没改到才是失败的记录，再整条改回去。两句各带状态条件，不会把已完成的改活。
      const touched = await ex
        .update(projectDocsUploads)
        .set({ lastActiveAt: at })
        .where(and(eq(projectDocsUploads.id, id), eq(projectDocsUploads.status, "uploading")))
        .returning();
      if (touched[0] !== undefined) return touched[0];
      const rows = await ex
        .update(projectDocsUploads)
        .set({ status: "uploading", reason: "", finishedAt: null, lastActiveAt: at })
        .where(and(eq(projectDocsUploads.id, id), eq(projectDocsUploads.status, "failed")))
        .returning();
      return rows[0];
    },
    async settle(ex, id, patch, at) {
      const rows = await ex
        .update(projectDocsUploads)
        .set({
          status: patch.status,
          reason: patch.reason,
          finishedAt: at,
          ...(patch.receivedBytes === undefined ? {} : { receivedBytes: patch.receivedBytes }),
        })
        .where(and(eq(projectDocsUploads.id, id), eq(projectDocsUploads.status, "uploading")))
        .returning();
      return rows[0];
    },
    async failIdle(ex, before, reason, at) {
      const rows = await ex
        .update(projectDocsUploads)
        .set({ status: "failed", reason, finishedAt: at })
        .where(
          and(
            eq(projectDocsUploads.status, "uploading"),
            lte(projectDocsUploads.lastActiveAt, before),
          ),
        )
        .returning();
      return rows.length;
    },
    async deleteSettledBefore(ex, before) {
      const rows = await ex
        .delete(projectDocsUploads)
        .where(
          and(
            ne(projectDocsUploads.status, "uploading"),
            lte(projectDocsUploads.finishedAt, before),
          ),
        )
        .returning();
      return rows.length;
    },
  };
}
