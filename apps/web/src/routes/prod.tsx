import { Button, PageBody, PageHeader, buttonClass } from "@nexus/ui-kit";
import { Link, createFileRoute, useNavigate } from "@tanstack/react-router";
import { LayoutGrid, RefreshCw } from "lucide-react";
import { useEffect, useRef } from "react";
import { AdminRequired } from "../components/admin-required.tsx";
import { BackupOpsPanel } from "../components/backup/backup-ops-panel.tsx";
import { DrOpsPanel } from "../components/dr-extension/dr-ops-panel.tsx";
import { UptimeStatusPanel } from "../components/dr-extension/uptime-status-panel.tsx";
import { ProdAppsPanel } from "../components/portal/prod-apps-panel.tsx";
import { ProdShortcuts } from "../components/portal/prod-shortcuts.tsx";
import { parseProdSearch, type ProdSearch } from "../lib/project-acl.ts";
import { useCurrentUser, useExpireSession } from "../lib/session.ts";
import { useAdministeredProjects } from "../lib/use-administered-projects.ts";
import { useBackupOps } from "../lib/use-backup.ts";
import { useDrOps, useExtensionCapabilities, useUptimeStatus } from "../lib/use-dr-extension.ts";
import { useProdAdminApps } from "../lib/use-portal.ts";

export const Route = createFileRoute("/prod")({
  validateSearch: (search: Record<string, unknown>): ProdSearch => parseProdSearch(search),
  head: () => ({ meta: [{ title: "生产管理台 · nexus" }] }),
  component: ProdRoute,
});

/**
 * 生产管理台 `/prod`（AP-14；2026-12-07 W2-P2-FE；2026-12-10 T-0116 设计 2A §8.1.3）：
 * - 系统管理员：完整渲染快捷导航、全量工程应用入口与访问授权、备份运维、异地容灾与存活监控；
 * - 非系统管理员的工程管理员：仅挂载 `<ProdAppsPanel>`（所辖工程子集），零请求给备份/容灾/存活等平台底座接口；
 * - 纯普通用户：渲染 `<AdminRequired>` 挡板卡，发出零条管理请求。
 */
function ProdRoute() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  const me = useCurrentUser();
  const administered = useAdministeredProjects();

  const clearFocus = (): void => {
    if (search.project !== undefined) {
      void navigate({ to: "/prod", search: {}, replace: true });
    }
  };

  if (me.data === undefined || (!me.data.isAdmin && administered.loading)) {
    return (
      <>
        <PageHeader title="生产管理台" />
        <PageBody>
          <p className="text-ink-2">正在确认身份……</p>
        </PageBody>
      </>
    );
  }

  if (me.data.isAdmin) {
    return <SystemAdminProdPage focusProjectId={search.project} onClearFocus={clearFocus} />;
  }

  if (administered.hasAnyAdministeredProject) {
    return <ProjectAdminProdPage focusProjectId={search.project} onClearFocus={clearFocus} />;
  }

  return <AdminRequired title="生产管理台" />;
}

function ProjectAdminProdPage({
  focusProjectId,
  onClearFocus,
}: {
  focusProjectId: string | undefined;
  onClearFocus: () => void;
}) {
  const expire = useExpireSession();
  const model = useProdAdminApps();

  return (
    <>
      <PageHeader
        title="生产管理台"
        description="管理您所辖工程的应用卡片与访问授权"
        actions={
          <>
            <Link to="/apps" className={buttonClass({ variant: "secondary", size: "sm" })}>
              <LayoutGrid />
              应用大厅
            </Link>
            <Button variant="ghost" size="icon-sm" aria-label="刷新" onClick={model.refresh}>
              <RefreshCw />
            </Button>
          </>
        }
      />
      <PageBody wide>
        <ProdAppsPanel
          model={model}
          isSystemAdmin={false}
          focusProjectId={focusProjectId}
          onClearFocus={onClearFocus}
          onSessionExpired={() => expire()}
        />
      </PageBody>
    </>
  );
}

function SystemAdminProdPage({
  focusProjectId,
  onClearFocus,
}: {
  focusProjectId: string | undefined;
  onClearFocus: () => void;
}) {
  const expire = useExpireSession();
  const model = useProdAdminApps();
  const backup = useBackupOps(model.apps);
  const extensions = useExtensionCapabilities();
  const dr = useDrOps(backup.nameIndex, extensions.drEnabled);
  const uptime = useUptimeStatus(extensions.uptimeEnabled);
  const refreshDr = dr.refresh;

  // 本地备份刚收场时若已启用异地容灾，自动刷新容灾状态以即时亮出待推送提醒（规格 DR-09、DR-19）。
  const prevBackupRunningRef = useRef(backup.isRunning);
  useEffect(() => {
    const wasRunning = prevBackupRunningRef.current;
    prevBackupRunningRef.current = backup.isRunning;
    if (wasRunning && !backup.isRunning && extensions.drEnabled) {
      refreshDr();
    }
  }, [backup.isRunning, extensions.drEnabled, refreshDr]);

  const refreshAll = (): void => {
    model.refresh();
    backup.refresh();
    extensions.refresh();
    if (extensions.drEnabled) dr.refresh();
    if (extensions.uptimeEnabled) uptime.refresh();
  };

  return (
    <>
      <PageHeader
        title="生产管理台"
        description="全部工程运行态、应用入口元数据、零组授权告警与备份运维"
        actions={
          <>
            <Link to="/apps" className={buttonClass({ variant: "secondary", size: "sm" })}>
              <LayoutGrid />
              应用大厅
            </Link>
            <Button variant="ghost" size="icon-sm" aria-label="刷新" onClick={refreshAll}>
              <RefreshCw />
            </Button>
          </>
        }
      />
      <PageBody wide>
        <ProdShortcuts />
        <ProdAppsPanel
          model={model}
          isSystemAdmin={true}
          focusProjectId={focusProjectId}
          onClearFocus={onClearFocus}
          onSessionExpired={() => expire()}
        />
        <BackupOpsPanel model={backup} />
        {extensions.drEnabled ? <DrOpsPanel model={dr} /> : null}
        {extensions.uptimeEnabled ? <UptimeStatusPanel model={uptime} /> : null}
      </PageBody>
    </>
  );
}
