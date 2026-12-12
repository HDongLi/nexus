import {
  Button,
  InlineCode,
  Notice,
  Panel,
  SelectInput,
  StatusBadge,
  TextInput,
} from "@nexus/ui-kit";
import { RotateCcw } from "lucide-react";
import type { Explanation } from "../../lib/failure.ts";
import {
  ONTOLOGY_LIFECYCLE_OPTIONS,
  ONTOLOGY_OBJECT_TYPE_OPTIONS,
  ONTOLOGY_RELATION_OPTIONS,
  formatOntologyDurationSeconds,
  hasActiveOntologyFilter,
  isOntologyToolMutability,
  mutabilityBadgeOf,
  ontologyLifecycleBadgeOf,
  ontologyObjectTypeLabel,
  type OntologyFilter,
  type OntologyLifecycleState,
  type OntologyObject,
  type OntologyObjectRef,
  type OntologyObjectType,
  type OntologyRelation,
} from "../../lib/ontology.ts";
import { formatLocalTime } from "../../lib/time.ts";

export interface OntologyObjectListProps {
  filter: OntologyFilter;
  objects: readonly OntologyObject[] | undefined;
  activeRef: OntologyObjectRef | null;
  pending: boolean;
  failure: Explanation | null;
  onFilterChange: (next: OntologyFilter) => void;
  onResetFilter: () => void;
  onSelectObject: (objectType: OntologyObjectType, objectId: string) => void;
}

/**
 * 企业本体左侧检索与 `nx://<type>/<id>` 规范实体清单（2026-12-12 T-0138，设计 §6.2）。
 * 支持按十类实体、生命周期、六类 O2O 关系谓词与关键词即时检索。
 */
export function OntologyObjectList({
  filter,
  objects,
  activeRef,
  pending,
  failure,
  onFilterChange,
  onResetFilter,
  onSelectObject,
}: OntologyObjectListProps) {
  const hasFilter = hasActiveOntologyFilter(filter);

  return (
    <div className="space-y-3">
      <Panel aria-label="本体实体多维检索">
        <div className="space-y-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <TextInput
              label="关键词或 nx:// URI"
              placeholder="检索标题、标识或 nx://<type>/<id>…"
              autoComplete="off"
              value={filter.q}
              onChange={(e) => onFilterChange({ ...filter, q: e.target.value })}
            />

            <SelectInput
              label="实体类型"
              value={filter.objectType}
              onChange={(e) =>
                onFilterChange({
                  ...filter,
                  objectType: e.target.value as "" | OntologyObjectType,
                })
              }
            >
              <option value="">全部 10 类实体</option>
              {ONTOLOGY_OBJECT_TYPE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label} ({opt.value})
                </option>
              ))}
            </SelectInput>

            <SelectInput
              label="生命周期"
              value={filter.lifecycleState}
              onChange={(e) =>
                onFilterChange({
                  ...filter,
                  lifecycleState: e.target.value as "" | OntologyLifecycleState,
                })
              }
            >
              <option value="">全部状态</option>
              {ONTOLOGY_LIFECYCLE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </SelectInput>

            <SelectInput
              label="O2O 关系谓词"
              value={filter.relation}
              onChange={(e) =>
                onFilterChange({
                  ...filter,
                  relation: e.target.value as "" | OntologyRelation,
                })
              }
            >
              <option value="">全部 6 类关系</option>
              {ONTOLOGY_RELATION_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label} ({opt.value})
                </option>
              ))}
            </SelectInput>
          </div>

          {hasFilter ? (
            <div className="flex justify-end">
              <Button variant="ghost" size="sm" onClick={onResetFilter}>
                <RotateCcw />
                清空筛选
              </Button>
            </div>
          ) : null}
        </div>
      </Panel>

      {failure !== null ? (
        <Notice
          tone="error"
          title={`实体清单拉取失败：${failure.title}`}
          requestId={failure.requestId}
        >
          {failure.detail}
        </Notice>
      ) : null}

      {pending ? (
        <Panel>
          <p className="text-ink-2">正在检索企业本体规范实体清单……</p>
        </Panel>
      ) : null}

      {objects !== undefined && objects.length === 0 ? (
        <Panel>
          <p className="py-6 text-center text-ink-2">当前筛选条件下暂无已物化的客观本体实体。</p>
        </Panel>
      ) : null}

      {objects !== undefined && objects.length > 0 ? (
        <ul aria-label="企业本体对象清单" className="space-y-2.5">
          {objects.map((item) => {
            const selected =
              activeRef !== null &&
              activeRef.objectType === item.objectType &&
              activeRef.objectId === item.objectId;
            const lifecycle = ontologyLifecycleBadgeOf(item.lifecycleState);
            const rawMutability = item.attributes.mutability;
            const mutBadge = isOntologyToolMutability(rawMutability)
              ? mutabilityBadgeOf(rawMutability)
              : null;
            const rawSla = item.attributes.responseSlaSeconds;
            const slaText =
              typeof rawSla === "number" ? formatOntologyDurationSeconds(rawSla) : null;

            return (
              <li key={item.uri}>
                <button
                  type="button"
                  aria-pressed={selected}
                  onClick={() => onSelectObject(item.objectType, item.objectId)}
                  className={
                    selected
                      ? "w-full space-y-2 rounded-card border border-primary bg-brand-soft p-3.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                      : "w-full space-y-2 rounded-card border border-border bg-card p-3.5 text-left transition-colors hover:bg-fill outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                  }
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <StatusBadge tone="neutral">
                      {ontologyObjectTypeLabel(item.objectType)}
                    </StatusBadge>
                    <StatusBadge tone={lifecycle.tone}>{lifecycle.label}</StatusBadge>
                    {mutBadge !== null ? (
                      <StatusBadge tone={mutBadge.tone}>{mutBadge.label}</StatusBadge>
                    ) : null}
                    {slaText !== null ? (
                      <StatusBadge tone="neutral">SLA {slaText}</StatusBadge>
                    ) : null}
                  </div>

                  <p className="break-words font-medium text-foreground">{item.title}</p>

                  <div className="flex flex-wrap items-center justify-between gap-2 text-caption text-ink-3">
                    <InlineCode className="max-w-full whitespace-normal break-all text-caption">
                      {item.uri}
                    </InlineCode>
                    <span className="font-mono">{formatLocalTime(item.updatedAt)}</span>
                  </div>
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
