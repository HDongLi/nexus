import {
  Button,
  DescriptionDetail,
  DescriptionList,
  DescriptionTerm,
  InlineCode,
  ItemAvatar,
  Notice,
  PageBody,
  PageHeader,
  Panel,
  StatusBadge,
  buttonClass,
} from "@nexus/ui-kit";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, createFileRoute, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { AppTasksTokensPanel } from "../../components/app-tasks/app-tasks-tokens-panel.tsx";
import { PreviewPanel } from "../../components/preview-relay/preview-panel.tsx";
import { ClonePanel } from "../../components/projects/clone-panel.tsx";
import {
  DeleteProjectDialog,
  type DeleteProjectOutcome,
} from "../../components/projects/delete-project-dialog.tsx";
import { ProjectDetailActions } from "../../components/projects/project-detail-actions.tsx";
import { UpdateProjectDialog } from "../../components/projects/update-project-dialog.tsx";
import { api, type Outcome } from "../../lib/api.ts";
import { faceModeQuery } from "../../lib/face-mode.ts";
import { explainFailure, type Explanation } from "../../lib/failure.ts";
import { findPerson, personLabel, shortId } from "../../lib/people.ts";
import {
  avatarOf,
  displayNameOf,
  isProjectId,
  shortCommit,
  type Project,
  type ProjectDetail,
  type ProjectList,
} from "../../lib/projects.ts";
import { useCurrentUser, useExpireSession } from "../../lib/session.ts";
import { formatLocalTime } from "../../lib/time.ts";
import { useEndpoint } from "../../lib/use-endpoint.ts";

export const Route = createFileRoute("/projects/$projectId")({
  head: () => ({ meta: [{ title: "工程详情 · nexus" }] }),
  component: ProjectDetailPage,
});

/** 给人看的时间，悬停给完整的标准格式。 */
function Moment({ value }: { value: string }) {
  return (
    <time dateTime={value} title={value} className="font-mono tabular-nums">
      {formatLocalTime(value)}
    </time>
  );
}

/** 编号不存在、或者看不见（服务端一律回 404，规格 P-11）：同一张卡，一条走得通的路。 */
function MissingProject() {
  return (
    <>
      <PageHeader title="工程" />
      <PageBody>
        <Panel>
          <p className="text-ink-2">这个工程不存在，或者你看不到它。</p>
          <div className="mt-4">
            <Link to="/projects" className={buttonClass()}>
              回工程清单
            </Link>
          </div>
        </Panel>
      </PageBody>
    </>
  );
}

/**
 * 创建者一栏（规格 G-07 的换法）：详情只带 createdById，拿它去同事名录换「显示名（用户名）」。
 * 名录只列启用的账号，建过工程的又删不掉（规格 G-21）：查不到就是已停用，
 * 显示编号前八位加「已停用」小标。名录没取到时不猜，只给编号。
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

/**
 * 页面最底下的「删除工程」（规格 P-48，2026-12-02 T-0079）：单独一块，说清这是个危险动作。
 * 只有创建者和管理员看得到，判断和「改显示名」入口是同一个 canEdit（规格 P-29、P-39）。
 * 403 的话常显在这一块里：对话框说完就关，工程原样，原因留在页面上。
 */
function DeleteProjectPanel({
  project,
  canEdit,
  onDeleted,
  onGone,
  onSessionExpired,
}: {
  project: Project;
  canEdit: boolean;
  onDeleted: () => void;
  /** 别人或别的窗口已经删了：页面换成「不存在」那张卡。 */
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
    <Panel
      title="危险动作"
      aria-label="删除工程"
      // 危险的那一块给一圈淡红的边，和平常的卡分开；颜色只用有名字的类（决策记录 0004）。
      className="border border-destructive/25"
    >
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

function ProjectDetailPage() {
  const { projectId } = Route.useParams();
  const detail = useEndpoint(["projects", "detail", projectId], () =>
    api.GET("/api/v1/projects/{projectId}", { params: { path: { projectId } } }),
  );
  const me = useCurrentUser();
  const faceMode = useQuery(faceModeQuery);
  const expire = useExpireSession();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [updateOpen, setUpdateOpen] = useState(false);
  const [gone, setGone] = useState(false);
  const project = detail.data?.ok === true ? detail.data.data.project : undefined;

  // 「改显示名和头像字」只有创建者和管理员看得到（规格 P-29）：判断只用清单或详情里的
  // createdById 和「我是谁」里的 id、isAdmin，不另问接口。删除入口是同一个判断（规格 P-39）。
  const canEdit = me.data !== undefined && (me.data.id === project?.createdById || me.data.isAdmin);

  if (!isProjectId(projectId)) return <MissingProject />;
  // 不是编号的形状就不问接口了：地址栏里手滑的地址，按不存在处理。
  if (detail.data && !detail.data.ok && detail.data.failure.code === "not_found")
    return <MissingProject />;
  // 删到一半发现别人已经删了（404）：不用等下一次取数，当场换成「不存在」那张卡。
  if (gone) return <MissingProject />;

  // 改成了：详情里的记录换新的（最新提交不变），清单里的那一条也跟着换，两边不再各取一次。
  const onUpdated = (next: Project): void => {
    setUpdateOpen(false);
    queryClient.setQueryData<Outcome<{ project: ProjectDetail }>>(
      ["projects", "detail", projectId],
      (old) =>
        old !== undefined && old.ok
          ? { ok: true, data: { project: { ...old.data.project, ...next } } }
          : old,
    );
    queryClient.setQueryData<Outcome<ProjectList>>(["projects", "list"], (old) =>
      old !== undefined && old.ok
        ? {
            ok: true,
            data: {
              projects: old.data.projects.map((p) => (p.id === next.id ? { ...p, ...next } : p)),
            },
          }
        : old,
    );
  };

  const head = detail.data?.ok ? detail.data.data.project.head : undefined;
  const failureText = (): Explanation | null =>
    detail.data && !detail.data.ok
      ? explainFailure(detail.data.failure, detail.data.details)
      : null;
  const text = failureText();

  // 删成了（规格 P-48）：先把它从清单缓存里摘掉，再回清单并带上短名——清单页据此说一句
  // 「已删除 <短名>」。那句话跟着这一次跳转走，刷新就不在，不另存。清单随后照常重取，两边一致。
  const onDeleted = (): void => {
    const slug = project?.slug ?? "";
    queryClient.setQueryData<Outcome<ProjectList>>(["projects", "list"], (old) =>
      old !== undefined && old.ok
        ? { ok: true, data: { projects: old.data.projects.filter((p) => p.id !== projectId) } }
        : old,
    );
    queryClient.removeQueries({ queryKey: ["projects", "detail", projectId] });
    void navigate({ to: "/projects", search: { deleted: slug }, replace: true });
  };

  return (
    <>
      {detail.data?.ok ? (
        <PageHeader
          title={displayNameOf(detail.data.data.project)}
          actions={
            // 动作位单做成组件（2026-12-03 T-0092 加「文档」入口时拆的，这个路由文件不超 400 行）。
            <ProjectDetailActions
              projectId={projectId}
              canEdit={canEdit}
              onEdit={() => setUpdateOpen(true)}
            />
          }
        />
      ) : (
        <PageHeader title="工程详情" />
      )}
      <PageBody>
        {detail.data?.ok ? (
          <>
            <Panel title="基本信息">
              <div className="mb-4">
                <ItemAvatar
                  letter={avatarOf(detail.data.data.project)}
                  className="size-10 text-body"
                />
              </div>
              <DescriptionList>
                <DescriptionTerm>显示名</DescriptionTerm>
                <DescriptionDetail>{displayNameOf(detail.data.data.project)}</DescriptionDetail>
                <DescriptionTerm>短名</DescriptionTerm>
                <DescriptionDetail>
                  <InlineCode>{detail.data.data.project.slug}</InlineCode>
                </DescriptionDetail>
                <DescriptionTerm>头像字</DescriptionTerm>
                <DescriptionDetail>
                  {detail.data.data.project.avatar === "" ? (
                    <span className="text-ink-3">未设置</span>
                  ) : (
                    detail.data.data.project.avatar
                  )}
                </DescriptionDetail>
                <DescriptionTerm>创建者</DescriptionTerm>
                <DescriptionDetail>
                  <Creator id={detail.data.data.project.createdById} />
                </DescriptionDetail>
                <DescriptionTerm>创建时间</DescriptionTerm>
                <DescriptionDetail>
                  <Moment value={detail.data.data.project.createdAt} />
                </DescriptionDetail>
              </DescriptionList>
            </Panel>
            <Panel title="最新提交">
              {head !== undefined ? (
                <DescriptionList>
                  <DescriptionTerm>编号</DescriptionTerm>
                  <DescriptionDetail>
                    {/* 只显示前八位，悬停给全的，对日志时用。 */}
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
            {/* 克隆地址在最新提交下面（规格 GA-34）；单做成一块，这个文件不超 400 行（铁律 8）。 */}
            <ClonePanel slug={detail.data.data.project.slug} />
            {faceMode.data !== undefined && faceMode.data !== "prod" ? (
              <PreviewPanel projectId={projectId} projectSlug={detail.data.data.project.slug} />
            ) : null}
            {/* 托管应用任务投递令牌仅管理员在含开发队列的部署面可见，普通用户与 prod 模式不挂载且零请求（规格 AT-18）。 */}
            {me.data?.isAdmin === true &&
            faceMode.data !== undefined &&
            faceMode.data !== "prod" ? (
              <AppTasksTokensPanel projectId={detail.data.data.project.id} />
            ) : null}
            {/* 入口在页面最底下，单独一块（设计 08「页面」）。 */}
            <DeleteProjectPanel
              project={detail.data.data.project}
              canEdit={canEdit}
              onDeleted={onDeleted}
              onGone={() => setGone(true)}
              onSessionExpired={() => expire()}
            />
          </>
        ) : null}
        {text !== null ? (
          <Panel>
            <Notice tone="error" title={text.title} requestId={text.requestId}>
              {text.detail}
            </Notice>
          </Panel>
        ) : null}
        {detail.isPending ? <p className="text-ink-2">正在取工程……</p> : null}
      </PageBody>
      {updateOpen && detail.data?.ok ? (
        <UpdateProjectDialog
          project={detail.data.data.project}
          onClose={() => setUpdateOpen(false)}
          onUpdated={onUpdated}
          onSessionExpired={() => {
            setUpdateOpen(false);
            expire();
          }}
        />
      ) : null}
    </>
  );
}
