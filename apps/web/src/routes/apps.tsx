import { Button, Notice, PageBody, PageHeader, Panel, buttonClass } from "@nexus/ui-kit";
import { Link, createFileRoute, useNavigate } from "@tanstack/react-router";
import { Eye, EyeOff, RefreshCw, SlidersHorizontal } from "lucide-react";
import { PortalAppCard } from "../components/portal/portal-app-card.tsx";
import { appsSearchFrom, isForbiddenSearch } from "../lib/portal.ts";
import { useAdministeredProjects } from "../lib/use-administered-projects.ts";
import { usePortalAppsPage } from "../lib/use-portal.ts";

export const Route = createFileRoute("/apps")({
  validateSearch: (search: Record<string, unknown>) => appsSearchFrom(search),
  head: () => ({ meta: [{ title: "应用大厅 · nexus" }] }),
  component: AppsPortalPage,
});

/**
 * 应用大厅页 `/apps`（AP-13；设计 P2「应用大厅页」，2026-12-07 W2-P2-FE）。
 * 所有已登录用户均可访问：展示可见、已部署生效且上架的应用卡片，支持新标签直达应用与带 projectId
 * 联动跳转 `/my-feedback`；管理员可切换普通用户视角预览（同源 nx_as_user=1 cookie）并直达 `/prod`。
 */
function AppsPortalPage() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  const model = usePortalAppsPage();
  const administered = useAdministeredProjects();
  const canOpenProd = model.isAdmin || administered.hasAnyAdministeredProject;
  const showForbidden = isForbiddenSearch(search);

  const dismissForbidden = (): void => {
    void navigate({ to: "/apps", search: {}, replace: true });
  };

  const previewButtonLabel = model.asUserPreview ? "退出普通用户预览" : "普通用户视角预览";

  return (
    <>
      <PageHeader
        title="应用大厅"
        description="你有权访问的已上线应用"
        actions={
          <>
            {model.isAdmin ? (
              <Button
                variant={model.asUserPreview ? "default" : "secondary"}
                size="sm"
                aria-pressed={model.asUserPreview}
                className="hidden sm:inline-flex"
                onClick={() => model.toggleAsUserPreview(!model.asUserPreview)}
              >
                {model.asUserPreview ? <EyeOff /> : <Eye />}
                {previewButtonLabel}
              </Button>
            ) : null}
            {canOpenProd ? (
              <Link
                to="/prod"
                className={buttonClass(
                  { variant: "secondary", size: "sm" },
                  "hidden sm:inline-flex",
                )}
              >
                <SlidersHorizontal />
                生产管理台
              </Link>
            ) : null}
            <Button variant="ghost" size="icon-sm" aria-label="刷新" onClick={model.refresh}>
              <RefreshCw />
            </Button>
          </>
        }
      />
      <PageBody wide>
        {canOpenProd ? (
          <div className="flex flex-wrap items-center gap-2 sm:hidden">
            {model.isAdmin ? (
              <Button
                variant={model.asUserPreview ? "default" : "secondary"}
                size="sm"
                aria-pressed={model.asUserPreview}
                onClick={() => model.toggleAsUserPreview(!model.asUserPreview)}
              >
                {model.asUserPreview ? <EyeOff /> : <Eye />}
                {previewButtonLabel}
              </Button>
            ) : null}
            <Link to="/prod" className={buttonClass({ variant: "secondary", size: "sm" })}>
              <SlidersHorizontal />
              生产管理台
            </Link>
          </div>
        ) : null}

        {showForbidden ? (
          <Notice tone="info" title="没有访问权限">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>你没有访问那个应用的权限；如需使用请联系管理员授权。</span>
              <Button variant="ghost" size="sm" onClick={dismissForbidden}>
                知道了
              </Button>
            </div>
          </Notice>
        ) : null}

        {model.asUserPreview ? (
          <Notice tone="info" title="当前正以普通用户视角预览托管应用">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>
                已写入同源普通用户视角预览标记，通过边缘代理打开托管应用时将以普通用户角色生效；对当前管理会话无影响。
              </span>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => model.toggleAsUserPreview(false)}
              >
                退出预览
              </Button>
            </div>
          </Notice>
        ) : null}

        {model.listFailure !== null ? (
          <Notice tone="error" title="应用清单拉取失败" requestId={model.listFailure.requestId}>
            {model.listFailure.detail}
          </Notice>
        ) : null}

        {model.pending ? (
          <Panel>
            <p className="text-ink-2">正在加载可用应用……</p>
          </Panel>
        ) : null}

        {model.apps !== undefined && model.apps.length === 0 ? (
          <Panel>
            <div className="space-y-2 py-6 text-center">
              <p className="text-body font-medium text-foreground">还没有可用的应用</p>
              <p className="text-ui text-ink-2">
                {canOpenProd
                  ? "工程完成部署并在生产管理台保持上架状态后会自动出现在这里，可前往生产管理台查看所辖工程。"
                  : "当前还没有已上线且对你开放的应用。如需使用，请联系管理员将你加入对应访问名单。"}
              </p>
              {canOpenProd ? (
                <div className="pt-2">
                  <Link to="/prod" className={buttonClass({ variant: "secondary", size: "sm" })}>
                    前往生产管理台
                  </Link>
                </div>
              ) : null}
            </div>
          </Panel>
        ) : null}

        {model.apps !== undefined && model.apps.length > 0 ? (
          <ul
            aria-label="应用清单"
            className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3"
          >
            {model.apps.map((app) => (
              <PortalAppCard
                key={app.projectId}
                app={app}
                canManage={model.isAdmin || administered.isProjectAdminOf(app.projectId)}
              />
            ))}
          </ul>
        ) : null}
      </PageBody>
    </>
  );
}
