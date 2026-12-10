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
  filterWorkbenchProjects,
  projectHealthBadge,
  type WorkbenchFilter,
  type WorkbenchProjectRow,
} from "../../lib/dev-workbench.ts";
import { avatarOf, displayNameOf } from "../../lib/projects.ts";

export interface ProjectRailProps {
  rows: readonly WorkbenchProjectRow[];
  selectedId: string | null;
  /** 当前聚焦工程的在途队列任务数（用于紧凑在途徽标）。 */
  selectedQueueOpenCount?: number;
  filter: WorkbenchFilter;
  onFilterChange: (next: WorkbenchFilter) => void;
  onSelect: (projectId: string) => void;
}

/**
 * 左栏工程切换轨（2026-12-07 DW-06..DW-18；2026-12-10 T-0114 设计 1B §2）：
 * - 展示可见工程、综合线上健康与会话活跃态的运行健康灯号、紧凑在途徽标；
 * - `< 768px` 默认折叠为单行当前工程切换条，点选目标工程后自动收起列表并将视口交还主工作区。
 */
export function ProjectRail({
  rows,
  selectedId,
  selectedQueueOpenCount = 0,
  filter,
  onFilterChange,
  onSelect,
}: ProjectRailProps) {
  const [query, setQuery] = useState("");
  const [mobileOpen, setMobileOpen] = useState(false);

  const workingCount = useMemo(() => rows.filter((row) => row.isWorking).length, [rows]);
  const attentionCount = useMemo(() => rows.filter((row) => row.needsAttention).length, [rows]);
  const filtered = useMemo(
    () => filterWorkbenchProjects(rows, filter, query),
    [rows, filter, query],
  );
  const currentRow = useMemo(
    () => rows.find((row) => row.project.id === selectedId) ?? rows[0] ?? null,
    [rows, selectedId],
  );

  const filters: readonly { id: WorkbenchFilter; label: string; count: number }[] = [
    { id: "all", label: "全部", count: rows.length },
    { id: "working", label: "在干活", count: workingCount },
    { id: "attention", label: "需关注", count: attentionCount },
  ];

  const currentHealth = currentRow !== null ? projectHealthBadge(currentRow) : null;
  const currentCues =
    currentRow !== null
      ? rowCues(currentRow, currentRow.project.id === selectedId ? selectedQueueOpenCount : 0)
      : "";

  return (
    <Panel
      title={`工程 (${String(rows.length)})`}
      icon={<FolderGit2 />}
      aria-label="工程切换轨"
      bodyClassName="p-4"
    >
      {/* <768px 单行当前工程切换条：默认折叠工程清单，避免把双通道工作区挤出首屏（设计 1B §2.2）。 */}
      {currentRow !== null && currentHealth !== null ? (
        <div className="flex flex-wrap items-center justify-between gap-2 md:hidden">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <ItemAvatar letter={avatarOf(currentRow.project)} />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="truncate text-ui font-medium text-foreground">
                  {displayNameOf(currentRow.project)}
                </span>
                <StatusBadge tone={currentHealth.tone}>{currentHealth.label}</StatusBadge>
              </div>
              <p className="truncate text-caption text-ink-3">
                <span className="font-mono">{currentRow.project.slug}</span>
                {currentCues !== "" ? ` · ${currentCues}` : ""}
              </p>
            </div>
          </div>
          <Button
            variant="secondary"
            size="sm"
            aria-expanded={mobileOpen}
            onClick={() => setMobileOpen((open) => !open)}
          >
            {mobileOpen ? <ChevronUp /> : <ChevronDown />}
            {mobileOpen ? "收起工程" : `切换工程 (${String(rows.length)})`}
          </Button>
        </div>
      ) : null}

      <div className={cn("space-y-3", mobileOpen ? "mt-3 block" : "hidden md:block")}>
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
          <ItemList aria-label="可见工程清单">
            {filtered.map((row) => {
              const selected = row.project.id === selectedId;
              const health = projectHealthBadge(row);
              const cues = rowCues(row, selected ? selectedQueueOpenCount : 0);

              return (
                <li key={row.project.id}>
                  <button
                    type="button"
                    aria-current={selected ? "true" : undefined}
                    onClick={() => {
                      setMobileOpen(false);
                      onSelect(row.project.id);
                    }}
                    className={cn(
                      itemRowClass(),
                      selected ? "bg-fill-strong font-medium" : undefined,
                    )}
                  >
                    <ItemAvatar letter={avatarOf(row.project)} />
                    <ItemMain
                      title={displayNameOf(row.project)}
                      subtitle={
                        <span className="inline-flex max-w-full flex-wrap items-center gap-x-1.5 gap-y-0.5">
                          <span className="truncate font-mono">{row.project.slug}</span>
                          {cues !== "" ? <span>· {cues}</span> : null}
                        </span>
                      }
                    />
                    <ItemMeta>
                      <StatusBadge tone={health.tone}>{health.label}</StatusBadge>
                    </ItemMeta>
                  </button>
                </li>
              );
            })}
          </ItemList>
        )}
      </div>
    </Panel>
  );
}

/** 工程行副题紧凑在途简标：沙盒、队列、对话、冲突、待发与未读回执（设计 1B §2.1）。 */
function rowCues(row: WorkbenchProjectRow, queueOpenCount: number): string {
  const parts: string[] = [];
  if (row.activeSandboxes > 0) parts.push(`沙盒 ${String(row.activeSandboxes)}`);
  if (queueOpenCount > 0) parts.push(`队列 ${String(queueOpenCount)}`);
  if (row.runningChats > 0) parts.push(`对话 ${String(row.runningChats)}`);
  if (row.conflictSandboxes > 0) parts.push(`冲突 ${String(row.conflictSandboxes)}`);
  if (row.aheadBindings > 0) parts.push(`待发 ${String(row.aheadBindings)}`);
  if (row.unreadReceipts > 0) parts.push(`回执 ${String(row.unreadReceipts)}`);
  return parts.join(" · ");
}
