import { Button, TextInput, cn } from "@nexus/ui-kit";
import { X } from "lucide-react";
import {
  samePortalCategoryFilter,
  type PortalCategoryFilter,
  type PortalCategoryTab,
} from "../../lib/portal.ts";

/**
 * 应用大厅即时搜索框与企业业务域分组筛选栏（AP-13；2026-12-11 T-0124 设计 §4.5）：
 * 芯片栏使用 `flex-wrap` 自然折行防止 430 像素窄屏横向溢出；所有芯片按钮严守 ADR-0004 无阴影。
 */
export function PortalFilterBar({
  query,
  onQueryChange,
  tabs,
  activeFilter,
  onFilterChange,
}: {
  query: string;
  onQueryChange: (next: string) => void;
  tabs: readonly PortalCategoryTab[];
  activeFilter: PortalCategoryFilter;
  onFilterChange: (next: PortalCategoryFilter) => void;
}) {
  return (
    <div className="space-y-3">
      <div className="sm:max-w-sm">
        <TextInput
          label="搜索应用"
          value={query}
          placeholder="搜索应用名称、简介或业务分组…"
          onChange={(event) => onQueryChange(event.target.value)}
          trailing={
            query !== "" ? (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="清空搜索"
                title="清空搜索"
                onClick={() => onQueryChange("")}
              >
                <X />
              </Button>
            ) : undefined
          }
        />
      </div>

      <div role="group" aria-label="业务域分组筛选" className="flex flex-wrap items-center gap-1.5">
        {tabs.map((tab) => {
          const active = samePortalCategoryFilter(activeFilter, tab.filter);
          return (
            <button
              key={tab.key}
              type="button"
              aria-pressed={active}
              onClick={() => onFilterChange(tab.filter)}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-caption outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50",
                active
                  ? "border-primary/40 bg-brand-soft font-medium text-primary"
                  : "border-border bg-card text-ink-2 hover:bg-fill hover:text-foreground",
              )}
            >
              <span>{tab.label}</span>
              <span aria-hidden="true" className="tabular-nums opacity-75">
                {String(tab.count)}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
