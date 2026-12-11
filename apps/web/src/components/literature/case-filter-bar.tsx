import { Button, Panel, SelectInput, TextInput } from "@nexus/ui-kit";
import { RotateCcw } from "lucide-react";
import {
  LITERATURE_SOURCE_OPTIONS,
  hasActiveLiteratureFilter,
  type FeedbackVerdictFilter,
  type LiteratureFilter,
  type LiteratureSeverity,
} from "../../lib/literature.ts";
import { displayNameOf, type Project } from "../../lib/projects.ts";

export interface CaseFilterBarProps {
  filter: LiteratureFilter;
  projects: readonly Project[];
  onChange: (next: LiteratureFilter) => void;
  onReset: () => void;
}

/**
 * 文献馆案卷多维检索栏（2026-12-11 T-0122，设计 3B §5.2）。
 * 支持关键词、工程、信号来源、严重度与现实反馈标签五维组合过滤。
 */
export function CaseFilterBar({ filter, projects, onChange, onReset }: CaseFilterBarProps) {
  const active = hasActiveLiteratureFilter(filter);

  return (
    <Panel aria-label="案卷多维检索">
      <div className="space-y-3">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <TextInput
            label="关键词"
            placeholder="搜索案卷标题、关联键或摘要…"
            autoComplete="off"
            value={filter.q}
            onChange={(e) => onChange({ ...filter, q: e.target.value })}
          />

          <SelectInput
            label="工程"
            value={filter.projectId}
            onChange={(e) => onChange({ ...filter, projectId: e.target.value })}
          >
            <option value="">全部可见工程</option>
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {displayNameOf(project)}
              </option>
            ))}
          </SelectInput>

          <SelectInput
            label="信号来源"
            value={filter.source}
            onChange={(e) => onChange({ ...filter, source: e.target.value })}
          >
            {LITERATURE_SOURCE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </SelectInput>

          <SelectInput
            label="严重度"
            value={filter.severity}
            onChange={(e) =>
              onChange({ ...filter, severity: e.target.value as "" | LiteratureSeverity })
            }
          >
            <option value="">全部级别</option>
            <option value="critical">严重</option>
            <option value="warn">警告</option>
            <option value="info">提示</option>
          </SelectInput>

          <SelectInput
            label="现实反馈标签"
            value={filter.feedbackVerdict}
            onChange={(e) =>
              onChange({
                ...filter,
                feedbackVerdict: e.target.value as "" | FeedbackVerdictFilter,
              })
            }
          >
            <option value="">全部标签</option>
            <option value="untagged">未打标</option>
            <option value="valid">有效处置</option>
            <option value="false_positive">误报噪音</option>
          </SelectInput>
        </div>

        {active ? (
          <div className="flex justify-end">
            <Button variant="ghost" size="sm" onClick={onReset}>
              <RotateCcw />
              清空筛选
            </Button>
          </div>
        ) : null}
      </div>
    </Panel>
  );
}
