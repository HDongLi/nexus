import { Button, Dialog, InlineCode, Notice, StatusBadge } from "@nexus/ui-kit";
import type { Explanation } from "../../lib/failure.ts";
import {
  formatExpectedNext,
  stalkerDirectionLabel,
  stalkerStateLabel,
  stalkerStateTone,
  type StalkerItem,
  type StalkerStep,
} from "../../lib/stalker.ts";
import { formatLocalTime } from "../../lib/time.ts";

export interface StalkerStepsDrawerProps {
  item: StalkerItem | undefined;
  steps: readonly StalkerStep[];
  pending: boolean;
  failure: Explanation | null;
  onClose: () => void;
}

/**
 * 事项五元组守卫状态与完整言行步轨迹右侧抽屉（2026-12-11 T-0122，设计 3A §3.4 & 3B §5.2）。
 */
export function StalkerStepsDrawer({
  item,
  steps,
  pending,
  failure,
  onClose,
}: StalkerStepsDrawerProps) {
  return (
    <Dialog
      title={item !== undefined ? `言行步轨迹 · ${item.title}` : "言行步轨迹"}
      description={
        item !== undefined ? `关联键 ${item.correlationKey}` : "正在读取事项五元组与步进轨迹"
      }
      onClose={onClose}
      className="my-0 mr-0 ml-auto max-h-dvh max-w-lg p-2 sm:p-4"
      footer={
        <Button variant="secondary" onClick={onClose}>
          关闭
        </Button>
      }
    >
      <div className="space-y-4">
        {failure !== null ? (
          <Notice tone="error" title={failure.title} requestId={failure.requestId}>
            {failure.detail}
          </Notice>
        ) : null}

        {pending && item === undefined ? (
          <p className="text-ink-2">正在加载事项轨迹详情……</p>
        ) : null}

        {item !== undefined ? (
          <div className="space-y-2 rounded-control border border-border bg-fill p-3.5">
            <div className="flex flex-wrap items-center gap-2">
              <StatusBadge tone={stalkerStateTone(item)}>
                当前：{stalkerStateLabel(item.matrixState)}
              </StatusBadge>
              <span className="font-mono text-caption text-ink-3">
                k={String(item.queryStreak)}/2 · h={String(item.hopCount)}/{String(item.maxHops)}
              </span>
            </div>
            <p className="text-ink-2">
              当前球权：{item.ballLabel}；法定下句：{formatExpectedNext(item.expectedNext)}
            </p>
            {item.breachedAt !== null ? (
              <p className="font-mono text-caption text-destructive">
                违约时间锁死：{formatLocalTime(item.breachedAt)}
              </p>
            ) : item.deadlineAt !== null ? (
              <p className="font-mono text-caption text-ink-3">
                当前死线：{formatLocalTime(item.deadlineAt)}
              </p>
            ) : null}
          </div>
        ) : null}

        {steps.length > 0 ? (
          <ol aria-label="言行步轨迹序列" className="space-y-2.5">
            {steps.map((step, index) => (
              <li
                key={step.id}
                className="space-y-1.5 rounded-card border border-border bg-card p-3.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <InlineCode className="text-caption">#{String(index + 1)}</InlineCode>
                    <span className="font-medium text-foreground">
                      {step.fromState === null
                        ? `开卷 → ${stalkerStateLabel(step.toState)}`
                        : `${stalkerStateLabel(step.fromState)} → ${stalkerStateLabel(step.toState)}`}
                    </span>
                    <span className="text-caption text-ink-3">
                      {stalkerDirectionLabel(step.direction)}
                    </span>
                  </div>
                  <time dateTime={step.occurredAt} className="font-mono text-caption text-ink-3">
                    {formatLocalTime(step.occurredAt)}
                  </time>
                </div>
                <p className="break-words text-ink-2">{step.summary}</p>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-ink-3">
                  <span>球权：{step.ballLabel}</span>
                  <span className="font-mono">
                    k={String(step.queryStreak)} · h={String(step.hopCount)}
                  </span>
                </div>
              </li>
            ))}
          </ol>
        ) : !pending && failure === null ? (
          <p className="text-ink-2">该事项暂无可展示的言行步轨迹记录。</p>
        ) : null}
      </div>
    </Dialog>
  );
}
