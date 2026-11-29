import { randomUUID } from "node:crypto";
import {
  SERVER_CREATED,
  SERVER_DELETED,
  SERVER_UPDATED,
  type ServerUpdatedChanges,
} from "./events.ts";
import type { Reachability, ServerRecord } from "./repo.ts";
import {
  avatarAccepted,
  baseUrlOf,
  nameAccepted,
  normalizeAvatar,
  normalizeName,
  noteAccepted,
  type Limits,
} from "./rules.ts";
import {
  isForeignKeyViolation,
  isUniqueViolation,
  type Caller,
  type CreateServerInput,
  type CreateServerResult,
  type Invalid,
  type RemoveServerResult,
  type ServerView,
  type ServersContext,
  type UpdateServerInput,
  type UpdateServerResult,
} from "./shared.ts";

/**
 * 登记、改、删、清单、读单条（规格 RL-10、RL-11、RL-15、RL-17 到 RL-19；设计 06a「用例」）。
 * 业务规则只住在这里和 settings.ts、visibility.ts、reachability.ts；依赖全部由创建函数显式传进来。
 * 没有整表回写：每台是行级写入，重名由库的唯一约束保证，撞上就翻译成 409（规格 RL-18）。
 */

interface Profile {
  name: string;
  baseUrl: string;
  avatar: string;
  note: string;
}

/** 记录怎么回给调用方：恰好十个键，时间转成带时区的 ISO 8601，没有的是空串。里面没有档案和应用根目录（规格 RL-06）。 */
export function toServer(record: ServerRecord): ServerView {
  const isoOrEmpty = (value: Date | null): string => (value === null ? "" : value.toISOString());
  return {
    id: record.id,
    name: record.name,
    baseUrl: record.baseUrl,
    avatar: record.avatar,
    note: record.note,
    // 库上的检查约束只许那三个值。
    reachability: record.reachability as Reachability,
    reachabilityCheckedAt: isoOrEmpty(record.reachabilityCheckedAt),
    lastReachableAt: isoOrEmpty(record.lastReachableAt),
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

/** 真变了的键，每个带 from 和 to；一个都没变回 undefined（规格事件表、RL-17）。 */
function changesOf(record: ServerRecord, next: Profile): ServerUpdatedChanges | undefined {
  const changes: ServerUpdatedChanges = {};
  if (record.name !== next.name) changes.name = { from: record.name, to: next.name };
  if (record.baseUrl !== next.baseUrl) changes.baseUrl = { from: record.baseUrl, to: next.baseUrl };
  if (record.avatar !== next.avatar) changes.avatar = { from: record.avatar, to: next.avatar };
  if (record.note !== next.note) changes.note = { from: record.note, to: next.note };
  return Object.keys(changes).length === 0 ? undefined : changes;
}

/**
 * 四样按规则收下、存成规范形式。路由那一层已经按缺省的上限把过关；这里按构造参数 tuning 里的上限再判一遍
 * （测试拨表用），所以只有上限被调低时才会走到 invalid。
 */
function profileOf(
  limits: Limits,
  input: UpdateServerInput,
  current: Profile | undefined,
): Profile | Invalid {
  const rawName = input.name ?? current?.name;
  if (rawName === undefined || !nameAccepted(rawName, limits))
    return { kind: "invalid", field: "name" };
  const baseUrl = baseUrlOf(input.baseUrl ?? current?.baseUrl ?? "");
  if (baseUrl === undefined) return { kind: "invalid", field: "baseUrl" };
  const rawAvatar = input.avatar ?? current?.avatar ?? "";
  if (!avatarAccepted(rawAvatar, limits)) return { kind: "invalid", field: "avatar" };
  const rawNote = input.note ?? current?.note ?? "";
  if (!noteAccepted(rawNote, limits)) return { kind: "invalid", field: "note" };
  return {
    name: normalizeName(rawName),
    baseUrl,
    avatar: normalizeAvatar(rawAvatar),
    note: rawNote,
  };
}

/** 登记：校验过的值直接插，落行和事件一个事务。登记不连那台机器（规格 RL-10）。 */
export async function create(
  ctx: ServersContext,
  caller: Caller,
  input: CreateServerInput,
  traceId: string | undefined,
): Promise<CreateServerResult> {
  const { db, repo, tuning } = ctx.deps;
  const profile = profileOf(tuning.limits, input, undefined);
  if ("kind" in profile) return profile;
  const id = randomUUID();
  const at = ctx.now();
  try {
    const server = await db.transaction(async (tx) => {
      const inserted = await repo.insert(tx, { id, ...profile, createdAt: at, updatedAt: at });
      await ctx.emit(
        tx,
        SERVER_CREATED,
        id,
        { serverId: id, name: profile.name, actorId: caller.id },
        traceId,
      );
      return inserted;
    });
    return { kind: "ok", server };
  } catch (err) {
    // 应用层不先查后写：撞上不分大小写的唯一索引，就是另一个请求用只差大小写的名字先建成了（规格 RL-11、RL-18）。
    if (isUniqueViolation(err)) return { kind: "name_taken" };
    throw err;
  }
}

/** 改：没带的键保持原值；一样都没变回 ok、什么都不写；变了就比较并交换、挪更新时间、发事件，一个事务。 */
export async function update(
  ctx: ServersContext,
  caller: Caller,
  id: string,
  input: UpdateServerInput,
  traceId: string | undefined,
): Promise<UpdateServerResult> {
  const { db, repo, tuning } = ctx.deps;
  try {
    return await db.transaction(async (tx) => {
      // 写用例的行读取在事务里：事件的 changes.from 以这里读到的那次为准。
      const record = await repo.findById(tx, id);
      if (record === undefined) return { kind: "not_found" } as const;
      const profile = profileOf(tuning.limits, input, record);
      if ("kind" in profile) return profile;
      const changes = changesOf(record, profile);
      // 没变就不动：不更新更新时间，不发事件（规格 RL-17）。
      if (changes === undefined) return { kind: "ok", server: record };
      const at = ctx.now();
      const changed = await repo.updateProfile(tx, id, profile, at);
      // 比较并交换没写上：这几毫秒里被别人改成了和新值一样。重读一行回给调用方，不发事件。
      if (!changed) {
        const fresh = await repo.findById(tx, id);
        return fresh === undefined
          ? ({ kind: "not_found" } as const)
          : { kind: "ok", server: fresh };
      }
      await ctx.emit(
        tx,
        SERVER_UPDATED,
        id,
        { serverId: id, actorId: caller.id, changes },
        traceId,
      );
      return { kind: "ok", server: { ...record, ...profile, updatedAt: at } };
    });
  } catch (err) {
    // 改名撞上另一台的名字（不分大小写）；同一台把自己从 prod-a 改成 Prod-A 不撞自己。
    if (isUniqueViolation(err)) return { kind: "name_taken" };
    throw err;
  }
}

/** 删：直接删，认领关系和设置随约束没，不发 visibility.changed（规格 RL-19、RL-63）。 */
export async function remove(
  ctx: ServersContext,
  caller: Caller,
  id: string,
  traceId: string | undefined,
  resync: () => Promise<void>,
): Promise<RemoveServerResult> {
  const { db, repo } = ctx.deps;
  let result: RemoveServerResult;
  try {
    result = await db.transaction(async (tx) => {
      const record = await repo.findById(tx, id);
      if (record === undefined) return { kind: "not_found" } as const;
      await repo.delete(tx, id);
      await ctx.emit(
        tx,
        SERVER_DELETED,
        id,
        { serverId: id, name: record.name, actorId: caller.id },
        traceId,
      );
      return { kind: "ok" } as const;
    });
  } catch (err) {
    // 第二波的 bindings 建起来之后，库会因引用约束拒绝：只翻译成这个码，不回头问发布模块（0006 决定 4）。
    if (isForeignKeyViolation(err)) return { kind: "has_bindings" };
    throw err;
  }
  // 删完叫验活重估（设计 06a「验活」的四个调用点之一）。
  if (result.kind === "ok") await resync();
  return result;
}

/** 清单按名字升序；只读库。可见性交出范围，仓储照它在库里过滤（规格 RL-15）。 */
export async function list(ctx: ServersContext, caller: Caller): Promise<ServerRecord[]> {
  return ctx.deps.repo.listVisible(ctx.deps.db, ctx.deps.canSee(caller));
}

/** 读单条：看不见和不存在都回 undefined，处理函数回同一句 404（规格 RL-05）。 */
export async function get(
  ctx: ServersContext,
  caller: Caller,
  id: string,
): Promise<ServerRecord | undefined> {
  return ctx.deps.repo.visibleById(ctx.deps.db, id, ctx.deps.canSee(caller));
}
