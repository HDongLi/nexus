import {
  Button,
  InlineCode,
  ItemAvatar,
  Notice,
  Panel,
  StatusBadge,
  buttonClass,
} from "@nexus/ui-kit";
import { Link } from "@tanstack/react-router";
import {
  Database,
  FlaskConical,
  FolderGit2,
  FolderOpen,
  GitCommitHorizontal,
  ListTodo,
  MessagesSquare,
  Users,
} from "lucide-react";
import {
  projectHealthBadge,
  type DevChannel,
  type WorkbenchProjectRow,
} from "../../lib/dev-workbench.ts";
import { avatarOf, displayNameOf, shortCommit, type ProjectDetail } from "../../lib/projects.ts";
import { formatLocalTime } from "../../lib/time.ts";
import type { StickySource } from "../../lib/use-dev-workbench.ts";

export interface ProjectFocusHeaderProps {
  row: WorkbenchProjectRow;
  detail: StickySource<{ project: ProjectDetail }>;
  channel: DevChannel;
  onChannelChange: (next: DevChannel) => void;
  topicCount: number;
  workstationCount: number;
  blockedCount: number;
  canManageTeam?: boolean;
  isCollaboratorOnly?: boolean;
  onOpenTeam?: () => void;
}

/**
 * 聚焦工程摘要头与双通道分段切换器（2026-12-07 DW-09；2026-12-10 T-0114 设计 1B §1.1、§6）：
 * - 展示工程身份、运行健康灯号、默认分支最新提交及专项页快捷链接；
 * - 提供「探索与问答（channel=ask）」与「施工工位（channel=build）」分段切换器。
 */
export function ProjectFocusHeader({
  row,
  detail,
  channel,
  onChannelChange,
  topicCount,
  workstationCount,
  blockedCount,
  canManageTeam = false,
  isCollaboratorOnly = false,
  onOpenTeam,
}: ProjectFocusHeaderProps) {
  const { project } = row;
  const health = projectHealthBadge(row);
  const head = detail.data?.project.head;

  return (
    <Panel aria-label="选中工程抬头" bodyClassName="space-y-3.5 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <ItemAvatar letter={avatarOf(project)} className="size-10 text-body" />
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="truncate text-body font-semibold text-foreground">
                {displayNameOf(project)}
              </h2>
              <StatusBadge tone={health.tone}>{health.label}</StatusBadge>
              {isCollaboratorOnly ? <StatusBadge tone="neutral">协作者</StatusBadge> : null}
            </div>
            <div className="flex flex-wrap items-center gap-2 text-caption text-ink-3">
              <InlineCode>{project.slug}</InlineCode>
              {row.conflictSandboxes > 0 ? <StatusBadge tone="fail">有冲突记录</StatusBadge> : null}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {canManageTeam && onOpenTeam !== undefined ? (
            <Button variant="secondary" size="sm" onClick={onOpenTeam}>
              <Users />
              协作与权限
            </Button>
          ) : null}
          <nav aria-label="工程快捷入口" className="flex flex-wrap gap-1.5">
            <Link
              to="/projects/$projectId"
              params={{ projectId: project.id }}
              className={buttonClass({ variant: "ghost", size: "sm" })}
            >
              <FolderGit2 />
              详情
            </Link>
            <Link
              to="/projects/$projectId/docs"
              params={{ projectId: project.id }}
              className={buttonClass({ variant: "ghost", size: "sm" })}
            >
              <FolderOpen />
              文档
            </Link>
            <Link
              to="/projects/$projectId/data"
              params={{ projectId: project.id }}
              className={buttonClass({ variant: "ghost", size: "sm" })}
            >
              <Database />
              数据
            </Link>
            <Link
              to="/projects/$projectId/queue"
              params={{ projectId: project.id }}
              className={buttonClass({ variant: "ghost", size: "sm" })}
            >
              <ListTodo />
              队列
            </Link>
          </nav>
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

      <div
        role="group"
        aria-label="工作台通道"
        className="flex flex-wrap items-center gap-2 rounded-control bg-fill p-1"
      >
        <Button
          variant={channel === "ask" ? "default" : "ghost"}
          size="sm"
          aria-pressed={channel === "ask"}
          className="flex-1 justify-center"
          onClick={() => onChannelChange("ask")}
        >
          <MessagesSquare />
          <span>探索与问答</span>
          {topicCount > 0 ? (
            <span className="font-mono text-caption tabular-nums opacity-85">
              ({String(topicCount)})
            </span>
          ) : null}
        </Button>

        <Button
          variant={channel === "build" ? "default" : "ghost"}
          size="sm"
          aria-pressed={channel === "build"}
          className="flex-1 justify-center"
          onClick={() => onChannelChange("build")}
        >
          <FlaskConical />
          <span>施工工位</span>
          <span className="font-mono text-caption tabular-nums opacity-85">
            ({String(workstationCount)})
          </span>
          {blockedCount > 0 ? (
            <StatusBadge tone="warn">待确认 {String(blockedCount)}</StatusBadge>
          ) : null}
        </Button>
      </div>
    </Panel>
  );
}
