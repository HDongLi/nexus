import { Button, Panel, SelectInput, TextInput } from "@nexus/ui-kit";
import { RotateCcw } from "lucide-react";
import {
  LITERATURE_OBJECT_TYPE_OPTIONS,
  LITERATURE_SOURCE_OPTIONS,
  hasActiveLiteratureFilter,
  type FeedbackVerdictFilter,
  type LiteratureFacets,
  type LiteratureFilter,
  type LiteratureObjectType,
  type LiteratureSeverity,
} from "../../lib/literature.ts";
import { displayNameOf, type Project } from "../../lib/projects.ts";

export interface CaseFilterBarProps {
  filter: LiteratureFilter;
  facets?: LiteratureFacets | undefined;
  projects: readonly Project[];
  onChange: (next: LiteratureFilter) => void;
  onReset: () => void;
}

/**
 * 文献馆案卷多维检索栏（2026-12-11 T-0122，2026-12-12 T-0126 扩展第 6 列「锚点对象类型」）。
 * 100% 原名保留既有 5 个表单控件标签（兼容 wave3-stalker-cybernetics.spec.ts），新增 OCEL 锚点对象类型过滤。
 */
export function CaseFilterBar({ filter, facets, projects, onChange, onReset }: CaseFilterBarProps) {
  const active = hasActiveLiteratureFilter(filter);

  return (
    <Panel aria-label="案卷多维检索">
      <div className="space-y-3">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
          <TextInput
            label="关键词"
            placeholder="搜索案卷标题、关联键或锚点…"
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

          <SelectInput
            label="锚点对象类型"
            value={filter.objectType}
            onChange={(e) =>
              onChange({
                ...filter,
                objectType: e.target.value as "" | LiteratureObjectType,
                objectId: "",
                objectLabel: "",
              })
            }
          >
            <option value="">全部对象类型</option>
            {LITERATURE_OBJECT_TYPE_OPTIONS.map((opt) => {
              const count = facets?.byObjectType[opt.value];
              const text = count === undefined ? opt.label : `${opt.label}（${String(count)}）`;
              return (
                <option key={opt.value} value={opt.value}>
                  {text}
                </option>
              );
            })}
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
