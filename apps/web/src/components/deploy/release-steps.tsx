import { cn } from "@nexus/ui-kit";
import {
  Circle,
  CircleCheck,
  CircleDashed,
  CircleMinus,
  CircleX,
  type LucideIcon,
} from "lucide-react";
import {
  STEP_LABELS,
  STEP_LOOK_INFO,
  stepLook,
  type ReleaseStatus,
  type ReleaseStep,
  type StepLook,
  type Tone,
} from "../../lib/deploy.ts";

const MARK_COLOR: Record<Tone, string> = {
  ok: "text-success",
  fail: "text-destructive",
  warn: "text-warning",
  neutral: "text-ink-4",
};
const MARKS: Record<Exclude<StepLook, "running">, LucideIcon> = {
  pending: Circle,
  passed: CircleCheck,
  failed: CircleX,
  skipped: CircleMinus,
  // 没跑完是虚线圈（2026-12-01 审查 D-04）：和「没轮到」的实线圈、别的带记号的圈都分得开。
  unfinished: CircleDashed,
};

/**
 * 一步的记号：在走是一个轻微脉动的圆点（样式只住 ui-kit 的 styles.css，页面用有名字的类），其余是对应结局的线性图标——
 * 没轮到是空圈、通过是带勾、失败是带叉、跳过是带减号、没跑完是虚线圈。颜色、图标、词三重区分。
 * look 由 lib/deploy.ts 的 stepLook 定（记录不在跑而这一步还写着 running 的是「没跑完」，2026-12-01 审查 D-04）：
 * 组件不自己看 status，所以这里不会再把一条已经收场的记录画成「在走」。
 */
export function StepMark({ look }: { look: StepLook }) {
  if (look === "running")
    return (
      <span
        aria-hidden="true"
        className="flex size-4 shrink-0 items-center justify-center motion-reduce:animate-none animate-pulse-soft"
      >
        <span className="size-2.5 rounded-full bg-warning" />
      </span>
    );
  const Icon = MARKS[look];
  return (
    <Icon
      aria-hidden="true"
      className={cn("size-4 shrink-0", MARK_COLOR[STEP_LOOK_INFO[look].tone])}
    />
  );
}

/**
 * 七步条（规格 RL-39、RL-66；设计 06b「页面」）：每步一个圆点加词——步名，加它的结局（没轮到、在走、通过、失败、跳过、
 * 没跑完）。次序照记录里的 steps（后端按规格的次序排好，七项固定）；每一步自己的原因放在悬停里，整条发布的原因在别处常显。
 * status 是记录本身的状态：只有记录还在跑时，running 的那一步才是「在走」（步名加粗、圆点脉动）。
 */
export function ReleaseSteps({
  steps,
  status,
}: {
  steps: readonly ReleaseStep[];
  status: ReleaseStatus;
}) {
  return (
    <ol className="flex flex-wrap gap-x-4 gap-y-1.5" aria-label="七步">
      {steps.map((step) => {
        const look = stepLook({ status }, step);
        return (
          <li
            key={step.name}
            className="flex items-center gap-1.5"
            title={step.reason !== "" ? step.reason : undefined}
          >
            <StepMark look={look} />
            <span
              className={cn(
                look === "pending" ? "text-ink-3" : "text-foreground",
                look === "running" && "font-medium",
              )}
            >
              {STEP_LABELS[step.name]}
            </span>
            <span className="text-caption text-ink-3">{STEP_LOOK_INFO[look].label}</span>
          </li>
        );
      })}
    </ol>
  );
}
