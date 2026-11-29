import { ChevronDown } from "lucide-react";
import { useId, type ReactNode, type RefAttributes, type SelectHTMLAttributes } from "react";
import { cn } from "./cn.ts";
import { fieldClass } from "./text-input.tsx";

export interface SelectInputProps
  extends SelectHTMLAttributes<HTMLSelectElement>, RefAttributes<HTMLSelectElement> {
  label: ReactNode;
  /** 字段下面的一句补充，出错时让位给错误。 */
  hint?: ReactNode;
  /** 行内常显的错误说明（实弹条款 2：失败要说清楚为什么、怎么办）。 */
  error?: ReactNode;
  /** 选项（<option>），由调用方给：ui-kit 不认识任何业务上的档位。 */
  children: ReactNode;
}

/**
 * 下拉选择（2026-11-29，队列页的优先级第一次要它）。标签在上，高 36 像素，同单行输入框；
 * 右端一枚自画的箭头盖在浏览器自带的那枚上面，深浅两套配色里都只有这一枚。
 * 选项展开的那一面是浏览器自己画的，跟着样式表上的 color-scheme 走深浅。
 */
export function SelectInput({
  label,
  hint,
  error,
  children,
  className,
  id,
  "aria-describedby": describedBy,
  ...props
}: SelectInputProps) {
  const autoId = useId();
  const inputId = id ?? autoId;
  const noteId = `${inputId}-note`;
  const failed = error !== undefined && error !== null;
  // 调用方自己指的说明和这里的错误、补充并在一起，读屏软件两样都念。
  const description = [describedBy, (error ?? hint) ? noteId : undefined].filter(Boolean).join(" ");
  return (
    <div className="space-y-1.5">
      <label htmlFor={inputId} className="block font-medium">
        {label}
      </label>
      <div className="relative">
        <select
          id={inputId}
          aria-invalid={failed ? true : undefined}
          aria-describedby={description || undefined}
          className={cn(fieldClass(failed), "h-9 appearance-none pr-8", className)}
          {...props}
        >
          {children}
        </select>
        <ChevronDown
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 right-2.5 size-4 -translate-y-1/2 text-ink-3"
        />
      </div>
      {failed ? (
        <p id={noteId} role="alert" className="text-destructive">
          {error}
        </p>
      ) : hint !== undefined ? (
        <p id={noteId} className="text-ink-2">
          {hint}
        </p>
      ) : null}
    </div>
  );
}
