import { VISIBILITY_CHANGED } from "./events.ts";
import type { ServersContext, GroupServersResult } from "./shared.ts";

/**
 * 一个用户组看得见的服务器（规格 RL-16；设计 06a「契约」）。同工程模块的 group-visibility.ts：
 * 关系表是这个模块的，组本身不是：动之前先问身份模块「组在不在」（构造参数里的公开查询），不在回 404。
 * 写动作和事件在同一个事务里（规格 RL-62）。
 */

/** 读一个组看得见的服务器。组不在也回 404。 */
export async function listGroupServers(
  ctx: ServersContext,
  groupId: string,
): Promise<GroupServersResult> {
  const { deps } = ctx;
  if (!(await deps.groupExists(groupId))) return { kind: "not_found" };
  return { kind: "ok", serverIds: await deps.repo.serverIdsForGroup(deps.db, groupId) };
}

/**
 * 整体替换一个组看得见的服务器。先问「组在不在」，再查服务器编号都存在（不存在的整份请求都不生效），
 * 然后删再插；和原来一样（不看顺序）回 200 不写不发。
 */
export async function setGroupServers(
  ctx: ServersContext,
  actorId: string,
  groupId: string,
  serverIds: string[],
  traceId: string | undefined,
): Promise<GroupServersResult> {
  const { deps } = ctx;
  if (!(await deps.groupExists(groupId))) return { kind: "not_found" };
  const existing = new Set(await deps.repo.existingIds(deps.db, serverIds));
  if (serverIds.some((id) => !existing.has(id))) return { kind: "unknown_server" };

  const before = await deps.repo.serverIdsForGroup(deps.db, groupId);
  if (sameSet(before, serverIds)) return { kind: "no_change", serverIds: before };

  const updated = await deps.db.transaction(async (tx) => {
    await deps.repo.replaceServersForGroup(tx, groupId, serverIds);
    await ctx.emit(
      tx,
      VISIBILITY_CHANGED,
      groupId,
      {
        groupId,
        actorId,
        changes: { serverIds: { from: before, to: [...serverIds] } },
      },
      traceId,
    );
    return serverIds;
  });
  return { kind: "ok", serverIds: updated };
}

/** 两个集合一样（不看顺序，规格 RL-16）。 */
function sameSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  const sortedLeft = [...left].sort();
  const sortedRight = [...right].sort();
  return sortedLeft.every((id, index) => id === sortedRight[index]);
}
