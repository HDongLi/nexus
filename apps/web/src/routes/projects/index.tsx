import {
  Button,
  ItemAvatar,
  ItemList,
  ItemMain,
  ItemMeta,
  itemRowClass,
  Notice,
  PageBody,
  PageHeader,
  Panel,
} from "@nexus/ui-kit";
import { useQueryClient } from "@tanstack/react-query";
import { Link, createFileRoute, useNavigate } from "@tanstack/react-router";
import { Plus, RefreshCw, X } from "lucide-react";
import { useState } from "react";
import { CreateProjectDialog } from "../../components/projects/create-project-dialog.tsx";
import { api, type Outcome } from "../../lib/api.ts";
import { explainFailure } from "../../lib/failure.ts";
import {
  avatarOf,
  deletedNoticeOf,
  displayNameOf,
  type Project,
  type ProjectList,
} from "../../lib/projects.ts";
import { useExpireSession } from "../../lib/session.ts";
import { formatLocalTime } from "../../lib/time.ts";
import { useEndpoint } from "../../lib/use-endpoint.ts";

export const Route = createFileRoute("/projects/")({
  head: () => ({ meta: [{ title: "工程 · nexus" }] }),
  // 删成之后从详情页带来的短名（规格 P-48）：只在地址栏里走一遭，刷新、点侧栏回来都不带，所以不残留。
  // 只认一个 deleted 字符串；别的键原样留着不报错（清单页自己没有别的 search）。
  validateSearch: (search: Record<string, unknown>): Record<string, unknown> => search ?? {},
  component: ProjectsPage,
});

/**
 * 清单上那句「已删除 <短名>」（规格 P-48）：做成了什么、工程已经不在，用一条绿色的提示说，不是弹窗。
 * 可以关掉；关掉就把地址栏里那个短名去掉，刷新也不回来。
 */
function DeletedNotice({ slug }: { slug: string }) {
  const navigate = useNavigate();
  return (
    <Notice tone="success" title={`已删除 ${slug}`} className="relative mb-4 pr-11">
      <p>工程已经不在清单里，短名 {slug} 可以给别的工程用。</p>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="关闭提示"
        className="absolute top-2 right-2"
        onClick={() => void navigate({ to: "/projects", search: {}, replace: true })}
      >
        <X />
      </Button>
    </Notice>
  );
}

/** 创建时间。宽屏占行右侧的一列；窄屏行右没有空间，折进主列，缀在短名前面。 */
function CreatedAt({ value, aside }: { value: string; aside?: boolean }) {
  const stamp = (
    <time dateTime={value} title={value}>
      {formatLocalTime(value)}
    </time>
  );
  if (aside) return <ItemMeta className="hidden md:block">{stamp}</ItemMeta>;
  return (
    <span className="md:hidden">
      {stamp}
      {" · "}
    </span>
  );
}

/** 一行工程：头像字、显示名（空则短名）、短名、创建时间。整行是一个链接。 */
function ProjectRow({ project }: { project: Project }) {
  return (
    <li>
      <Link to="/projects/$projectId" params={{ projectId: project.id }} className={itemRowClass()}>
        <ItemAvatar letter={avatarOf(project)} />
        <ItemMain
          title={displayNameOf(project)}
          subtitle={
            <>
              <CreatedAt value={project.createdAt} />
              {project.slug}
            </>
          }
        />
        <CreatedAt value={project.createdAt} aside />
      </Link>
    </li>
  );
}

function ProjectsPage() {
  const projects = useEndpoint(["projects", "list"], () => api.GET("/api/v1/projects"));
  const queryClient = useQueryClient();
  const expire = useExpireSession();
  const [createOpen, setCreateOpen] = useState(false);
  const deleted = deletedNoticeOf(Route.useSearch());

  // 新建成了就把接口回的那条并进清单缓存的最前（接口按创建时间降序，新的在前）：
  // 2026-12-12 T-0132：CreateProjectDialog 内部已调 primeCreatedProjectInCache 预热同一缓存，按 id 去重防重复行。
  const onCreated = (project: Project): void => {
    setCreateOpen(false);
    queryClient.setQueryData<Outcome<ProjectList>>(["projects", "list"], (old) => {
      if (old === undefined || !old.ok) return { ok: true, data: { projects: [project] } };
      const rest = old.data.projects.filter((item) => item.id !== project.id);
      return { ok: true, data: { projects: [project, ...rest] } };
    });
  };

  const refresh = (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label="刷新"
      onClick={() => void projects.refetch()}
    >
      <RefreshCw />
    </Button>
  );

  return (
    <>
      <PageHeader
        title="工程"
        description="看得见的工程，新的在前"
        actions={
          <>
            {refresh}
            <Button onClick={() => setCreateOpen(true)}>
              <Plus />
              新建工程
            </Button>
          </>
        }
      />
      <PageBody wide>
        {deleted !== null ? <DeletedNotice slug={deleted.slug} /> : null}
        <Panel title="工程清单" aria-label="工程清单">
          {projects.data?.ok ? (
            projects.data.data.projects.length > 0 ? (
              <ItemList aria-label="工程清单">
                {projects.data.data.projects.map((project) => (
                  <ProjectRow key={project.id} project={project} />
                ))}
              </ItemList>
            ) : (
              // 空清单给一句引导，不是一张空表（规格 P-38）。
              <div className="py-8 text-center">
                <p className="text-ink-2">还没有工程。新建第一个。</p>
                <div className="mt-4">
                  <Button onClick={() => setCreateOpen(true)}>
                    <Plus />
                    新建工程
                  </Button>
                </div>
              </div>
            )
          ) : null}
          {projects.data && !projects.data.ok ? (
            <Notice
              tone="error"
              title={explainFailure(projects.data.failure).title}
              requestId={explainFailure(projects.data.failure).requestId}
            >
              {explainFailure(projects.data.failure).detail}
            </Notice>
          ) : null}
          {projects.isPending ? <p className="text-ink-2">正在取工程……</p> : null}
        </Panel>
      </PageBody>
      {createOpen ? (
        <CreateProjectDialog
          onClose={() => setCreateOpen(false)}
          onCreated={onCreated}
          onSessionExpired={() => {
            setCreateOpen(false);
            expire();
          }}
        />
      ) : null}
    </>
  );
}
