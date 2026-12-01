import { Button, Notice, PageHeader, Panel, buttonClass } from "@nexus/ui-kit";
import { Link, createFileRoute } from "@tanstack/react-router";
import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { CreateChatDialog } from "../../components/sessions/create-chat-dialog.tsx";
import { MessageFlow } from "../../components/sessions/message-flow.tsx";
import { SandboxPanel } from "../../components/sessions/sandbox-panel.tsx";
import { SessionList } from "../../components/sessions/session-list.tsx";
import { api, callApi } from "../../lib/api.ts";
import { explainFailure, type Explanation } from "../../lib/failure.ts";
import { isProjectId } from "../../lib/projects.ts";
import {
  nextSelection,
  preselectFrom,
  sessionSearch,
  sessionTitle,
  sortSessions,
} from "../../lib/sessions.ts";
import { useCurrentUser, useExpireSession } from "../../lib/session.ts";
import { useEndpoint } from "../../lib/use-endpoint.ts";
import { useSessionList } from "../../lib/use-session-list.ts";
import { useSessionTranscript } from "../../lib/use-session-transcript.ts";

export const Route = createFileRoute("/sessions/$projectId")({
  // 地址栏可省的 session 参数（设计 05「入口」，2026-11-29 第 5 片只增）：队列页的「去会话里回话」带着它来。
  validateSearch: (search: Record<string, unknown>) => sessionSearch(search),
  head: () => ({ meta: [{ title: "会话 · nexus" }] }),
  component: SessionPageRoute,
});

/** 会话清单与沙盒清单的轮询间隔：状态变了要看得见，又不打满服务器（设计 04「页面」总览 5 秒的同一档）。 */
const POLL_MS = 5000;

/** 编号不存在、或者看不见（A-05：看不见和不存在回同一个 404）：同一张卡，一条走得通的路。 */
function MissingProject() {
  return (
    <>
      <PageHeader title="会话" />
      <Panel className="m-5">
        <p className="text-ink-2">这个工程不存在，或者你看不到它。</p>
        <div className="mt-4">
          <Link to="/sessions" className={buttonClass()}>
            回会话总览
          </Link>
        </div>
      </Panel>
    </>
  );
}

function SessionPageRoute() {
  const { projectId } = Route.useParams();
  const preselect = preselectFrom(Route.useSearch());
  const detail = useEndpoint(["projects", "detail", projectId], () =>
    api.GET("/api/v1/projects/{projectId}", { params: { path: { projectId } } }),
  );
  if (!isProjectId(projectId)) return <MissingProject />;
  if (detail.data && !detail.data.ok && detail.data.failure.code === "not_found")
    return <MissingProject />;
  if (!detail.data?.ok) {
    const failure = detail.data && !detail.data.ok ? explainFailure(detail.data.failure) : null;
    return (
      <>
        <PageHeader title="会话" />
        <Panel className="m-5">
          {failure !== null ? (
            <Notice tone="error" title={failure.title} requestId={failure.requestId}>
              {failure.detail}
            </Notice>
          ) : null}
          <p className="text-ink-2">正在取工程……</p>
        </Panel>
      </>
    );
  }
  const project = detail.data.data.project;
  return (
    <SessionPage
      projectId={projectId}
      title={project.displayName === "" ? project.slug : project.displayName}
      preselect={preselect}
    />
  );
}

/** preselect：地址栏点名的那一段（给过且是编号的形状），进页面先选它；下面的效果发现它不在清单里会回到主会话。 */
function SessionPage({
  projectId,
  title,
  preselect,
}: {
  projectId: string;
  title: string;
  preselect: string | null;
}) {
  const me = useCurrentUser();
  const expire = useExpireSession();
  const sessions = useEndpoint(
    ["sessions", "list", projectId],
    () => api.GET("/api/v1/projects/{projectId}/sessions", { params: { path: { projectId } } }),
    POLL_MS,
  );
  const sandboxes = useEndpoint(
    ["sandboxes", "list", projectId],
    () => api.GET("/api/v1/projects/{projectId}/sandboxes", { params: { path: { projectId } } }),
    POLL_MS,
  );

  // 选中哪段会话仍是这一页的内部状态；地址栏的 session 只在进来这一刻点名一次，之后点别的不改地址。
  const [selectedId, setSelectedId] = useState<string | null>(preselect);
  const [chatOpen, setChatOpen] = useState(false);
  const [actionPending, setActionPending] = useState(false);
  const [mainFailure, setMainFailure] = useState<Explanation | null>(null);
  const ensureMainRef = useRef(false);

  const sorted = sessions.data?.ok === true ? sortSessions(sessions.data.data.sessions) : undefined;
  const selected = sorted?.find((session) => session.id === selectedId);

  // 左侧清单的缓存：写回一行、让一行退场（收起了、废弃沙盒时连带收起）。退场的那段不再写回，
  // 它的流晚到的一次状态推送不会把它塞回清单（lib/use-session-list.ts）。
  const { writeSession, dropSession } = useSessionList(projectId);

  // 进页面先把主会话建出来（A-74：打开工程，主会话显示已就绪）。POST 是幂等的：
  // 主会话已在时服务器回 200 和已有的那段，并发双击也只成一段（A-10）。
  useEffect(() => {
    if (sessions.data?.ok !== true || ensureMainRef.current) return;
    if (sessions.data.data.sessions.some((session) => session.kind === "main")) return;
    ensureMainRef.current = true;
    void (async () => {
      const result = await callApi(() =>
        api.POST("/api/v1/projects/{projectId}/sessions", {
          params: { path: { projectId } },
          body: { kind: "main" },
        }),
      );
      if (!result.ok) {
        if (result.failure.code === "auth_required") {
          expire();
          return;
        }
        // 建不成（清单到期重取时还会再试一次）：原因卡内常显，不冒充一切正常（A-71）。
        ensureMainRef.current = false;
        setMainFailure(explainFailure(result.failure, result.details));
        return;
      }
      writeSession(result.data.session);
    })();
  }, [sessions.data, projectId, expire, writeSession]);

  // 默认选中主会话，没有主会话就选第一段；选中的那段不在清单里了（收起了、被废弃收场），回到主会话。
  useEffect(() => {
    if (sorted === undefined) return;
    const next = nextSelection(sorted, selectedId);
    if (next !== null && next !== selectedId) setSelectedId(next);
  }, [sorted, selectedId]);

  // 页面开着的时候地址栏的 session 变了（后退、前进到同一工程的另一段）：照新的点名重选。
  // 进页面那一次由上面 selectedId 的初值管；参数被拿掉（变成 null）不动现在的选择。
  useEffect(() => {
    if (preselect !== null) setSelectedId(preselect);
  }, [preselect]);

  // 未选中时给空串：取数钩子里对空编号不发起任何请求，只保持挂载序不变（hooks 的规矩）。
  const transcript = useSessionTranscript(projectId, selected?.id ?? "", writeSession);

  const refresh = (): void => {
    void sessions.refetch();
    void sandboxes.refetch();
  };

  const runAction = useCallback(
    async (action: "start" | "stop" | "interrupt" | "reset"): Promise<boolean> => {
      if (selected === undefined) return false;
      setActionPending(true);
      const path =
        action === "start"
          ? "/api/v1/projects/{projectId}/sessions/{sessionId}/start"
          : action === "stop"
            ? "/api/v1/projects/{projectId}/sessions/{sessionId}/stop"
            : action === "interrupt"
              ? "/api/v1/projects/{projectId}/sessions/{sessionId}/interrupt"
              : "/api/v1/projects/{projectId}/sessions/{sessionId}/start";
      const result = await callApi(() =>
        api.POST(path, {
          params: { path: { projectId, sessionId: selected.id } },
          ...(action === "start"
            ? { body: {} }
            : action === "reset"
              ? { body: { reset: true } }
              : {}),
        }),
      );
      setActionPending(false);
      if (!result.ok) {
        if (result.failure.code === "auth_required") {
          expire();
          return false;
        }
        setMainFailure(explainFailure(result.failure, result.details));
        return false;
      }
      setMainFailure(null);
      writeSession(result.data.session);
      return true;
    },
    [selected, projectId, expire, writeSession],
  );

  /**
   * 删掉选中的聊天位（A-79，2026-12-01 T-0066）：接口是「收起」，只从清单里去掉，
   * 记录和对话轨迹平台还留着。成了让这段会话退场（选中回到主会话）；没成原因卡内常显——
   * 两个 409（主会话、沙盒会话）正常碰不到，按钮只对聊天位出现，碰到了就照服务器的话说。
   */
  const archiveSelected = useCallback(async (): Promise<boolean> => {
    if (selected === undefined) return false;
    setActionPending(true);
    const retired = selected.id;
    const result = await callApi(() =>
      api.DELETE("/api/v1/projects/{projectId}/sessions/{sessionId}", {
        params: { path: { projectId, sessionId: retired } },
      }),
    );
    setActionPending(false);
    if (!result.ok) {
      if (result.failure.code === "auth_required") {
        expire();
        return false;
      }
      setMainFailure(explainFailure(result.failure, result.details));
      return false;
    }
    setMainFailure(null);
    dropSession(retired);
    return true;
  }, [selected, projectId, expire, dropSession]);

  const meId = me.data?.id ?? "";
  const panelTitle = selected !== undefined ? sessionTitle(selected) : "会话";

  return (
    <div className="flex min-h-0 flex-col md:h-full">
      <PageHeader
        title={title}
        description="会话与沙盒"
        actions={
          <Button variant="ghost" size="icon-sm" aria-label="刷新" onClick={refresh}>
            <RefreshCw />
          </Button>
        }
      />
      <div className="mx-auto flex w-full max-w-(--container-wide) min-h-0 flex-1 flex-col gap-4 px-5 py-4 md:flex-row md:px-8">
        <aside className="w-full shrink-0 md:w-56 md:min-h-0 md:overflow-y-auto">
          {sorted !== undefined ? (
            <SessionList
              sessions={sorted}
              selectedId={selectedId ?? undefined}
              onSelect={setSelectedId}
              onNewChat={() => setChatOpen(true)}
            />
          ) : null}
          {sessions.data && !sessions.data.ok ? (
            <div className="pt-2">
              <Notice
                tone="error"
                title="拉取失败"
                requestId={explainFailure(sessions.data.failure).requestId}
              >
                {explainFailure(sessions.data.failure).detail}
              </Notice>
            </div>
          ) : null}
          {sessions.isPending ? <p className="text-ink-2">正在取会话……</p> : null}
        </aside>
        <section className="flex min-h-0 flex-1 flex-col">
          {mainFailure !== null ? (
            <div className="pb-3">
              <Notice tone="error" title={mainFailure.title} requestId={mainFailure.requestId}>
                {mainFailure.detail}
              </Notice>
            </div>
          ) : null}
          {selected !== undefined ? (
            <MessageFlow
              projectId={projectId}
              session={selected}
              meId={meId}
              transcript={transcript}
              onSessionChanged={writeSession}
              onSessionExpired={expire}
              onAction={runAction}
              onArchive={archiveSelected}
              actionPending={actionPending}
              title={panelTitle}
              aria-label="消息面板"
            />
          ) : (
            <Panel className="flex flex-1 items-center justify-center">
              <p className="text-ink-2">
                {sessions.isPending ? "正在取会话……" : "选一段会话，或先建主会话。"}
              </p>
            </Panel>
          )}
        </section>
        <aside className="w-full shrink-0 md:w-72 md:min-h-0 md:overflow-y-auto">
          <SandboxPanel
            projectId={projectId}
            sandboxes={sandboxes.data?.ok === true ? sandboxes.data.data.sandboxes : undefined}
            quota={sandboxes.data?.ok === true ? sandboxes.data.data.quota : undefined}
            onRefresh={refresh}
            onOpenSession={setSelectedId}
            onDiscarded={dropSession}
            onSessionExpired={expire}
          />
          {sandboxes.data && !sandboxes.data.ok ? (
            <div className="pt-2">
              <Notice
                tone="error"
                title="拉取失败"
                requestId={explainFailure(sandboxes.data.failure).requestId}
              >
                {explainFailure(sandboxes.data.failure).detail}
              </Notice>
            </div>
          ) : null}
        </aside>
      </div>
      {chatOpen ? (
        <CreateChatDialog
          projectId={projectId}
          onClose={() => setChatOpen(false)}
          onCreated={(session) => {
            setChatOpen(false);
            writeSession(session);
            setSelectedId(session.id);
          }}
          onSessionExpired={() => {
            setChatOpen(false);
            expire();
          }}
        />
      ) : null}
    </div>
  );
}
