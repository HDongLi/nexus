import { cn } from "@nexus/ui-kit";
import { Circle, CircleCheck, CircleMinus, CircleX, type LucideIcon } from "lucide-react";
import {
  STEP_LABELS,
  STEP_STATUS_INFO,
  type ReleaseStep,
  type StepStatus,
  type Tone,
} from "../../lib/deploy.ts";

const MARK_COLOR: Record<Tone, string> = {
  ok: "text-success",
  fail: "text-destructive",
  warn: "text-warning",
  neutral: "text-ink-4",
};
const MARKS: Record<Exclude<StepStatus, "running">, LucideIcon> = {
  pending: Circle,
  passed: CircleCheck,
  failed: CircleX,
  skipped: CircleMinus,
};

/**
 * 一步的记号（规格 RL-39 的五种结局）：在走的是一个轻微脉动的圆点（样式只住 ui-kit 的 styles.css，页面用有名字的类），
 * 其余是对应结局的线性图标——没轮到是空圈、通过是带勾、失败是带叉、跳过是带减号。颜色、图标、词三重区分。
 */
export function StepMark({ status }: { status: StepStatus }) {
  if (status === "running")
    return (
      <span
        aria-hidden="true"
        className="flex size-4 shrink-0 items-center justify-center motion-reduce:animate-none animate-pulse-soft"
      >
        <span className="size-2.5 rounded-full bg-warning" />
      </span>
    );
  const Icon = MARKS[status];
  return (
    <Icon
      aria-hidden="true"
      className={cn("size-4 shrink-0", MARK_COLOR[STEP_STATUS_INFO[status].tone])}
    />
  );
}

/**
 * 七步条（规格 RL-39、RL-66；设计 06b「页面」）：每步一个圆点加词——步名，加它的结局（没轮到、在走、通过、失败、跳过）。
 * 次序照记录里的 steps（后端按规格的次序排好，七项固定）；每一步自己的原因放在悬停里，整条发布的原因在别处常显。
 */
export function ReleaseSteps({ steps }: { steps: readonly ReleaseStep[] }) {
  return (
    <ol className="flex flex-wrap gap-x-4 gap-y-1.5" aria-label="七步">
      {steps.map((step) => (
        <li
          key={step.name}
          className="flex items-center gap-1.5"
          title={step.reason !== "" ? step.reason : undefined}
        >
          <StepMark status={step.status} />
          <span
            className={cn(
              step.status === "pending" ? "text-ink-3" : "text-foreground",
              step.status === "running" && "font-medium",
            )}
          >
            {STEP_LABELS[step.name]}
          </span>
          <span className="text-caption text-ink-3">{STEP_STATUS_INFO[step.status].label}</span>
        </li>
      ))}
    </ol>
  );
}
