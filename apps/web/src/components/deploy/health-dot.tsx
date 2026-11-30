import { cn } from "@nexus/ui-kit";
import { Ban, CircleHelp, Square, Unplug, type LucideIcon } from "lucide-react";
import {
  healthInfo,
  healthTitle,
  type Health,
  type HealthIcon,
  type Tone,
} from "../../lib/deploy.ts";

/** 四色同 ui-kit StatusBadge 的那一组（健康是成功色、不健康和连不上是危险色、探测出错是警示色、其余中性）。 */
const DOT_COLOR: Record<Tone, string> = {
  ok: "bg-success",
  fail: "bg-destructive",
  warn: "bg-warning",
  neutral: "bg-ink-4",
};
const ICON_COLOR: Record<Tone, string> = {
  ok: "text-success",
  fail: "text-destructive",
  warn: "text-warning",
  neutral: "text-ink-3",
};
const ICONS: Record<HealthIcon, LucideIcon> = {
  square: Square,
  unplug: Unplug,
  help: CircleHelp,
  ban: Ban,
};

/**
 * 健康圆点（规格 RL-29、RL-30；设计 06b「页面」，2026-11-30 T-0053）：颜色、一个 16 像素的线性图标、一句词，
 * 三重区分，不靠颜色单独表意（ADR 0004）。样子由 lib/deploy.ts 的 healthInfo 定（纯函数、表驱动测试）：
 * 健康是绿点、不健康是红点；已停止、连不上、探测出错、已停用是同色的线性图标；未发布是一个虚线圈。
 * 悬停的说明带「上次正常：X」。形状那一个对读屏软件藏起来，念的是旁边那句词。
 */
export function HealthDot({ health, lastHealthyAt }: { health: Health; lastHealthyAt: string }) {
  const info = healthInfo(health);
  const title = healthTitle(health, lastHealthyAt);
  const Icon = info.icon === null ? null : ICONS[info.icon];
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5" title={title}>
      <span aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center">
        {info.shape === "dot" ? (
          <span className={cn("size-2.5 rounded-full", DOT_COLOR[info.tone])} />
        ) : info.shape === "ring" ? (
          <span className="size-3 rounded-full border border-dashed border-ink-4" />
        ) : Icon !== null ? (
          <Icon className={cn("size-4", ICON_COLOR[info.tone])} />
        ) : null}
      </span>
      <span className="truncate text-ink-2">{info.label}</span>
    </span>
  );
}
