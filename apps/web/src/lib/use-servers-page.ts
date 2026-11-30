import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type Outcome } from "./api.ts";
import {
  bindingsKey,
  groupBindingsByServer,
  oldestRunning,
  type Binding,
  type BindingList,
  type Release,
  type ReleaseFilter,
  type ReleasePage,
} from "./deploy.ts";
import { inFlightCleared } from "./deploy-poll.ts";
import { explainFailure, type Explanation } from "./failure.ts";
import { displayNameOf, type Project } from "./projects.ts";
import {
  serversListKey,
  settingsKey,
  upsertServer,
  type Server,
  type ServerList,
  type ServerSettings,
} from "./servers.ts";
import { useEndpoint } from "./use-endpoint.ts";
import {
  invalidateDeploy,
  invalidateHistory,
  useBindings,
  useLastReleases,
  useProjectsOnce,
  useReleaseHistory,
  useRunningReleases,
} from "./use-deploy-data.ts";

/** 清单 5 秒轮询（设计 06a「配置」）：验活三分钟才可能变一次，取 5 秒是为第二波的健康和待发布（规格 RL-68）。 */
export const SERVERS_POLL_MS = 5000;

/** 进度区盯着的那一条：发布编号，和记录还没到时先写的标题。 */
export interface Followed {
  releaseId: string;
  heading: string;
}

/**
 * 登记对话框每存成一步交回的东西（同 components/servers/server-dialog.tsx 的 SavedStep，形状相容）：
 * 登记或改成了回服务器那条，设置存上了回这台的连接设置。
 */
export type SavedStep =
  | { kind: "server"; server: Server }
  | { kind: "settings"; serverId: string; settings: ServerSettings };

function failureOf<T>(outcome: Outcome<T> | undefined): Explanation | null {
  return outcome !== undefined && !outcome.ok
    ? explainFailure(outcome.failure, outcome.details)
    : null;
}

/**
 * 服务器页的取数与拼装（设计 06a、06b「页面」，2026-11-30 T-0050、T-0053）：从 routes/servers/index.tsx 拆出来，
 * 是为了那个文件不超 400 行。两个模块的数据都在这里取、页面自己拼，后端不替页面拼（规格 RL-64）：
 * 服务器清单 5 秒；绑定清单 5 秒；在途的发布有则 2 秒、没有 5 秒；工程清单一次。
 * 进度区盯着的那一条记在这里：人点了发布就盯上那一条；没人点过而有在途的（自动发布），自动盯上最早的那一条，
 * 人关掉过的不再自动盯上（设计 06b「页面」）。自己盯上的那一条收场后结果留着，直到人点关闭或另一条被盯上。
 */
export function useServersPage() {
  const queryClient = useQueryClient();
  const list = useEndpoint(serversListKey, () => api.GET("/api/v1/servers"), SERVERS_POLL_MS);
  const bindings = useBindings();
  const running = useRunningReleases();
  const projects = useProjectsOnce();
  const [createOpen, setCreateOpen] = useState(false);
  const [tracked, setTracked] = useState<Followed | null>(null);
  const [dismissed, setDismissed] = useState<readonly string[]>([]);
  // 自己盯上的那一条留的账：它一收场就离开在途清单，只从清单推的话进度区当场卸掉（2026-11-30 持续集成 #55 实弹）。
  const [latched, setLatched] = useState<Followed | null>(null);
  const [historyFilter, setHistoryFilter] = useState<ReleaseFilter>({
    projectId: "",
    serverId: "",
    status: "",
  });
  const [detailId, setDetailId] = useState<string | null>(null);
  const history = useReleaseHistory(historyFilter);

  const servers = list.data?.ok === true ? list.data.data.servers : undefined;
  const bindingList = bindings.data?.ok === true ? bindings.data.data.bindings : [];
  const runningList = running.data?.ok === true ? running.data.data.releases : [];
  const projectList = projects.data?.ok === true ? projects.data.data.projects : undefined;
  // 绑定按服务器分给各张卡（设计 06b「页面」：清单一次取全，别为绑定行再加一轮请求）。
  const byServer = useMemo(() => groupBindingsByServer(bindingList), [bindingList]);
  const lastReleases = useLastReleases(bindingList);

  const projectNameOf = useCallback(
    (projectId: string): string => {
      const project = projectList?.find((item) => item.id === projectId);
      // 工程清单还没到、或者清单里没有它：不下结论，只说取不到。
      return project === undefined ? "（工程名取不到）" : displayNameOf(project);
    },
    [projectList],
  );
  const headingOf = useCallback(
    (release: Pick<Release, "projectId" | "serverId">): string => {
      const server = servers?.find((item) => item.id === release.serverId);
      return `${projectNameOf(release.projectId)} → ${server?.name ?? "（服务器名取不到）"}`;
    },
    [projectNameOf, servers],
  );

  // 在途里最早、没被人关掉的那一条：没人点过发布时进度区自己盯上它。
  const picked = useMemo(
    () => oldestRunning(runningList.filter((item) => !dismissed.includes(item.id))),
    [runningList, dismissed],
  );
  const autoFollowed = useMemo<Followed | null>(
    () => (picked === undefined ? null : { releaseId: picked.id, heading: headingOf(picked) }),
    [picked, headingOf],
  );
  // 盯上了就记账：收场后在途清单里没有它了，进度区还要留着显示结果（设计 06b「页面」：留到人点关闭或另一条被盯上）。
  // 只记真的显示着的：人点过的那条显示期间，后台自己收场的发布没显示过，不算盯上，人关掉自己那条时不冒出来。
  const latchedId = latched?.releaseId;
  useEffect(() => {
    if (tracked === null && autoFollowed !== null && latchedId !== autoFollowed.releaseId)
      setLatched(autoFollowed);
  }, [tracked, autoFollowed, latchedId]);
  const followed = useMemo<Followed | null>(() => {
    if (tracked !== null) return tracked;
    if (autoFollowed !== null) return autoFollowed;
    return latched !== null && !dismissed.includes(latched.releaseId) ? latched : null;
  }, [tracked, autoFollowed, latched, dismissed]);

  // 在途清单从「有」变成「没有」：有一条发布收场了而进度区没经手——自动发布、别的浏览器里发起的、人把进度区关了。
  // 历史自己不轮询，这里作废它那一份查询，收场后 5 秒内历史里多出它（规格 RL-68；2026-12-01 审查 D-08）。
  // 只拿取到了的清单比：上一次没取到不算一次转变，取失败也不把「有」忘掉。
  const seenInFlight = useRef<Outcome<ReleasePage> | undefined>(undefined);
  useEffect(() => {
    const current = running.data;
    if (current?.ok !== true) return;
    const previous = seenInFlight.current;
    seenInFlight.current = current;
    if (previous?.ok === true && inFlightCleared(previous.data, current.data))
      invalidateHistory(queryClient);
  }, [running.data, queryClient]);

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
  const onCreated = useCallback(
    (saved: SavedStep): void => {
      if (saved.kind === "server") {
        upsert(saved.server);
        return;
      }
      const next: Outcome<{ settings: ServerSettings }> = {
        ok: true,
        data: { settings: saved.settings },
      };
      queryClient.setQueryData(settingsKey(saved.serverId), next);
    },
    [queryClient, upsert],
  );

  /** 发起（或回退）成了（202）：进度区盯上这一条；绑定的健康和待发布、在途清单、历史都要跟上。 */
  const onStarted = useCallback(
    (release: Release): void => {
      setTracked({ releaseId: release.id, heading: headingOf(release) });
      // 人点的这条接管进度区：上一条自己盯上的结果不再留着，关掉这条时不冒回来。
      setLatched(null);
      setDismissed((current) => current.filter((id) => id !== release.id));
      invalidateDeploy(queryClient);
    },
    [headingOf, queryClient],
  );
  /** 盯着的那条收场了：历史里要多出它、状态要更新。 */
  const onSettled = useCallback(() => invalidateDeploy(queryClient), [queryClient]);
  const onCloseProgress = useCallback((releaseId: string): void => {
    setTracked((current) => (current?.releaseId === releaseId ? null : current));
    setLatched((current) => (current?.releaseId === releaseId ? null : current));
    setDismissed((current) => [...current, releaseId]);
  }, []);

  const writeBinding = useCallback(
    (change: (bindings: readonly Binding[]) => Binding[]): void => {
      queryClient.setQueryData<Outcome<BindingList>>(bindingsKey, (old) =>
        old === undefined || !old.ok
          ? old
          : { ok: true, data: { bindings: change(old.data.bindings) } },
      );
      void queryClient.invalidateQueries({ queryKey: bindingsKey });
    },
    [queryClient],
  );
  const onBindingChanged = useCallback(
    (binding: Binding): void =>
      writeBinding((current) => current.map((item) => (item.id === binding.id ? binding : item))),
    [writeBinding],
  );
  const onBound = useCallback(
    (binding: Binding): void =>
      writeBinding((current) =>
        current.some((item) => item.id === binding.id) ? [...current] : [...current, binding],
      ),
    [writeBinding],
  );
  const onBindingRemoved = useCallback(
    (bindingId: string): void => {
      writeBinding((current) => current.filter((item) => item.id !== bindingId));
      invalidateDeploy(queryClient);
    },
    [writeBinding, queryClient],
  );

  /** 页头的刷新：服务器、绑定、在途、历史、工程清单一并作废重取（工程清单不轮询：别处刚建的工程靠这一下、和打开加工程的对话框时跟上）。 */
  const refresh = (): void => {
    void queryClient.invalidateQueries({ queryKey: ["servers"] });
    void queryClient.invalidateQueries({ queryKey: ["deploy"] });
    void queryClient.invalidateQueries({ queryKey: ["projects", "list"] });
  };

  /** 页面知不知道这台上有没有绑定：绑定清单到了才知道（undefined 是不知道，不下结论）。 */
  const hasBindingsOn = (serverId: string): boolean | undefined =>
    bindings.data === undefined ? undefined : (byServer.get(serverId)?.length ?? 0) > 0;
  /** 还没绑在这台上的工程（管理员加工程时选）：工程清单到了才有。 */
  const candidatesFor = (serverId: string): Project[] | undefined => {
    if (projectList === undefined) return undefined;
    const bound = new Set((byServer.get(serverId) ?? []).map((item) => item.projectId));
    return projectList.filter((project) => !bound.has(project.id));
  };

  return {
    servers,
    projects: projectList,
    listPending: list.isPending,
    listFailure: failureOf(list.data),
    bindingsFailure: failureOf(bindings.data),
    runningFailure: failureOf(running.data),
    projectsFailure: failureOf(projects.data),
    byServer,
    lastReleases,
    projectNameOf,
    hasBindingsOn,
    candidatesFor,
    followed,
    onStarted,
    onSettled,
    onCloseProgress,
    upsert,
    drop,
    onCreated,
    onBindingChanged,
    onBound,
    onBindingRemoved,
    createOpen,
    setCreateOpen,
    historyFilter,
    setHistoryFilter,
    history,
    detailId,
    setDetailId,
    refresh,
  };
}

export type ServersPageModel = ReturnType<typeof useServersPage>;
