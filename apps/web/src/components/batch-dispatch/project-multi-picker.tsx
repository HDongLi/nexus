import { Button, ItemAvatar, ItemList, ItemMain, TextInput, cn } from "@nexus/ui-kit";
import { Check, X } from "lucide-react";
import { useMemo, useState } from "react";
import {
  BATCH_MAX_PROJECTS,
  filterBatchProjects,
  selectVisibleProjects,
  toggleProjectSelection,
} from "../../lib/batch-dispatch.ts";
import { avatarOf, displayNameOf, type Project } from "../../lib/projects.ts";

export interface ProjectMultiPickerProps {
  projects: readonly Project[];
  selectedIds: readonly string[];
  disabled?: boolean;
  error?: string | undefined;
  onChange: (nextIds: string[]) => void;
}

/**
 * 批量派单目标工程多选区（BD-12，2026-12-07）：
 * 复用 `["projects", "list"]` 工程清单，提供显示名/短名本地搜索、「选中前 20 个可见」「清空」、
 * 实时计数与 20 个上限锁定提示；行样式沿用 PickRow 的清晰单点切换，严守 ADR 0004 语义令牌。
 */
export function ProjectMultiPicker({
  projects,
  selectedIds,
  disabled = false,
  error,
  onChange,
}: ProjectMultiPickerProps) {
  const [query, setQuery] = useState("");
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const filtered = useMemo(() => filterBatchProjects(projects, query), [projects, query]);

  const atLimit = selectedIds.length >= BATCH_MAX_PROJECTS;
  const allVisibleSelected =
    filtered.length > 0 && filtered.every((project) => selectedSet.has(project.id));

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-baseline gap-2">
          <span className="font-medium text-foreground">目标工程</span>
          <span className="text-caption tabular-nums text-ink-3">
            已选 {String(selectedIds.length)} / {String(BATCH_MAX_PROJECTS)}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            variant="ghost"
            size="sm"
            disabled={disabled || filtered.length === 0 || allVisibleSelected || atLimit}
            onClick={() => onChange(selectVisibleProjects(selectedIds, filtered))}
          >
            选中前 {String(BATCH_MAX_PROJECTS)} 个可见
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={disabled || selectedIds.length === 0}
            onClick={() => onChange([])}
          >
            清空
          </Button>
        </div>
      </div>

      <TextInput
        data-autofocus
        label="筛选目标工程"
        placeholder="按显示名或短名搜索"
        value={query}
        disabled={disabled}
        autoCapitalize="none"
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => setQuery(event.target.value)}
        trailing={
          query !== "" ? (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="清空工程搜索"
              disabled={disabled}
              onClick={() => setQuery("")}
            >
              <X />
            </Button>
          ) : undefined
        }
      />

      {atLimit ? (
        <p className="text-caption text-ink-3">
          已达单批 {String(BATCH_MAX_PROJECTS)} 个工程上限，如需改选请先移出已选工程。
        </p>
      ) : null}

      {error !== undefined ? (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      ) : null}

      {filtered.length === 0 ? (
        <div className="space-y-2 rounded-control border border-border px-3 py-5 text-center">
          <p className="text-ink-2">没有符合条件的工程。</p>
          {query !== "" ? (
            <Button variant="ghost" size="sm" onClick={() => setQuery("")}>
              重置搜索
            </Button>
          ) : null}
        </div>
      ) : (
        <div className="max-h-52 overflow-y-auto rounded-control border border-border p-1.5">
          <ItemList aria-label="批量派单可选工程清单">
            {filtered.map((project) => {
              const selected = selectedSet.has(project.id);
              const rowDisabled = disabled || (!selected && atLimit);
              return (
                <li
                  key={project.id}
                  className={cn(
                    "flex items-center gap-3 rounded-control px-3 py-2 transition-colors",
                    selected ? "bg-fill" : undefined,
                  )}
                >
                  <ItemAvatar letter={avatarOf(project)} />
                  <ItemMain
                    title={displayNameOf(project)}
                    subtitle={<span className="font-mono">{project.slug}</span>}
                  />
                  <Button
                    variant={selected ? "secondary" : "ghost"}
                    size="sm"
                    aria-pressed={selected}
                    disabled={rowDisabled}
                    onClick={() => onChange(toggleProjectSelection(selectedIds, project.id))}
                    className="shrink-0"
                  >
                    {selected ? (
                      <>
                        <Check />
                        已选
                      </>
                    ) : (
                      "选择"
                    )}
                  </Button>
                </li>
              );
            })}
          </ItemList>
        </div>
      )}
    </div>
  );
}
