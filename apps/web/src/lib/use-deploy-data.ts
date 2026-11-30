import type { QueryClient, UseQueryResult } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type Outcome } from "./api.ts";
import {
  BINDINGS_POLL_MS,
  PREFLIGHT_STALE_MS,
  RELEASE_POLL_MS,
  cleanupPending,
  cleanupTail,
  logInterval,
  preflightInterval,
  releaseOf,
  runningInterval,
  tracksRelease,
  type TailDecision,
} from "./deploy-poll.ts";
import {
  bindingsKey,
  fetchBindings,
  fetchPreflight,
  fetchRelease,
  fetchReleaseHistory,
  fetchReleaseLog,
  fetchRunningReleases,
  historyKey,
  preflightKey,
  releaseKey,
  releaseLogKey,
  runningReleasesKey,
  type Binding,
  type PreflightMode,
  type Release,
  type ReleaseBody,
  type ReleaseDetail,
  type ReleaseFilter,
  type ReleaseLogLine,
} from "./deploy.ts";
import { explainFailure, type Explanation } from "./failure.ts";
import { useEndpoint, useOutcome, useOutcomes, type OutcomeQuery } from "./use-endpoint.ts";

/**
 * 服务器页上发布那一半的取数（设计 06b「页面」的表，2026-11-30 T-0053）：都走生成的客户端（规格 RL-64）。
 * 节拍照表：绑定清单 5 秒；在途清单有在途的 2 秒、没有 5 秒；盯着的一条 2 秒、收场后停；
 * 绑定行的「上一次发布的结果」一次，那一条还在跑就 2 秒；历史一次，点「再读一些」带着游标再取。
 * 401 送回登录页由 useOutcome 统一处理。
 */

/** 绑定清单：总在，5 秒一轮。只读库，不探远端（规格 RL-27）。 */
export function useBindings() {
  return useOutcome(bindingsKey, fetchBindings, BINDINGS_POLL_MS);
}

/** 在途的发布：进度区「没人点过发布时自动盯上最早的那条」靠它。 */
export function useRunningReleases() {
  return useOutcome(runningReleasesKey, fetchRunningReleases, (query) =>
    runningInterval(query.state.data),
  );
}

/** 工程清单，进页面一次、不轮询：绑定行要工程名，按编号对上。同工程清单页的键，两处读同一份缓存。 */
export function useProjectsOnce() {
  return useEndpoint(["projects", "list"], () => api.GET("/api/v1/projects"));
}

/**
 * 「成功而收尾还没结局」这个尾巴，头一次看到是哪一刻（浏览器自己的钟，毫秒）：每条发布各记一次，结局到了就忘掉。
 * 只在算节拍的时候读写；同一条记一次是幂等的（算节拍在每次重画、每次取回之后都会来一遍）。
 * 给 tracksRelease 的上限用（2026-11-30 整套并行实弹之后加）。
 */
type TailClock = (release: ReleaseDetail | undefined) => number | undefined;
function useTailClock(): TailClock {
  const seen = useRef(new Map<string, number>());
  // 每次重画回同一个函数（useCallback）：下面 useMemo 按它做依赖，不然每次重画都重算。
  return useCallback((release) => {
    if (release === undefined) return undefined;
    if (release.status !== "succeeded" || !cleanupPending(release)) {
      seen.current.delete(release.id);
      return undefined;
    }
    let at = seen.current.get(release.id);
    if (at === undefined) {
      at = Date.now();
      seen.current.set(release.id, at);
    }
    return at;
  }, []);
}

/** 一条发布记录还取不取（deploy-poll.ts 的 tracksRelease）：还取 2 秒一轮，否则停。 */
function tracks(release: ReleaseDetail | undefined, tailSeenAt: TailClock): number | false {
  return tracksRelease(release, Date.now(), tailSeenAt(release)) ? RELEASE_POLL_MS : false;
}

export interface ReleaseDetailData {
  /** 取数的结果（同 useOutcome 回的那个）。 */
  query: UseQueryResult<Outcome<ReleaseBody>>;
  /** 尾巴的判定（deploy-poll.ts 的 cleanupTail）：还取不取、是不是因为上限到了才停。 */
  tail: TailDecision;
}

/**
 * 一条发布记录（带七步）：盯着时按它的记录定节拍——在跑 2 秒；成功之后收尾还没结局也接着取，收尾有了结局才停
 * （规格 RL-46：后端先记发成、再补记收尾的结局）；不盯着就不取。
 * 绑定行「上一次发布的结果」用同一个键（useLastReleases），所以进度区和行里画的是同一份。
 *
 * 2026-12-01（T-0063，退修件 (c)）：尾巴跟满了上限停下来时，进度区要画一句解释（CLEANUP_TAIL_NOTE），所以把判定交出去。
 * 每次取回都重算一次，哪怕记录一个字没变——取回的数据和上次相同时是同一份，只盯 data 不会重画；
 * 而上限到了那次是「取回 → 轮询停」，这一次重画是那句解释唯一的机会，所以把 dataUpdatedAt 也当依赖。
 */
export function useReleaseDetail(releaseId: string, active: boolean): ReleaseDetailData {
  const tailSeenAt = useTailClock();
  const query = useOutcome(
    releaseKey(releaseId),
    () => fetchRelease(releaseId),
    (query) => tracks(releaseOf(query.state.data), tailSeenAt),
    active,
  );
  const record = releaseOf(query.data);
  const fetchedAt = query.dataUpdatedAt;
  const tail = useMemo(
    () => cleanupTail(record, Date.now(), tailSeenAt(record)),
    [record, fetchedAt, tailSeenAt],
  );
  return { query, tail };
}

/**
 * 绑定行里「上一次发布的结果」（设计 06b「页面」）：lastReleaseId 非空的绑定各取一条，一次；
 * 那一条还在跑就 2 秒一轮，成功之后收尾还没结局也接着取（同 useReleaseDetail）。清单 5 秒一轮重画时键不变，取过的不重取。
 */
export function useLastReleases(bindings: readonly Binding[]): ReadonlyMap<string, Release> {
  const tailSeenAt = useTailClock();
  const wanted = bindings.filter((binding) => binding.lastReleaseId !== "");
  const results = useOutcomes(
    wanted.map((binding): OutcomeQuery<ReleaseBody> => ({
      key: releaseKey(binding.lastReleaseId),
      fetch: () => fetchRelease(binding.lastReleaseId),
      refetch: (data) => tracks(releaseOf(data), tailSeenAt),
    })),
  );
  const byBinding = new Map<string, Release>();
  wanted.forEach((binding, index) => {
    const outcome = results[index]?.data;
    if (outcome?.ok === true) byBinding.set(binding.id, outcome.data.release);
  });
  return byBinding;
}

/**
 * 确认卡的预检（设计 06b「页面」）：open 为真才取（第一下点了才取）；结果有了之后每 30 秒在后台重取、就地更新，
 * 新鲜期也是 30 秒——复原之后再点一下「发布」，卡里 30 秒内的内容直接用、不重取。
 * 调用方按「绑定加模式」一行的状态留着它；关了卡（open 翻假）就不再取。
 */
export function usePreflight(bindingId: string, mode: PreflightMode, open: boolean) {
  return useOutcome(
    preflightKey(bindingId, mode),
    () => fetchPreflight(bindingId, mode),
    (query) => preflightInterval(query.state.data),
    open,
    PREFLIGHT_STALE_MS,
  );
}

/**
 * 一条发布的日志，从 after = 0 起按游标接着读，行按次序攒起来（设计 06b「页面」）。
 * 每一页是一个查询（键带 after）：读到非空的一页就把游标挪到它的 nextAfter——键一换立刻取下一页，
 * 直到读到空的一页；之后照节拍再问。在跑 2 秒；收场后读到空的一页才停（状态和日志是两次请求，
 * 先看到收场、后到最后一行是常有的次序）。
 * 换一条发布时调用方给这个组件换 key（按发布编号），从头读。
 */
export function useReleaseLog(releaseId: string, active: boolean, finished: boolean) {
  const [after, setAfter] = useState(0);
  const [lines, setLines] = useState<ReleaseLogLine[]>([]);
  const query = useOutcome(
    releaseLogKey(releaseId, after),
    () => fetchReleaseLog(releaseId, after),
    (running) => logInterval(running.state.data, finished),
    active,
  );
  // 读到非空的一页：接在末尾，游标挪过去（键一换，下一页立刻取）。
  const page = query.data;
  useEffect(() => {
    if (!active || page === undefined || !page.ok || page.data.lines.length === 0) return;
    setLines((current) => [...current, ...page.data.lines]);
    setAfter(page.data.nextAfter);
  }, [active, page]);
  const failure =
    page !== undefined && !page.ok ? explainFailure(page.failure, page.details) : null;
  return { lines, failure };
}

export interface ReleaseHistory {
  releases: Release[];
  /** 末尾那页说后面还有没有。 */
  hasMore: boolean;
  /** 第一页还没回。 */
  loading: boolean;
  /** 哪一页取失败了（只报第一个）；后面的页不再画。 */
  failure: Explanation | null;
  /** 带着末尾那页的游标再读一些。 */
  more: () => void;
}

/**
 * 历史那块（规格 RL-58）：三个过滤，一页 50 条，「再读一些」带着游标再取一页，各页各是一个查询、取过的不重取。
 * 过滤一变从头读（调用方给组件换 key）。新的记录要出现，靠发起和收场那一刻作废这个前缀（invalidateHistory）。
 */
export function useReleaseHistory(filter: ReleaseFilter): ReleaseHistory {
  const [cursors, setCursors] = useState<readonly string[]>([""]);
  const pages = useOutcomes(
    cursors.map((cursor) => ({
      key: historyKey(filter, cursor),
      fetch: () => fetchReleaseHistory(filter, cursor),
    })),
  );
  const history: ReleaseHistory = {
    releases: [],
    hasMore: false,
    loading: false,
    failure: null,
    more: () => {
      const last = pages.at(-1)?.data;
      if (last?.ok === true && last.data.hasMore && last.data.nextCursor !== "")
        setCursors((current) => [...current, last.data.nextCursor]);
    },
  };
  for (const [index, result] of pages.entries()) {
    if (result === undefined) continue;
    const outcome = result.data;
    if (outcome === undefined) {
      history.loading = index === 0;
      break;
    }
    if (!outcome.ok) {
      history.failure = explainFailure(outcome.failure, outcome.details);
      break;
    }
    history.releases.push(...outcome.data.releases);
    history.hasMore = outcome.data.hasMore;
  }
  return history;
}

/** 历史那块的查询一并作废（新的记录要出现靠这个：历史自己不轮询，规格 RL-58）。键的前缀同 deploy.ts 的 historyKey。 */
export function invalidateHistory(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: ["deploy", "history"] });
}

/** 发起（或回退）成了、收场了：绑定的健康和待发布、在途清单、历史都要跟上。 */
export function invalidateDeploy(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: bindingsKey });
  void queryClient.invalidateQueries({ queryKey: runningReleasesKey });
  invalidateHistory(queryClient);
}
