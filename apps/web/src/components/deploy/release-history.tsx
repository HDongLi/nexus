import {
  Button,
  InlineCode,
  ItemList,
  Notice,
  Panel,
  SelectInput,
  StatusBadge,
  itemRowClass,
} from "@nexus/ui-kit";
import { ChevronDown, History } from "lucide-react";
import { displayNameOf, type Project } from "../../lib/projects.ts";
import type { Server } from "../../lib/servers.ts";
import {
  RELEASE_STATUS_INFO,
  TRIGGER_LABELS,
  shortReleaseCommit,
  type Release,
  type ReleaseFilter,
  type ReleaseStatus,
} from "../../lib/deploy.ts";
import type { ReleaseHistory as ReleaseHistoryData } from "../../lib/use-deploy-data.ts";
import { formatLocalTime } from "../../lib/time.ts";

const ALL = "全部";
const STATUS_OPTIONS: readonly ReleaseStatus[] = ["running", "succeeded", "failed", "interrupted"];

export interface ReleaseHistoryProps {
  history: ReleaseHistoryData;
  /** 三个过滤现在是什么；变了页面从头再读（调用方给这个组件换 key）。 */
  filter: ReleaseFilter;
  onFilter: (filter: ReleaseFilter) => void;
  /** 工程、服务器只列调用者看得见的（规格 RL-58）：工程清单和服务器清单都在页面上。 */
  projects: readonly Project[] | undefined;
  servers: readonly Server[];
  projectNameOf: (projectId: string) => string;
  /** 点开一行看七步和日志。 */
  onOpen: (releaseId: string) => void;
}

/**
 * 历史（规格 RL-58、RL-66；设计 06b「页面」，2026-11-30 T-0053）：同页的一块留痕清单——三个过滤（工程、服务器、状态），
 * 一行是时间、工程、服务器、提交前七位、触发、状态、原因，新的在前；末尾「再读一些」带着游标再取。
 * 行是一个按钮：点开看那条的七步和日志（对话框在 release-detail.tsx）。取数在 use-deploy-data.ts。
 */
export function ReleaseHistory({
  history,
  filter,
  onFilter,
  projects,
  servers,
  projectNameOf,
  onOpen,
}: ReleaseHistoryProps) {
  return (
    <Panel title="发布历史" icon={<History />} aria-label="发布历史">
      <div className="grid gap-3 sm:grid-cols-3">
        <SelectInput
          label="工程"
          value={filter.projectId}
          onChange={(event) => onFilter({ ...filter, projectId: event.target.value })}
        >
          <option value="">{ALL}</option>
          {(projects ?? []).map((project) => (
            <option key={project.id} value={project.id}>
              {displayNameOf(project)}
            </option>
          ))}
        </SelectInput>
        <SelectInput
          label="服务器"
          value={filter.serverId}
          onChange={(event) => onFilter({ ...filter, serverId: event.target.value })}
        >
          <option value="">{ALL}</option>
          {servers.map((server) => (
            <option key={server.id} value={server.id}>
              {server.name}
            </option>
          ))}
        </SelectInput>
        <SelectInput
          label="状态"
          value={filter.status}
          onChange={(event) =>
            onFilter({
              ...filter,
              status: event.target.value === "" ? "" : (event.target.value as ReleaseStatus),
            })
          }
        >
          <option value="">{ALL}</option>
          {STATUS_OPTIONS.map((status) => (
            <option key={status} value={status}>
              {RELEASE_STATUS_INFO[status].label}
            </option>
          ))}
        </SelectInput>
      </div>

      {history.failure !== null ? (
        <Notice
          tone="error"
          title="发布历史拉取失败"
          requestId={history.failure.requestId}
          className="mt-3"
        >
          {history.failure.detail}
        </Notice>
      ) : null}
      {history.loading ? <p className="mt-3 text-ink-2">正在取发布记录……</p> : null}
      {!history.loading && history.failure === null && history.releases.length === 0 ? (
        <p className="mt-3 text-ink-2">
          {filter.projectId === "" && filter.serverId === "" && filter.status === ""
            ? "还没有发布记录。"
            : "没有符合条件的发布记录。"}
        </p>
      ) : null}
      {history.releases.length > 0 ? (
        <ItemList aria-label="发布记录" className="mt-3">
          {history.releases.map((release) => (
            <li key={release.id}>
              <HistoryRow
                release={release}
                projectName={projectNameOf(release.projectId)}
                onOpen={onOpen}
              />
            </li>
          ))}
        </ItemList>
      ) : null}
      {history.hasMore ? (
        <div className="mt-3">
          <Button variant="secondary" size="sm" onClick={history.more}>
            <ChevronDown />
            再读一些
          </Button>
        </div>
      ) : null}
    </Panel>
  );
}

/** 一行留痕：整行是一个按钮，点开看七步和日志。窄屏自己折行，不横向滚动。 */
function HistoryRow({
  release,
  projectName,
  onOpen,
}: {
  release: Release;
  projectName: string;
  onOpen: (releaseId: string) => void;
}) {
  const status = RELEASE_STATUS_INFO[release.status];
  return (
    <button
      type="button"
      className={itemRowClass()}
      aria-label={`发布记录 ${projectName} ${formatLocalTime(release.startedAt)}`}
      onClick={() => onOpen(release.id)}
    >
      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
        <span className="shrink-0">
          <time
            dateTime={release.startedAt}
            title={release.startedAt}
            className="font-mono tabular-nums"
          >
            {formatLocalTime(release.startedAt)}
          </time>
        </span>
        <span className="min-w-0 break-words text-foreground">
          {projectName} → {release.serverName}
        </span>
        <InlineCode title={release.commit}>{shortReleaseCommit(release.commit)}</InlineCode>
        <span className="text-caption text-ink-3">{TRIGGER_LABELS[release.trigger]}</span>
        <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
        {release.reason !== "" ? (
          <span
            className="min-w-0 flex-1 basis-full truncate text-caption text-ink-2"
            title={release.reason}
          >
            {release.reason}
          </span>
        ) : null}
      </span>
    </button>
  );
}
