import {
  formatCaseObjectChipText,
  type LiteratureCaseObject,
  type LiteratureObjectType,
} from "../../lib/literature.ts";

export interface CaseObjectChipsProps {
  objects: readonly LiteratureCaseObject[];
  projectNames?: ReadonlyMap<string, string> | undefined;
  mode: "compact" | "interactive";
  activeObjectType?: "" | LiteratureObjectType | undefined;
  activeObjectId?: string | undefined;
  onSelectObject?: ((obj: LiteratureCaseObject) => void) | undefined;
}

const COMPACT_LIMIT = 4;

/**
 * OCEL 2.0 七类多锚点对象标签组（2026-12-12 T-0126，设计 §5.1，吸收审查提示）：
 * - `compact` 态用于左侧整卡 `<button>` 内部，严格只渲染纯展示 `<span>` 徽标（最多前 4 枚 + `+N` 折叠，零嵌套 `<button>`）；
 * - `interactive` 态用于右侧详情面板，渲染可点击 `<button>` 芯片支持按 `objectType + objectId` 跨案卷反查。
 */
export function CaseObjectChips({
  objects,
  projectNames,
  mode,
  activeObjectType = "",
  activeObjectId = "",
  onSelectObject,
}: CaseObjectChipsProps) {
  if (objects.length === 0) return null;

  if (mode === "compact") {
    const visible = objects.slice(0, COMPACT_LIMIT);
    const hiddenCount = objects.length - visible.length;
    return (
      <span className="flex flex-wrap items-center gap-1.5">
        {visible.map((obj) => (
          <span
            key={`${obj.objectType}:${obj.objectId}`}
            className="inline-flex max-w-full items-center rounded-control border border-border bg-fill px-2 py-0.5 text-caption text-ink-2 break-all"
          >
            {formatCaseObjectChipText(obj, projectNames, "compact")}
          </span>
        ))}
        {hiddenCount > 0 ? (
          <span className="inline-flex items-center rounded-control border border-border bg-fill px-2 py-0.5 font-mono text-caption text-ink-3">
            +{String(hiddenCount)}
          </span>
        ) : null}
      </span>
    );
  }

  return (
    <div role="group" aria-label="关联锚点对象" className="flex flex-wrap items-center gap-1.5">
      {objects.map((obj) => {
        const selected = activeObjectType === obj.objectType && activeObjectId === obj.objectId;
        return (
          <button
            key={`${obj.objectType}:${obj.objectId}`}
            type="button"
            aria-pressed={selected}
            onClick={() => onSelectObject?.(obj)}
            className={
              selected
                ? "inline-flex max-w-full items-center rounded-control border border-primary bg-brand-soft px-2.5 py-1 text-caption font-medium text-primary break-all outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                : "inline-flex max-w-full items-center rounded-control border border-border bg-card px-2.5 py-1 text-caption text-ink-2 transition-colors hover:bg-fill hover:text-foreground break-all outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            }
          >
            {formatCaseObjectChipText(obj, projectNames, "full")}
          </button>
        );
      })}
    </div>
  );
}
