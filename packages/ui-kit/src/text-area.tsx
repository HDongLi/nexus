import { useId, type ReactNode, type RefAttributes, type TextareaHTMLAttributes } from "react";
import { cn } from "./cn.ts";
import { fieldClass } from "./text-input.tsx";

export interface TextAreaProps
  extends TextareaHTMLAttributes<HTMLTextAreaElement>, RefAttributes<HTMLTextAreaElement> {
  label: ReactNode;
  /** 字段下面的一句补充，出错时让位给错误。 */
  hint?: ReactNode;
  /** 行内常显的错误说明（实弹条款 2：失败要说清楚为什么、怎么办）。 */
  error?: ReactNode;
}

/**
 * 多行输入框（2026-11-29，队列页的入队框第一次要它）。标签在上，外观同单行输入框；
 * 高度跟着行数走，最矮和单行的一样，人可以自己拖高。
 */
export function TextArea({
  label,
  hint,
  error,
  className,
  id,
  "aria-describedby": describedBy,
  ...props
}: TextAreaProps) {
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
      <textarea
        id={inputId}
        aria-invalid={failed ? true : undefined}
        aria-describedby={description || undefined}
        className={cn(fieldClass(failed), "min-h-9 resize-y py-2", className)}
        {...props}
      />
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
