import { Notice, PageBody, PageHeader, Panel, buttonClass } from "@nexus/ui-kit";
import { Link, createFileRoute } from "@tanstack/react-router";
import { ArrowLeft, ArrowUpDown, Inbox } from "lucide-react";
import { JobList } from "../../components/data-jobs/job-list.tsx";
import { api, type Outcome } from "../../lib/api.ts";
import { dataJobsGate, splitJobs, type DataJob, type DataJobAction } from "../../lib/data-jobs.ts";
import { explainFailure, type Explanation } from "../../lib/failure.ts";
import { displayNameOf, type ProjectDetail } from "../../lib/projects.ts";
import { useDataJobs } from "../../lib/use-data-jobs.ts";
import { useEndpoint } from "../../lib/use-endpoint.ts";

/**
 * 工程下的「数据」页 `/projects/{projectId}/data`（设计 09「页面」，规格 DJ-77 到 DJ-80，2026-12-04 T-0090）。
 * 文件名里的下划线是逃出工程详情的嵌套：详情页不开 Outlet，这一页直接挂在外壳下（同队列页、文档页）。
 * 这个文件只做门和布局：进页面先问一句工程详情，看不见的工程是 404 那张卡；取数与动作在 use-data-jobs.ts，
 * 两块是「在途的」和「最近收场的」，一行在 components/data-jobs/。抬头「回工程详情」。
 * 页面没有替工程上传的入口：工单是各工程自己的网页开的（规格「未确定」），这里只看和动手。
 */

/** 清单是空的时候那句空态：如实说页面自己没有替工程上传的入口（设计 09「页面」的「空态」）。 */
const EMPTY_NOTE = "还没有数据工单。在工程的网页里上传或请求导出，这里会出现第一条。";
const OPEN_EMPTY_NOTE = "没有在途的数据工单。";
const SETTLED_EMPTY_NOTE = "最近没有收场的数据工单。";

export const Route = createFileRoute("/projects/$projectId_/data")({
  head: () => ({ meta: [{ title: "数据 · nexus" }] }),
  component: DataPageRoute,
});

function LoadingPage() {
  return (
    <>
      <PageHeader title="数据" />
      <PageBody>
        <Panel>
          <p className="text-ink-2">正在取工程……</p>
        </Panel>
      </PageBody>
    </>
  );
}

/** 编号不存在、或者看不见（规格 DJ-58：看不见和不存在回同一个 404）：同一张卡，一条走得通的路。 */
function MissingProject() {
  return (
    <>
      <PageHeader title="数据" />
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

function DataPageRoute() {
  const { projectId } = Route.useParams();
  // 标题要带工程名，顺带就是进门的那一问：看不见的工程这里先回 404。
  const detail = useEndpoint(["projects", "detail", projectId], () =>
    api.GET("/api/v1/projects/{projectId}", { params: { path: { projectId } } }),
  );
  const gate = dataJobsGate(projectId, detail.data);
  if (gate.kind === "missing") return <MissingProject />;
  if (gate.kind === "pending") return <LoadingPage />;
  if (gate.kind === "failed") {
    const said = gate.explanation;
    return (
      <>
        <PageHeader title="数据" />
        <PageBody>
          <Panel>
            <Notice tone="error" title={said.title} requestId={said.requestId}>
              {said.detail}
            </Notice>
          </Panel>
        </PageBody>
      </>
    );
  }
  return <DataPage projectId={projectId} project={gate.project} />;
}

/** 一处取数的失败给人看的样子；取到了、或还没取回 null。 */
function failureOf<T>(outcome: Outcome<T> | undefined): Explanation | null {
  return outcome !== undefined && !outcome.ok
    ? explainFailure(outcome.failure, outcome.details)
    : null;
}

function DataPage({ projectId, project }: { projectId: string; project: ProjectDetail }) {
  const { list, pendingIds, failures, stagingGone, act } = useDataJobs(projectId);
  const jobs = list.data?.ok === true ? list.data.data.dataJobs : undefined;
  const split = jobs === undefined ? undefined : splitJobs(jobs);
  // 取失败如实说（规格 DJ-79）：不显示成「还没有」。
  const listFailure = failureOf(list.data);
  const loading = split === undefined && listFailure === null;
  const listProps = {
    pendingIds,
    failures,
    stagingGone,
    onAction: (job: DataJob, action: DataJobAction): void => void act(job, action),
  };

  return (
    <>
      <PageHeader
        title={`${displayNameOf(project)} · 数据`}
        actions={
          <Link
            to="/projects/$projectId"
            params={{ projectId }}
            className={buttonClass({ variant: "secondary", size: "sm" })}
          >
            <ArrowLeft />
            回工程详情
          </Link>
        }
      />
      <PageBody wide>
        <Panel title="在途的" icon={<ArrowUpDown />} aria-label="在途的数据工单">
          {listFailure !== null ? (
            <Notice tone="error" title="数据工单清单拉取失败" requestId={listFailure.requestId}>
              {listFailure.detail}
            </Notice>
          ) : null}
          {loading ? <p className="text-ink-2">正在取数据工单……</p> : null}
          {split !== undefined && split.open.length === 0 ? (
            <p className="text-ink-2">{jobs?.length === 0 ? EMPTY_NOTE : OPEN_EMPTY_NOTE}</p>
          ) : null}
          {split !== undefined && split.open.length > 0 ? (
            <JobList label="在途的数据工单" jobs={split.open} {...listProps} />
          ) : null}
        </Panel>
        <Panel title="最近收场的" icon={<Inbox />} aria-label="最近收场的数据工单">
          {loading ? <p className="text-ink-2">正在取数据工单……</p> : null}
          {split !== undefined && split.settled.length === 0 ? (
            <p className="text-ink-2">{SETTLED_EMPTY_NOTE}</p>
          ) : null}
          {split !== undefined && split.settled.length > 0 ? (
            <JobList label="最近收场的数据工单" jobs={split.settled} {...listProps} />
          ) : null}
        </Panel>
      </PageBody>
    </>
  );
}
