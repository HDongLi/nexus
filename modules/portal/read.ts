import type { BindingShape } from "@nexus/deploy";
import {
  compareAdminApps,
  compareUserApps,
  resolveEntryUrl,
  validateExternalUrl,
  zeroGroupWarningOf,
} from "./rules.ts";
import type { AuthoritySnapshot, PortalApp, ProdAdminApp } from "./schemas.ts";
import {
  toAppEntryConfig,
  type Caller,
  type ListAdminAppsResult,
  type PortalContext,
} from "./shared.ts";

/**
 * 门户模块的两条只读聚合路径（规格 AP-04、AP-05、AP-08、AP-09，2026-12-06 W2-P2-BE）。
 * 纯读库与上游模块的只读出口，绝不调用执行器、绝不跑 git、绝不发外呼 HTTP。
 */

export async function listUserApps(ctx: PortalContext, caller: Caller): Promise<PortalApp[]> {
  const { deps } = ctx;
  const projects = await deps.projects.list(caller);
  if (projects.length === 0) return [];

  const entries = await deps.repo.listByProjectIds(
    deps.db,
    projects.map((project) => project.id),
  );
  const entryByProject = new Map(entries.map((row) => [row.projectId, row]));

  const publishedProjects = projects
    .map((project) => ({ project, entry: toAppEntryConfig(entryByProject.get(project.id)) }))
    .filter((item) => item.entry.published);
  if (publishedProjects.length === 0) return [];

  // 先取每个上架工程的权威生效绑定，再取全量绑定快照，确保权威绑定都能对上号（纯读库）。
  const targets = await Promise.all(
    publishedProjects.map(async (item) => ({
      ...item,
      target: await deps.deploy.deployedTargetOf(item.project.id),
    })),
  );
  const deployed = targets.filter((item) => item.target !== undefined);
  if (deployed.length === 0) return [];

  const allBindings = await deps.deploy.listAllBindings();
  const bindingById = new Map<string, BindingShape>(
    allBindings.map((binding) => [binding.id, binding]),
  );
  const role: PortalApp["role"] = caller.isAdmin ? "admin" : "user";

  const ranked: Array<{ sortOrder: number; slug: string; app: PortalApp }> = [];
  for (const { project, entry, target } of deployed) {
    if (target === undefined) continue;
    const binding = bindingById.get(target.bindingId);
    if (binding === undefined) continue;

    // 防御历史上直接落库的不合法/不安全外链：绝不透出不安全链接（AP-08）。
    const safeExternal =
      entry.entryMode === "external" && validateExternalUrl(entry.externalUrl).ok;
    const entryMode: PortalApp["entryMode"] = safeExternal ? "external" : "subpath";
    const entryUrl = resolveEntryUrl(project.slug, entry);

    ranked.push({
      sortOrder: entry.sortOrder,
      slug: project.slug,
      app: {
        projectId: project.id,
        slug: project.slug,
        displayName: project.displayName,
        avatar: project.avatar,
        icon: entry.icon,
        description: entry.description,
        category: entry.category,
        entryUrl,
        entryMode,
        health: binding.health,
        runningVersion: binding.runningVersion,
        deployedAt: binding.deployedAt,
        role,
      },
    });
  }

  ranked.sort(compareUserApps);
  return ranked.map((item) => item.app);
}

export async function listAdminApps(
  ctx: PortalContext,
  caller: Caller,
): Promise<ListAdminAppsResult> {
  const { deps } = ctx;
  // 2026-12-10 T-0115（设计 2A §5.2）：非系统管理员按所辖工程过滤；未担任任何工程管理员的普通用户立即回 forbidden（403）。
  let administeredSet: Set<string> | undefined;
  if (!caller.isAdmin) {
    const administeredIds = await deps.projects.listAdministeredProjectIds(caller.id);
    if (administeredIds.length === 0) return { kind: "forbidden" };
    administeredSet = new Set(administeredIds);
  }

  const allProjects = await deps.projects.list({ id: caller.id, isAdmin: true, groupIds: [] });
  const projects =
    administeredSet === undefined
      ? allProjects
      : allProjects.filter((project) => administeredSet.has(project.id));
  if (projects.length === 0) return { kind: "ok", apps: [] };

  const [entries, groupCoverage, viewerCoverage, targetEntries] = await Promise.all([
    deps.repo.listAll(deps.db),
    deps.projects.groupCoverageByProject(),
    deps.projects.viewerCoverageByProject(),
    Promise.all(
      projects.map(
        async (project) => [project.id, await deps.deploy.deployedTargetOf(project.id)] as const,
      ),
    ),
  ]);
  const allBindings = await deps.deploy.listAllBindings();

  const entryByProject = new Map(entries.map((row) => [row.projectId, row]));
  const targetByProject = new Map(targetEntries);
  const bindingById = new Map<string, BindingShape>();
  const enabledCountByProject = new Map<string, number>();
  for (const binding of allBindings) {
    bindingById.set(binding.id, binding);
    if (binding.enabled) {
      enabledCountByProject.set(
        binding.projectId,
        (enabledCountByProject.get(binding.projectId) ?? 0) + 1,
      );
    }
  }

  const authorityServerIds = new Set<string>();
  for (const target of targetByProject.values()) {
    if (target !== undefined && bindingById.has(target.bindingId)) {
      authorityServerIds.add(target.serverId);
    }
  }
  const serverNames = new Map<string, string>(
    await Promise.all(
      [...authorityServerIds].map(
        async (serverId) => [serverId, (await deps.servers.factsOf(serverId))?.name ?? ""] as const,
      ),
    ),
  );

  const apps: ProdAdminApp[] = projects.map((project) => {
    const entry = toAppEntryConfig(entryByProject.get(project.id));
    const target = targetByProject.get(project.id);
    const authBinding = target === undefined ? undefined : bindingById.get(target.bindingId);
    const deployed = authBinding !== undefined;
    const authority: AuthoritySnapshot | null =
      authBinding === undefined
        ? null
        : {
            serverId: authBinding.serverId,
            serverName: serverNames.get(authBinding.serverId) ?? "",
            health: authBinding.health,
            runningVersion: authBinding.runningVersion,
            deployedCommit: authBinding.deployedCommit,
            deployedAt: authBinding.deployedAt,
            healthCheckedAt: authBinding.healthCheckedAt,
          };
    const groupCount = groupCoverage.get(project.id) ?? 0;
    const directUserCount = viewerCoverage.get(project.id) ?? 0;

    return {
      projectId: project.id,
      slug: project.slug,
      displayName: project.displayName,
      avatar: project.avatar,
      deployed,
      enabledBindingCount: enabledCountByProject.get(project.id) ?? 0,
      groupCount,
      directUserCount,
      zeroGroupWarning: zeroGroupWarningOf(deployed, groupCount, directUserCount),
      entry,
      authority,
      resolvedEntryUrl: resolveEntryUrl(project.slug, entry),
    };
  });

  apps.sort(compareAdminApps);
  return { kind: "ok", apps };
}
