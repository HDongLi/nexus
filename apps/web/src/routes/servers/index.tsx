import { Button, ItemList, Notice, PageBody, PageHeader, Panel } from "@nexus/ui-kit";
import { createFileRoute } from "@tanstack/react-router";
import { Plus, RefreshCw, Server as ServerIcon } from "lucide-react";
import { ReleaseDetailDialog } from "../../components/deploy/release-detail.tsx";
import { ReleaseHistory } from "../../components/deploy/release-history.tsx";
import { ReleaseProgress } from "../../components/deploy/release-progress.tsx";
import { AdminServerCard } from "../../components/servers/admin-server-card.tsx";
import { ServerBindings } from "../../components/servers/server-bindings.tsx";
import { ServerCard } from "../../components/servers/server-card.tsx";
import { ServerDialog } from "../../components/servers/server-dialog.tsx";
import type { Server } from "../../lib/servers.ts";
import { useCurrentUser, useExpireSession } from "../../lib/session.ts";
import { useServersPage, type ServersPageModel } from "../../lib/use-servers-page.ts";

export const Route = createFileRoute("/servers/")({
  head: () => ({ meta: [{ title: "服务器 · nexus" }] }),
  component: ServersRoute,
});

/**
 * 服务器页 `/servers`（设计 06a、06b「页面」，规格 RL-64 到 RL-68，2026-11-30 T-0050、T-0053）。
 * 所有登录的人都打得开：每台看得见的服务器一张卡，卡里每条绑定一行。管理员在页头有「登记服务器」，卡上有管理员的动作。
 * 从上到下：进度区（人刚发起的、或没点过发布而有在途的才有）、服务器卡清单、发布历史。
 * 取数和拼装在 lib/use-servers-page.ts（2026-11-30 T-0053 拆出去，为了这个文件不超 400 行）。
 */
function ServersRoute() {
  const me = useCurrentUser();
  // 这一页人人能开，不用 AdminRequired（规格 RL-65）：等身份只为了知道画不画「登记服务器」和管理员那一层卡。
  // 「我是谁」在路由的闸里已经取好，这里只读缓存。
  if (me.data === undefined) {
    return (
      <>
        <PageHeader title="服务器" />
        <PageBody>
          <p className="text-ink-2">正在确认身份……</p>
        </PageBody>
      </>
    );
  }
  return <ServersPage admin={me.data.isAdmin} />;
}

function ServersPage({ admin }: { admin: boolean }) {
  const page = useServersPage();
  const expire = useExpireSession();
  const { servers } = page;
  const followed = page.followed;
  return (
    <>
      <PageHeader
        title="服务器"
        description="登记的服务器：通不通、谁能看得见、上面跑着哪些工程"
        actions={
          <>
            <Button variant="ghost" size="icon-sm" aria-label="刷新" onClick={page.refresh}>
              <RefreshCw />
            </Button>
            {admin ? (
              <Button onClick={() => page.setCreateOpen(true)}>
                <Plus />
                登记服务器
              </Button>
            ) : null}
          </>
        }
      />
      <PageBody wide>
        {/* 进度区：人点过发布就盯那一条；没人点过而有在途的（自动发布）自动盯上最早的一条（设计 06b「页面」）。 */}
        {followed !== null ? (
          <ReleaseProgress
            key={followed.releaseId}
            releaseId={followed.releaseId}
            heading={followed.heading}
            projectNameOf={page.projectNameOf}
            onSettled={page.onSettled}
            onClose={() => page.onCloseProgress(followed.releaseId)}
          />
        ) : null}
        <Panel title="服务器清单" icon={<ServerIcon />} aria-label="服务器清单">
          {page.listFailure !== null ? (
            <Notice tone="error" title="服务器清单拉取失败" requestId={page.listFailure.requestId}>
              {page.listFailure.detail}
            </Notice>
          ) : null}
          {/* 绑定清单、在途清单取失败如实说，不冒充「没有工程绑着」：卡照画，只是少了行。 */}
          {page.bindingsFailure !== null ? (
            <Notice
              tone="error"
              title="绑定清单拉取失败"
              requestId={page.bindingsFailure.requestId}
              className="mt-2"
            >
              {page.bindingsFailure.detail}
            </Notice>
          ) : null}
          {page.runningFailure !== null ? (
            <Notice
              tone="error"
              title="在途的发布拉取失败"
              requestId={page.runningFailure.requestId}
              className="mt-2"
            >
              {page.runningFailure.detail}
            </Notice>
          ) : null}
          {servers !== undefined && servers.length === 0 ? (
            <div className="py-8 text-center">
              <p className="text-ink-2">
                {admin ? "还没有服务器。登记第一台。" : "还没有你看得见的服务器。"}
              </p>
              {admin ? (
                <div className="mt-4">
                  <Button onClick={() => page.setCreateOpen(true)}>
                    <Plus />
                    登记服务器
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}
          {servers !== undefined && servers.length > 0 ? (
            <ItemList aria-label="服务器清单" className="space-y-3">
              {servers.map((server) => (
                <ServerCardOf key={server.id} page={page} server={server} admin={admin} />
              ))}
            </ItemList>
          ) : null}
          {page.listPending ? <p className="text-ink-2">正在取服务器……</p> : null}
        </Panel>
        <ReleaseHistoryPanel page={page} />
      </PageBody>
      {page.createOpen && admin ? (
        <ServerDialog
          mode="create"
          onClose={() => page.setCreateOpen(false)}
          onSaved={page.onCreated}
          onDone={() => page.setCreateOpen(false)}
          onSessionExpired={() => {
            page.setCreateOpen(false);
            expire();
          }}
        />
      ) : null}
    </>
  );
}

/** 一张服务器卡：绑定行从页面按 serverId 分好的那几条来（卡本身不取数，设计 06b「页面」）。 */
function ServerCardOf({
  page,
  server,
  admin,
}: {
  page: ServersPageModel;
  server: Server;
  admin: boolean;
}) {
  const bindings = (
    <ServerBindings
      server={server}
      bindings={page.byServer.get(server.id) ?? []}
      lastReleases={page.lastReleases}
      projectNameOf={page.projectNameOf}
      admin={admin}
      candidates={admin ? page.candidatesFor(server.id) : undefined}
      onStarted={page.onStarted}
      onBindingChanged={page.onBindingChanged}
      onBindingRemoved={page.onBindingRemoved}
      onBound={page.onBound}
    />
  );
  return admin ? (
    <AdminServerCard
      server={server}
      bindings={bindings}
      hasBindings={page.hasBindingsOn(server.id)}
      onChanged={page.upsert}
      onRemoved={page.drop}
    />
  ) : (
    <ServerCard server={server} admin={false} bindings={bindings} />
  );
}

/** 历史那块和它点开的详情。过滤一变从头读（给清单换 key）；详情对话框按发布编号换 key。 */
function ReleaseHistoryPanel({ page }: { page: ServersPageModel }) {
  const filter = page.historyFilter;
  return (
    <>
      <ReleaseHistory
        key={`${filter.projectId}|${filter.serverId}|${filter.status}`}
        history={page.history}
        filter={filter}
        onFilter={page.setHistoryFilter}
        projects={page.projects}
        servers={page.servers ?? []}
        projectNameOf={page.projectNameOf}
        onOpen={page.setDetailId}
      />
      {page.detailId !== null ? (
        <ReleaseDetailDialog
          key={page.detailId}
          releaseId={page.detailId}
          projectNameOf={page.projectNameOf}
          onClose={() => page.setDetailId(null)}
        />
      ) : null}
    </>
  );
}
