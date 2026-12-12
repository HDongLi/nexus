import { Button, PageBody, PageHeader } from "@nexus/ui-kit";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { RefreshCw } from "lucide-react";
import { AdminRequired } from "../components/admin-required.tsx";
import { OntologyNeighborPanel } from "../components/ontology/ontology-neighbor-panel.tsx";
import { OntologyObjectList } from "../components/ontology/ontology-object-list.tsx";
import { OntologySummaryBar } from "../components/ontology/ontology-summary-bar.tsx";
import { faceModeQuery, useFaceMode } from "../lib/face-mode.ts";
import { parseOntologySearch, type OntologySearch } from "../lib/ontology.ts";
import { useCurrentUser } from "../lib/session.ts";
import { useAdministeredProjects } from "../lib/use-administered-projects.ts";
import { useOntologyPage } from "../lib/use-ontology.ts";

/**
 * 企业本体路由 `/ontology`（2026-12-12 T-0138，设计 §6.1–§6.2）：
 * - `faceMode === "prod"` 时于 `beforeLoad` 立即重定向 `/apps` 且组件首行 `return null`（0 条本体请求）；
 * - 普通用户（非系统管理员且无管辖工程）渲染 `<AdminRequired title="企业本体" />` 且 0 条本体 API 请求；
 * - 两级管理员按可见范围只读漫游 `nx://<type>/<id>` 延续体图谱与一跳 O2O 关系边。
 */
export const Route = createFileRoute("/ontology")({
  beforeLoad: async ({ context }) => {
    const mode = await context.queryClient.ensureQueryData(faceModeQuery);
    if (mode === "prod") throw redirect({ to: "/apps", replace: true });
  },
  validateSearch: (search: Record<string, unknown>): OntologySearch => parseOntologySearch(search),
  head: () => ({ meta: [{ title: "企业本体 · nexus" }] }),
  component: OntologyRoute,
});

function OntologyRoute() {
  const faceMode = useFaceMode();
  const search = Route.useSearch();
  const me = useCurrentUser();
  const administered = useAdministeredProjects();

  if (faceMode === "prod") return null;

  if (me.data === undefined || (!me.data.isAdmin && administered.loading)) {
    return (
      <>
        <PageHeader title="企业本体" />
        <PageBody>
          <p className="text-ink-2">正在确认身份与管辖范围……</p>
        </PageBody>
      </>
    );
  }

  if (!me.data.isAdmin && !administered.hasAnyAdministeredProject) {
    return <AdminRequired title="企业本体" />;
  }

  return <OntologyWorkspace initialSearch={search} />;
}

function OntologyWorkspace({ initialSearch }: { initialSearch: OntologySearch }) {
  const model = useOntologyPage(initialSearch);

  return (
    <>
      <PageHeader
        title="企业本体"
        description="纯粹客观事实（Is）延续体账本：nx://<type>/<id> 规范实体、六类 O2O 语义关系图与状态快照时间线"
        actions={
          <Button variant="ghost" size="icon-sm" aria-label="刷新" onClick={model.refresh}>
            <RefreshCw />
          </Button>
        }
      />

      <PageBody wide>
        <OntologySummaryBar
          summary={model.summary}
          pending={model.summaryPending}
          failure={model.summaryFailure}
          activeObjectType={model.filter.objectType}
          activeRelation={model.filter.relation}
          onToggleObjectType={model.toggleObjectType}
          onToggleRelation={model.toggleRelation}
        />

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12 lg:items-start">
          <div className="min-w-0 lg:col-span-5">
            <OntologyObjectList
              filter={model.filter}
              objects={model.objects}
              activeRef={model.activeRef}
              pending={model.listPending}
              failure={model.listFailure}
              onFilterChange={model.setFilter}
              onResetFilter={model.resetFilter}
              onSelectObject={model.selectObject}
            />
          </div>

          <div className="min-w-0 lg:col-span-7">
            <OntologyNeighborPanel
              detail={model.detail}
              pending={model.detailPending}
              failure={model.detailFailure}
              onSelectNeighbor={model.selectObject}
            />
          </div>
        </div>
      </PageBody>
    </>
  );
}
