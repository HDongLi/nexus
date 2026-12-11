import {
  Button,
  PageBody,
  PageHeader,
  Panel,
  ShellNavToggle,
  buttonClass,
  cn,
} from "@nexus/ui-kit";
import { Link } from "@tanstack/react-router";
import { ArrowLeft, ExternalLink, MessageSquarePlus, SlidersHorizontal } from "lucide-react";
import {
  portalDisplayName,
  portalHealthDotClass,
  portalHealthInfo,
  type PortalApp,
} from "../../lib/portal.ts";
import { PortalIcon } from "./portal-icon.tsx";

/**
 * 壳内全幅沉浸应用舞台（`/apps?open=<projectId>`，AP-13；2026-12-11 T-0124 设计 §4.1）：
 * 外层 `flex h-dvh flex-col overflow-hidden bg-background` 零外边距，杜绝双滚动条；
 * 顶栏提供窄屏侧栏开关、返回大厅、应用标识、就地提意见（锁定当前应用，绝不卸载 `<iframe />`）、管理员入口设置与新标签打开。
 */
export function PortalStageView({
  app,
  canManage,
  onExitStage,
  onOpenFeedback,
}: {
  app: PortalApp;
  canManage: boolean;
  onExitStage: () => void;
  onOpenFeedback: () => void;
}) {
  const title = portalDisplayName(app);
  const health = portalHealthInfo(app.health);

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-background">
      <header
        aria-label="应用舞台工具条"
        className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border bg-surface px-3 md:px-4"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <ShellNavToggle />
          <Button
            variant="ghost"
            size="sm"
            aria-label="返回大厅"
            onClick={onExitStage}
            className="shrink-0 px-2"
          >
            <ArrowLeft />
            <span className="hidden sm:inline">返回大厅</span>
          </Button>
          <PortalIcon
            icon={app.icon}
            avatar={app.avatar}
            displayName={app.displayName}
            slug={app.slug}
            className="size-7 text-caption [&_svg]:size-4"
          />
          <h1 className="min-w-0 truncate text-ui font-semibold text-foreground">{title}</h1>
          <span
            role="img"
            aria-label={`健康状态：${health.label}`}
            title={`${health.label}：${health.detail}`}
            className={cn("size-2 shrink-0 rounded-full", portalHealthDotClass(app.health))}
          />
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <Button variant="secondary" size="sm" aria-label="就地提意见" onClick={onOpenFeedback}>
            <MessageSquarePlus />
            <span className="hidden sm:inline">就地提意见</span>
          </Button>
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
        </div>
      </header>

      <iframe
        key={app.projectId}
        src={app.entryUrl}
        title={title}
        className="min-h-0 w-full flex-1 border-0 bg-background"
      />
    </div>
  );
}

/** 无效或无权 `?open=<projectId>` 的页内回退提示卡（设计 §4.1.4）。 */
export function PortalStageFallback({ onExitStage }: { onExitStage: () => void }) {
  return (
    <>
      <PageHeader title="应用大厅" description="你有权访问的已上线应用" />
      <PageBody>
        <Panel>
          <div className="space-y-3 py-6 text-center">
            <p className="text-body font-medium text-foreground">
              找不到该应用，或你当前没有访问权限
            </p>
            <p className="text-ui text-ink-2">
              该应用可能尚未上线、已下架，或你当前不在它的访问授权名单中。
            </p>
            <div className="pt-1">
              <Button variant="secondary" size="sm" onClick={onExitStage}>
                <ArrowLeft />
                返回应用大厅
              </Button>
            </div>
          </div>
        </Panel>
      </PageBody>
    </>
  );
}
