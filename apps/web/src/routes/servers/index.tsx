import { Button, ItemList, Notice, PageBody, PageHeader, Panel } from "@nexus/ui-kit";
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Plus, RefreshCw, Server as ServerIcon } from "lucide-react";
import { useCallback, useState } from "react";
import { AdminServerCard } from "../../components/servers/admin-server-card.tsx";
import { ServerCard } from "../../components/servers/server-card.tsx";
import { ServerDialog, type SavedStep } from "../../components/servers/server-dialog.tsx";
import { api, type Outcome } from "../../lib/api.ts";
import { explainFailure } from "../../lib/failure.ts";
import {
  serversListKey,
  settingsKey,
  upsertServer,
  type Server,
  type ServerList,
  type ServerSettings,
} from "../../lib/servers.ts";
import { useCurrentUser, useExpireSession } from "../../lib/session.ts";
import { useEndpoint } from "../../lib/use-endpoint.ts";

export const Route = createFileRoute("/servers/")({
  head: () => ({ meta: [{ title: "服务器 · nexus" }] }),
  component: ServersRoute,
});

/** 清单 5 秒轮询（设计 06a「配置」）：验活三分钟才可能变一次，取 5 秒是为第二波的健康和待发布（规格 RL-68）。 */
const POLL_MS = 5000;

/**
 * 服务器页 `/servers`（设计 06a「页面」，规格 RL-64 到 RL-65，2026-11-30 T-0050）。
 * 所有登录的人都打得开：每台看得见的服务器一张卡。管理员在页头有「登记服务器」，卡上有管理员的动作行。
 * 从上到下：进度区（第二波）、服务器卡清单、历史（第二波）。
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
  // 清单只读库、不探远端：验活是库里的旧数（规格 RL-21）。
  const list = useEndpoint(serversListKey, () => api.GET("/api/v1/servers"), POLL_MS);
  const expire = useExpireSession();
  const queryClient = useQueryClient();
  const [createOpen, setCreateOpen] = useState(false);

  /** 动作带回的那条写回清单缓存：已有的原位换掉，新的按名字插进去；真实的次序靠紧跟着的重取（同队列页）。 */
  const upsert = useCallback(
    (server: Server): void => {
      queryClient.setQueryData<Outcome<ServerList>>(serversListKey, (old) =>
        old === undefined || !old.ok
          ? old
          : { ok: true, data: { servers: upsertServer(old.data.servers, server) } },
      );
      void queryClient.invalidateQueries({ queryKey: serversListKey });
    },
    [queryClient],
  );

  const drop = useCallback(
    (serverId: string): void => {
      queryClient.setQueryData<Outcome<ServerList>>(serversListKey, (old) =>
        old === undefined || !old.ok
          ? old
          : {
              ok: true,
              data: { servers: old.data.servers.filter((item) => item.id !== serverId) },
            },
      );
      // 这台的连接设置不会再有人读：连缓存一起收掉。
      queryClient.removeQueries({ queryKey: settingsKey(serverId) });
      void queryClient.invalidateQueries({ queryKey: serversListKey });
    },
    [queryClient],
  );

  /** 登记对话框每存成一步：服务器那条进清单（登记一成，卡就出现）；设置写进这台的那份缓存。 */
  const onCreated = (saved: SavedStep): void => {
    if (saved.kind === "server") {
      upsert(saved.server);
      return;
    }
    const next: Outcome<{ settings: ServerSettings }> = {
      ok: true,
      data: { settings: saved.settings },
    };
    queryClient.setQueryData(settingsKey(saved.serverId), next);
  };

  // 取失败如实说，不显示成「还没有」：清单和各台的连接设置都在「servers」前缀下，刷新时一并作废。
  const listFailure =
    list.data && !list.data.ok ? explainFailure(list.data.failure, list.data.details) : null;
  const servers = list.data?.ok === true ? list.data.data.servers : undefined;
  const refresh = (): void => void queryClient.invalidateQueries({ queryKey: ["servers"] });

  return (
    <>
      <PageHeader
        title="服务器"
        description="登记的服务器：通不通、谁能看得见"
        actions={
          <>
            <Button variant="ghost" size="icon-sm" aria-label="刷新" onClick={refresh}>
              <RefreshCw />
            </Button>
            {admin ? (
              <Button onClick={() => setCreateOpen(true)}>
                <Plus />
                登记服务器
              </Button>
            ) : null}
          </>
        }
      />
      <PageBody wide>
        {/* 进度区的位置：第二波（设计 06b）来放——在途的那条发布停在哪一步、七步各自的结局、日志的最后几行。这一波留空。 */}
        <Panel title="服务器清单" icon={<ServerIcon />} aria-label="服务器清单">
          {listFailure !== null ? (
            <Notice tone="error" title="服务器清单拉取失败" requestId={listFailure.requestId}>
              {listFailure.detail}
            </Notice>
          ) : null}
          {servers !== undefined && servers.length === 0 ? (
            <div className="py-8 text-center">
              <p className="text-ink-2">
                {admin ? "还没有服务器。登记第一台。" : "还没有你看得见的服务器。"}
              </p>
              {admin ? (
                <div className="mt-4">
                  <Button onClick={() => setCreateOpen(true)}>
                    <Plus />
                    登记服务器
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}
          {servers !== undefined && servers.length > 0 ? (
            <ItemList aria-label="服务器清单" className="space-y-3">
              {servers.map((server) =>
                admin ? (
                  <AdminServerCard
                    key={server.id}
                    server={server}
                    onChanged={upsert}
                    onRemoved={drop}
                  />
                ) : (
                  <ServerCard key={server.id} server={server} admin={false} />
                ),
              )}
            </ItemList>
          ) : null}
          {list.isPending ? <p className="text-ink-2">正在取服务器……</p> : null}
        </Panel>
        {/* 历史的位置：第二波（设计 06b）来放——发布留痕，可按工程、服务器、状态过滤。这一波留空。 */}
      </PageBody>
      {createOpen && admin ? (
        <ServerDialog
          mode="create"
          onClose={() => setCreateOpen(false)}
          onSaved={onCreated}
          onDone={() => setCreateOpen(false)}
          onSessionExpired={() => {
            setCreateOpen(false);
            expire();
          }}
        />
      ) : null}
    </>
  );
}
