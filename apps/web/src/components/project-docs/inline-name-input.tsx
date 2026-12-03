import { Button, fieldClass } from "@nexus/ui-kit";
import { useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import type { Explanation } from "../../lib/failure.ts";

/**
 * 行内的名字输入框（设计 10「新建」「改名、移动、新建」，规格 PD-53，2026-12-03 T-0092）：新建文件夹、新建文件、改名共用。
 * 回车提交、Esc 取消（Esc 不往外传：页面把 Esc 当「回工程详情」，这里先接住）；失败挨着输入框常显。
 * 提交是异步的：请求在途时按钮点不动，Esc 也不理（结果不该被错过）。
 */
export function InlineNameInput({
  label,
  initial = "",
  placeholder,
  submitLabel,
  onSubmit,
  onCancel,
}: {
  /** 给读屏软件的名字。 */
  label: string;
  initial?: string;
  placeholder: string;
  submitLabel: string;
  /** 回 null 是成了；回一句是失败，挨着输入框常显，输入留着。 */
  onSubmit: (name: string) => Promise<Explanation | null>;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const [failure, setFailure] = useState<Explanation | null>(null);
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    const result = await onSubmit(value.trim());
    inFlight.current = false;
    setPending(false);
    // 成了这一行就卸载，setFailure(false) 落不到；留着不碍事。
    setFailure(result);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    if (!inFlight.current) onCancel();
  };

  return (
    <li className="rounded-control bg-fill px-3 py-2">
      <form className="flex flex-wrap items-start gap-2" onSubmit={(event) => void submit(event)}>
        <div className="min-w-48 flex-1">
          <label className="sr-only">{label}</label>
          <input
            autoFocus
            aria-label={label}
            className={fieldClass(failure !== null)}
            value={value}
            placeholder={placeholder}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setValue(event.target.value)}
            onKeyDown={onKeyDown}
          />
          {failure !== null ? (
            <p role="alert" className="mt-1 text-destructive">
              {failure.title}。{failure.detail}
            </p>
          ) : null}
        </div>
        <Button type="submit" size="sm" disabled={pending || value.trim() === ""}>
          {submitLabel}
        </Button>
        <Button variant="ghost" size="sm" onClick={onCancel} disabled={pending}>
          取消
        </Button>
      </form>
    </li>
  );
}
