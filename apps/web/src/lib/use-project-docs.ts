import type { CallResult } from "@nexus/api-client";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, callApi, type Outcome } from "./api.ts";
import { explainFailure, type Explanation } from "./failure.ts";
import {
  docsKeys,
  DOC_SEARCH_DEBOUNCE_MS,
  parentOf,
  patchedEntry,
  relocatedEntry,
  rootMissingAsEmpty,
  upsertEntry,
  withoutEntry,
  type DocEntry,
  type DocEntryList,
  type DocFolderList,
} from "./project-docs.ts";
import { useEndpoint } from "./use-endpoint.ts";
import { useExpireSession } from "./session.ts";

/**
 * 工程文档页的取数与改动（设计 10「页面」，规格 PD-25 到 PD-36、PD-54，2026-12-03 T-0092）：
 * 从 routes/projects/$projectId_.docs.tsx 拆出来，路由文件只做门和布局。
 * 改动成功后把回应里的条目直接写进缓存（新建之后树和条目区立刻出现它，规格 PD-54），再作废受影响的几条查询对齐服务器。
 * 失败一律交回翻好的 Explanation，由调用方在那一行或那一块常显（规格 PD-53）。
 */

/** 作废这个工程的条目区和树（上传收场、第一片落定、改名、移动、删除之后）：页面和上传队列共用这一处。 */
export function invalidateDocsListing(queryClient: QueryClient, projectId: string): void {
  for (const key of docsKeys.listing(projectId))
    void queryClient.invalidateQueries({ queryKey: key });
}

/** 一次改动的结局：拿到了数据，或者拿到了翻好的失败。 */
export type Done<T> = { ok: true; data: T } | { ok: false; failure: Explanation };

/** 停一阵再给人看的价值（搜索框停 300 毫秒再问，设计 10「搜索框」）。 */
function useDebounced<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

export function useProjectDocs(projectId: string) {
  const queryClient = useQueryClient();
  const expire = useExpireSession();
  const [currentPath, setCurrentPath] = useState("");
  const [query, setQuery] = useState("");
  const settledQuery = useDebounced(query.trim(), DOC_SEARCH_DEBOUNCE_MS);
  const searching = settledQuery !== "";

  const entries = useEndpoint(
    docsKeys.entries(projectId, currentPath),
    () =>
      api.GET("/api/v1/projects/{projectId}/docs/entries", {
        params: {
          path: { projectId },
          ...(currentPath === "" ? {} : { query: { path: currentPath } }),
        },
      }),
    undefined,
    searching ? false : undefined,
  );
  const search = useEndpoint(
    docsKeys.search(projectId, settledQuery),
    () =>
      api.GET("/api/v1/projects/{projectId}/docs/search", {
        params: { path: { projectId }, query: { q: settledQuery } },
      }),
    undefined,
    searching,
  );
  const location = useEndpoint(docsKeys.location(projectId), () =>
    api.GET("/api/v1/projects/{projectId}/docs/location", { params: { path: { projectId } } }),
  );

  /** 一个改动：失败交回翻好的话（401 送回登录），成功先把回应写进缓存再交回。 */
  const run = useCallback(
    async <T>(
      call: () => Promise<CallResult & { data?: T }>,
      written: (data: T) => void,
    ): Promise<Done<T>> => {
      const result = await callApi(call);
      if (!result.ok) {
        if (result.failure.code === "auth_required") expire();
        return { ok: false, failure: explainFailure(result.failure, result.details) };
      }
      written(result.data);
      return { ok: true, data: result.data };
    },
    [expire],
  );

  /** 作废条目区和树（整个工程）：上传收场、移动这类牵连多处的改动之后。 */
  const refreshListing = useCallback(
    (): void => invalidateDocsListing(queryClient, projectId),
    [projectId, queryClient],
  );
  /** 只作废树（文件夹改了名、移了位置，它底下各层的缓存都挂在旧路径上）。 */
  const refreshTree = useCallback((): void => {
    const tree = docsKeys.listing(projectId)[1];
    if (tree !== undefined) void queryClient.invalidateQueries({ queryKey: tree });
  }, [projectId, queryClient]);

  // 文档根上一轮是 404（工程目录还没建出来）时当成空清单往上添：新工程里建的第一个东西不用等重取就出现
  // （2026-12-04 端到端实弹，理由见 project-docs.ts 的 rootMissingAsEmpty）。
  const patchEntries = useCallback(
    (dir: string, change: (entries: readonly DocEntry[]) => DocEntry[]): void => {
      queryClient.setQueryData<Outcome<DocEntryList>>(docsKeys.entries(projectId, dir), (old) => {
        const base = rootMissingAsEmpty(dir, old, { entries: [], truncated: false });
        return base !== undefined && base.ok
          ? {
              ok: true,
              data: { entries: change(base.data.entries), truncated: base.data.truncated },
            }
          : old;
      });
    },
    [projectId, queryClient],
  );
  const patchTree = useCallback(
    (dir: string, change: (entries: readonly DocEntry[]) => DocEntry[]): void => {
      queryClient.setQueryData<Outcome<DocFolderList>>(docsKeys.tree(projectId, dir), (old) => {
        const base = rootMissingAsEmpty(dir, old, { entries: [] });
        return base !== undefined && base.ok
          ? { ok: true, data: { entries: change(base.data.entries) } }
          : old;
      });
    },
    [projectId, queryClient],
  );
  /** 那一层的条目区作废重取：缓存里的增删只是提交成功到下一次重取之间的过渡。 */
  const refetchEntries = useCallback(
    (dir: string): void => {
      void queryClient.invalidateQueries({ queryKey: docsKeys.entries(projectId, dir) });
    },
    [projectId, queryClient],
  );
  /** 一个文件夹里多了东西：它的条目区和树都接上这个条目；它的上一层记下「它有子项」。 */
  const insertEverywhere = useCallback(
    (entry: DocEntry): void => {
      const parent = parentOf(entry.path);
      patchEntries(parent, (list) => upsertEntry(list, entry));
      patchTree(parent, (list) => upsertEntry(list, entry));
      refetchEntries(parent);
      if (parent !== "") {
        patchEntries(parentOf(parent), (list) => patchedEntry(list, parent, { hasChildren: true }));
        patchTree(parentOf(parent), (list) => patchedEntry(list, parent, { hasChildren: true }));
      }
    },
    [patchEntries, patchTree, refetchEntries],
  );
  /** 一个东西从 parent 那一层没了（删了、移走了）：只对「有它」的清单动手，再重取那一层——
   * 变空的文件夹服务器会一路清掉，重取回来是 404，页面才说得出「这个文件夹已经不在了」（规格 PD-31、PD-32）。 */
  const dropEverywhere = useCallback(
    (path: string, kind: DocEntry["kind"]): void => {
      const parent = parentOf(path);
      patchEntries(parent, (list) => withoutEntry(list, path));
      if (kind === "directory") patchTree(parent, (list) => withoutEntry(list, path));
      refetchEntries(parent);
    },
    [patchEntries, patchTree, refetchEntries],
  );

  const createDirectory = useCallback(
    (path: string) =>
      run(
        () =>
          api.POST("/api/v1/projects/{projectId}/docs/directories", {
            params: { path: { projectId } },
            body: { path },
          }),
        (data) => insertEverywhere(data.entry),
      ),
    [insertEverywhere, projectId, run],
  );

  const createFile = useCallback(
    (path: string) =>
      run(
        () =>
          api.POST("/api/v1/projects/{projectId}/docs/files", {
            params: { path: { projectId } },
            body: { path },
          }),
        (data) => patchEntries(parentOf(data.entry.path), (list) => upsertEntry(list, data.entry)),
      ),
    [patchEntries, projectId, run],
  );

  const rename = useCallback(
    (path: string, name: string) =>
      run(
        () =>
          api.PATCH("/api/v1/projects/{projectId}/docs/entries", {
            params: { path: { projectId } },
            body: { path, name },
          }),
        (data) => {
          const parent = parentOf(data.entry.path);
          patchEntries(parent, (list) => relocatedEntry(list, path, data.entry));
          if (data.entry.kind === "directory") {
            patchTree(parent, (list) => relocatedEntry(list, path, data.entry));
            // 文件夹改了名，它底下各层的缓存都挂在旧路径上：整棵树对齐服务器。
            refreshTree();
          }
        },
      ),
    [patchEntries, patchTree, projectId, refreshTree, run],
  );

  const copy = useCallback(
    (path: string, destination: string) =>
      run(
        () =>
          api.POST("/api/v1/projects/{projectId}/docs/entries/copy", {
            params: { path: { projectId } },
            body: destination === "" ? { path } : { path, destination },
          }),
        (data) => insertEverywhere(data.entry),
      ),
    [insertEverywhere, projectId, run],
  );

  const move = useCallback(
    (path: string, destination: string, kind: DocEntry["kind"]) =>
      run(
        () =>
          api.POST("/api/v1/projects/{projectId}/docs/entries/move", {
            params: { path: { projectId } },
            body: destination === "" ? { path } : { path, destination },
          }),
        (data) => {
          if (data.entry.path === path) return;
          dropEverywhere(path, kind);
          insertEverywhere(data.entry);
          // 文件夹挪了位置，它底下各层的缓存都挂在旧路径上；搬空了的源文件夹服务器一路清到文档根（规格 PD-31）。
          // 上几层的条目区一起作废（理由见 remove）。
          refreshListing();
        },
      ),
    [dropEverywhere, insertEverywhere, projectId, refreshListing, run],
  );

  const remove = useCallback(
    (entry: DocEntry) =>
      run(
        () =>
          api.DELETE("/api/v1/projects/{projectId}/docs/entries", {
            params: { path: { projectId }, query: { path: entry.path } },
          }),
        () => {
          dropEverywhere(entry.path, entry.kind);
          // 变空的上级文件夹服务器一路清到文档根（规格 PD-32）：不只树，上几层条目区里缓存的「有它」也要作废。
          // 只作废树的实弹（2026-12-03 端到端第 7 步）：查询的新鲜期是 10 秒（main.tsx），删完不到 10 秒退回上一层，
          // 那一层还算新鲜就不重取，已经被清掉的文件夹还挂在列表里。
          refreshListing();
        },
      ),
    [dropEverywhere, projectId, refreshListing, run],
  );

  const readText = useCallback(
    (path: string) =>
      run(
        () =>
          api.GET("/api/v1/projects/{projectId}/docs/content", {
            params: { path: { projectId }, query: { path } },
          }),
        () => undefined,
      ),
    [projectId, run],
  );

  /** 写文本：交回写完后的条目（调用方只认这一个）。 */
  const writeText = useCallback(
    async (path: string, content: string): Promise<Done<DocEntry>> => {
      const result = await run(
        () =>
          api.PUT("/api/v1/projects/{projectId}/docs/content", {
            params: { path: { projectId } },
            body: { path, content },
          }),
        // 保存后那一行的大小和时间跟着变（规格 PD-35 的页面一半）。
        (data) => patchEntries(parentOf(data.entry.path), (list) => upsertEntry(list, data.entry)),
      );
      return result.ok ? { ok: true, data: result.data.entry } : result;
    },
    [patchEntries, projectId, run],
  );

  /** 给组件的条目区清单：文档根的 404 当空态（工程目录还没建出来，设计 10「落点」）。 */
  const listing = useMemo(
    () => rootMissingAsEmpty(currentPath, entries.data, { entries: [], truncated: false }),
    [currentPath, entries.data],
  );

  const locationText = useMemo(() => {
    if (location.data?.ok === true)
      return { state: "ready" as const, text: location.data.data.location };
    if (location.data && !location.data.ok)
      return {
        state: "failed" as const,
        explanation: explainFailure(location.data.failure, location.data.details),
      };
    return { state: "pending" as const };
  }, [location.data]);

  return {
    projectId,
    currentPath,
    navigate: setCurrentPath,
    entries: listing,
    entriesPending: entries.isPending && !searching,
    /** 当前文件夹不在了（删空之后被服务器一路清掉，或者别人删了）：非文档根时的 404。 */
    currentGone:
      currentPath !== "" &&
      entries.data !== undefined &&
      !entries.data.ok &&
      entries.data.failure.code === "not_found",
    search: {
      query,
      setQuery,
      searching,
      pending: searching && search.isPending,
      result: searching ? search.data : undefined,
    },
    location: locationText,
    refreshListing,
    createDirectory,
    createFile,
    rename,
    copy,
    move,
    remove,
    readText,
    writeText,
  };
}

/** 这个钩子交出来的东西（组件按它声明 props，不各自再调钩子）。 */
export type ProjectDocsModel = ReturnType<typeof useProjectDocs>;
