import { SelectInput, StatusBadge } from "@nexus/ui-kit";
import type { McpTargetObjectType, McpToolMutability } from "../../lib/mcp-gateway.ts";
import {
  ONTOLOGY_OBJECT_TYPE_OPTIONS,
  ONTOLOGY_TOOL_MUTABILITY_OPTIONS,
  mutabilityBadgeOf,
  ontologyObjectTypeLabel,
} from "../../lib/ontology.ts";

/**
 * 能力网关 Skill / MCP 客观物理可变性（mutability）与关联客观实体类型（targetObjectTypes）共享组件
 * （2026-12-12 T-0138，设计 §5.1 & §6.2；严守休谟法则：此处仅声明客观物理属性，放行/阻断策略归控制芯核）。
 */

const ACTIVE_CHIP =
  "rounded-control border border-primary bg-brand-soft px-2.5 py-1 text-caption font-medium text-primary outline-none focus-visible:ring-2 focus-visible:ring-ring/50";
const IDLE_CHIP =
  "rounded-control border border-border bg-card px-2.5 py-1 text-caption text-ink-2 transition-colors hover:bg-fill hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50";

export function MutabilityAndTargetFields({
  mutability,
  onMutabilityChange,
  targetObjectTypes,
  onTargetObjectTypesChange,
  disabled,
}: {
  mutability: McpToolMutability;
  onMutabilityChange: (next: McpToolMutability) => void;
  targetObjectTypes: readonly McpTargetObjectType[];
  onTargetObjectTypesChange: (next: McpTargetObjectType[]) => void;
  disabled: boolean;
}) {
  const selectedSet = new Set(targetObjectTypes);

  const toggleType = (type: McpTargetObjectType): void => {
    if (selectedSet.has(type)) {
      onTargetObjectTypesChange(targetObjectTypes.filter((item) => item !== type));
    } else {
      onTargetObjectTypesChange([...targetObjectTypes, type]);
    }
  };

  return (
    <div className="space-y-3 rounded-control border border-border bg-fill p-3.5">
      <SelectInput
        label="客观物理可变性（mutability）"
        hint="仅描述工具对外部状态造成的物理作用性质；高危关键写（critical_write）由控制芯核统一护栏裁决。"
        value={mutability}
        disabled={disabled}
        onChange={(e) => onMutabilityChange(e.target.value as McpToolMutability)}
      >
        {ONTOLOGY_TOOL_MUTABILITY_OPTIONS.map((opt) => (
          <option key={opt.value} value={opt.value}>
            {opt.label}（{opt.value}）— {opt.hint}
          </option>
        ))}
      </SelectInput>

      <div className="space-y-1.5">
        <span className="block text-caption font-medium text-ink-3">
          关联客观实体类型（targetObjectTypes，可选多选）
        </span>
        <div
          role="group"
          aria-label="关联客观实体类型"
          className="flex flex-wrap items-center gap-1.5"
        >
          {ONTOLOGY_OBJECT_TYPE_OPTIONS.map((opt) => {
            const active = selectedSet.has(opt.value);
            return (
              <button
                key={opt.value}
                type="button"
                aria-pressed={active}
                disabled={disabled}
                onClick={() => toggleType(opt.value)}
                className={active ? ACTIVE_CHIP : IDLE_CHIP}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export function MutabilityMetaBadges({
  mutability,
  targetObjectTypes,
}: {
  mutability: McpToolMutability;
  targetObjectTypes?: readonly McpTargetObjectType[] | undefined;
}) {
  const badge = mutabilityBadgeOf(mutability);
  const targets = targetObjectTypes ?? [];

  return (
    <>
      <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
      {targets.length > 0 ? (
        <span className="text-caption text-ink-3">
          作用对象：{targets.map(ontologyObjectTypeLabel).join("、")}
        </span>
      ) : null}
    </>
  );
}
