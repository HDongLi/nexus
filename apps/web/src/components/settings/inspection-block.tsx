import type { ReactNode } from "react";
import type { InspectionStatus } from "../../lib/inspection.ts";

/**
 * 「安检」一栏里一块（状态、配置、自检、最近的记录）的壳：一条细分隔线、一个小标题，下面是内容
 * 或者「不下结论」的那一句（设计 12「页面」，2026-12-03 T-0096）。
 * 状态没取到时四块都不下结论：不画控件、不替服务器猜「关着」还是「开着」，只说取不到。
 */
export interface BlockProps {
  /** 状态取到了才有。 */
  status: InspectionStatus | undefined;
  /** 状态没取到时这一块显示的那一句（正在取、取不到各一句）；取到了是 null。 */
  placeholder: string | null;
}

export function Block({
  title,
  status,
  placeholder,
  children,
}: BlockProps & { title: string; children: ReactNode }) {
  return (
    <div className="border-t border-border pt-4">
      <h3 className="text-ui font-medium text-foreground">{title}</h3>
      {status === undefined ? <p className="mt-2 text-ui text-ink-2">{placeholder}</p> : children}
    </div>
  );
}
