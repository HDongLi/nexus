import { PageBody, PageHeader } from "@nexus/ui-kit";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { AdminRequired } from "../components/admin-required.tsx";
import { TopologyProjectLineageView } from "../components/agent-topology/project-lineage-view.tsx";
import { TopologyAdminWorkspace } from "../components/agent-topology/topology-admin-workspace.tsx";
import { parseAgentTopologySearch, type AgentTopologySearch } from "../lib/agent-topology.ts";
import { faceModeQuery, useFaceMode } from "../lib/face-mode.ts";
import { useCurrentUser } from "../lib/session.ts";
import { useAdministeredProjects } from "../lib/use-administered-projects.ts";

/**
 * 组织拓扑路由 `/agent-topology`（2026-12-11 T-0130，设计 §5.1）：
 * - `faceMode === "prod"` 时于 `beforeLoad` 立即重定向至 `/apps` 且组件首行 `return null`（0 条拓扑请求）；
 * - 系统管理员挂载 `<TopologyAdminWorkspace />` 渲染三层泳道图、SVG 连线与右侧四页签编排抽屉；
 * - 工程管理员挂载 `<TopologyProjectLineageView />` 仅调共享血缘读口，发出 0 条 admin 请求、零 403；
 * - 无管辖工程普通用户渲染 `<AdminRequired title="组织拓扑" />`，发出 0 条拓扑 API 请求。
 */
export const Route = createFileRoute("/agent-topology")({
  beforeLoad: async ({ context }) => {
    const mode = await context.queryClient.ensureQueryData(faceModeQuery);
    if (mode === "prod") throw redirect({ to: "/apps", replace: true });
  },
  validateSearch: (search: Record<string, unknown>): AgentTopologySearch =>
    parseAgentTopologySearch(search),
  head: () => ({ meta: [{ title: "组织拓扑 · nexus" }] }),
  component: AgentTopologyRoute,
});

function AgentTopologyRoute() {
  const faceMode = useFaceMode();
  const search = Route.useSearch();
  const me = useCurrentUser();
  const administered = useAdministeredProjects();

  if (faceMode === "prod") return null;

  if (me.data === undefined || (!me.data.isAdmin && administered.loading)) {
    return (
      <>
        <PageHeader title="组织拓扑" />
        <PageBody>
          <p className="text-ink-2">正在确认身份……</p>
        </PageBody>
      </>
    );
  }

  if (me.data.isAdmin) {
    return <TopologyAdminWorkspace initialProjectId={search.project} />;
  }

  if (administered.hasAnyAdministeredProject) {
    return (
      <TopologyProjectLineageView
        administeredProjectIds={administered.projectIds}
        requestedProjectId={search.project}
      />
    );
  }

  return <AdminRequired title="组织拓扑" />;
}
