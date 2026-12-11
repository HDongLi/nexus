import { TextInput, cn } from "@nexus/ui-kit";
import { PORTAL_CATEGORY_PRESETS, PORTAL_LIMITS, codepointLength } from "../../lib/portal.ts";

/**
 * 生产管理台入口编辑「业务域分组」字段（2026-12-11 T-0124 设计 §4.5）：
 * 提供企业价值链五大预设芯片（一键填入，零按钮阴影）与 <= 32 码点自定义输入框。
 */
export function ProdCategoryField({
  value,
  disabled = false,
  error,
  onChange,
}: {
  value: string;
  disabled?: boolean;
  error?: string | undefined;
  onChange: (next: string) => void;
}) {
  const trimmed = value.trim();
  const count = codepointLength(trimmed);

  return (
    <div className="space-y-2">
      <div role="group" aria-label="业务域分组预设" className="flex flex-wrap items-center gap-1.5">
        {PORTAL_CATEGORY_PRESETS.map((preset) => {
          const active = trimmed === preset;
          return (
            <button
              key={preset}
              type="button"
              disabled={disabled}
              aria-pressed={active}
              onClick={() => onChange(preset)}
              className={cn(
                "rounded-full border px-2.5 py-0.5 text-caption outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50",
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
            className="rounded-full px-2 py-0.5 text-caption text-ink-2 outline-none transition-colors hover:bg-fill hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50"
          >
            清空
          </button>
        ) : null}
      </div>

      <TextInput
        label="业务域分组"
        value={value}
        disabled={disabled}
        placeholder="选择上方预设或输入自定义分组（可选）"
        hint={`已写 ${String(count)} / ${String(PORTAL_LIMITS.categoryMax)} 字；留空表示未分组。`}
        error={error}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}
