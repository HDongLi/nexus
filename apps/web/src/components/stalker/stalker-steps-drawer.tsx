import { Button, Dialog, InlineCode, Notice, StatusBadge } from "@nexus/ui-kit";
import type { Explanation } from "../../lib/failure.ts";
import {
  formatExpectedNext,
  stalkerBallKindBadgeOf,
  stalkerBreachKindBadgeOf,
  stalkerDirectionLabel,
  stalkerExecutionStageBadgeOf,
  stalkerStateLabel,
  stalkerStateTone,
  type CreateStalkerSubitemBody,
  type StalkerItem,
  type StalkerStep,
} from "../../lib/stalker.ts";
import { formatLocalTime } from "../../lib/time.ts";
import { StalkerSubitemPanel } from "./stalker-subitem-panel.tsx";

export interface StalkerStepsDrawerProps {
  item: StalkerItem | undefined;
  steps: readonly StalkerStep[];
  parent: StalkerItem | null;
  subitems: readonly StalkerItem[];
  pending: boolean;
  failure: Explanation | null;
  onSelectItem: (itemId: string) => void;
  onCreateSubitem: (
    parentItemId: string,
    body: CreateStalkerSubitemBody,
  ) => Promise<
    { ok: true; item: StalkerItem; parent: StalkerItem } | { ok: false; failure: Explanation }
  >;
  onSettleSubitem: (
    subitem: StalkerItem,
  ) => Promise<{ ok: true } | { ok: false; failure: Explanation }>;
  onClose: () => void;
}

/**
 * 事项五元组守卫状态、父子嵌套事务树与完整言行步轨迹右侧抽屉
 * （2026-12-11 T-0122，2026-12-12 T-0138 接入角色/执行阶段/违约二分与子单树）。
 */
export function StalkerStepsDrawer({
  item,
  steps,
  parent,
  subitems,
  pending,
  failure,
  onSelectItem,
  onCreateSubitem,
  onSettleSubitem,
  onClose,
}: StalkerStepsDrawerProps) {
  const roleBadge = item !== undefined ? stalkerBallKindBadgeOf(item.ballKind) : null;
  const stageBadge = item !== undefined ? stalkerExecutionStageBadgeOf(item.executionStage) : null;
  const breachBadge = item !== undefined ? stalkerBreachKindBadgeOf(item.breachKind) : null;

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
          <>
            <div className="space-y-2 rounded-control border border-border bg-fill p-3.5">
              <div className="flex flex-wrap items-center gap-2">
                <StatusBadge tone={stalkerStateTone(item)}>
                  当前：{stalkerStateLabel(item.matrixState)}
                </StatusBadge>
                {roleBadge !== null ? (
                  <StatusBadge tone={roleBadge.tone}>责任角色：{roleBadge.label}</StatusBadge>
                ) : null}
                {stageBadge !== null ? (
                  <StatusBadge tone={stageBadge.tone}>执行阶段：{stageBadge.label}</StatusBadge>
                ) : null}
                {breachBadge !== null ? (
                  <StatusBadge tone={breachBadge.tone}>{breachBadge.label}</StatusBadge>
                ) : null}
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

            <StalkerSubitemPanel
              item={item}
              parent={parent}
              subitems={subitems}
              onSelectItem={onSelectItem}
              onCreateSubitem={onCreateSubitem}
              onSettleSubitem={onSettleSubitem}
            />
          </>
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
