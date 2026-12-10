import { StatusBadge, buttonClass } from "@nexus/ui-kit";
import { Link } from "@tanstack/react-router";
import { ExternalLink, MessageSquarePlus, SlidersHorizontal } from "lucide-react";
import { portalDisplayName, portalHealthInfo, type PortalApp } from "../../lib/portal.ts";
import { formatLocalTime } from "../../lib/time.ts";
import { PortalIcon } from "./portal-icon.tsx";

/**
 * 应用大厅单张应用卡片（AP-13；2026-12-07 W2-P2-FE；2026-12-10 T-0116 设计 2A §8.1.3）。
 * 展示图标/头像字、显示名（空则短名）、健康 StatusBadge、简介、运行版本与发布时间；
 * 对系统管理员与本工程管理员额外提供「管理访问与入口」快捷深链直达 `/prod?project=<id>`。
 */
export function PortalAppCard({ app, canManage = false }: { app: PortalApp; canManage?: boolean }) {
  const title = portalDisplayName(app);
  const health = portalHealthInfo(app.health);
  const showSlug = app.displayName !== "" && app.displayName !== app.slug;

  return (
    <li className="flex flex-col justify-between gap-4 rounded-card border border-border bg-card p-5 shadow-soft">
      <div className="space-y-3">
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <PortalIcon
              icon={app.icon}
              avatar={app.avatar}
              displayName={app.displayName}
              slug={app.slug}
            />
            <div className="min-w-0">
              <h2 className="truncate text-body font-semibold text-foreground">{title}</h2>
              {showSlug ? (
                <p className="truncate font-mono text-caption text-ink-3">{app.slug}</p>
              ) : null}
            </div>
          </div>
          <StatusBadge tone={health.tone} className="shrink-0">
            {health.label}
          </StatusBadge>
        </div>

        {app.description !== "" ? (
          <p className="line-clamp-2 text-ui text-ink-2">{app.description}</p>
        ) : null}

        {app.runningVersion !== "" || app.deployedAt !== "" ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-ink-3">
            {app.runningVersion !== "" ? (
              <span className="font-mono tabular-nums">版本 {app.runningVersion}</span>
            ) : null}
            {app.deployedAt !== "" ? (
              <time
                dateTime={app.deployedAt}
                title={app.deployedAt}
                className="font-mono tabular-nums"
              >
                {formatLocalTime(app.deployedAt)}
              </time>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-2 pt-1">
        <a
          href={app.entryUrl}
          target="_blank"
          rel="noopener noreferrer"
          className={buttonClass({ variant: "default", size: "sm" })}
        >
          打开应用
          <ExternalLink />
        </a>
        <Link
          to="/my-feedback"
          search={{ projectId: app.projectId }}
          className={buttonClass({ variant: "secondary", size: "sm" })}
        >
          <MessageSquarePlus />
          提意见
        </Link>
        {canManage ? (
          <Link
            to="/prod"
            search={{ project: app.projectId }}
            className={buttonClass({ variant: "ghost", size: "sm" })}
          >
            <SlidersHorizontal />
            管理访问与入口
          </Link>
        ) : null}
      </div>
    </li>
  );
}
