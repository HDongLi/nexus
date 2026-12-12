import { Notice, cn, sidebarItemClass } from "@nexus/ui-kit";
import { ArrowUpRight } from "lucide-react";
import type { Explanation } from "../lib/failure.ts";
import type { WorkspaceLauncherGroup, WorkspaceLauncherItem } from "../lib/workspace-shell.ts";

interface SubGroup {
  readonly key: string;
  readonly label: string | null;
  readonly viaBridgeSso: boolean;
  readonly items: WorkspaceLauncherItem[];
}

type RenderSegment =
  | { readonly kind: "nav"; readonly key: string; readonly groups: SubGroup[] }
  | { readonly kind: "bridge"; readonly key: string; readonly groups: SubGroup[] };

/**
 * 将工作区入口分组切分为连续的同源 `<nav>` 段与跨面换票 `<div>` 段（设计 §4.2 第 3 条）：
 * - 同源 `_blank` `<a>` 归入单一 `<nav aria-label="跨工作区跳转">`，命中 `AppShell` 原生 `closest("nav a, nav button")`
 *   窄屏抽屉自动收起委托，且不与 `{ name: "主导航" }` 查询冲突；
 * - `prod` 跨面换票 `<button type="button">` 置于 `<nav>` 之外，避免异步返回 `403`/`502` 前提前关掉窄屏抽屉。
 */
function buildRenderSegments(groups: readonly WorkspaceLauncherGroup[]): RenderSegment[] {
  const subGroups: SubGroup[] = [];
  for (let gIdx = 0; gIdx < groups.length; gIdx++) {
    const group = groups[gIdx];
    if (group === undefined) continue;
    let firstInGroup = true;
    for (const item of group.items) {
      const prev = subGroups.at(-1);
      if (!firstInGroup && prev !== undefined && prev.viaBridgeSso === item.viaBridgeSso) {
        prev.items.push(item);
      } else {
        subGroups.push({
          key: `${gIdx}-${item.id}`,
          label: firstInGroup ? group.label : null,
          viaBridgeSso: item.viaBridgeSso,
          items: [item],
        });
        firstInGroup = false;
      }
    }
  }

  const segments: RenderSegment[] = [];
  for (const sub of subGroups) {
    const kind = sub.viaBridgeSso ? "bridge" : "nav";
    const prev = segments.at(-1);
    if (prev !== undefined && prev.kind === kind) {
      prev.groups.push(sub);
    } else {
      segments.push({ kind, key: `${kind}-${sub.key}`, groups: [sub] });
    }
  }
  return segments;
}

export interface SidebarWorkspaceLaunchersProps {
  readonly groups: readonly WorkspaceLauncherGroup[];
  readonly bridgeJumping: boolean;
  readonly bridgeBusy: boolean;
  readonly activeTargetPath: string | null;
  readonly bridgeFailure: Explanation | null;
  readonly onBridgeJump: (targetPath: string) => void;
}

/** 侧栏下部跨工作区新标签入口区与跨面单点换票常显错误提示（2026-12-12 T-0131 设计 §2.2.3、§3、§4.2）。 */
export function SidebarWorkspaceLaunchers({
  groups,
  bridgeJumping,
  bridgeBusy,
  activeTargetPath,
  bridgeFailure,
  onBridgeJump,
}: SidebarWorkspaceLaunchersProps) {
  if (groups.length === 0 && bridgeFailure === null) return null;

  const segments = buildRenderSegments(groups);

  const renderGroupBlock = (sub: SubGroup) => (
    <div key={sub.key} className="space-y-0.5">
      {sub.label !== null ? (
        <div className="px-2.5 pt-1 pb-0.5 text-caption text-ink-3">{sub.label}</div>
      ) : null}
      {sub.items.map((item) => {
        if (!item.viaBridgeSso) {
          return (
            <a
              key={item.id}
              href={item.targetPath}
              target="_blank"
              rel="noopener noreferrer"
              className={cn(sidebarItemClass({ active: false }), "justify-between")}
            >
              <span className="truncate">{item.label}</span>
              <ArrowUpRight className="size-3.5 shrink-0 text-ink-3" aria-hidden="true" />
            </a>
          );
        }
        const isThisJumping = bridgeJumping && activeTargetPath === item.targetPath;
        const isThisBusy = bridgeBusy && activeTargetPath === item.targetPath;
        return (
          <button
            key={item.id}
            type="button"
            disabled={bridgeJumping}
            aria-busy={isThisJumping}
            onClick={() => onBridgeJump(item.targetPath)}
            className={cn(
              sidebarItemClass({ active: false }),
              "justify-between disabled:pointer-events-none disabled:opacity-50",
            )}
          >
            <span className="truncate">{isThisBusy ? `正在打开${item.label}…` : item.label}</span>
            <ArrowUpRight className="size-3.5 shrink-0 text-ink-3" aria-hidden="true" />
          </button>
        );
      })}
    </div>
  );

  return (
    <div
      role="region"
      aria-label="工作区入口"
      className="shrink-0 space-y-1.5 border-t border-border px-2 py-2"
    >
      {segments.map((segment) =>
        segment.kind === "nav" ? (
          <nav key={segment.key} aria-label="跨工作区跳转" className="space-y-1">
            {segment.groups.map(renderGroupBlock)}
          </nav>
        ) : (
          <div key={segment.key} className="space-y-1">
            {segment.groups.map(renderGroupBlock)}
          </div>
        ),
      )}
      {bridgeFailure !== null ? (
        <Notice
          tone="error"
          title={bridgeFailure.title}
          requestId={bridgeFailure.requestId}
          className="break-words"
        >
          {bridgeFailure.detail}
        </Notice>
      ) : null}
    </div>
  );
}
