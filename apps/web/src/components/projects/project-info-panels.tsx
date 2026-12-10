import {
  Button,
  DescriptionDetail,
  DescriptionList,
  DescriptionTerm,
  InlineCode,
  ItemAvatar,
  Notice,
  Panel,
  StatusBadge,
} from "@nexus/ui-kit";
import { useState } from "react";
import { api } from "../../lib/api.ts";
import type { Explanation } from "../../lib/failure.ts";
import { findPerson, personLabel, shortId } from "../../lib/people.ts";
import {
  avatarOf,
  displayNameOf,
  shortCommit,
  type Project,
  type ProjectDetail,
} from "../../lib/projects.ts";
import { formatLocalTime } from "../../lib/time.ts";
import { useEndpoint } from "../../lib/use-endpoint.ts";
import { DeleteProjectDialog, type DeleteProjectOutcome } from "./delete-project-dialog.tsx";

function Moment({ value }: { value: string }) {
  return (
    <time dateTime={value} title={value} className="font-mono tabular-nums">
      {formatLocalTime(value)}
    </time>
  );
}

/**
 * 创建者一栏（规格 G-07 的换法）：详情只带 createdById，拿它去同事名录换「显示名（用户名）」。
 * 名录只列启用的账号，建过工程的又删不掉（规格 G-21）：查不到就是已停用，显示编号前八位加「已停用」小标。
 */
function Creator({ id }: { id: string }) {
  const people = useEndpoint(["people"], () => api.GET("/api/v1/people"));
  if (people.isPending) return <span className="text-ink-3">正在取……</span>;
  if (people.data?.ok === true) {
    const person = findPerson(id, people.data.data.people);
    if (person !== undefined) return <span>{personLabel(person)}</span>;
    return (
      <span className="inline-flex items-center gap-2">
        <span className="font-mono" title={id}>
          {shortId(id)}
        </span>
        <StatusBadge tone="warn">已停用</StatusBadge>
      </span>
    );
  }
  return (
    <span className="font-mono" title={id}>
      {shortId(id)}
    </span>
  );
}

/** 工程详情页「基本信息」与「最新提交」展示卡（2026-12-10 T-0116 从路由文件拆出以守 300 行红线）。 */
export function ProjectSummaryPanels({ project }: { project: ProjectDetail }) {
  const { head } = project;
  return (
    <>
      <Panel title="基本信息">
        <div className="mb-4">
          <ItemAvatar letter={avatarOf(project)} className="size-10 text-body" />
        </div>
        <DescriptionList>
          <DescriptionTerm>显示名</DescriptionTerm>
          <DescriptionDetail>{displayNameOf(project)}</DescriptionDetail>
          <DescriptionTerm>短名</DescriptionTerm>
          <DescriptionDetail>
            <InlineCode>{project.slug}</InlineCode>
          </DescriptionDetail>
          <DescriptionTerm>头像字</DescriptionTerm>
          <DescriptionDetail>
            {project.avatar === "" ? <span className="text-ink-3">未设置</span> : project.avatar}
          </DescriptionDetail>
          <DescriptionTerm>创建者</DescriptionTerm>
          <DescriptionDetail>
            <Creator id={project.createdById} />
          </DescriptionDetail>
          <DescriptionTerm>创建时间</DescriptionTerm>
          <DescriptionDetail>
            <Moment value={project.createdAt} />
          </DescriptionDetail>
        </DescriptionList>
      </Panel>

      <Panel title="最新提交">
        {head !== undefined ? (
          <DescriptionList>
            <DescriptionTerm>编号</DescriptionTerm>
            <DescriptionDetail>
              <InlineCode>
                <span title={head.commitId}>{shortCommit(head.commitId)}</span>
              </InlineCode>
            </DescriptionDetail>
            <DescriptionTerm>提交时间</DescriptionTerm>
            <DescriptionDetail>
              <Moment value={head.committedAt} />
            </DescriptionDetail>
            <DescriptionTerm>标题</DescriptionTerm>
            <DescriptionDetail>{head.subject}</DescriptionDetail>
          </DescriptionList>
        ) : null}
      </Panel>
    </>
  );
}

/**
 * 页面最底下的「删除工程」（规格 P-48，2026-12-02 T-0079；2026-12-10 T-0116 升级为系统管理员与本工程管理员可见）：
 * 403 的话常显在这一块里：对话框说完就关，工程原样，原因留在页面上。
 */
export function DeleteProjectPanel({
  project,
  canEdit,
  onDeleted,
  onGone,
  onSessionExpired,
}: {
  project: Project;
  canEdit: boolean;
  onDeleted: () => void;
  onGone: () => void;
  onSessionExpired: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [forbidden, setForbidden] = useState<Explanation | null>(null);
  if (!canEdit) return null;

  const onSettled = (outcome: DeleteProjectOutcome): void => {
    setOpen(false);
    if (outcome.kind === "deleted") onDeleted();
    else if (outcome.kind === "gone") onGone();
    else setForbidden({ title: outcome.title, detail: outcome.detail });
  };

  return (
    <Panel title="危险动作" aria-label="删除工程" className="border border-destructive/25">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="font-medium">删除这个工程</p>
          <p className="text-ink-2">
            连同仓库里的全部提交和分支一起删，删了不能恢复。短名会被释放，别的工程可以用它。
          </p>
        </div>
        <Button variant="destructive" onClick={() => setOpen(true)}>
          删除工程
        </Button>
      </div>
      {forbidden !== null ? (
        <Notice tone="error" title={forbidden.title} className="mt-3">
          {forbidden.detail}
        </Notice>
      ) : null}
      {open ? (
        <DeleteProjectDialog
          project={project}
          onClose={() => setOpen(false)}
          onSettled={onSettled}
          onSessionExpired={() => {
            setOpen(false);
            onSessionExpired();
          }}
        />
      ) : null}
    </Panel>
  );
}
