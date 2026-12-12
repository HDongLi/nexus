import { Link } from "@tanstack/react-router";
import { ArrowUpRight } from "lucide-react";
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
 * OCEL 2.0 × 企业本体十类多锚点对象标签组（2026-12-12 T-0126 / T-0138，设计 §5.1 & §6.2）：
 * - `compact` 态用于左侧整卡 `<button>` 内部，严格只渲染纯展示 `<span>` 徽标（最多前 4 枚 + `+N` 折叠，零嵌套 `<button>`/`<a>`）；
 * - `interactive` 态用于右侧详情面板，提供跨案卷反查按钮及可点击跳往 `/ontology?uri=nx://...` 的规范 URI 穿透链接。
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
    <div role="group" aria-label="关联锚点对象" className="flex flex-wrap items-center gap-2">
      {objects.map((obj) => {
        const selected = activeObjectType === obj.objectType && activeObjectId === obj.objectId;
        return (
          <div
            key={`${obj.objectType}:${obj.objectId}`}
            className="inline-flex max-w-full flex-wrap items-center gap-1 rounded-control border border-border bg-fill p-1"
          >
            <button
              type="button"
              aria-pressed={selected}
              onClick={() => onSelectObject?.(obj)}
              className={
                selected
                  ? "inline-flex max-w-full items-center rounded-control border border-primary bg-brand-soft px-2 py-0.5 text-caption font-medium text-primary break-all outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                  : "inline-flex max-w-full items-center rounded-control border border-transparent bg-card px-2 py-0.5 text-caption text-ink-2 transition-colors hover:bg-fill hover:text-foreground break-all outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              }
            >
              {formatCaseObjectChipText(obj, projectNames, "full")}
            </button>
            <Link
              to="/ontology"
              search={{ uri: obj.objectUri }}
              title={`在企业本体中漫游 ${obj.objectUri}`}
              className="inline-flex max-w-full items-center gap-0.5 rounded-control px-1.5 py-0.5 font-mono text-caption text-primary transition-colors hover:bg-brand-soft break-all outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              <span>{obj.objectUri}</span>
              <ArrowUpRight className="size-3 shrink-0" />
            </Link>
          </div>
        );
      })}
    </div>
  );
}
