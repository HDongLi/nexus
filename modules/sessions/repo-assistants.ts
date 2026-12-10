import type { Executor, Tx } from "@nexus/db";
import { and, asc, eq, isNull, sql, type SQL } from "drizzle-orm";
import type { McpServerConfig } from "./assistant-rules.ts";
import { assistants, sessions } from "./schema.ts";

/**
 * 助手表的 SQL（迁移 0015；设计 04b「表」，2026-12-02 T-0067；2026-12-10 T-0113 迁移 0030 增 skills 与 mcp_servers）。
 * 另起一个文件只因为铁律 8 的行数上限：
 * repo.ts 已经贴着 400 行；架构闸认 repo-*.ts（模块卡「规格没写到」里有记）。接口上仍是一个 SessionsRepo
 * （repo.ts 的接口继承这一份），测试里从真仓储展开的假仓储不用改。
 *
 * 「真变了才写」照服务器模块的做法：比较并交换——UPDATE … WHERE (列 IS DISTINCT FROM 新值 OR …) RETURNING，
 * 回 0 行就是没变，调用方不更新更新时间、不发事件。
 */

export type AssistantRecord = Omit<typeof assistants.$inferSelect, "skills" | "mcpServers"> & {
  skills?: unknown;
  mcpServers?: unknown;
};
export type NewAssistant = typeof assistants.$inferInsert;

/** 改助手时要写的几列（规范化之后的整体；没带的键用例先并进现有值再交下来）。 */
export interface AssistantPatch {
  name: string;
  adapter: string;
  command: readonly string[];
  env: Readonly<Record<string, string>>;
  envNames: readonly string[];
  model: string;
  effort: string;
  resume: boolean;
  skills: readonly string[];
  mcpServers: readonly McpServerConfig[];
}

export interface AssistantRepo {
  /** 插一条。撞上主键（编号被占用）按唯一约束的错失败（调用方认它，409 sessions_assistant_taken）。 */
  insert(tx: Tx, row: NewAssistant): Promise<AssistantRecord>;
  findById(ex: Executor, id: string): Promise<AssistantRecord | undefined>;
  /** 全部助手，按创建时间升序、同刻按编号（管理员的清单次序；也是「默认助手」之外清单独有的次序）。 */
  listAll(ex: Executor): Promise<AssistantRecord[]>;
  /** 行数（种子那一步只问「表空不空」）。 */
  count(ex: Executor): Promise<number>;
  /**
   * 七样可改的里至少一列和新值不同才写（连更新时间一起），回 true；回 false 是没变，或者这几毫秒里被别人
   * 改成了和新值一样（调用方重读一行回给调用方，不发事件）。
   */
  update(tx: Tx, id: string, patch: AssistantPatch, at: Date): Promise<boolean>;
  /** 把某一条设成默认（事务里先清后立：clearDefault + setDefault）。 */
  clearDefault(tx: Tx, exceptId: string | undefined): Promise<void>;
  /** 把某一条的默认标志写成 value（先 clearDefault 再 setDefault(tx, id, true) 是「设为默认」；写 false 是取消）。 */
  setDefault(tx: Tx, id: string, value: boolean, at: Date): Promise<void>;
  /** 删。回 false 是本来就不在。 */
  delete(tx: Tx, id: string): Promise<boolean>;
  /** 测试现场「先清后灌」用：清空助手表（产品代码不调它）。 */
  deleteAll(ex: Executor): Promise<void>;
  /** 还有没收起的会话在用这个助手吗（sessions.assistant 等于它、且 archived_at 为空）。 */
  inUseBySession(ex: Executor, id: string): Promise<boolean>;
}

/** 可改列里至少一列和新值不同（IS DISTINCT FROM 照写，省得将来加可空列时漏）。 */
const changed = (patch: AssistantPatch): SQL =>
  sql`(${assistants.name} is distinct from ${patch.name}
    or ${assistants.adapter} is distinct from ${patch.adapter}
    or ${assistants.command} is distinct from ${JSON.stringify(patch.command)}::jsonb
    or ${assistants.env} is distinct from ${JSON.stringify(patch.env)}::jsonb
    or ${assistants.envNames} is distinct from ${JSON.stringify(patch.envNames)}::jsonb
    or ${assistants.model} is distinct from ${patch.model}
    or ${assistants.effort} is distinct from ${patch.effort}
    or ${assistants.resume} is distinct from ${patch.resume}
    or ${assistants.skills} is distinct from ${JSON.stringify(patch.skills)}::jsonb
    or ${assistants.mcpServers} is distinct from ${JSON.stringify(patch.mcpServers)}::jsonb)`;

export function createAssistantRepo(): AssistantRepo {
  return {
    async insert(tx, row) {
      const rows = await tx.insert(assistants).values(row).returning();
      const inserted = rows[0];
      if (!inserted) throw new Error("助手写进去了却读不回来");
      return inserted;
    },
    async findById(ex, id) {
      const rows = await ex.select().from(assistants).where(eq(assistants.id, id));
      return rows[0];
    },
    async listAll(ex) {
      return ex.select().from(assistants).orderBy(asc(assistants.createdAt), asc(assistants.id));
    },
    async count(ex) {
      const rows = await ex.select({ count: sql<number>`count(*)::int` }).from(assistants);
      return rows[0]?.count ?? 0;
    },
    async update(tx, id, patch, at) {
      const rows = await tx
        .update(assistants)
        .set({ ...patch, updatedAt: at })
        .where(and(eq(assistants.id, id), changed(patch)))
        // 无参的 returning：带列选择的 returning 是重载，在两种事务类型的并集上解析不出来（仓里的仓储都这么写）。
        .returning();
      return rows.length > 0;
    },
    async clearDefault(tx, exceptId) {
      const condition =
        exceptId === undefined
          ? sql`${assistants.isDefault} = true`
          : and(sql`${assistants.isDefault} = true`, sql`${assistants.id} <> ${exceptId}`);
      await tx.update(assistants).set({ isDefault: false }).where(condition);
    },
    async setDefault(tx, id, value, at) {
      await tx
        .update(assistants)
        .set({ isDefault: value, updatedAt: at })
        .where(eq(assistants.id, id));
    },
    async delete(tx, id) {
      const rows = await tx.delete(assistants).where(eq(assistants.id, id)).returning();
      return rows.length > 0;
    },
    async deleteAll(ex) {
      await ex.delete(assistants);
    },
    async inUseBySession(ex, id) {
      const rows = await ex
        .select({ id: sessions.id })
        .from(sessions)
        .where(and(eq(sessions.assistant, id), isNull(sessions.archivedAt)))
        .limit(1);
      return rows.length > 0;
    },
  };
}
