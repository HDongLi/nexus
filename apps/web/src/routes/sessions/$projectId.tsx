import { Button, Notice, PageHeader, Panel, buttonClass } from "@nexus/ui-kit";
import { Link, createFileRoute } from "@tanstack/react-router";
import { LayoutDashboard, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { CreateChatDialog } from "../../components/sessions/create-chat-dialog.tsx";
import { MessageFlow } from "../../components/sessions/message-flow.tsx";
import { SandboxPanel } from "../../components/sessions/sandbox-panel.tsx";
import { SessionList } from "../../components/sessions/session-list.tsx";
import { api } from "../../lib/api.ts";
import type { DevWorkbenchSearch } from "../../lib/dev-workbench.ts";
import { explainFailure } from "../../lib/failure.ts";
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
import { useSessionActions } from "../../lib/use-session-actions.ts";
import { useSessionList } from "../../lib/use-session-list.ts";
import { useSessionTranscript } from "../../lib/use-session-transcript.ts";

export const Route = createFileRoute("/sessions/$projectId")({
  validateSearch: (search: Record<string, unknown>) => sessionSearch(search),
  head: () => ({ meta: [{ title: "会话 · nexus" }] }),
  component: SessionPageRoute,
});

const POLL_MS = 5000;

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
  if (detail.data && !detail.data.ok && detail.data.failure.code === "not_found") {
    return <MissingProject />;
  }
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

  const [selectedId, setSelectedId] = useState<string | null>(preselect);
  const [chatOpen, setChatOpen] = useState(false);

  const sorted = sessions.data?.ok === true ? sortSessions(sessions.data.data.sessions) : undefined;
  const selected = sorted?.find((session) => session.id === selectedId);

  const { writeSession, dropSession } = useSessionList(projectId);
  const { actionPending, actionFailure, runSessionAction, archiveSession } = useSessionActions({
    projectId,
    sessionsLoaded: sessions.data?.ok === true,
    sessions: sorted,
    writeSession,
    dropSession,
    onSessionExpired: expire,
  });

  useEffect(() => {
    if (sorted === undefined) return;
    const next = nextSelection(sorted, selectedId);
    if (next !== null && next !== selectedId) setSelectedId(next);
  }, [sorted, selectedId]);

  useEffect(() => {
    if (preselect !== null) setSelectedId(preselect);
  }, [preselect]);

  const transcript = useSessionTranscript(projectId, selected?.id ?? "", writeSession);

  const refresh = (): void => {
    void sessions.refetch();
    void sandboxes.refetch();
  };

  const workbenchSearch: DevWorkbenchSearch =
    selected?.kind === "sandbox" && selected.sandboxId !== ""
      ? { project: projectId, channel: "build", sandbox: selected.sandboxId }
      : selected !== undefined
        ? { project: projectId, channel: "ask", session: selected.id }
        : { project: projectId, channel: "ask" };

  const meId = me.data?.id ?? "";
  const panelTitle = selected !== undefined ? sessionTitle(selected) : "会话";

  return (
    <div className="flex min-h-0 flex-col md:h-full">
      <PageHeader
        title={title}
        description="会话与沙盒"
        actions={
          <>
            <Link
              to="/dev"
              search={workbenchSearch}
              className={buttonClass({ variant: "secondary", size: "sm" })}
            >
              <LayoutDashboard />
              在工作台打开
            </Link>
            <Button variant="ghost" size="icon-sm" aria-label="刷新" onClick={refresh}>
              <RefreshCw />
            </Button>
          </>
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
          {actionFailure !== null ? (
            <div className="pb-3">
              <Notice tone="error" title={actionFailure.title} requestId={actionFailure.requestId}>
                {actionFailure.detail}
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
              onAction={(action) =>
                selected === undefined
                  ? Promise.resolve(false)
                  : runSessionAction(selected.id, action)
              }
              onArchive={() =>
                selected === undefined ? Promise.resolve(false) : archiveSession(selected.id)
              }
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
