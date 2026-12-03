import { CopyButton, InlineCode } from "@nexus/ui-kit";
import type { ProjectDocsModel } from "../../lib/use-project-docs.ts";

/**
 * 标题旁的「文档目录在服务器上的位置」（设计 10「页面」的「位置」一行，规格 PD-04、PD-49，2026-12-03 T-0092）：
 * 位置只从「给出位置」那一条路由来、只画在这一处；一键复制；一句「给代理说文档在这里时填它」。
 * 取失败如实说「位置取不到」，不留空（规格 PD-53）。
 */
export function LocationBar({ docs }: { docs: ProjectDocsModel }) {
  const { location } = docs;
  return (
    <div className="flex flex-wrap items-center gap-2" aria-label="文档目录的位置">
      <span className="text-ink-2">文档目录在服务器上的位置：</span>
      {location.state === "ready" ? (
        <>
          {/* 位置可能很长：允许折行，不撑宽页面。 */}
          <InlineCode className="max-w-full whitespace-normal break-all text-foreground">
            {location.text}
          </InlineCode>
          <CopyButton value={location.text} />
        </>
      ) : location.state === "failed" ? (
        <span className="text-destructive">
          位置取不到：{location.explanation.title}。{location.explanation.detail}
        </span>
      ) : (
        <span className="text-ink-3">正在取位置……</span>
      )}
      <span className="text-ink-2">给代理说文档在这里时填它</span>
    </div>
  );
}
