import type { BindingShape } from "@nexus/deploy";
import { EMPTY_AUDIT } from "./audit.ts";
import { DECLARATION_REASONS, PENDING_REASON } from "./sentences.ts";
import type { Caller, DataMapContext, DeployedTarget } from "./shared.ts";
import type {
  AuthorityShape,
  BackupSummary,
  DataMapShape,
  DeclarationShape,
  LocationShape,
  ProjectDataShape,
} from "./schemas.ts";

/**
 * 读路径怎么拼（规格 DM-05、DM-20 到 DM-22、DM-30、DM-50；设计 13「读路径怎么拼」，2026-12-04 T-0097）。
 * 只有库里的读和各模块的只读判定：不连服务器、不跑 git、不起子进程——连服务器和读 git 的活全在两个定时轮和发成即量里。
 * 聚合不缓存，每次读都拼（「缓存」就是库里那两张表）；权威库不落库、每次读的时候算（规格 DM-22）。
 *
 * 可见性只问别的模块的公开判定、本模块自己不判：工程看不看得见是工程模块的清单（list(caller) 和 canSee 走同一个范围，G-32），
 * 落点看不看得见是发布模块的绑定清单（工程看得见、服务器也看得见才在，RL-27）。看不见的不出现、也不计入任何数。
 */

export type ReadResult = DataMapShape | { kind: "not_found" };

/** 从没有行的落点上的声明：没发成过是 not_deployed；发成过、还没有量到是 unreadable 加另一句（设计 13 裁决 5）。 */
function synthesizedDeclaration(binding: BindingShape): DeclarationShape {
  if (binding.deployedCommit === "") {
    return {
      source: "not_deployed",
      commit: "",
      paths: [],
      reason: DECLARATION_REASONS.not_deployed,
    };
  }
  return {
    source: "unreadable",
    commit: binding.deployedCommit,
    paths: [],
    reason: PENDING_REASON,
  };
}

/**
 * 权威库和每一处的 isAuthority（规格 DM-20 到 DM-22）：逐个工程问发布模块的 deployedTargetOf（唯一的出处，不自己再写一遍
 * 「启用、发成过、按时间取最新」），答案和调用者看得见的绑定清单一比。可见性不改变推导：推出来的那台他看不见时
 * state 仍是 single，两个键是空串——页面上是「在你看不见的一台服务器上」（规格 DM-05）。
 */
export function authorityOf(
  target: DeployedTarget | undefined,
  visible: readonly BindingShape[],
  serverNameOf: (serverId: string) => string,
): { authority: AuthorityShape; authorityBindingId: string } {
  if (target === undefined)
    return { authority: { state: "none", serverId: "", serverName: "" }, authorityBindingId: "" };
  const seen = visible.some((binding) => binding.id === target.bindingId);
  return {
    authority: {
      state: "single",
      serverId: seen ? target.serverId : "",
      serverName: seen ? serverNameOf(target.serverId) : "",
    },
    authorityBindingId: target.bindingId,
  };
}

/**
 * 读数据地图：给了 projectId 只回那一个工程（看不见和不存在都回 not_found，同一句话由路由给——规格 DM-05）。
 * 没给 projectId 回调用者看得见的全部工程——一个也看不见也是 200、projects 是空数组，不是「没有这个工程」
 * （2026-12-04 T-0097 集成实弹：原先空清单也走 not_found，没工程的账号读地图吃了 404）。
 * 工程按短名升序，落点按服务器名字升序（规格「几样形状」）。
 */
export async function readMap(
  ctx: DataMapContext,
  caller: Caller,
  projectId?: string | undefined,
): Promise<ReadResult> {
  const { deps } = ctx;
  const projects = await deps.visibleProjects(caller);
  const chosen =
    projectId === undefined ? projects : projects.filter((project) => project.id === projectId);
  if (projectId !== undefined && chosen.length === 0) return { kind: "not_found" };
  const projectIds = new Set(chosen.map((project) => project.id));
  const bindings = (await deps.visibleBindings(caller)).filter((binding) =>
    projectIds.has(binding.projectId),
  );
  const rows = await deps.repo.locationsOf(
    deps.db,
    bindings.map((binding) => binding.id),
  );
  const generatedAt = (await deps.repo.roundStartedAt(deps.db))?.toISOString() ?? "";

  // 每个不同的服务器问一次名字；只对调用者看得见的落点问（看不见的不出现、也不计数）。
  const names = new Map<string, string>();
  for (const serverId of new Set(bindings.map((binding) => binding.serverId))) {
    names.set(serverId, (await deps.servers.factsOf(serverId))?.name ?? "");
  }

  const byProject = new Map<string, BindingShape[]>();
  for (const binding of bindings)
    byProject.set(binding.projectId, [...(byProject.get(binding.projectId) ?? []), binding]);

  const data: ProjectDataShape[] = [];
  for (const project of chosen) {
    const mine = byProject.get(project.id) ?? [];
    const target = await deps.deployedTargetOf(project.id);
    const { authority, authorityBindingId } = authorityOf(
      target,
      mine,
      (serverId) => names.get(serverId) ?? "",
    );
    const locations: LocationShape[] = [];
    for (const binding of mine) {
      const row = rows.find((candidate) => candidate.bindingId === binding.id);
      locations.push({
        bindingId: binding.id,
        serverId: binding.serverId,
        serverName: names.get(binding.serverId) ?? "",
        enabled: binding.enabled,
        deployedCommit: binding.deployedCommit,
        deployedAt: binding.deployedAt,
        isAuthority: binding.id === authorityBindingId,
        measuredAt:
          row?.measuredAt === null || row?.measuredAt === undefined
            ? ""
            : row.measuredAt.toISOString(),
        problem: row?.problem ?? "",
        declaration: row?.declaration ?? synthesizedDeclaration(binding),
        paths: row?.paths ?? [],
        audit: row?.audit ?? EMPTY_AUDIT,
        backup: await backupOf(ctx, binding),
      });
    }
    locations.sort(
      (a, b) => a.serverName.localeCompare(b.serverName) || a.bindingId.localeCompare(b.bindingId),
    );
    data.push({
      projectId: project.id,
      slug: project.slug,
      displayName: project.displayName,
      authority,
      locations,
    });
  }
  data.sort((a, b) => a.slug.localeCompare(b.slug) || a.projectId.localeCompare(b.projectId));
  return { generatedAt, projects: data };
}

/** 备份这一地（规格 DM-50、裁决 6）：没接来源是 null；来源抛错也是 null、记一行日志。只对看得见的落点问。 */
async function backupOf(ctx: DataMapContext, binding: BindingShape): Promise<BackupSummary | null> {
  const source = ctx.deps.backup;
  if (source === undefined) return null;
  try {
    return await source({
      projectId: binding.projectId,
      serverId: binding.serverId,
      bindingId: binding.id,
    });
  } catch (err) {
    ctx.deps.log.warn(
      { err, projectId: binding.projectId, serverId: binding.serverId, bindingId: binding.id },
      "备份来源没有回话",
    );
    return null;
  }
}
