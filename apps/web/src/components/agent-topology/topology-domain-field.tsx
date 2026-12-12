import { TextInput, cn } from "@nexus/ui-kit";
import { PORTAL_CATEGORY_PRESETS } from "../../lib/portal.ts";

/**
 * 职能节点表单内的企业价值链五大业务域快捷芯片与自定义输入字段（2026-12-11 T-0130，设计 §5.3）。
 * 严守 ADR-0004：按钮零阴影。
 */
export function TopologyDomainField({
  value,
  disabled,
  error,
  onChange,
}: {
  value: string;
  disabled: boolean;
  error: string | undefined;
  onChange: (next: string) => void;
}) {
  const trimmed = value.trim();

  return (
    <div className="space-y-2">
      <div
        role="group"
        aria-label="企业业务域快捷芯片"
        className="flex flex-wrap items-center gap-1.5"
      >
        {PORTAL_CATEGORY_PRESETS.map((preset) => {
          const active = trimmed === preset;
          return (
            <button
              key={preset}
              type="button"
              aria-pressed={active}
              disabled={disabled}
              onClick={() => onChange(preset)}
              className={cn(
                "rounded-full border px-2.5 py-0.5 text-caption outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50",
                active
                  ? "border-primary/40 bg-brand-soft font-medium text-primary"
                  : "border-border bg-fill text-ink-2 hover:bg-fill-strong hover:text-foreground",
              )}
            >
              {preset}
            </button>
          );
        })}
        {value !== "" ? (
          <button
            type="button"
            disabled={disabled}
            onClick={() => onChange("")}
            className="rounded-full px-2 py-0.5 text-caption text-ink-2 outline-none hover:bg-fill hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            清空
          </button>
        ) : null}
      </div>

      <TextInput
        label="负责业务域"
        value={value}
        disabled={disabled}
        placeholder="选择上方价值链芯片或输入自定义业务域（可选）"
        error={error}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}
