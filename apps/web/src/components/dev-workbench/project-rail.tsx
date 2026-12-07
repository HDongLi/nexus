import {
  Button,
  ItemAvatar,
  ItemList,
  ItemMain,
  ItemMeta,
  Panel,
  StatusBadge,
  TextInput,
  cn,
  itemRowClass,
} from "@nexus/ui-kit";
import { ChevronDown, ChevronUp, FolderGit2, X } from "lucide-react";
import { useMemo, useState } from "react";
import {
  collapseRailIds,
  filterWorkbenchProjects,
  type WorkbenchFilter,
  type WorkbenchProjectRow,
} from "../../lib/dev-workbench.ts";
import { avatarOf, displayNameOf } from "../../lib/projects.ts";
import { overviewDot } from "../../lib/sessions.ts";

export interface ProjectRailProps {
  rows: readonly WorkbenchProjectRow[];
  selectedId: string | null;
  filter: WorkbenchFilter;
  onFilterChange: (next: WorkbenchFilter) => void;
  onSelect: (projectId: string) => void;
}

const MOBILE_COLLAPSE_LIMIT = 5;

/**
 * 左侧（窄屏顶部）工程切换轨（Phase 2A D1，DW-06、DW-18，2026-12-07）：
 * 支持显示名/短名本地即时搜索与「全部 / 在干活 / 需关注」三档筛选；
 * 窄屏超过 5 个工程时默认仅展「选中项 + 前 4 项」并提供展开切换，不把聚焦区挤出首屏。
 */
export function ProjectRail({
  rows,
  selectedId,
  filter,
  onFilterChange,
  onSelect,
}: ProjectRailProps) {
  const [query, setQuery] = useState("");
  const [expandedMobile, setExpandedMobile] = useState(false);

  const workingCount = useMemo(() => rows.filter((row) => row.isWorking).length, [rows]);
  const attentionCount = useMemo(() => rows.filter((row) => row.needsAttention).length, [rows]);
  const filtered = useMemo(
    () => filterWorkbenchProjects(rows, filter, query),
    [rows, filter, query],
  );
  const collapsed = useMemo(
    () => collapseRailIds(filtered, selectedId, MOBILE_COLLAPSE_LIMIT),
    [filtered, selectedId],
  );

  const filters: readonly { id: WorkbenchFilter; label: string; count: number }[] = [
    { id: "all", label: "全部", count: rows.length },
    { id: "working", label: "在干活", count: workingCount },
    { id: "attention", label: "需关注", count: attentionCount },
  ];

  return (
    <Panel
      title={`工程 (${String(rows.length)})`}
      icon={<FolderGit2 />}
      aria-label="工程切换轨"
      bodyClassName="space-y-3 p-4"
    >
      <TextInput
        label="筛选工程"
        placeholder="按名称或短名搜索"
        value={query}
        autoCapitalize="none"
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => setQuery(event.target.value)}
        trailing={
          query !== "" ? (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="清空搜索"
              onClick={() => setQuery("")}
            >
              <X />
            </Button>
          ) : undefined
        }
      />

      <div role="group" aria-label="工程状态筛选" className="flex flex-wrap gap-1.5">
        {filters.map((item) => {
          const active = filter === item.id;
          return (
            <Button
              key={item.id}
              variant={active ? "secondary" : "ghost"}
              size="sm"
              aria-pressed={active}
              className={active ? "bg-fill-strong text-foreground" : undefined}
              onClick={() => onFilterChange(item.id)}
            >
              <span>{item.label}</span>
              <span className="text-caption tabular-nums text-ink-3">{String(item.count)}</span>
            </Button>
          );
        })}
      </div>

      {filtered.length === 0 ? (
        <div className="space-y-2 py-6 text-center">
          <p className="text-ink-2">没有符合条件的工程。</p>
          {filter !== "all" || query !== "" ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                onFilterChange("all");
                setQuery("");
              }}
            >
              重置筛选
            </Button>
          ) : null}
        </div>
      ) : (
        <>
          <ItemList aria-label="可见工程清单">
            {filtered.map((row) => {
              const selected = row.project.id === selectedId;
              const dot = overviewDot({ session: row.sessionState?.session ?? null });
              const hideOnMobile =
                !expandedMobile &&
                collapsed.hiddenCount > 0 &&
                !collapsed.visibleIds.has(row.project.id);
              const cues = rowCues(row);

              return (
                <li key={row.project.id} className={hideOnMobile ? "hidden md:block" : undefined}>
                  <button
                    type="button"
                    aria-current={selected ? "true" : undefined}
                    onClick={() => onSelect(row.project.id)}
                    className={cn(
                      itemRowClass(),
                      selected ? "bg-fill-strong font-medium" : undefined,
                    )}
                  >
                    <ItemAvatar letter={avatarOf(row.project)} />
                    <ItemMain
                      title={displayNameOf(row.project)}
                      subtitle={
                        <span className="inline-flex max-w-full items-center gap-1.5">
                          <span className="truncate font-mono">{row.project.slug}</span>
                          {cues !== "" ? <span className="shrink-0">· {cues}</span> : null}
                        </span>
                      }
                    />
                    <ItemMeta>
                      <StatusBadge tone={dot.tone}>{dot.label}</StatusBadge>
                    </ItemMeta>
                  </button>
                </li>
              );
            })}
          </ItemList>

          {collapsed.hiddenCount > 0 ? (
            <div className="pt-1 md:hidden">
              <Button
                variant="ghost"
                size="sm"
                className="w-full"
                aria-expanded={expandedMobile}
                onClick={() => setExpandedMobile((open) => !open)}
              >
                {expandedMobile ? (
                  <>
                    <ChevronUp />
                    收起工程列表
                  </>
                ) : (
                  <>
                    <ChevronDown />
                    展开全部 {String(filtered.length)} 个工程
                  </>
                )}
              </Button>
            </div>
          ) : null}
        </>
      )}
    </Panel>
  );
}

/** 工程行副题里的紧凑态势简标：沙盒数、冲突、绑定异常/待发、数据告警、未读回执。 */
function rowCues(row: WorkbenchProjectRow): string {
  const parts: string[] = [];
  if (row.activeSandboxes > 0) parts.push(`沙盒 ${String(row.activeSandboxes)}`);
  if (row.conflictSandboxes > 0) parts.push(`冲突 ${String(row.conflictSandboxes)}`);
  if (row.unhealthyBindings > 0) parts.push(`异常 ${String(row.unhealthyBindings)}`);
  if (row.aheadBindings > 0) parts.push(`待发 ${String(row.aheadBindings)}`);
  if (row.dataWarnings.total > 0) parts.push(`数据告警`);
  if (row.unreadReceipts > 0) parts.push(`回执 ${String(row.unreadReceipts)}`);
  return parts.join(" · ");
}
