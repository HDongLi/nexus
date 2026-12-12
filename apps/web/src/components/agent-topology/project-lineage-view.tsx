import {
  Button,
  Notice,
  PageBody,
  PageHeader,
  Panel,
  SelectInput,
  StatusBadge,
  buttonClass,
} from "@nexus/ui-kit";
import { Link, useNavigate } from "@tanstack/react-router";
import { RefreshCw } from "lucide-react";
import { useMemo } from "react";
import { api } from "../../lib/api.ts";
import { displayNameOf } from "../../lib/projects.ts";
import { useProjectTopologyLineage } from "../../lib/use-agent-topology.ts";
import { useEndpoint } from "../../lib/use-endpoint.ts";
import { TopologyLineagePanel } from "./topology-lineage-panel.tsx";

export interface TopologyProjectLineageViewProps {
  administeredProjectIds: readonly string[];
  requestedProjectId: string | undefined;
}

/**
 * 工程管理员专属只读组织规约血缘页（2026-12-11 T-0130，设计 §5.1 & §5.4）：
 * - 仅调用共享读口 `GET /api/v1/agent-topology/projects/{projectId}/lineage`（加 `user` 级工程列表取显示名）；
 * - 发出 **0 条** `admin` 级请求，对非所辖 `?project=` 参数原位提示而不发起越权探测，确保全流程 **零 403**。
 */
export function TopologyProjectLineageView({
  administeredProjectIds,
  requestedProjectId,
}: TopologyProjectLineageViewProps) {
  const navigate = useNavigate();
  const projectsQuery = useEndpoint(["projects", "list"], () => api.GET("/api/v1/projects"));

  const idSet = useMemo(() => new Set(administeredProjectIds), [administeredProjectIds]);
  const requestedOutOfScope =
    requestedProjectId !== undefined && requestedProjectId !== "" && !idSet.has(requestedProjectId);

  const activeProjectId =
    requestedProjectId !== undefined && idSet.has(requestedProjectId)
      ? requestedProjectId
      : (administeredProjectIds[0] ?? null);

  const lineageModel = useProjectTopologyLineage(
    activeProjectId,
    activeProjectId !== null && !requestedOutOfScope,
  );

  const projectLabelById = useMemo(() => {
    const map = new Map<string, string>();
    if (projectsQuery.data?.ok === true) {
      for (const proj of projectsQuery.data.data.projects) {
        map.set(proj.id, displayNameOf(proj));
      }
    }
    return map;
  }, [projectsQuery.data]);

  const selectProject = (nextId: string): void => {
    void navigate({
      to: "/agent-topology",
      search: nextId === "" ? {} : { project: nextId },
      replace: true,
    });
  };

  return (
    <>
      <PageHeader
        title="组织拓扑"
        description="查看您所辖工程自顶向下继承的组织职责宪章、公共能力标签与横向平级协同关系"
        actions={
          <>
            {activeProjectId !== null ? (
              <Link
                to="/dev"
                search={{ project: activeProjectId }}
                className={buttonClass({ variant: "secondary", size: "sm" })}
              >
                前往工程工作台
              </Link>
            ) : null}
            <Button variant="ghost" size="icon-sm" aria-label="刷新" onClick={lineageModel.refresh}>
              <RefreshCw />
            </Button>
          </>
        }
      />

      <PageBody wide>
        <Panel className="space-y-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <StatusBadge tone="neutral">工程管理员只读血缘视图</StatusBadge>
                <StatusBadge tone="ok">0 常驻守护进程</StatusBadge>
              </div>
              <p className="text-ink-2">
                仅穿透处于启用态的上级管辖职能节点，按确定性拓扑序合并上级宪章与公共能力声明。
              </p>
            </div>

            {administeredProjectIds.length > 0 ? (
              <div className="w-full sm:w-64">
                <SelectInput
                  label="所辖工程"
                  value={activeProjectId ?? ""}
                  onChange={(e) => selectProject(e.target.value)}
                >
                  {administeredProjectIds.map((pid) => (
                    <option key={pid} value={pid}>
                      {projectLabelById.get(pid) ?? pid}
                    </option>
                  ))}
                </SelectInput>
              </div>
            ) : null}
          </div>
        </Panel>

        {requestedOutOfScope ? (
          <Notice tone="info" title="所请求的工程不在您的工程管理员管辖范围内">
            <div className="space-y-2">
              <p className="text-ink-2">
                为防止越权探测，系统未向该工程发起血缘请求。请在上方下拉框切换至您管辖的工程查看。
              </p>
              {administeredProjectIds[0] !== undefined ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => selectProject(administeredProjectIds[0]!)}
                >
                  切换到我的管辖工程
                </Button>
              ) : null}
            </div>
          </Notice>
        ) : (
          <Panel>
            <TopologyLineagePanel
              lineage={lineageModel.lineage}
              pending={lineageModel.pending}
              failure={lineageModel.failure}
            />
          </Panel>
        )}
      </PageBody>
    </>
  );
}
