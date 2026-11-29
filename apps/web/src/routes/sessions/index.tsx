import {
  ItemAvatar,
  ItemList,
  ItemMain,
  ItemMeta,
  itemRowClass,
  Notice,
  PageBody,
  PageHeader,
  Panel,
  StatusBadge,
} from "@nexus/ui-kit";
import { Link, createFileRoute } from "@tanstack/react-router";
import { api } from "../../lib/api.ts";
import { explainFailure } from "../../lib/failure.ts";
import { avatarOf, displayNameOf, type ProjectList } from "../../lib/projects.ts";
import { overviewCounts, overviewDot, type ProjectState } from "../../lib/sessions.ts";
import { useEndpoint } from "../../lib/use-endpoint.ts";

export const Route = createFileRoute("/sessions/")({
  head: () => ({ meta: [{ title: "会话 · nexus" }] }),
  component: SessionsOverviewPage,
});

/** 总览的轮询间隔（设计 04「页面」：5 秒）。 */
const OVERVIEW_POLL_MS = 5000;

/**
 * 工作台总览（A-08、A-71）：看得见的每个工程一个点，5 秒轮询。
 * 总览只回工程编号，名字与头像字从工程清单里并（两边同一套可见性，数量对得上）。
 * 拉取失败如实说「拉取失败」，不显示成「还没有」（A-71）。
 */
function SessionsOverviewPage() {
  const overview = useEndpoint(
    ["sessions", "overview"],
    () => api.GET("/api/v1/overview"),
    OVERVIEW_POLL_MS,
  );
  const projects = useEndpoint(["projects", "list"], () => api.GET("/api/v1/projects"));

  const byId = new Map<string, ProjectList["projects"][number]>();
  if (projects.data?.ok) {
    for (const project of projects.data.data.projects) byId.set(project.id, project);
  }

  const states = overview.data?.ok ? overview.data.data.projects : undefined;
  const overviewFailure =
    overview.data && !overview.data.ok ? explainFailure(overview.data.failure) : null;

  return (
    <>
      <PageHeader title="会话" description="每个工程一个点：没起、空闲、在干活" />
      <PageBody wide>
        <Panel title="工程态势" aria-label="工程态势">
          {states !== undefined ? (
            states.length > 0 ? (
              <ItemList aria-label="工程态势">
                {states.map((state) => (
                  <OverviewRow
                    key={state.projectId}
                    state={state}
                    project={byId.get(state.projectId)}
                  />
                ))}
              </ItemList>
            ) : (
              <div className="py-8 text-center">
                <p className="text-ink-2">还没有看得见的工程。</p>
              </div>
            )
          ) : null}
          {overviewFailure !== null ? (
            // A-71：清单拉取失败要如实说。标题就是「拉取失败」，原因跟在后面。
            <Notice tone="error" title="拉取失败" requestId={overviewFailure.requestId}>
              {overviewFailure.detail}
            </Notice>
          ) : null}
          {overview.isPending ? <p className="text-ink-2">正在取总览……</p> : null}
        </Panel>
      </PageBody>
    </>
  );
}

/** 总览里一个工程的一行：整行是进会话页的链接。 */
function OverviewRow({
  state,
  project,
}: {
  state: ProjectState;
  project: ProjectList["projects"][number] | undefined;
}) {
  const dot = overviewDot(state);
  const title = project !== undefined ? displayNameOf(project) : state.projectId.slice(0, 8);
  return (
    <li>
      <Link
        to="/sessions/$projectId"
        params={{ projectId: state.projectId }}
        className={itemRowClass()}
      >
        <ItemAvatar letter={project !== undefined ? avatarOf(project) : "?"} />
        <ItemMain
          title={title}
          subtitle={
            <span className="inline-flex items-center gap-2">
              {overviewCounts(state)}
              {/* 冲突数是库内的近似口径（设计 04 裁决 5），文案照裁决写「有冲突记录」。 */}
              {state.conflictSandboxes > 0 ? (
                <StatusBadge tone="warn">有冲突记录</StatusBadge>
              ) : null}
            </span>
          }
        />
        {/* 这个点是本页的主视觉（灰没起、绿空闲、黄在干活），窄屏也不收。 */}
        <ItemMeta>
          <StatusBadge tone={dot.tone}>{dot.label}</StatusBadge>
        </ItemMeta>
      </Link>
    </li>
  );
}
