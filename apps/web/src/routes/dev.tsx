import { Button, Notice, PageBody, PageHeader, Panel } from "@nexus/ui-kit";
import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { Plus, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { AttentionStrip } from "../components/dev-workbench/attention-strip.tsx";
import { BatchDispatchSlot } from "../components/dev-workbench/batch-dispatch-slot.tsx";
import { FocusOpsPanel } from "../components/dev-workbench/focus-ops-panel.tsx";
import { FocusQueuePanel } from "../components/dev-workbench/focus-queue-panel.tsx";
import { FocusSandboxesPanel } from "../components/dev-workbench/focus-sandboxes-panel.tsx";
import { PreviewSlot } from "../components/dev-workbench/preview-slot.tsx";
import { ProjectFocusHeader } from "../components/dev-workbench/project-focus-header.tsx";
import { ProjectRail } from "../components/dev-workbench/project-rail.tsx";
import { CreateProjectDialog } from "../components/projects/create-project-dialog.tsx";
import {
  parseDevWorkbenchSearch,
  type DevWorkbenchSearch,
  type WorkbenchFilter,
} from "../lib/dev-workbench.ts";
import { faceModeQuery, useFaceMode } from "../lib/face-mode.ts";
import type { Project } from "../lib/projects.ts";
import { useCurrentUser, useExpireSession } from "../lib/session.ts";
import { useDevWorkbench } from "../lib/use-dev-workbench.ts";

/**
 * 开发者工作台路由 `/dev`（Phase 2A D1，规格 DW-01 至 DW-18，2026-12-07）：
 * - 在 `beforeLoad` 检查部署面模式，`prod` 模式立即重定向至 `/apps`，且渲染层二次防御不挂载页面；
 * - 零新增后端接口，全部经 `@nexus/api-client` 消费既有只读与入队/建仓契约；
 * - 显式挂载 D2 `PreviewSlot` 与 D3 `BatchDispatchSlot` 空槽位，零冲突演进。
 */
export const Route = createFileRoute("/dev")({
  beforeLoad: async ({ context }) => {
    const mode = await context.queryClient.ensureQueryData(faceModeQuery);
    if (mode === "prod") throw redirect({ to: "/apps", replace: true });
  },
  validateSearch: (search: Record<string, unknown>): DevWorkbenchSearch =>
    parseDevWorkbenchSearch(search),
  head: () => ({ meta: [{ title: "开发工作台 · nexus" }] }),
  component: DevWorkbenchRoute,
});

function DevWorkbenchRoute() {
  // 二次防御（DW-03）：确保 prod 模式下绝不挂载 DevWorkbenchPage，对开发面接口发出零请求。
  const faceMode = useFaceMode();
  if (faceMode === "prod") return null;
  return <DevWorkbenchPage />;
}

function DevWorkbenchPage() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  const me = useCurrentUser();
  const expire = useExpireSession();
  const isAdmin = me.data?.isAdmin === true;

  const [filter, setFilter] = useState<WorkbenchFilter>("all");
  const [createOpen, setCreateOpen] = useState(false);

  const wb = useDevWorkbench(search.project, isAdmin);
  const { selectedId, selectedRow } = wb;

  // 地址栏带了非法或不可见 `?project=` 时，清单到达后静默替换为合法选中项或清空（DW-07）。
  const projectsLoaded = wb.projects.data !== null;
  useEffect(() => {
    if (!projectsLoaded || search.project === undefined) return;
    if (selectedId === null) {
      void navigate({ to: "/dev", search: {}, replace: true });
      return;
    }
    if (search.project !== selectedId) {
      void navigate({ to: "/dev", search: { project: selectedId }, replace: true });
    }
  }, [projectsLoaded, search.project, selectedId, navigate]);

  const handleSelectProject = (projectId: string): void => {
    void navigate({ to: "/dev", search: { project: projectId }, replace: true });
  };

  const handleProjectCreated = (project: Project): void => {
    setCreateOpen(false);
    wb.recordCreatedProject(project);
    void navigate({ to: "/dev", search: { project: project.id }, replace: true });
  };

  const receiptFailure = wb.receipts.user.failure ?? wb.receipts.platform.failure;
  const receiptsLoaded = wb.receipts.user.loaded && wb.receipts.platform.loaded;

  return (
    <>
      <PageHeader
        title="开发工作台"
        description="多工程态势俯瞰与单工程快捷操作"
        actions={
          <>
            <Button variant="ghost" size="icon-sm" aria-label="刷新" onClick={wb.refreshAll}>
              <RefreshCw />
            </Button>
            <BatchDispatchSlot defaultProjectId={selectedId} />
            <Button onClick={() => setCreateOpen(true)}>
              <Plus />
              新建工程
            </Button>
          </>
        }
      />

      <PageBody wide>
        {wb.projects.failure !== null && wb.projects.data !== null ? (
          <Notice tone="error" title="工程清单拉取失败" requestId={wb.projects.failure.requestId}>
            {wb.projects.failure.detail}
          </Notice>
        ) : null}

        {wb.projects.failure !== null && wb.projects.data === null ? (
          <Panel>
            <Notice tone="error" title="工程清单拉取失败" requestId={wb.projects.failure.requestId}>
              {wb.projects.failure.detail}
            </Notice>
            <div className="mt-4">
              <Button variant="secondary" onClick={wb.projects.refetch}>
                重试
              </Button>
            </div>
          </Panel>
        ) : null}

        {wb.projects.loading ? (
          <Panel>
            <p className="text-ink-2">正在取工作台数据……</p>
          </Panel>
        ) : null}

        {wb.projects.data !== null ? (
          <>
            <AttentionStrip
              summary={wb.summary}
              filter={filter}
              onFilterChange={setFilter}
              userReceipts={wb.receipts.user}
              platformReceipts={wb.receipts.platform}
              overviewLoaded={wb.overview.data !== null}
              overviewFailure={wb.overview.failure}
              bindingsFailure={wb.bindings.failure}
              dataMapFailure={wb.dataMap.failure}
              isAdmin={isAdmin}
              hasSelectedProject={selectedRow !== null}
            />

            {wb.rows.length === 0 ? (
              <Panel>
                <div className="py-8 text-center">
                  <p className="text-ink-2">还没有看得见的工程。新建第一个工程，开始日常研发。</p>
                  <div className="mt-4">
                    <Button onClick={() => setCreateOpen(true)}>
                      <Plus />
                      新建工程
                    </Button>
                  </div>
                </div>
              </Panel>
            ) : (
              <div className="flex flex-col gap-4 md:flex-row md:items-start">
                <div className="w-full md:w-72 md:shrink-0 lg:w-80">
                  <ProjectRail
                    rows={wb.rows}
                    selectedId={selectedId}
                    filter={filter}
                    onFilterChange={setFilter}
                    onSelect={handleSelectProject}
                  />
                </div>

                {selectedRow !== null ? (
                  <div className="min-w-0 flex-1 space-y-4">
                    <ProjectFocusHeader row={selectedRow} detail={wb.detail} />
                    <FocusQueuePanel
                      projectId={selectedRow.project.id}
                      queue={wb.queue}
                      onEnqueued={(result) => wb.recordEnqueuedTask(selectedRow.project.id, result)}
                      onSessionExpired={() => expire()}
                    />
                    <FocusSandboxesPanel
                      projectId={selectedRow.project.id}
                      sessionState={selectedRow.sessionState}
                      sandboxes={wb.sandboxes}
                    />
                    <PreviewSlot
                      projectId={selectedRow.project.id}
                      projectSlug={selectedRow.project.slug}
                    />
                    <FocusOpsPanel
                      row={selectedRow}
                      bindings={wb.bindings}
                      dataMap={wb.dataMap}
                      dataJobs={wb.dataJobs}
                      receipts={wb.selectedReceipts}
                      receiptsLoaded={receiptsLoaded}
                      receiptFailure={receiptFailure}
                    />
                  </div>
                ) : null}
              </div>
            )}
          </>
        ) : null}
      </PageBody>

      {createOpen ? (
        <CreateProjectDialog
          onClose={() => setCreateOpen(false)}
          onCreated={handleProjectCreated}
          onSessionExpired={() => {
            setCreateOpen(false);
            expire();
          }}
        />
      ) : null}
    </>
  );
}
