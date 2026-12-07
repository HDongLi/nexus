import { Button, InlineCode, ItemList, Notice, Panel, StatusBadge } from "@nexus/ui-kit";
import { Link } from "@tanstack/react-router";
import { LayoutGrid, SlidersHorizontal } from "lucide-react";
import { useState } from "react";
import { portalDisplayName, portalHealthInfo, type ProdAdminApp } from "../../lib/portal.ts";
import { formatLocalTime } from "../../lib/time.ts";
import type { ProdAdminAppsModel } from "../../lib/use-portal.ts";
import { PortalIcon } from "./portal-icon.tsx";
import { ProdEntryDialog } from "./prod-entry-dialog.tsx";

function ProdAdminAppRow({
  app,
  onEdit,
}: {
  app: ProdAdminApp;
  onEdit: (app: ProdAdminApp) => void;
}) {
  const title = portalDisplayName(app);
  const health = app.deployed
    ? portalHealthInfo(app.authority?.health ?? "unknown")
    : portalHealthInfo("not_deployed");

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
                  <Link
                    to="/groups"
                    className="text-caption font-medium text-primary underline-offset-4 hover:underline"
                  >
                    前往用户组授权
                  </Link>
                </>
              ) : (
                <span className="text-caption text-ink-3">
                  已授权 {String(app.groupCount)} 个用户组
                </span>
              )}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center justify-end md:pt-0.5">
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
 * 生产管理台「应用与入口管理」面板（AP-14；设计 P2「生产管理台页」，2026-12-07 W2-P2-FE）。
 * 聚合全部工程的部署状态、权威服务器、健康态、运行版本、授权组数与零组授权告警，
 * 并通过编辑对话框维护七键入口元数据与两步确认恢复默认。
 */
export function ProdAppsPanel({ model }: { model: ProdAdminAppsModel }) {
  const [editing, setEditing] = useState<ProdAdminApp | null>(null);
  const { apps } = model;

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
              <ProdAdminAppRow key={app.projectId} app={app} onEdit={setEditing} />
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
    </Panel>
  );
}
