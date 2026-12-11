import { Button, InlineCode, ItemList, Notice, Panel, StatusBadge } from "@nexus/ui-kit";
import { Link } from "@tanstack/react-router";
import { LayoutGrid, Shield, SlidersHorizontal } from "lucide-react";
import { useMemo, useState } from "react";
import { portalDisplayName, portalHealthInfo, type ProdAdminApp } from "../../lib/portal.ts";
import { formatProdAccessSummary } from "../../lib/project-acl.ts";
import { formatLocalTime } from "../../lib/time.ts";
import type { ProdAdminAppsModel } from "../../lib/use-portal.ts";
import { PortalIcon } from "./portal-icon.tsx";
import { ProdEntryDialog } from "./prod-entry-dialog.tsx";
import { ProdProjectAccessSheet } from "./prod-project-access-sheet.tsx";

function ProdAdminAppRow({
  app,
  isSystemAdmin,
  onAccess,
  onEdit,
}: {
  app: ProdAdminApp;
  isSystemAdmin: boolean;
  onAccess: (app: ProdAdminApp) => void;
  onEdit: (app: ProdAdminApp) => void;
}) {
  const title = portalDisplayName(app);
  const health = app.deployed
    ? portalHealthInfo(app.authority?.health ?? "unknown")
    : portalHealthInfo("not_deployed");
  const coverageSummary = formatProdAccessSummary(app.groupCount, app.directUserCount);

  return (
    <li className="rounded-card border border-border bg-card p-4">
      <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <PortalIcon
            icon={app.entry.icon}
            avatar={app.avatar}
            displayName={app.displayName}
            slug={app.slug}
          />
          <div className="min-w-0 flex-1 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="truncate text-body font-semibold text-foreground">{title}</span>
              <span className="truncate font-mono text-caption text-ink-3">{app.slug}</span>
              <StatusBadge tone={health.tone}>{health.label}</StatusBadge>
              <StatusBadge tone={app.entry.published ? "ok" : "neutral"}>
                {app.entry.published ? "已上架" : "未上架"}
              </StatusBadge>
              {app.entry.category !== "" ? (
                <StatusBadge tone="neutral">{app.entry.category}</StatusBadge>
              ) : null}
            </div>

            {app.entry.description !== "" ? (
              <p className="text-ui text-ink-2">{app.entry.description}</p>
            ) : null}

            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-caption text-ink-3">
              <span className="inline-flex min-w-0 flex-wrap items-center gap-1.5">
                <span>入口</span>
                <InlineCode className="whitespace-normal break-all">
                  {app.resolvedEntryUrl}
                </InlineCode>
              </span>
              <span>{app.entry.entryMode === "external" ? "外部链接" : "同源子路径"}</span>
              <span className="tabular-nums">排序 {app.entry.sortOrder}</span>
              {app.authority !== null ? (
                <>
                  <span>服务器 {app.authority.serverName}</span>
                  {app.authority.runningVersion !== "" ? (
                    <span className="font-mono tabular-nums">
                      版本 {app.authority.runningVersion}
                    </span>
                  ) : null}
                  {app.authority.deployedAt !== "" ? (
                    <time
                      dateTime={app.authority.deployedAt}
                      title={app.authority.deployedAt}
                      className="font-mono tabular-nums"
                    >
                      发布于 {formatLocalTime(app.authority.deployedAt)}
                    </time>
                  ) : null}
                </>
              ) : (
                <span>尚未部署到启用服务器</span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {app.zeroGroupWarning ? (
                <>
                  <StatusBadge tone="warn">零组授权（普通用户不可见）</StatusBadge>
                  {isSystemAdmin ? (
                    <Link
                      to="/groups"
                      className="text-caption font-medium text-primary underline-offset-4 hover:underline"
                    >
                      前往用户组授权
                    </Link>
                  ) : null}
                  <span className="text-caption text-ink-3">{coverageSummary}</span>
                </>
              ) : (
                <span className="text-caption text-ink-3">{coverageSummary}</span>
              )}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 md:pt-0.5">
          <Button variant="secondary" size="sm" onClick={() => onAccess(app)}>
            <Shield />
            访问授权
          </Button>
          <Button variant="secondary" size="sm" onClick={() => onEdit(app)}>
            <SlidersHorizontal />
            编辑入口
          </Button>
        </div>
      </div>
    </li>
  );
}

/**
 * 生产管理台「应用与入口管理」面板（AP-14；2026-12-07 W2-P2-FE；2026-12-10 T-0116 设计 2A §8.1.3）。
 * 展示「访问组 + 直接用户」覆盖摘要与零覆盖告警，提供每行「访问授权」与「编辑入口」抽屉/对话框。
 */
export function ProdAppsPanel({
  model,
  isSystemAdmin = true,
  focusProjectId,
  onClearFocus,
  onSessionExpired,
}: {
  model: ProdAdminAppsModel;
  isSystemAdmin?: boolean;
  focusProjectId?: string | undefined;
  onClearFocus?: () => void;
  onSessionExpired: () => void;
}) {
  const [editing, setEditing] = useState<ProdAdminApp | null>(null);
  const [accessingId, setAccessingId] = useState<string | null>(null);
  const { apps } = model;

  const activeAccessApp = useMemo(() => {
    if (apps === undefined) return null;
    const targetId = accessingId ?? focusProjectId;
    if (targetId === undefined || targetId === null) return null;
    return apps.find((item) => item.projectId === targetId) ?? null;
  }, [apps, accessingId, focusProjectId]);

  const closeAccess = (): void => {
    setAccessingId(null);
    onClearFocus?.();
  };

  return (
    <Panel title="生产应用与入口管理" icon={<LayoutGrid />} aria-label="生产应用与入口管理">
      <div className="space-y-4">
        {model.listFailure !== null ? (
          <Notice tone="error" title="生产应用清单拉取失败" requestId={model.listFailure.requestId}>
            {model.listFailure.detail}
          </Notice>
        ) : null}

        {model.pending ? <p className="text-ink-2">正在加载生产应用……</p> : null}

        {apps !== undefined && apps.length === 0 ? (
          <p className="text-ink-2">
            还没有登记任何工程。前往工程页创建并完成部署后，即可在这里统一管理入口与上架状态。
          </p>
        ) : null}

        {apps !== undefined && apps.length > 0 ? (
          <ItemList aria-label="生产应用清单" className="space-y-3">
            {apps.map((app) => (
              <ProdAdminAppRow
                key={app.projectId}
                app={app}
                isSystemAdmin={isSystemAdmin}
                onAccess={(target) => setAccessingId(target.projectId)}
                onEdit={setEditing}
              />
            ))}
          </ItemList>
        ) : null}
      </div>

      {editing !== null ? (
        <ProdEntryDialog
          app={editing}
          onSave={model.saveEntry}
          onReset={model.resetEntry}
          onClose={() => setEditing(null)}
        />
      ) : null}

      {activeAccessApp !== null ? (
        <ProdProjectAccessSheet
          key={activeAccessApp.projectId}
          app={activeAccessApp}
          onSaved={model.syncProjectAccess}
          onClose={closeAccess}
          onSessionExpired={() => {
            closeAccess();
            onSessionExpired();
          }}
        />
      ) : null}
    </Panel>
  );
}
