import { InlineCode, ItemAvatar, Notice, Panel, StatusBadge, buttonClass } from "@nexus/ui-kit";
import { Link } from "@tanstack/react-router";
import {
  Database,
  FolderGit2,
  FolderOpen,
  GitCommitHorizontal,
  ListTodo,
  MessagesSquare,
} from "lucide-react";
import type { WorkbenchProjectRow } from "../../lib/dev-workbench.ts";
import { avatarOf, displayNameOf, shortCommit, type ProjectDetail } from "../../lib/projects.ts";
import { overviewDot } from "../../lib/sessions.ts";
import { formatLocalTime } from "../../lib/time.ts";
import type { StickySource } from "../../lib/use-dev-workbench.ts";

export interface ProjectFocusHeaderProps {
  row: WorkbenchProjectRow;
  detail: StickySource<{ project: ProjectDetail }>;
}

/**
 * 选中工程聚焦区抬头卡（Phase 2A D1，DW-09、DW-13、DW-18，2026-12-07）：
 * 展示头像、显示名、短名、主会话态、默认分支最新提交（8 位短哈希 + 本地时间 + 标题）
 * 以及 5 个直达专项页面的深链按钮。
 */
export function ProjectFocusHeader({ row, detail }: ProjectFocusHeaderProps) {
  const { project } = row;
  const dot = overviewDot({ session: row.sessionState?.session ?? null });
  const head = detail.data?.project.head;

  return (
    <Panel aria-label="选中工程抬头" bodyClassName="space-y-4 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <ItemAvatar letter={avatarOf(project)} className="size-10 text-body" />
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="truncate text-body font-semibold text-foreground">
                {displayNameOf(project)}
              </h2>
              <StatusBadge tone={dot.tone}>{dot.label}</StatusBadge>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-caption text-ink-3">
              <InlineCode>{project.slug}</InlineCode>
              {row.conflictSandboxes > 0 ? <StatusBadge tone="warn">有冲突记录</StatusBadge> : null}
            </div>
          </div>
        </div>
      </div>

      {detail.failure !== null ? (
        <Notice tone="error" title="工程详情拉取失败" requestId={detail.failure.requestId}>
          {detail.failure.detail}
        </Notice>
      ) : null}

      {head !== undefined ? (
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 rounded-control bg-fill px-3 py-2 text-caption">
          <GitCommitHorizontal aria-hidden="true" className="size-4 shrink-0 text-ink-3" />
          <InlineCode>
            <span title={head.commitId}>{shortCommit(head.commitId)}</span>
          </InlineCode>
          <time
            dateTime={head.committedAt}
            title={head.committedAt}
            className="shrink-0 font-mono tabular-nums text-ink-3"
          >
            {formatLocalTime(head.committedAt)}
          </time>
          <span className="min-w-0 flex-1 truncate text-ink-2" title={head.subject}>
            {head.subject}
          </span>
        </div>
      ) : detail.loading ? (
        <p className="text-caption text-ink-2">正在取最新提交……</p>
      ) : null}

      <nav aria-label="工程快捷入口" className="flex flex-wrap gap-2">
        <Link
          to="/sessions/$projectId"
          params={{ projectId: project.id }}
          className={buttonClass({ variant: "secondary", size: "sm" })}
        >
          <MessagesSquare />
          会话
        </Link>
        <Link
          to="/projects/$projectId/queue"
          params={{ projectId: project.id }}
          className={buttonClass({ variant: "secondary", size: "sm" })}
        >
          <ListTodo />
          队列
        </Link>
        <Link
          to="/projects/$projectId"
          params={{ projectId: project.id }}
          className={buttonClass({ variant: "secondary", size: "sm" })}
        >
          <FolderGit2 />
          详情
        </Link>
        <Link
          to="/projects/$projectId/docs"
          params={{ projectId: project.id }}
          className={buttonClass({ variant: "secondary", size: "sm" })}
        >
          <FolderOpen />
          文档
        </Link>
        <Link
          to="/projects/$projectId/data"
          params={{ projectId: project.id }}
          className={buttonClass({ variant: "secondary", size: "sm" })}
        >
          <Database />
          数据
        </Link>
      </nav>
    </Panel>
  );
}
