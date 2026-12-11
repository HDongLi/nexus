import { Button, StatusBadge } from "@nexus/ui-kit";
import { resolveFeedbackAppName, type PortalFeedbackReminder } from "../../lib/portal-feedback.ts";
import type { PortalApp } from "../../lib/portal.ts";
import type { Project } from "../../lib/projects.ts";

/**
 * 应用大厅顶部「待我回应 / 近期办结」轻量提醒条（AP-13；2026-12-11 T-0124 设计 §4.2）：
 * 优先提醒 `status === "questioned"` 待回应项，点击「立即回应」直接在右侧抽屉展开该条对话；
 * 次优先提醒 7 天内未关闭的 `status === "done"` 办结摘要。
 */
export function PortalFeedbackStrip({
  reminder,
  portalApps,
  projects,
  onRespond,
  onInspectDone,
  onDismissDone,
}: {
  reminder: PortalFeedbackReminder | null;
  portalApps: readonly PortalApp[] | undefined;
  projects: readonly Project[] | undefined;
  onRespond: (feedbackId: string) => void;
  onInspectDone: (feedbackId: string) => void;
  onDismissDone: () => void;
}) {
  if (reminder === null) return null;
  const appName = resolveFeedbackAppName(reminder.target.projectId, portalApps, projects);

  if (reminder.kind === "questioned") {
    return (
      <section
        aria-label="待我回应提醒"
        className="rounded-card border border-border bg-card px-4 py-3 shadow-soft"
      >
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <StatusBadge tone="warn">待我回应</StatusBadge>
              <span className="text-ui font-medium text-foreground">
                你有 {String(reminder.count)} 条意见正在等待补充说明
              </span>
            </div>
            <p className="line-clamp-1 text-ui text-ink-2">
              {appName}：{reminder.promptText}
            </p>
          </div>
          <div className="shrink-0">
            <Button variant="default" size="sm" onClick={() => onRespond(reminder.target.id)}>
              立即回应
            </Button>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section
      aria-label="待我回应提醒"
      className="rounded-card border border-border bg-card px-4 py-3 shadow-soft"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <StatusBadge tone="ok">近期办结</StatusBadge>
          <span className="text-ui text-foreground">你在「{appName}」提交的意见已完结</span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button variant="secondary" size="sm" onClick={() => onInspectDone(reminder.target.id)}>
            查看详情
          </Button>
          <Button variant="ghost" size="sm" onClick={onDismissDone}>
            知道了
          </Button>
        </div>
      </div>
    </section>
  );
}
