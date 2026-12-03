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
 * 改动成功后把回应里的条目直接写进缓存（新建之后树和条目区立刻出现它，规格 PD-54），再作废条目区、树、搜索结果对齐服务器。
 * 失败一律交回翻好的 Explanation，由调用方在那一行或那一块常显（规格 PD-53）。
 */

/** 作废这个工程的条目区、树和搜索结果（上传收场、第一片落定、每一个改动之后）：页面、上传队列和钩子共用这一处。 */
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

  /** 作废条目区、树和搜索结果（整个工程）：上传收场、每一个改动之后。 */
  const refreshListing = useCallback(
    (): void => invalidateDocsListing(queryClient, projectId),
    [projectId, queryClient],
  );

  /**
   * 一个改动：成功先把回应里的条目写进缓存（立刻看得见，规格 PD-54），再把条目区、树、搜索结果一并作废对齐服务器（规格 PD-55）。
   * 搜索时条目区画的是结果清单：2026-12-04 独立审查 D-01——搜索那条查询以前谁都不作废，在结果里删掉、改了名的行还列在那里。
   * 只读的（读文本）走 run，不作废任何东西。
   */
  const mutate = useCallback(
    async <T>(
      call: () => Promise<CallResult & { data?: T }>,
      written: (data: T) => void,
    ): Promise<Done<T>> => {
      const result = await run(call, written);
      if (result.ok) refreshListing();
      return result;
    },
    [refreshListing, run],
  );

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
  /**
   * 一个文件夹或文件到了 parent 那一层：条目区接上这个条目；是文件夹才动树，并让它的上一层记下「它有子项」。
   * 树里只有文件夹（规格 PD-26）：文件不往树的缓存里接——2026-12-04 独立审查 D-03，复制一个文件后树里多出一个假节点，
   * 点进去是报错卡，要等树重取才消失。
   */
  const insertEverywhere = useCallback(
    (entry: DocEntry): void => {
      const parent = parentOf(entry.path);
      patchEntries(parent, (list) => upsertEntry(list, entry));
      refetchEntries(parent);
      if (entry.kind !== "directory") return;
      patchTree(parent, (list) => upsertEntry(list, entry));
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
      mutate(
        () =>
          api.POST("/api/v1/projects/{projectId}/docs/directories", {
            params: { path: { projectId } },
            body: { path },
          }),
        (data) => insertEverywhere(data.entry),
      ),
    [insertEverywhere, mutate, projectId],
  );

  const createFile = useCallback(
    (path: string) =>
      mutate(
        () =>
          api.POST("/api/v1/projects/{projectId}/docs/files", {
            params: { path: { projectId } },
            body: { path },
          }),
        (data) => patchEntries(parentOf(data.entry.path), (list) => upsertEntry(list, data.entry)),
      ),
    [mutate, patchEntries, projectId],
  );

  const rename = useCallback(
    (path: string, name: string) =>
      mutate(
        () =>
          api.PATCH("/api/v1/projects/{projectId}/docs/entries", {
            params: { path: { projectId } },
            body: { path, name },
          }),
        (data) => {
          const parent = parentOf(data.entry.path);
          patchEntries(parent, (list) => relocatedEntry(list, path, data.entry));
          // 文件夹改了名，它底下各层的缓存都挂在旧路径上：树随后的作废一并对齐。
          if (data.entry.kind === "directory")
            patchTree(parent, (list) => relocatedEntry(list, path, data.entry));
        },
      ),
    [mutate, patchEntries, patchTree, projectId],
  );

  const copy = useCallback(
    (path: string, destination: string) =>
      mutate(
        () =>
          api.POST("/api/v1/projects/{projectId}/docs/entries/copy", {
            params: { path: { projectId } },
            body: destination === "" ? { path } : { path, destination },
          }),
        (data) => insertEverywhere(data.entry),
      ),
    [insertEverywhere, mutate, projectId],
  );

  const move = useCallback(
    (path: string, destination: string, kind: DocEntry["kind"]) =>
      mutate(
        () =>
          api.POST("/api/v1/projects/{projectId}/docs/entries/move", {
            params: { path: { projectId } },
            body: destination === "" ? { path } : { path, destination },
          }),
        (data) => {
          if (data.entry.path === path) return;
          dropEverywhere(path, kind);
          insertEverywhere(data.entry);
          // 文件夹挪了位置，它底下各层的缓存都挂在旧路径上；搬空了的源文件夹服务器一路清到文档根（规格 PD-31）：
          // 条目区、树、搜索结果随后的作废一并对齐（理由见 remove）。
        },
      ),
    [dropEverywhere, insertEverywhere, mutate, projectId],
  );

  const remove = useCallback(
    (entry: DocEntry) =>
      mutate(
        () =>
          api.DELETE("/api/v1/projects/{projectId}/docs/entries", {
            params: { path: { projectId }, query: { path: entry.path } },
          }),
        () => {
          // 变空的上级文件夹服务器一路清到文档根（规格 PD-32）：上几层条目区里缓存的「有它」要跟着没。
          // 只作废树的实弹（2026-12-03 端到端第 7 步）：查询的新鲜期是 10 秒（main.tsx），删完不到 10 秒退回上一层，
          // 那一层还算新鲜就不重取，已经被清掉的文件夹还挂在列表里——所以每个改动之后都走 mutate，条目区、树、搜索结果一起作废。
          dropEverywhere(entry.path, entry.kind);
        },
      ),
    [dropEverywhere, mutate, projectId],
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
      const result = await mutate(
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
    [mutate, patchEntries, projectId],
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
