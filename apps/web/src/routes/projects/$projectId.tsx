import { Notice, PageBody, PageHeader, Panel, StatusBadge, buttonClass } from "@nexus/ui-kit";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, createFileRoute, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { AppTasksTokensPanel } from "../../components/app-tasks/app-tasks-tokens-panel.tsx";
import { PreviewPanel } from "../../components/preview-relay/preview-panel.tsx";
import { ClonePanel } from "../../components/projects/clone-panel.tsx";
import { ProjectDetailActions } from "../../components/projects/project-detail-actions.tsx";
import {
  DeleteProjectPanel,
  ProjectSummaryPanels,
} from "../../components/projects/project-info-panels.tsx";
import { ProjectTeamDrawer } from "../../components/projects/project-team-drawer.tsx";
import { UpdateProjectDialog } from "../../components/projects/update-project-dialog.tsx";
import { api, type Outcome } from "../../lib/api.ts";
import { faceModeQuery } from "../../lib/face-mode.ts";
import { explainFailure, type Explanation } from "../../lib/failure.ts";
import {
  displayNameOf,
  isProjectId,
  type Project,
  type ProjectDetail,
  type ProjectList,
} from "../../lib/projects.ts";
import { useCurrentUser, useExpireSession } from "../../lib/session.ts";
import {
  administeredProjectsKey,
  useAdministeredProjects,
} from "../../lib/use-administered-projects.ts";
import { useEndpoint } from "../../lib/use-endpoint.ts";

export const Route = createFileRoute("/projects/$projectId")({
  head: () => ({ meta: [{ title: "工程详情 · nexus" }] }),
  component: ProjectDetailPage,
});

/** 编号不存在、或者看不见（服务端一律回 404，规格 P-11）：同一张卡，一条走得通的路。 */
function MissingProject() {
  return (
    <>
      <PageHeader title="工程" />
      <PageBody>
        <Panel>
          <p className="text-ink-2">这个工程不存在，或者你看不到它。</p>
          <div className="mt-4">
            <Link to="/projects" className={buttonClass()}>
              回工程清单
            </Link>
          </div>
        </Panel>
      </PageBody>
    </>
  );
}

function ProjectDetailPage() {
  const { projectId } = Route.useParams();
  const detail = useEndpoint(["projects", "detail", projectId], () =>
    api.GET("/api/v1/projects/{projectId}", { params: { path: { projectId } } }),
  );
  const me = useCurrentUser();
  const administered = useAdministeredProjects();
  const faceMode = useQuery(faceModeQuery);
  const expire = useExpireSession();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [updateOpen, setUpdateOpen] = useState(false);
  const [teamOpen, setTeamOpen] = useState(false);
  const [gone, setGone] = useState(false);
  const project = detail.data?.ok === true ? detail.data.data.project : undefined;

  // 两级管理员（2026-12-10 T-0116，设计 2A §2.1、§8.1.2）：
  // 改显示名、删除工程与「协作与权限」入口统一按「系统管理员 || 本工程管理员」判定；
  // 普通协作者只读展示「协作者」身份徽标，隐藏删除与权限写入口。
  const isSystemAdmin = me.data?.isAdmin === true;
  const canEdit =
    me.data !== undefined && (isSystemAdmin || administered.isProjectAdminOf(projectId));
  const isCollaboratorOnly = me.data !== undefined && !canEdit && administered.loaded;
  const isDevCapableFace = faceMode.data !== undefined && faceMode.data !== "prod";
  const canManageTeam = canEdit && isDevCapableFace;

  if (!isProjectId(projectId)) return <MissingProject />;
  if (detail.data && !detail.data.ok && detail.data.failure.code === "not_found")
    return <MissingProject />;
  if (gone) return <MissingProject />;

  const onUpdated = (next: Project): void => {
    setUpdateOpen(false);
    queryClient.setQueryData<Outcome<{ project: ProjectDetail }>>(
      ["projects", "detail", projectId],
      (old) =>
        old !== undefined && old.ok
          ? { ok: true, data: { project: { ...old.data.project, ...next } } }
          : old,
    );
    queryClient.setQueryData<Outcome<ProjectList>>(["projects", "list"], (old) =>
      old !== undefined && old.ok
        ? {
            ok: true,
            data: {
              projects: old.data.projects.map((p) => (p.id === next.id ? { ...p, ...next } : p)),
            },
          }
        : old,
    );
  };

  const text: Explanation | null =
    detail.data && !detail.data.ok
      ? explainFailure(detail.data.failure, detail.data.details)
      : null;

  const onDeleted = (): void => {
    const slug = project?.slug ?? "";
    queryClient.setQueryData<Outcome<ProjectList>>(["projects", "list"], (old) =>
      old !== undefined && old.ok
        ? { ok: true, data: { projects: old.data.projects.filter((p) => p.id !== projectId) } }
        : old,
    );
    queryClient.removeQueries({ queryKey: ["projects", "detail", projectId] });
    void queryClient.invalidateQueries({ queryKey: [...administeredProjectsKey] });
    void navigate({ to: "/projects", search: { deleted: slug }, replace: true });
  };

  return (
    <>
      {detail.data?.ok ? (
        <PageHeader
          title={displayNameOf(detail.data.data.project)}
          actions={
            <>
              {isCollaboratorOnly ? <StatusBadge tone="neutral">协作者</StatusBadge> : null}
              <div className="hidden items-center gap-2 md:flex">
                <ProjectDetailActions
                  projectId={projectId}
                  canEdit={canEdit}
                  canManageTeam={canManageTeam}
                  onOpenTeam={() => setTeamOpen(true)}
                  onEdit={() => setUpdateOpen(true)}
                />
              </div>
            </>
          }
        />
      ) : (
        <PageHeader title="工程详情" />
      )}
      <PageBody>
        {detail.data?.ok ? (
          <>
            {/* 2026-12-12 T-0132：< 768px 窄屏将四项工程动作折入正文首行，避免顶栏固定高度动作区撑破 430px 视口。 */}
            <div className="flex flex-wrap items-center gap-2 md:hidden">
              <ProjectDetailActions
                projectId={projectId}
                canEdit={canEdit}
                canManageTeam={canManageTeam}
                onOpenTeam={() => setTeamOpen(true)}
                onEdit={() => setUpdateOpen(true)}
              />
            </div>
            <ProjectSummaryPanels project={detail.data.data.project} />
            <ClonePanel slug={detail.data.data.project.slug} />
            {isDevCapableFace ? (
              <PreviewPanel projectId={projectId} projectSlug={detail.data.data.project.slug} />
            ) : null}
            {isSystemAdmin && isDevCapableFace ? (
              <AppTasksTokensPanel projectId={detail.data.data.project.id} />
            ) : null}
            <DeleteProjectPanel
              project={detail.data.data.project}
              canEdit={canEdit}
              onDeleted={onDeleted}
              onGone={() => setGone(true)}
              onSessionExpired={() => expire()}
            />
          </>
        ) : null}
        {text !== null ? (
          <Panel>
            <Notice tone="error" title={text.title} requestId={text.requestId}>
              {text.detail}
            </Notice>
          </Panel>
        ) : null}
        {detail.isPending ? <p className="text-ink-2">正在取工程……</p> : null}
      </PageBody>
      {updateOpen && detail.data?.ok ? (
        <UpdateProjectDialog
          project={detail.data.data.project}
          onClose={() => setUpdateOpen(false)}
          onUpdated={onUpdated}
          onSessionExpired={() => {
            setUpdateOpen(false);
            expire();
          }}
        />
      ) : null}
      {teamOpen && detail.data?.ok && canManageTeam ? (
        <ProjectTeamDrawer
          key={projectId}
          project={detail.data.data.project}
          isSystemAdmin={isSystemAdmin}
          onClose={() => setTeamOpen(false)}
          onSessionExpired={() => {
            setTeamOpen(false);
            expire();
          }}
        />
      ) : null}
    </>
  );
}
