import { Button, PageBody, PageHeader, Panel, buttonClass } from "@nexus/ui-kit";
import { Link, createFileRoute, useNavigate } from "@tanstack/react-router";
import { Eye, EyeOff, MessageSquarePlus, Plus, RefreshCw, SlidersHorizontal } from "lucide-react";
import { useMemo, useState } from "react";
import { PortalAppCard } from "../components/portal/portal-app-card.tsx";
import {
  PortalFeedbackDrawer,
  type FeedbackDrawerRequest,
} from "../components/portal/portal-feedback-drawer.tsx";
import { PortalFeedbackStrip } from "../components/portal/portal-feedback-strip.tsx";
import { PortalFilterBar } from "../components/portal/portal-filter-bar.tsx";
import {
  PortalFilteredEmptyPanel,
  PortalHallNotices,
  PortalNoAppsPanel,
} from "../components/portal/portal-hall-empty.tsx";
import { PortalStageFallback, PortalStageView } from "../components/portal/portal-stage-view.tsx";
import { CreateProjectDialog } from "../components/projects/create-project-dialog.tsx";
import { useFaceMode } from "../lib/face-mode.ts";
import { writeStoredPerspective } from "../lib/nav-perspective.ts";
import {
  appsSearchFrom,
  collectPortalCategoryTabs,
  filterPortalApps,
  isForbiddenSearch,
  samePortalCategoryFilter,
  type PortalCategoryFilter,
} from "../lib/portal.ts";
import { useExpireSession } from "../lib/session.ts";
import { useAdministeredProjects } from "../lib/use-administered-projects.ts";
import { useJumpToDevWorkbench } from "../lib/use-bridge-status.ts";
import { usePortalFeedback } from "../lib/use-portal-feedback.ts";
import { usePortalAppsPage } from "../lib/use-portal.ts";

export const Route = createFileRoute("/apps")({
  validateSearch: (search: Record<string, unknown>) => appsSearchFrom(search),
  head: () => ({ meta: [{ title: "应用大厅 · nexus" }] }),
  component: AppsPortalPage,
});

/**
 * 重置版用户主界面 `/apps`（AP-13；2026-12-11 T-0124 设计 §4）：
 * 承载壳内全幅沉浸舞台（`?open=<projectId>`）、待我回应轻量提醒条、右侧原位意见抽屉（`<iframe />` 保活）、
 * 企业业务域分组筛选搜索、去工程噪音紧凑卡片，以及对齐 C4 `E1-4` 的「新建我的工程」引导入口。
 */
function AppsPortalPage() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  const expire = useExpireSession();
  const faceMode = useFaceMode();
  const bridgeJump = useJumpToDevWorkbench();
  const model = usePortalAppsPage();
  const administered = useAdministeredProjects();

  const [query, setQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<PortalCategoryFilter>({ kind: "all" });
  const [drawerReq, setDrawerReq] = useState<FeedbackDrawerRequest | null>(null);
  const [createOpen, setCreateOpen] = useState(false);

  const feedback = usePortalFeedback(drawerReq !== null);
  const canOpenProd = model.isAdmin || administered.hasAnyAdministeredProject;
  const showCreateProject = faceMode !== "prod" || bridgeJump.canJumpToDev;
  const previewLabel = model.asUserPreview ? "退出普通用户预览" : "普通用户视角预览";

  const activeStageApp = useMemo(
    () =>
      search.open === undefined
        ? undefined
        : model.apps?.find((app) => app.projectId === search.open),
    [model.apps, search.open],
  );

  const categoryTabs = useMemo(() => collectPortalCategoryTabs(model.apps ?? []), [model.apps]);
  const effectiveFilter = useMemo<PortalCategoryFilter>(
    () =>
      categoryFilter.kind !== "all" &&
      !categoryTabs.some((tab) => samePortalCategoryFilter(tab.filter, categoryFilter))
        ? { kind: "all" }
        : categoryFilter,
    [categoryFilter, categoryTabs],
  );
  const filteredApps = useMemo(
    () =>
      model.apps === undefined ? undefined : filterPortalApps(model.apps, query, effectiveFilter),
    [effectiveFilter, model.apps, query],
  );

  const exitStage = (): void => {
    void navigate({ to: "/apps", search: {} });
  };

  const actionControls = (
    <>
      {showCreateProject ? (
        <Button
          variant="secondary"
          size="sm"
          disabled={faceMode === "prod" && bridgeJump.jumping}
          aria-busy={faceMode === "prod" && bridgeJump.jumping}
          onClick={() =>
            faceMode === "prod" ? void bridgeJump.jumpToDev("/dev") : setCreateOpen(true)
          }
        >
          <Plus />
          {faceMode === "prod" && bridgeJump.busy ? "正在前往工作台…" : "新建我的工程"}
        </Button>
      ) : null}
      <Button
        variant="secondary"
        size="sm"
        onClick={() => {
          feedback.resetSubmitBanner();
          setDrawerReq({ tab: "submit" });
        }}
      >
        <MessageSquarePlus />
        意见与互动
      </Button>
      {model.isAdmin ? (
        <Button
          variant={model.asUserPreview ? "default" : "secondary"}
          size="sm"
          aria-pressed={model.asUserPreview}
          onClick={() => model.toggleAsUserPreview(!model.asUserPreview)}
        >
          {model.asUserPreview ? <EyeOff /> : <Eye />}
          {previewLabel}
        </Button>
      ) : null}
      {canOpenProd ? (
        <Link to="/prod" className={buttonClass({ variant: "secondary", size: "sm" })}>
          <SlidersHorizontal />
          生产管理台
        </Link>
      ) : null}
    </>
  );

  const inStageMode = search.open !== undefined;
  const stageMissing = inStageMode && model.apps !== undefined && activeStageApp === undefined;

  return (
    <>
      {inStageMode && activeStageApp !== undefined ? (
        <PortalStageView
          app={activeStageApp}
          canManage={model.isAdmin || administered.isProjectAdminOf(activeStageApp.projectId)}
          onExitStage={exitStage}
          onOpenFeedback={() => {
            feedback.resetSubmitBanner();
            setDrawerReq({ tab: "submit", lockedProjectId: activeStageApp.projectId });
          }}
        />
      ) : stageMissing ? (
        <PortalStageFallback onExitStage={exitStage} />
      ) : (
        <>
          <PageHeader
            title="应用大厅"
            description="你有权访问的已上线应用"
            actions={
              <>
                <div className="hidden items-center gap-2 md:flex">{actionControls}</div>
                <Button variant="ghost" size="icon-sm" aria-label="刷新" onClick={model.refresh}>
                  <RefreshCw />
                </Button>
              </>
            }
          />
          <PageBody wide>
            <div className="flex flex-wrap items-center gap-2 md:hidden">{actionControls}</div>

            <PortalHallNotices
              bridgeFailure={bridgeJump.failure}
              showForbidden={isForbiddenSearch(search)}
              onDismissForbidden={() => void navigate({ to: "/apps", search: {}, replace: true })}
              asUserPreview={model.asUserPreview}
              onExitPreview={() => model.toggleAsUserPreview(false)}
              listFailure={model.listFailure}
            />

            <PortalFeedbackStrip
              reminder={feedback.reminder}
              portalApps={model.apps}
              projects={feedback.projects}
              onRespond={(id) => setDrawerReq({ tab: "mine", focusFeedbackId: id })}
              onInspectDone={(id) => setDrawerReq({ tab: "mine", focusFeedbackId: id })}
              onDismissDone={feedback.dismissDoneReminder}
            />

            {model.pending ? (
              <Panel>
                <p className="text-ink-2">正在加载可用应用……</p>
              </Panel>
            ) : null}

            {model.apps !== undefined && model.apps.length === 0 ? (
              <PortalNoAppsPanel canOpenProd={canOpenProd} />
            ) : null}

            {model.apps !== undefined && model.apps.length > 0 ? (
              <>
                <PortalFilterBar
                  query={query}
                  onQueryChange={setQuery}
                  tabs={categoryTabs}
                  activeFilter={effectiveFilter}
                  onFilterChange={setCategoryFilter}
                />

                {filteredApps !== undefined && filteredApps.length === 0 ? (
                  <PortalFilteredEmptyPanel
                    onClear={() => {
                      setQuery("");
                      setCategoryFilter({ kind: "all" });
                    }}
                  />
                ) : (
                  <ul
                    aria-label="应用清单"
                    className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3"
                  >
                    {(filteredApps ?? []).map((app) => (
                      <PortalAppCard
                        key={app.projectId}
                        app={app}
                        canManage={model.isAdmin || administered.isProjectAdminOf(app.projectId)}
                        onFeedback={(target) => {
                          feedback.resetSubmitBanner();
                          setDrawerReq({ tab: "submit", initialProjectId: target.projectId });
                        }}
                      />
                    ))}
                  </ul>
                )}
              </>
            ) : null}
          </PageBody>
        </>
      )}

      {drawerReq !== null ? (
        <PortalFeedbackDrawer
          request={drawerReq}
          feedback={feedback}
          portalApps={model.apps}
          onClose={() => setDrawerReq(null)}
        />
      ) : null}

      {createOpen ? (
        <CreateProjectDialog
          onClose={() => setCreateOpen(false)}
          onCreated={(project) => {
            setCreateOpen(false);
            writeStoredPerspective("dev");
            void navigate({ to: "/dev", search: { project: project.id } });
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
