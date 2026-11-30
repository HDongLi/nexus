import type { Executor, Tx } from "@nexus/db";
import { and, asc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { Connection } from "./executor.ts";
import { groupServers, serverSettings, servers } from "./schema.ts";
import type { Reachability } from "./schemas.ts";

/**
 * 本模块唯一写 SQL 的地方（铁律 4）。做成接口是为了能单独换成假的来测用例，也能在写入之后故意抛错，
 * 来验「事件跟着回滚」（规格 RL-62）。每个方法都收一个执行者：连接池，或调用方打开的事务。
 *
 * 「真变了才写」靠比较并交换（设计 06a「表」）：改档案、记验活都是 `UPDATE … WHERE … IS DISTINCT FROM … RETURNING id`，
 * 回 0 行就是没变——调用方不更新更新时间、不发事件（规格 RL-17、RL-63）。
 */

export type ServerRecord = typeof servers.$inferSelect;
export type NewServer = typeof servers.$inferInsert;
export type SettingsRecord = typeof serverSettings.$inferSelect;

// 验活的三态只有一处定义（契约的式子，schemas.ts）；这里转出口给用例文件。
export type { Reachability } from "./schemas.ts";

/**
 * 可见性的「范围」（规格 RL-15；设计 06a「看不看得见」）：仓储照它在库里过滤。
 * 管理员是全部；否则「这台没被任何组认领」，或者「我所在的某个组认领了它」。
 * 形状住在这里（SQL 要下推到仓储，形状跟着仓储走）；缺省的判定在 shared.ts，从这里转出口。
 */
export type VisibilityScope = { kind: "all" } | { kind: "claimed"; groupIds: string[] };

/** 一台配了档案的服务器，验活一轮要探的目标。 */
export interface ProbeTarget {
  id: string;
  connUser: string;
  connHost: string;
  connPort: number;
}

export interface ServersRepo {
  insert(ex: Executor, row: NewServer): Promise<ServerRecord>;
  findById(ex: Executor, id: string): Promise<ServerRecord | undefined>;
  /** 照可见性范围过滤的清单，按名字升序（不分大小写），次序稳定。 */
  listVisible(ex: Executor, scope: VisibilityScope): Promise<ServerRecord[]>;
  /** 一条记录，且调用者的范围看得见它；看不见或不存在都回 undefined（规格 RL-05、RL-15）。 */
  visibleById(ex: Executor, id: string, scope: VisibilityScope): Promise<ServerRecord | undefined>;
  /**
   * 改名字、入口地址、头像字、备注：四列里至少一列和新值不同才写（连更新时间一起），回 true；
   * 回 false 是没变，或者这几毫秒里被别人改成了和新值一样。
   */
  updateProfile(
    tx: Tx,
    id: string,
    profile: { name: string; baseUrl: string; avatar: string; note: string },
    at: Date,
  ): Promise<boolean>;
  /** 直接删。设置和认领关系随约束删掉；第二波的绑定建起来之后，库会因引用约束拒绝（抛错）。回 false 是本来就不在。 */
  delete(tx: Tx, id: string): Promise<boolean>;
  /** 设置真的变了：顺手把这台的更新时间挪到 at（设计 06a「用例」）。 */
  touch(tx: Tx, id: string, at: Date): Promise<void>;
  settingsOf(ex: Executor, id: string): Promise<SettingsRecord | undefined>;
  /** 插或更新那一行（整体替换）。 */
  saveSettings(
    tx: Tx,
    id: string,
    settings: {
      connUser: string | null;
      connHost: string | null;
      connPort: number | null;
      appRoot: string;
    },
  ): Promise<void>;
  /** 连接档案和应用根目录都清掉了：那一行删掉（没配就是没有行）。 */
  clearSettings(tx: Tx, id: string): Promise<void>;
  /** 配了档案的服务器，按编号排（一轮逐台探的次序稳定）。 */
  listWithProfile(ex: Executor): Promise<ProbeTarget[]>;
  /** 有没有配了档案的服务器：一条 EXISTS（验活重估用）。 */
  hasAnyWithProfile(ex: Executor): Promise<boolean>;
  /** 把验活复位成 unknown：档案变了（含清掉）之后旧的通断不再是这台的（设计 06a「用例」）。 */
  resetReachability(tx: Tx, id: string): Promise<void>;
  /**
   * 验活从 from 翻成 to 才写（通时另写上一次通的时刻），带上探测的时刻和更新时间；回 false 是没翻
   * （已经是 to、被人先改了，或者这台现在的档案不是探的那一份 probed——轮到它时档案刚被清掉、
   * 换成了另一台的那一次不记）。
   */
  flipReachability(
    tx: Tx,
    id: string,
    probed: Connection,
    from: Reachability,
    to: Reachability,
    at: Date,
  ): Promise<boolean>;
  /** 没翻转：只把「最近一次验活的时刻」挪到 at。回 false 是没写，原因同 flipReachability。 */
  touchReachability(
    tx: Tx,
    id: string,
    probed: Connection,
    state: Reachability,
    at: Date,
  ): Promise<boolean>;
  /** 这些编号里真实存在的服务器（规格 RL-16）。回存在的编号本身。 */
  existingIds(ex: Executor, ids: string[]): Promise<string[]>;
  /** 一个组看得见的服务器编号，按编号排。 */
  serverIdsForGroup(ex: Executor, groupId: string): Promise<string[]>;
  /** 整体替换一个组看得见的服务器：先删光再插回去（规格 RL-16）。 */
  replaceServersForGroup(tx: Tx, groupId: string, serverIds: string[]): Promise<void>;
}

/**
 * 可见性的范围拼成 SQL 里的条件（规格 RL-15）：管理员（all）不加条件；否则「没被任何组认领」，
 * 或者「我所在的某个组认领了它」。判定交出的是范围这个纯数据，SQL 只住在这里（铁律 4）。
 * 整体带一层括号：按编号读时它要和「编号等于」用 and 拼在一起，不加括号 or 会把 and 拆开，
 * 查出来的就不是要读的那一台（2026-11-30 集成测试实弹：甲读乙的组认领的服务器，回的是甲自己那台）。
 */
function scopeCondition(scope: VisibilityScope): SQL | undefined {
  if (scope.kind === "all") return undefined;
  const unclaimed = sql`not exists (select 1 from ${groupServers} where ${groupServers.serverId} = ${servers.id})`;
  // 调用者不在任何组时第二个条件不加：只留「没被认领的」。认领制见规格裁决题 7。
  if (scope.groupIds.length === 0) return unclaimed;
  const claimedByMine = sql`exists (select 1 from ${groupServers} where ${groupServers.serverId} = ${servers.id} and ${inArray(groupServers.groupId, scope.groupIds)})`;
  return sql`(${unclaimed} or ${claimedByMine})`;
}

/** 「这台现在有档案」：设置行在，且主机不是空。 */
const hasProfile = (): SQL =>
  sql`exists (select 1 from ${serverSettings} where ${serverSettings.serverId} = ${servers.id} and ${serverSettings.connHost} is not null)`;

/**
 * 「这台现在的档案就是探的那一份」（2026-11-30 审查 D-01）：设置行在，且三个连接列都等于探的时候读到的那份。
 * 探在途的至多 10 秒里管理员可以把档案整体换成另一台：只看「有档案」拦不住，旧主机的结果会记到新档案上。
 * 不给设置行加版本号、不加迁移——三个值本来就是档案的全部。
 */
const profileIs = (probed: Connection): SQL =>
  sql`exists (select 1 from ${serverSettings} where ${serverSettings.serverId} = ${servers.id} and ${serverSettings.connUser} = ${probed.user} and ${serverSettings.connHost} = ${probed.host} and ${serverSettings.connPort} = ${probed.port})`;

const byName = [sql`lower(${servers.name})`, asc(servers.id)] as const;

export function createServersRepo(): ServersRepo {
  return {
    async insert(ex, row) {
      const rows = await ex.insert(servers).values(row).returning();
      const inserted = rows[0];
      if (!inserted) throw new Error("服务器写进去了却读不回来");
      return inserted;
    },
    async findById(ex, id) {
      const rows = await ex.select().from(servers).where(eq(servers.id, id));
      return rows[0];
    },
    async listVisible(ex, scope) {
      // 按 lower(name) 排：不分大小写的唯一约束配不分大小写的排序，次序总是确定的（设计 06a「表」）。
      return ex
        .select()
        .from(servers)
        .where(scopeCondition(scope))
        .orderBy(...byName);
    },
    async visibleById(ex, id, scope) {
      const rows = await ex
        .select()
        .from(servers)
        .where(and(eq(servers.id, id), scopeCondition(scope)));
      return rows[0];
    },
    async updateProfile(tx, id, profile, at) {
      const rows = await tx
        .update(servers)
        .set({ ...profile, updatedAt: at })
        .where(
          and(
            eq(servers.id, id),
            sql`(${servers.name} is distinct from ${profile.name} or ${servers.baseUrl} is distinct from ${profile.baseUrl} or ${servers.avatar} is distinct from ${profile.avatar} or ${servers.note} is distinct from ${profile.note})`,
          ),
        )
        // 无参的 returning：带列选择的 returning 是重载，在两种事务类型的并集上解析不出来（2026-11-30 实测，仓里的仓储都这么写）。
        .returning();
      return rows.length > 0;
    },
    async delete(tx, id) {
      const rows = await tx.delete(servers).where(eq(servers.id, id)).returning();
      return rows.length > 0;
    },
    async touch(tx, id, at) {
      await tx.update(servers).set({ updatedAt: at }).where(eq(servers.id, id));
    },
    async settingsOf(ex, id) {
      const rows = await ex.select().from(serverSettings).where(eq(serverSettings.serverId, id));
      return rows[0];
    },
    async saveSettings(tx, id, settings) {
      await tx
        .insert(serverSettings)
        .values({ serverId: id, ...settings })
        .onConflictDoUpdate({ target: serverSettings.serverId, set: settings });
    },
    async clearSettings(tx, id) {
      await tx.delete(serverSettings).where(eq(serverSettings.serverId, id));
    },
    async listWithProfile(ex) {
      const rows = await ex
        .select({
          id: servers.id,
          connUser: serverSettings.connUser,
          connHost: serverSettings.connHost,
          connPort: serverSettings.connPort,
        })
        .from(servers)
        .innerJoin(serverSettings, eq(serverSettings.serverId, servers.id))
        .where(sql`${serverSettings.connHost} is not null`)
        .orderBy(asc(servers.id));
      // where 已经排除了空值；三个连接列一起写、一起空。
      return rows.map((row) => ({
        id: row.id,
        connUser: row.connUser ?? "",
        connHost: row.connHost ?? "",
        connPort: row.connPort ?? 0,
      }));
    },
    async hasAnyWithProfile(ex) {
      // exists 不扫行，空表也是一条便宜的读数。
      const result = await ex.execute(
        sql`select exists (select 1 from ${servers} where ${hasProfile()}) as has`,
      );
      const has = (result.rows as Array<{ has: unknown }>)[0]?.has;
      return has === true || has === "t" || has === 1;
    },
    async resetReachability(tx, id) {
      await tx
        .update(servers)
        .set({ reachability: "unknown", reachabilityCheckedAt: null, lastReachableAt: null })
        .where(eq(servers.id, id));
    },
    async flipReachability(tx, id, probed, from, to, at) {
      const result = await tx.execute(
        sql`update ${servers} set reachability = ${to}, reachability_checked_at = ${at}, last_reachable_at = case when ${to} = 'ok' then ${at} else last_reachable_at end, updated_at = ${at} where id = ${id} and reachability = ${from} and ${profileIs(probed)} returning id`,
      );
      return (result.rows as unknown[]).length > 0;
    },
    async touchReachability(tx, id, probed, state, at) {
      const result = await tx.execute(
        sql`update ${servers} set reachability_checked_at = ${at} where id = ${id} and reachability = ${state} and ${profileIs(probed)} returning id`,
      );
      return (result.rows as unknown[]).length > 0;
    },
    async existingIds(ex, ids) {
      if (ids.length === 0) return [];
      const rows = await ex
        .select({ id: servers.id })
        .from(servers)
        .where(inArray(servers.id, ids));
      return rows.map((row) => row.id);
    },
    async serverIdsForGroup(ex, groupId) {
      const rows = await ex
        .select({ serverId: groupServers.serverId })
        .from(groupServers)
        .where(eq(groupServers.groupId, groupId))
        .orderBy(asc(groupServers.serverId));
      return rows.map((row) => row.serverId);
    },
    async replaceServersForGroup(tx, groupId, serverIds) {
      await tx.delete(groupServers).where(eq(groupServers.groupId, groupId));
      if (serverIds.length > 0) {
        await tx.insert(groupServers).values(serverIds.map((serverId) => ({ groupId, serverId })));
      }
    },
  };
}
