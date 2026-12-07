import { Button, PageBody, PageHeader, buttonClass } from "@nexus/ui-kit";
import { Link, createFileRoute } from "@tanstack/react-router";
import { LayoutGrid, RefreshCw } from "lucide-react";
import { useEffect, useRef } from "react";
import { AdminRequired } from "../components/admin-required.tsx";
import { BackupOpsPanel } from "../components/backup/backup-ops-panel.tsx";
import { DrOpsPanel } from "../components/dr-extension/dr-ops-panel.tsx";
import { UptimeStatusPanel } from "../components/dr-extension/uptime-status-panel.tsx";
import { ProdAppsPanel } from "../components/portal/prod-apps-panel.tsx";
import { ProdShortcuts } from "../components/portal/prod-shortcuts.tsx";
import { useBackupOps } from "../lib/use-backup.ts";
import { useDrOps, useExtensionCapabilities, useUptimeStatus } from "../lib/use-dr-extension.ts";
import { useProdAdminApps } from "../lib/use-portal.ts";
import { useCurrentUser } from "../lib/session.ts";

export const Route = createFileRoute("/prod")({
  head: () => ({ meta: [{ title: "生产管理台 · nexus" }] }),
  component: ProdRoute,
});

/**
 * 生产管理台 `/prod`（AP-14；设计 P2「生产管理台页」，2026-12-07 W2-P2-FE）。
 * 管理员访问闸与 settings.tsx / people.tsx 一致：非管理员直接渲染 AdminRequired 挡板卡，
 * 不挂载 ProdPage，保证零管理请求发出。
 */
function ProdRoute() {
  const me = useCurrentUser();
  if (me.data === undefined) {
    return (
      <>
        <PageHeader title="生产管理台" />
        <PageBody>
          <p className="text-ink-2">正在确认身份……</p>
        </PageBody>
      </>
    );
  }
  if (!me.data.isAdmin) return <AdminRequired title="生产管理台" />;
  return <ProdPage />;
}

function ProdPage() {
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
        <ProdAppsPanel model={model} />
        <BackupOpsPanel model={backup} />
        {extensions.drEnabled ? <DrOpsPanel model={dr} /> : null}
        {extensions.uptimeEnabled ? <UptimeStatusPanel model={uptime} /> : null}
      </PageBody>
    </>
  );
}
