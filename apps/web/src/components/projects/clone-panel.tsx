import { CopyButton, InlineCode, Panel } from "@nexus/ui-kit";
import { Link } from "@tanstack/react-router";
import { cloneUrl } from "../../lib/git-access.ts";

/**
 * 工程详情页的「克隆」块（设计 07「页面」，规格 GA-34，2026-12-03 T-0075）：克隆地址、一键复制、
 * 一句「口令处填访问令牌」链到访问令牌页。放在「最新提交」那一块下面，单做成一块：详情页的路由文件
 * 已经三百多行，再加就过了单文件 400 行的线（铁律 8）。
 * 地址由页面拼：同源部署下页面的源就是平台地址（规格 I-37、任务书 §3.4），所以不给 Project 加键。
 * 看得见工程的人都看得到这块——能不能克隆、推送由 Git 端点按同一套可见性判（规格 GA-12）。
 */
export function ClonePanel({ slug }: { slug: string }) {
  const url = cloneUrl(window.location.origin, slug);
  return (
    <Panel title="克隆" aria-label="克隆">
      <p className="text-ink-2">在自己电脑上克隆这个工程：</p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {/* 地址可能很长（带端口的开发地址、长的域名）：允许折行，不撑宽页面。 */}
        <InlineCode className="max-w-full whitespace-normal break-all">{url}</InlineCode>
        <CopyButton value={url} />
      </div>
      <p className="mt-3 text-ink-2">
        口令处填
        <Link to="/access-tokens" className="text-primary underline-offset-4 hover:underline">
          访问令牌
        </Link>
        ，用户名随意。
      </p>
    </Panel>
  );
}
