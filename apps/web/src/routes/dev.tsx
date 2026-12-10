import { Button, Notice, PageBody, PageHeader, Panel } from "@nexus/ui-kit";
import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { Plus, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { AttentionStrip } from "../components/dev-workbench/attention-strip.tsx";
import { BatchDispatchSlot } from "../components/dev-workbench/batch-dispatch-slot.tsx";
import {
  countOpenQueueTasks,
  DevFocusColumn,
} from "../components/dev-workbench/dev-focus-column.tsx";
import { ProjectRail } from "../components/dev-workbench/project-rail.tsx";
import { CreateProjectDialog } from "../components/projects/create-project-dialog.tsx";
import {
  parseDevWorkbenchSearch,
  resolveDevChannel,
  type DevWorkbenchSearch,
  type WorkbenchFilter,
} from "../lib/dev-workbench.ts";
import { faceModeQuery, useFaceMode } from "../lib/face-mode.ts";
import { useCurrentUser, useExpireSession } from "../lib/session.ts";
import { useDevWorkbench } from "../lib/use-dev-workbench.ts";

/**
 * 新一代双通道开发者工作台路由 `/dev`（2026-12-07 DW-01..DW-18；2026-12-10 T-0114 设计 1B §1）：
 * `beforeLoad` + 首行 `return null` 双重守卫确保 `prod` 面零开发接口请求；支持 `{ project, channel, session, sandbox }` 深链。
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
  const meId = me.data?.id ?? "";

  const [filter, setFilter] = useState<WorkbenchFilter>("all");
  const [createOpen, setCreateOpen] = useState(false);

  const wb = useDevWorkbench(search.project, isAdmin);
  const { selectedId, selectedRow } = wb;
  const channel = resolveDevChannel(search);

  const updateSearch = (next: DevWorkbenchSearch): void => {
    void navigate({ to: "/dev", search: next, replace: true });
  };

  const projectsLoaded = wb.projects.data !== null;
  useEffect(() => {
    if (!projectsLoaded || search.project === undefined) return;
    if (selectedId === null) updateSearch({});
    else if (search.project !== selectedId) {
      updateSearch({
        project: selectedId,
        ...(search.channel !== undefined ? { channel: search.channel } : {}),
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅在工程清单就绪与请求工程编号变化时校准 URL
  }, [projectsLoaded, search.project, selectedId]);

  return (
    <>
      <PageHeader
        title="开发工作台"
        description="双通道探索问答与沙盒工位一体化闭环"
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
                    selectedQueueOpenCount={countOpenQueueTasks(wb)}
                    filter={filter}
                    onFilterChange={setFilter}
                    onSelect={(id) =>
                      updateSearch({
                        project: id,
                        ...(search.channel !== undefined ? { channel: search.channel } : {}),
                      })
                    }
                  />
                </div>

                {selectedRow !== null ? (
                  <DevFocusColumn
                    row={selectedRow}
                    wb={wb}
                    meId={meId}
                    isSystemAdmin={isAdmin}
                    channel={channel}
                    search={search}
                    updateSearch={updateSearch}
                    onSessionExpired={() => expire()}
                  />
                ) : null}
              </div>
            )}
          </>
        ) : null}
      </PageBody>

      {createOpen ? (
        <CreateProjectDialog
          onClose={() => setCreateOpen(false)}
          onCreated={(project) => {
            setCreateOpen(false);
            wb.recordCreatedProject(project);
            updateSearch({ project: project.id });
          }}
          onSessionExpired={() => {
            setCreateOpen(false);
            expire();
          }}
        />
      ) : null}
    </>
  );
}
