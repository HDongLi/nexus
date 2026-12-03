import { isForeignKeyViolation, isUniqueViolation } from "@nexus/db";
import { randomUUID } from "node:crypto";
import { BINDING_CREATED, BINDING_DELETED, BINDING_UPDATED } from "./events.ts";
import type { BindingRow, ReleaseRow } from "./repo.ts";
import type { bindingSchema, releaseSchema } from "./schemas.ts";
import type { Caller, DeployContext } from "./shared.ts";

/**
 * 绑定的用例（规格 RL-22 到 RL-25、RL-27、RL-57；设计 06b「用例」）：建成、改开关、停用、恢复、移除、可见性。
 * 业务规则只住在这里；SQL 在 repo.ts。保证靠库：同一个工程在同一台服务器上只有一条（唯一索引），
 * 有在途发布的绑定删不掉（occupied_binding_id 的引用约束）——都不先查后写。
 */

/** 接口上的一条绑定（规格的 Binding，十六键）：时间转成带时区的 ISO 8601，没有的是空串。 */
export type BindingShape = ReturnType<typeof bindingSchema.parse>;

const isoOrEmpty = (value: Date | null): string => (value === null ? "" : value.toISOString());

export type ReleaseShape = ReturnType<typeof releaseSchema.parse>;

/**
 * 接口上的一条发布记录（规格的 Release，十五键；failureKind 是 2026-12-01 加的）。
 * 2026-12-03（T-0089）从 service.ts 搬到这里：那个文件贴着 300 行的上限，加 deployedTargetOf 那一句就超了（铁律 8）。
 */
export function toRelease(row: ReleaseRow): ReleaseShape {
  return {
    id: row.id,
    projectId: row.projectId,
    serverId: row.serverId,
    serverName: row.serverName,
    bindingId: row.bindingId ?? "",
    commit: row.commit,
    // 库上的检查约束只许那三个值。
    trigger: row.trigger as ReleaseShape["trigger"],
    status: row.status as ReleaseShape["status"],
    step: row.step as ReleaseShape["step"],
    reason: row.reason,
    switchedBack: row.switchedBack,
    // 库上的检查约束只许那五个值（空串和四种）。
    failureKind: row.failureKind as ReleaseShape["failureKind"],
    createdById: row.createdById,
    startedAt: row.startedAt.toISOString(),
    finishedAt: isoOrEmpty(row.finishedAt),
  };
}

export function toBinding(row: BindingRow): BindingShape {
  return {
    id: row.id,
    projectId: row.projectId,
    serverId: row.serverId,
    enabled: row.enabled,
    autoRelease: row.autoRelease,
    deployedCommit: row.deployedCommit,
    deployedAt: isoOrEmpty(row.deployedAt),
    ahead: row.ahead,
    // 库上的检查约束只许那七个值。
    health: row.health as BindingShape["health"],
    healthCheckedAt: isoOrEmpty(row.healthCheckedAt),
    lastHealthyAt: isoOrEmpty(row.lastHealthyAt),
    runningVersion: row.runningVersion,
    deployedVersion: row.deployedVersion,
    lastReleaseId: row.lastReleaseId ?? "",
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * 工程这一半的可见性。非管理员只问工程模块的公开判定（规格 G-32）；管理员不问——
 * 工程删了之后它的发布历史只有管理员还看得见（2026-12-02，设计 08「表与约束」、工程规格 P-46）：
 * 发布记录比工程活得久，工程没了 canSeeProject 就回看不见，而管理员本来就看得见全部工程。
 * 绑定随工程一起没，所以这条对绑定没有影响。
 */
function projectVisible(ctx: DeployContext, caller: Caller, projectId: string): Promise<boolean> {
  return caller.isAdmin ? Promise.resolve(true) : ctx.deps.canSeeProject(caller, projectId);
}

/**
 * 看不看得见一条绑定或一条发布记录：工程看得见、服务器也看得见，两样都真才是（规格 RL-05、RL-27、RL-58）。
 * serverMayBeGone（发布记录用）：服务器已经删了的，它的历史对看得见这个工程的人可见——历史要活得比服务器久
 * （规格 RL-19、RL-23）；服务器在不在只问 factsOf（出口上只读的小口），不读它的表。
 */
export async function visible(
  ctx: DeployContext,
  caller: Caller,
  row: { projectId: string; serverId: string },
  options: { serverMayBeGone?: boolean } = {},
): Promise<boolean> {
  if (!(await projectVisible(ctx, caller, row.projectId))) return false;
  if (await ctx.deps.servers.canSee(caller, row.serverId)) return true;
  return (
    options.serverMayBeGone === true && (await ctx.deps.servers.factsOf(row.serverId)) === undefined
  );
}

/** 一张清单里留下调用者看得见的行：每个不同的工程问一次、每个不同的服务器问一次（小表，内存里过滤）。 */
export async function filterVisible<T extends { projectId: string; serverId: string }>(
  ctx: DeployContext,
  caller: Caller,
  rows: readonly T[],
  options: { serverMayBeGone?: boolean } = {},
): Promise<T[]> {
  const seen = new Map<string, Promise<boolean>>();
  const ask = (key: string, question: () => Promise<boolean>): Promise<boolean> => {
    let answer = seen.get(key);
    if (answer === undefined) {
      answer = question();
      seen.set(key, answer);
    }
    return answer;
  };
  const answers = await Promise.all(
    rows.map((row) =>
      ask(`p:${row.projectId}`, () => projectVisible(ctx, caller, row.projectId)).then((project) =>
        project
          ? ask(`s:${row.serverId}`, () =>
              ctx.deps.servers
                .canSee(caller, row.serverId)
                .then(
                  (yes) =>
                    yes ||
                    (options.serverMayBeGone === true &&
                      ctx.deps.servers.factsOf(row.serverId).then((facts) => facts === undefined)),
                ),
            )
          : false,
      ),
    ),
  );
  return rows.filter((_row, index) => answers[index] === true);
}

export type CreateBindingResult =
  | { kind: "created"; binding: BindingRow }
  | { kind: "exists"; binding: BindingRow }
  | { kind: "invalid" };

/** 建成：启用的、自动发布关、没发成过、健康 not_deployed。已绑回已有的那条（200）；工程或服务器不存在由外键拒绝（400）。 */
export async function createBinding(
  ctx: DeployContext,
  caller: Caller,
  input: { projectId: string; serverId: string },
  traceId: string | undefined,
): Promise<CreateBindingResult> {
  const { db, repo } = ctx.deps;
  const id = randomUUID();
  const at = ctx.now();
  try {
    const binding = await db.transaction(async (tx) => {
      const inserted = await repo.insertBinding(tx, {
        id,
        projectId: input.projectId,
        serverId: input.serverId,
        createdAt: at,
        updatedAt: at,
      });
      await ctx.emit(
        tx,
        BINDING_CREATED,
        id,
        { bindingId: id, projectId: input.projectId, serverId: input.serverId, actorId: caller.id },
        traceId,
      );
      return inserted;
    });
    return { kind: "created", binding };
  } catch (err) {
    // 撞 (project_id, server_id) 唯一索引：这个工程已经绑在这台上了，回已有的那条、不新建（规格 RL-22）。
    if (isUniqueViolation(err)) {
      const existing = (await repo.listBindings(db, input))[0];
      if (existing !== undefined) return { kind: "exists", binding: existing };
    }
    if (isForeignKeyViolation(err)) return { kind: "invalid" };
    throw err;
  }
}

export type UpdateBindingResult = { kind: "ok"; binding: BindingRow } | { kind: "not_found" };

/** 改自动发布开关：值变了才写、发事件（带是谁改的）；没变回这一条、不发（规格 RL-25、RL-63）。 */
export async function setAutoRelease(
  ctx: DeployContext,
  caller: Caller,
  bindingId: string,
  value: boolean,
  traceId: string | undefined,
): Promise<UpdateBindingResult> {
  return changeFlag(ctx, bindingId, "autoRelease", value, caller.id, "admin", traceId);
}

/** 停用 / 恢复：只翻一个标志，不碰服务器上的任何进程。停用顺手把健康置 disabled（规格 RL-24）。 */
export async function setEnabled(
  ctx: DeployContext,
  caller: Caller,
  bindingId: string,
  value: boolean,
  traceId: string | undefined,
): Promise<UpdateBindingResult> {
  return changeFlag(ctx, bindingId, "enabled", value, caller.id, "admin", traceId);
}

async function changeFlag(
  ctx: DeployContext,
  bindingId: string,
  flag: "autoRelease" | "enabled",
  value: boolean,
  actorId: string,
  cause: "admin" | "rollback",
  traceId: string | undefined,
): Promise<UpdateBindingResult> {
  const { db, repo } = ctx.deps;
  const at = ctx.now();
  const changed = await db.transaction(async (tx) => {
    const current = await repo.bindingById(tx, bindingId);
    if (current === undefined) return "not_found" as const;
    const written =
      flag === "autoRelease"
        ? await repo.setAutoRelease(tx, bindingId, value, at)
        : await repo.setEnabled(tx, bindingId, value, at);
    if (!written) return false;
    // changes 只列真变了的那个键（规格事件表）。
    const changes =
      flag === "autoRelease"
        ? { autoRelease: { from: !value, to: value } }
        : { enabled: { from: !value, to: value } };
    await ctx.emit(
      tx,
      BINDING_UPDATED,
      bindingId,
      {
        bindingId,
        projectId: current.projectId,
        serverId: current.serverId,
        actorId,
        changes,
        cause,
      },
      traceId,
    );
    return true;
  });
  if (changed === "not_found") return { kind: "not_found" };
  const binding = await repo.bindingById(db, bindingId);
  return binding === undefined ? { kind: "not_found" } : { kind: "ok", binding };
}

export type RemoveBindingResult = { kind: "ok" } | { kind: "not_found" } | { kind: "in_flight" };

/** 移除：直接删。有在途发布的绑定被 occupied_binding_id 的引用约束拒绝，翻成 deploy_release_in_flight（规格 RL-23）。 */
export async function removeBinding(
  ctx: DeployContext,
  caller: Caller,
  binding: BindingRow,
  traceId: string | undefined,
): Promise<RemoveBindingResult> {
  const { db, repo } = ctx.deps;
  try {
    return await db.transaction(async (tx) => {
      if (!(await repo.deleteBinding(tx, binding.id))) return { kind: "not_found" } as const;
      await ctx.emit(
        tx,
        BINDING_DELETED,
        binding.id,
        {
          bindingId: binding.id,
          projectId: binding.projectId,
          serverId: binding.serverId,
          actorId: caller.id,
        },
        traceId,
      );
      return { kind: "ok" } as const;
    });
  } catch (err) {
    if (isForeignKeyViolation(err)) return { kind: "in_flight" };
    throw err;
  }
}
