import { Button, StatusBadge, buttonClass, cn } from "@nexus/ui-kit";
import { Link } from "@tanstack/react-router";
import { ExternalLink, MessageSquarePlus, SlidersHorizontal } from "lucide-react";
import {
  portalDisplayName,
  portalHealthDotClass,
  portalHealthInfo,
  type PortalApp,
} from "../../lib/portal.ts";
import { PortalIcon } from "./portal-icon.tsx";

/**
 * 应用大厅单张去工程噪音紧凑应用卡片（AP-13；2026-12-11 T-0124 设计 §4.6）：
 * 正面彻底移除英文 slug 副标题、runningVersion 与 deployedAt 时间戳；
 * 主点击在壳内沉浸舞台打开（`/apps?open=<id>`），右侧提供提意见抽屉、新标签打开与管理员入口设置图标。
 */
export function PortalAppCard({
  app,
  canManage = false,
  onFeedback,
}: {
  app: PortalApp;
  canManage?: boolean;
  onFeedback: (app: PortalApp) => void;
}) {
  const title = portalDisplayName(app);
  const health = portalHealthInfo(app.health);

  return (
    <li className="flex flex-col justify-between gap-3 rounded-card border border-border bg-card p-4 shadow-soft">
      <div className="space-y-2.5">
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <PortalIcon
              icon={app.icon}
              avatar={app.avatar}
              displayName={app.displayName}
              slug={app.slug}
            />
            <div className="min-w-0">
              <h2 className="truncate text-body font-semibold text-foreground">
                <Link
                  to="/apps"
                  search={{ open: app.projectId }}
                  className="rounded-control outline-none transition-colors hover:text-primary focus-visible:underline"
                >
                  {title}
                </Link>
              </h2>
              {app.category !== "" ? (
                <p className="truncate text-caption text-ink-3">{app.category}</p>
              ) : null}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <span
              aria-hidden="true"
              title={`${health.label}：${health.detail}`}
              className={cn("size-2 shrink-0 rounded-full", portalHealthDotClass(app.health))}
            />
            <StatusBadge tone={health.tone} className="shrink-0">
              {health.label}
            </StatusBadge>
          </div>
        </div>

        {app.description !== "" ? (
          <p className="line-clamp-2 text-ui text-ink-2">{app.description}</p>
        ) : null}
      </div>

      <div className="flex items-center justify-between gap-2 pt-1">
        <Link
          to="/apps"
          search={{ open: app.projectId }}
          className={buttonClass({ variant: "secondary", size: "sm" })}
        >
          打开应用
        </Link>

        <div className="flex shrink-0 items-center gap-1">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="提意见"
            title="提意见"
            onClick={() => onFeedback(app)}
          >
            <MessageSquarePlus />
          </Button>
          <a
            href={app.entryUrl}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="新标签打开"
            title="新标签打开"
            className={buttonClass({ variant: "ghost", size: "icon-sm" })}
          >
            <ExternalLink />
          </a>
          {canManage ? (
            <Link
              to="/prod"
              search={{ project: app.projectId }}
              aria-label="入口设置"
              title="入口设置"
              className={buttonClass({ variant: "ghost", size: "icon-sm" })}
            >
              <SlidersHorizontal />
            </Link>
          ) : null}
        </div>
      </div>
    </li>
  );
}
